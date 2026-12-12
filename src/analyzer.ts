import { classifyPath, isScript, sniffKind } from "./classify.js";
import type { Config } from "./config.js";
import { parsePatch, type ParsedPatch } from "./diff.js";
import { extractDbCalls, extractErrorLogs, extractRoutes, type RawDbCall } from "./extractors/backend.js";
import { scanFrontendFile, type FileApiScan } from "./extractors/frontendApi.js";
import { buildFlow, resolveImport, type ScannedFile } from "./flow.js";
import { GitHubClient, parsePrRef, prKey } from "./github.js";
import type { ApiCall, BackendRoute, ChangeStatus, DbCall, ErrorLogStatement, FileKind, PrAnalysis, PrFile, PrRef } from "./types.js";
import { mapLimit, normalizeApiPath, pathsMatch } from "./util.js";

export interface InputFile {
  path: string;
  previousPath?: string;
  status: PrFile["status"];
  additions: number;
  deletions: number;
  patch?: string;
  headContent: string | null;
  baseContent: string | null;
}

export interface AnalyzeInput {
  ref: PrRef;
  meta: { title: string; url: string; author: string; headSha: string; baseSha: string; body: string };
  files: InputFile[];
  /** Fetch a file at head (for following imports). Optional in tests. */
  fetchHead?: (path: string) => Promise<string | null>;
  /** All repo paths at head, for import resolution. */
  treePaths?: string[] | null;
  warnings?: string[];
}

export interface AnalyzeOptions {
  includeUnchangedApi?: boolean;
  includeUnchangedDb?: boolean;
}

const SERVER_SIDE = /['"]use server['"]|@prisma\/client|from\s+['"](drizzle-orm|knex|pg|mysql2|mongoose|sequelize|typeorm)|getServerSideProps|(^|\/)(server|api)\//;

export async function analyzePr(prInput: string, config: Config, opts: AnalyzeOptions = {}): Promise<PrAnalysis> {
  const ref = parsePrRef(prInput, config.github.defaultRepo);
  const gh = new GitHubClient(ref, config);
  const pr = await gh.getPr();
  const { files, truncated } = await gh.listFiles();
  const warnings: string[] = [];
  if (truncated) warnings.push(`PR has more than ${config.github.maxFiles} files; only the first ${config.github.maxFiles} were analysed (raise github.maxFiles).`);

  const relevant = files.filter((f) => {
    const kind = classifyPath(f.filename, config);
    return kind !== "ignored" && kind !== "test";
  });
  const inputs = await mapLimit(relevant, 8, async (f): Promise<InputFile> => {
    const kind = classifyPath(f.filename, config);
    const wantContent = kind !== "other" || isScript(f.filename) || /\.(sql|xml|ya?ml|prisma|py|rb|go)$/.test(f.filename);
    const headContent = wantContent && f.status !== "removed" ? await gh.getContent(f.filename, pr.head.sha) : null;
    const baseContent =
      wantContent && f.status !== "added" ? await gh.getContent(f.previous_filename ?? f.filename, pr.base.sha) : null;
    if (wantContent && f.status !== "removed" && headContent === null) warnings.push(`Skipped ${f.filename} (too large, binary or unreadable).`);
    return {
      path: f.filename,
      previousPath: f.previous_filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      patch: f.patch,
      headContent,
      baseContent,
    };
  });

  const hasFrontend = inputs.some((f) => classifyPath(f.path, config) === "frontend" || (f.headContent && sniffKind(f.headContent, "other") === "frontend"));
  const treePaths = hasFrontend && config.github.followImports ? await gh.listTree(pr.head.sha) : null;
  if (hasFrontend && config.github.followImports && !treePaths) warnings.push("Repository tree too large to list: imports were resolved by probing, which can miss aliased paths.");

  return analyzeFiles(
    {
      ref,
      meta: {
        title: pr.title,
        url: pr.html_url,
        author: pr.user?.login ?? "unknown",
        headSha: pr.head.sha,
        baseSha: pr.base.sha,
        body: pr.body ?? "",
      },
      files: inputs,
      fetchHead: (p) => gh.getContent(p, pr.head.sha),
      treePaths,
      warnings,
    },
    config,
    opts,
  );
}

