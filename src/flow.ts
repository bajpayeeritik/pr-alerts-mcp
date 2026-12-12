import { posix } from "node:path";
import type { ParsedPatch } from "./diff.js";
import type { CallSite, FileApiScan, RawApiCall } from "./extractors/frontendApi.js";
import type { ChangeStatus, Trigger } from "./types.js";

export interface ScannedFile {
  path: string;
  role: "changed" | "context";
  fileStatus: string;
  head: FileApiScan;
  base?: FileApiScan;
  baseContent?: string;
  patch: ParsedPatch;
}

export interface FlowItem {
  call: RawApiCall;
  defFile: string;
  callSite?: { file: string; line: number; via: string };
  trigger: Trigger;
  status: ChangeStatus;
  orderFile: string;
  orderLine: number;
}

const EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"];
const ALIAS = /^(@|~|#|@src|src|app)\//;

/** Resolve an import specifier to one of the known paths (relative or common alias imports). */
export function resolveImport(fromFile: string, source: string, known: Set<string> | string[]): string | undefined {
  const paths = known instanceof Set ? known : new Set(known);
  const tryBase = (base: string): string | undefined => {
    if (paths.has(base)) return base;
    for (const e of EXTS) if (paths.has(base + e)) return base + e;
    for (const e of EXTS) if (paths.has(`${base}/index${e}`)) return `${base}/index${e}`;
    return undefined;
  };
  if (source.startsWith(".")) {
    return tryBase(posix.normalize(posix.join(posix.dirname(fromFile), source)));
  }
  if (ALIAS.test(source)) {
    const rest = source.replace(ALIAS, "");
    let best: string | undefined;
    for (const p of paths) {
      const noExt = p.replace(/\.[a-z]+$/i, "");
      if (noExt.endsWith("/" + rest) || noExt === rest || noExt.endsWith("/" + rest + "/index") || noExt === rest + "/index") {
        if (!best || p.length < best.length) best = p;
      }
    }
    return best;
  }
  return undefined;
}

type Target = { file: string; ownerKey: string } | { file: string; callIndex: number };

const DECISIVE = (t: Trigger) => t !== "unknown" && t !== "definition";
const STATUS_RANK: Record<ChangeStatus, number> = { removed: -1, unchanged: 0, changed: 1, new: 2, "user-added": 3 };
const TRIGGER_RANK: Record<Trigger, number> = { "page-load": 0, mount: 1, effect: 2, unknown: 3, event: 4, definition: 5 };

export function callKey(c: { method: string; normalizedPath: string }): string {
  return `${c.method} ${c.normalizedPath}`;
}

export function buildFlow(files: ScannedFile[]): { items: FlowItem[]; removed: Array<{ call: RawApiCall; file: string }> } {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const known = new Set(byPath.keys());
  const unitId = (file: string, owner?: string) => `${file}::${owner ?? "<top>"}`;

  // ---- resolution ------------------------------------------------------------------------------
  const lookupHelper = (modulePath: string, name: string, depth = 0): Target[] => {
    const f = byPath.get(modulePath);
    if (!f || depth > 4) return [];
    const scan = f.head;
    const [first, ...restParts] = name.split(".");
    const rest = restParts.join(".");
    const firstCandidates = new Set<string>([first]);
    if (first === "default" && scan.defaultExport) firstCandidates.add(scan.defaultExport);
    const alias = scan.exportAliases.get(first);
    if (alias) firstCandidates.add(alias);
    for (const c of firstCandidates) {
      const key = rest ? `${c}.${rest}` : c;
      if (scan.helpers.has(key)) return [{ file: modulePath, ownerKey: key }];
    }
    if (rest && scan.helpers.has(`.${rest}`)) return [{ file: modulePath, ownerKey: `.${rest}` }];
    for (const re of scan.reexports) {
      const target = resolveImport(modulePath, re.source, known);
      if (!target) continue;
      if (re.names) {
        const hit = re.names.find((n) => n.exported === first);
        if (hit) return lookupHelper(target, rest ? `${hit.local}.${rest}` : hit.local, depth + 1);
      } else {
        const found = lookupHelper(target, name, depth + 1);
        if (found.length) return found;
      }
    }
    return [];
  };

  const resolveSite = (file: string, site: CallSite): Target[] => {
    const f = byPath.get(file)!;
    const scan = f.head;

    // RTK Query generated hooks
    const rtk = /^use(Lazy)?([A-Z]\w*?)(Infinite)?(Query|Mutation)(State)?$/.exec(site.callee);
    if (rtk) {
      const endpoint = rtk[2][0].toLowerCase() + rtk[2].slice(1);
      for (const other of files) {
        const idx = other.head.rtkEndpoints.get(endpoint);
        if (idx !== undefined) return [{ file: other.path, callIndex: idx }];
      }
    }

    // .method() on an injected service: only search modules this file imports, plus itself
    if (site.callee.startsWith(".")) {
      const out: Target[] = [];
      if (scan.helpers.has(site.callee) && site.ownerKey && !site.ownerKey.endsWith(site.callee)) out.push({ file, ownerKey: site.callee });
      for (const imp of scan.imports) {
        const target = resolveImport(file, imp.source, known);
        if (target && byPath.get(target)!.head.helpers.has(site.callee)) out.push({ file: target, ownerKey: site.callee });
      }
      return out.slice(0, 1);
    }

    const [local, ...rest] = site.callee.split(".");
    for (const imp of scan.imports) {
      const spec = imp.names.find((n) => n.local === local);
      if (!spec) continue;
      const target = resolveImport(file, imp.source, known);
      if (!target) return [];
      if (spec.imported === "*") return rest.length ? lookupHelper(target, rest.join(".")) : [];
      return lookupHelper(target, [spec.imported, ...rest].join("."));
    }
    // same-file helper (not recursive into itself)
    if (scan.helpers.has(site.callee) && site.ownerKey !== site.callee) return [{ file, ownerKey: site.callee }];
    return [];
  };

  // ---- units -------------------------------------------------------------------------------------
  interface Unit {
    id: string;
    file: string;
    calls: number[];
    sites: Array<{ site: CallSite; targets: Target[] }>;
  }
  const units = new Map<string, Unit>();
  const unit = (file: string, owner?: string) => {
    const id = unitId(file, owner);
    let u = units.get(id);
    if (!u) units.set(id, (u = { id, file, calls: [], sites: [] }));
    return u;
  };
  const consumers = new Map<string, Set<string>>(); // target unit/call id -> consuming unit ids
  const targetId = (t: Target) => ("ownerKey" in t ? unitId(t.file, t.ownerKey) : `${t.file}#${t.callIndex}`);

  for (const f of files) {
    f.head.calls.forEach((c, i) => unit(f.path, c.ownerKey).calls.push(i));
    for (const site of f.head.callSites) {
      const targets = resolveSite(f.path, site);
      if (!targets.length) continue;
      const u = unit(f.path, site.ownerKey);
      u.sites.push({ site, targets });
      for (const t of targets) {
        const id = targetId(t);
        if (!consumers.has(id)) consumers.set(id, new Set());
        consumers.get(id)!.add(u.id);
      }
    }
  }
  // a call owned by helper X is consumed if X is; RTK endpoints are consumed directly by call index
  const isConsumedBy = (u: Unit): Set<string> => {
    const s = new Set(consumers.get(u.id) ?? []);
    return s;
  };

  // ---- pick roots: units in changed files that nothing live consumes --------------------------
  const reached = new Set<string>();
  const roots = new Set<string>();
  const visit = (id: string, depth = 0) => {
    if (depth > 8) return;
    const u = units.get(id);
    if (!u) return;
    for (const { targets } of u.sites)
      for (const t of targets) {
        const tid = targetId(t);
        if (reached.has(tid)) continue;
        reached.add(tid);
        if ("ownerKey" in t) visit(tid, depth + 1);
      }
  };
  const changedUnits = [...units.values()].filter((u) => byPath.get(u.file)!.role === "changed");
  for (const u of changedUnits) if (isConsumedBy(u).size === 0) roots.add(u.id);
  for (const r of roots) visit(r);
  let progress = true;
  while (progress) {
    progress = false;
    for (const u of changedUnits) {
      if (roots.has(u.id) || reached.has(u.id)) continue;
      // every consumer is dead context code (or a cycle): promote to root
      const live = [...isConsumedBy(u)].some((c) => roots.has(c) || reached.has(c));
      if (!live) {
        roots.add(u.id);
        visit(u.id);
        progress = true;
      }
    }
  }

  // ---- status helpers ----------------------------------------------------------------------------
  const baseKeys = new Map<string, Set<string>>();
  for (const f of files) if (f.base) baseKeys.set(f.path, new Set(f.base.calls.map(callKey)));

  const statusOfCall = (file: string, c: RawApiCall): ChangeStatus => {
    const f = byPath.get(file);
    if (!f || f.role === "context") return "unchanged";
    if (f.fileStatus === "added") return "new";
    const keys = baseKeys.get(file);
    if (keys && !keys.has(callKey(c))) return "new";
    return f.patch.addedLines.has(c.line) ? "changed" : "unchanged";
  };
  const statusOfSite = (file: string, site: CallSite): ChangeStatus => {
    const f = byPath.get(file);
    if (!f || f.role === "context") return "unchanged";
    if (!f.patch.addedLines.has(site.line)) return "unchanged";
    if (f.fileStatus === "added") return "new";
    const name = site.callee.replace(/^\./, "").split(".").pop()!;
    return f.baseContent !== undefined && !new RegExp(`\\b${name}\\b`).test(f.baseContent) ? "new" : "changed";
  };
  const maxStatus = (a: ChangeStatus, b: ChangeStatus) => (STATUS_RANK[b] > STATUS_RANK[a] ? b : a);

  // ---- expansion ---------------------------------------------------------------------------------
  interface Expanded {
    call: RawApiCall;
    file: string;
    triggers: Trigger[];
    status: ChangeStatus;
  }
  const expand = (t: Target, seen: Set<string>, depth: number): Expanded[] => {
    const id = targetId(t);
    if (seen.has(id) || depth > 6) return [];
    const next = new Set(seen).add(id);
    const f = byPath.get(t.file);
    if (!f) return [];
    if ("callIndex" in t) {
      const c = f.head.calls[t.callIndex];
      return [{ call: c, file: t.file, triggers: [c.trigger], status: statusOfCall(t.file, c) }];
    }
    const u = units.get(id);
    if (!u) return [];
    const out: Expanded[] = u.calls.map((i) => {
      const c = f.head.calls[i];
      return { call: c, file: t.file, triggers: [c.trigger], status: statusOfCall(t.file, c) };
    });
    for (const { site, targets } of u.sites)
      for (const tt of targets)
        for (const e of expand(tt, next, depth + 1))
          out.push({ ...e, triggers: [site.trigger, ...e.triggers], status: maxStatus(statusOfSite(t.file, site), e.status) });
    return out;
  };

  // ---- emit ----------------------------------------------------------------------------------------
  const items: FlowItem[] = [];
  for (const rid of roots) {
    const u = units.get(rid)!;
    const f = byPath.get(u.file)!;
    for (const i of u.calls) {
      const c = f.head.calls[i];
      // RTK endpoint definitions consumed through hooks are emitted at the hook call site
      if (reached.has(`${u.file}#${i}`)) continue;
      items.push({ call: c, defFile: u.file, trigger: c.trigger, status: statusOfCall(u.file, c), orderFile: u.file, orderLine: c.line });
    }
    for (const { site, targets } of u.sites) {
      for (const t of targets) {
        for (const e of expand(t, new Set([rid]), 0)) {
          const chain = [site.trigger, ...e.triggers];
          const trigger = chain.find(DECISIVE) ?? (chain.includes("unknown") ? "unknown" : "definition");
          items.push({
            call: e.call,
            defFile: e.file,
            callSite: { file: u.file, line: site.line, via: site.callee.replace(/^\./, "") },
            trigger,
            status: maxStatus(statusOfSite(u.file, site), e.status),
            orderFile: u.file,
            orderLine: site.line,
          });
        }
      }
    }
  }

  // ---- order + dedupe ------------------------------------------------------------------------------
  const importedBy = new Map<string, number>();
  for (const f of files) {
    if (f.role !== "changed") continue;
    for (const imp of f.head.imports) {
      const t = resolveImport(f.path, imp.source, known);
      if (t && t !== f.path) importedBy.set(t, (importedBy.get(t) ?? 0) + 1);
    }
  }
  const fileRank = (p: string) => categoryRank(p) * 10 + Math.min(importedBy.get(p) ?? 0, 9);
  items.sort(
    (a, b) =>
      fileRank(a.orderFile) - fileRank(b.orderFile) ||
      a.orderFile.localeCompare(b.orderFile) ||
      TRIGGER_RANK[a.trigger] - TRIGGER_RANK[b.trigger] ||
      a.orderLine - b.orderLine,
  );
  const seenKeys = new Set<string>();
  const deduped = items.filter((it) => {
    const k = `${callKey(it.call)}|${it.orderFile}|${it.trigger}`;
    if (seenKeys.has(k)) return false;
    seenKeys.add(k);
    return true;
  });

  // ---- removed calls -------------------------------------------------------------------------------
  const removed: Array<{ call: RawApiCall; file: string }> = [];
  for (const f of files) {
    if (f.role !== "changed" || !f.base) continue;
    const headKeys = new Set(f.head.calls.map(callKey));
    const seen = new Set<string>();
    for (const c of f.base.calls) {
      const k = callKey(c);
      if (!headKeys.has(k) && !seen.has(k)) {
        seen.add(k);
        removed.push({ call: c, file: f.path });
      }
    }
  }

  return { items: deduped, removed };
}

/** pages/routes first, then components, hooks, and finally services / API modules */
export function categoryRank(path: string): number {
  const p = path.toLowerCase();
  if (/(^|\/)(pages|routes|app)\/|(^|\/)(page|route|layout)\.[jt]sx?$|\/views?\//.test(p) && !/\/components?\//.test(p)) return 0;
  if (/\/(screens|containers|features|layouts|modules)\//.test(p)) return 1;
  if (/\/components?\//.test(p) || /\.(vue|svelte|tsx|jsx)$/.test(p)) return 2;
  if (/\/(hooks|composables)\/|(^|\/)use[A-Z]/.test(path)) return 3;
  if (/\/(store|stores|redux|slices|state)\//.test(p)) return 4;
  if (/\/(services?|api|apis|clients?|lib|utils|http)\//.test(p)) return 5;
  return 3;
}
