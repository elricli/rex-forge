import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { CheckItem, CommentItem, DiffResult, FetchResult, ForgeItem, ForgeRef, ForgeRelation, MyForgeItem, RepoContext, ReviewItem } from "./types.ts";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, "..", "bin", "rex-forge.ts");

function buildSafePath(): string {
  const current = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const extras = [
      path.join(programFiles, "GitHub CLI"),
      path.join(programFiles, "glab"),
      path.join(localAppData, "Programs", "gh"),
    ];
    for (const dir of extras) {
      if (!current.some((c) => c.toLowerCase() === dir.toLowerCase())) current.push(dir);
    }
    return current.join(path.delimiter);
  }
  const home = os.homedir();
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

function normalizeCheckStatus(rawStatus: string): CheckItem["status"] {
  const s = rawStatus.toUpperCase();
  if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(s)) return "pass";
  if (["FAILURE", "TIMED_OUT", "CANCELLED", "ERROR"].includes(s)) return "fail";
  return "pending";
}

async function fetchGhWorkflowRuns(
  ref: ForgeRef,
  headSha: string | undefined,
  cwd?: string
): Promise<CheckItem[]> {
  if (!ref.repo || !headSha) return [];
  const args = ["api", `repos/${ref.repo}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=15`];
  if (ref.host && ref.host !== "github.com") {
    args.push("--hostname", ref.host);
  }
  const res = await runCli("gh", args, { cwd, timeout: 6000 });
  if (!res.ok) return [];
  try {
    const data = JSON.parse(res.stdout) as {
      workflow_runs?: Array<{ name?: string; status?: string; conclusion?: string | null }>;
    };
    return (data.workflow_runs || []).map((r) => {
      const raw = (r.conclusion || r.status || "PENDING").toUpperCase();
      return {
        name: r.name || "Workflow",
        status: normalizeCheckStatus(raw),
        raw,
      };
    });
  } catch {
    return [];
  }
}

function mergeChecks(primary: CheckItem[], fallbackRuns: CheckItem[]): CheckItem[] {
  if (fallbackRuns.length === 0) return primary;
  const seen = new Set(primary.map((c) => c.name.toLowerCase()));
  const merged = [...primary];
  for (const run of fallbackRuns) {
    const key = run.name.toLowerCase();
    const alreadyCovered = seen.has(key) || primary.some((c) => c.name.toLowerCase().startsWith(`${key} / `));
    if (!alreadyCovered) {
      seen.add(key);
      merged.push(run);
    }
  }
  return merged;
}

