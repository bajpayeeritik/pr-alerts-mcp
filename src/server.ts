import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { analyzePr, applyApiEdits, applyDbEdits, type ApiEdit, type DbEdit } from "./analyzer.js";
import type { Config } from "./config.js";
import { parsePrRef, prKey } from "./github.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildEntries, checkPrereqs, CORALOGIX_DOMAINS, renderPrereqs, setupPrereqs } from "./prereqs.js";
import { renderAnalysis, renderApiList, renderApiListPlain, renderDbList, renderPlan } from "./render.js";
import { StateStore } from "./state.js";

export const SERVER_INSTRUCTIONS = `pr-alerts turns a GitHub pull request into monitoring: the ordered list of API calls the frontend makes, the DB calls the backend makes, and proposed Coralogix + Metabase alerts.

Workflow (follow in order):
0. check_prerequisites: the Coralogix and Metabase MCP servers must be configured in Cursor. If either is missing, offer setup_observability_mcps (preview first, apply only after the user approves). Also confirm you really have tools from both servers.
1. analyze_pr with the PR URL.
2. Show the user the API list, in order, and ask them to correct it (order, missing calls, irrelevant calls). Apply their edits with update_api_calls; call it with confirm=true when they agree. Do the same for DB calls with update_db_calls if they want changes. Never confirm on the user's behalf.
3. generate_alert_plan. It returns DataPrime/Lucene queries for Coralogix and SQL for Metabase plus a checklist.
4. Follow the checklist with the Coralogix and Metabase MCP servers: validate field names, tables and columns, run every query, tune thresholds.
5. Present the final alerts to the user. Create alerts or saved questions only after the user approves.`;

const PrArg = z.string().describe('GitHub PR: URL (https://github.com/org/repo/pull/123), "org/repo#123", or a bare number when github.defaultRepo is configured');

const TRIGGERS = ["page-load", "mount", "effect", "event", "definition", "unknown"] as const;
const DB_OPS = ["read", "insert", "update", "delete", "upsert", "ddl", "unknown"] as const;

