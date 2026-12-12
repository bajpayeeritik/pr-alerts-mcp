/* eslint-disable @typescript-eslint/no-explicit-any */
import { parse, type ParserPlugin } from "@babel/parser";
import type { Trigger } from "../types.js";
import { normalizeApiPath } from "../util.js";

type N = any;

export interface RawApiCall {
  method: string;
  path: string;
  normalizedPath: string;
  query?: string;
  kind: "rest" | "graphql" | "websocket" | "sse";
  graphqlOperation?: string;
  /** root field the operation selects, e.g. createOrder */
  graphqlField?: string;
  client: string;
  line: number;
  trigger: Trigger;
  strong?: boolean;
  enclosingFunction?: string;
  component?: string;
  /** Top-level helper that owns this call (function name, obj.prop, .method), if any */
  ownerKey?: string;
}

export interface CallSite {
  callee: string;
  line: number;
  trigger: Trigger;
  strong?: boolean;
  enclosingFunction?: string;
  component?: string;
  ownerKey?: string;
}

export interface ImportInfo {
  source: string;
  names: Array<{ local: string; imported: string }>;
}

export interface FileApiScan {
  file: string;
  calls: RawApiCall[];
  callSites: CallSite[];
  imports: ImportInfo[];
  /** helper key -> exported? */
  helpers: Map<string, boolean>;
  /** RTK Query endpoint name -> index into calls */
  rtkEndpoints: Map<string, number>;
  /** Local name bound to `export default`, if it is an identifier / named declaration */
  defaultExport?: string;
  /** exported name -> local name, for `export { a as b }` */
  exportAliases: Map<string, string>;
  /** `export * from` / `export { x } from` sources */
  reexports: Array<{ source: string; names?: Array<{ local: string; exported: string }> }>;
  parseError?: string;
}

export interface ScanOptions {
  apiClients?: string[];
  apiFunctions?: string[];
}

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "request"]);
const KNOWN_CLIENTS = new Set([
  "axios",
  "http",
  "httpclient",
  "$http",
  "api",
  "apiclient",
  "client",
  "request",
  "superagent",
  "ky",
  "got",
  "instance",
  "axiosinstance",
  "fetcher",
  "httpservice",
  "rest",
  "restclient",
  "$axios",
  "$api",
  "wretch",
]);
const FETCH_FUNCS = new Set(["fetch", "$fetch", "ofetch", "useFetch", "useLazyFetch", "fetchJson", "fetchJSON"]);
const WRAPPER_FUNC =
  /^(request|apiRequest|makeRequest|sendRequest|apiCall|callApi|httpRequest|api|http|fetcher|apiFetch|fetchApi|customFetch|authFetch|authedFetch|fetchWithAuth|fetchWithToken|get|post|put|patch|del|remove|httpGet|httpPost|httpPut|httpPatch|httpDelete|apiGet|apiPost|apiPut|apiPatch|apiDelete|getJson|postJson|putJson|getJSON|postJSON)$/i;
const GQL_HOOKS: Record<string, Trigger> = {
  useQuery: "mount",
  useSuspenseQuery: "mount",
  useBackgroundQuery: "mount",
  useSubscription: "mount",
  useLazyQuery: "event",
  useMutation: "event",
};
const MOUNT_CALLEES = new Set([
  "onMounted",
  "onBeforeMount",
  "useMount",
  "useOnMount",
  "onMount",
  "onInit",
  "useQuery",
  "useSuspenseQuery",
  "useInfiniteQuery",
  "useSuspenseInfiniteQuery",
  "useQueries",
  "useSWR",
  "useSWRImmutable",
  "useSWRInfinite",
  "useFetch",
  "useAsyncData",
  "useLazyAsyncData",
  "createResource",
  "createQuery",
  "useAsync",
]);
const EFFECT_CALLEES = new Set(["watch", "watchEffect", "onUpdated", "createEffect", "useUpdateEffect", "afterUpdate", "$effect"]);
const EVENT_CALLEES = new Set(["useMutation", "createMutation", "useSWRMutation", "addEventListener", "useCallback"]);
const MOUNT_METHODS = new Set(["componentDidMount", "ngOnInit", "ngAfterViewInit", "mounted", "created", "beforeMount", "onMount", "setup"]);
const EFFECT_METHODS = new Set(["componentDidUpdate", "ngOnChanges", "updated", "watch"]);
const PAGE_LOAD_FUNCS = new Set(["getServerSideProps", "getStaticProps", "getInitialProps", "loader", "clientLoader", "generateMetadata", "asyncData", "serverLoader"]);
const EVENT_NAME =
  /^(handle|on)[A-Z_]|^(submit|click|save|delete|remove|create|update|toggle|confirm|cancel|approve|reject|login|logout|signup|signIn|signOut|register|upload|download|send|retry|refresh|reload|apply|checkout|pay|place|add|edit)/i;
const SKIP_KEYS = new Set(["loc", "start", "end", "leadingComments", "trailingComments", "innerComments", "extra", "range", "tokens", "comments"]);

