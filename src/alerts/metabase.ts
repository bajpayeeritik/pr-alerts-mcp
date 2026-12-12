import type { Config } from "../config.js";
import type { DbCall, DbOperation } from "../types.js";
import { fence, serviceFor } from "./common.js";

export interface MetabaseCheck {
  id: string;
  title: string;
  table: string;
  sql: string;
  /** has-results: set a Metabase alert "when this question has results". monitor: dashboard card. one-time: run before/after merge. */
  mode: "has-results" | "monitor" | "one-time";
  schedule?: "every 15 minutes" | "hourly" | "daily";
  priority?: "P1" | "P2" | "P3" | "P4";
  why: string;
  assumptions: string[];
  sourceDbCalls: string[];
  databaseId?: number;
}

interface TableGroup {
  table: string;
  ops: Set<DbOperation>;
  columns: Set<string>;
  writeColumns: Set<string>;
  filterColumns: Set<string>;
  addedColumns: Set<string>;
  literalValues: Map<string, Set<string>>;
  calls: DbCall[];
  inferred: boolean;
  isNewTable: boolean;
  newIndex: boolean;
  mongo: boolean;
}

const STATE_COL = /(^|_)(status|state|stage|phase|step)$/i;

function groupByTable(dbCalls: DbCall[]): TableGroup[] {
  const groups = new Map<string, TableGroup>();
  for (const c of dbCalls) {
    for (const t of c.tables) {
      const key = t.toLowerCase();
      let g = groups.get(key);
      if (!g) {
        g = {
          table: t,
          ops: new Set(),
          columns: new Set(),
          writeColumns: new Set(),
          filterColumns: new Set(),
          addedColumns: new Set(),
          literalValues: new Map(),
          calls: [],
          inferred: false,
          isNewTable: false,
          newIndex: false,
          mongo: false,
        };
        groups.set(key, g);
      }
      g.ops.add(c.operation);
      g.calls.push(c);
      if (c.tableConfidence === "inferred") g.inferred = true;
      if (c.framework === "mongodb" || c.framework === "mongoose") g.mongo = true;
      const snippet = c.snippet;
      if (c.kind === "migration") {
        if (/create\s+table|create_table|createTable|CreateModel|<createTable/i.test(snippet)) g.isNewTable = true;
        if (/create\s+(unique\s+)?index|add_index|create_index|AddIndex|<createIndex|addIndex/i.test(snippet)) g.newIndex = true;
        if (/add\s+column|add_column|AddField|<addColumn|addColumn/i.test(snippet)) c.columns.forEach((col) => g!.addedColumns.add(col));
      }
      for (const col of c.columns) g.columns.add(col);
      const writes = c.writeColumns ?? (c.operation === "insert" || c.operation === "upsert" ? c.columns : []);
      const filters = c.filterColumns ?? (c.operation === "read" || c.operation === "delete" ? c.columns : []);
      if (c.operation !== "read" && c.operation !== "ddl") writes.forEach((col) => g!.writeColumns.add(col));
      if (c.operation !== "ddl") filters.forEach((col) => g!.filterColumns.add(col));
      for (const m of snippet.matchAll(/\b(\w+)\s*=\s*'([A-Za-z_][\w-]{1,40})'/g)) {
        if (!g.literalValues.has(m[1])) g.literalValues.set(m[1], new Set());
        g.literalValues.get(m[1])!.add(m[2]);
      }
    }
  }
  return [...groups.values()];
}

