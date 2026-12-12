import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Config } from "./config.js";
import type { PrRef } from "./types.js";

const execFileAsync = promisify(execFile);

export function parsePrRef(input: string, defaultRepo?: string): PrRef {
  const s = input.trim();
  // https://github.com/owner/repo/pull/123[/files...]  or GHE host
  let m = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/i.exec(s);
  if (m) return { host: m[1].toLowerCase(), owner: m[2], repo: m[3], number: Number(m[4]) };
  // owner/repo#123  or owner/repo/pull/123
  m = /^([\w.-]+)\/([\w.-]+)(?:#|\/pull\/)(\d+)$/.exec(s);
  if (m) return { host: "github.com", owner: m[1], repo: m[2], number: Number(m[3]) };
  // #123 / 123 with a default repo
  m = /^#?(\d+)$/.exec(s);
  if (m && defaultRepo) {
    const [owner, repo] = defaultRepo.split("/");
    if (owner && repo) return { host: "github.com", owner, repo, number: Number(m[1]) };
  }
  throw new Error(
    `Could not parse PR reference "${input}". Use a PR URL (https://github.com/org/repo/pull/123), "org/repo#123", or set github.defaultRepo and pass a number.`,
  );
}

export function prKey(ref: PrRef): string {
  return `${ref.owner}/${ref.repo}#${ref.number}`;
}

export interface GithubPr {
  title: string;
  body: string | null;
  html_url: string;
  user: { login: string } | null;
  head: { sha: string; ref: string };
  base: { sha: string; ref: string };
  changed_files: number;
}

export interface GithubFile {
  filename: string;
  previous_filename?: string;
  status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";
  additions: number;
  deletions: number;
  patch?: string;
}

export class GitHubClient {
  private token: string | null = null;
  private apiUrl: string;

  constructor(
    private ref: PrRef,
    private config: Config,
  ) {
    this.apiUrl =
      config.github.apiUrl?.replace(/\/$/, "") ??
      (ref.host === "github.com" ? "https://api.github.com" : `https://${ref.host}/api/v3`);
  }

  private async getToken(): Promise<string | null> {
    if (this.token !== null) return this.token || null;
    const env = this.config.github.token || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
    if (env) {
      this.token = env;
      return env;
    }
    // Fall back to the GitHub CLI's stored credentials, if installed and logged in
    try {
      const args = ["auth", "token"];
      if (this.ref.host !== "github.com") args.push("--hostname", this.ref.host);
      const { stdout } = await execFileAsync("gh", args, { timeout: 5000, windowsHide: true });
      this.token = stdout.trim();
    } catch {
      this.token = "";
    }
    return this.token || null;
  }

  private async request(path: string, accept = "application/vnd.github+json"): Promise<Response> {
    const token = await this.getToken();
    const headers: Record<string, string> = {
      Accept: accept,
      "User-Agent": "pr-alerts-mcp",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${this.apiUrl}${path}`, { headers });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const hint =
        res.status === 401 || res.status === 404
          ? token
            ? " (check that the token can read this repository)"
            : " (no GitHub token found: set GITHUB_TOKEN in the MCP server env, or run `gh auth login`)"
          : res.status === 403
            ? " (rate limited or SSO authorisation required for the token)"
            : "";
      throw new Error(`GitHub ${res.status} for ${path}${hint}: ${text.slice(0, 300)}`);
    }
    return res;
  }

  private repoPath(): string {
    return `/repos/${encodeURIComponent(this.ref.owner)}/${encodeURIComponent(this.ref.repo)}`;
  }

  async getPr(): Promise<GithubPr> {
    const res = await this.request(`${this.repoPath()}/pulls/${this.ref.number}`);
    return (await res.json()) as GithubPr;
  }

  async listFiles(): Promise<{ files: GithubFile[]; truncated: boolean }> {
    const files: GithubFile[] = [];
    const max = this.config.github.maxFiles;
    for (let page = 1; page <= 30 && files.length < max; page++) {
      const res = await this.request(`${this.repoPath()}/pulls/${this.ref.number}/files?per_page=100&page=${page}`);
      const batch = (await res.json()) as GithubFile[];
      files.push(...batch);
      if (batch.length < 100) return { files: files.slice(0, max), truncated: files.length > max };
    }
    return { files: files.slice(0, max), truncated: true };
  }

  /** Every file path in the repo at a commit (null if the tree is too large / unavailable) */
  async listTree(sha: string): Promise<string[] | null> {
    try {
      const res = await this.request(`${this.repoPath()}/git/trees/${sha}?recursive=1`);
      const body = (await res.json()) as { tree: Array<{ path: string; type: string }>; truncated: boolean };
      if (body.truncated) return null;
      return body.tree.filter((t) => t.type === "blob").map((t) => t.path);
    } catch {
      return null;
    }
  }

  /** Raw file content at a commit, or null if missing / too large / binary */
  async getContent(path: string, sha: string): Promise<string | null> {
    try {
      const encoded = path.split("/").map(encodeURIComponent).join("/");
      const res = await this.request(`${this.repoPath()}/contents/${encoded}?ref=${sha}`, "application/vnd.github.raw+json");
      const len = Number(res.headers.get("content-length") ?? 0);
      if (len > this.config.github.maxFileBytes) return null;
      const text = await res.text();
      if (text.length > this.config.github.maxFileBytes || text.includes("\u0000")) return null;
      return text;
    } catch {
      return null;
    }
  }
}
