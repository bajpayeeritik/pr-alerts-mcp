# pr-alerts — MCP server for Cursor

Give it a GitHub PR. It finds:

1. **The frontend API calls, in the order a user triggers them**: page load, then on mount, then on state change, then user actions. Calls are traced through hooks, service modules and barrel files back to the component that fires them, marked **NEW / CHANGED / unchanged**, and linked to the backend route when the PR contains it (REST or GraphQL).
2. **A review step.** The agent shows you the list and you fix the order, add calls it missed, or drop ones that don't matter. Nothing goes further until you confirm.
3. **The DB calls** the PR adds or changes: raw SQL, JPA/Spring Data, Hibernate, Prisma, TypeORM, Sequelize, Mongoose, Knex, Drizzle, SQLAlchemy, Django ORM, GORM, MongoDB, and migrations (Flyway/Liquibase/Rails/Alembic/Knex/Django/Prisma schema). Each comes with its tables, columns and the endpoint that triggers it.
4. **An alert plan** that the agent then validates using your **Coralogix MCP** and **Metabase MCP**:
   - Coralogix, per endpoint: a DataPrime discovery query (finds the real application/subsystem and field names), status breakdown, error-rate and p95/p99 latency queries, and Lucene alert definitions (5xx spike, error ratio, slow requests, 4xx for mutations, traffic-stopped for on-load calls, optional PromQL). Also alerts on new `log.error(...)` lines added in the PR and on DB error signatures (deadlocks, constraint violations, pool exhaustion).
   - Metabase, per table: read-only SQL built for Metabase's *alert when the question has results* condition. Covers write-volume drop/spike vs a 7-day baseline, NULLs in columns the PR writes, rows stuck in a state, slow queries (`pg_stat_statements` / `performance_schema`), missing indexes on new filter columns, and migration health (new columns being populated, unused new indexes).

Your Cursor agent ties the three MCP servers together. pr-alerts never creates alerts itself: the agent proposes them, and creates them through the Coralogix/Metabase MCPs only after you approve.

---

## Install in Cursor

**Public link:** https://github.com/bajpayeeritik/pr-alerts-mcp. It is also published on [npm](https://www.npmjs.com/package/pr-alerts-mcp) and the [official MCP Registry](https://registry.modelcontextprotocol.io/) as `io.github.bajpayeeritik/pr-alerts-mcp`.

### Quickest: one entry in `mcp.json` (npm)

Add this to **Cursor Settings → MCP → Add new MCP server** (`~/.cursor/mcp.json`), or commit it as `.cursor/mcp.json` in your repo:

```json
{
  "mcpServers": {
    "pr-alerts": {
      "command": "npx",
      "args": ["-y", "pr-alerts-mcp"],
      "env": { "GITHUB_TOKEN": "${env:GITHUB_TOKEN}" }
    }
  }
}
```

