import type { Config, ServiceMapping } from "../config.js";
import type { ApiCall, BackendRoute, ChangeStatus } from "../types.js";
import { matchesAny, normalizeApiPath } from "../util.js";

export type Scope = "changed" | "all";

export function inScope(status: ChangeStatus, scope: Scope): boolean {
  if (status === "removed") return false;
  return scope === "all" || status === "new" || status === "changed" || status === "user-added";
}

export function serviceFor(config: Config, opts: { apiPath?: string; file?: string }): ServiceMapping | undefined {
  for (const s of config.services) {
    if (opts.apiPath && s.apiPrefixes?.some((p) => normalizeApiPath(opts.apiPath!).startsWith(normalizeApiPath(p)))) return s;
    if (opts.file && s.paths?.length && matchesAny(opts.file, s.paths)) return s;
  }
  return undefined;
}

export function routeFor(call: ApiCall, routes: BackendRoute[]): BackendRoute | undefined {
  if (!call.backendRoute) return undefined;
  return routes.find((r) => `${r.method} ${r.path}` === call.backendRoute);
}

export const fence = (lang: string, body: string) => "```" + lang + "\n" + body.trim() + "\n```";
