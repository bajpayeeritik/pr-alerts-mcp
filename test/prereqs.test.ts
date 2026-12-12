import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkPrereqs, parseJsonc, renderPrereqs, setupPrereqs } from "../src/prereqs.js";

function workspace(files: { global?: string; project?: string }) {
  const root = mkdtempSync(join(tmpdir(), "pr-alerts-prereq-"));
  const g = join(root, "home", ".cursor", "mcp.json");
  const p = join(root, "ws", ".cursor", "mcp.json");
  if (files.global !== undefined) {
    mkdirSync(join(root, "home", ".cursor"), { recursive: true });
    writeFileSync(g, files.global);
  }
  if (files.project !== undefined) {
    mkdirSync(join(root, "ws", ".cursor"), { recursive: true });
    writeFileSync(p, files.project);
  }
  const paths = [
    { path: g, scope: "global" as const },
    { path: p, scope: "project" as const },
  ];
  return { g, p, paths };
}

describe("checkPrereqs", () => {
  it("reports both missing when nothing is configured", () => {
    const { paths } = workspace({});
    const r = checkPrereqs([], paths);
    expect(r.ok).toBe(false);
    expect(r.coralogix.found).toBe(false);
    const md = renderPrereqs(r, { localFiles: true });
    expect(md).toContain("❌ **Coralogix MCP**");
    expect(md).toContain("setup_observability_mcps");
  });

  it("finds correctly configured servers across global + project files (JSONC tolerated)", () => {
    const { paths } = workspace({
      global: `{
        // Coralogix, OAuth
        "mcpServers": { "coralogix-server": { "url": "https://api.eu1.coralogix.com/mgmt/api/v1/mcp", "headers": { "x-allow-costly-use": "true" } }, }
      }`,
      project: JSON.stringify({ mcpServers: { metabase: { url: "https://metabase.acme.internal/api/metabase-mcp" } } }),
    });
    const r = checkPrereqs([], paths);
    expect(r.ok).toBe(true);
    expect(r.coralogix).toMatchObject({ found: true, name: "coralogix-server", scope: "global", transport: "remote", issues: [] });
    expect(r.metabase).toMatchObject({ found: true, scope: "project", issues: [] });
  });

  it("flags placeholders, wrong endpoints, disabled entries and literal secrets", () => {
    const { paths } = workspace({
      project: JSON.stringify({
        mcpServers: {
          cx: { url: "https://api.<CORALOGIX_DOMAIN>/mgmt/api/v1/mcp", headers: { Authorization: "Bearer cxtp_realkey123" } },
          metabase: { url: "https://metabase.acme.internal/api/mcp", disabled: true },
        },
      }),
    });
    const r = checkPrereqs([], paths);
    expect(r.ok).toBe(false);
    expect(r.coralogix.issues.join(" ")).toMatch(/placeholder/);
    expect(r.coralogix.issues.join(" ")).toMatch(/literal secret/);
    expect(r.metabase.issues.join(" ")).toMatch(/\/api\/metabase-mcp, not \/api\/mcp/);
    expect(r.metabase.issues.join(" ")).toMatch(/disabled/);
  });

  it("accepts community Metabase servers (local command) with a soft note only", () => {
    const { paths } = workspace({
      global: JSON.stringify({
        mcpServers: {
          coralogix: { url: "https://api.us2.coralogix.com/mgmt/api/v1/mcp" },
          "metabase-local": { command: "npx", args: ["-y", "@cognitionai/metabase-mcp-server"], env: { METABASE_URL: "https://mb", METABASE_API_KEY: "${env:MB_KEY}" } },
        },
      }),
    });
    const r = checkPrereqs([], paths);
    expect(r.metabase).toMatchObject({ found: true, transport: "local" });
    expect(r.ok).toBe(true);
  });

  it("reports an invalid config file instead of crashing", () => {
    const { paths } = workspace({ project: "{ not json" });
    const r = checkPrereqs([], paths);
    expect(r.filesChecked.find((f) => f.scope === "project")?.error).toMatch(/not valid JSON/);
  });
});

describe("setupPrereqs", () => {
  it("previews without writing, then applies with a backup and keeps existing servers", () => {
    const existing = JSON.stringify({ mcpServers: { github: { command: "gh-mcp" } } }, null, 2);
    const { p, paths } = workspace({ project: existing });
    const opts = { coralogixDomain: "eu1.coralogix.com" as const, metabaseUrl: "https://metabase.acme.internal/" };

    const preview = setupPrereqs(p, opts, false, checkPrereqs([], paths));
    expect(preview.applied).toBe(false);
    expect(readFileSync(p, "utf8")).toBe(existing); // untouched
    expect(preview.added).toEqual(["coralogix", "metabase"]);

    const applied = setupPrereqs(p, opts, true, checkPrereqs([], paths));
    expect(applied.applied).toBe(true);
    expect(applied.backup && existsSync(applied.backup)).toBe(true);
    const written = parseJsonc(readFileSync(p, "utf8")) as { mcpServers: Record<string, { url?: string; command?: string }> };
    expect(written.mcpServers.github.command).toBe("gh-mcp");
    expect(written.mcpServers.coralogix.url).toBe("https://api.eu1.coralogix.com/mgmt/api/v1/mcp");
    expect(written.mcpServers.metabase.url).toBe("https://metabase.acme.internal/api/metabase-mcp");

    // second run: both already present -> nothing written
    const again = setupPrereqs(p, opts, true, checkPrereqs([], paths));
    expect(again.applied).toBe(false);
    expect(again.skipped).toHaveLength(2);
  });

  it("uses an env reference for API keys, never a literal", () => {
    const { p, paths } = workspace({});
    const r = setupPrereqs(p, { coralogixDomain: "us1.coralogix.com", coralogixAuth: "apiKey" }, true, checkPrereqs([], paths));
    const written = JSON.parse(readFileSync(p, "utf8"));
    expect(written.mcpServers.coralogix.headers.Authorization).toBe("Bearer ${env:CORALOGIX_API_KEY}");
    expect(r.notes.join(" ")).toContain("CORALOGIX_API_KEY");
    expect(readdirSync(join(p, "..")).some((f) => f.includes(".bak-"))).toBe(false); // new file: no backup needed
  });

  it("backs up from the copy it read and never clobbers an existing backup name", () => {
    const original = JSON.stringify({ mcpServers: { keep: { url: "https://x/mcp" } } });
    const { p, paths } = workspace({ project: original });
    const r = setupPrereqs(p, { metabaseUrl: "https://mb.acme" }, true, checkPrereqs([], paths));
    expect(readFileSync(r.backup!, "utf8")).toBe(original);
  });

  it("refuses to overwrite a file it cannot parse", () => {
    const { p, paths } = workspace({ project: "{ broken" });
    expect(() => setupPrereqs(p, { metabaseUrl: "https://mb.acme" }, true, checkPrereqs([], paths))).toThrow();
    expect(readFileSync(p, "utf8")).toBe("{ broken");
  });
});