async function fetchGitHubItem(ref: ForgeRef, cwd?: string): Promise<FetchResult<ForgeItem>> {
  if (!ref.repo || !ref.repo.includes("/")) {
    return { ok: false, error: `Invalid GitHub repository: ${ref.repo || "(none)"}` };
  }
  const slash = ref.repo.indexOf("/");
  const owner = ref.repo.slice(0, slash);
  const name = ref.repo.slice(slash + 1);

  const query = `query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      issueOrPullRequest(number: $number) {
        __typename
        ... on Issue {
          number title state url body createdAt updatedAt
          author { login }
          labels(first: 20) { nodes { name } }
          assignees(first: 10) { nodes { login } }
          comments(last: 20) { nodes { author { login } body createdAt } }
        }
        ... on PullRequest {
          number title state isDraft url body createdAt updatedAt
          author { login }
          labels(first: 20) { nodes { name } }
          assignees(first: 10) { nodes { login } }
          reviewDecision headRefName baseRefName headRefOid additions deletions changedFiles
          reviews(last: 15) { nodes { author { login } state body submittedAt } }
          comments(last: 20) { nodes { author { login } body createdAt } }
          commits(last: 1) {
            nodes {
              commit {
                statusCheckRollup {
                  contexts(first: 30) {
                    nodes {
                      __typename
                      ... on CheckRun { name status conclusion checkSuite { workflowRun { workflow { name } } } }
                      ... on StatusContext { context state }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }`;

  const args = [
    "api", "graphql",
    "-f", `query=${query}`,
    "-f", `owner=${owner}`,
    "-f", `name=${name}`,
    "-F", `number=${ref.number}`,
  ];
  if (ref.host && ref.host !== "github.com") {
    args.push("--hostname", ref.host);
  }

  const res = await runCli("gh", args, { cwd, timeout: 15000 });
  if (!res.stdout.trim()) {
    return { ok: false, error: res.stderr || `Failed to fetch ${ref.repo}#${ref.number}` };
  }

  let node: Record<string, unknown> | null = null;
  try {
    const payload = JSON.parse(res.stdout) as {
      data?: { repository?: { issueOrPullRequest?: Record<string, unknown> | null } | null };
      errors?: Array<{ message?: string }>;
    };
    node = payload.data?.repository?.issueOrPullRequest ?? null;
    if (!node) {
      const msg = payload.errors?.[0]?.message || `GitHub #${ref.number} not found in ${ref.repo}`;
      return { ok: false, error: msg };
    }
  } catch {
    return { ok: false, error: res.stderr || `Invalid JSON from gh for ${ref.repo}#${ref.number}` };
  }

  const isPr = node.__typename === "PullRequest";
  const author = (node.author as { login?: string } | null)?.login || "unknown";
  const labels = ((node.labels as { nodes?: Array<{ name: string }> } | null)?.nodes || []).map((l) => l.name);
  const assignees = ((node.assignees as { nodes?: Array<{ login: string }> } | null)?.nodes || []).map((a) => a.login);
  const comments: CommentItem[] = (
    (node.comments as { nodes?: Array<{ author?: { login?: string }; body?: string; createdAt?: string }> } | null)?.nodes || []
  ).map((c) => ({
    author: c.author?.login || "unknown",
    body: c.body || "",
    createdAt: c.createdAt,
  }));

  if (!isPr) {
    return {
      ok: true,
      item: {
        platform: "github",
        kind: "issue",
        number: Number(node.number ?? ref.number),
        repo: ref.repo,
        host: ref.host || "github.com",
        title: String(node.title || ""),
        state: String(node.state || "OPEN"),
        url: String(node.url || ""),
        author,
        labels,
        assignees,
        branch: null,
        reviewDecision: null,
        diffStat: null,
        checks: [],
        body: String(node.body || ""),
        createdAt: node.createdAt as string | undefined,
        updatedAt: node.updatedAt as string | undefined,
        comments,
      },
    };
  }

  const commits = (node.commits as {
    nodes?: Array<{
      commit?: {
        statusCheckRollup?: {
          contexts?: {
            nodes?: Array<{
              __typename?: string;
              name?: string;
              status?: string;
              conclusion?: string;
              context?: string;
              state?: string;
              checkSuite?: { workflowRun?: { workflow?: { name?: string } } };
            }>;
          };
        };
      };
    }>;
  } | null)?.nodes;
  const rollupNodes = commits?.[0]?.commit?.statusCheckRollup?.contexts?.nodes || [];
  const rollupChecks: CheckItem[] = rollupNodes.map((c) => {
    const wfName = c.checkSuite?.workflowRun?.workflow?.name;
    const baseName = c.name || c.context || "check";
    const checkName = wfName && wfName !== baseName ? `${wfName} / ${baseName}` : baseName;
    const raw = (c.conclusion || c.state || c.status || "PENDING").toUpperCase();
    return { name: checkName, status: normalizeCheckStatus(raw), raw };
  });

  const prState = node.isDraft ? "DRAFT" : String(node.state || "OPEN");
  // Only fetch Actions workflow runs when rollup is empty on an OPEN/DRAFT PR (e.g. fork PRs awaiting approval)
  const workflowRuns =
    rollupChecks.length === 0 && (prState === "OPEN" || prState === "DRAFT")
      ? await fetchGhWorkflowRuns(ref, node.headRefOid as string | undefined, cwd)
      : [];
  const checks = mergeChecks(rollupChecks, workflowRuns);

  const reviewNodes = (
    (node.reviews as { nodes?: Array<{ author?: { login?: string }; state?: string; body?: string; submittedAt?: string }> } | null)?.nodes || []
  );
  const reviews: ReviewItem[] = reviewNodes
    .filter((r) => (r.state && r.state !== "PENDING") || (r.body && r.body.trim()))
    .map((r) => ({
      author: r.author?.login || "unknown",
      state: r.state || "COMMENTED",
      body: r.body || "",
      createdAt: r.submittedAt,
    }));

  const headRefName = node.headRefName as string | undefined;
  const baseRefName = node.baseRefName as string | undefined;
  const additions = node.additions as number | undefined;
  const deletions = node.deletions as number | undefined;
  const changedFiles = node.changedFiles as number | undefined;

  return {
    ok: true,
    item: {
      platform: "github",
      kind: "pr",
      number: Number(node.number ?? ref.number),
      repo: ref.repo,
      host: ref.host || "github.com",
      title: String(node.title || ""),
      state: prState,
      url: String(node.url || ""),
      author,
      labels,
      assignees,
      branch: headRefName && baseRefName ? `${headRefName} -> ${baseRefName}` : null,
      reviewDecision: (node.reviewDecision as string | null) || null,
      diffStat: typeof additions === "number"
        ? `+${additions} -${deletions ?? 0} (${changedFiles ?? 0} files)`
        : null,
      checks,
      reviews,
      body: String(node.body || ""),
      createdAt: node.createdAt as string | undefined,
      updatedAt: node.updatedAt as string | undefined,
      comments,
    },
  };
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

interface ItemCacheEntry {
  item: ForgeItem;
  ts: number;
}

const SHARED_CACHE_DIR = process.platform === "win32" ? os.tmpdir() : "/tmp";
const ITEM_CACHE_PATH = path.join(SHARED_CACHE_DIR, "rex-forge-item-cache.json");
const ITEM_CACHE_TTL_MS = 5 * 60 * 1000;
const ITEM_CACHE_MAX_ENTRIES = 24;

function readItemCache(): Record<string, ItemCacheEntry> {
  try {
    if (!fs.existsSync(ITEM_CACHE_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(ITEM_CACHE_PATH, "utf8")) as Record<string, ItemCacheEntry>;
    const now = Date.now();
    const fresh: Record<string, ItemCacheEntry> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v && v.item && typeof v.ts === "number" && now - v.ts < ITEM_CACHE_TTL_MS) {
        fresh[k] = v;
      }
    }
    return fresh;
  } catch {
    return {};
  }
}

