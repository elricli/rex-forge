import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Platform, RepoContext } from "./types.ts";

/**
 * Convert Rex's file://hostname/path pwd URL into a local filesystem path.
 */
export function normalizePwd(rawPwd: string | null | undefined): string | null {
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
export function parseGitRemoteUrl(remoteUrl: string | null | undefined): RepoContext | null {
  if (!remoteUrl || typeof remoteUrl !== "string") return null;
  const trimmed = remoteUrl.trim();
  let host: string | null = null;
  let pathPart: string | null = null;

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
  let platform: Platform = "github";
  if (lowerHost.includes("gitlab") || (lowerHost.startsWith("git.") && pathPart.split("/").length > 2)) {
    platform = "gitlab";
  } else if (lowerHost.includes("github")) {
    platform = "github";
  } else if (pathPart.split("/").length > 2) {
    platform = "gitlab";
  }

  return {
    host,
    repo: pathPart,
    platform,
    remoteUrl: trimmed,
  };
}

function runGit(args: string[], cwd: string): string | null {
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

function resolveJjGitDir(dir: string): string | null {
  const dotJj = path.join(dir, ".jj");
  try {
    if (!fs.statSync(dotJj).isDirectory()) return null;
  } catch {
    return null;
  }

  let jjRepoDir = path.join(dotJj, "repo");
  try {
    const repoStat = fs.statSync(jjRepoDir);
    if (repoStat.isFile()) {
      // Secondary jj workspace: .jj/repo is a file pointing to main .jj/repo
      const target = fs.readFileSync(jjRepoDir, "utf8").trim();
      if (!target) return null;
      jjRepoDir = path.resolve(dotJj, target);
    } else if (!repoStat.isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }

  const storeDir = path.join(jjRepoDir, "store");
  const gitTargetFile = path.join(storeDir, "git_target");
  try {
    const target = fs.readFileSync(gitTargetFile, "utf8").trim();
    if (target) {
      return path.resolve(storeDir, target);
    }
  } catch {
    // Fallback to default internal git store path
  }

  const internalGit = path.join(storeDir, "git");
  return fs.existsSync(path.join(internalGit, "config")) ? internalGit : null;
}

function findGitDirFast(startDir: string): { rootDir: string; gitDir: string } | null {
  let dir = path.resolve(startDir);
  while (true) {
    const dotGit = path.join(dir, ".git");
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) {
        return { rootDir: dir, gitDir: dotGit };
      }
      if (stat.isFile()) {
        const content = fs.readFileSync(dotGit, "utf8");
        const m = content.match(/^gitdir:\s*(.+)$/m);
        if (m) {
          const resolved = path.resolve(dir, m[1].trim());
          // For worktrees, commondir points to the main repo .git containing config
          const commonDirFile = path.join(resolved, "commondir");
          if (fs.existsSync(commonDirFile)) {
            const rel = fs.readFileSync(commonDirFile, "utf8").trim();
            return { rootDir: dir, gitDir: path.resolve(resolved, rel) };
          }
          return { rootDir: dir, gitDir: resolved };
        }
      }
    } catch {
      // not here, check .jj
    }

    const jjGitDir = resolveJjGitDir(dir);
    if (jjGitDir) {
      return { rootDir: dir, gitDir: jjGitDir };
    }

    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readRemoteUrlFromConfig(gitDir: string): string | null {
  const configPath = path.join(gitDir, "config");
  let text: string;
  try {
    text = fs.readFileSync(configPath, "utf8");
  } catch {
    return null;
  }

  const remotes = new Map<string, string>();
  let currentRemote: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const m = line.match(/^\[remote\s+"([^"]+)"\]$/);
      currentRemote = m ? m[1] : null;
      continue;
    }
    if (currentRemote) {
      const eq = line.indexOf("=");
      if (eq !== -1 && line.slice(0, eq).trim() === "url") {
        remotes.set(currentRemote, line.slice(eq + 1).trim());
      }
    }
  }

  return remotes.get("origin") || remotes.get("upstream") || remotes.values().next().value || null;
}

/**
 * Detect git repository context (platform, host, repo, rootDir) from a working directory.
 * Reads .git/config directly to avoid spawning git subprocesses, falling back to git CLI.
 */
export function detectRepoFromCwd(rawCwd: string | null | undefined): RepoContext | null {
  const cwd = normalizePwd(rawCwd);
  if (!cwd || !fs.existsSync(cwd)) return null;

  const fast = findGitDirFast(cwd);
  let rootDir = fast?.rootDir || null;
  let remoteUrl = fast ? readRemoteUrlFromConfig(fast.gitDir) : null;

  if (!rootDir || !remoteUrl) {
    rootDir = rootDir || runGit(["rev-parse", "--show-toplevel"], cwd);
    if (!rootDir) return null;

    remoteUrl =
      remoteUrl ||
      runGit(["remote", "get-url", "origin"], rootDir) ||
      runGit(["remote", "get-url", "upstream"], rootDir);

    if (!remoteUrl) {
      const remotes = runGit(["remote"], rootDir);
      const first = remotes?.split(/\r?\n/).find(Boolean);
      if (first) {
        remoteUrl = runGit(["remote", "get-url", first], rootDir);
      }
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