export function createServer(config: Config, configSource: string | null): McpServer {
  const server = new McpServer({ name: "pr-alerts", version: "0.1.0" }, { instructions: SERVER_INSTRUCTIONS });
  const store = new StateStore(config.stateDir);

  const keyOf = (pr: string) => prKey(parsePrRef(pr, config.github.defaultRepo));
  const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });
  const load = (pr: string) => {
    const key = keyOf(pr);
    const a = store.get(key);
    if (!a) throw new Error(`No analysis for ${key} yet. Call analyze_pr first.`);
    return a;
  };
  const guard =
    <A,>(fn: (args: A) => Promise<ReturnType<typeof text>> | ReturnType<typeof text>) =>
    async (args: A) => {
      try {
        return await fn(args);
      } catch (e) {
        return text(`Error: ${(e as Error).message}`, true);
      }
    };

  // ---- prerequisites: Coralogix + Metabase MCP servers in Cursor ---------------------------------
  /** Workspace folders whose .cursor/mcp.json to read: explicit > MCP roots > env > cwd (if it looks like a project) */
  const workspaces = async (explicit?: string): Promise<string[]> => {
    if (explicit) return [explicit];
    const out: string[] = [];
    if (server.server.getClientCapabilities()?.roots) {
      try {
        const res = await Promise.race([server.server.listRoots(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 2000))]);
        for (const r of res.roots) if (r.uri.startsWith("file:")) out.push(fileURLToPath(r.uri));
      } catch {
        // client advertised roots but didn't answer; fall through
      }
    }
    if (process.env.PR_ALERTS_WORKSPACE) out.push(process.env.PR_ALERTS_WORKSPACE);
    const cwd = process.cwd();
    if (resolve(cwd) !== resolve(homedir()) && (existsSync(join(cwd, ".cursor")) || existsSync(join(cwd, ".git")))) out.push(cwd);
    return out;
  };
  const prereqSection = async (onlyIfProblem: boolean): Promise<string> => {
    if (!config.localFiles) return onlyIfProblem ? "" : renderPrereqs(checkPrereqs([]), { localFiles: false });
    const report = checkPrereqs(await workspaces());
    if (onlyIfProblem && report.ok) return "";
    return renderPrereqs(report, { localFiles: true });
  };

  server.registerTool(
    "check_prerequisites",
    {
      title: "Check Coralogix + Metabase MCP setup",
      description:
        "Check that the Coralogix and Metabase MCP servers are configured in Cursor (global ~/.cursor/mcp.json and the project's .cursor/mcp.json), and flag common mistakes: placeholders left in, wrong endpoint paths, disabled entries, literal secrets. Run this before the PR workflow. Then confirm you actually have tools from both servers, since configured-but-disabled or signed-out servers expose none.",
      inputSchema: { workspace: z.string().optional().describe("Project folder to check, if not detected automatically") },
      annotations: { readOnlyHint: true },
    },
    guard(async ({ workspace }) => {
      if (!config.localFiles) return text(renderPrereqs(checkPrereqs([]), { localFiles: false }));
      const ws = await workspaces(workspace);
      const report = checkPrereqs(ws);
      return text(`${renderPrereqs(report, { localFiles: true })}${ws.length ? "" : "\n\n_Project folder not detected: only the global config was checked. Pass `workspace` to include a project's .cursor/mcp.json._"}`);
    }),
  );

  server.registerTool(
    "setup_observability_mcps",
    {
      title: "Add Coralogix / Metabase MCP servers to Cursor",
      description:
        "Add the Coralogix and/or Metabase MCP server to Cursor's mcp.json. Call first with apply=false to get a preview, show it to the user, and call again with apply=true ONLY after the user explicitly approves. Never invent the Coralogix domain or Metabase URL; ask the user. Existing entries are never replaced, and the old file is backed up. Coralogix: https://api.<domain>/mgmt/api/v1/mcp (OAuth by default, or an API key read from the CORALOGIX_API_KEY env var). Metabase: <metabase-url>/api/metabase-mcp (Metabase's built-in server, OAuth).",
      inputSchema: {
        scope: z.enum(["project", "global"]).default("project").describe("project = <workspace>/.cursor/mcp.json (shareable via git); global = ~/.cursor/mcp.json"),
        workspace: z.string().optional().describe("Project folder for scope=project, if not detected automatically"),
        coralogixDomain: z.enum(CORALOGIX_DOMAINS).optional().describe("Your Coralogix domain, e.g. eu1.coralogix.com"),
        coralogixAuth: z.enum(["oauth", "apiKey"]).optional().describe("oauth (default, browser sign-in) or apiKey (Authorization: Bearer ${env:CORALOGIX_API_KEY})"),
        coralogixAllowCostlyTools: z.boolean().optional().describe("Also enable Coralogix's Olly tools (x-allow-costly-use). Not needed for pr-alerts."),
        metabaseUrl: z.string().optional().describe("Base URL of your Metabase, e.g. https://metabase.mycorp.internal"),
        apply: z.boolean().optional().describe("Write the file. Only after the user approved the preview."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guard(async ({ scope, workspace, coralogixDomain, coralogixAuth, coralogixAllowCostlyTools, metabaseUrl, apply }) => {
      const opts = { coralogixDomain, coralogixAuth, coralogixAllowCostlyTools, metabaseUrl };
      if (!coralogixDomain && !metabaseUrl) return text("Nothing to add: pass coralogixDomain and/or metabaseUrl (ask the user for them).", true);
      if (!config.localFiles) {
        const entries = buildEntries(opts);
        const snippet = JSON.stringify({ mcpServers: Object.fromEntries(Object.values(entries).map((e) => [e!.name, e!.entry])) }, null, 2);
        return text(`This pr-alerts server is hosted and cannot edit your Cursor config. Add this to ~/.cursor/mcp.json (or the project's .cursor/mcp.json):\n\n\`\`\`json\n${snippet}\n\`\`\`\n\n${Object.values(entries).flatMap((e) => e!.notes).map((n) => `- ${n}`).join("\n")}`);
      }
      const ws = await workspaces(workspace);
      if (scope === "project" && !ws.length) return text("Could not detect the project folder. Pass `workspace` (the folder opened in Cursor), or use scope=global.", true);
      const file = scope === "global" ? join(homedir(), ".cursor", "mcp.json") : join(ws[0], ".cursor", "mcp.json");
      const result = setupPrereqs(file, opts, apply === true, checkPrereqs(ws));
      const head = result.applied
        ? `Updated ${file}${result.backup ? ` (backup: ${result.backup})` : ""}. Added: ${result.added.join(", ")}.`
        : apply
          ? `Nothing written to ${file}: no new servers to add.`
          : `PREVIEW, nothing written yet. Show this to the user; call again with apply=true only after they approve.\nTarget: ${file}${result.added.length ? `\nWould add: ${result.added.join(", ")}` : ""}`;
      return text(
        [head, result.skipped.length ? `Skipped: ${result.skipped.join("; ")}` : "", "", "```json", result.preview, "```", ...result.notes.map((n) => `- ${n}`)].filter((l, i) => l !== "" || i === 2).join("\n"),
      );
    }),
  );

  // ---------------------------------------------------------------------------------------------
  server.registerTool(
    "analyze_pr",
    {
      title: "Analyze a GitHub PR",
      description:
        "Fetch a GitHub pull request and extract (1) the frontend API calls in the order a user triggers them (page load → mount → state changes → user actions), traced through hooks/services to the component that fires them, each marked NEW/CHANGED/unchanged and linked to the backend route when the PR contains it; (2) DB calls added or changed (raw SQL, ORM/repository calls, migrations) with tables and columns; (3) new error log lines. " +
        "Results are cached per PR. After calling this, show the API list to the user and ask them to confirm or correct it before generating alerts.",
      inputSchema: {
        pr: PrArg,
        refresh: z.boolean().optional().describe("Re-fetch and re-analyse even if a cached analysis exists (discards the user's edits)"),
        includeUnchangedApi: z.boolean().optional().describe("Keep unchanged API calls from touched files in the flow for context (default true)"),
        includeUnchangedDb: z.boolean().optional().describe("Also list DB calls the PR did not touch in changed files (default false)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ pr, refresh, includeUnchangedApi, includeUnchangedDb }) => {
      const key = keyOf(pr);
      const cached = store.get(key);
      if (cached && !refresh) {
        return text(`_Cached analysis from ${cached.analyzedAt}${cached.apiCallsConfirmed ? " · API list confirmed" : ""}. Pass refresh=true to re-analyse (drops edits)._\n\n${renderAnalysis(cached)}`);
      }
      const analysis = await analyzePr(pr, config, { includeUnchangedApi, includeUnchangedDb });
      if (!configSource) analysis.warnings.push("No pr-alerts.config.json found: Coralogix fields and service names use defaults. See pr-alerts.config.example.json.");
      store.set(analysis);
      const pre = await prereqSection(true);
      return text(`${pre ? `${pre}\n\n---\n\n` : ""}${renderAnalysis(analysis)}`);
    }),
  );

  // ---------------------------------------------------------------------------------------------
  server.registerTool(
    "review_api_calls",
    {
      title: "Ask the user to review the API list",
      description:
        "Show the current ordered API list for the user to confirm or correct. If the client supports MCP elicitation (and it is enabled in config), this opens a form; otherwise it returns the list and you must ask the user in chat, then apply their answer with update_api_calls.",
      inputSchema: { pr: PrArg },
      annotations: { readOnlyHint: false },
    },
    guard(async ({ pr }) => {
      const a = load(pr);
      const caps = server.server.getClientCapabilities();
      if (config.elicitation && caps?.elicitation) {
        try {
          const res = await server.server.elicitInput(
            {
              message: `API calls for ${a.key}, in order:\n\n${renderApiListPlain(a)}\n\nIs this list correct?`,
              requestedSchema: {
                type: "object",
                properties: {
                  decision: { type: "string", title: "Is the order and content correct?", enum: ["correct", "needs_changes"] },
                  changes: {
                    type: "string",
                    title: "Changes (if any)",
                    description: 'e.g. "remove A3; add POST /api/orders/{id}/notes after A2; move A5 to position 1"',
                  },
                },
                required: ["decision"],
              },
            },
            { timeout: 10 * 60 * 1000 },
          );
          if (res.action !== "accept") return text(`The user ${res.action === "decline" ? "declined" : "dismissed"} the review form. Ask them in chat instead.\n\n${renderApiList(a)}`);
          const content = (res.content ?? {}) as { decision?: string; changes?: string };
          if (content.decision === "correct" && !content.changes?.trim()) {
            a.apiCallsConfirmed = true;
            store.set(a);
            return text(`The user confirmed the API list. Next: generate_alert_plan.\n\n${renderApiList(a)}`);
          }
          return text(
            `The user asked for changes: "${content.changes ?? ""}". Translate them into update_api_calls operations, apply them, then show the result and ask for confirmation again.\n\n${renderApiList(a)}`,
          );
        } catch (e) {
          return text(`Elicitation failed (${(e as Error).message}). Ask the user in chat instead:\n\n${renderApiList(a)}`);
        }
      }
      return text(
        `Ask the user to review this list in chat: is the order right, is anything missing, should anything be removed? Then call update_api_calls with their edits (confirm=true when they agree).\n\n${renderApiList(a)}`,
      );
    }),
  );

  // ---------------------------------------------------------------------------------------------
  server.registerTool(
    "update_api_calls",
    {
      title: "Edit / confirm the API list",
      description:
        "Apply the user's corrections to the ordered API list. Operations run in order. Positions are 1-based. IDs are stable (A1, A2, ...) and never reused. " +
        'Examples: {"op":"remove","id":"A3"} · {"op":"add","method":"POST","path":"/api/orders/:id/notes","position":3,"trigger":"event"} · {"op":"move","id":"A5","position":1} · {"op":"edit","id":"A2","path":"/api/v2/orders"} · {"op":"reorder","ids":["A2","A1","A4"]}. ' +
        "Set confirm=true ONLY when the user has explicitly agreed the list is correct.",
      inputSchema: {
        pr: PrArg,
        operations: z
          .array(
            z.object({
              op: z.enum(["add", "remove", "move", "edit", "reorder"]),
              id: z.string().optional().describe("Target call id for remove/move/edit"),
              ids: z.array(z.string()).optional().describe("Full or partial new order for reorder; unlisted calls keep their order after these"),
              method: z.string().optional().describe("HTTP method for add/edit"),
              path: z.string().optional().describe("Path for add/edit, params as :id or {id}"),
              position: z.number().int().optional().describe("1-based target position for add/move"),
              trigger: z.enum(TRIGGERS).optional(),
              note: z.string().optional(),
            }),
          )
          .default([]),
        confirm: z.boolean().optional().describe("Mark the list as confirmed by the user"),
      },
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    guard(async ({ pr, operations, confirm }) => {
      const a = load(pr);
      const errors = applyApiEdits(a, operations as ApiEdit[]);
      if (operations.length) a.apiCallsConfirmed = false;
      if (confirm) a.apiCallsConfirmed = true;
      store.set(a);
      const status = a.apiCallsConfirmed ? "API list confirmed. Next: generate_alert_plan." : "Show the updated list to the user and ask them to confirm.";
      return text(`${errors.length ? `Some operations failed:\n${errors.map((e) => `- ${e}`).join("\n")}\n\n` : ""}${status}\n\n${renderApiList(a)}`, errors.length > 0 && errors.length === operations.length);
    }),
  );

  // ---------------------------------------------------------------------------------------------
  server.registerTool(
    "update_db_calls",
    {
      title: "Edit / confirm the DB call list",
      description:
        'Apply corrections to the detected DB calls. Examples: {"op":"remove","id":"D2"} · {"op":"edit","id":"D1","tables":["order_items"]} · {"op":"add","operation":"update","tables":["payments"],"columns":["status"],"note":"done by a DB trigger"}.',
      inputSchema: {
        pr: PrArg,
        operations: z
          .array(
            z.object({
              op: z.enum(["add", "remove", "edit"]),
              id: z.string().optional(),
              operation: z.enum(DB_OPS).optional(),
              tables: z.array(z.string()).optional(),
              columns: z.array(z.string()).optional(),
              note: z.string().optional(),
            }),
          )
          .default([]),
        confirm: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false },
    },
    guard(async ({ pr, operations, confirm }) => {
      const a = load(pr);
      const errors = applyDbEdits(a, operations as DbEdit[]);
      if (confirm) a.dbCallsConfirmed = true;
      store.set(a);
      return text(`${errors.length ? `Some operations failed:\n${errors.map((e) => `- ${e}`).join("\n")}\n\n` : ""}${renderDbList(a)}`);
    }),
  );

  // ---------------------------------------------------------------------------------------------
  server.registerTool(
    "generate_alert_plan",
    {
      title: "Generate Coralogix + Metabase alert plan",
      description:
        "Build the alert plan from the confirmed API list and the DB calls: per endpoint, Coralogix DataPrime queries (discovery, status breakdown, error rate, p95/p99 latency) and Lucene alert definitions (5xx spike, error ratio, slow requests, 4xx for mutations, optional PromQL); alerts on new error logs and DB error signatures; per table, Metabase SQL checks (write volume drop/spike, NULLs in written columns, stuck states, slow queries, missing indexes, migration health). " +
        "Returns a checklist for validating everything with the Coralogix and Metabase MCP servers before anything is created. Requires the user to have confirmed the API list (use force only if the user explicitly skips review).",
      inputSchema: {
        pr: PrArg,
        scope: z.enum(["changed", "all"]).optional().describe('"changed" (default): NEW/CHANGED/user-added calls only. "all": also unchanged calls in the flow.'),
        includeDb: z.boolean().optional().describe("Include Metabase DB checks (default true)"),
        force: z.boolean().optional().describe("Generate even though the user has not confirmed the API list"),
      },
      annotations: { readOnlyHint: true },
    },
    guard(async ({ pr, scope, includeDb, force }) => {
      const a = load(pr);
      if (!a.apiCallsConfirmed && !force) {
        return text(
          `The API list for ${a.key} has not been confirmed by the user. Show it to them and ask for corrections first (update_api_calls, confirm=true). If the user explicitly wants to skip the review, call again with force=true.\n\n${renderApiList(a)}`,
        );
      }
      const plan = renderPlan(a, config, scope ?? "changed", includeDb ?? true);
      store.set({ ...a, lastPlan: plan });
      // the plan's checklist depends on both servers: surface problems right at the top
      const pre = await prereqSection(true);
      return text(pre ? `${pre}\n\nThe plan below still works without them, but steps 1-6 of the checklist need both servers; otherwise hand the queries to the user to run manually.\n\n---\n\n${plan}` : plan);
    }),
  );

  // ---------------------------------------------------------------------------------------------
  server.registerTool(
    "get_pr_analysis",
    {
      title: "Get stored PR analysis",
      description: "Return the stored analysis for a PR (after edits) as markdown, or as raw JSON for further processing. Also returns the last generated alert plan if requested.",
      inputSchema: {
        pr: PrArg,
        format: z.enum(["markdown", "json", "plan"]).optional().describe("markdown (default), json, or plan (last generated alert plan)"),
      },
      annotations: { readOnlyHint: true },
    },
    guard(async ({ pr, format }) => {
      const a = load(pr);
      if (format === "json") return text(JSON.stringify(a, null, 2));
      if (format === "plan") return text(a.lastPlan ?? "No plan generated yet. Call generate_alert_plan.");
      return text(renderAnalysis(a));
    }),
  );

  // ---------------------------------------------------------------------------------------------
  server.registerPrompt(
    "pr_alerts",
    {
      title: "PR → API flow → Coralogix & Metabase alerts",
      description: "Walk through a PR: confirm the frontend API flow, review DB calls, and produce validated Coralogix and Metabase alerts.",
      argsSchema: { pr: z.string().describe("GitHub PR URL or org/repo#number") },
    },
    ({ pr }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Set up monitoring for the changes in ${pr}.`,
              "",
              "0. Call pr-alerts `check_prerequisites` and check you have Coralogix and Metabase tools. If one is missing, ask me for the Coralogix domain / Metabase URL and offer `setup_observability_mcps` (preview first; write only after I approve).",
              "1. Call pr-alerts `analyze_pr` for this PR.",
              "2. Show me the frontend API calls in order (as a numbered list with trigger and status) and ask me to correct them: wrong order, missing calls, calls to drop. Apply my answer with `update_api_calls` and repeat until I confirm; only then pass confirm=true.",
              "3. Show the DB calls and ask if any are wrong or missing (`update_db_calls`).",
              "4. Call `generate_alert_plan`.",
              "5. Work through its checklist using the Coralogix MCP (discover application/subsystem and field names, run each DataPrime query, tune thresholds from real traffic, check for existing alerts) and the Metabase MCP (find the database, inspect tables and columns, run each SQL query, fix placeholders).",
              "6. Give me the final list of alerts (tool, name, query, condition, priority) and what you changed. Don't create anything in Coralogix or Metabase until I say so.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  return server;
}
