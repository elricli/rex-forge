import { execFileSync } from "node:child_process";
import fs from "node:fs";

/**
 * Convert Rex's file://hostname/path pwd URL into a local filesystem path.
 */
export function normalizePwd(rawPwd) {
  if (!rawPwd || typeof rawPwd !== "string") return null;
  const trimmed = rawPwd.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("file://")) {
    try {
      const u = new URL(trimmed);
      let p = decodeURIComponent(u.pathname);
      if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
      return p;
    } catch {
      return trimmed.replace(/^file:\/\/[^/]*/, "");
    }
  }
  return trimmed;
}

/**
 * Parse a git remote URL (SSH, HTTPS, or ssh://) into { host, repo, platform }.
 */
export function parseGitRemoteUrl(remoteUrl) {
  if (!remoteUrl || typeof remoteUrl !== "string") return null;
  const trimmed = remoteUrl.trim();
  let host = null;
  let pathPart = null;

  // SCP-like SSH: git@github.com:owner/repo.git
  const scpMatch = trimmed.match(/^(?:[^@]+@)?([^:/]+):(.+?)(?:\.git)?\/?$/);
  if (scpMatch && !trimmed.includes("://")) {
    host = scpMatch[1];
    pathPart = scpMatch[2].replace(/^\/+/, "");
  } else {
    try {
      const u = new URL(trimmed);
      host = u.host;
      pathPart = u.pathname.replace(/^\/+/, "").replace(/\.git$/, "").replace(/\/+$/, "");
    } catch {
      return null;
    }
  }

  if (!host || !pathPart || !pathPart.includes("/")) return null;

  const lowerHost = host.toLowerCase();
  let platform = "github";
  if (lowerHost.includes("gitlab") || lowerHost.startsWith("git.") && pathPart.split("/").length > 2) {
    platform = "gitlab";
  } else if (lowerHost.includes("github")) {
    platform = "github";
  } else if (pathPart.split("/").length > 2) {
    // Nested subgroups are strongly indicative of GitLab
    platform = "gitlab";
  }

  return {
    host,
    repo: pathPart,
    platform,
    remoteUrl: trimmed,
  };
}

function runGit(args, cwd) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Detect git repository context (platform, host, repo, rootDir) from a working directory.
 */
export function detectRepoFromCwd(rawCwd) {
  const cwd = normalizePwd(rawCwd);
  if (!cwd || !fs.existsSync(cwd)) return null;

  const rootDir = runGit(["rev-parse", "--show-toplevel"], cwd);
  if (!rootDir) return null;

  // Prefer upstream/origin, fallback to first remote
  let remoteUrl =
    runGit(["remote", "get-url", "origin"], rootDir) ||
    runGit(["remote", "get-url", "upstream"], rootDir);

  if (!remoteUrl) {
    const remotes = runGit(["remote"], rootDir);
    const first = remotes?.split(/\r?\n/).find(Boolean);
    if (first) {
      remoteUrl = runGit(["remote", "get-url", first], rootDir);
    }
  }

  if (!remoteUrl) return null;
  const parsed = parseGitRemoteUrl(remoteUrl);
  if (!parsed) return null;

  return {
    ...parsed,
    rootDir,
    cwd,
  };
}
