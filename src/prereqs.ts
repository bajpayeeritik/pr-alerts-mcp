import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Checks that the Coralogix and Metabase MCP servers are configured in Cursor, and can add them.
 *
 * An MCP server cannot see which other servers the client has loaded, so this reads Cursor's config files:
 *   global   ~/.cursor/mcp.json
 *   project  <workspace>/.cursor/mcp.json
 * The agent then confirms it really has tools from both servers (enabled + signed in).
 */

export const CORALOGIX_DOMAINS = [
  "us1.coralogix.com",
  "us2.coralogix.com",
  "us3.coralogix.com",
  "eu1.coralogix.com",
  "eu2.coralogix.com",
  "ap1.coralogix.com",
  "ap2.coralogix.com",
  "ap3.coralogix.com",
  "gov1.coralogixgov.us",
] as const;

export type Dependency = "coralogix" | "metabase";

export interface ServerEntry {
  url?: string;
  command?: string;
  args?: string[];
  headers?: Record<string, string>;
  env?: Record<string, string>;
  disabled?: boolean;
  [k: string]: unknown;
}

export interface DependencyStatus {
  found: boolean;
  name?: string;
  file?: string;
  scope?: "global" | "project";
  transport?: "remote" | "local";
  issues: string[];
}

export interface PrereqReport {
  coralogix: DependencyStatus;
  metabase: DependencyStatus;
  filesChecked: Array<{ path: string; scope: "global" | "project"; exists: boolean; error?: string }>;
  ok: boolean;
}

/** JSON with // and /* *\/ comments and trailing commas (Cursor tolerates them); strings are left alone */
export function parseJsonc(text: string): unknown {
  let out = "";
  let i = 0;
  let inStr = false;
  while (i < text.length) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === "\\") {
        out += text[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out.replace(/,\s*([}\]])/g, "$1"));
}

function haystack(name: string, e: ServerEntry): string {
  return [name, e.url ?? "", e.command ?? "", ...(e.args ?? [])].join(" ").toLowerCase();
}

export function classifyEntry(name: string, e: ServerEntry): Dependency | null {
  const h = haystack(name, e);
  if (h.includes("coralogix")) return "coralogix";
  if (h.includes("metabase")) return "metabase";
  return null;
}

