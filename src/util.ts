/** Minimal glob matcher: supports **, *, ? and {a,b}. Paths use forward slashes. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // "**/" matches zero or more directories
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end === -1) {
        re += "\\{";
      } else {
        re += "(?:" + glob.slice(i + 1, end).split(",").map(escapeRegExp).join("|") + ")";
        i = end;
      }
    } else {
      re += escapeRegExp(c);
    }
  }
  return new RegExp("^" + re + "$");
}

export function matchesAny(path: string, globs: string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

export function lineAt(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i++) if (content.charCodeAt(i) === 10) line++;
  return line;
}

/** Precomputed line lookup for many offsets in one file */
export function lineIndex(content: string): (offset: number) => number {
  const starts = [0];
  for (let i = 0; i < content.length; i++) if (content.charCodeAt(i) === 10) starts.push(i + 1);
  return (offset: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

export function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

/** "OrderItem" -> "order_items", "orderItem" -> "order_items" (common ORM default; always flagged as inferred) */
export function entityToTable(name: string): string {
  const snake = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
  if (/(s|x|z|ch|sh)$/.test(snake)) return snake + "es";
  if (/[^aeiou]y$/.test(snake)) return snake.slice(0, -1) + "ies";
  return snake + "s";
}

export function camelToSnake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

/** Normalise an API path for matching: params -> *, strip base placeholders, query and trailing slash */
export function normalizeApiPath(path: string): string {
  let p = path.trim();
  p = p.replace(/^[a-z]+:\/\/[^/]+/i, ""); // origin
  p = p.split("?")[0].split("#")[0];
  p = p.replace(/^(\{[^}]*\})+/, ""); // leading {BASE_URL}
  p = p.replace(/\{[^}]*\}/g, "*"); // {id}
  p = p.replace(/:[A-Za-z_][\w]*/g, "*"); // :id
  p = p.replace(/<[^>]+>/g, "*"); // <int:id>
  p = p.replace(/\$\{[^}]*\}/g, "*");
  p = p.replace(/\/+/g, "/");
  if (p.length > 1) p = p.replace(/\/$/, "");
  if (p && !p.startsWith("/") && !p.startsWith("*")) p = "/" + p;
  return p || "/";
}

/** True if two normalised paths match, allowing one side to carry an extra prefix (gateway / /api). */
export function pathsMatch(a: string, b: string): boolean {
  const sa = a.split("/").filter(Boolean);
  const sb = b.split("/").filter(Boolean);
  const [short, long] = sa.length <= sb.length ? [sa, sb] : [sb, sa];
  if (short.length === 0) return false;
  const offset = long.length - short.length;
  if (offset > 2) return false;
  for (let i = 0; i < short.length; i++) {
    const x = short[i];
    const y = long[i + offset];
    if (x !== y && x !== "*" && y !== "*") return false;
  }
  // require at least one literal segment in common
  return short.some((s, i) => s !== "*" && s === long[i + offset]);
}
