import type { DbOperation } from "../types.js";
import { camelToSnake, entityToTable, lineIndex, normalizeApiPath, truncate } from "../util.js";
import { looksLikeSql, parseSql } from "./sql.js";

// ======================================================================================================
// Routes
// ======================================================================================================

export interface RawRoute {
  method: string;
  path: string;
  normalizedPath: string;
  framework: string;
  line: number;
  handler?: string;
}

const lang = (path: string) => path.split(".").pop()?.toLowerCase() ?? "";

function joinPaths(a: string, b: string): string {
  const out = `/${a}/${b}`.replace(/\/{2,}/g, "/");
  return out.length > 1 ? out.replace(/\/$/, "") : out;
}

/** Name of the method/function declared at or just after `fromLine` (skipping annotations / decorators) */
function handlerAfter(lines: string[], fromLine: number): string | undefined {
  for (let i = fromLine; i < Math.min(lines.length, fromLine + 8); i++) {
    const l = lines[i].trim();
    if (!l || l.startsWith("@") || l.startsWith("[") || l.startsWith("//") || l.startsWith("#")) continue;
    const m =
      /\b(?:fun|def|func|function)\s+(?:\([^)]*\)\s*)?(\w+)\s*[(<]/.exec(l) ??
      /\b(\w+)\s*\([^)]*\)?\s*(?::\s*[\w<>[\]|, ]+)?\s*(?:throws [\w, ]+)?\s*[{=]?\s*$/.exec(l) ??
      /\b(\w+)\s*\(/.exec(l);
    if (m && !["if", "for", "while", "switch", "return", "new", "catch"].includes(m[1])) return m[1];
  }
  return undefined;
}

export function extractRoutes(path: string, content: string): RawRoute[] {
  const routes: RawRoute[] = [];
  const lines = content.split("\n");
  const at = lineIndex(content);
  const ext = lang(path);
  const push = (method: string, p: string, framework: string, offset: number, handler?: string) => {
    const line = at(offset);
    routes.push({ method: method.toUpperCase(), path: p || "/", normalizedPath: normalizeApiPath(p || "/"), framework, line, handler: handler ?? handlerAfter(lines, line) });
  };

  if (ext === "java" || ext === "kt" || ext === "scala" || ext === "groovy") {
    const classIdx = content.search(/\b(class|interface|object)\s+\w+/);
    // Spring class-level prefix
    let prefix = "";
    const reqMap = /@RequestMapping\s*\(\s*(?:(?:value|path)\s*=\s*)?[{[]?\s*"([^"]*)"/g;
    let m: RegExpExecArray | null;
    while ((m = reqMap.exec(content))) {
      if (classIdx !== -1 && m.index < classIdx) prefix = m[1];
    }
    // JAX-RS class-level @Path
    const classPath = /@Path\s*\(\s*"([^"]*)"\s*\)/.exec(content);
    const jaxPrefix = classPath && classIdx !== -1 && classPath.index < classIdx ? classPath[1] : "";

    const mapping = /@(Get|Post|Put|Patch|Delete)Mapping\b(?:\s*\(\s*(?:(?:value|path)\s*=\s*)?[{[]?\s*"([^"]*)")?/g;
    while ((m = mapping.exec(content))) push(m[1], joinPaths(prefix, m[2] ?? ""), "spring", m.index);
    const generic = /@RequestMapping\s*\(([^)]*)\)/g;
    while ((m = generic.exec(content))) {
      if (classIdx !== -1 && m.index < classIdx) continue;
      const p = /"([^"]*)"/.exec(m[1])?.[1] ?? "";
      const methods = [...m[1].matchAll(/RequestMethod\.(\w+)/g)].map((x) => x[1]);
      for (const meth of methods.length ? methods : ["ANY"]) push(meth, joinPaths(prefix, p), "spring", m.index);
    }
    // JAX-RS / Micronaut / Quarkus
    const jax = /@(GET|POST|PUT|PATCH|DELETE)\b(?![(\w])/g;
    while ((m = jax.exec(content))) {
      // method-level @Path sits next to the verb annotation (class-level one is before the class keyword)
      const near = content.slice(Math.max(classIdx + 1, m.index - 200), m.index + 200);
      const p = /@Path\s*\(\s*"([^"]*)"\s*\)/.exec(near)?.[1] ?? "";
      push(m[1], joinPaths(jaxPrefix, p), "jax-rs", m.index);
    }
    const micronaut = /@(Get|Post|Put|Patch|Delete)\s*\(\s*(?:uri\s*=\s*|value\s*=\s*)?"([^"]*)"/g;
    while ((m = micronaut.exec(content))) {
      const ctrl = /@Controller\s*\(\s*"([^"]*)"/.exec(content)?.[1] ?? "";
      push(m[1], joinPaths(ctrl, m[2]), "micronaut", m.index);
    }
  }

  if (ext === "cs") {
    const ctrlName = /class\s+(\w+?)Controller\b/.exec(content)?.[1] ?? "";
    const routeAttr = /\[Route\(\s*"([^"]*)"\s*\)\]/.exec(content);
    const prefix = (routeAttr?.[1] ?? "").replace(/\[controller\]/gi, ctrlName.toLowerCase());
    const re = /\[Http(Get|Post|Put|Patch|Delete)(?:\(\s*"([^"]*)"\s*\))?\]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content))) push(m[1], (m[2] ?? "").startsWith("/") ? m[2]! : joinPaths(prefix, m[2] ?? ""), "aspnet", m.index);
    const minimal = /\.Map(Get|Post|Put|Patch|Delete)\(\s*"([^"]+)"/g;
    while ((m = minimal.exec(content))) push(m[1], m[2], "aspnet-minimal", m.index);
  }

  if (/^[cm]?[jt]sx?$/.test(ext)) {
    // NestJS
    const ctrl = /@Controller\s*\(\s*(?:['"`]([^'"`]*)['"`]|\{[^}]*path\s*:\s*['"`]([^'"`]*)['"`][^}]*\})?\s*\)/.exec(content);
    if (ctrl) {
      const prefix = ctrl[1] ?? ctrl[2] ?? "";
      const re = /@(Get|Post|Put|Patch|Delete|All)\s*\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(content))) push(m[1], joinPaths(prefix, m[2] ?? ""), "nestjs", m.index);
    }
    // Express / Koa-router / Fastify / Hono
    const express = /\b(app|router|server|api|routes|route|r|fastify|hono|koaRouter|apiRouter|\w+Router)\s*\.\s*(get|post|put|patch|delete|all)\s*\(\s*['"`]([^'"`]+)['"`]/g;
    let m: RegExpExecArray | null;
    while ((m = express.exec(content))) push(m[2] === "all" ? "ANY" : m[2], m[3], "express", m.index);
    const chained = /\.route\(\s*['"`]([^'"`]+)['"`]\s*\)((?:\s*\.\s*(?:get|post|put|patch|delete)\s*\([^)]*\))+)/g;
    while ((m = chained.exec(content))) for (const mm of m[2].matchAll(/\.(get|post|put|patch|delete)\s*\(/g)) push(mm[1], m[1], "express", m.index);
    const fastifyRoute = /\.route\(\s*\{[^}]*method\s*:\s*['"`](\w+)['"`][^}]*url\s*:\s*['"`]([^'"`]+)['"`]/g;
    while ((m = fastifyRoute.exec(content))) push(m[1], m[2], "fastify", m.index);

    // Next.js app router: app/**/route.ts exporting GET/POST
    const appRoute = /(?:^|\/)app\/(.*)\/route\.[jt]s$/.exec(path);
    if (appRoute) {
      const routePath = "/" + appRoute[1].replace(/\([^)]*\)\/?/g, "").replace(/\[\.\.\.(\w+)\]/g, ":$1*").replace(/\[(\w+)\]/g, ":$1");
      const re = /export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/g;
      while ((m = re.exec(content))) push(m[1], routePath, "nextjs", m.index, m[1]);
    }
    // Next.js pages router: pages/api/**
    const pagesApi = /(?:^|\/)pages\/(api\/.*)\.[jt]sx?$/.exec(path);
    if (pagesApi) {
      const routePath = "/" + pagesApi[1].replace(/\/index$/, "").replace(/\[(\w+)\]/g, ":$1");
      const methods = [...new Set([...content.matchAll(/req\.method\s*={2,3}\s*['"`](\w+)['"`]/g)].map((x) => x[1]))];
      for (const meth of methods.length ? methods : ["ANY"]) push(meth, routePath, "nextjs", content.search(/export\s+default/) || 0, "handler");
    }
  }

  if (ext === "py") {
    const prefix = /APIRouter\s*\([^)]*prefix\s*=\s*['"]([^'"]*)['"]/.exec(content)?.[1] ?? /Blueprint\s*\([^)]*url_prefix\s*=\s*['"]([^'"]*)['"]/.exec(content)?.[1] ?? "";
    let m: RegExpExecArray | null;
    const fastapi = /@\s*\w+\.(get|post|put|patch|delete|api_route)\s*\(\s*['"]([^'"]*)['"]/g;
    while ((m = fastapi.exec(content))) push(m[1] === "api_route" ? "ANY" : m[1], joinPaths(prefix, m[2]), "fastapi", m.index);
    const flask = /@\s*\w+\.route\s*\(\s*['"]([^'"]*)['"]([^)]*)\)/g;
    while ((m = flask.exec(content))) {
      const methods = /methods\s*=\s*[[(]([^\])]+)/.exec(m[2])?.[1].match(/\w+/g) ?? ["GET"];
      for (const meth of methods) push(meth, joinPaths(prefix, m[1]), "flask", m.index);
    }
    if (/urls\.py$/.test(path)) {
      const django = /\b(?:re_)?path\s*\(\s*r?['"]([^'"]*)['"]\s*,\s*([\w.]+)/g;
      while ((m = django.exec(content))) push("ANY", "/" + m[1].replace(/^\^/, "").replace(/\$$/, ""), "django", m.index, m[2]);
    }
  }

  if (ext === "go") {
    let m: RegExpExecArray | null;
    const ginEcho = /\.\s*(GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)\s*\(\s*"([^"]+)"\s*,\s*([\w.]+)?/g;
    while ((m = ginEcho.exec(content))) push(m[1], m[2], "go-router", m.index, m[3]?.split(".").pop());
    const mux = /HandleFunc\s*\(\s*"(?:(GET|POST|PUT|PATCH|DELETE)\s+)?([^"]+)"\s*,\s*([\w.]+)[^)]*\)(?:\s*\.Methods\(\s*"(\w+)")?/g;
    while ((m = mux.exec(content))) push(m[1] ?? m[4] ?? "ANY", m[2], "net/http", m.index, m[3].split(".").pop());
  }

  // ---- GraphQL resolvers: each root field is an "endpoint" at POST /graphql -----------------------
  {
    let m: RegExpExecArray | null;
    const gqlPush = (kind: string, field: string, framework: string, offset: number) => {
      const line = at(offset);
      routes.push({ method: "POST", path: `/graphql#${field}`, normalizedPath: `/graphql#${field}`, framework: `graphql-${kind.toLowerCase()} (${framework})`, line, handler: field });
    };
    if (/^[cm]?[jt]sx?$/.test(ext) && /@Resolver\b|@nestjs\/graphql|type-graphql/.test(content)) {
      // NestJS / type-graphql: @Query(() => X, { name: 'x' }) async field(...)
      const re = /@(Query|Mutation|Subscription)\s*\(((?:[^()]|\([^()]*\))*)\)\s*(?:@[\w.]+\((?:[^()]|\([^()]*\))*\)\s*)*(?:public\s+|private\s+|async\s+)*(\w+)\s*\(/g;
      while ((m = re.exec(content))) {
        const named = /name\s*:\s*['"`](\w+)['"`]/.exec(m[2])?.[1];
        gqlPush(m[1], named ?? m[3], /type-graphql/.test(content) ? "type-graphql" : "nestjs", m.index);
      }
    }
    if (ext === "java" || ext === "kt") {
      // Spring for GraphQL / Netflix DGS
      const re = /@(QueryMapping|MutationMapping|SubscriptionMapping|DgsQuery|DgsMutation|DgsSubscription)\b(?:\s*\(\s*(?:(?:name|field)\s*=\s*)?"(\w+)"[^)]*\))?[\s\S]{0,200}?\b(\w+)\s*\(/g;
      while ((m = re.exec(content))) gqlPush(m[1].replace(/Mapping|Dgs/g, ""), m[2] ?? m[3], m[1].startsWith("Dgs") ? "dgs" : "spring-graphql", m.index);
    }
    if (ext === "py") {
      // Strawberry: @strawberry.field / @strawberry.mutation  def field(...)
      const re = /@strawberry\.(field|mutation|subscription)\b[^\n]*\n\s*(?:async\s+)?def\s+(\w+)/g;
      while ((m = re.exec(content))) gqlPush(m[1] === "field" ? "Query" : m[1], m[2], "strawberry", m.index);
    }
  }

  if (ext === "rb" && /routes\.rb$/.test(path)) {
    const re = /^\s*(get|post|put|patch|delete)\s+['"]([^'"]+)['"](?:.*?to:\s*['"]([^'"]+)['"])?/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content))) push(m[1], m[2], "rails", m.index, m[3]);
  }

  return routes;
}

// ======================================================================================================
// DB calls
// ======================================================================================================

export interface RawDbCall {
  operation: DbOperation;
  tables: string[];
  tableConfidence: "exact" | "inferred";
  columns: string[];
  writeColumns?: string[];
  filterColumns?: string[];
  framework: string;
  kind: "sql" | "orm" | "migration";
  line: number;
  endLine: number;
  snippet: string;
  enclosingFunction?: string;
  note?: string;
}

const BUILTIN_CLASSES = new Set(
  (
    "Object Array Promise JSON Math Date Number String Reflect Map Set WeakMap WeakSet Intl Buffer URL URLSearchParams React Vue " +
    "Component Error console Symbol BigInt Response Request Headers Logger Mockito Assert Assertions Collections Arrays Optional " +
    "Stream Collectors List ArrayList HashMap Integer Long Boolean Double Float Character Byte Short LocalDate LocalDateTime " +
    "Instant Duration UUID BigDecimal Files Paths Path System Thread Executors CompletableFuture ResponseEntity HttpStatus Mono " +
    "Flux StringUtils ObjectUtils CollectionUtils Objects Pattern Matcher Calendar TimeUnit Jsoup Gson ObjectMapper Base64 " +
    "Hash Digest Crypto File FileUtils IOUtils Http HttpClient WebClient RestTemplate Task Observable Subject Rx Lodash Moment " +
    "DateTime Time Fiber Kernel Struct Enumerable Hash Rails ActiveRecord ApplicationRecord Faker FactoryBot"
  ).split(" "),
);

const READ_VERBS = /^(find|get|read|query|search|stream|count|exists|select|fetch|load|list|lookup|aggregate|where|first|last|take|pluck|scan|all|filter|exclude|values)/i;
const DELETE_VERBS = /^(delete|remove|destroy|del|purge|truncate|softDelete|soft_delete)/i;
const UPSERT_VERBS = /^(upsert|merge|saveOrUpdate|save_or_update|findOrCreate|get_or_create|update_or_create|findOneAndUpdate|replace)/i;
const INSERT_VERBS = /^(insert|create|persist|add|bulkCreate|bulk_create|insertMany|insertOne|save|store|put)/i;
const UPDATE_VERBS = /^(update|increment|decrement|patch|set|modify|bulk_update|bulkUpdate|updates?)/i;

export function verbToOp(method: string): DbOperation {
  if (UPSERT_VERBS.test(method)) return "upsert";
  if (DELETE_VERBS.test(method)) return "delete";
  if (UPDATE_VERBS.test(method)) return "update";
  if (INSERT_VERBS.test(method)) return /^save$/i.test(method) ? "upsert" : "insert";
  if (READ_VERBS.test(method)) return "read";
  return "unknown";
}

const FN_DECL = [
  /\bfun\s+(?:<[^>]*>\s*)?(?:\w+\.)?(\w+)\s*\(/,
  /\bdef\s+(\w+[!?]?)/,
  /\bfunc\s+(?:\([^)]*\)\s*)?(\w+)\s*\(/,
  /\b(?:async\s+)?function\s*\*?\s*(\w+)\s*\(/,
  /\b(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:\([^)]*\)|\w+)\s*=>/,
  /(?:public|private|protected|internal|static|final|synchronized|override|virtual|async)\s+[\w<>[\],.?\s]*?\b(\w+)\s*\([^;]*$/,
  /^\s*(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*(\w+)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/,
];
const NOT_FN = new Set(["if", "for", "while", "switch", "catch", "return", "new", "else", "try", "synchronized", "using", "foreach", "elif", "with"]);

export function enclosingFunctionAt(lines: string[], line: number): string | undefined {
  for (let i = line - 1; i >= 0 && i >= line - 120; i--) {
    for (const re of FN_DECL) {
      const m = re.exec(lines[i]);
      if (m && !NOT_FN.has(m[1])) return m[1];
    }
  }
  return undefined;
}

/** String literals (incl. text blocks / triple quotes / template + raw strings) with their offsets */
function stringLiterals(content: string, ext: string): Array<{ text: string; start: number; end: number }> {
  const out: Array<{ text: string; start: number; end: number }> = [];
  const res: RegExp[] = [
    /"""([\s\S]*?)"""/g, // Java/Kotlin text blocks, Python triple quotes
    /'''([\s\S]*?)'''/g,
    /`((?:\\[\s\S]|[^`\\])*)`/g, // JS templates, Go raw strings
    /"((?:\\.|[^"\\\n])*)"/g,
  ];
  if (ext === "py" || ext === "rb" || ext === "php" || /^[cm]?[jt]sx?$/.test(ext) || ext === "sql") res.push(/'((?:\\.|[^'\\\n])*)'/g);
  const taken: Array<[number, number]> = [];
  for (const re of res) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(content))) {
      const start = m.index;
      const end = m.index + m[0].length;
      if (taken.some(([s, e]) => start >= s && start < e)) continue;
      taken.push([start, end]);
      out.push({ text: m[1], start, end });
    }
  }
  return out;
}

export function extractDbCalls(path: string, content: string, isMigration: boolean): RawDbCall[] {
  const calls: RawDbCall[] = [];
  const ext = lang(path);
  const lines = content.split("\n");
  const at = lineIndex(content);
  const push = (c: Omit<RawDbCall, "enclosingFunction" | "endLine"> & { endLine?: number }) => {
    calls.push({ ...c, endLine: c.endLine ?? c.line, enclosingFunction: ext === "sql" ? undefined : enclosingFunctionAt(lines, c.line) });
  };

  // ---- entity -> table maps from this file --------------------------------------------------
  const entityTables = new Map<string, string>();
  for (const m of content.matchAll(/@Table\s*\(\s*(?:name\s*=\s*)?"(\w+)"[\s\S]{0,300}?\bclass\s+(\w+)/g)) entityTables.set(m[2], m[1]);
  for (const m of content.matchAll(/@Entity\s*\(\s*(?:\{\s*name\s*:\s*)?['"](\w+)['"][\s\S]{0,200}?\bclass\s+(\w+)/g)) entityTables.set(m[2], m[1]);
  for (const m of content.matchAll(/class\s+(\w+)\b[\s\S]{0,400}?__tablename__\s*=\s*['"](\w+)['"]/g)) entityTables.set(m[1], m[2]);
  for (const m of content.matchAll(/model\s+(\w+)\s*\{[\s\S]*?@@map\(\s*"(\w+)"\s*\)/g)) entityTables.set(m[1], m[2]);
  const repoEntity = new Map<string, string>();
  for (const m of content.matchAll(/interface\s+(\w+)\s+extends\s+\w*(?:Repository|Repo)\s*<\s*(\w+)/g)) repoEntity.set(m[1], m[2]);
  const tableFor = (entity: string): { table: string; exact: boolean } => {
    const t = entityTables.get(entity);
    return t ? { table: t, exact: true } : { table: entityToTable(entity), exact: false };
  };

  // ---- raw SQL -----------------------------------------------------------------------------------
  if (ext === "sql") {
    const statements: Array<{ stmt: string; offset: number }> = [];
    let from = 0;
    for (let i = 0; i <= content.length; i++) {
      if (i === content.length || content[i] === ";") {
        statements.push({ stmt: content.slice(from, i), offset: from });
        from = i + 1;
      }
    }
    for (const { stmt, offset } of statements) {
      const trimmed = stmt.replace(/^\s*(--[^\n]*\n\s*)*/g, "").replace(/^\s+/, "");
      if (trimmed.trim() && looksLikeSql(trimmed + " ")) {
        const info = parseSql(trimmed);
        const start = offset + stmt.indexOf(trimmed);
        push({
          operation: info.operation,
          tables: info.tables,
          tableConfidence: "exact",
          columns: info.columns,
          writeColumns: info.writeColumns,
          filterColumns: info.filterColumns,
          framework: "sql",
          kind: isMigration ? "migration" : "sql",
          line: at(start),
          endLine: at(start + trimmed.length),
          snippet: truncate(trimmed, 220),
        });
      }
    }
    return dedupe(calls);
  }

  for (const lit of stringLiterals(content, ext)) {
    if (!looksLikeSql(lit.text)) continue;
    const info = parseSql(lit.text.replace(/\$\{[^}]*\}/g, "?"));
    if (!info.tables.length && info.operation === "unknown") continue;
    const before = content.slice(Math.max(0, lit.start - 120), lit.start);
    const framework = /@Query\s*\(\s*(?:value\s*=\s*)?$/.test(before.trimEnd() + "") || /@Query\s*\(/.test(before)
      ? /nativeQuery\s*=\s*true/.test(content.slice(lit.end, lit.end + 80))
        ? "spring-data (native)"
        : "spring-data (JPQL)"
      : /jdbcTemplate|namedParameterJdbcTemplate|JdbcTemplate/i.test(before)
        ? "jdbc"
        : /\$queryRaw|\$executeRaw/.test(before)
          ? "prisma-raw"
          : /queryRunner\.query|\.query\s*\(|\.execute\s*\(|\.raw\s*\(|\bsql`|\bsql\s*\(|text\s*\(/.test(before)
            ? "raw-sql"
            : "sql";
    push({
      operation: info.operation,
      tables: info.tables,
      tableConfidence: info.inferred ? "inferred" : "exact",
      columns: info.columns,
      writeColumns: info.writeColumns,
      filterColumns: info.filterColumns,
      framework,
      kind: isMigration || info.operation === "ddl" ? "migration" : "sql",
      line: at(lit.start),
      endLine: at(lit.end),
      snippet: truncate(lit.text, 220),
      note: info.inferred ? "JPQL/HQL entity names converted to table names; verify" : undefined,
    });
  }

  // ---- ORM / query builder patterns, line by line -------------------------------------------
  const scanLine = (re: RegExp, fn: (m: RegExpExecArray, line: number) => void) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content))) fn(m, at(m.index));
  };
  const lineText = (line: number) => truncate(lines[line - 1] ?? "", 200);

  // Spring Data / DAO / Mapper / TypeORM repositories: orderRepository.findByStatus(...)
  scanLine(/\b(?:this\.)?(\w*?(?:Repository|Repo|Dao|DAO|Mapper))\s*\.\s*(\w+)\s*\(/g, (m, line) => {
    const varName = m[1];
    const method = m[2];
    if (/^(builder|create|of|getInstance|class)$/.test(method)) return;
    if (/^(object|model|json|xml|dto|entity|bean|yaml|csv|response|request)Mapper$/i.test(varName)) return;
    if (/Mapper$/.test(varName) && verbToOp(method) === "unknown") return; // MapStruct-style mappers
    const typeName = varName[0].toUpperCase() + varName.slice(1);
    const entity = repoEntity.get(typeName) ?? varName.replace(/(Repository|Repo|Dao|DAO|Mapper)$/, "");
    if (!entity) return;
    const { table, exact } = tableFor(entity[0].toUpperCase() + entity.slice(1));
    push({
      operation: verbToOp(method),
      tables: [table],
      tableConfidence: exact ? "exact" : "inferred",
      columns: derivedColumns(method),
      filterColumns: derivedColumns(method),
      framework: "repository",
      kind: "orm",
      line,
      snippet: lineText(line),
    });
  });

  // Spring Data derived query declarations inside a repository interface
  if (repoEntity.size) {
    scanLine(/^\s*(?:[\w<>,?\s]+?\s+)?((?:find|read|get|query|count|exists|delete|remove|stream|search)\w*?By(\w+))\s*\(/gm, (m, line) => {
      const [entity] = [...repoEntity.values()];
      const { table, exact } = tableFor(entity);
      push({
        operation: verbToOp(m[1]),
        tables: [table],
        tableConfidence: exact ? "exact" : "inferred",
        columns: derivedColumns(m[1]),
        filterColumns: derivedColumns(m[1]),
        framework: "spring-data (derived)",
        kind: "orm",
        line,
        snippet: lineText(line),
      });
    });
  }

  // JPA EntityManager / Hibernate Session
  scanLine(/\b(?:em|entityManager|session|hibernateSession|getSession\(\))\s*\.\s*(persist|merge|remove|find|getReference|save|update|delete|saveOrUpdate|get|load)\s*\(\s*(?:(\w+)\.class)?/g, (m, line) => {
    const entity = m[2] ?? /\(\s*(\w+)\s*[,)]/.exec(lines[line - 1] ?? "")?.[1];
    const t = entity && /^[A-Z]/.test(entity) ? tableFor(entity) : undefined;
    push({
      operation: verbToOp(m[1]),
      tables: t ? [t.table] : [],
      tableConfidence: t?.exact ? "exact" : "inferred",
      columns: [],
      framework: "jpa/hibernate",
      kind: "orm",
      line,
      snippet: lineText(line),
    });
  });

  // Prisma: prisma.orderItem.findMany(...)
  scanLine(/\b(?:prisma|tx|db|client|this\.prisma|ctx\.prisma|ctx\.db)\s*\.\s*([a-z]\w*)\s*\.\s*(findMany|findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany|count|aggregate|groupBy)\s*\(/g, (m, line) => {
    const model = m[1][0].toUpperCase() + m[1].slice(1);
    const mapped = entityTables.get(model);
    push({
      operation: verbToOp(m[2]),
      tables: [mapped ?? model],
      tableConfidence: mapped ? "exact" : "inferred",
      columns: [],
      framework: "prisma",
      kind: "orm",
      line,
      snippet: lineText(line),
      note: mapped ? undefined : `Prisma model ${model}: table is "${model}" unless @@map(...) renames it`,
    });
  });

  // Sequelize / Mongoose / ActiveRecord / Objection-style static model calls: Order.findAll(...)
  scanLine(/\b([A-Z][A-Za-z0-9]+)\s*\.\s*(findAll|findOne|findByPk|findOrCreate|findAndCountAll|bulkCreate|destroy|findById|findByIdAndUpdate|findByIdAndDelete|findOneAndUpdate|findOneAndDelete|updateOne|updateMany|deleteOne|deleteMany|insertMany|countDocuments|where|find_by|find_or_create_by|create!|update_all|delete_all|destroy_all|insert_all|upsert_all|create|update|upsert|count|find|aggregate)\b/g, (m, line) => {
    if (BUILTIN_CLASSES.has(m[1]) || /^[A-Z_]+$/.test(m[1])) return;
    if (/(Service|Controller|Helper|Utils?|Factory|Builder|Mapper|Validator|Handler|Client|Api|API|Manager|Dto|DTO|Request|Response|Event|Exception|Error|Config|Props|State|Context|Provider|Store|Action|Command|Query|Job|Worker|Queue|Cache|Test|Spec|Mock)$/.test(m[1])) return;
    const src = lines[line - 1] ?? "";
    if (/\b(import|require|new|extends|implements|interface|type)\b/.test(src) && !/=\s*await|\.\w+\(/.test(src)) return;
    // Model.create / Model.update are common in DTO/builders: require an argument or await nearby
    if (/^(create|update|find|count)$/.test(m[2]) && !/\(\s*[{\w'"[]/.test(content.slice(m.index + m[0].length, m.index + m[0].length + 4))) return;
    const t = tableFor(m[1]);
    push({
      operation: verbToOp(m[2].replace(/[!()]/g, "")),
      tables: [t.table],
      tableConfidence: t.exact ? "exact" : "inferred",
      columns: [],
      framework: ext === "rb" ? "activerecord" : /mongoose|Schema\(/.test(content) ? "mongoose" : "orm-model",
      kind: "orm",
      line,
      snippet: lineText(line),
    });
  });

  // Django ORM: Order.objects.filter(...)
  scanLine(/\b([A-Z]\w+)\.objects\.(\w+)\s*\(/g, (m, line) => {
    push({
      operation: verbToOp(m[2]),
      tables: [camelToSnake(m[1])],
      tableConfidence: "inferred",
      columns: [...(lines[line - 1] ?? "").matchAll(/\b(\w+?)(?:__\w+)?\s*=/g)].map((x) => x[1]).filter((c) => c !== m[1]).slice(0, 6),
      framework: "django",
      kind: "orm",
      line,
      snippet: lineText(line),
      note: "Django default table is <app_label>_<model>; confirm in Metabase",
    });
  });

  // SQLAlchemy
  scanLine(/\b(?:session|db\.session|self\.session|self\.db)\s*\.\s*(query|add|add_all|delete|merge|bulk_save_objects|bulk_insert_mappings|bulk_update_mappings)\s*\(\s*(\w+)?/g, (m, line) => {
    const entity = m[2] && /^[A-Z]/.test(m[2]) ? m[2] : undefined;
    const t = entity ? tableFor(entity) : undefined;
    push({
      operation: m[1] === "query" ? "read" : verbToOp(m[1]),
      tables: t ? [t.table] : [],
      tableConfidence: t?.exact ? "exact" : "inferred",
      columns: [],
      framework: "sqlalchemy",
      kind: "orm",
      line,
      snippet: lineText(line),
    });
  });
  scanLine(/\b(select|update|delete|insert)\s*\(\s*([A-Z]\w+)\s*\)/g, (m, line) => {
    if (ext !== "py") return;
    const t = tableFor(m[2]);
    push({ operation: m[1] === "select" ? "read" : verbToOp(m[1]), tables: [t.table], tableConfidence: t.exact ? "exact" : "inferred", columns: [], framework: "sqlalchemy", kind: "orm", line, snippet: lineText(line) });
  });

  // Knex: knex('orders').where(...).update(...)
  scanLine(/\b(?:knex|db|trx|this\.knex|this\.db)\s*\(\s*['"`](\w+)['"`]\s*\)([\s\S]{0,300}?)(?:;|\n\s*\n)/g, (m, line) => {
    const chain = m[2];
    const op: DbOperation = /\.onConflict\(/.test(chain) ? "upsert" : /\.insert\(/.test(chain) ? "insert" : /\.update\(|\.increment\(|\.decrement\(/.test(chain) ? "update" : /\.(del|delete)\(/.test(chain) ? "delete" : "read";
    const columns = [...chain.matchAll(/\.where\w*\(\s*['"`](\w+)['"`]/g)].map((x) => x[1]);
    push({ operation: op, tables: [m[1]], tableConfidence: "exact", columns, filterColumns: columns, framework: "knex", kind: "orm", line, snippet: lineText(line) });
  });

  // Drizzle: db.insert(orders) / db.update(orders) / db.select().from(orders)
  scanLine(/\b(?:db|tx)\s*\.\s*(insert|update|delete)\s*\(\s*(\w+)\s*\)/g, (m, line) => {
    push({ operation: verbToOp(m[1]), tables: [camelToSnake(m[2])], tableConfidence: "inferred", columns: [], framework: "drizzle", kind: "orm", line, snippet: lineText(line) });
  });
  scanLine(/\.select\([^)]*\)\s*\.from\(\s*(\w+)\s*\)/g, (m, line) => {
    push({ operation: "read", tables: [camelToSnake(m[1])], tableConfidence: "inferred", columns: [], framework: "drizzle", kind: "orm", line, snippet: lineText(line) });
  });

  // GORM: db.Model(&Order{}).Where(...).Updates(...) / db.Table("orders")
  if (ext === "go") {
    // chain segments: Method( args with at most one level of nested parens ). Alternation is disjoint and the
    // repeat is bounded, so this cannot backtrack catastrophically (CodeQL js/redos).
    scanLine(/\b(?:db|tx|DB|r\.db|s\.db|repo\.db)\s*\.\s*((?:\w+\((?:[^()]|\([^()]*\))*\)\s*\.\s*){0,8})(Find|First|Last|Take|Create|Save|Updates?|UpdateColumns?|Delete|Count|Pluck|Scan)\s*\(\s*(&?\w+(?:\{\})?)?/g, (m, line) => {
      const chain = m[1];
      const table = /Table\(\s*"(\w+)"/.exec(chain)?.[1];
      const model = /Model\(\s*&?(\w+)\{/.exec(chain)?.[1] ?? /&(\w+)\{?/.exec(m[3] ?? "")?.[1];
      const t = table ? { table, exact: true } : model && /^[A-Z]/.test(model) ? tableFor(model) : undefined;
      push({
        operation: verbToOp(m[2]),
        tables: t ? [t.table] : [],
        tableConfidence: t?.exact ? "exact" : "inferred",
        columns: [...chain.matchAll(/Where\(\s*"(\w+)/g)].map((x) => x[1]),
        framework: "gorm",
        kind: "orm",
        line,
        snippet: lineText(line),
      });
    });
  }

  // MongoDB native driver
  scanLine(/\.collection\(\s*['"`](\w+)['"`]\s*\)\s*\.\s*(find|findOne|insertOne|insertMany|updateOne|updateMany|deleteOne|deleteMany|aggregate|replaceOne|countDocuments|bulkWrite|findOneAndUpdate)\b/g, (m, line) => {
    push({ operation: verbToOp(m[2]), tables: [m[1]], tableConfidence: "exact", columns: [], framework: "mongodb", kind: "orm", line, snippet: lineText(line) });
  });

  // ---- migrations in DSLs ------------------------------------------------------------------------
  const ddl = (table: string, columns: string[], framework: string, line: number, note?: string) =>
    push({ operation: "ddl", tables: [table], tableConfidence: "exact", columns, writeColumns: columns, framework, kind: "migration", line, snippet: lineText(line), note });
  scanLine(/\b(create_table|add_column|remove_column|change_column|add_index|rename_column|drop_table)\s+:(\w+)(?:\s*,\s*:(\w+))?/g, (m, line) => ddl(m[2], m[3] ? [m[3]] : [], `rails:${m[1]}`, line));
  scanLine(/\b(createTable|alterTable|dropTable|createTableIfNotExists)\s*\(\s*['"`](\w+)['"`]/g, (m, line) => {
    const cols = [...content.slice(content.indexOf(m[0]), content.indexOf(m[0]) + 1200).matchAll(/\.\w+\(\s*['"`](\w+)['"`]/g)].map((x) => x[1]).slice(0, 12);
    ddl(m[2], cols, `knex:${m[1]}`, line);
  });
  scanLine(/\bop\.(create_table|add_column|drop_column|alter_column|create_index|drop_table)\s*\(\s*['"](\w+)['"](?:\s*,\s*(?:sa\.Column\(\s*)?['"](\w+)['"])?/g, (m, line) => ddl(m[1] === "create_index" ? m[3] ?? m[2] : m[2], m[1] === "create_index" ? [] : m[3] ? [m[3]] : [], `alembic:${m[1]}`, line));
  scanLine(/migrations\.(CreateModel|AddField|AlterField|RemoveField|AddIndex)\s*\(\s*(?:model_)?name\s*=\s*['"](\w+)['"](?:[\s\S]{0,80}?name\s*=\s*['"](\w+)['"])?/g, (m, line) => ddl(m[2].toLowerCase(), m[3] ? [m[3]] : [], `django:${m[1]}`, line, "Django table is <app_label>_<model>"));
  scanLine(/<(createTable|addColumn|dropColumn|modifyDataType|createIndex|addNotNullConstraint)\b[^>]*tableName="(\w+)"/g, (m, line) => {
    const cols = [...content.slice(content.indexOf(m[0]), content.indexOf(m[0]) + 1500).matchAll(/<column\b[^>]*name="(\w+)"/g)].map((x) => x[1]).slice(0, 12);
    ddl(m[2], cols, `liquibase:${m[1]}`, line);
  });
  scanLine(/queryInterface\.(createTable|addColumn|removeColumn|changeColumn|addIndex)\s*\(\s*['"`](\w+)['"`](?:\s*,\s*['"`](\w+)['"`])?/g, (m, line) => ddl(m[2], m[3] ? [m[3]] : [], `sequelize:${m[1]}`, line));
  if (/schema\.prisma$/.test(path)) scanLine(/^model\s+(\w+)\s*\{/gm, (m, line) => ddl(entityTables.get(m[1]) ?? m[1], [], "prisma-schema", line));

  return dedupe(calls);
}

/** findByStatusAndCreatedAtBefore -> [status, created_at] */
export function derivedColumns(method: string): string[] {
  const m = /By(\w+)$/.exec(method);
  if (!m) return [];
  return m[1]
    .replace(/OrderBy\w+$/, "")
    .split(/And|Or/)
    .map((p) =>
      p.replace(/(GreaterThanEqual|LessThanEqual|GreaterThan|LessThan|Between|Before|After|IsNull|IsNotNull|NotNull|Null|NotIn|In|NotLike|Like|StartingWith|EndingWith|Containing|IgnoreCase|IsTrue|IsFalse|True|False|Not|Is|Equals|Exists)$/g, ""),
    )
    .filter(Boolean)
    .map((p) => camelToSnake(p[0].toLowerCase() + p.slice(1)));
}

function dedupe(calls: RawDbCall[]): RawDbCall[] {
  const seen = new Set<string>();
  return calls.filter((c) => {
    const k = `${c.line}|${c.operation}|${c.tables.join(",")}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ======================================================================================================
// Error log statements (added in the PR)
// ======================================================================================================

const LOG_RE =
  /\b(?:log|logger|LOG|LOGGER|_log|_logger|this\.log|this\.logger|self\.logger|self\.log|console|logging|Log|slog|sugar|zap\.L\(\)|zap\.S\(\)|Rails\.logger|log\.ctx\(\w*\))\s*\.\s*(error|err|fatal|critical|exception|severe|Error|Errorf|Errorw|Fatal|Fatalf|Critical|ErrorContext|warn|warning|Warn)\s*\(\s*(?:[\w.]+\s*,\s*)?(f?r?)(['"`])((?:\\.|(?!\3).)*)\3/;

export interface RawErrorLog {
  line: number;
  level: string;
  searchText: string;
  raw: string;
}

export function extractErrorLogs(addedText: Array<{ line: number; text: string }>): RawErrorLog[] {
  const out: RawErrorLog[] = [];
  for (const { line, text } of addedText) {
    const m = LOG_RE.exec(text);
    if (!m) continue;
    const level = m[1].toLowerCase().replace(/(f|w|context)$/, "");
    const message = m[4];
    const fragments = message
      .split(/\{\}|\{[^}]*\}|%[sdvifjoO%]|\$\{[^}]*\}|#\{[^}]*\}|%\([^)]*\)[sd]|\\n|:\s*$/)
      .map((f) => f.trim().replace(/[:\-=,.]+$/, "").trim())
      .filter((f) => f.length >= 6);
    const searchText = fragments.sort((a, b) => b.length - a.length)[0];
    if (!searchText) continue;
    out.push({ line, level: level.startsWith("warn") ? "warn" : "error", searchText, raw: truncate(text, 200) });
  }
  return out;
}
