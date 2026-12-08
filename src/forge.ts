import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { CheckItem, CommentItem, DiffResult, FetchResult, ForgeItem, ForgeRef } from "./types.ts";

const execFileAsync = promisify(execFile);

function buildSafePath(): string {
  const home = os.homedir();
  const current = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const extras = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".local", "share", "mise", "shims"),
    path.join(home, ".local", "bin"),
    path.join(home, "go", "bin"),
    "/usr/bin",
    "/bin",
  ];
  for (const dir of extras) {
    if (!current.includes(dir)) current.push(dir);
  }
  return current.join(path.delimiter);
}

interface CliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function runCli(
  bin: string,
  args: string[],
  opts: { cwd?: string; timeout?: number } = {}
): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd: opts.cwd || process.cwd(),
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      timeout: opts.timeout || 15000,
      env: { ...process.env, PATH: buildSafePath(), NO_COLOR: "1" },
    });
    return { ok: true, stdout, stderr };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: e.stdout || "",
      stderr: e.stderr || e.message || String(err),
    };
  }
}

function ghRepoArg(ref: Pick<ForgeRef, "repo" | "host">): string | null {
  if (!ref.repo) return null;
  if (ref.host && ref.host !== "github.com") {
    return `${ref.host}/${ref.repo}`;
  }
  return ref.repo;
}

function glabRepoArg(ref: Pick<ForgeRef, "repo" | "host">): string | null {
  if (!ref.repo) return null;
  if (ref.host && ref.host !== "gitlab.com") {
    return `https://${ref.host}/${ref.repo}`;
  }
  return ref.repo;
}

function normalizeGhChecks(rollup: unknown): CheckItem[] {
  if (!Array.isArray(rollup) || rollup.length === 0) return [];
  return rollup.map((raw) => {
    const c = raw as { name?: string; context?: string; conclusion?: string; state?: string; status?: string };
    const name = c.name || c.context || "check";
    const conclusion = (c.conclusion || c.state || c.status || "PENDING").toUpperCase();
    let status: CheckItem["status"] = "pending";
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion)) status = "pass";
    else if (["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "ERROR"].includes(conclusion)) status = "fail";
    return { name, status, raw: conclusion };
  });
}

async function fetchGitHubItem(ref: ForgeRef, cwd?: string): Promise<FetchResult<ForgeItem>> {
  const repoArg = ghRepoArg(ref);
  const baseArgs = repoArg ? ["-R", repoArg] : [];
  const num = String(ref.number);

  const prFields = [
    "number", "title", "state", "isDraft", "url", "body",
    "author", "labels", "assignees", "reviewDecision",
    "headRefName", "baseRefName", "additions", "deletions", "changedFiles",
    "createdAt", "updatedAt", "comments", "statusCheckRollup",
  ].join(",");

  const issueFields = [
    "number", "title", "state", "url", "body",
    "author", "labels", "assignees",
    "createdAt", "updatedAt", "comments",
  ].join(",");

  const tryPr = async (): Promise<FetchResult<ForgeItem>> => {
    const res = await runCli("gh", ["pr", "view", num, ...baseArgs, "--json", prFields], { cwd });
    if (!res.ok) return { ok: false, error: res.stderr };
    const data = JSON.parse(res.stdout);
    return {
      ok: true,
      item: {
        platform: "github",
        kind: "pr",
        number: data.number,
        repo: ref.repo || "",
        host: ref.host || "github.com",
        title: data.title,
        state: data.isDraft ? "DRAFT" : (data.state || "OPEN"),
        url: data.url,
        author: data.author?.login || "unknown",
        labels: (data.labels || []).map((l: { name: string }) => l.name),
        assignees: (data.assignees || []).map((a: { login: string }) => a.login),
        branch: data.headRefName && data.baseRefName ? `${data.headRefName} -> ${data.baseRefName}` : null,
        reviewDecision: data.reviewDecision || null,
        diffStat: typeof data.additions === "number"
          ? `+${data.additions} -${data.deletions} (${data.changedFiles} files)`
          : null,
        checks: normalizeGhChecks(data.statusCheckRollup),
        body: data.body || "",
        createdAt: data.createdAt,
        updatedAt: data.updatedAt,
        comments: (data.comments || []).map((c: { author?: { login?: string }; body?: string; createdAt?: string }) => ({
          author: c.author?.login || "unknown",
          body: c.body || "",
          createdAt: c.createdAt,
        })),
      },
    };
  };

  const tryIssue = async (): Promise<FetchResult<ForgeItem>> => {
    const res = await runCli("gh", ["issue", "view", num, ...baseArgs, "--json", issueFields], { cwd });
    if (!res.ok) return { ok: false, error: res.stderr };
    const data = JSON.parse(res.stdout);
    return {
      ok: true,
      item: {
        platform: "github",
        kind: "issue",
        number: data.number,
        repo: ref.repo || "",
        host: ref.host || "github.com",
        title: data.title,
        state: data.state || "OPEN",
        url: data.url,
        author: data.author?.login || "unknown",
        labels: (data.labels || []).map((l: { name: string }) => l.name),
        assignees: (data.assignees || []).map((a: { login: string }) => a.login),
        branch: null,
        reviewDecision: null,
        diffStat: null,
        checks: [],
        body: data.body || "",
        createdAt: data.createdAt,
        updatedAt: data.updatedAt,
        comments: (data.comments || []).map((c: { author?: { login?: string }; body?: string; createdAt?: string }) => ({
          author: c.author?.login || "unknown",
          body: c.body || "",
          createdAt: c.createdAt,
        })),
      },
    };
  };

  if (ref.kind === "pr") return tryPr();
  if (ref.kind === "issue") {
    const issueRes = await tryIssue();
    if (issueRes.ok && typeof issueRes.item.url === "string" && issueRes.item.url.includes("/pull/")) {
      const prRes = await tryPr();
      if (prRes.ok) return prRes;
    }
    return issueRes;
  }

  const prRes = await tryPr();
  if (prRes.ok) return prRes;
  const issueRes = await tryIssue();
  if (issueRes.ok) return issueRes;
  return { ok: false, error: issueRes.error || prRes.error };
}