function pluginsFor(path: string, langHint?: string): ParserPlugin[][] {
  const lang = langHint ?? path.split(".").pop()?.toLowerCase() ?? "js";
  const deco: ParserPlugin = "decorators-legacy";
  if (lang === "ts" || lang === "mts" || lang === "cts") return [["typescript", deco], ["typescript", "jsx", deco]];
  if (lang === "tsx") return [["typescript", "jsx", deco]];
  return [["jsx", deco], ["typescript", "jsx", deco], ["flow", "jsx", deco]];
}

function parseCode(code: string, path: string, langHint?: string): N {
  let lastErr: unknown;
  for (const plugins of pluginsFor(path, langHint)) {
    try {
      return parse(code, {
        sourceType: "unambiguous",
        errorRecovery: true,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
        allowImportExportEverywhere: true,
        allowUndeclaredExports: true,
        plugins,
      });
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

/** Vue / Svelte / Astro: return script blocks with their starting line offset */
function scriptBlocks(path: string, content: string): Array<{ code: string; lineOffset: number; lang?: string }> {
  if (!/\.(vue|svelte|astro)$/i.test(path)) return [{ code: content, lineOffset: 0 }];
  const blocks: Array<{ code: string; lineOffset: number; lang?: string }> = [];
  if (/\.astro$/i.test(path)) {
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
    if (m) blocks.push({ code: m[1], lineOffset: 1, lang: "ts" });
  }
  // closing tag may carry whitespace or junk attributes, as browsers accept: </script >, </script foo>
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content))) {
    const attrs = m[1];
    const lang = /lang=["'](\w+)["']/.exec(attrs)?.[1];
    const start = m.index + m[0].indexOf(">") + 1;
    const lineOffset = content.slice(0, start).split("\n").length - 1;
    blocks.push({ code: m[2], lineOffset, lang });
  }
  return blocks;
}

function nameOf(node: N): string | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier" || node.type === "JSXIdentifier") return node.name;
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "PrivateName") return node.id?.name;
  return undefined;
}

/** Last identifier in a member chain: this.http -> http, api.v1 -> v1, axios -> axios */
function lastName(node: N): string | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier") return node.name;
  if (node.type === "ThisExpression") return "this";
  if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") return nameOf(node.property);
  if (node.type === "CallExpression") return lastName(node.callee);
  return undefined;
}

function unwrap(node: N): N {
  while (
    node &&
    (node.type === "TSAsExpression" ||
      node.type === "TSNonNullExpression" ||
      node.type === "TSSatisfiesExpression" ||
      node.type === "TSTypeAssertion" ||
      node.type === "ParenthesizedExpression" ||
      node.type === "AwaitExpression")
  ) {
    node = node.expression ?? node.argument;
  }
  return node;
}

const WRAPPING_CALLS = /^(useCallback|useMemo|memo|forwardRef|observer|debounce|throttle|useEvent|useEffectEvent|withRouter|connect)$/;

function functionName(node: N, parent: N, grandparent?: N): string | undefined {
  if (node.id?.name) return node.id.name;
  if (node.type === "ClassMethod" || node.type === "ObjectMethod" || node.type === "ClassPrivateMethod") return nameOf(node.key);
  if (!parent) return undefined;
  // const load = useCallback(async () => {...}, []) / export const Page = memo(() => ...)
  if ((parent.type === "CallExpression" || parent.type === "OptionalCallExpression") && WRAPPING_CALLS.test(lastName(parent.callee) ?? "")) {
    return grandparent?.type === "VariableDeclarator" ? nameOf(grandparent.id) : undefined;
  }
  if (parent.type === "VariableDeclarator") return nameOf(parent.id);
  if (parent.type === "ObjectProperty" || parent.type === "ClassProperty" || parent.type === "ClassPrivateProperty") return nameOf(parent.key);
  if (parent.type === "AssignmentExpression") return lastName(parent.left);
  return undefined;
}

const isFunction = (n: N) =>
  n &&
  (n.type === "FunctionDeclaration" ||
    n.type === "FunctionExpression" ||
    n.type === "ArrowFunctionExpression" ||
    n.type === "ObjectMethod" ||
    n.type === "ClassMethod" ||
    n.type === "ClassPrivateMethod");

const isComponentName = (s: string | undefined) => !!s && /^[A-Z][A-Za-z0-9]*$/.test(s);

function walk(node: N, visit: (node: N, ancestors: N[]) => void, ancestors: N[] = []): void {
  if (!node || typeof node.type !== "string") return;
  visit(node, ancestors);
  ancestors.push(node);
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const v = node[key];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === "string") walk(c, visit, ancestors);
    } else if (v && typeof v.type === "string") {
      walk(v, visit, ancestors);
    }
  }
  ancestors.pop();
}

interface Ctx {
  code: string;
  lineOffset: number;
  consts: Map<string, N>;
  clientBases: Map<string, string>;
  gqlDefs: Map<string, { opType: string; opName: string; field?: string; line: number; used: boolean; ownerKey?: string }>;
  clients: Set<string>;
  wrapperFuncs: Set<string>;
}