function writeItemCache(cache: Record<string, ItemCacheEntry>): void {
  try {
    const entries = Object.entries(cache)
      .sort((a, b) => b[1].ts - a[1].ts)
      .slice(0, ITEM_CACHE_MAX_ENTRIES);
    fs.writeFileSync(ITEM_CACHE_PATH, JSON.stringify(Object.fromEntries(entries)), "utf8");
  } catch {
    // non-fatal
  }
}

export async function fetchForgeItem(
  ref: ForgeRef,
  opts: { cwd?: string; forceRefresh?: boolean } = {}
): Promise<FetchResult<ForgeItem>> {
  const cacheKey = getRefCacheKey(ref);
  if (!opts.forceRefresh) {
    const cache = readItemCache();
    const hit = cache[cacheKey];
    if (hit) {
      return { ok: true, item: hit.item };
    }
  }

  const res =
    ref.platform === "gitlab"
      ? await fetchGitLabItem(ref, opts.cwd)
      : await fetchGitHubItem(ref, opts.cwd);

  if (res.ok) {
    const cache = readItemCache();
    cache[cacheKey] = { item: res.item, ts: Date.now() };
    writeItemCache(cache);
  }
  return res;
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
  state?: string;
  kind?: "issue" | "pr" | "mr";
  url?: string;
  error?: string;
  ts: number;
}

