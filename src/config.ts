import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface ServiceMapping {
  /** Glob(s) on backend file paths, e.g. "services/orders/**" */
  paths?: string[];
  /** Path prefixes of API calls served by this service, e.g. "/api/orders" */
  apiPrefixes?: string[];
  applicationName?: string;
  subsystemName?: string;
  /** Metabase database id holding this service's tables */
  metabaseDatabaseId?: number;
}

export interface Config {
  github: {
    /** Token for this request/process. Normally set from env or (HTTP mode) the caller's x-github-token header. */
    token?: string;
    /** Override API base. Default: https://api.github.com, or https://<host>/api/v3 for GitHub Enterprise */
    apiUrl?: string;
    /** owner/repo used when only a PR number is given */
    defaultRepo?: string;
    maxFiles: number;
    maxFileBytes: number;
    /** Also fetch relative imports of changed frontend files (one level) to resolve API helper functions */
    followImports: boolean;
    maxImportedFiles: number;
  };
  paths: {
    frontend: string[];
    backend: string[];
    ignore: string[];
  };
  /** Extra identifiers treated as HTTP clients when called as X.get/X.post/... */
  apiClients: string[];
  /** Extra plain function names that perform HTTP requests: request('/api/x') */
  apiFunctions: string[];
  services: ServiceMapping[];
  coralogix: {
    /** Where request telemetry lives */
    source: "logs" | "spans";
    applicationName?: string;
    subsystemName?: string;
    fields: {
      method: string;
      path: string;
      /** Optional route-template field (e.g. /api/orders/{id}); used for exact matching when set */
      route?: string;
      status: string;
      latency: string;
      latencyUnit: "ms" | "us" | "s";
      message: string;
      /** Log field holding the GraphQL operation name, if your logs record it */
      graphqlOperation?: string;
    };
    /** DataPrime condition selecting error-level logs */
    errorSeverityFilter: string;
    thresholds: {
      windowMinutes: number;
      errorRatePct: number;
      minRequests: number;
      p95LatencyMs: number;
      errorLogCount: number;
    };
    /** Optional Prometheus-style latency histogram for metric alerts */
    metrics?: {
      histogram: string;
      methodLabel: string;
      routeLabel: string;
      statusLabel: string;
      unit: "s" | "ms";
    };
  };
  metabase: {
    dialect: "postgres" | "mysql";
    databaseId?: number;
    collectionId?: number;
    schema?: string;
    timestampColumns: { created: string[]; updated: string[]; deleted: string[] };
    /** Hours of history used as the baseline for volume anomaly checks */
    baselineDays: number;
    windowMinutes: number;
    slowQueryMs: number;
  };
  /** Use MCP elicitation for the API-list review. Off by default: some Cursor builds hang on elicitation. */
  elicitation: boolean;
  stateDir: string;
  /** Can this process read/write the user's Cursor config? True for local (stdio), false when hosted. */
  localFiles: boolean;
}

export const DEFAULT_CONFIG: Config = {
  github: {
    maxFiles: 300,
    maxFileBytes: 400_000,
    followImports: true,
    maxImportedFiles: 40,
  },
  paths: {
    frontend: [],
    backend: [],
    ignore: [
      "**/node_modules/**",
      "**/dist/**",
      "**/build/**",
      "**/*.min.js",
      "**/*.lock",
      "**/package-lock.json",
      "**/yarn.lock",
      "**/pnpm-lock.yaml",
      "**/*.snap",
      "**/*.md",
      "**/*.png",
      "**/*.jpg",
      "**/*.svg",
    ],
  },
  apiClients: [],
  apiFunctions: [],
  services: [],
  coralogix: {
    source: "logs",
    fields: {
      method: "$d.http.method",
      path: "$d.http.path",
      status: "$d.http.status_code",
      latency: "$d.http.duration_ms",
      latencyUnit: "ms",
      message: "$d.message",
    },
    errorSeverityFilter: "$m.severity == 'Error'",
    thresholds: {
      windowMinutes: 5,
      errorRatePct: 5,
      minRequests: 20,
      p95LatencyMs: 1500,
      errorLogCount: 5,
    },
  },
  metabase: {
    dialect: "postgres",
    schema: undefined,
    timestampColumns: {
      created: ["created_at", "createdAt", "created_on", "creation_date", "inserted_at"],
      updated: ["updated_at", "updatedAt", "modified_at", "last_modified", "updated_on"],
      deleted: ["deleted_at", "deletedAt", "is_deleted"],
    },
    baselineDays: 7,
    windowMinutes: 60,
    slowQueryMs: 300,
  },
  elicitation: false,
  stateDir: join(homedir(), ".pr-alerts-mcp", "state"),
  localFiles: true,
};

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function deepMerge<T>(base: T, override: unknown): T {
  if (!isObject(override)) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(override)) {
    const cur = out[k];
    out[k] = isObject(cur) && isObject(v) ? deepMerge(cur, v) : v;
  }
  return out as T;
}

/**
 * Config lookup order:
 *   1. $PR_ALERTS_CONFIG
 *   2. ./pr-alerts.config.json (Cursor starts MCP servers in the workspace folder)
 *   3. ~/.pr-alerts-mcp/config.json
 * Env overrides: GITHUB_API_URL, GITHUB_DEFAULT_REPO, PR_ALERTS_ELICITATION=1
 */
export function loadConfig(): { config: Config; source: string | null } {
  const candidates = [
    process.env.PR_ALERTS_CONFIG,
    resolve(process.cwd(), "pr-alerts.config.json"),
    join(homedir(), ".pr-alerts-mcp", "config.json"),
  ].filter((p): p is string => Boolean(p));

  let config = DEFAULT_CONFIG;
  let source: string | null = null;
  // Inline JSON (handy for containers / hosted deployments)
  if (process.env.PR_ALERTS_CONFIG_JSON) {
    config = deepMerge(DEFAULT_CONFIG, JSON.parse(process.env.PR_ALERTS_CONFIG_JSON));
    source = "PR_ALERTS_CONFIG_JSON";
    candidates.length = 0;
  }
  for (const p of candidates) {
    if (existsSync(p)) {
      const raw = JSON.parse(readFileSync(p, "utf8"));
      config = deepMerge(DEFAULT_CONFIG, raw);
      source = p;
      break;
    }
  }

  if (process.env.GITHUB_API_URL) config = deepMerge(config, { github: { apiUrl: process.env.GITHUB_API_URL } });
  if (process.env.GITHUB_DEFAULT_REPO) config = deepMerge(config, { github: { defaultRepo: process.env.GITHUB_DEFAULT_REPO } });
  if (process.env.PR_ALERTS_ELICITATION) config = { ...config, elicitation: /^(1|true|on|yes)$/i.test(process.env.PR_ALERTS_ELICITATION) };
  if (process.env.PR_ALERTS_STATE_DIR) config = { ...config, stateDir: process.env.PR_ALERTS_STATE_DIR };
  return { config, source };
}
