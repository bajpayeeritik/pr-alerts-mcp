import { createHash, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
// The Web-standard transport is used directly: the SDK's Node wrapper (via @hono/node-server v2) emitted
// broken chunked framing in testing. JSON-response mode never streams, so converting by hand is trivial.
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Config } from "./config.js";
import { createServer } from "./server.js";

/**
 * Remote mode: one deployment, and every Cursor user just adds the URL to their MCP list.
 *
 *   POST /mcp      Streamable HTTP endpoint (stateless: a fresh MCP server per request; PR state is persisted)
 *   GET  /healthz  liveness
 *
 * Headers:
 *   x-github-token   the caller's GitHub token (optional if the server has GITHUB_TOKEN). Also keys the caller's saved edits.
 *   x-api-key        required when PR_ALERTS_API_KEY is set (or Authorization: Bearer <key>)
 */
export function startHttp(config: Config, configSource: string | null, port: number): void {
  const apiKey = process.env.PR_ALERTS_API_KEY;
  if (!apiKey) console.error("WARNING: PR_ALERTS_API_KEY is not set; anyone who can reach this port can use the server's GitHub token.");
  const http = createHttpServer(createHandler(config, configSource, apiKey));
  http.listen(port, () => console.error(`pr-alerts MCP (HTTP) listening on :${port}/mcp (config: ${configSource ?? "defaults"})`));
}

/** The request handler, separate from the listener so it can be tested without sockets. */
export function createHandler(config: Config, configSource: string | null, apiKey?: string) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/healthz") return send(res, 200, { ok: true });
      if (url.pathname !== "/mcp") return send(res, 404, { error: "not found; the MCP endpoint is /mcp" });

      if (apiKey && !authorized(req, apiKey)) return send(res, 401, { jsonrpc: "2.0", error: { code: -32001, message: "Missing or wrong x-api-key" }, id: null });

      if (req.method !== "POST") {
        // stateless server: no standalone SSE stream / session deletion
        return send(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
      }

      const body = await readJson(req);
      const userToken = header(req, "x-github-token");
      const scoped: Config = {
        ...config,
        github: { ...config.github, token: userToken ?? config.github.token },
        // per-user state so two people reviewing the same PR don't overwrite each other's edits
        stateDir: join(config.stateDir, userToken ? createHash("sha256").update(userToken).digest("hex").slice(0, 16) : "shared"),
        // elicitation needs a session; stateless HTTP can't route the reply back
        elicitation: false,
        // a hosted server must never touch its own filesystem's Cursor config on a user's behalf
        localFiles: false,
      };
      const server = createServer(scoped, configSource);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      try {
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
        const webReq = new Request(`http://localhost${req.url}`, { method: "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) });
        const webRes = await transport.handleRequest(webReq, { parsedBody: body });
        const out = Buffer.from(await webRes.arrayBuffer());
        const outHeaders: Record<string, string> = {};
        webRes.headers.forEach((v, k) => {
          if (k !== "transfer-encoding" && k !== "content-length") outHeaders[k] = v;
        });
        outHeaders["content-length"] = String(out.length);
        res.writeHead(webRes.status, outHeaders);
        res.end(out);
      } finally {
        await transport.close();
        await server.close();
      }
    } catch (e) {
      if (!res.headersSent) send(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: (e as Error).message }, id: null });
    }
  };
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  return s && s.trim() ? s.trim() : undefined;
}

function authorized(req: IncomingMessage, key: string): boolean {
  const given = header(req, "x-api-key") ?? header(req, "authorization")?.replace(/^Bearer\s+/i, "");
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 4 * 1024 * 1024) throw new Error("request body too large");
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
