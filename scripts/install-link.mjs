// Prints a one-click "Add to Cursor" link for a deployed pr-alerts server.
//   node scripts/install-link.mjs https://pr-alerts.internal.example.com/mcp [api-key]
// The link carries the server config base64-encoded, the same shape as an entry under "mcpServers" in mcp.json.
const [url, apiKey] = process.argv.slice(2);
if (!url) {
  console.error("usage: node scripts/install-link.mjs <server-url-ending-in-/mcp> [api-key]");
  process.exit(1);
}
const headers = { "x-github-token": "${env:GITHUB_TOKEN}" };
if (apiKey) headers["x-api-key"] = apiKey;
const config = { url, headers };
const encoded = encodeURIComponent(Buffer.from(JSON.stringify(config)).toString("base64"));

console.log("mcp.json entry:\n");
console.log(JSON.stringify({ mcpServers: { "pr-alerts": config } }, null, 2));
console.log("\nOne-click install (paste in a browser or put behind a button in your wiki):\n");
console.log(`cursor://anysphere.cursor-deeplink/mcp/install?name=pr-alerts&config=${encoded}`);
console.log(`\nWeb variant:\nhttps://cursor.com/en/install-mcp?name=pr-alerts&config=${encoded}`);
