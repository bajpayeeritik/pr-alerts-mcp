import { buildApiSection, buildDbErrorSection, buildErrorLogSection, renderCoralogixSection } from "./alerts/coralogix.js";
import { inScope, type Scope } from "./alerts/common.js";
import { buildMetabaseChecks, renderMetabaseCheck } from "./alerts/metabase.js";
import type { Config } from "./config.js";
import type { ApiCall, ChangeStatus, PrAnalysis, Trigger } from "./types.js";

const TRIGGER_LABEL: Record<Trigger, string> = {
  "page-load": "page load (SSR/loader)",
  mount: "on mount",
  effect: "on state change",
  event: "user action",
  definition: "API helper (no caller in PR)",
  unknown: "render / unknown",
};
const STATUS_LABEL: Record<ChangeStatus, string> = {
  new: "NEW",
  changed: "CHANGED",
  unchanged: "unchanged",
  removed: "REMOVED",
  "user-added": "ADDED BY USER",
};

const cell = (s: string | undefined) =>
  (s ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");

function where(c: ApiCall): string {
  if (c.callSite) {
    const site = `${c.callSite.file.split("/").pop()}:${c.callSite.line}`;
    const def = c.file ? ` → ${c.file.split("/").pop()}:${c.line}` : "";
    return `${c.component ? c.component + " · " : ""}${site} via \`${c.callSite.via}\`${def}`;
  }
  if (!c.file) return c.note ?? "";
  return `${c.component ? c.component + " · " : ""}${c.file.split("/").pop()}:${c.line}${c.enclosingFunction && c.enclosingFunction !== c.component ? ` (${c.enclosingFunction})` : ""}`;
}

export function renderApiList(a: PrAnalysis): string {
  if (!a.apiCalls.length) return "_No API calls in the list._";
  const rows = a.apiCalls.map(
    (c, i) =>
      `| ${i + 1} | ${c.id} | \`${cell(c.method)} ${cell(c.path)}\`${c.graphqlOperation ? ` (${cell(c.graphqlOperation)})` : ""} | ${TRIGGER_LABEL[c.trigger]} | ${cell(where(c))} | ${STATUS_LABEL[c.status]} | ${cell(c.backendRoute ?? "—")} |`,
  );
  return ["| # | ID | Call | Trigger | Where | Status | Backend route |", "|---|---|---|---|---|---|---|", ...rows].join("\n");
}

/** Plain-text list for elicitation dialogs (no markdown tables) */
export function renderApiListPlain(a: PrAnalysis): string {
  return a.apiCalls
    .map((c, i) => `${i + 1}. [${c.id}] ${c.method} ${c.path} — ${TRIGGER_LABEL[c.trigger]}${c.status !== "unchanged" ? ` (${STATUS_LABEL[c.status]})` : ""}`)
    .join("\n");
}

export function renderDbList(a: PrAnalysis, includeRemoved = true): string {
  const live = a.dbCalls.filter((d) => d.status !== "removed");
  const removed = a.dbCalls.filter((d) => d.status === "removed");
  const out: string[] = [];
  if (live.length) {
    out.push(
      "| ID | Operation | Tables | Columns | Where | Framework | Status | Endpoint |",
      "|---|---|---|---|---|---|---|---|",
      ...live.map(
        (d) =>
          `| ${d.id} | ${d.operation} | ${cell(d.tables.join(", ") || "?")}${d.tableConfidence === "inferred" ? " _(inferred)_" : ""} | ${cell(d.columns.join(", "))} | ${cell(d.file ? `${d.file.split("/").pop()}:${d.line}${d.enclosingFunction ? ` (${d.enclosingFunction})` : ""}` : "user")} | ${cell(d.framework)} | ${STATUS_LABEL[d.status]} | ${cell(d.route ?? "—")} |`,
      ),
    );
  } else {
    out.push("_No new or changed DB calls detected._");
  }
  if (includeRemoved && removed.length) {
    out.push("", `Removed DB access: ${removed.map((d) => `${d.id} ${d.operation} ${d.tables.join(",")} (${d.file?.split("/").pop()})`).join("; ")}`);
  }
  return out.join("\n");
}

export function renderAnalysis(a: PrAnalysis): string {
  const counts = a.files.reduce<Record<string, number>>((acc, f) => ((acc[f.kind] = (acc[f.kind] ?? 0) + 1), acc), {});
  const fileSummary = Object.entries(counts)
    .map(([k, v]) => `${v} ${k}`)
    .join(", ");
  const out: string[] = [
    `## ${a.key} — ${a.pr.title}`,
    `${a.pr.url} · by ${a.pr.author} · ${a.files.length} files analysed (${fileSummary})`,
    "",
    "### 1. Frontend API calls, in the order the user triggers them",
    renderApiList(a),
  ];
  if (a.removedApiCalls.length) {
    out.push("", `Removed by this PR: ${a.removedApiCalls.map((c) => `\`${c.method} ${c.path}\` (${c.file?.split("/").pop()})`).join(", ")}`);
  }
  const linked = new Set(a.apiCalls.map((c) => c.backendRoute).filter(Boolean));
  const orphanRoutes = a.routes.filter((r) => r.status !== "unchanged" && !linked.has(`${r.method} ${r.path}`));
  if (orphanRoutes.length) {
    out.push(
      "",
      `Backend endpoints this PR adds/changes that no listed frontend call reaches: ${orphanRoutes.map((r) => `\`${r.method} ${r.path}\` (${r.file.split("/").pop()}:${r.line}, ${STATUS_LABEL[r.status]})`).join(", ")}`,
    );
  }
  out.push("", "### 2. DB calls (new / changed in this PR)", renderDbList(a));
  if (a.errorLogs.length) {
    out.push("", `### 3. New error/warn log lines (${a.errorLogs.length})`, ...a.errorLogs.map((l) => `- ${l.file.split("/").pop()}:${l.line} [${l.level}] "${l.searchText}"`));
  }
  if (a.warnings.length) out.push("", "### Warnings", ...a.warnings.map((w) => `- ${w}`));
  out.push(
    "",
    "### Next step (for the agent)",
    "Show the API list above to the user, in order, and ask them to confirm it: fix the order, add calls the scan missed (for example ones built dynamically), or remove calls that do not matter. " +
      "Apply their answer with `update_api_calls` (ops: add / remove / move / edit / reorder) and pass `confirm: true` once they agree. " +
      "Offer the same for DB calls via `update_db_calls`. Then call `generate_alert_plan`.",
  );
  return out.join("\n");
}

