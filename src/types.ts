export type ChangeStatus = "new" | "changed" | "unchanged" | "removed" | "user-added";

export type FileKind = "frontend" | "backend" | "migration" | "test" | "other";

export type Trigger =
  | "page-load" // SSR loaders, getServerSideProps, route loaders
  | "mount" // useEffect / ngOnInit / onMounted / data hooks
  | "effect" // effects with dependencies (re-run on change)
  | "event" // click / submit / change handlers, mutations
  | "definition" // API helper defined but no call site found in analysed files
  | "unknown";

export interface PrRef {
  owner: string;
  repo: string;
  number: number;
  /** Host of the GitHub instance, e.g. github.com or github.mycorp.com */
  host: string;
}

export interface PrFile {
  path: string;
  previousPath?: string;
  status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";
  additions: number;
  deletions: number;
  patch?: string;
  kind: FileKind;
}

export interface ApiCall {
  /** Stable id (A1, A2, ...). Never reused after removal. */
  id: string;
  method: string;
  /** Display path, params as :name, base-url expressions as {EXPR} */
  path: string;
  /** Path used for matching (no base placeholder, no query string) */
  normalizedPath: string;
  query?: string;
  kind: "rest" | "graphql" | "websocket" | "sse";
  graphqlOperation?: string;
  client: string;
  file?: string;
  line?: number;
  /** Where the request is actually triggered (component/call site), if different from the definition */
  callSite?: { file: string; line: number; via: string };
  enclosingFunction?: string;
  component?: string;
  trigger: Trigger;
  status: ChangeStatus;
  /** Matched backend route, if one was found in the PR */
  backendRoute?: string;
  note?: string;
}

export interface BackendRoute {
  method: string;
  path: string;
  normalizedPath: string;
  framework: string;
  file: string;
  line: number;
  handler?: string;
  status: ChangeStatus;
}

export type DbOperation = "read" | "insert" | "update" | "delete" | "upsert" | "ddl" | "unknown";

export interface DbCall {
  /** Stable id (D1, D2, ...) */
  id: string;
  operation: DbOperation;
  tables: string[];
  /** exact = taken from SQL / annotations; inferred = guessed from entity/repository names */
  tableConfidence: "exact" | "inferred";
  columns: string[];
  /** columns written (SET / INSERT list / ADD COLUMN), when known */
  writeColumns?: string[];
  /** columns used in WHERE / derived-query filters, when known */
  filterColumns?: string[];
  framework: string;
  kind: "sql" | "orm" | "migration";
  file?: string;
  line?: number;
  snippet: string;
  enclosingFunction?: string;
  /** Backend route whose handler contains this call (same-file heuristic) */
  route?: string;
  status: ChangeStatus;
  note?: string;
}

export interface ErrorLogStatement {
  file: string;
  line: number;
  level: string;
  /** Longest literal fragment of the message, safe to use as a text search */
  searchText: string;
  raw: string;
  status: ChangeStatus;
}

export interface PrAnalysis {
  key: string;
  pr: PrRef & {
    title: string;
    url: string;
    author: string;
    headSha: string;
    baseSha: string;
    body: string;
  };
  analyzedAt: string;
  files: Array<Omit<PrFile, "patch">>;
  apiCalls: ApiCall[];
  removedApiCalls: ApiCall[];
  apiCallsConfirmed: boolean;
  routes: BackendRoute[];
  dbCalls: DbCall[];
  dbCallsConfirmed: boolean;
  errorLogs: ErrorLogStatement[];
  warnings: string[];
  nextApiId: number;
  nextDbId: number;
}