async function fetchGitLabItem(ref: ForgeRef, cwd?: string): Promise<FetchResult<ForgeItem>> {
  const repoArg = glabRepoArg(ref);
  const baseArgs = repoArg ? ["-R", repoArg] : [];
  const num = String(ref.number);

  const normalizeComments = (notes: unknown): CommentItem[] =>
    (Array.isArray(notes) ? notes : [])
      .filter((n: { system?: boolean }) => !n.system)
      .map((n: { author?: { username?: string; name?: string }; body?: string; created_at?: string }) => ({
        author: n.author?.username || n.author?.name || "unknown",
        body: n.body || "",
        createdAt: n.created_at,
      }));

  if (ref.kind === "mr") {
    const res = await runCli("glab", ["mr", "view", num, ...baseArgs, "-c", "-F", "json"], { cwd });
    if (!res.ok) return { ok: false, error: res.stderr };
    const data = JSON.parse(res.stdout);
    const pipeline = data.head_pipeline || data.pipeline;
    const checks: CheckItem[] = pipeline
      ? [{
          name: `pipeline #${pipeline.id}`,
          status: pipeline.status === "success" ? "pass" : (pipeline.status === "failed" ? "fail" : "pending"),
          raw: (pipeline.status || "pending").toUpperCase(),
        }]
      : [];
    return {
      ok: true,
      item: {
        platform: "gitlab",
        kind: "mr",
        number: data.iid ?? ref.number,
        repo: ref.repo || "",
        host: ref.host || "gitlab.com",
        title: data.title,
        state: data.draft || data.work_in_progress ? "DRAFT" : (data.state || "opened").toUpperCase(),
        url: data.web_url,
        author: data.author?.username || data.author?.name || "unknown",
        labels: data.labels || [],
        assignees: (data.assignees || []).map((a: { username?: string; name?: string }) => a.username || a.name || ""),
        branch: data.source_branch && data.target_branch
          ? `${data.source_branch} -> ${data.target_branch}`
          : null,
        reviewDecision: data.detailed_merge_status || data.merge_status || null,
        diffStat: data.changes_count ? `${data.changes_count} files` : null,
        checks,
        body: data.description || "",
        createdAt: data.created_at,
        updatedAt: data.updated_at,
        comments: normalizeComments(data.Notes || data.notes),
      },
    };
  }

  const res = await runCli("glab", ["issue", "view", num, ...baseArgs, "-c", "-F", "json"], { cwd });
  if (!res.ok) return { ok: false, error: res.stderr };
  const data = JSON.parse(res.stdout);
  return {
    ok: true,
    item: {
      platform: "gitlab",
      kind: "issue",
      number: data.iid ?? ref.number,
      repo: ref.repo || "",
      host: ref.host || "gitlab.com",
      title: data.title,
      state: (data.state || "opened").toUpperCase(),
      url: data.web_url,
      author: data.author?.username || data.author?.name || "unknown",
      labels: data.labels || [],
      assignees: (data.assignees || []).map((a: { username?: string; name?: string }) => a.username || a.name || ""),
      branch: null,
      reviewDecision: null,
      diffStat: null,
      checks: [],
      body: data.description || "",
      createdAt: data.created_at,
      updatedAt: data.updated_at,
      comments: normalizeComments(data.Notes || data.notes),
    },
  };
}

