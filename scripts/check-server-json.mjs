// Validates server.json against the official MCP Registry schema and checks it agrees with package.json.
//   node scripts/check-server-json.mjs
import { readFileSync } from "node:fs";
import AjvModule from "ajv";
import addFormatsModule from "ajv-formats";

const Ajv = AjvModule.default ?? AjvModule;
const addFormats = addFormatsModule.default ?? addFormatsModule;
const server = JSON.parse(readFileSync("server.json", "utf8"));
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const problems = [];

const res = await fetch(server.$schema);
if (!res.ok) throw new Error(`could not fetch ${server.$schema}: HTTP ${res.status}`);
const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);
if (!ajv.validate(await res.json(), server)) problems.push(...ajv.errors.map((e) => `schema: ${e.instancePath || "/"} ${e.message}`));

if (pkg.mcpName !== server.name) problems.push(`package.json mcpName (${pkg.mcpName}) != server.json name (${server.name})`);
if (server.version !== pkg.version) problems.push(`server.json version ${server.version} != package.json ${pkg.version}`);
for (const p of server.packages ?? []) {
  if (p.registryType === "npm" && p.identifier !== pkg.name) problems.push(`package identifier ${p.identifier} != package.json name ${pkg.name}`);
  if (p.version !== pkg.version) problems.push(`package version ${p.version} != package.json ${pkg.version}`);
}
if ((server.description ?? "").length > 100) problems.push(`description is ${server.description.length} chars (registry max 100)`);

if (problems.length) {
  console.error("server.json check FAILED:\n- " + problems.join("\n- "));
  process.exit(1);
}
console.log(`server.json OK: ${server.name}@${server.version} matches package.json and the registry schema`);