export async function analyzeFiles(input: AnalyzeInput, config: Config, opts: AnalyzeOptions = {}): Promise<PrAnalysis> {
  const includeUnchangedApi = opts.includeUnchangedApi ?? true;
  const includeUnchangedDb = opts.includeUnchangedDb ?? false;
  const warnings = [...(input.warnings ?? [])];
  const scanOpts = { apiClients: config.apiClients, apiFunctions: config.apiFunctions };

  // ---- classify --------------------------------------------------------------------------------
  const classified = input.files.map((f) => {
    let kind = classifyPath(f.path, config);
    if (kind === "ignored") return null;
    if (kind === "other" && f.headContent) kind = sniffKind(f.headContent, "other");
    return { ...f, kind: kind as FileKind, parsed: parsePatch(f.patch) };
  });
  const files = classified.filter((f): f is NonNullable<typeof f> => f !== null);

  // ---- frontend scan -----------------------------------------------------------------------------
  const scanned: ScannedFile[] = [];
  const parseIssues: string[] = [];
  const scanSafe = (path: string, content: string): FileApiScan => {
    const s = scanFrontendFile(path, content, scanOpts);
    if (s.parseError) parseIssues.push(`${path}: ${s.parseError.slice(0, 120)}`);
    return s;
  };
  for (const f of files) {
    if (f.kind !== "frontend" || !isScript(f.path)) continue;
    if (!f.headContent && !f.baseContent) continue;
    const head = f.headContent ? scanSafe(f.path, f.headContent) : emptyScan(f.path);
    const base = f.baseContent ? scanSafe(f.previousPath ?? f.path, f.baseContent) : undefined;
    scanned.push({ path: f.path, role: "changed", fileStatus: f.status, head, base, baseContent: f.baseContent ?? undefined, patch: f.parsed });
  }

  // ---- follow imports one level (two for barrel files) to reach API helpers -------------------
  if (config.github.followImports && input.fetchHead && scanned.length) {
    const known = new Set(scanned.map((s) => s.path));
    const tree = input.treePaths ? new Set(input.treePaths) : null;
    const queue: Array<{ from: string; source: string; depth: number }> = [];
    for (const s of scanned) for (const imp of s.head.imports) queue.push({ from: s.path, source: imp.source, depth: 1 });
    let fetched = 0;
    while (queue.length && fetched < config.github.maxImportedFiles) {
      const { from, source, depth } = queue.shift()!;
      if (!source.startsWith(".") && !/^(@|~|#|@src|src|app)\//.test(source)) continue;
      let target: string | undefined;
      let content: string | null = null;
      if (tree) {
        target = resolveImport(from, source, tree);
        if (!target || known.has(target) || !isScript(target)) continue;
        content = await input.fetchHead(target);
      } else if (source.startsWith(".")) {
        for (const cand of candidates(from, source)) {
          if (known.has(cand)) break;
          content = await input.fetchHead(cand);
          if (content !== null) {
            target = cand;
            break;
          }
        }
      }
      if (!target || content === null || known.has(target)) continue;
      fetched++;
      known.add(target);
      const head = scanSafe(target, content);
      scanned.push({ path: target, role: "context", fileStatus: "unchanged", head, patch: { addedLines: new Set(), removedLines: [], addedText: [] } });
      const isBarrel = head.reexports.length > 0 && head.calls.length === 0;
      if (depth < 3 && (isBarrel || depth < 2)) {
        for (const re of head.reexports) queue.push({ from: target, source: re.source, depth: depth + 1 });
        if (depth < 2) for (const imp of head.imports) if (/api|service|client|http|request|fetch|queries|mutations|endpoints/i.test(imp.source)) queue.push({ from: target, source: imp.source, depth: depth + 1 });
      }
    }
    if (queue.length && fetched >= config.github.maxImportedFiles) warnings.push(`Stopped following imports after ${fetched} files (github.maxImportedFiles).`);
  }
  if (parseIssues.length) warnings.push(`Could not fully parse: ${parseIssues.slice(0, 5).join("; ")} (fell back to regex scanning).`);

  const flow = buildFlow(scanned);

  // ---- backend: routes, DB calls, error logs ------------------------------------------------------
  const routes: BackendRoute[] = [];
  const dbCallsRaw: Array<RawDbCall & { file: string; status: ChangeStatus }> = [];
  const errorLogs: ErrorLogStatement[] = [];
  const routeBodies: Array<{ route: BackendRoute; body: string }> = [];

  for (const f of files) {
    if (f.kind === "test") continue;
    const content = f.headContent;
    const serverSide = f.kind !== "frontend" || (content !== null && SERVER_SIDE.test(content + "\n" + f.path));
    if (content) {
      const lines = content.split("\n");
      const fileRoutes = extractRoutes(f.path, content).map(
        (r): BackendRoute => ({ ...r, file: f.path, status: f.status === "added" ? "new" : f.parsed.addedLines.has(r.line) ? "changed" : "unchanged" }),
      );
      fileRoutes.forEach((r, i) => {
        const next = fileRoutes[i + 1]?.line ?? lines.length + 1;
        routeBodies.push({ route: r, body: lines.slice(r.line - 1, next - 1).join("\n") });
      });
      routes.push(...fileRoutes);
    }
    if (!serverSide) continue;
    const isMigration = f.kind === "migration";
    const head = content ? extractDbCalls(f.path, content, isMigration) : [];
    const base = f.baseContent ? extractDbCalls(f.previousPath ?? f.path, f.baseContent, isMigration) : [];
    const key = (c: RawDbCall) => `${c.operation}|${[...c.tables].sort().join(",")}|${c.framework}`;
    const baseKeys = new Set(base.map(key));
    const headKeys = new Set(head.map(key));
    for (const c of head) {
      let touched = false;
      for (let l = c.line; l <= c.endLine; l++) if (f.parsed.addedLines.has(l)) touched = true;
      const status: ChangeStatus = f.status === "added" || (!baseKeys.has(key(c)) && touched) ? "new" : touched ? "changed" : !baseKeys.has(key(c)) ? "changed" : "unchanged";
      dbCallsRaw.push({ ...c, file: f.path, status });
    }
    const seenRemoved = new Set<string>();
    for (const c of base) {
      if (!headKeys.has(key(c)) && !seenRemoved.has(key(c))) {
        seenRemoved.add(key(c));
        dbCallsRaw.push({ ...c, file: f.previousPath ?? f.path, status: "removed" });
      }
    }
    if (f.kind !== "frontend") {
      for (const log of extractErrorLogs(f.parsed.addedText)) errorLogs.push({ ...log, file: f.path, status: "new" });
    }
  }

  // ---- link frontend calls to backend routes -----------------------------------------------------
  const linkRoute = (method: string, normalized: string): BackendRoute | undefined => {
    // GraphQL: /graphql#createOrder only links to the createOrder resolver
    if (normalized.includes("#")) return routes.find((r) => r.normalizedPath === normalized);
    const candidates = routes.filter((r) => (r.method === method || r.method === "ANY") && pathsMatch(normalized, r.normalizedPath));
    candidates.sort((a, b) => Math.abs(a.normalizedPath.split("/").length - normalized.split("/").length) - Math.abs(b.normalizedPath.split("/").length - normalized.split("/").length) || (a.method === method ? -1 : 1));
    return candidates[0];
  };

  let nextApiId = 1;
  let apiCalls: ApiCall[] = flow.items.map((it) => {
    const route = linkRoute(it.call.method, it.call.normalizedPath);
    return {
      id: "",
      method: it.call.method,
      path: it.call.path,
      normalizedPath: it.call.normalizedPath,
      query: it.call.query,
      kind: it.call.kind,
      graphqlOperation: it.call.graphqlOperation,
      client: it.call.client,
      file: it.defFile,
      line: it.call.line,
      callSite: it.callSite,
      enclosingFunction: it.call.enclosingFunction,
      component: it.call.component,
      trigger: it.trigger,
      status: it.status,
      backendRoute: route ? `${route.method} ${route.path}` : undefined,
    };
  });
  if (!includeUnchangedApi) apiCalls = apiCalls.filter((c) => c.status !== "unchanged");
  if (apiCalls.length > 60) {
    const before = apiCalls.length;
    apiCalls = apiCalls.filter((c) => c.status !== "unchanged");
    warnings.push(`${before - apiCalls.length} unchanged API calls in the touched files were hidden to keep the list reviewable.`);
  }

  // Backend-only PR: the changed endpoints are the API list
  if (!apiCalls.length) {
    const changedRoutes = routes.filter((r) => r.status !== "unchanged");
    if (changedRoutes.length) {
      apiCalls = changedRoutes.map((r) => ({
        id: "",
        method: r.method,
        path: r.path,
        normalizedPath: r.normalizedPath,
        kind: r.path.startsWith("/graphql#") ? "graphql" : "rest",
        graphqlOperation: r.path.startsWith("/graphql#") ? `${r.framework.split(" ")[0].replace("graphql-", "")} ${r.handler}` : undefined,
        client: r.framework,
        file: r.file,
        line: r.line,
        enclosingFunction: r.handler,
        trigger: "unknown",
        status: r.status,
        backendRoute: `${r.method} ${r.path}`,
        note: "backend endpoint (no frontend call found in this PR)",
      }));
      warnings.push("No frontend API calls found in this PR; the list contains the backend endpoints the PR adds or changes. Ask the user for the frontend order if they know it.");
    }
  }
  for (const c of apiCalls) c.id = `A${nextApiId++}`;

  const removedApiCalls: ApiCall[] = flow.removed.map((r) => ({
    id: `R${nextApiId++}`,
    method: r.call.method,
    path: r.call.path,
    normalizedPath: r.call.normalizedPath,
    kind: r.call.kind,
    graphqlOperation: r.call.graphqlOperation,
    client: r.call.client,
    file: r.file,
    line: r.call.line,
    trigger: r.call.trigger,
    status: "removed",
  }));

  // ---- DB calls: link to routes, filter, number ------------------------------------------------------
  let nextDbId = 1;
  const dbCalls: DbCall[] = dbCallsRaw
    .filter((c) => includeUnchangedDb || c.status !== "unchanged")
    .map((c) => {
      let route: BackendRoute | undefined;
      const sameFile = routes.filter((r) => r.file === c.file && r.line <= c.line).sort((a, b) => b.line - a.line)[0];
      if (sameFile) route = sameFile;
      else if (c.enclosingFunction && c.enclosingFunction.length > 3) {
        const fnRe = new RegExp(`\\b${c.enclosingFunction}\\s*\\(`);
        route = routeBodies.find((rb) => fnRe.test(rb.body))?.route;
      }
      return {
        id: `D${nextDbId++}`,
        operation: c.operation,
        tables: c.tables,
        tableConfidence: c.tableConfidence,
        columns: c.columns,
        writeColumns: c.writeColumns,
        filterColumns: c.filterColumns,
        framework: c.framework,
        kind: c.kind,
        file: c.file,
        line: c.line,
        snippet: c.snippet,
        enclosingFunction: c.enclosingFunction,
        route: route ? `${route.method} ${route.path}` : undefined,
        status: c.status,
        note: c.note,
      };
    });

  const analysis: PrAnalysis = {
    key: prKey(input.ref),
    pr: { ...input.ref, ...input.meta },
    analyzedAt: new Date().toISOString(),
    files: files.map((f) => ({ path: f.path, previousPath: f.previousPath, status: f.status, additions: f.additions, deletions: f.deletions, kind: f.kind })),
    apiCalls,
    removedApiCalls,
    apiCallsConfirmed: false,
    routes,
    dbCalls,
    dbCallsConfirmed: false,
    errorLogs,
    warnings,
    nextApiId,
    nextDbId,
  };
  return analysis;
}

function emptyScan(path: string): FileApiScan {
  return { file: path, calls: [], callSites: [], imports: [], helpers: new Map(), rtkEndpoints: new Map(), exportAliases: new Map(), reexports: [] };
}

function candidates(from: string, source: string): string[] {
  const dir = from.split("/").slice(0, -1).join("/");
  const parts = `${dir}/${source}`.split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "." || p === "") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  const base = out.join("/");
  if (/\.[cm]?[jt]sx?$|\.vue$/.test(base)) return [base];
  return [".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js"].map((e) => base + e);
}

// ======================================================================================================
// Edits from the review step
// ======================================================================================================

export interface ApiEdit {
  op: "add" | "remove" | "move" | "edit" | "reorder";
  id?: string;
  ids?: string[];
  method?: string;
  path?: string;
  position?: number;
  trigger?: ApiCall["trigger"];
  note?: string;
}

export function applyApiEdits(a: PrAnalysis, edits: ApiEdit[]): string[] {
  const errors: string[] = [];
  const find = (id?: string) => a.apiCalls.findIndex((c) => c.id.toLowerCase() === (id ?? "").toLowerCase());
  const clampPos = (p: number | undefined, len: number) => Math.max(0, Math.min(len, (p ?? len + 1) - 1));
  const linkRoute = (method: string, normalized: string) =>
    a.routes.find((r) => (r.method === method || r.method === "ANY") && pathsMatch(normalized, r.normalizedPath));

  for (const e of edits) {
    switch (e.op) {
      case "add": {
        if (!e.path) {
          errors.push("add: `path` is required");
          break;
        }
        const method = (e.method ?? "GET").toUpperCase();
        const normalizedPath = normalizeApiPath(e.path);
        const route = linkRoute(method, normalizedPath);
        const call: ApiCall = {
          id: `A${a.nextApiId++}`,
          method,
          path: e.path,
          normalizedPath,
          kind: /graphql/i.test(e.path) ? "graphql" : "rest",
          client: "user",
          trigger: e.trigger ?? "unknown",
          status: "user-added",
          backendRoute: route ? `${route.method} ${route.path}` : undefined,
          note: e.note,
        };
        a.apiCalls.splice(clampPos(e.position, a.apiCalls.length), 0, call);
        break;
      }
      case "remove": {
        const i = find(e.id);
        if (i === -1) errors.push(`remove: no call ${e.id}`);
        else a.apiCalls.splice(i, 1);
        break;
      }
      case "move": {
        const i = find(e.id);
        if (i === -1) {
          errors.push(`move: no call ${e.id}`);
          break;
        }
        const [c] = a.apiCalls.splice(i, 1);
        a.apiCalls.splice(clampPos(e.position, a.apiCalls.length), 0, c);
        break;
      }
      case "edit": {
        const i = find(e.id);
        if (i === -1) {
          errors.push(`edit: no call ${e.id}`);
          break;
        }
        const c = a.apiCalls[i];
        if (e.method) c.method = e.method.toUpperCase();
        if (e.path) {
          c.path = e.path;
          c.normalizedPath = normalizeApiPath(e.path);
        }
        if (e.trigger) c.trigger = e.trigger;
        if (e.note !== undefined) c.note = e.note;
        if (e.method || e.path) {
          const route = linkRoute(c.method, c.normalizedPath);
          c.backendRoute = route ? `${route.method} ${route.path}` : undefined;
          if (c.status === "unchanged") c.status = "changed";
        }
        break;
      }
      case "reorder": {
        const ids = (e.ids ?? []).map((x) => x.toLowerCase());
        const missing = ids.filter((id) => !a.apiCalls.some((c) => c.id.toLowerCase() === id));
        if (missing.length) errors.push(`reorder: unknown ids ${missing.join(", ")}`);
        const listed = ids.map((id) => a.apiCalls.find((c) => c.id.toLowerCase() === id)).filter((c): c is ApiCall => !!c);
        const rest = a.apiCalls.filter((c) => !ids.includes(c.id.toLowerCase()));
        a.apiCalls = [...listed, ...rest];
        break;
      }
      default:
        errors.push(`unknown op ${(e as { op: string }).op}`);
    }
  }
  return errors;
}

export interface DbEdit {
  op: "add" | "remove" | "edit";
  id?: string;
  operation?: DbCall["operation"];
  tables?: string[];
  columns?: string[];
  note?: string;
}

export function applyDbEdits(a: PrAnalysis, edits: DbEdit[]): string[] {
  const errors: string[] = [];
  const find = (id?: string) => a.dbCalls.findIndex((c) => c.id.toLowerCase() === (id ?? "").toLowerCase());
  for (const e of edits) {
    if (e.op === "add") {
      if (!e.tables?.length) {
        errors.push("add: `tables` is required");
        continue;
      }
      a.dbCalls.push({
        id: `D${a.nextDbId++}`,
        operation: e.operation ?? "unknown",
        tables: e.tables,
        tableConfidence: "exact",
        columns: e.columns ?? [],
        framework: "user",
        kind: e.operation === "ddl" ? "migration" : "sql",
        snippet: e.note ?? "added by user",
        status: "user-added",
        note: e.note,
      });
    } else if (e.op === "remove") {
      const i = find(e.id);
      if (i === -1) errors.push(`remove: no DB call ${e.id}`);
      else a.dbCalls.splice(i, 1);
    } else if (e.op === "edit") {
      const i = find(e.id);
      if (i === -1) {
        errors.push(`edit: no DB call ${e.id}`);
        continue;
      }
      const c = a.dbCalls[i];
      if (e.operation) c.operation = e.operation;
      if (e.tables) {
        c.tables = e.tables;
        c.tableConfidence = "exact";
      }
      if (e.columns) c.columns = e.columns;
      if (e.note !== undefined) c.note = e.note;
    } else {
      errors.push(`unknown op ${(e as { op: string }).op}`);
    }
  }
  return errors;
}
