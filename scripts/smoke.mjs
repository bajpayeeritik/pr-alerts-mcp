// Starts the bundled server the way Cursor does (stdio) and checks it answers with the expected tools.
//   node scripts/smoke.mjs dist/pr-alerts-mcp.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const bundle = process.argv[2] ?? "dist/pr-alerts-mcp.mjs";
const expected = ["analyze_pr", "check_prerequisites", "generate_alert_plan", "get_pr_analysis", "review_api_calls", "setup_observability_mcps", "update_api_calls", "update_db_calls"];

const client = new Client({ name: "smoke", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [bundle], stderr: "ignore" }));
const tools = (await client.listTools()).tools.map((t) => t.name).sort();
const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
await client.close();

const missing = expected.filter((t) => !tools.includes(t));
if (missing.length || !prompts.includes("pr_alerts")) {
  console.error(`smoke test FAILED. tools: ${tools.join(", ")}; prompts: ${prompts.join(", ")}`);
  process.exit(1);
}
console.log(`smoke test OK: ${tools.length} tools, prompt pr_alerts`);
