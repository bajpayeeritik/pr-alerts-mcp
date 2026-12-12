import type { DbOperation } from "../types.js";
import { camelToSnake, entityToTable } from "../util.js";

export interface SqlInfo {
  operation: DbOperation;
  tables: string[];
  /** union of written + filtered columns */
  columns: string[];
  writeColumns: string[];
  filterColumns: string[];
  /** tables that look like JPQL/HQL entity names (PascalCase) and were converted */
  inferred: boolean;
}

const SQL_START = /^\s*(\(\s*)?(select|insert|update|delete|merge|with|upsert|replace|create|alter|drop|truncate)\b/i;
const SQL_INSIDE = /\b(select\s+[\s\S]+?\s+from\s+[\w."`[]|insert\s+into\s|update\s+[\w."`[\]]+\s+set\s|delete\s+from\s|merge\s+into\s|create\s+(unique\s+)?(table|index)\s|alter\s+table\s)/i;
const KEYWORDS = new Set([
  "select", "from", "where", "join", "on", "as", "and", "or", "not", "null", "set", "values", "into", "lateral", "unnest",
  "inner", "left", "right", "outer", "full", "cross", "using", "group", "order", "by", "limit", "offset", "having", "dual",
  "table", "if", "exists", "only", "generate_series", "json_table", "jsonb_to_recordset",
]);

export function looksLikeSql(text: string): boolean {
  if (text.length < 12) return false;
  if (SQL_START.test(text) && SQL_INSIDE.test(text)) return true;
  return SQL_INSIDE.test(text) && /\b(from|into|set|table)\b/i.test(text) && !/[<>]\s*\/?\w+>/.test(text);
}

function cleanIdent(raw: string): string {
  return raw.replace(/[`"[\]]/g, "").replace(/;$/, "");
}

export function parseSql(sql: string): SqlInfo {
  const s = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const lower = s.toLowerCase();

  // CTE names are not real tables
  const cteNames = new Set<string>();
  for (const m of s.matchAll(/(?:\bwith\s+(?:recursive\s+)?|,\s*)([\w]+)\s+as\s*\(/gi)) cteNames.add(m[1].toLowerCase());

  let operation: DbOperation = "unknown";
  const main = lower.replace(/^\(?\s*with\s+(recursive\s+)?[\s\S]*?\)\s*(?=select|insert|update|delete|merge)/, "");
  if (/^\(?\s*select\b/.test(main)) operation = "read";
  else if (/^insert\b/.test(main)) operation = /\bon\s+conflict\b|\bon\s+duplicate\s+key\b/.test(lower) ? "upsert" : "insert";
  else if (/^(replace|upsert|merge)\b/.test(main)) operation = "upsert";
  else if (/^update\b/.test(main)) operation = "update";
  else if (/^delete\b/.test(main)) operation = "delete";
  else if (/^(create|alter|drop|truncate)\b/.test(main)) operation = "ddl";

  const tables: string[] = [];
  const add = (t: string | undefined) => {
    if (!t) return;
    const name = cleanIdent(t);
    const short = name.split(".").pop()!.toLowerCase();
    const isEntity = /^[A-Z][a-z]\w*$/.test(name); // JPQL entity, e.g. "Order" — not the ORDER keyword
    if (!name || (!isEntity && KEYWORDS.has(short)) || cteNames.has(short) || /^[:?$@]/.test(name) || /^\d/.test(name)) return;
    if (!tables.includes(name)) tables.push(name);
  };
  const ident = "([`\"\\[]?[\\w.$]+[`\"\\]]?)";
  const patterns = [
    new RegExp(`\\b(?:from|join)\\s+(?!\\()${ident}`, "gi"),
    new RegExp(`\\binsert\\s+(?:ignore\\s+)?into\\s+${ident}`, "gi"),
    new RegExp(`\\breplace\\s+into\\s+${ident}`, "gi"),
    new RegExp(`\\bupdate\\s+(?:only\\s+)?${ident}\\s+(?:\\w+\\s+)?set\\b`, "gi"),
    new RegExp(`\\bdelete\\s+from\\s+(?:only\\s+)?${ident}`, "gi"),
    new RegExp(`\\bmerge\\s+into\\s+${ident}`, "gi"),
    new RegExp(`\\b(?:create|alter|drop)\\s+table\\s+(?:if\\s+(?:not\\s+)?exists\\s+)?(?:only\\s+)?${ident}`, "gi"),
    new RegExp(`\\bcreate\\s+(?:unique\\s+)?index\\s+(?:concurrently\\s+)?(?:if\\s+not\\s+exists\\s+)?[\\w"]*\\s*on\\s+(?:only\\s+)?${ident}`, "gi"),
    new RegExp(`\\btruncate\\s+(?:table\\s+)?${ident}`, "gi"),
  ];
  for (const re of patterns) for (const m of s.matchAll(re)) add(m[1]);

  // JPQL / HQL uses entity names: FROM Order o  ->  orders (inferred)
  let inferred = false;
  const converted = tables.map((t) => {
    if (/^[A-Z][a-z]\w*$/.test(t)) {
      inferred = true;
      return entityToTable(t);
    }
    return t;
  });

  const columns: string[] = [];
  const writeColumns: string[] = [];
  const filterColumns: string[] = [];
  const addCol = (c: string, bucket?: string[]) => {
    const name = cleanIdent(c).split(".").pop()!;
    if (!name || KEYWORDS.has(name.toLowerCase()) || /^[:?$@\d]/.test(name)) return;
    const snake = /[a-z][A-Z]/.test(name) ? camelToSnake(name) : name;
    if (!columns.includes(snake)) columns.push(snake);
    if (bucket && !bucket.includes(snake)) bucket.push(snake);
  };
  const setClause = /\bset\s+([\s\S]+?)(?:\bwhere\b|\breturning\b|$)/i.exec(s);
  if (operation === "update" && setClause) for (const m of setClause[1].matchAll(/([\w."`]+)\s*=/g)) addCol(m[1], writeColumns);
  const insertCols = /\binsert\s+(?:ignore\s+)?into\s+[\w."`[\]]+\s*\(([^)]+)\)/i.exec(s);
  if (insertCols) insertCols[1].split(",").forEach((c) => addCol(c.trim(), writeColumns));
  const where = /\bwhere\s+([\s\S]+?)(?:\border\s+by\b|\bgroup\s+by\b|\blimit\b|\breturning\b|\bfor\s+update\b|$)/i.exec(s);
  if (where) for (const m of where[1].matchAll(/([\w."`]+)\s*(?:=|<>|!=|<=|>=|<|>|\bin\b|\blike\b|\bilike\b|\bis\b|\bbetween\b)/gi)) addCol(m[1], filterColumns);
  for (const m of s.matchAll(/\badd\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?([\w"`]+)/gi)) if (operation === "ddl") addCol(m[1], writeColumns);

  return { operation, tables: converted, columns, writeColumns, filterColumns, inferred };
}