export interface VerifyRefResult {
  exists: boolean;
  definite: boolean;
  title?: string;
  state?: string;
  kind?: "issue" | "pr" | "mr";
  url?: string;
  error?: string;
}

function normalizeRefState(raw?: string | null, isDraft?: boolean): string | undefined {
  if (isDraft) return "draft";
  if (!raw) return undefined;
  const s = raw.toLowerCase();
  if (s === "opened") return "open";
  return s;
}

const TITLE_CACHE_PATH = path.join(SHARED_CACHE_DIR, "rex-forge-title-cache.json");
const FRESH_POSITIVE_TTL_MS = 5 * 60 * 1000;
const STALE_POSITIVE_TTL_MS = 24 * 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 30 * 60 * 1000;

function readTitleCache(): Record<string, TitleCacheEntry> {
  try {
    if (!fs.existsSync(TITLE_CACHE_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(TITLE_CACHE_PATH, "utf8")) as Record<string, TitleCacheEntry>;
    const now = Date.now();
    const fresh: Record<string, TitleCacheEntry> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!v || typeof v.exists !== "boolean" || typeof v.ts !== "number") continue;
      const ttl = v.exists ? STALE_POSITIVE_TTL_MS : NEGATIVE_CACHE_TTL_MS;
      if (now - v.ts < ttl) {
        fresh[k] = v;
      }
    }
    return fresh;
  } catch {
    return {};
  }
}

function spawnBackgroundWarm(refs: ForgeRef[], cwd?: string): void {
  if (refs.length === 0) return;
  try {
    const args = [CLI_BIN, "warm"];
    if (cwd) args.push("--cwd", cwd);
    const child = spawn(process.execPath, args, {
      cwd: cwd || process.cwd(),
      stdio: ["pipe", "ignore", "ignore"],
      detached: true,
      env: { ...process.env, PATH: buildSafePath() },
    });
    const payload = refs.map((r) => r.url || (r.repo ? `${r.repo}${r.platform === "gitlab" && r.kind === "mr" ? "!" : "#"}${r.number}` : r.raw)).join("\n");
    child.stdin.end(payload);
    child.unref();
  } catch {
    // non-fatal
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
        state?: string;
        draft?: boolean;
        html_url?: string;
        pull_request?: { merged_at?: string | null };
      };
      const state = data.pull_request?.merged_at
        ? "merged"
        : normalizeRefState(data.state, data.draft);
      return {
        exists: true,
        definite: true,
        title: data.title,
        state,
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
    const data = JSON.parse(res.stdout) as { title?: string; state?: string; draft?: boolean; web_url?: string };
    return {
      exists: true,
      definite: true,
      title: data.title,
      state: normalizeRefState(data.state, data.draft),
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
  if (cached && (!cached.exists || cached.state)) {
    return {
      exists: cached.exists,
      definite: true,
      title: cached.title,
      state: cached.state,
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
      state: result.state,
      kind: result.kind,
      url: result.url,
      error: result.error,
      ts: Date.now(),
    };
    writeTitleCache(cache);
  }
  return result;
}

async function batchVerifyGitHubRepo(
  host: string,
  repo: string,
  refs: ForgeRef[],
  cwd: string | undefined,
  timeout: number
): Promise<Map<ForgeRef, VerifyRefResult>> {
  const results = new Map<ForgeRef, VerifyRefResult>();
  const slash = repo.indexOf("/");
  if (slash === -1) return results;
  const owner = repo.slice(0, slash);
  const name = repo.slice(slash + 1);

  const aliases = refs.map(
    (r, idx) =>
      `n${idx}: issueOrPullRequest(number: ${r.number}) { __typename ... on Issue { title url state } ... on PullRequest { title url state isDraft } }`
  );
  const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${aliases.join(" ")} } }`;
  const args = ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`];
  if (host && host !== "github.com") {
    args.push("--hostname", host);
  }

  const res = await runCli("gh", args, { cwd, timeout });
  // gh api graphql exits non-zero on partial NOT_FOUND errors even when data.repository is populated
  if (!res.stdout.trim()) return results;

  try {
    const payload = JSON.parse(res.stdout) as {
      data?: {
        repository?: Record<
          string,
          { __typename?: string; title?: string; url?: string; state?: string; isDraft?: boolean } | null
        > | null;
      };
    };
    const repoNode = payload.data?.repository;
    if (!repoNode) {
      for (const r of refs) {
        results.set(r, { exists: false, definite: true, error: `Repository ${repo} not found on ${host}` });
      }
      return results;
    }

    refs.forEach((r, idx) => {
      const node = repoNode[`n${idx}`];
      if (!node) {
        results.set(r, { exists: false, definite: true, error: `GitHub #${r.number} not found in ${repo}` });
      } else {
        results.set(r, {
          exists: true,
          definite: true,
          title: node.title,
          state: normalizeRefState(node.state, node.isDraft),
          kind: node.__typename === "PullRequest" ? "pr" : "issue",
          url: node.url,
        });
      }
    });
  } catch {
    // fallback handled by caller
  }
  return results;
}

