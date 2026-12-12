import type { Config } from "../config.js";
import type { ApiCall, BackendRoute, DbCall, ErrorLogStatement } from "../types.js";
import { fence, routeFor, serviceFor } from "./common.js";

export interface CoralogixAlert {
  name: string;
  type: "logs-threshold" | "logs-ratio" | "metric-promql" | "logs-immediate" | "logs-less-than";
  /** Lucene query (Coralogix logs alerts) or PromQL (metric alerts) */
  query: string;
  /** Second query for ratio alerts */
  denominatorQuery?: string;
  condition: string;
  priority: "P1" | "P2" | "P3" | "P4";
  applicationName: string;
  subsystemName: string;
  why: string;
  optional?: boolean;
}

export interface CoralogixSection {
  title: string;
  ref: string;
  /** set for single-service sections (one API endpoint); multi-service sections show it per alert */
  applicationName?: string;
  subsystemName?: string;
  explore: Array<{ label: string; dataprime: string }>;
  alerts: CoralogixAlert[];
  notes: string[];
}

const APP_PLACEHOLDER = "<APPLICATION>";
const SUB_PLACEHOLDER = "<SUBSYSTEM>";

/** /api/orders/* -> re2 pattern matching the path with an optional gateway prefix and trailing slash */
function pathRegex(normalized: string): string {
  const body = normalized
    .split("/")
    .filter(Boolean)
    .map((seg) => (seg === "*" ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  return `/${body}/?$`;
}

/** Lucene regexes are anchored to the whole term and need escaped slashes */
function luceneRegex(normalized: string): string {
  const body = normalized
    .split("/")
    .filter(Boolean)
    .map((seg) => (seg === "*" ? "[^\\/]+" : seg.replace(/[.*+?^${}()|[\]\\"]/g, "\\$&")))
    .join("\\/");
  return `/.*\\/${body}\\/?/`;
}

const luceneField = (dp: string): string | null => (dp.startsWith("$d.") ? dp.slice(3).replace(/\['([^']+)'\]/g, ".$1") : null);
const dq = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const lq = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

function latencyMs(config: Config): { expr: string; unitNote: string; thresholdInUnit: number } {
  const f = config.coralogix.fields;
  const t = config.coralogix.thresholds.p95LatencyMs;
  if (config.coralogix.source === "spans") return { expr: "$m.duration", unitNote: "span duration is in microseconds", thresholdInUnit: t * 1000 };
  const factor = f.latencyUnit === "us" ? 1000 : f.latencyUnit === "s" ? 0.001 : 1;
  return { expr: f.latency, unitNote: `latency field unit: ${f.latencyUnit}`, thresholdInUnit: t * factor };
}

export function buildApiSection(call: ApiCall, routes: BackendRoute[], config: Config): CoralogixSection {
  const cx = config.coralogix;
  const f = cx.fields;
  const route = routeFor(call, routes);
  const svc = serviceFor(config, { apiPath: call.normalizedPath, file: route?.file });
  const app = svc?.applicationName ?? cx.applicationName ?? APP_PLACEHOLDER;
  const sub = svc?.subsystemName ?? cx.subsystemName ?? SUB_PLACEHOLDER;
  const isGraphql = call.kind === "graphql" || (route?.normalizedPath ?? "").includes("#");
  // GraphQL: every operation shares /graphql; the operation name is filtered separately
  const matchPath = (route?.normalizedPath ?? call.normalizedPath).split("#")[0];
  const gqlOpName = call.graphqlOperation?.split(" ").pop();
  const isMutation = isGraphql ? /^mutation/i.test(call.graphqlOperation ?? "") : /^(POST|PUT|PATCH|DELETE)$/.test(call.method);
  const critical = isMutation || call.trigger === "mount" || call.trigger === "page-load";
  const notes: string[] = [];
  const { windowMinutes: win, errorRatePct, minRequests } = cx.thresholds;
  const lat = latencyMs(config);

  const appFilter = [
    app !== APP_PLACEHOLDER ? `| filter $l.applicationname == '${dq(app)}'` : `| filter $l.applicationname == '${APP_PLACEHOLDER}'`,
    sub !== SUB_PLACEHOLDER ? `| filter $l.subsystemname == '${dq(sub)}'` : `| filter $l.subsystemname == '${SUB_PLACEHOLDER}'`,
  ];

  let explore: Array<{ label: string; dataprime: string }>;
  const alerts: CoralogixAlert[] = [];

  if (call.kind === "websocket" || call.kind === "sse") {
    notes.push(`${call.kind} connection: request/response alerts do not apply. Alert on the backend's connection-error logs instead.`);
  }

  if (cx.source === "spans") {
    const opExact = route ? `${call.method} ${route.path}` : undefined;
    const opFilter = opExact
      ? `| filter $l.operationName == '${dq(opExact)}'`
      : `| filter $l.operationName.matches(re2'^${call.method} .*${pathRegex(matchPath).slice(0, -3)}/?$')`;
    const status = "$d.tags['http.status_code']";
    explore = [
      {
        label: "Discover which service emits these spans",
        dataprime: ["source spans", opFilter, "| groupby $l.serviceName agg count() as spans", "| limit 20"].join("\n"),
      },
      {
        label: `Error rate per ${win}m bucket`,
        dataprime: [
          "source spans",
          sub !== SUB_PLACEHOLDER ? `| filter $l.serviceName == '${dq(sub)}'` : `| filter $l.serviceName == '${SUB_PLACEHOLDER}'`,
          opFilter,
          `| groupby roundTime($m.timestamp, ${win}m) as bucket agg count() as total, count_if(${status} >= 500) as errors`,
          "| create error_rate_pct from errors * 100 / total",
        ].join("\n"),
      },
      {
        label: `Latency p95 / p99 per ${win}m bucket (${lat.unitNote})`,
        dataprime: [
          "source spans",
          sub !== SUB_PLACEHOLDER ? `| filter $l.serviceName == '${dq(sub)}'` : `| filter $l.serviceName == '${SUB_PLACEHOLDER}'`,
          opFilter,
          `| groupby roundTime($m.timestamp, ${win}m) as bucket agg percentile(0.95, $m.duration) as p95, percentile(0.99, $m.duration) as p99, count() as requests`,
        ].join("\n"),
      },
    ];
    notes.push("Span-based alerts: create them as Coralogix APM / span metric alerts on this operation (or use the PromQL below if span metrics are enabled).");
  } else {
    const pathCond = f.route && route ? `| filter ${f.route} == '${dq(route.path)}'` : `| filter ${f.path}.matches(re2'${pathRegex(matchPath)}')`;
    const opCond = isGraphql && f.graphqlOperation && gqlOpName ? [`| filter ${f.graphqlOperation} == '${dq(gqlOpName)}'`] : [];
    const base = ["source logs", ...appFilter, `| filter ${f.method} == '${call.method}'`, pathCond, ...opCond];
    explore = [
      {
        label: "Discover which application/subsystem logs this endpoint (and confirm field names)",
        dataprime: ["source logs", `| filter ${f.path}.matches(re2'${pathRegex(matchPath)}')`, "| groupby $l.applicationname, $l.subsystemname agg count() as hits", "| limit 20"].join("\n"),
      },
      {
        label: "Status-code breakdown",
        dataprime: [...base, `| groupby ${f.status} as status agg count() as requests`].join("\n"),
      },
      {
        label: `Error rate per ${win}m bucket`,
        dataprime: [
          ...base,
          `| groupby roundTime($m.timestamp, ${win}m) as bucket agg count() as total, count_if(${f.status} >= 500) as errors`,
          "| create error_rate_pct from errors * 100 / total",
        ].join("\n"),
      },
      {
        label: `Latency p95 / p99 per ${win}m bucket (${lat.unitNote})`,
        dataprime: [
          ...base,
          `| groupby roundTime($m.timestamp, ${win}m) as bucket agg percentile(0.95, ${lat.expr}) as p95, percentile(0.99, ${lat.expr}) as p99, count() as requests`,
        ].join("\n"),
      },
    ];

    const methodF = luceneField(f.method);
    const pathF = luceneField(f.route && route ? f.route : f.path);
    const statusF = luceneField(f.status);
    const latF = luceneField(f.latency);
    if (methodF && pathF && statusF) {
      const pathTerm = f.route && route ? `${pathF}:"${lq(route.path)}"` : matchPath.includes("*") ? `${pathF}:${luceneRegex(matchPath)}` : `${pathF}:"${lq(matchPath)}"`;
      const opF = isGraphql && f.graphqlOperation && gqlOpName ? luceneField(f.graphqlOperation) : null;
      const reqQuery = `${methodF}:"${call.method}" AND ${pathTerm}${opF ? ` AND ${opF}:"${lq(gqlOpName!)}"` : ""}`;
      const label = `${call.method} ${route?.path ?? call.path}`;
      alerts.push({
        name: `[PR] ${label} — 5xx spike`,
        type: "logs-threshold",
        query: `${reqQuery} AND ${statusF}:[500 TO 599]`,
        condition: `more than ${Math.max(5, Math.round(minRequests / 4))} matches in ${win} minutes`,
        priority: critical ? "P1" : "P2",
        applicationName: app,
        subsystemName: sub,
        why: "Absolute burst of server errors on the endpoint this PR touches.",
      });
      alerts.push({
        name: `[PR] ${label} — error ratio > ${errorRatePct}%`,
        type: "logs-ratio",
        query: `${reqQuery} AND ${statusF}:[500 TO 599]`,
        denominatorQuery: reqQuery,
        condition: `ratio > ${errorRatePct / 100} over ${win} minutes (ignore windows with fewer than ${minRequests} requests)`,
        priority: critical ? "P1" : "P2",
        applicationName: app,
        subsystemName: sub,
        why: "Catches partial breakage that a fixed count misses at high traffic.",
      });
      if (latF) {
        alerts.push({
          name: `[PR] ${label} — slow requests`,
          type: "logs-threshold",
          query: `${reqQuery} AND ${latF}:[${lat.thresholdInUnit} TO *]`,
          condition: `more than ${Math.max(5, Math.round(minRequests / 2))} matches in ${win} minutes`,
          priority: "P3",
          applicationName: app,
          subsystemName: sub,
          why: `Requests slower than ${cx.thresholds.p95LatencyMs} ms (${lat.unitNote}).`,
        });
      }
      if (isMutation) {
        alerts.push({
          name: `[PR] ${label} — 4xx spike`,
          type: "logs-threshold",
          query: `${reqQuery} AND ${statusF}:[400 TO 499]`,
          condition: `more than ${minRequests} matches in ${win} minutes`,
          priority: "P3",
          applicationName: app,
          subsystemName: sub,
          why: "Validation / contract changes often surface as client errors after a frontend + backend change ships.",
        });
      }
      if (call.trigger === "mount" || call.trigger === "page-load") {
        alerts.push({
          name: `[PR] ${label} — traffic stopped`,
          type: "logs-less-than",
          query: reqQuery,
          condition: "less than 1 match in 30 minutes (business hours only)",
          priority: "P3",
          applicationName: app,
          subsystemName: sub,
          why: "This call fires on page load; zero traffic means the frontend flow broke before reaching the API.",
          optional: true,
        });
      }
    } else {
      notes.push("Configured fields are not under $d, so Lucene alert queries could not be generated. Build the alert from the DataPrime queries instead.");
    }
  }

  if (isGraphql) {
    notes.push(
      f.graphqlOperation
        ? `GraphQL usually answers HTTP 200 even on errors: the queries filter ${f.graphqlOperation} == '${gqlOpName}', and resolver errors in the logs are the better signal than status codes.`
        : `GraphQL usually answers HTTP 200 even on errors, and every operation shares /graphql. Set coralogix.fields.graphqlOperation in the config (the log field holding the operation name) so these queries can filter on '${gqlOpName}', and prefer alerts on logged resolver errors.`,
    );
  }

  if (cx.metrics && route) {
    const m = cx.metrics;
    const thr = m.unit === "s" ? cx.thresholds.p95LatencyMs / 1000 : cx.thresholds.p95LatencyMs;
    const sel = `${m.methodLabel}="${call.method}",${m.routeLabel}="${route.path}"`;
    alerts.push({
      name: `[PR] ${call.method} ${route.path} — p95 latency`,
      type: "metric-promql",
      query: `histogram_quantile(0.95, sum by (le) (rate(${m.histogram}_bucket{${sel}}[${win}m])))`,
      condition: `> ${thr} for ${win} minutes`,
      priority: "P2",
      applicationName: app,
      subsystemName: sub,
      why: "Metric alerts are cheaper and steadier than log-based latency alerts.",
    });
    alerts.push({
      name: `[PR] ${call.method} ${route.path} — 5xx rate (metrics)`,
      type: "metric-promql",
      query: `sum(rate(${m.histogram}_count{${sel},${m.statusLabel}=~"5.."}[${win}m])) / clamp_min(sum(rate(${m.histogram}_count{${sel}}[${win}m])), 1e-9)`,
      condition: `> ${errorRatePct / 100} for ${win} minutes`,
      priority: critical ? "P1" : "P2",
      applicationName: app,
      subsystemName: sub,
      why: "Error ratio from request metrics.",
    });
  }

  if (app === APP_PLACEHOLDER || sub === SUB_PLACEHOLDER) {
    notes.push("Application/subsystem unknown: run the discovery query first, then replace <APPLICATION>/<SUBSYSTEM> (or add a `services` mapping to pr-alerts.config.json).");
  }

  const title = `${call.id} · ${call.method} ${call.path}${call.graphqlOperation ? ` (${call.graphqlOperation})` : ""}`;
  return { title, ref: call.id, applicationName: app, subsystemName: sub, explore, alerts, notes };
}

export function buildErrorLogSection(logs: ErrorLogStatement[], config: Config): CoralogixSection | null {
  if (!logs.length) return null;
  const cx = config.coralogix;
  const alerts: CoralogixAlert[] = [];
  const explore: Array<{ label: string; dataprime: string }> = [];
  const msgF = luceneField(cx.fields.message);
  for (const log of logs) {
    const svc = serviceFor(config, { file: log.file });
    const app = svc?.applicationName ?? cx.applicationName ?? APP_PLACEHOLDER;
    const sub = svc?.subsystemName ?? cx.subsystemName ?? SUB_PLACEHOLDER;
    const file = log.file.split("/").pop();
    explore.push({
      label: `${file}:${log.line} — ${log.level}: "${log.searchText}"`,
      dataprime: [
        "source logs",
        `| filter $l.subsystemname == '${dq(sub)}'`,
        `| filter ${cx.fields.message} ~ '${dq(log.searchText)}'`,
        `| groupby roundTime($m.timestamp, ${cx.thresholds.windowMinutes}m) as bucket agg count() as occurrences`,
      ].join("\n"),
    });
    alerts.push({
      name: `[PR] New ${log.level} log: ${log.searchText.slice(0, 60)}`,
      type: log.level === "error" ? "logs-threshold" : "logs-threshold",
      query: msgF ? `${msgF}:"${lq(log.searchText)}"` : `"${lq(log.searchText)}"`,
      condition: log.level === "error" ? `more than ${cx.thresholds.errorLogCount} matches in ${cx.thresholds.windowMinutes} minutes` : `more than ${cx.thresholds.errorLogCount * 4} matches in 15 minutes`,
      priority: log.level === "error" ? "P2" : "P4",
      applicationName: app,
      subsystemName: sub,
      why: `Log line added in this PR (${file}:${log.line}).`,
    });
  }
  return {
    title: "New error / warning logs added in this PR",
    ref: "logs",
    explore,
    alerts,
    notes: ["Text match (~) is token based; if a query returns nothing, shorten the search text to its most distinctive words."],
  };
}

/** One Coralogix alert per service on DB error signatures, when the PR writes to the DB */
export function buildDbErrorSection(dbCalls: DbCall[], config: Config): CoralogixSection | null {
  const writes = dbCalls.filter((d) => d.operation !== "read" && d.kind !== "migration");
  const migrations = dbCalls.filter((d) => d.kind === "migration");
  if (!writes.length && !migrations.length) return null;
  const cx = config.coralogix;
  const services = new Map<string, { app: string; sub: string }>();
  for (const d of [...writes, ...migrations]) {
    const svc = serviceFor(config, { file: d.file });
    const app = svc?.applicationName ?? cx.applicationName ?? APP_PLACEHOLDER;
    const sub = svc?.subsystemName ?? cx.subsystemName ?? SUB_PLACEHOLDER;
    services.set(`${app}/${sub}`, { app, sub });
  }
  const signatures = [
    "deadlock detected",
    "lock timeout",
    "could not serialize access",
    "duplicate key value violates unique constraint",
    "violates foreign key constraint",
    "violates not-null constraint",
    "Lock wait timeout exceeded",
    "Deadlock found when trying to get lock",
    "Duplicate entry",
    "DataIntegrityViolationException",
    "OptimisticLockException",
    "CannotAcquireLockException",
    "connection pool exhausted",
    "too many connections",
  ];
  const lucene = signatures.map((s) => `"${lq(s)}"`).join(" OR ");
  const alerts: CoralogixAlert[] = [];
  const explore: Array<{ label: string; dataprime: string }> = [];
  for (const { app, sub } of services.values()) {
    explore.push({
      label: `DB error signatures in ${sub}`,
      dataprime: [
        "source logs",
        `| filter $l.subsystemname == '${dq(sub)}'`,
        `| filter ${cx.errorSeverityFilter}`,
        `| filter ${cx.fields.message} ~ 'deadlock' || ${cx.fields.message} ~ 'constraint' || ${cx.fields.message} ~ 'lock timeout' || ${cx.fields.message} ~ 'Duplicate entry'`,
        `| groupby roundTime($m.timestamp, ${cx.thresholds.windowMinutes}m) as bucket agg count() as errors`,
      ].join("\n"),
    });
    alerts.push({
      name: `[PR] ${sub} — database errors (locks / constraints / pool)`,
      type: "logs-threshold",
      query: `(${lucene})`,
      condition: `more than ${cx.thresholds.errorLogCount} matches in ${cx.thresholds.windowMinutes} minutes`,
      priority: migrations.length ? "P1" : "P2",
      applicationName: app,
      subsystemName: sub,
      why: migrations.length
        ? "This PR ships a migration and DB writes: lock contention and constraint violations show up in application logs first."
        : "This PR changes DB writes: constraint violations and lock contention show up in application logs first.",
    });
  }
  return {
    title: "Database error signatures (Coralogix)",
    ref: "db-errors",
    explore,
    alerts,
    notes: ["The OR filter uses `||`; if your DataPrime version rejects it, run one filter per signature."],
  };
}

export function renderCoralogixSection(s: CoralogixSection, header: string): string {
  const out: string[] = [`### ${s.title}`];
  if (header) out.push(header);
  if (s.applicationName && s.subsystemName) out.push(`Service: application \`${s.applicationName}\` · subsystem \`${s.subsystemName}\``);
  if (s.explore.length) {
    out.push("", "**Explore / validate (DataPrime — run via the Coralogix MCP over the last 24h):**");
    for (const e of s.explore) out.push("", `_${e.label}_`, fence("", e.dataprime));
  }
  if (s.alerts.length) {
    out.push("", "**Proposed alerts:**");
    for (const a of s.alerts) {
      out.push(
        "",
        `- **${a.name}**${a.optional ? " _(optional)_" : ""} — ${a.type}, ${a.priority}, app \`${a.applicationName}\` / subsystem \`${a.subsystemName}\``,
        `  - ${a.type === "metric-promql" ? "PromQL" : "Lucene"}: \`${a.query}\``,
      );
      if (a.denominatorQuery) out.push(`  - Denominator (Lucene): \`${a.denominatorQuery}\``);
      out.push(`  - Condition: ${a.condition}`, `  - Why: ${a.why}`);
    }
  }
  for (const n of s.notes) out.push("", `> ${n}`);
  return out.join("\n");
}
