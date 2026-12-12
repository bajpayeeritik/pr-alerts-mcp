// Bundles the server and all dependencies into one file: dist/pr-alerts-mcp.mjs
// The result runs with plain `node` (no npm install) and is what the Docker image ships.
import { build } from "esbuild";

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outfile: "dist/pr-alerts-mcp.mjs",
  // some CJS dependencies call require(); give ESM output a real one
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  legalComments: "none",
  logLevel: "info",
});
