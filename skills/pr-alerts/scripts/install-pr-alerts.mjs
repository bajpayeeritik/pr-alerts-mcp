#!/usr/bin/env node
// Installs the pr-alerts MCP server for Cursor: downloads the release file from GitHub, verifies it
// against the release's SHA256SUMS, and adds it to Cursor's mcp.json.
//
//   node install-pr-alerts.mjs                      preview only (downloads + verifies, writes nothing)
//   node install-pr-alerts.mjs --apply              install globally (~/.cursor/mcp.json)
//   node install-pr-alerts.mjs --apply --scope project --workspace <folder>
//   options: --version v0.1.0   --dir <install folder>   --repo owner/name
//
// No dependencies; Node 20+.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const DEFAULT_REPO = "bajpayeeritik/pr-alerts-mcp";
const ASSET = "pr-alerts-mcp.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i !== -1 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
};
const apply = args.includes("--apply");
const repo = opt("repo", DEFAULT_REPO);
const version = opt("version", "latest");
const scope = opt("scope", "global");
const installDir = resolve(opt("dir", join(homedir(), ".cursor", "pr-alerts")));
const workspace = opt("workspace");

function fail(msg) {
  console.error(`\n✖ ${msg}`);
  process.exit(1);
}

if (Number(process.versions.node.split(".")[0]) < 20) fail(`Node 20+ required (found ${process.version}).`);
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail(`--repo must look like owner/name (got "${repo}").`);
if (scope !== "global" && scope !== "project") fail('--scope must be "global" or "project".');
if (scope === "project" && !workspace) fail("--scope project needs --workspace <folder opened in Cursor>.");

const headers = { "User-Agent": "pr-alerts-installer", Accept: "application/vnd.github+json" };
if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

async function get(url, accept) {
  const res = await fetch(url, { headers: accept ? { ...headers, Accept: accept } : headers, redirect: "follow" });
  if (!res.ok) fail(`GET ${url} -> HTTP ${res.status}`);
  return res;
}

const releaseUrl = `https://api.github.com/repos/${repo}/releases/${version === "latest" ? "latest" : `tags/${version}`}`;
console.log(`Release:  ${releaseUrl}`);
const release = await (await get(releaseUrl)).json();
const asset = release.assets?.find((a) => a.name === ASSET);
const sums = release.assets?.find((a) => a.name === "SHA256SUMS");
if (!asset || !sums) fail(`Release ${release.tag_name} is missing ${ASSET} or SHA256SUMS.`);

const file = Buffer.from(await (await get(asset.url, "application/octet-stream")).arrayBuffer());
const sumsText = await (await get(sums.url, "application/octet-stream")).text();
const expected = sumsText.split("\n").map((l) => l.trim().split(/\s+/)).find((p) => p[1]?.replace(/^\*/, "") === ASSET)?.[0];
const actual = createHash("sha256").update(file).digest("hex");
if (!expected) fail(`SHA256SUMS has no entry for ${ASSET}.`);
if (expected.toLowerCase() !== actual) fail(`Checksum mismatch!\n  expected ${expected}\n  actual   ${actual}\nDo not use this file.`);
console.log(`Version:  ${release.tag_name} (published ${release.published_at})`);
console.log(`SHA-256:  ${actual}  ✔ matches SHA256SUMS`);

const target = join(installDir, ASSET);
const mcpFile = scope === "global" ? join(homedir(), ".cursor", "mcp.json") : join(resolve(workspace), ".cursor", "mcp.json");

// --- mcp.json merge (JSON with comments tolerated; refuses to touch a file it can't parse) ---------
function parseJsonc(text) {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,\s*([}\]])/g, "$1"));
}

// Read once: the backup and the "unchanged since we read it" check both use this copy (no check-then-use race)
function readIfExists(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}
const original = readIfExists(mcpFile);
let config = { mcpServers: {} };
if (original !== null) {
  try {
    config = parseJsonc(original);
  } catch (e) {
    fail(`${mcpFile} is not valid JSON (${e.message}). Fix it first; nothing was changed.`);
  }
}
config.mcpServers ??= {};
const existing = Object.entries(config.mcpServers).find(([name, e]) => name === "pr-alerts" || (e.args ?? []).some((a) => String(a).includes(ASSET)));
const entry = { command: "node", args: [target.replace(/\\/g, "/")], env: { GITHUB_TOKEN: "${env:GITHUB_TOKEN}" } };
const updatesEntry = !existing;
if (updatesEntry) config.mcpServers["pr-alerts"] = entry;

console.log(`\nInstall to: ${target}`);
console.log(`Cursor config: ${mcpFile} (${scope})`);
console.log(updatesEntry ? `\nmcp.json after install:\n${JSON.stringify(config, null, 2)}` : `\nmcp.json already has "${existing[0]}" for pr-alerts; only the server file will be updated.`);

if (!apply) {
  console.log("\nPREVIEW: nothing was written. Re-run with --apply after reviewing.");
  console.log(`Optional provenance check after install: gh attestation verify "${target}" --repo ${repo}`);
  process.exit(0);
}

mkdirSync(installDir, { recursive: true });
// Only reached after the SHA-256 above matched the release's SHA256SUMS
writeFileSync(target, file);
if (updatesEntry) {
  mkdirSync(join(mcpFile, ".."), { recursive: true });
  if (readIfExists(mcpFile) !== original) fail(`${mcpFile} changed while installing; it was not modified. Run the installer again.`);
  if (original !== null) {
    const backup = `${mcpFile}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    writeFileSync(backup, original, { flag: "wx" });
    console.log(`\nBacked up ${mcpFile} -> ${backup}`);
  }
  writeFileSync(mcpFile, JSON.stringify(config, null, 2) + "\n");
}
console.log(`\n✔ Installed ${release.tag_name}. Reload Cursor (or toggle "pr-alerts" on in Cursor Settings → MCP).`);
console.log(`  Provenance check: gh attestation verify "${target}" --repo ${repo}`);