export async function fetchForgeItem(
  ref: ForgeRef,
  opts: { cwd?: string } = {}
): Promise<FetchResult<ForgeItem>> {
  if (ref.platform === "gitlab") {
    return fetchGitLabItem(ref, opts.cwd);
  }
  return fetchGitHubItem(ref, opts.cwd);
}

export async function fetchForgeDiff(
  item: ForgeItem,
  opts: { cwd?: string } = {}
): Promise<DiffResult> {
  const ref = { repo: item.repo, host: item.host };
  if (item.platform === "gitlab" && item.kind === "mr") {
    const repoArg = glabRepoArg(ref);
    const args = ["mr", "diff", String(item.number), ...(repoArg ? ["-R", repoArg] : [])];
    const res = await runCli("glab", args, { cwd: opts.cwd, timeout: 20000 });
    return res.ok ? { ok: true, diff: res.stdout } : { ok: false, error: res.stderr };
  }
  if (item.platform === "github" && item.kind === "pr") {
    const repoArg = ghRepoArg(ref);
    const args = ["pr", "diff", String(item.number), ...(repoArg ? ["-R", repoArg] : [])];
    const res = await runCli("gh", args, { cwd: opts.cwd, timeout: 20000 });
    return res.ok ? { ok: true, diff: res.stdout } : { ok: false, error: res.stderr };
  }
  return { ok: false, error: "Diff is only available for Pull Requests / Merge Requests." };
}

interface TitleCacheEntry {
  exists: boolean;
  title?: string;
  kind?: "issue" | "pr" | "mr";
  url?: string;
  error?: string;
  ts: number;
}

export interface VerifyRefResult {
  exists: boolean;
  definite: boolean;
  title?: string;
  kind?: "issue" | "pr" | "mr";
  url?: string;
  error?: string;
}

const TITLE_CACHE_PATH = path.join(os.tmpdir(), "rex-forge-title-cache.json");
const TITLE_CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 2 * 60 * 1000;

function readTitleCache(): Record<string, TitleCacheEntry> {
  try {
    if (!fs.existsSync(TITLE_CACHE_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(TITLE_CACHE_PATH, "utf8")) as Record<string, TitleCacheEntry>;
    const now = Date.now();
    const fresh: Record<string, TitleCacheEntry> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!v || typeof v.exists !== "boolean" || typeof v.ts !== "number") continue;
      const ttl = v.exists ? TITLE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS;
      if (now - v.ts < ttl) {
        fresh[k] = v;
      }
    }
    return fresh;
  } catch {
    return {};
  }
}

function writeTitleCache(cache: Record<string, TitleCacheEntry>): void {
  try {
    fs.writeFileSync(TITLE_CACHE_PATH, JSON.stringify(cache), "utf8");
  } catch {
    // non-fatal
  }
}

function getRefCacheKey(ref: ForgeRef): string {
  return `${ref.platform}:${ref.host}/${ref.repo || "_local"}:${ref.platform === "gitlab" ? ref.kind : "any"}:${ref.number}`.toLowerCase();
}

function firstErrorLine(stderr: string): string {
  const line = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return line || "Unknown error";
}