async function batchVerifyGitLabRepo(
  host: string,
  repo: string,
  kind: "issue" | "mr",
  refs: ForgeRef[],
  cwd: string | undefined,
  timeout: number
): Promise<Map<ForgeRef, VerifyRefResult>> {
  const results = new Map<ForgeRef, VerifyRefResult>();
  const encoded = encodeURIComponent(repo);
  const resource = kind === "mr" ? "merge_requests" : "issues";
  const qs = refs.map((r) => `iids[]=${r.number}`).join("&");
  const endpoint = `projects/${encoded}/${resource}?${qs}&per_page=50`;
  const args = ["api", endpoint];
  if (host && host !== "gitlab.com") {
    args.push("--hostname", host);
  }

  const res = await runCli("glab", args, { cwd, timeout });
  if (!res.ok) return results;

  try {
    const items = JSON.parse(res.stdout) as Array<{ iid?: number; title?: string; state?: string; draft?: boolean; web_url?: string }>;
    const byIid = new Map<number, { title?: string; state?: string; draft?: boolean; web_url?: string }>();
    for (const item of items) {
      if (typeof item.iid === "number") byIid.set(item.iid, item);
    }
    const sigil = kind === "mr" ? "!" : "#";
    for (const r of refs) {
      const hit = byIid.get(r.number);
      if (hit) {
        results.set(r, {
          exists: true,
          definite: true,
          title: hit.title,
          state: normalizeRefState(hit.state, hit.draft),
          kind,
          url: hit.web_url,
        });
      } else {
        results.set(r, { exists: false, definite: true, error: `GitLab ${sigil}${r.number} not found in ${repo}` });
      }
    }
  } catch {
    // ignore parse error
  }
  return results;
}

/**
 * Enrich up to `limit` references with their remote Issue/PR/MR titles in batched requests,
 * backed by a short-lived tmp cache so repeated picker opens are instant.
 * When `verify` is true, non-existent or repo-less references are filtered out.
 */
