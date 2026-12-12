#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { startHttp } from "./http.js";
import { createServer } from "./server.js";

async function main() {
  const { config, source } = loadConfig();
  const httpMode = process.argv.includes("--http") || /^(1|true)$/i.test(process.env.PR_ALERTS_HTTP ?? "");
  if (httpMode) {
    startHttp(config, source, Number(process.env.PORT ?? 8787));
    return;
  }
  const server = createServer(config, source);
  await server.connect(new StdioServerTransport());
  // stdout is the MCP channel: log to stderr only
  console.error(`pr-alerts MCP server running on stdio (config: ${source ?? "defaults"})`);
}

main().catch((err) => {
  console.error("pr-alerts failed to start:", err);
  process.exit(1);
});
