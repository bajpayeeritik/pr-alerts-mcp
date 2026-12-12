# Security

## What this software does on your machine

- **Reads** GitHub pull requests through the GitHub API, using your `GITHUB_TOKEN` or `gh` login. It never writes to GitHub.
- **Reads** Cursor's `mcp.json` files to check whether the Coralogix and Metabase MCP servers are configured.
- **Ships as one file**: the npm package and the release asset are the same self-contained bundle with zero dependencies.
- **Writes** only when you approve it:
  - `setup_observability_mcps` with `apply: true` adds MCP entries to `mcp.json`, backing up the old file and never replacing existing entries.
  - Your review edits are saved under `~/.pr-alerts-mcp/state`.
- Generated SQL is read-only `SELECT`s. Nothing is executed by pr-alerts itself: your Cursor agent runs queries through the Metabase/Coralogix MCP servers, which use your own permissions.
- No telemetry. Network access goes only to the GitHub API host.

## Verifying a download

Every release is built by GitHub Actions from a tagged public commit ([release.yml](.github/workflows/release.yml)). Nothing is uploaded from a developer machine, and no publish token is stored anywhere: npm trusts the workflow through OIDC (Trusted Publishing), and that trust is limited to *staging* a version. Each npm release goes live only after the maintainer approves it on npmjs.com with 2FA. Each GitHub release ships:

- `SHA256SUMS`: compare it with `Get-FileHash pr-alerts-mcp.mjs -Algorithm SHA256` (PowerShell) or `shasum -a 256 pr-alerts-mcp.mjs`.
- A signed **build provenance attestation** (Sigstore). Verify that the file came from this repo's workflow:
  ```
  gh attestation verify pr-alerts-mcp.mjs --repo bajpayeeritik/pr-alerts-mcp
  ```

The skill's installer (`skills/pr-alerts/scripts/install-pr-alerts.mjs`) checks the SHA-256 automatically and refuses a mismatch.

## Continuous checks

On every push and pull request:
- typecheck and tests on Linux and Windows (Node 20 and 22)
- a smoke test of the bundled server
- `npm audit` (fails on high/critical) and `npm audit signatures`
- CodeQL `security-extended` analysis (also weekly)
- dependency review on pull requests
- Dependabot updates for npm packages and GitHub Actions

## Reporting a vulnerability

Please use GitHub's **private vulnerability reporting** (Security tab → *Report a vulnerability*) instead of a public issue.