export async function enrichRefTitles(
  refs: ForgeRef[],
  opts: { cwd?: string; limit?: number; timeout?: number; verify?: boolean; allowStale?: boolean } = {}
): Promise<ForgeRef[]> {
  const limit = opts.limit ?? 20;
  const timeout = opts.timeout ?? 4500;
  const verify = Boolean(opts.verify);
  const allowStale = opts.allowStale !== false;
  const cache = readTitleCache();
  const now = Date.now();
  let dirty = false;

  const candidates = verify ? refs.filter((r) => Boolean(r.repo)).slice(0, limit) : refs.slice(0, limit);
  const keep = new Map<ForgeRef, boolean>();
  const staleRefs: ForgeRef[] = [];
  const ghGroups = new Map<string, { host: string; repo: string; refs: ForgeRef[] }>();
  const glGroups = new Map<string, { host: string; repo: string; kind: "issue" | "mr"; refs: ForgeRef[] }>();

  for (const ref of candidates) {
    if (!ref.repo) {
      keep.set(ref, false);
      continue;
    }
    const cacheKey = getRefCacheKey(ref);
    const cached = cache[cacheKey];
    const cacheUsable = Boolean(cached && (!cached.exists || cached.state));
    const isFresh = Boolean(
      cached && (cached.exists ? now - cached.ts < FRESH_POSITIVE_TTL_MS : now - cached.ts < NEGATIVE_CACHE_TTL_MS)
    );

    if (cacheUsable && cached && (isFresh || allowStale)) {
      if (cached.exists) {
        if (cached.title) ref.title = cached.title;
        if (cached.state) ref.state = cached.state;
        if (ref.kind === "auto" && cached.kind) ref.kind = cached.kind;
        if (!ref.url && cached.url) ref.url = cached.url;
        keep.set(ref, true);
        if (!isFresh) staleRefs.push(ref);
      } else {
        keep.set(ref, false);
      }
      continue;
    }

    if (ref.platform === "github") {
      const gk = `${ref.host}/${ref.repo}`.toLowerCase();
      let g = ghGroups.get(gk);
      if (!g) {
        g = { host: ref.host, repo: ref.repo, refs: [] };
        ghGroups.set(gk, g);
      }
      g.refs.push(ref);
    } else {
      const kind: "issue" | "mr" = ref.kind === "mr" ? "mr" : "issue";
      const gk = `${ref.host}/${ref.repo}:${kind}`.toLowerCase();
      let g = glGroups.get(gk);
      if (!g) {
        g = { host: ref.host, repo: ref.repo, kind, refs: [] };
        glGroups.set(gk, g);
      }
      g.refs.push(ref);
    }
  }

  const applyBatchResults = (batch: Map<ForgeRef, VerifyRefResult>, groupRefs: ForgeRef[]) => {
    for (const ref of groupRefs) {
      const fetched = batch.get(ref);
      if (!fetched) {
        // Transient network/timeout error: keep ref rather than silently hiding valid items
        keep.set(ref, true);
        continue;
      }
      if (fetched.exists) {
        if (fetched.title) ref.title = fetched.title;
        if (fetched.state) ref.state = fetched.state;
        if (ref.kind === "auto" && fetched.kind) ref.kind = fetched.kind;
        if (!ref.url && fetched.url) ref.url = fetched.url;
        keep.set(ref, true);
      } else {
        keep.set(ref, !fetched.definite);
      }
      if (fetched.definite) {
        cache[getRefCacheKey(ref)] = {
          exists: fetched.exists,
          title: fetched.title,
          state: fetched.state,
          kind: fetched.kind,
          url: fetched.url,
          error: fetched.error,
          ts: Date.now(),
        };
        dirty = true;
      }
    }
  };

  await Promise.allSettled([
    ...Array.from(ghGroups.values()).map(async (g) => {
      const batch = await batchVerifyGitHubRepo(g.host, g.repo, g.refs, opts.cwd, timeout);
      applyBatchResults(batch, g.refs);
    }),
    ...Array.from(glGroups.values()).map(async (g) => {
      const batch = await batchVerifyGitLabRepo(g.host, g.repo, g.kind, g.refs, opts.cwd, timeout);
      applyBatchResults(batch, g.refs);
    }),
  ]);

  if (dirty) writeTitleCache(cache);
  if (allowStale && staleRefs.length > 0 && ghGroups.size === 0 && glGroups.size === 0) {
    spawnBackgroundWarm(staleRefs, opts.cwd);
  }
  if (!verify) return refs;
  return candidates.filter((ref) => keep.get(ref) === true);
}

