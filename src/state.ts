import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PrAnalysis } from "./types.js";

/** In-memory store of analyses, mirrored to disk so a Cursor restart keeps the user's edits. */
export class StateStore {
  private cache = new Map<string, PrAnalysis & { lastPlan?: string }>();

  constructor(private dir: string) {}

  private file(key: string): string {
    return join(this.dir, key.replace(/[^\w.-]+/g, "__") + ".json");
  }

  get(key: string): (PrAnalysis & { lastPlan?: string }) | undefined {
    const hit = this.cache.get(key);
    if (hit) return hit;
    const f = this.file(key);
    if (!existsSync(f)) return undefined;
    try {
      const loaded = JSON.parse(readFileSync(f, "utf8"));
      this.cache.set(key, loaded);
      return loaded;
    } catch {
      return undefined;
    }
  }

  set(analysis: PrAnalysis & { lastPlan?: string }): void {
    this.cache.set(analysis.key, analysis);
    try {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(this.file(analysis.key), JSON.stringify(analysis, null, 2));
    } catch {
      // persistence is best-effort; the in-memory copy still works
    }
  }
}