export function renderPlan(a: PrAnalysis, config: Config, scope: Scope, includeDb: boolean): string {
  const calls = a.apiCalls.filter((c) => inScope(c.status, scope));
  const skipped = a.apiCalls.length - calls.length;
  const dbCalls = includeDb ? a.dbCalls.filter((d) => inScope(d.status, scope)) : [];
  const apiSections = calls.map((c) => buildApiSection(c, a.routes, config));
  const logSection = buildErrorLogSection(a.errorLogs, config);
  const dbErrSection = buildDbErrorSection(dbCalls, config);
  const { checks, notes: mbNotes } = buildMetabaseChecks(dbCalls, config);
  const alertCount = apiSections.reduce((n, s) => n + s.alerts.length, 0) + (logSection?.alerts.length ?? 0) + (dbErrSection?.alerts.length ?? 0);
  const mbAlerts = checks.filter((c) => c.mode === "has-results").length;
  const unknownService = apiSections.some((s) => s.applicationName?.startsWith("<") || s.subsystemName?.startsWith("<"));
  const mbDb = config.metabase.databaseId ?? config.services.find((s) => s.metabaseDatabaseId !== undefined)?.metabaseDatabaseId;

  const out: string[] = [
    `# Alert plan — ${a.key}: ${a.pr.title}`,
    `Scope: ${calls.length} API call(s)${skipped ? ` (${skipped} unchanged call(s) skipped — use scope "all" to include them)` : ""}, ${dbCalls.length} DB call(s) on ${new Set(dbCalls.flatMap((d) => d.tables)).size} table(s), ${a.errorLogs.length} new log line(s).`,
    `Proposed: ${alertCount} Coralogix alert(s), ${mbAlerts} Metabase alert(s), ${checks.length - mbAlerts} Metabase card(s)/one-time check(s).`,
    a.apiCallsConfirmed ? "API list: confirmed by the user." : "API list: NOT confirmed by the user (generated with force).",
    "",
    "## Agent checklist — finish the plan with the Coralogix and Metabase MCP servers",
    "Use the tools those servers expose (names differ between versions: look for DataPrime/log query, list alerts/create alert, list databases/tables/fields, execute SQL/native query, create card/question).",
    "",
    "**Coralogix**",
    `1. ${unknownService ? "Run each endpoint's discovery query to find the real application/subsystem, then replace <APPLICATION>/<SUBSYSTEM>." : "Run each endpoint's discovery query to confirm the application/subsystem."} Check that the configured field names (${config.coralogix.fields.method}, ${config.coralogix.fields.path}, ${config.coralogix.fields.status}, ${config.coralogix.fields.latency}) exist in sampled logs; rewrite the queries if they differ.`,
    "2. Run every DataPrime query over the last 24h (or since the PR's preview/staging deploy). A query that errors or returns nothing gets fixed or dropped, with a note why.",
    "3. Use real traffic to tune thresholds: put the threshold above the busiest normal window you see.",
    "4. List existing alerts and skip anything that already covers the same endpoint and condition.",
    "",
    "**Metabase**",
    `5. Find the right database${mbDb !== undefined ? ` (configured id ${mbDb})` : ""}, then inspect each table's columns: confirm table names marked _(inferred)_ and the timestamp columns (${config.metabase.timestampColumns.created[0]}, ${config.metabase.timestampColumns.updated[0]}); substitute real names.`,
    "6. Run each SQL query once (they are read-only SELECTs). Fix syntax for the actual dialect. Replace <FLOOR> and state placeholders using what the data shows.",
    "",
    "**Finish**",
    "7. Show the user the validated alerts as a table (name, tool, query, condition, priority) and what you changed and why. Do NOT create alerts, saved questions or dashboards until the user approves; after approval, create them through the MCP tools and report the links/ids.",
    "",
  ];

  if (apiSections.length || logSection || dbErrSection) {
    out.push("## Coralogix");
    for (const s of apiSections) {
      const call = calls.find((c) => c.id === s.ref)!;
      const header = `Trigger: ${TRIGGER_LABEL[call.trigger]} · ${STATUS_LABEL[call.status]} · ${call.backendRoute ? `backend: \`${call.backendRoute}\`` : "backend route not found in PR"}${call.note ? ` · note: ${call.note}` : ""}`;
      out.push("", renderCoralogixSection(s, header));
    }
    if (logSection) out.push("", renderCoralogixSection(logSection, ""));
    if (dbErrSection) out.push("", renderCoralogixSection(dbErrSection, ""));
  }

  if (includeDb) {
    out.push("", "## Metabase (DB alerts)");
    if (!checks.length) out.push("_No DB checks: no new or changed DB calls in scope._");
    const byTable = new Map<string, typeof checks>();
    for (const c of checks) byTable.set(c.table, [...(byTable.get(c.table) ?? []), c]);
    for (const [table, list] of byTable) {
      const ops = [...new Set(dbCalls.filter((d) => d.tables.includes(table)).map((d) => d.operation))].join(", ");
      out.push("", `### ${table} (${ops})`);
      for (const c of list) out.push("", renderMetabaseCheck(c));
    }
    for (const n of mbNotes) out.push("", `> ${n}`);
  }

  return out.join("\n");
}
