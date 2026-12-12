import { createHash } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { analyzeFiles } from "../src/analyzer.js";
import { DEFAULT_CONFIG, deepMerge, type Config } from "../src/config.js";
import { createHandler } from "../src/http.js";
import { StateStore } from "../src/state.js";

// Drive the HTTP handler with in-memory req/res objects (no sockets).
async function call(handler: ReturnType<typeof createHandler>, opts: { path?: string; method?: string; headers?: Record<string, string>; body?: unknown }) {
  const raw = opts.body === undefined ? "" : JSON.stringify(opts.body);
  const req = Readable.from(raw ? [Buffer.from(raw)] : []) as unknown as IncomingMessage;
  Object.assign(req, {
    url: opts.path ?? "/mcp",
    method: opts.method ?? "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(opts.headers ?? {}) },
  });
  let status = 0;
  let headers: Record<string, string> = {};
  let out = "";
  const res = {
    headersSent: false,
    writeHead(s: number, h: Record<string, string>) {
      status = s;
      headers = h;
      this.headersSent = true;
      return this;
    },
    end(b?: Buffer | string) {
      out += b ? b.toString() : "";
    },
  } as unknown as ServerResponse;
  await handler(req, res);
  return { status, headers, json: out ? JSON.parse(out) : undefined };
}

const rpc = (id: number, method: string, params: unknown = {}) => ({ jsonrpc: "2.0", id, method, params });

describe("HTTP mode (remote MCP for Cursor)", () => {
  const base = mkdtempSync(join(tmpdir(), "pr-alerts-http-"));
  const config: Config = deepMerge(DEFAULT_CONFIG, { stateDir: base });

  it("serves health, rejects bad keys and unknown paths", async () => {
    const h = createHandler(config, null, "secret");
    expect((await call(h, { path: "/healthz", method: "GET" })).status).toBe(200);
    expect((await call(h, { path: "/nope" })).status).toBe(404);
    expect((await call(h, { body: rpc(1, "tools/list") })).status).toBe(401);
    expect((await call(h, { headers: { "x-api-key": "wrong" }, body: rpc(1, "tools/list") })).status).toBe(401);
    expect((await call(h, { method: "GET", headers: { authorization: "Bearer secret" } })).status).toBe(405);
  });

  it("speaks MCP over JSON responses with an explicit content-length", async () => {
    const h = createHandler(config, null, "secret");
    const auth = { "x-api-key": "secret" };
    const init = await call(h, {
      headers: auth,
      body: rpc(0, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cursor", version: "1" } }),
    });
    expect(init.status).toBe(200);
    expect(init.json.result.serverInfo.name).toBe("pr-alerts");
    expect(init.headers["content-length"]).toBe(String(Buffer.byteLength(JSON.stringify(init.json))));
    expect(init.headers["transfer-encoding"]).toBeUndefined();

    const tools = await call(h, { headers: auth, body: rpc(1, "tools/list") });
    expect(tools.json.result.tools.map((t: { name: string }) => t.name)).toContain("analyze_pr");
  });

  it("keeps each user's edits separate (state keyed by their GitHub token)", async () => {
    const tokenA = "ghp_userA";
    const dirA = join(base, createHash("sha256").update(tokenA).digest("hex").slice(0, 16));
    // seed user A's state with an analysis
    const a = await analyzeFiles(
      {
        ref: { owner: "acme", repo: "shop", number: 9, host: "github.com" },
        meta: { title: "t", url: "u", author: "x", headSha: "h", baseSha: "b", body: "" },
        files: [{ path: "web/src/pages/P.tsx", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1,1 @@\n+x", headContent: `export default function P(){ useEffect(()=>{ fetch("/api/a") },[]); return null }`, baseContent: null }],
      },
      config,
    );
    new StateStore(dirA).set(a);

    const h = createHandler(config, null);
    const asA = await call(h, { headers: { "x-github-token": tokenA }, body: rpc(2, "tools/call", { name: "get_pr_analysis", arguments: { pr: "acme/shop#9" } }) });
    expect(asA.json.result.content[0].text).toContain("GET /api/a");

    const asB = await call(h, { headers: { "x-github-token": "ghp_userB" }, body: rpc(3, "tools/call", { name: "get_pr_analysis", arguments: { pr: "acme/shop#9" } }) });
    expect(asB.json.result.isError).toBe(true);
    expect(existsSync(join(base, "shared"))).toBe(false);
  });
});