/**
 * Fetch Issues and PRs/MRs in the current repository created by, assigned to,
 * or involving the authenticated user.
 */
export async function fetchMyForgeItems(
  repoContext: RepoContext,
  opts: { cwd?: string; includeClosed?: boolean; timeout?: number } = {}
): Promise<FetchResult<{ viewer: string; items: MyForgeItem[] }>> {
  const timeout = opts.timeout ?? 15000;

  if (repoContext.platform === "github") {
    const stateFilter = opts.includeClosed ? "" : " is:open";
    const searchQuery = `repo:${repoContext.repo}${stateFilter} involves:@me sort:updated-desc`;
    const query = `query($q: String!) {
      viewer { login }
      search(query: $q, type: ISSUE, first: 40) {
        nodes {
          __typename
          ... on Issue {
            number title state url updatedAt
            author { login }
            assignees(first: 10) { nodes { login } }
            labels(first: 10) { nodes { name } }
          }
          ... on PullRequest {
            number title state isDraft url updatedAt
            author { login }
            assignees(first: 10) { nodes { login } }
            labels(first: 10) { nodes { name } }
            reviewRequests(first: 10) {
              nodes {
                requestedReviewer {
                  ... on User { login }
                }
              }
            }
          }
        }
      }
    }`;

    const args = ["api", "graphql", "-f", `query=${query}`, "-f", `q=${searchQuery}`];
    if (repoContext.host && repoContext.host !== "github.com") {
      args.push("--hostname", repoContext.host);
    }

    const res = await runCli("gh", args, { cwd: opts.cwd, timeout });
    if (!res.ok) {
      return { ok: false, error: firstErrorLine(res.stderr) };
    }

    try {
      const payload = JSON.parse(res.stdout) as {
        data?: {
          viewer?: { login?: string };
          search?: {
            nodes?: Array<{
              __typename?: string;
              number?: number;
              title?: string;
              state?: string;
              isDraft?: boolean;
              url?: string;
              updatedAt?: string;
              author?: { login?: string } | null;
              assignees?: { nodes?: Array<{ login?: string }> } | null;
              labels?: { nodes?: Array<{ name?: string }> } | null;
              reviewRequests?: { nodes?: Array<{ requestedReviewer?: { login?: string } | null }> } | null;
            } | null>;
          };
        };
      };

      const viewer = (payload.data?.viewer?.login || "").toLowerCase();
      const items: MyForgeItem[] = [];
      for (const n of payload.data?.search?.nodes || []) {
        if (!n || typeof n.number !== "number") continue;
        const kind = n.__typename === "PullRequest" ? "pr" : "issue";
        const author = n.author?.login || "unknown";
        const assignees = (n.assignees?.nodes || []).map((a) => a.login || "").filter(Boolean);
        const labels = (n.labels?.nodes || []).map((l) => l.name || "").filter(Boolean);
        const reviewers = (n.reviewRequests?.nodes || [])
          .map((r) => r.requestedReviewer?.login || "")
          .filter(Boolean);
        const state = normalizeRefState(n.state, n.isDraft) || "open";

        const relations: ForgeRelation[] = [];
        if (viewer && assignees.some((a) => a.toLowerCase() === viewer)) relations.push("assigned");
        if (viewer && author.toLowerCase() === viewer) relations.push("created");
        if (viewer && reviewers.some((r) => r.toLowerCase() === viewer)) relations.push("review");
        if (relations.length === 0) relations.push("involved");

        items.push({
          ref: {
            raw: `#${n.number}`,
            platform: "github",
            host: repoContext.host,
            repo: repoContext.repo,
            kind,
            number: n.number,
            title: n.title || "",
            state,
            url: n.url,
            key: `github:${repoContext.host}/${repoContext.repo}:${kind}:${n.number}`,
          },
          title: n.title || "(untitled)",
          state,
          author,
          assignees,
          labels,
          updatedAt: n.updatedAt,
          relations,
        });
      }

      return { ok: true, item: { viewer: payload.data?.viewer?.login || "me", items } };
    } catch {
      return { ok: false, error: "Invalid JSON response from GitHub GraphQL search" };
    }
  }

  // GitLab: fetch assigned + created issues and MRs in parallel
  const encoded = encodeURIComponent(repoContext.repo);
  const stateParam = opts.includeClosed ? "all" : "opened";
  const hostArgs = repoContext.host && repoContext.host !== "gitlab.com" ? ["--hostname", repoContext.host] : [];

  const endpoints: Array<{ kind: "issue" | "mr"; relation: ForgeRelation; url: string }> = [
    { kind: "issue", relation: "assigned", url: `projects/${encoded}/issues?scope=assigned_to_me&state=${stateParam}&per_page=30` },
    { kind: "issue", relation: "created", url: `projects/${encoded}/issues?scope=created_by_me&state=${stateParam}&per_page=30` },
    { kind: "mr", relation: "assigned", url: `projects/${encoded}/merge_requests?scope=assigned_to_me&state=${stateParam}&per_page=30` },
    { kind: "mr", relation: "created", url: `projects/${encoded}/merge_requests?scope=created_by_me&state=${stateParam}&per_page=30` },
  ];

  const settled = await Promise.all(
    endpoints.map(async (ep) => {
      const res = await runCli("glab", ["api", ep.url, ...hostArgs], { cwd: opts.cwd, timeout });
      return { ep, res };
    })
  );

  const byKey = new Map<string, MyForgeItem>();
  let anySuccess = false;
  let lastErr = "";

  for (const { ep, res } of settled) {
    if (!res.ok) {
      lastErr = firstErrorLine(res.stderr);
      continue;
    }
    anySuccess = true;
    try {
      const rows = JSON.parse(res.stdout) as Array<{
        iid?: number;
        title?: string;
        state?: string;
        draft?: boolean;
        web_url?: string;
        updated_at?: string;
        author?: { username?: string; name?: string };
        assignees?: Array<{ username?: string; name?: string }>;
        labels?: string[];
      }>;
      for (const row of rows) {
        if (typeof row.iid !== "number") continue;
        const key = `${ep.kind}:${row.iid}`;
        const existing = byKey.get(key);
        if (existing) {
          if (!existing.relations.includes(ep.relation)) existing.relations.push(ep.relation);
          continue;
        }
        const sigil = ep.kind === "mr" ? "!" : "#";
        const state = normalizeRefState(row.state, row.draft) || "open";
        byKey.set(key, {
          ref: {
            raw: `${sigil}${row.iid}`,
            platform: "gitlab",
            host: repoContext.host,
            repo: repoContext.repo,
            kind: ep.kind,
            number: row.iid,
            title: row.title || "",
            state,
            url: row.web_url,
            key: `gitlab:${repoContext.host}/${repoContext.repo}:${ep.kind}:${row.iid}`,
          },
          title: row.title || "(untitled)",
          state,
          author: row.author?.username || row.author?.name || "unknown",
          assignees: (row.assignees || []).map((a) => a.username || a.name || "").filter(Boolean),
          labels: row.labels || [],
          updatedAt: row.updated_at,
          relations: [ep.relation],
        });
      }
    } catch {
      // skip malformed chunk
    }
  }

  if (!anySuccess) {
    return { ok: false, error: lastErr || `Failed to list items for ${repoContext.repo}` };
  }

  const items = Array.from(byKey.values()).sort((a, b) =>
    String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))
  );
  return { ok: true, item: { viewer: "me", items } };
}
