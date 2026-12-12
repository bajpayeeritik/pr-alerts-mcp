# Installing the three MCP servers in Cursor (manual)

All three go in one file: **global** `~/.cursor/mcp.json` (all projects) or **project** `<repo>/.cursor/mcp.json` (shared with the team through git). Keep any servers already in the file. Show the user the final JSON and write it only after they approve. Then reload Cursor and enable each server in **Cursor Settings → MCP**.

## 1. pr-alerts (runs locally, needs Node 20+)

Prefer `scripts/install-pr-alerts.mjs`, which downloads the release and verifies its checksum. Manual equivalent:

1. Download `pr-alerts-mcp.mjs` and `SHA256SUMS` from https://github.com/bajpayeeritik/pr-alerts-mcp/releases/latest
2. Verify the file:
   - PowerShell: `(Get-FileHash pr-alerts-mcp.mjs -Algorithm SHA256).Hash`
   - macOS/Linux: `shasum -a 256 pr-alerts-mcp.mjs`

   The hash must match the line in `SHA256SUMS`. Optionally also run `gh attestation verify pr-alerts-mcp.mjs --repo bajpayeeritik/pr-alerts-mcp`.
3. Put the file somewhere stable, e.g. `~/.cursor/pr-alerts/pr-alerts-mcp.mjs`, and add:

```json
{
  "mcpServers": {
    "pr-alerts": {
      "command": "node",
      "args": ["C:/Users/<you>/.cursor/pr-alerts/pr-alerts-mcp.mjs"],
      "env": { "GITHUB_TOKEN": "${env:GITHUB_TOKEN}" }
    }
  }
}
```

`GITHUB_TOKEN` is optional if the GitHub CLI is logged in (`gh auth login`). For GitHub Enterprise, also set `"GITHUB_API_URL": "https://<ghe-host>/api/v3"`.

## 2. Coralogix MCP (hosted by Coralogix)

Endpoint: `https://api.<CORALOGIX_DOMAIN>/mgmt/api/v1/mcp`. The domain is the one in your Coralogix URL: `us1|us2|us3|eu1|eu2|ap1|ap2|ap3.coralogix.com` or `gov1.coralogixgov.us`.

**OAuth (recommended).** Cursor opens a browser to sign in the first time:
```json
{
  "mcpServers": {
    "coralogix": { "url": "https://api.eu1.coralogix.com/mgmt/api/v1/mcp" }
  }
}
```

**API key.** Use a Team or Personal key, kept in an environment variable rather than the file:
```json
{
  "mcpServers": {
    "coralogix": {
      "url": "https://api.eu1.coralogix.com/mgmt/api/v1/mcp",
      "headers": { "Authorization": "Bearer ${env:CORALOGIX_API_KEY}" }
    }
  }
}
```

Optional headers: `"x-allow-costly-use": "true"` turns on Coralogix's Olly AI tools (not needed here). `"mcp-read-only": "true"` blocks writes, but then alerts can't be created from Cursor.

Coralogix is also listed in the Cursor Marketplace (Cursor Settings → Plugins/Marketplace → Coralogix), which installs the same server.

Docs: https://coralogix.com/docs/user-guides/mcp-server/setup/

## 3. Metabase MCP (built into your Metabase)

Endpoint: `https://<your-metabase>/api/metabase-mcp`. Note the path: it is **not** `/api/mcp`. An admin can see the exact URL, or turn the server on/off, under **Admin → AI → MCP**.

```json
{
  "mcpServers": {
    "metabase": { "url": "https://metabase.your-company.internal/api/metabase-mcp" }
  }
}
```

Sign-in uses Metabase's built-in OAuth: approve the consent page the first time. Every tool runs as you, with your Metabase permissions. Clients connected before Metabase 0.64 must sign in again after upgrading.

Docs: https://www.metabase.com/docs/latest/ai/mcp

## Troubleshooting

| Symptom | Fix |
|---|---|
| Server listed but no tools | Enable it in Cursor Settings → MCP and finish the browser sign-in. |
| Metabase 404 | Path must be `/api/metabase-mcp`. Check Admin → AI → MCP is on. |
| Coralogix 401 | Wrong domain/region, or an expired key. Try OAuth. |
| pr-alerts "GitHub 404" | Token can't read the repo: set `GITHUB_TOKEN` or run `gh auth login`. |
| pr-alerts doesn't start | `node --version` must be 20+. Check the path in `args`. |