function graphqlOp(text: string): { opType: string; opName: string; field?: string } | null {
  // root field = first selection after the operation header; used to link to the backend resolver
  const m = /\b(query|mutation|subscription)\s+([A-Za-z_]\w*)[^{]*\{\s*(?:\w+\s*:\s*)?(\w+)/.exec(text) ?? /\b(query|mutation|subscription)\s+([A-Za-z_]\w*)/.exec(text);
  if (m) return { opType: m[1], opName: m[2], field: m[3] };
  const anon = /^\s*\{\s*(\w+)/.exec(text);
  if (anon) return { opType: "query", opName: "anonymous", field: anon[1] };
  return null;
}

function resolveConst(node: N, ctx: Ctx, depth = 0): N | undefined {
  if (depth > 5 || !node) return undefined;
  node = unwrap(node);
  if (node.type === "Identifier") {
    const v = ctx.consts.get(node.name);
    return v ? resolveConst(v, ctx, depth + 1) ?? v : undefined;
  }
  if (node.type === "MemberExpression" && !node.computed) {
    const obj = resolveConst(node.object, ctx, depth + 1);
    const key = nameOf(node.property);
    if (obj?.type === "ObjectExpression" && key) {
      const prop = obj.properties.find((p: N) => p.type === "ObjectProperty" && nameOf(p.key) === key);
      if (prop) return resolveConst(prop.value, ctx, depth + 1) ?? prop.value;
    }
    return undefined;
  }
  return node;
}

function exprLabel(node: N, ctx: Ctx): string {
  node = unwrap(node);
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression") return nameOf(node.property) ?? "param";
  if (node.type === "CallExpression") return lastName(node.callee) ?? "param";
  return ctx.code.slice(node.start, node.end).replace(/\s+/g, "").slice(0, 30) || "param";
}

/**
 * Turn an expression into a URL string. Unresolvable leading parts become {EXPR}, inner parts :param.
 * Returns null when nothing string-like can be derived.
 */
function urlText(node: N, ctx: Ctx, leading = true, depth = 0): string | null {
  if (!node || depth > 6) return null;
  node = unwrap(node);
  switch (node.type) {
    case "StringLiteral":
      return node.value;
    case "TemplateLiteral": {
      let out = "";
      node.quasis.forEach((q: N, i: number) => {
        out += q.value.cooked ?? q.value.raw;
        const e = node.expressions[i];
        if (e) {
          const resolved = urlText(e, ctx, false, depth + 1);
          if (resolved !== null && !/^[{:]/.test(resolved)) out += resolved;
          else if (out === "") out += `{${exprLabel(e, ctx)}}`;
          else out += `:${exprLabel(e, ctx)}`;
        }
      });
      return out;
    }
    case "BinaryExpression": {
      if (node.operator !== "+") return null;
      const l = urlText(node.left, ctx, leading, depth + 1) ?? (leading ? `{${exprLabel(node.left, ctx)}}` : `:${exprLabel(node.left, ctx)}`);
      const r = urlText(node.right, ctx, false, depth + 1) ?? `:${exprLabel(node.right, ctx)}`;
      return l + r;
    }
    case "Identifier":
    case "MemberExpression": {
      const resolved = resolveConst(node, ctx, depth + 1);
      if (resolved && resolved !== node && resolved.type !== "Identifier" && resolved.type !== "MemberExpression") {
        const t = urlText(resolved, ctx, leading, depth + 1);
        if (t !== null) return t;
      }
      const label = exprLabel(node, ctx);
      if (/url|uri|endpoint|path|route|base|host/i.test(label)) return leading ? `{${label}}` : `:${label}`;
      return null;
    }
    case "CallExpression": {
      // `${base}/x`.concat(...) / buildUrl('/x', ...) -> use first string-ish arg
      const callee = lastName(node.callee) ?? "";
      if (/url|path|endpoint|route|join/i.test(callee) && node.arguments.length) {
        const parts = node.arguments.map((a: N) => urlText(a, ctx, false, depth + 1)).filter((x: string | null) => x !== null);
        if (parts.length) return parts.join("/").replace(/\/{2,}/g, "/");
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * lenient=false: absolute paths / URLs only. true: also relative paths containing a slash ("orders/1").
 * "any": also bare words ("orders") — only for clients created with a baseURL.
 */
function looksLikeUrl(s: string | null, lenient: boolean | "any"): s is string {
  if (!s || s.length > 400 || /\s/.test(s.trim())) return false;
  if (/^https?:\/\//i.test(s) || /^wss?:\/\//i.test(s)) return true;
  if (s.startsWith("/") && !s.startsWith("//")) return true;
  if (/^\{[^}]+\}\//.test(s) || /^\{[^}]*(url|uri|base|host|api|endpoint)[^}]*\}$/i.test(s)) return true;
  if (lenient && /^[a-z0-9_-]+(\/[^\s]*)?$/i.test(s) && !/^[A-Z_]+$/.test(s) && (lenient === "any" || s.includes("/"))) return true;
  return false;
}

function objProp(obj: N, key: string): N | undefined {
  obj = unwrap(obj);
  if (obj?.type !== "ObjectExpression") return undefined;
  const p = obj.properties.find((p: N) => (p.type === "ObjectProperty" || p.type === "ObjectMethod") && nameOf(p.key) === key);
  return p?.type === "ObjectMethod" ? p : p?.value;
}

function methodFrom(node: N | undefined, ctx: Ctx): string | undefined {
  if (!node) return undefined;
  const m = urlText(node, ctx);
  return m && /^[a-z]+$/i.test(m) ? m.toUpperCase() : undefined;
}

function splitQuery(path: string): { path: string; query?: string } {
  const i = path.indexOf("?");
  return i === -1 ? { path } : { path: path.slice(0, i), query: path.slice(i + 1) };
}

function joinBase(base: string | undefined, path: string): string {
  if (!base || /^https?:\/\//i.test(path) || path.startsWith("{")) return path;
  if (/^https?:\/\//i.test(base)) base = base.replace(/^https?:\/\/[^/]+/i, "");
  return (base.replace(/\/$/, "") + "/" + path.replace(/^\//, "")).replace(/\/{2,}/g, "/") || "/";
}

interface Context {
  trigger: Trigger;
  /** trigger came from a hook / lifecycle / JSX handler rather than a naming guess */
  strong: boolean;
  enclosingFunction?: string;
  component?: string;
  ownerKey?: string;
}

const NOT_COMPONENT = /Service$|Api$|API$|Client$|Repository$|Store$|Slice$|Provider$|Module$/;

/**
 * Work out what triggers code at this position, plus enclosing function / component / top-level owner.
 * "Strong" signals (hooks, lifecycle methods, JSX on* props, queryFn/mutationFn) beat "weak" ones
 * (handler-style function names), which only count inside a component.
 */
function contextOf(ancestors: N[], self: N, fileComponent?: string): Context {
  let strong: Trigger | undefined;
  let weak: Trigger | undefined;
  let enclosingFunction: string | undefined;
  let component: string | undefined;
  let child = self;
  // Vue / Svelte single-file components: the whole script is the component
  let insideComponent = Boolean(fileComponent);

  for (let i = ancestors.length - 1; i >= 0; i--) {
    const a = ancestors[i];
    const parent = ancestors[i - 1];

    if (isFunction(a)) {
      const fname = functionName(a, parent, ancestors[i - 2]);
      if (!enclosingFunction && fname) enclosingFunction = fname;
      if (isComponentName(fname) && !NOT_COMPONENT.test(fname!)) {
        component = component ?? fname;
        insideComponent = true;
      }
      if (!strong && fname) {
        if (MOUNT_METHODS.has(fname) && (a.type === "ClassMethod" || a.type === "ObjectMethod" || parent?.type === "ObjectProperty")) strong = "mount";
        else if (EFFECT_METHODS.has(fname) && (a.type === "ClassMethod" || a.type === "ObjectMethod")) strong = "effect";
        else if (PAGE_LOAD_FUNCS.has(fname)) strong = "page-load";
        else if (fname === "load" && isTopLevelExport(ancestors, i)) strong = "page-load";
        else if (!weak && EVENT_NAME.test(fname)) weak = "event";
      }
    }

    if (!strong && (a.type === "CallExpression" || a.type === "OptionalCallExpression")) {
      const callee = lastName(a.callee);
      const isArg = a.arguments?.includes(child);
      if (callee && isArg) {
        if (callee === "useEffect" || callee === "useLayoutEffect" || callee === "useInsertionEffect") {
          const deps = a.arguments[1];
          strong = deps?.type === "ArrayExpression" && deps.elements.length === 0 ? "mount" : "effect";
        } else if (MOUNT_CALLEES.has(callee)) strong = "mount";
        else if (EFFECT_CALLEES.has(callee)) strong = "effect";
        else if (EVENT_CALLEES.has(callee) && callee !== "useCallback") strong = "event";
      }
    }

    if (!strong && a.type === "ObjectProperty") {
      const key = nameOf(a.key);
      if (key === "queryFn" || key === "fetcher") strong = "mount";
      else if (key === "loader") strong = "page-load";
      else if (key === "mutationFn" || key === "onSubmit" || key === "onClick") strong = "event";
      else if (key === "methods" && parent?.type === "ObjectExpression") strong = "event"; // Vue options API
    }

    if (!strong && a.type === "JSXAttribute" && /^on[A-Z]/.test(nameOf(a.name) ?? "")) strong = "event";
    if (a.type === "ClassDeclaration" || a.type === "ClassExpression") {
      const cname = a.id?.name;
      if (cname && isComponentName(cname) && !NOT_COMPONENT.test(cname)) {
        component = component ?? cname;
        insideComponent = true;
      }
    }
    child = a;
  }

  const ownerKey = topLevelOwner(ancestors);
  const trigger: Trigger = strong ?? (insideComponent ? weak : undefined) ?? (!insideComponent && ownerKey ? "definition" : "unknown");
  return { trigger, strong: Boolean(strong), enclosingFunction, component: component ?? fileComponent, ownerKey };
}

function isTopLevelExport(ancestors: N[], i: number): boolean {
  const p = ancestors[i - 1];
  const gp = ancestors[i - 2];
  const ggp = ancestors[i - 3];
  if (p?.type === "ExportNamedDeclaration" || p?.type === "ExportDefaultDeclaration") return true;
  if (p?.type === "VariableDeclarator" && gp?.type === "VariableDeclaration" && ggp?.type === "ExportNamedDeclaration") return true;
  return false;
}

/** Key of the top-level declaration that owns the current position: fn, obj.prop, Class.method + .method */
function topLevelOwner(ancestors: N[]): string | undefined {
  const progIdx = ancestors.findIndex((a) => a.type === "Program");
  if (progIdx === -1) return undefined;
  let i = progIdx + 1;
  let top = ancestors[i];
  if (!top) return undefined;
  if (top.type === "ExportNamedDeclaration" || top.type === "ExportDefaultDeclaration") {
    top = ancestors[++i];
    if (!top) return undefined;
    if (isFunction(top) && !top.id) return "default";
    if (unwrap(top).type === "ObjectExpression") {
      const prop = ancestors[i + 1];
      const key = prop ? nameOf(prop.key) : undefined;
      return key ? `default.${key}` : "default";
    }
  }
  if (top.type === "FunctionDeclaration") return top.id?.name;
  if (top.type === "ClassDeclaration") {
    const method = ancestors.slice(i + 1).find((a) => a.type === "ClassMethod" || a.type === "ClassProperty");
    const m = method ? nameOf(method.key) : undefined;
    return m ? `${top.id?.name ?? "default"}.${m}` : undefined;
  }
  if (top.type === "VariableDeclaration") {
    const decl = ancestors[i + 1];
    if (decl?.type !== "VariableDeclarator") return undefined;
    const name = nameOf(decl.id);
    if (!name) return undefined;
    const init = ancestors[i + 2];
    if (init && unwrap(init)?.type === "ObjectExpression") {
      const prop = ancestors[i + 3];
      const key = prop ? nameOf(prop.key) : undefined;
      return key ? `${name}.${key}` : name;
    }
    if (init && init.type === "CallExpression") {
      // createApi({ endpoints: ... }) / defineStore('x', { actions: {...} })
      return name;
    }
    return name;
  }
  return undefined;
}

export function scanFrontendFile(file: string, content: string, opts: ScanOptions = {}): FileApiScan {
  const scan: FileApiScan = {
    file,
    calls: [],
    callSites: [],
    imports: [],
    helpers: new Map(),
    rtkEndpoints: new Map(),
    exportAliases: new Map(),
    reexports: [],
  };
  for (const block of scriptBlocks(file, content)) {
    try {
      const ast = parseCode(block.code, file, block.lang);
      scanAst(ast, block.code, block.lineOffset, scan, opts);
    } catch (e) {
      scan.parseError = (e as Error).message;
      regexFallback(block.code, block.lineOffset, scan);
    }
  }
  return scan;
}

function scanAst(ast: N, code: string, lineOffset: number, scan: FileApiScan, opts: ScanOptions): void {
  const ctx: Ctx = {
    code,
    lineOffset,
    consts: new Map(),
    clientBases: new Map(),
    gqlDefs: new Map(),
    clients: new Set([...KNOWN_CLIENTS, ...(opts.apiClients ?? []).map((s) => s.toLowerCase())]),
    wrapperFuncs: new Set(opts.apiFunctions ?? []),
  };
  const line = (n: N) => (n.loc?.start.line ?? 1) + lineOffset;
  const sfc = /\.(vue|svelte|astro)$/i.exec(scan.file);
  const fileComponent = sfc ? scan.file.split("/").pop()!.replace(/\.\w+$/, "") : undefined;
  const ctxOf = (ancestors: N[], node: N) => contextOf(ancestors, node, fileComponent);

  // Pass 1: imports, constants, client instances, gql documents, helper declarations
  walk(ast, (node, ancestors) => {
    if (node.type === "ImportDeclaration") {
      scan.imports.push({
        source: node.source.value,
        names: node.specifiers.map((s: N) => ({
          local: s.local.name,
          imported: s.type === "ImportDefaultSpecifier" ? "default" : s.type === "ImportNamespaceSpecifier" ? "*" : nameOf(s.imported) ?? s.local.name,
        })),
      });
    }
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init) {
      const init = unwrap(node.init);
      const name = node.id.name;
      if (["StringLiteral", "TemplateLiteral", "ObjectExpression", "BinaryExpression", "Identifier", "MemberExpression"].includes(init.type)) {
        ctx.consts.set(name, init);
      }
      // axios.create({ baseURL }) / ky.create({ prefixUrl }) / ky.extend / wretch('/api')
      if (init.type === "CallExpression") {
        const callee = init.callee;
        const obj = callee.type === "MemberExpression" ? lastName(callee.object) : undefined;
        const prop = callee.type === "MemberExpression" ? nameOf(callee.property) : nameOf(callee);
        if ((obj === "axios" && prop === "create") || (obj === "ky" && (prop === "create" || prop === "extend"))) {
          const cfg = init.arguments[0];
          const base = urlText(objProp(cfg, "baseURL") ?? objProp(cfg, "prefixUrl") ?? objProp(cfg, "baseUrl"), ctx);
          ctx.clients.add(name.toLowerCase());
          ctx.clientBases.set(name, base ?? "");
        } else if (prop === "wretch" || prop === "createClient" || prop === "createFetch" || prop === "$fetch.create") {
          ctx.clients.add(name.toLowerCase());
        }
      }
      if (init.type === "TaggedTemplateExpression" && ["gql", "graphql"].includes(nameOf(init.tag) ?? "")) {
        const text = init.quasi.quasis.map((q: N) => q.value.raw).join("");
        const op = graphqlOp(text);
        if (op) ctx.gqlDefs.set(name, { ...op, line: line(node), used: false, ownerKey: name });
      }
    }
    if (node.type === "ExportDefaultDeclaration") {
      const d = unwrap(node.declaration);
      scan.defaultExport = d?.type === "Identifier" ? d.name : d?.id?.name ?? scan.defaultExport;
    }
    if (node.type === "ExportNamedDeclaration") {
      const names = (node.specifiers ?? [])
        .filter((s: N) => s.type === "ExportSpecifier")
        .map((s: N) => ({ local: nameOf(s.local)!, exported: nameOf(s.exported)! }));
      if (node.source) scan.reexports.push({ source: node.source.value, names });
      else for (const n of names) if (n.local !== n.exported) scan.exportAliases.set(n.exported, n.local);
    }
    if (node.type === "ExportAllDeclaration" && node.source) scan.reexports.push({ source: node.source.value });
    void ancestors;
  });

  const addCall = (node: N, ancestors: N[], call: Omit<RawApiCall, "line" | "trigger" | "normalizedPath" | "enclosingFunction" | "component" | "ownerKey">, forceTrigger?: Trigger) => {
    const c = ctxOf(ancestors, node);
    const { path, query } = splitQuery(call.path);
    const raw: RawApiCall = {
      ...call,
      path,
      query: call.query ?? query,
      normalizedPath: call.kind === "graphql" ? `/graphql#${call.graphqlField ?? call.graphqlOperation?.split(" ").pop() ?? ""}` : normalizeApiPath(path),
      line: line(node),
      trigger: forceTrigger && !c.strong ? forceTrigger : c.trigger,
      strong: c.strong || Boolean(forceTrigger),
      enclosingFunction: c.enclosingFunction,
      component: c.component,
      ownerKey: c.ownerKey,
    };
    scan.calls.push(raw);
    if (raw.ownerKey) registerHelper(scan, raw.ownerKey, ancestors);
    return scan.calls.length - 1;
  };

  // Pass 2: HTTP calls and call sites
  walk(ast, (node, ancestors) => {
    if (node.type === "NewExpression") {
      const ctor = nameOf(node.callee);
      if (ctor === "EventSource" || ctor === "WebSocket") {
        const url = urlText(node.arguments[0], ctx);
        if (looksLikeUrl(url, false)) {
          addCall(node, ancestors, { method: ctor === "WebSocket" ? "WS" : "GET", path: url, kind: ctor === "WebSocket" ? "websocket" : "sse", client: ctor });
        }
      }
      return;
    }
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") {
      // functions passed by reference: useQuery({ queryFn: getOrders }), onClick={handleX} handled via names
      if (node.type === "ObjectProperty" && ["queryFn", "mutationFn", "fetcher", "loader"].includes(nameOf(node.key) ?? "")) {
        const v = unwrap(node.value);
        const key = calleeKey(v);
        if (key && (v.type === "Identifier" || v.type === "MemberExpression")) {
          const c = ctxOf([...ancestors, node], v);
          scan.callSites.push({ callee: key, line: line(v), ...c });
        }
      }
      return;
    }

    const callee = unwrap(node.callee);
    const args = node.arguments ?? [];

    // ---- plain function calls --------------------------------------------------------------
    if (callee.type === "Identifier") {
      const fn = callee.name;
      if (FETCH_FUNCS.has(fn)) {
        const url = urlText(args[0], ctx);
        if (looksLikeUrl(url, false)) {
          const method = methodFrom(objProp(args[1], "method"), ctx) ?? "GET";
          addCall(node, ancestors, { method, path: url, kind: "rest", client: fn }, fn.startsWith("use") ? "mount" : undefined);
          return;
        }
      }
      if (fn === "useSWR" || fn === "useSWRImmutable" || fn === "useSWRInfinite") {
        const keyNode = unwrap(args[0]);
        const url = urlText(keyNode?.type === "ArrayExpression" ? keyNode.elements[0] : keyNode, ctx);
        if (looksLikeUrl(url, false)) {
          addCall(node, ancestors, { method: "GET", path: url, kind: "rest", client: fn }, "mount");
          return;
        }
      }
      if (fn === "axios" || ctx.clientBases.has(fn) || ctx.clients.has(fn.toLowerCase())) {
        const first = unwrap(args[0]);
        const mode = ctx.clientBases.get(fn) ? "any" : true;
        if (first?.type === "ObjectExpression") {
          const url = urlText(objProp(first, "url"), ctx);
          if (looksLikeUrl(url, mode)) {
            addCall(node, ancestors, { method: methodFrom(objProp(first, "method"), ctx) ?? "GET", path: joinBase(ctx.clientBases.get(fn), url), kind: "rest", client: fn });
            return;
          }
        } else {
          const url = urlText(first, ctx);
          if (looksLikeUrl(url, mode)) {
            addCall(node, ancestors, { method: methodFrom(objProp(args[1], "method"), ctx) ?? "GET", path: joinBase(ctx.clientBases.get(fn), url), kind: "rest", client: fn });
            return;
          }
        }
      }
      if (GQL_HOOKS[fn] && args[0]?.type === "Identifier") {
        const def = ctx.gqlDefs.get(args[0].name);
        if (def) {
          def.used = true;
          addCall(node, ancestors, { method: "POST", path: "/graphql", kind: "graphql", graphqlOperation: `${def.opType} ${def.opName}`, graphqlField: def.field, client: fn }, GQL_HOOKS[fn]);
          return;
        }
        // imported document: resolve cross-file through the call-site table
        const c = ctxOf(ancestors, node);
        scan.callSites.push({ callee: args[0].name, line: line(node), ...c, trigger: c.trigger === "unknown" ? GQL_HOOKS[fn] : c.trigger });
        return;
      }
      if (ctx.wrapperFuncs.has(fn) || WRAPPER_FUNC.test(fn)) {
        const first = unwrap(args[0]);
        const url = first?.type === "ObjectExpression" ? urlText(objProp(first, "url"), ctx) : urlText(first, ctx);
        if (looksLikeUrl(url, false)) {
          const fromName = /(get|post|put|patch|delete|del)(json)?$/i.exec(fn)?.[1]?.toUpperCase();
          const method =
            methodFrom(first?.type === "ObjectExpression" ? objProp(first, "method") : objProp(args[1], "method"), ctx) ??
            (fromName === "DEL" ? "DELETE" : fromName) ??
            (typeof args[1]?.value === "string" && /^(get|post|put|patch|delete)$/i.test(args[1].value) ? args[1].value.toUpperCase() : "GET");
          addCall(node, ancestors, { method, path: url, kind: "rest", client: fn });
          return;
        }
      }
    }

    // ---- member calls: client.get('/x'), this.http.post(...), builder.query({...}) ----------
    if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") {
      const prop = nameOf(callee.property);
      const objName = lastName(callee.object);
      const objLower = objName?.toLowerCase() ?? "";

      if (prop && HTTP_METHODS.has(prop) && objName) {
        const known = ctx.clients.has(objLower) || ctx.clientBases.has(objName);
        const nameHint = /(api|http|client|axios|request|fetcher|rest)$/i.test(objName);
        const mode = ctx.clientBases.get(objName) ? "any" : known;
        if (known || nameHint) {
          const first = unwrap(args[0]);
          if (prop === "request" && first?.type === "ObjectExpression") {
            const url = urlText(objProp(first, "url"), ctx);
            if (looksLikeUrl(url, mode)) {
              addCall(node, ancestors, { method: methodFrom(objProp(first, "method"), ctx) ?? "GET", path: joinBase(ctx.clientBases.get(objName), url), kind: "rest", client: `${objName}.request` });
              return;
            }
          }
          const url = urlText(first, ctx);
          if (prop !== "request" && looksLikeUrl(url, mode)) {
            addCall(node, ancestors, { method: prop.toUpperCase(), path: joinBase(ctx.clientBases.get(objName), url), kind: "rest", client: `${objName}.${prop}` });
            return;
          }
        }
      }

      if (prop === "fetch" && ["window", "globalThis", "self"].includes(objName ?? "")) {
        const url = urlText(args[0], ctx);
        if (looksLikeUrl(url, false)) {
          addCall(node, ancestors, { method: methodFrom(objProp(args[1], "method"), ctx) ?? "GET", path: url, kind: "rest", client: "fetch" });
          return;
        }
      }

      // XMLHttpRequest: xhr.open('POST', url)
      if (prop === "open" && args.length >= 2 && args[0]?.type === "StringLiteral" && /^(get|post|put|patch|delete)$/i.test(args[0].value)) {
        const url = urlText(args[1], ctx);
        if (looksLikeUrl(url, false)) {
          addCall(node, ancestors, { method: args[0].value.toUpperCase(), path: url, kind: "rest", client: "XMLHttpRequest" });
          return;
        }
      }

      // Apollo / urql client: client.query({ query: DOC }) / client.mutate({ mutation: DOC })
      if ((prop === "query" || prop === "mutate" || prop === "mutation" || prop === "subscribe") && args[0]?.type === "ObjectExpression") {
        const docNode = objProp(args[0], "query") ?? objProp(args[0], "mutation") ?? objProp(args[0], "document");
        const def = docNode?.type === "Identifier" ? ctx.gqlDefs.get(docNode.name) : undefined;
        if (def) {
          def.used = true;
          addCall(node, ancestors, { method: "POST", path: "/graphql", kind: "graphql", graphqlOperation: `${def.opType} ${def.opName}`, graphqlField: def.field, client: `${objName}.${prop}` });
          return;
        }
      }

      // RTK Query: builder.query({ query: (id) => `/orders/${id}` }) / builder.mutation({ query: (b) => ({ url, method }) })
      if ((prop === "query" || prop === "mutation" || prop === "infiniteQuery") && /^(builder|build|b)$/.test(objName ?? "") && args[0]?.type === "ObjectExpression") {
        const q = objProp(args[0], "query");
        let ret: N = q;
        if (q && isFunction(q)) {
          ret = q.body?.type === "BlockStatement" ? q.body.body.find((s: N) => s.type === "ReturnStatement")?.argument : q.body;
        }
        ret = unwrap(ret);
        let url: string | null = null;
        let method: string | undefined;
        if (ret?.type === "ObjectExpression") {
          url = urlText(objProp(ret, "url"), ctx);
          method = methodFrom(objProp(ret, "method"), ctx);
        } else {
          url = urlText(ret, ctx);
        }
        const endpointProp = [...ancestors].reverse().find((a) => a.type === "ObjectProperty");
        const endpointName = endpointProp ? nameOf(endpointProp.key) : undefined;
        if (url !== null) {
          const idx = addCall(node, ancestors, {
            method: method ?? (prop === "mutation" ? "POST" : "GET"),
            path: url.startsWith("/") || url.startsWith("{") || /^https?:/.test(url) ? url : "/" + url,
            kind: "rest",
            client: "rtk-query",
          });
          scan.calls[idx].trigger = "definition";
          if (endpointName) scan.rtkEndpoints.set(endpointName, idx);
          return;
        }
      }
    }

    // ---- anything else is a potential call site of an API helper ------------------------------
    const key = calleeKey(callee);
    if (key && !/^(console|Math|JSON|Object|Array|Promise|String|Number|Date|React)\b/.test(key)) {
      const c = ctxOf(ancestors, node);
      scan.callSites.push({ callee: key, line: line(node), ...c });
    }
  });

  // Local functions inside a component inherit the trigger of the place that invokes them:
  //   const load = useCallback(() => api.get(...)); useEffect(() => { load() }, [])  ->  mount
  for (let pass = 0; pass < 2; pass++) {
    const inherit = (enclosing: string | undefined, owner: string | undefined): CallSite | undefined => {
      if (!enclosing || enclosing === owner) return undefined;
      return scan.callSites.find((s) => s.callee === enclosing && s.ownerKey === owner && s.strong);
    };
    for (const c of scan.calls) {
      if (c.strong) continue;
      const site = inherit(c.enclosingFunction, c.ownerKey);
      if (site) Object.assign(c, { trigger: site.trigger, strong: true });
    }
    for (const s of scan.callSites) {
      if (s.strong) continue;
      const site = inherit(s.enclosingFunction, s.ownerKey);
      if (site && site !== s) Object.assign(s, { trigger: site.trigger, strong: true });
    }
  }

  // GraphQL documents defined here but executed elsewhere (or not found)
  for (const [name, def] of ctx.gqlDefs) {
    if (def.used) continue;
    scan.calls.push({
      method: "POST",
      path: "/graphql",
      normalizedPath: `/graphql#${def.field ?? def.opName}`,
      graphqlField: def.field,
      kind: "graphql",
      graphqlOperation: `${def.opType} ${def.opName}`,
      client: "gql",
      line: def.line,
      trigger: "definition",
      ownerKey: name,
    });
    scan.helpers.set(name, true);
  }
}

function registerHelper(scan: FileApiScan, key: string, ancestors: N[]): void {
  const exported = ancestors.some((a) => a.type === "ExportNamedDeclaration" || a.type === "ExportDefaultDeclaration");
  scan.helpers.set(key, exported || scan.helpers.get(key) === true);
  const dot = key.indexOf(".");
  if (dot > 0) scan.helpers.set(key.slice(dot), true); // ".method" for this.service.method() call sites
}

/** foo -> "foo", ordersApi.list -> "ordersApi.list", this.orderService.getOrders -> ".getOrders" */
function calleeKey(callee: N): string | undefined {
  callee = unwrap(callee);
  if (!callee) return undefined;
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") {
    const prop = nameOf(callee.property);
    if (!prop) return undefined;
    const obj = unwrap(callee.object);
    if (obj.type === "Identifier") return `${obj.name}.${prop}`;
    return `.${prop}`;
  }
  return undefined;
}

/** Last-resort scan for files Babel cannot parse */
function regexFallback(code: string, lineOffset: number, scan: FileApiScan): void {
  const re = /\b(fetch|axios(?:\.(get|post|put|patch|delete))?|\w*(?:api|http|client)\.(get|post|put|patch|delete))\s*\(\s*(['"`])([^'"`]+)\4/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    const method = (m[2] ?? m[3] ?? "GET").toUpperCase();
    const path = m[5].replace(/\$\{([^}]+)\}/g, (_s, e: string) => `:${e.split(".").pop()}`);
    if (!looksLikeUrl(path, false)) continue;
    const line = code.slice(0, m.index).split("\n").length + lineOffset;
    scan.calls.push({ method, path, normalizedPath: normalizeApiPath(path), kind: "rest", client: m[1], line, trigger: "unknown" });
  }
}