async function fetchRefVerification(
  ref: ForgeRef,
  cwd: string | undefined,
  timeout: number
): Promise<VerifyRefResult> {
  if (!ref.repo) {
    return {
      exists: false,
      definite: true,
      error: `Reference "${ref.raw}" has no repository context. Run inside a git repo or specify owner/repo#N.`,
    };
  }

  if (ref.platform === "github") {
    const args = ["api", `repos/${ref.repo}/issues/${ref.number}`];
    if (ref.host && ref.host !== "github.com") {
      args.push("--hostname", ref.host);
    }
    const res = await runCli("gh", args, { cwd, timeout });
    if (!res.ok) {
      const notFound = /404|Not Found/i.test(res.stderr);
      return {
        exists: false,
        definite: notFound,
        error: notFound
          ? `GitHub #${ref.number} not found in ${ref.repo}`
          : firstErrorLine(res.stderr),
      };
    }
    try {
      const data = JSON.parse(res.stdout) as {
        title?: string;
        html_url?: string;
        pull_request?: unknown;
      };
      return {
        exists: true,
        definite: true,
        title: data.title,
        kind: data.pull_request ? "pr" : "issue",
        url: data.html_url,
      };
    } catch {
      return { exists: false, definite: false, error: `Invalid response from gh for ${ref.repo}#${ref.number}` };
    }
  }

  const repoArg = glabRepoArg(ref);
  const baseArgs = repoArg ? ["-R", repoArg] : [];
  const sub = ref.kind === "mr" ? "mr" : "issue";
  const sigil = sub === "mr" ? "!" : "#";
  const res = await runCli("glab", [sub, "view", String(ref.number), ...baseArgs, "-F", "json"], { cwd, timeout });
  if (!res.ok) {
    const notFound = /404|Not Found|does not exist/i.test(res.stderr);
    return {
      exists: false,
      definite: notFound,
      error: notFound
        ? `GitLab ${sigil}${ref.number} not found in ${ref.repo}`
        : firstErrorLine(res.stderr),
    };
  }
  try {
    const data = JSON.parse(res.stdout) as { title?: string; web_url?: string };
    return {
      exists: true,
      definite: true,
      title: data.title,
      kind: sub === "mr" ? "mr" : "issue",
      url: data.web_url,
    };
  } catch {
    return { exists: false, definite: false, error: `Invalid response from glab for ${ref.repo}${sigil}${ref.number}` };
  }
}

/**
 * Verify a single reference exists on GitHub/GitLab (with short-lived cache).
 */
export async function verifyRef(
  ref: ForgeRef,
  opts: { cwd?: string; timeout?: number } = {}
): Promise<VerifyRefResult> {
  if (!ref.repo) {
    return {
      exists: false,
      definite: true,
      error: `Reference "${ref.raw}" has no repository context. Run inside a git repo or specify owner/repo#N.`,
    };
  }

  const cache = readTitleCache();
  const cacheKey = getRefCacheKey(ref);
  const cached = cache[cacheKey];
  if (cached) {
    return {
      exists: cached.exists,
      definite: true,
      title: cached.title,
      kind: cached.kind,
      url: cached.url,
      error: cached.error,
    };
  }

  const result = await fetchRefVerification(ref, opts.cwd, opts.timeout ?? 5000);
  if (result.definite) {
    cache[cacheKey] = {
      exists: result.exists,
      title: result.title,
      kind: result.kind,
      url: result.url,
      error: result.error,
      ts: Date.now(),
    };
    writeTitleCache(cache);
  }
  return result;
}

/**
 * Enrich up to `limit` references with their remote Issue/PR/MR titles in parallel,
 * backed by a short-lived tmp cache so repeated picker opens are instant.
 * When `verify` is true, non-existent or repo-less references are filtered out.
 */
export async function enrichRefTitles(
  refs: ForgeRef[],
  opts: { cwd?: string; limit?: number; timeout?: number; verify?: boolean } = {}
): Promise<ForgeRef[]> {
  const limit = opts.limit ?? 8;
  const timeout = opts.timeout ?? 2500;
  const verify = Boolean(opts.verify);
  const cache = readTitleCache();
  let dirty = false;

  const candidates = verify ? refs.filter((r) => Boolean(r.repo)).slice(0, limit) : refs.slice(0, limit);
  const keep = new Map<ForgeRef, boolean>();

  await Promise.allSettled(
    candidates.map(async (ref) => {
      if (!ref.repo) {
        keep.set(ref, false);
        return;
      }
      const cacheKey = getRefCacheKey(ref);
      const cached = cache[cacheKey];
      if (cached) {
        if (cached.exists) {
          if (cached.title) ref.title = cached.title;
          if (ref.kind === "auto" && cached.kind) ref.kind = cached.kind;
          if (!ref.url && cached.url) ref.url = cached.url;
          keep.set(ref, true);
        } else {
          keep.set(ref, false);
        }
        return;
      }

      const fetched = await fetchRefVerification(ref, opts.cwd, timeout);
      if (fetched.exists) {
        if (fetched.title) ref.title = fetched.title;
        if (ref.kind === "auto" && fetched.kind) ref.kind = fetched.kind;
        if (!ref.url && fetched.url) ref.url = fetched.url;
        keep.set(ref, true);
      } else {
        keep.set(ref, false);
      }

      if (fetched.definite) {
        cache[cacheKey] = {
          exists: fetched.exists,
          title: fetched.title,
          kind: fetched.kind,
          url: fetched.url,
          error: fetched.error,
          ts: Date.now(),
        };
        dirty = true;
      }
    })
  );

  if (dirty) writeTitleCache(cache);
  if (!verify) return refs;
  return candidates.filter((ref) => keep.get(ref) === true);
}
