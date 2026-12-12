---
name: pr-alerts
description: Turn a GitHub pull request into monitoring. Finds the ordered frontend API calls and the DB calls a PR changes, has the user confirm them, then builds and validates Coralogix and Metabase alerts. Use when the user asks to set up alerts, monitoring or observability for a PR, or asks to install the pr-alerts, Coralogix or Metabase MCP servers in Cursor.
---

# pr-alerts: PR → API flow → Coralogix & Metabase alerts

This skill drives three MCP servers:

| Server | What it gives you | How to tell it is loaded |
|---|---|---|
| **pr-alerts** | PR analysis, review loop, alert plan | tools `analyze_pr`, `update_api_calls`, `generate_alert_plan`, `check_prerequisites` |
| **Coralogix** | DataPrime / log queries, alerts | Coralogix tools (query logs, list/create alerts) |
| **Metabase** | databases, tables, SQL, questions | Metabase tools (list databases, execute SQL/query, create card) |

## Step 1: Make sure all three servers are installed

Look at the tools you have before anything else.

### pr-alerts missing
Tell the user it needs to be installed, and that it runs locally on their machine (Node 20+, no server). There are two ways; ask which they prefer, defaulting to **A** unless their network blocks the npm registry.

**A. npm (simplest).** Propose this `mcp.json` entry (global `~/.cursor/mcp.json` or project `.cursor/mcp.json`), and write it only after they approve:
```json
{ "mcpServers": { "pr-alerts": { "command": "npx", "args": ["-y", "pr-alerts-mcp"], "env": { "GITHUB_TOKEN": "${env:GITHUB_TOKEN}" } } } }
```
The package is published by GitHub Actions with npm provenance and has no dependencies. Keep any servers already in the file.

**B. Verified release file (no npm registry access needed):**
1. Run the bundled installer in **preview** mode and show the user its output:
   ```
   node <this-skill-folder>/scripts/install-pr-alerts.mjs
   ```
   It downloads the latest release from GitHub, checks the file against the release's `SHA256SUMS`, and prints the `mcp.json` change it would make. It writes nothing.
2. Only after the user approves, run it again with `--apply` (add `--scope project --workspace <folder>` for a project-only install). It saves the server to `~/.cursor/pr-alerts/`, backs up `mcp.json`, and adds a `"pr-alerts"` entry.
3. If the `gh` CLI is available, also verify where the file came from:
   ```
   gh attestation verify ~/.cursor/pr-alerts/pr-alerts-mcp.mjs --repo bajpayeeritik/pr-alerts-mcp
   ```
   This proves the file was built by the project's GitHub Actions from a public commit. If verification fails, stop and tell the user. Do not use the file.
After either option, ask the user to reload Cursor (or toggle the server on in **Cursor Settings → MCP**). Then continue.

### Coralogix or Metabase missing
- If pr-alerts is loaded, call **`check_prerequisites`**. If something is missing, ask the user for their **Coralogix domain** (one of `us1|us2|us3|eu1|eu2|ap1|ap2|ap3.coralogix.com`, `gov1.coralogixgov.us`) and their **Metabase URL**. Then call **`setup_observability_mcps`** with `apply: false`, show the preview, and call it again with `apply: true` only after they approve.
- Otherwise follow [references/mcp-setup.md](references/mcp-setup.md) and edit `mcp.json` by hand, with the same rule: show the change, write it only after approval.
- Never guess the domain or URL. Never write an API key into `mcp.json`: use `${env:NAME}` references.
- After adding servers, the user must enable them in **Cursor Settings → MCP** and complete the browser sign-in (both use OAuth by default). A configured server that is disabled or signed out shows **no tools**. Re-check your tool list before moving on.

If the user cannot install Coralogix or Metabase, you can still run the workflow: they will run the generated queries themselves.

## Step 2: The workflow

1. **`analyze_pr`** with the PR URL. Show the user the API list as a numbered list with trigger (page load / on mount / user action) and status (NEW / CHANGED / unchanged), plus the DB calls.
2. **Review.** Ask the user to correct the order, add calls the scan missed, and drop irrelevant ones. Translate their answer into **`update_api_calls`** operations (`add`, `remove`, `move`, `edit`, `reorder`). Repeat until they say it is right, and only then pass `confirm: true`. Do the same for DB calls with **`update_db_calls`** if they want changes. **Never confirm on the user's behalf.**
3. **`generate_alert_plan`**. It returns DataPrime + Lucene queries for Coralogix, SQL for Metabase, and an agent checklist.
4. **Validate with Coralogix:**
   - Run each endpoint's discovery query to find the real application/subsystem, and replace any `<APPLICATION>` / `<SUBSYSTEM>` placeholders.
   - Check the log field names in a sample; rewrite queries if they differ.
   - Run every DataPrime query over the last 24h. Fix or drop any that error or return nothing, and say why.
   - Set thresholds above the busiest normal window you see.
   - List existing alerts and skip duplicates.
5. **Validate with Metabase:**
   - Find the database, then inspect each table's columns. Confirm table names marked *inferred* and the timestamp columns.
   - Run each SQL query once (they are read-only SELECTs). Replace `<FLOOR>` / `<INTERMEDIATE_STATE>` using real data.
6. **Present** a final table: tool, name, query, condition, priority, plus what you changed and why.
7. **Create** alerts, saved questions or dashboards through the Coralogix/Metabase MCP tools **only after the user approves**. Report the ids or links.

## Rules
- Read-only until the user approves: queries are fine; creating alerts, cards or config changes is not.
- Keep secrets out of files and chat. Tokens come from environment variables (`GITHUB_TOKEN`, `CORALOGIX_API_KEY`).
- The API order is a best-effort static analysis; the user's correction wins.
- If `analyze_pr` reports a GitHub 401/404, the user needs `GITHUB_TOKEN` (fine-grained, read access to Contents + Pull requests) in the pr-alerts `env`, or a `gh auth login`.
