import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runCli(bin, args, opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd: opts.cwd || process.cwd(),
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      timeout: opts.timeout || 15000,
      env: { ...process.env, NO_COLOR: "1" },
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    return {
      ok: false,
      stdout: err.stdout || "",
      stderr: err.stderr || err.message || String(err),
      code: err.code,
    };
  }
}

function ghRepoArg(ref) {
  if (!ref.repo) return null;
  if (ref.host && ref.host !== "github.com") {
    return `${ref.host}/${ref.repo}`;
  }
  return ref.repo;
}

function glabRepoArg(ref) {
  if (!ref.repo) return null;
  if (ref.host && ref.host !== "gitlab.com") {
    return `https://${ref.host}/${ref.repo}`;
  }
  return ref.repo;
}

function normalizeGhChecks(rollup) {
  if (!Array.isArray(rollup) || rollup.length === 0) return [];
  return rollup.map((c) => {
    const name = c.name || c.context || "check";
    const conclusion = (c.conclusion || c.state || c.status || "PENDING").toUpperCase();
    let status = "pending";
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion)) status = "pass";
    else if (["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "ERROR"].includes(conclusion)) status = "fail";
    return { name, status, raw: conclusion };
  });
}

async function fetchGitHubItem(ref, cwd) {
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

  const tryPr = async () => {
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
        labels: (data.labels || []).map((l) => l.name),
        assignees: (data.assignees || []).map((a) => a.login),
        branch: data.headRefName && data.baseRefName ? `${data.headRefName} -> ${data.baseRefName}` : null,
        reviewDecision: data.reviewDecision || null,
        diffStat: typeof data.additions === "number"
          ? `+${data.additions} -${data.deletions} (${data.changedFiles} files)`
          : null,
        checks: normalizeGhChecks(data.statusCheckRollup),
        body: data.body || "",
        createdAt: data.createdAt,
        updatedAt: data.updatedAt,
        comments: (data.comments || []).map((c) => ({
          author: c.author?.login || "unknown",
          body: c.body || "",
          createdAt: c.createdAt,
        })),
      },
    };
  };

  const tryIssue = async () => {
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
        labels: (data.labels || []).map((l) => l.name),
        assignees: (data.assignees || []).map((a) => a.login),
        branch: null,
        reviewDecision: null,
        diffStat: null,
        checks: [],
        body: data.body || "",
        createdAt: data.createdAt,
        updatedAt: data.updatedAt,
        comments: (data.comments || []).map((c) => ({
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
    // GitHub /issues/N URLs can actually point to a Pull Request
    if (issueRes.ok && typeof issueRes.item?.url === "string" && issueRes.item.url.includes("/pull/")) {
      const prRes = await tryPr();
      if (prRes.ok) return prRes;
    }
    return issueRes;
  }

  // kind === "auto": try PR first (gh pr view fails quickly on issues), then fallback to Issue
  const prRes = await tryPr();
  if (prRes.ok) return prRes;
  const issueRes = await tryIssue();
  if (issueRes.ok) return issueRes;
  return { ok: false, error: issueRes.error || prRes.error };
}

async function fetchGitLabItem(ref, cwd) {
  const repoArg = glabRepoArg(ref);
  const baseArgs = repoArg ? ["-R", repoArg] : [];
  const num = String(ref.number);

  const normalizeComments = (notes) =>
    (Array.isArray(notes) ? notes : [])
      .filter((n) => !n.system)
      .map((n) => ({
        author: n.author?.username || n.author?.name || "unknown",
        body: n.body || "",
        createdAt: n.created_at,
      }));

  if (ref.kind === "mr") {
    const res = await runCli("glab", ["mr", "view", num, ...baseArgs, "-c", "-F", "json"], { cwd });
    if (!res.ok) return { ok: false, error: res.stderr };
    const data = JSON.parse(res.stdout);
    const pipeline = data.head_pipeline || data.pipeline;
    const checks = pipeline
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
        assignees: (data.assignees || []).map((a) => a.username || a.name),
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
      assignees: (data.assignees || []).map((a) => a.username || a.name),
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

export async function fetchForgeItem(ref, opts = {}) {
  if (ref.platform === "gitlab") {
    return fetchGitLabItem(ref, opts.cwd);
  }
  return fetchGitHubItem(ref, opts.cwd);
}

export async function fetchForgeDiff(item, opts = {}) {
  const ref = { repo: item.repo, host: item.host, number: item.number };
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
