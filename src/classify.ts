import type { Config } from "./config.js";
import type { FileKind } from "./types.js";
import { matchesAny } from "./util.js";

const TEST_RE =
  /(^|\/)(__tests__|__mocks__|tests?|spec|specs|e2e|cypress|playwright|fixtures|testdata)\/|\.(test|spec|stories)\.[cm]?[jt]sx?$|Tests?\.(java|kt|cs)$|_test\.(go|py|rb)$|(^|\/)test_[^/]+\.py$|_spec\.rb$/i;

const MIGRATION_RE =
  /(^|\/)(migrations?|migrate|db\/migrate|flyway|liquibase|changelogs?|alembic\/versions|schema)\/|\.sql$|(^|\/)schema\.prisma$|changelog[^/]*\.(xml|ya?ml)$/i;

const FRONTEND_EXT = /\.(jsx|tsx|vue|svelte|astro)$/i;
const SCRIPT_EXT = /\.[cm]?[jt]s$/i;
const BACKEND_EXT = /\.(java|kt|kts|scala|go|py|rb|cs|php|rs|ex|exs|clj)$/i;

const FRONTEND_DIR =
  /(^|\/)(frontend|front-end|web|webapp|web-app|client|ui|dashboard|portal|www|spa|mobile|app-web|next|nuxt)\/|(^|\/)src\/(pages|components|views|hooks|features|screens|store|stores|redux|containers|composables|layouts)\//i;
const BACKEND_DIR =
  /(^|\/)(server|backend|back-end|api-server|services?\/[^/]+\/src|functions|lambdas?|workers?|cmd|internal|pkg)\/|(^|\/)src\/(controllers?|routes|handlers|repositories|repository|dao|models|entities|resolvers|db)\//i;

// Monorepo package / app folder names: packages/twenty-front, apps/web-app, services/orders-api ...
const FE_SEGMENT = /^(?:.*[-_.])?(front|frontend|web|webapp|client|ui|dashboard|portal|spa|www|mobile|admin-ui|storefront)(?:[-_.].*)?$/i;
const BE_SEGMENT = /^(?:.*[-_.])?(server|backend|api|apis|service|services|svc|worker|workers|functions|lambda|lambdas|gateway|bff)(?:[-_.].*)?$/i;
const GENERATED = /(^|\/)(generated|__generated__|generated-[\w-]+|gen)\/|\.generated\.\w+$|\.gen\.\w+$|\.pb\.\w+$|_pb2?\.py$/i;

/** First package-like folder (top-down) that names a side wins, so apps/web/src/services stays frontend. */
function sideFromSegments(path: string): "frontend" | "backend" | undefined {
  const segs = path.split("/").slice(0, -1);
  for (const seg of segs.slice(0, 4)) {
    if (FE_SEGMENT.test(seg)) return "frontend";
    if (BE_SEGMENT.test(seg)) return "backend";
  }
  return undefined;
}

export function classifyPath(path: string, config: Config): FileKind | "ignored" {
  if (matchesAny(path, config.paths.ignore)) return "ignored";
  if (GENERATED.test(path)) return "ignored";
  if (TEST_RE.test(path)) return "test";
  if (config.paths.frontend.length && matchesAny(path, config.paths.frontend)) return "frontend";
  if (config.paths.backend.length && matchesAny(path, config.paths.backend)) return MIGRATION_RE.test(path) ? "migration" : "backend";
  if (MIGRATION_RE.test(path)) return "migration";
  if (FRONTEND_EXT.test(path)) return "frontend";
  if (BACKEND_EXT.test(path)) return "backend";
  if (SCRIPT_EXT.test(path)) {
    if (FRONTEND_DIR.test(path)) return "frontend";
    if (BACKEND_DIR.test(path)) return "backend";
    return sideFromSegments(path) ?? "other"; // "other" is refined by content sniffing
  }
  return "other";
}

const FE_CONTENT =
  /from\s+['"](react|react-dom|next\/|vue|@vue\/|svelte|@angular\/|solid-js|preact|@tanstack\/react-query|swr|@reduxjs\/toolkit)|import\s+.*\s+from\s+['"]axios['"]|\bwindow\.|\bdocument\.|\blocalStorage\b|useState\(|useEffect\(/;
const BE_CONTENT =
  /from\s+['"](express|koa|fastify|@nestjs\/|hono|@prisma\/client|knex|typeorm|sequelize|mongoose|pg|mysql2?|drizzle-orm|@aws-sdk\/client-dynamodb|graphql-yoga|@apollo\/server|type-graphql)|require\(['"](express|koa|fastify|knex|pg|mysql2?|mongoose|sequelize)['"]\)|\bprocess\.env\.(DATABASE_URL|DB_)/;

/** Refine an ambiguous .ts/.js classification by looking at imports */
export function sniffKind(content: string, current: FileKind): FileKind {
  if (current !== "other") return current;
  const fe = FE_CONTENT.test(content);
  const be = BE_CONTENT.test(content);
  if (be && !fe) return "backend";
  if (fe && !be) return "frontend";
  if (fe && be) return "backend"; // SSR/API routes: treat as backend, FE extractor still runs on .tsx
  return "other";
}

export function isScript(path: string): boolean {
  return SCRIPT_EXT.test(path) || FRONTEND_EXT.test(path);
}