class Dialect {
  constructor(
    private kind: "postgres" | "mysql",
    private schema?: string,
  ) {}
  ident(name: string): string {
    const bare = name.includes(".") ? name : this.schema ? `${this.schema}.${name}` : name;
    return bare
      .split(".")
      .map((p) => (/^[a-z_][a-z0-9_]*$/.test(p) ? p : this.kind === "mysql" ? `\`${p}\`` : `"${p}"`))
      .join(".");
  }
  col(name: string): string {
    return /^[a-z_][a-z0-9_]*$/.test(name) ? name : this.kind === "mysql" ? `\`${name}\`` : `"${name}"`;
  }
  ago(minutes: number): string {
    if (this.kind === "mysql") return minutes % 1440 === 0 ? `NOW() - INTERVAL ${minutes / 1440} DAY` : `NOW() - INTERVAL ${minutes} MINUTE`;
    return minutes % 1440 === 0 ? `NOW() - INTERVAL '${minutes / 1440} days'` : `NOW() - INTERVAL '${minutes} minutes'`;
  }
  bareTable(name: string): string {
    return name.split(".").pop()!.replace(/[`"]/g, "");
  }
  get isPg() {
    return this.kind === "postgres";
  }
}

export function buildMetabaseChecks(dbCalls: DbCall[], config: Config): { checks: MetabaseCheck[]; notes: string[] } {
  const mb = config.metabase;
  const d = new Dialect(mb.dialect, mb.schema);
  const win = mb.windowMinutes;
  const baselineWindows = (mb.baselineDays * 1440) / win;
  const createdCol = mb.timestampColumns.created[0];
  const updatedCol = mb.timestampColumns.updated[0];
  const deletedCol = mb.timestampColumns.deleted[0];
  const checks: MetabaseCheck[] = [];
  const notes: string[] = [];
  let n = 0;
  const add = (c: Omit<MetabaseCheck, "id">) => checks.push({ id: `M${++n}`, ...c });

  for (const g of groupByTable(dbCalls)) {
    const T = d.ident(g.table);
    const bare = d.bareTable(g.table);
    const refsFor = (...ops: DbOperation[]) => {
      const ids = [...new Set(g.calls.filter((c) => ops.includes(c.operation)).map((c) => c.id))];
      return ids.length ? ids : [...new Set(g.calls.map((c) => c.id))];
    };
    let refs = refsFor("insert", "upsert", "ddl");
    const svc = serviceFor(config, { file: g.calls[0]?.file });
    const databaseId = svc?.metabaseDatabaseId ?? mb.databaseId;
    const baseAssumptions = [
      ...(g.inferred ? [`table name "${g.table}" was inferred from an entity/model name — confirm it exists`] : []),
    ];
    if (g.mongo) {
      notes.push(`\`${g.table}\` is a MongoDB collection: write these checks as Metabase native Mongo queries (aggregation pipeline) instead of SQL.`);
      continue;
    }
    const tsAssume = (col: string, kind: string) => `\`${col}\` is the ${kind} timestamp column of ${g.table} — replace if the schema uses another name`;

    const writes = g.ops.has("insert") || g.ops.has("upsert");
    if (writes || g.isNewTable) {
      add({
        title: `${bare}: no new rows in the last ${win} min`,
        table: g.table,
        sql: [
          `-- Alert when nothing was written to ${bare} in the last ${win} minutes`,
          `SELECT COUNT(*) AS rows_last_window`,
          `FROM ${T}`,
          `WHERE ${d.col(createdCol)} >= ${d.ago(win)}`,
          `HAVING COUNT(*) = 0`,
        ].join("\n"),
        mode: "has-results",
        schedule: "hourly",
        priority: "P2",
        why: g.isNewTable ? "New table from this PR: confirms the feature is actually writing data after release." : "Inserts changed in this PR: a silent stop in writes is the most common failure.",
        assumptions: [...baseAssumptions, tsAssume(createdCol, "creation"), "disable outside business hours if traffic is naturally zero at night"],
        sourceDbCalls: refs,
        databaseId,
      });
      if (!g.isNewTable) {
        add({
          title: `${bare}: insert volume anomaly vs ${mb.baselineDays}-day baseline`,
          table: g.table,
          sql: [
            `-- Alert when the last ${win} minutes are < 50% or > 3x the average ${win}-minute window of the previous ${mb.baselineDays} days`,
            `WITH recent AS (`,
            `  SELECT COUNT(*) AS n FROM ${T} WHERE ${d.col(createdCol)} >= ${d.ago(win)}`,
            `), baseline AS (`,
            `  SELECT COUNT(*) / ${baselineWindows.toFixed(1)} AS n FROM ${T}`,
            `  WHERE ${d.col(createdCol)} >= ${d.ago(mb.baselineDays * 1440)} AND ${d.col(createdCol)} < ${d.ago(win)}`,
            `)`,
            `SELECT recent.n AS last_window, ROUND(baseline.n, 1) AS baseline_avg`,
            `FROM recent, baseline`,
            `WHERE recent.n < baseline.n * 0.5 OR recent.n > baseline.n * 3 + 10`,
          ].join("\n"),
          mode: "has-results",
          schedule: "hourly",
          priority: "P3",
          why: "Catches both a drop (broken flow) and a spike (retry loops, duplicate writes) after the deploy.",
          assumptions: [...baseAssumptions, tsAssume(createdCol, "creation"), "on very large tables make sure the timestamp column is indexed"],
          sourceDbCalls: refs,
          databaseId,
        });
      }
      const required = [...g.writeColumns, ...g.addedColumns].filter((c) => c !== createdCol && c !== updatedCol && c !== "id");
      if (required.length) {
        const cols = [...new Set(required)].slice(0, 8);
        add({
          title: `${bare}: NULLs in columns written by this PR`,
          table: g.table,
          sql: [
            `-- Rows written recently with missing values in columns this PR writes / adds`,
            `SELECT COUNT(*) AS rows_with_nulls,`,
            ...cols.map((c, i) => `  SUM(CASE WHEN ${d.col(c)} IS NULL THEN 1 ELSE 0 END) AS ${d.col(`null_${c}`)}${i < cols.length - 1 ? "," : ""}`),
            `FROM ${T}`,
            `WHERE ${d.col(createdCol)} >= ${d.ago(win)}`,
            `  AND (${cols.map((c) => `${d.col(c)} IS NULL`).join(" OR ")})`,
            `HAVING COUNT(*) > 0`,
          ].join("\n"),
          mode: "has-results",
          schedule: "hourly",
          priority: "P3",
          why: "New or changed write paths often miss a field for one code path; this surfaces it within the hour.",
          assumptions: [...baseAssumptions, tsAssume(createdCol, "creation"), "drop columns that are legitimately nullable"],
          sourceDbCalls: refs,
          databaseId,
        });
      }
    }

    if (g.ops.has("update") || g.ops.has("upsert")) {
      refs = refsFor("update", "upsert");
      add({
        title: `${bare}: update volume anomaly vs ${mb.baselineDays}-day baseline`,
        table: g.table,
        sql: [
          `WITH recent AS (`,
          `  SELECT COUNT(*) AS n FROM ${T} WHERE ${d.col(updatedCol)} >= ${d.ago(win)}`,
          `), baseline AS (`,
          `  SELECT COUNT(*) / ${baselineWindows.toFixed(1)} AS n FROM ${T}`,
          `  WHERE ${d.col(updatedCol)} >= ${d.ago(mb.baselineDays * 1440)} AND ${d.col(updatedCol)} < ${d.ago(win)}`,
          `)`,
          `SELECT recent.n AS updated_last_window, ROUND(baseline.n, 1) AS baseline_avg`,
          `FROM recent, baseline`,
          `WHERE recent.n > baseline.n * 3 + 10 OR recent.n < baseline.n * 0.3`,
        ].join("\n"),
        mode: "has-results",
        schedule: "hourly",
        priority: "P3",
        why: "A mass update (missing WHERE, wrong filter) or a stalled updater shows up as a volume anomaly.",
        assumptions: [...baseAssumptions, tsAssume(updatedCol, "last-update")],
        sourceDbCalls: refs,
        databaseId,
      });
      for (const col of [...g.writeColumns].filter((c) => STATE_COL.test(c))) {
        // values the PR *writes* are usually target states, so they are shown as context, never used in the filter
        const written = [...(g.literalValues.get(col) ?? [])];
        add({
          title: `${bare}.${col}: distribution of recent transitions`,
          table: g.table,
          sql: [
            `SELECT ${d.col(col)}, COUNT(*) AS rows_changed`,
            `FROM ${T}`,
            `WHERE ${d.col(updatedCol)} >= ${d.ago(win)}`,
            `GROUP BY ${d.col(col)}`,
            `ORDER BY rows_changed DESC`,
          ].join("\n"),
          mode: "monitor",
          why: `This PR writes \`${col}\`; a dashboard card of recent transitions makes regressions visible at a glance.`,
          assumptions: [...baseAssumptions, tsAssume(updatedCol, "last-update")],
          sourceDbCalls: refs,
          databaseId,
        });
        add({
          title: `${bare}.${col}: rows stuck in an intermediate state`,
          table: g.table,
          sql: [
            `-- Replace <INTERMEDIATE_STATE> with the non-terminal state(s) rows should move OUT of (returns nothing until you do)`,
            `SELECT ${d.col(col)}, COUNT(*) AS stuck_rows, MIN(${d.col(updatedCol)}) AS oldest`,
            `FROM ${T}`,
            `WHERE ${d.col(col)} IN ('<INTERMEDIATE_STATE>')`,
            `  AND ${d.col(updatedCol)} < ${d.ago(30)}`,
            `GROUP BY ${d.col(col)}`,
            `HAVING COUNT(*) > 0`,
          ].join("\n"),
          mode: "has-results",
          schedule: "every 15 minutes",
          priority: "P2",
          why: written.length
            ? `The PR sets \`${col}\` to ${written.join(", ")} (target state). Use the distribution card above to pick the states rows should leave, e.g. the ones that precede ${written[0]}.`
            : "State machines break by leaving rows behind; alert when they stop progressing.",
          assumptions: [...baseAssumptions, tsAssume(updatedCol, "last-update"), "the listed state values are placeholders until confirmed"],
          sourceDbCalls: refs,
          databaseId,
        });
      }
    }

    if (g.ops.has("delete")) {
      refs = refsFor("delete");
      add({
        title: `${bare}: soft-delete spike`,
        table: g.table,
        sql: [
          `-- Only if ${bare} soft-deletes via ${deletedCol}; otherwise use the row-count floor check below`,
          `SELECT COUNT(*) AS deleted_last_window`,
          `FROM ${T}`,
          `WHERE ${d.col(deletedCol)} >= ${d.ago(win)}`,
          `HAVING COUNT(*) > 100`,
        ].join("\n"),
        mode: "has-results",
        schedule: "hourly",
        priority: "P2",
        why: "Deletes changed in this PR: a broad WHERE clause shows up as a burst of deletions.",
        assumptions: [...baseAssumptions, `\`${deletedCol}\` exists (soft delete) — tune the threshold to normal volume`],
        sourceDbCalls: refs,
        databaseId,
      });
      add({
        title: `${bare}: live row count below floor`,
        table: g.table,
        sql: d.isPg
          ? [`-- Set <FLOOR> to ~90% of today's value (SELECT n_live_tup ... without the AND)`, `SELECT relname, n_live_tup`, `FROM pg_stat_user_tables`, `WHERE relname = '${bare}' AND n_live_tup < <FLOOR>`].join("\n")
          : [`-- Set <FLOOR> to ~90% of today's value; table_rows is an estimate for InnoDB`, `SELECT table_name, table_rows`, `FROM information_schema.tables`, `WHERE table_name = '${bare}' AND table_rows < <FLOOR>`].join("\n"),
        mode: "has-results",
        schedule: "hourly",
        priority: "P2",
        why: "Hard deletes leave no trace in the table itself; statistics catch a sudden shrink without a full COUNT(*).",
        assumptions: [...baseAssumptions, "Metabase's DB user can read catalog statistics"],
        sourceDbCalls: refs,
        databaseId,
      });
    }

    if (g.ops.has("read") || g.ops.has("update") || g.ops.has("delete")) {
      refs = refsFor("read", "update", "delete");
      add({
        title: `${bare}: slow queries touching the table`,
        table: g.table,
        sql: d.isPg
          ? [
              `-- Needs the pg_stat_statements extension (PG13+ column names). Stats are cumulative since the last reset.`,
              `SELECT LEFT(query, 200) AS query, calls,`,
              `  ROUND(mean_exec_time::numeric, 1) AS mean_ms, ROUND(max_exec_time::numeric, 1) AS max_ms`,
              `FROM pg_stat_statements`,
              `WHERE query ILIKE '%${bare}%' AND mean_exec_time > ${mb.slowQueryMs}`,
              `ORDER BY mean_exec_time DESC`,
              `LIMIT 20`,
            ].join("\n")
          : [
              `-- performance_schema digests; timer columns are picoseconds. Stats are cumulative since the last reset.`,
              `SELECT LEFT(DIGEST_TEXT, 200) AS query, COUNT_STAR AS calls,`,
              `  ROUND(AVG_TIMER_WAIT / 1e9, 1) AS mean_ms, ROUND(MAX_TIMER_WAIT / 1e9, 1) AS max_ms`,
              `FROM performance_schema.events_statements_summary_by_digest`,
              `WHERE DIGEST_TEXT LIKE '%${bare}%' AND AVG_TIMER_WAIT / 1e9 > ${mb.slowQueryMs}`,
              `ORDER BY AVG_TIMER_WAIT DESC`,
              `LIMIT 20`,
            ].join("\n"),
        mode: "has-results",
        schedule: "hourly",
        priority: "P3",
        why: "New query shapes from this PR are the usual source of latency regressions.",
        assumptions: [...baseAssumptions, d.isPg ? "pg_stat_statements is installed and readable" : "performance_schema is enabled and readable"],
        sourceDbCalls: refs,
        databaseId,
      });
      if (d.isPg) {
        add({
          title: `${bare}: sequential scans dominating`,
          table: g.table,
          sql: [`SELECT relname, seq_scan, idx_scan, n_live_tup`, `FROM pg_stat_user_tables`, `WHERE relname = '${bare}' AND seq_scan > COALESCE(idx_scan, 0) AND n_live_tup > 10000`].join("\n"),
          mode: "has-results",
          schedule: "daily",
          priority: "P4",
          why: "A new filter without a supporting index shows up as seq scans on a large table.",
          assumptions: baseAssumptions,
          sourceDbCalls: refs,
          databaseId,
        });
      }
      const filterCols = [...g.filterColumns].filter((c) => c !== "id").slice(0, 6);
      if (filterCols.length) {
        add({
          title: `${bare}: filter columns without a leading index (pre-merge check)`,
          table: g.table,
          sql: d.isPg
            ? [
                `SELECT c.col AS column_without_leading_index`,
                `FROM (VALUES ${filterCols.map((c) => `('${c}')`).join(", ")}) AS c(col)`,
                `WHERE NOT EXISTS (`,
                `  SELECT 1 FROM pg_indexes i`,
                `  WHERE i.tablename = '${bare}'`,
                `    AND i.indexdef ~* ('\\(\\s*"?' || c.col || '"?\\s*[,)]')`,
                `)`,
              ].join("\n")
            : [
                `SELECT c.col AS column_without_leading_index`,
                `FROM (${filterCols.map((c, i) => `SELECT '${c}' AS col${i < filterCols.length - 1 ? " UNION ALL" : ""}`).join(" ")}) c`,
                `WHERE NOT EXISTS (`,
                `  SELECT 1 FROM information_schema.statistics s`,
                `  WHERE s.table_name = '${bare}' AND s.column_name = c.col AND s.seq_in_index = 1`,
                `)`,
              ].join("\n"),
          mode: "one-time",
          why: `The PR filters ${bare} by ${filterCols.join(", ")}; run once before merging to spot missing indexes.`,
          assumptions: baseAssumptions,
          sourceDbCalls: refs,
          databaseId,
        });
      }
    }

    if (g.ops.has("ddl")) {
      refs = refsFor("ddl");
      if (g.addedColumns.size) {
        const cols = [...g.addedColumns].slice(0, 8);
        add({
          title: `${bare}: new columns being populated`,
          table: g.table,
          sql: [
            `-- After deploy: share of recent rows where the new column(s) are still NULL`,
            `SELECT COUNT(*) AS recent_rows,`,
            ...cols.map((c, i) => `  SUM(CASE WHEN ${d.col(c)} IS NULL THEN 1 ELSE 0 END) AS ${d.col(`null_${c}`)}${i < cols.length - 1 ? "," : ""}`),
            `FROM ${T}`,
            `WHERE ${d.col(createdCol)} >= ${d.ago(1440)}`,
          ].join("\n"),
          mode: "monitor",
          why: "Confirms the application writes the columns this migration adds (and shows backfill progress).",
          assumptions: [...baseAssumptions, tsAssume(createdCol, "creation")],
          sourceDbCalls: refs,
          databaseId,
        });
      }
      if (g.newIndex && d.isPg) {
        add({
          title: `${bare}: new index unused after a week`,
          table: g.table,
          sql: [`SELECT indexrelname, idx_scan, pg_size_pretty(pg_relation_size(indexrelid)) AS size`, `FROM pg_stat_user_indexes`, `WHERE relname = '${bare}' AND idx_scan = 0`].join("\n"),
          mode: "one-time",
          why: "Run ~7 days after release: an index the planner never uses is pure write overhead.",
          assumptions: baseAssumptions,
          sourceDbCalls: refs,
          databaseId,
        });
      }
    }
  }

  if (dbCalls.some((c) => !c.tables.length)) {
    notes.push(`Some DB calls had no identifiable table (${dbCalls.filter((c) => !c.tables.length).map((c) => c.id).join(", ")}); check them manually.`);
  }
  return { checks, notes };
}

export function renderMetabaseCheck(c: MetabaseCheck): string {
  const mode =
    c.mode === "has-results"
      ? `Metabase alert: **when the question has results**, ${c.schedule}${c.priority ? `, ${c.priority}` : ""}`
      : c.mode === "monitor"
        ? "Dashboard card (no alert)"
        : "One-time check (run manually)";
  const out = [`#### ${c.id} · ${c.title}`, `${mode} · from ${c.sourceDbCalls.join(", ")}${c.databaseId !== undefined ? ` · database id ${c.databaseId}` : ""}`, fence("sql", c.sql), `- Why: ${c.why}`];
  if (c.assumptions.length) out.push(`- Verify: ${c.assumptions.join("; ")}`);
  return out.join("\n");
}