function issuesFor(dep: Dependency, e: ServerEntry): string[] {
  const issues: string[] = [];
  const url = e.url ?? "";
  if (e.disabled === true) issues.push('entry has "disabled": true');
  if (/<[A-Z_-]+>|\{your-|example\.com/i.test(JSON.stringify(e))) issues.push("still contains a placeholder (e.g. <CORALOGIX_DOMAIN> or {your-metabase...}); replace it with the real value");
  const literalSecret = Object.entries(e.headers ?? {}).find(([k, v]) => /authorization|api-key|token/i.test(k) && !/\$\{env:/.test(v) && !/<[^>]+>/.test(v));
  if (literalSecret) issues.push(`header "${literalSecret[0]}" holds a literal secret; prefer "\${env:NAME}" so the key is not stored in the file`);
  if (dep === "coralogix" && url) {
    if (!/^https:\/\/api\.[\w.-]+\/mgmt\/api\/v1\/mcp\/?$/.test(url)) issues.push(`URL does not look like the Coralogix MCP endpoint (https://api.<domain>/mgmt/api/v1/mcp): ${url}`);
    else {
      const domain = /^https:\/\/api\.([\w.-]+)\/mgmt/.exec(url)?.[1];
      if (domain && !(CORALOGIX_DOMAINS as readonly string[]).includes(domain)) issues.push(`unrecognised Coralogix domain "${domain}" (known: ${CORALOGIX_DOMAINS.join(", ")})`);
    }
  }
  if (dep === "metabase" && url) {
    if (/\/api\/mcp\/?$/.test(url)) issues.push(`Metabase's built-in MCP endpoint is /api/metabase-mcp, not /api/mcp: ${url}`);
    else if (!/\/api\/metabase-mcp\/?$/.test(url)) issues.push(`URL is not Metabase's built-in endpoint (/api/metabase-mcp); fine if this is a community Metabase MCP server: ${url}`);
  }
  return issues;
}

export function configPaths(workspaces: string[]): Array<{ path: string; scope: "global" | "project" }> {
  const out: Array<{ path: string; scope: "global" | "project" }> = [{ path: join(homedir(), ".cursor", "mcp.json"), scope: "global" }];
  for (const w of new Set(workspaces.map((p) => resolve(p)))) out.push({ path: join(w, ".cursor", "mcp.json"), scope: "project" });
  return out;
}

export function checkPrereqs(workspaces: string[], paths = configPaths(workspaces)): PrereqReport {
  const report: PrereqReport = {
    coralogix: { found: false, issues: [] },
    metabase: { found: false, issues: [] },
    filesChecked: [],
    ok: false,
  };
  // project entries override global ones in Cursor, so read project files last
  const ordered = [...paths.filter((p) => p.scope === "global"), ...paths.filter((p) => p.scope === "project")];
  for (const { path, scope } of ordered) {
    if (!existsSync(path)) {
      report.filesChecked.push({ path, scope, exists: false });
      continue;
    }
    try {
      const json = parseJsonc(readFileSync(path, "utf8")) as { mcpServers?: Record<string, ServerEntry> };
      report.filesChecked.push({ path, scope, exists: true });
      for (const [name, entry] of Object.entries(json.mcpServers ?? {})) {
        const dep = classifyEntry(name, entry);
        if (!dep) continue;
        report[dep] = { found: true, name, file: path, scope, transport: entry.url ? "remote" : "local", issues: issuesFor(dep, entry) };
      }
    } catch (e) {
      report.filesChecked.push({ path, scope, exists: true, error: `not valid JSON: ${(e as Error).message}` });
    }
  }
  report.ok = report.coralogix.found && report.metabase.found && !hasBlocking(report.coralogix) && !hasBlocking(report.metabase);
  return report;
}

const hasBlocking = (s: DependencyStatus) => s.issues.some((i) => /disabled|placeholder|does not look like|not \/api\/mcp|not valid/.test(i));

// ---- setup -------------------------------------------------------------------------------------------

function readIfExists(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export interface SetupOptions {
  coralogixDomain?: (typeof CORALOGIX_DOMAINS)[number];
  coralogixAuth?: "oauth" | "apiKey";
  /** Enable Coralogix's costly Olly tools (x-allow-costly-use). Not needed for pr-alerts. */
  coralogixAllowCostlyTools?: boolean;
  /** Base URL of your Metabase, e.g. https://metabase.mycorp.internal */
  metabaseUrl?: string;
}

export function buildEntries(opts: SetupOptions): Partial<Record<Dependency, { name: string; entry: ServerEntry; notes: string[] }>> {
  const out: Partial<Record<Dependency, { name: string; entry: ServerEntry; notes: string[] }>> = {};
  if (opts.coralogixDomain) {
    const headers: Record<string, string> = {};
    if (opts.coralogixAuth === "apiKey") headers.Authorization = "Bearer ${env:CORALOGIX_API_KEY}";
    if (opts.coralogixAllowCostlyTools) headers["x-allow-costly-use"] = "true";
    out.coralogix = {
      name: "coralogix",
      entry: { url: `https://api.${opts.coralogixDomain}/mgmt/api/v1/mcp`, ...(Object.keys(headers).length ? { headers } : {}) },
      notes:
        opts.coralogixAuth === "apiKey"
          ? ["Set the CORALOGIX_API_KEY environment variable (a Team or Personal API key) and restart Cursor."]
          : ["Uses OAuth: Cursor opens a browser to sign in to Coralogix the first time the server starts."],
    };
  }
  if (opts.metabaseUrl) {
    const base = opts.metabaseUrl.trim().replace(/\/+$/, "").replace(/\/api\/metabase-mcp$/, "");
    if (!/^https?:\/\/[^/\s]+/i.test(base)) throw new Error(`metabaseUrl must be the base URL of your Metabase, e.g. https://metabase.mycorp.internal (got "${opts.metabaseUrl}")`);
    out.metabase = {
      name: "metabase",
      entry: { url: `${base}/api/metabase-mcp` },
      notes: ["Uses Metabase's built-in OAuth: approve the consent page on first connect. An admin can turn the MCP server off under Admin > AI > MCP."],
    };
  }
  return out;
}

export interface SetupResult {
  file: string;
  applied: boolean;
  added: string[];
  skipped: string[];
  backup?: string;
  preview: string;
  notes: string[];
}

/** Merge entries into an mcp.json. With apply=false nothing is written (preview only). */
export function setupPrereqs(file: string, opts: SetupOptions, apply: boolean, existing: PrereqReport): SetupResult {
  const entries = buildEntries(opts);
  let json: { mcpServers?: Record<string, ServerEntry>; [k: string]: unknown } = {};
  let hadComments = false;
  // Read once; the backup and the "unchanged since we read it" check both use this copy (no check-then-use race)
  const original = readIfExists(file);
  if (original !== null) {
    json = parseJsonc(original) as typeof json; // throws on invalid JSON: never overwrite a file we can't read
    hadComments = /(^|[^:"])\/\/|\/\*/.test(original);
  }
  json.mcpServers = json.mcpServers ?? {};
  const added: string[] = [];
  const skipped: string[] = [];
  const notes: string[] = [];
  for (const dep of ["coralogix", "metabase"] as const) {
    const e = entries[dep];
    if (!e) continue;
    if (existing[dep].found) {
      skipped.push(`${dep} (already configured as "${existing[dep].name}" in ${existing[dep].file})`);
      continue;
    }
    let name = e.name;
    while (json.mcpServers[name]) name += "-1";
    json.mcpServers[name] = e.entry;
    added.push(name);
    notes.push(...e.notes);
  }
  if (hadComments) notes.push("The existing file has comments; they are not preserved when the file is rewritten (a backup is kept).");
  const preview = JSON.stringify(json, null, 2);
  let backup: string | undefined;
  if (apply && added.length) {
    mkdirSync(dirname(file), { recursive: true });
    if (readIfExists(file) !== original) throw new Error(`${file} changed while preparing the update; nothing was written. Run the setup again.`);
    if (original !== null) {
      backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      writeFileSync(backup, original, { flag: "wx" });
    }
    writeFileSync(file, preview + "\n");
    notes.push("Open Cursor Settings → MCP and make sure the new servers are enabled (toggle on, sign in when prompted).");
  }
  return { file, applied: apply && added.length > 0, added, skipped, backup, preview, notes };
}

// ---- rendering -----------------------------------------------------------------------------------------

export function renderPrereqs(r: PrereqReport, opts: { localFiles: boolean }): string {
  const line = (dep: Dependency, label: string) => {
    const s = r[dep];
    if (!s.found) return `- ❌ **${label} MCP**: not found in Cursor's mcp.json`;
    const icon = s.issues.length ? (hasBlocking(s) ? "⚠️" : "✅") : "✅";
    return `- ${icon} **${label} MCP**: "${s.name}" (${s.transport}, ${s.scope}: ${s.file})${s.issues.map((i) => `\n  - ${i}`).join("")}`;
  };
  const out = ["### Prerequisites: Coralogix + Metabase MCP servers in Cursor"];
  if (!opts.localFiles) {
    out.push(
      "This pr-alerts server is hosted, so it cannot read your Cursor config. Check that your tool list includes Coralogix tools (DataPrime/log queries, alerts) and Metabase tools (databases, SQL). If either is missing, add it with the snippets from `setup_observability_mcps`.",
    );
    return out.join("\n");
  }
  out.push(line("coralogix", "Coralogix"), line("metabase", "Metabase"));
  const unreadable = r.filesChecked.filter((f) => f.error);
  for (const f of unreadable) out.push(`- ⚠️ ${f.path}: ${f.error}`);
  out.push(`_Checked: ${r.filesChecked.map((f) => `${f.path}${f.exists ? "" : " (missing)"}`).join(", ")}_`);
  out.push(
    "",
    r.ok
      ? "Config looks right. **Agent:** confirm you actually have tools from both servers; a server that is configured but disabled or not signed in exposes no tools. If one is missing, tell the user to enable it in Cursor Settings → MCP."
      : "**Agent:** tell the user what is missing and offer to add it with `setup_observability_mcps`. Ask them for their Coralogix domain (e.g. eu1.coralogix.com) and their Metabase URL, show the preview, and apply only after they approve.",
  );
  return out.join("\n");
}
