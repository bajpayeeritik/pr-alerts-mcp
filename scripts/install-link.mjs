// Prints a one-click "Add to Cursor" link for a deployed (hosted) pr-alerts server.
//   node scripts/install-link.mjs https://pr-alerts.internal.example.com/mcp
// Secrets are never embedded: the link references environment variables that each user sets locally
// (PR_ALERTS_API_KEY for the team key, GITHUB_TOKEN for their GitHub token).
const [url] = process.argv.slice(2);
if (!url || !/^https?:\/\/\S+\/mcp\/?$/.test(url)) {
  console.error("usage: node scripts/install-link.mjs <server-url-ending-in-/mcp>");
  process.exit(1);
}
const config = {
  url,
  headers: {
    "x-api-key": "${env:PR_ALERTS_API_KEY}",
    "x-github-token": "${env:GITHUB_TOKEN}",
  },
};
const encoded = encodeURIComponent(Buffer.from(JSON.stringify(config)).toString("base64"));

console.log("mcp.json entry:\n");
console.log(JSON.stringify({ mcpServers: { "pr-alerts": config } }, null, 2));
console.log("\nEach user sets PR_ALERTS_API_KEY (the team key) and GITHUB_TOKEN in their environment.");
console.log("\nOne-click install (paste in a browser or put behind a button in your wiki):\n");
console.log(`cursor://anysphere.cursor-deeplink/mcp/install?name=pr-alerts&config=${encoded}`);
console.log(`\nWeb variant:\nhttps://cursor.com/en/install-mcp?name=pr-alerts&config=${encoded}`);