Cursor starts it on your machine (Node 20+), and nothing is hosted. The npm package has **zero dependencies**: it is one bundled file, published by GitHub Actions with [npm provenance](https://docs.npmjs.com/generating-provenance-statements) (check the "Provenance" badge on its npm page). To pin a version, use `"pr-alerts-mcp@0.1.1"`. Then add the skill (below), so the agent knows the workflow and can set up Coralogix and Metabase.

If your network blocks the npm registry, use the release files instead.

### Release files (no npm needed)

The [Releases](https://github.com/bajpayeeritik/pr-alerts-mcp/releases/latest) page has two files plus checksums:

| File | What it is |
|---|---|
| `pr-alerts-skill.zip` | The **Cursor skill**: workflow instructions for the agent, setup steps for the Coralogix and Metabase MCPs, and a verified installer for the server. |
| `pr-alerts-mcp.mjs` | The **MCP server**, as one self-contained file that runs with Node 20+. No npm install. |
| `SHA256SUMS` | Checksums for both files. |

### 1. Add the skill

Unzip `pr-alerts-skill.zip` into your skills folder, so you end up with `~/.cursor/skills/pr-alerts/SKILL.md` (all projects) or `<repo>/.cursor/skills/pr-alerts/SKILL.md` (one project, shareable through git). If you use the open-source `skills` CLI, this does the same:

```powershell
npx skills add bajpayeeritik/pr-alerts-mcp -a cursor
```

### 2. Let the agent install the rest

In Cursor chat:

> Set up pr-alerts and its Coralogix and Metabase MCP servers

The skill has the agent:
1. Run `install-pr-alerts.mjs` in **preview** mode. It downloads the server from the latest release, checks it against `SHA256SUMS` (refusing any mismatch), and shows the `mcp.json` change.
2. Install it **after you approve**, backing up `mcp.json`, then verify provenance with `gh attestation verify` if the `gh` CLI is installed.
3. Ask for your **Coralogix domain** and **Metabase URL**, then add those servers the same way: preview first, write only after you approve.
4. Have you enable the servers and sign in (Cursor Settings → MCP), then check that all three servers' tools are visible.

Prefer to do it by hand? [skills/pr-alerts/references/mcp-setup.md](skills/pr-alerts/references/mcp-setup.md) has the exact `mcp.json` entries for all three servers, plus troubleshooting.

### Verify what you downloaded

```powershell
Get-FileHash pr-alerts-mcp.mjs -Algorithm SHA256
```

The hash must match `SHA256SUMS`. To prove the file was built by this repo's GitHub Actions from a public commit (Sigstore-signed build provenance), run:

```powershell
gh attestation verify pr-alerts-mcp.mjs --repo bajpayeeritik/pr-alerts-mcp
```

Every commit is checked by CI: tests on Linux and Windows, `npm audit`, registry signature checks, CodeQL security scanning, and dependency review. See [SECURITY.md](SECURITY.md) for exactly what the server reads and writes on your machine.

### Hosted alternative (for teams that can run an internal server)

Deploy once (below), and everyone adds a URL instead of a file:

```json
{
  "mcpServers": {
    "pr-alerts": {
      "url": "https://pr-alerts.your-company.internal/mcp",
      "headers": { "x-api-key": "${env:PR_ALERTS_API_KEY}", "x-github-token": "${env:GITHUB_TOKEN}" }
    }
  }
}
```

`node scripts/install-link.mjs <url>` prints a one-click "Add to Cursor" link for that. It never embeds secrets: users set `PR_ALERTS_API_KEY` and `GITHUB_TOKEN` in their environment.

---

## Deploy the hosted server (once)

```powershell
docker build -t pr-alerts-mcp .
```

```powershell
docker run -d -p 8787:8787 -e PR_ALERTS_API_KEY=<team key> -e GITHUB_TOKEN=<optional org read token> -e PR_ALERTS_CONFIG_JSON="$(Get-Content pr-alerts.config.json -Raw)" -v pr-alerts-data:/data pr-alerts-mcp
```

Put it behind your internal HTTPS ingress, then point Cursor at `https://<host>/mcp`. Health check: `GET /healthz`.

| Env var | Purpose |
|---|---|
| `PR_ALERTS_API_KEY` | Shared key clients send as `x-api-key` (or `Authorization: Bearer`). Set it: without it anyone who can reach the port can use the server's GitHub token. |
| `GITHUB_TOKEN` | Default token when a client sends no `x-github-token`. |
| `GITHUB_API_URL` | GitHub Enterprise API base (auto-derived from GHE PR URLs otherwise). |
| `PR_ALERTS_CONFIG_JSON` / `PR_ALERTS_CONFIG` | Team config inline, or a path to it. |
| `PR_ALERTS_STATE_DIR` | Where review edits are saved (default `/data/state` in the image). |
| `PORT` | Default 8787. |

The server runs in stateless mode: any instance can serve any request, so it scales horizontally if the state directory is shared.

---

## Using it

Type `/pr_alerts` in Cursor chat (the bundled prompt), or just say:

> Set up alerts for https://github.com/acme/shop/pull/1234

The agent then:

0. **`check_prerequisites`** looks for the Coralogix and Metabase MCP servers in Cursor's config (global and project). If one is missing, the agent asks for your Coralogix domain / Metabase URL and offers **`setup_observability_mcps`**: it shows you the exact JSON and writes it only after you approve. It then confirms it really has tools from both, since a configured server that is disabled or signed out shows none. `analyze_pr` and `generate_alert_plan` repeat the check and warn at the top if something is still missing.
   - Coralogix: `https://api.<domain>/mgmt/api/v1/mcp`, with OAuth by default (browser sign-in) or an API key read from `${env:CORALOGIX_API_KEY}`.
   - Metabase: `<your-metabase>/api/metabase-mcp` (Metabase's built-in server, OAuth). Community Metabase MCP servers are detected too.
1. **`analyze_pr`** shows the ordered API list, DB calls and new error logs.
2. **You review it.** Answer in plain words ("A3 happens before A1, drop A5, add `GET /api/v2/orders/{id}/timeline` after A2"). The agent applies it with **`update_api_calls`** / **`update_db_calls`** and confirms only when you say so.
3. **`generate_alert_plan`** returns queries plus a checklist.
4. The agent works the checklist with the Coralogix MCP (discover app/subsystem and field names, run each DataPrime query, tune thresholds from real traffic, skip duplicates of existing alerts) and the Metabase MCP (find the database, inspect columns, run each SQL query, fix placeholders).
5. You get a final table of alerts, and they're created once you approve.

| Tool | What it does |
|---|---|
| `check_prerequisites` | Is the Coralogix MCP / Metabase MCP configured in Cursor? Flags placeholders, wrong endpoints, disabled entries, literal secrets. |
| `setup_observability_mcps` | Adds whichever is missing to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global): preview first, writes only with `apply: true`, backs up the old file, never replaces existing entries. |
| `analyze_pr` | Fetch and analyse a PR (cached; `refresh: true` re-runs). |
| `review_api_calls` | Show the list for confirmation (uses an MCP elicitation form if enabled and supported; otherwise asks in chat). |
| `update_api_calls` | `add` / `remove` / `move` / `edit` / `reorder`, plus `confirm: true`. IDs (A1, A2…) are stable. |
| `update_db_calls` | `add` / `remove` / `edit` DB calls. |
| `generate_alert_plan` | Coralogix + Metabase plan. Refuses until the API list is confirmed (`force` overrides). `scope: "all"` includes unchanged calls. |
| `get_pr_analysis` | Current state as markdown, JSON, or the last plan. |

---

## Team config (`pr-alerts.config.json`)

Optional, but it makes the output much more accurate. Copy `pr-alerts.config.example.json`. Lookup order: `PR_ALERTS_CONFIG_JSON`, `PR_ALERTS_CONFIG`, `./pr-alerts.config.json`, `~/.pr-alerts-mcp/config.json`.

- **`services`** maps backend paths / API prefixes to Coralogix `applicationName`/`subsystemName` and a Metabase database id. This removes the `<APPLICATION>`/`<SUBSYSTEM>` placeholders.
- **`coralogix.fields`** holds your log field names (`$d.http.path`, `$d.http.status_code`…). Set `route` if your logs carry the route template (`/api/orders/{id}`): queries then match it exactly instead of by regex. Set `graphqlOperation` if your logs record the GraphQL operation name. Set `source: "spans"` to query APM spans instead of logs.
- **`coralogix.metrics`** is your request-latency histogram (e.g. Spring's `http_server_requests_seconds`), which adds PromQL metric alerts.
- **`metabase`** sets the dialect (`postgres` / `mysql`), schema, timestamp column names, baseline window and slow-query threshold.
- **`paths`**, **`apiClients`**, **`apiFunctions`** cover custom folder layouts and in-house HTTP wrappers (e.g. `apiClient.get(...)`, `request('/x')`).
- **`elicitation: true`** turns on the form-based review dialog. It is off by default because some Cursor builds hang on elicitation (notably on Windows), and it is always off in hosted mode.

---

## What it detects

**Frontend calls:** `fetch` / `window.fetch` / `$fetch` / `useFetch`, axios (incl. `axios.create({ baseURL })` instances), ky, superagent, Angular `HttpClient`, `XMLHttpRequest`, SWR, React Query (`queryFn` / `mutationFn`), RTK Query endpoints + generated hooks, Apollo/urql GraphQL (`useQuery(DOC)`, `client.mutate`), `EventSource`, `WebSocket`, and custom wrappers (`request('/x')`, `apiGet(...)`). Covers React/Next, Vue/Nuxt (SFC), Svelte, Astro and Angular. URLs are resolved through constants, template literals, concatenation and URL maps, with params shown as `:id`.

**Ordering:** files go pages/routes, then components, then hooks, then services. Within a file: SSR/loader, mount effects, dependency effects, event handlers, then line order. A helper like `const load = useCallback(...)` that's called from `useEffect` inherits "on mount". The order is a best effort, which is why you review it.

**Backend routes:** Spring MVC, JAX-RS, Micronaut, ASP.NET, NestJS, Express/Koa/Fastify/Hono, Next.js route handlers and API routes, FastAPI, Flask, Django, gin/echo/chi/gorilla/net/http, Rails, plus GraphQL resolvers (NestJS/type-graphql, Spring for GraphQL, Netflix DGS, Strawberry).

**Known limits:** dynamic URLs built at runtime show as `{expr}` placeholders. Table names derived from entity/model names are marked *inferred*, so the agent confirms them in Metabase. Calls made only through unchanged code outside the PR (and its direct imports) are not seen. Add them in the review step.

---

## Development

```powershell
npm install
```

```powershell
npm test
```

```powershell
npm run bundle
```

`npm run dev` runs from source over stdio. `node dist/pr-alerts-mcp.mjs --http` (or `PR_ALERTS_HTTP=1`) starts hosted mode locally. `npm run inspect` opens the MCP Inspector.
