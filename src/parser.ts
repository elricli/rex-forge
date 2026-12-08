import type { ForgeRef, Platform, RefKind, RepoContext } from "./types.ts";

/**
 * Parse GitHub and GitLab issue / PR / MR references from terminal text or URLs.
 */

const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;
const URL_RE = /https?:\/\/[^\s<>"'`)\]}，。、：；！？（）【】《》「」『』“”‘’]+/g;
const CROSS_RE = /(?<![A-Za-z0-9_./-])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)([#!])(\d{1,6})(?![A-Za-z0-9_])/g;
const LOCAL_RE = /(?<![A-Za-z0-9_&#])([#!])(\d{1,6})(?![A-Za-z0-9_])/g;
const SOURCE_EXT_RE = /\.(?:js|ts|jsx|tsx|py|go|rs|rb|java|c|cpp|h|md|json|yaml|yml|toml|lua|sh|css|html)$/i;

export function stripAnsi(text: string | null | undefined): string {
  const str = String(text || "");
  return str.includes("\x1b") ? str.replace(ANSI_RE, "") : str;
}

/**
 * Normalize a single URL into a structured reference, or null if not an issue/PR/MR URL.
 */
export function parseForgeUrl(rawUrl: string | null | undefined): ForgeRef | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const cleaned = rawUrl.trim().replace(/[),.;:'"`\]>}，。、：；！？（）【】《》「」『』“”‘’]+$/, "");
  let url: URL;
  try {
    url = new URL(cleaned);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  const host = url.host;
  const pathname = url.pathname.replace(/\/+$/, "");

  // GitLab explicit /-/ path: /<group...>/<project>/-/(issues|merge_requests)/<num>
  const glMatch = pathname.match(/^\/(.+?)\/-\/(issues|merge_requests)\/(\d+)(?:\/.*)?$/);
  if (glMatch) {
    const [, repo, section, numStr] = glMatch;
    const number = Number(numStr);
    const kind: RefKind = section === "merge_requests" ? "mr" : "issue";
    return {
      raw: cleaned,
      platform: "gitlab",
      host,
      repo,
      kind,
      number,
      url: `${url.origin}/${repo}/-/${section}/${number}`,
      key: `gitlab:${host}/${repo}:${kind}:${number}`,
    };
  }

  // GitHub standard path: /<owner>/<repo>/(issues|pull)/<num>
  const ghMatch = pathname.match(/^\/([^/]+\/[^/]+)\/(issues|pull)\/(\d+)(?:\/.*)?$/);
  if (ghMatch) {
    const [, repo, section, numStr] = ghMatch;
    const number = Number(numStr);
    const kind: RefKind = section === "pull" ? "pr" : "issue";
    return {
      raw: cleaned,
      platform: "github",
      host,
      repo,
      kind,
      number,
      url: `${url.origin}/${repo}/${section}/${number}`,
      key: `github:${host}/${repo}:${kind}:${number}`,
    };
  }

  // Older GitLab URL without /-/: /<group...>/<project>/merge_requests/<num>
  const glLegacyMr = pathname.match(/^\/(.+?)\/merge_requests\/(\d+)(?:\/.*)?$/);
  if (glLegacyMr) {
    const [, repo, numStr] = glLegacyMr;
    const number = Number(numStr);
    return {
      raw: cleaned,
      platform: "gitlab",
      host,
      repo,
      kind: "mr",
      number,
      url: `${url.origin}/${repo}/-/merge_requests/${number}`,
      key: `gitlab:${host}/${repo}:mr:${number}`,
    };
  }

  return null;
}

function isLikelyHexColor(line: string, hashIndex: number, digits: string): boolean {
  const after = line.slice(hashIndex + 1 + digits.length);
  if (/^[a-fA-F0-9]/.test(after)) return true;
  if (digits.length === 6) {
    const before = line.slice(Math.max(0, hashIndex - 20), hashIndex);
    if (/(?:color|bg|fg|hex|fill|stroke|border|background)\s*[:=]\s*['"]?$/i.test(before)) {
      return true;
    }
  }
  return false;
}

/**
 * Extract all GitHub/GitLab references from terminal text.
 * Returns references ordered from most recent (bottom of screen) to oldest, deduplicated.
 */
export function extractReferences(
  input: string,
  repoContext: Partial<RepoContext> | null = null
): ForgeRef[] {
  const text = stripAnsi(input);
  const lines = text.split(/\r?\n/);
  const found: ForgeRef[] = [];

  const defaultPlatform: Platform = repoContext?.platform || "github";
  const defaultHost = repoContext?.host || (defaultPlatform === "gitlab" ? "gitlab.com" : "github.com");
  const defaultRepo = repoContext?.repo || null;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const hasHash = line.includes("#");
    const hasBang = line.includes("!");
    const hasProto = line.includes("://");
    if (!hasHash && !hasBang && !hasProto) continue;

    const occupied: Array<[number, number]> = [];
    const overlaps = (start: number, end: number): boolean =>
      occupied.some(([s, e]) => Math.max(s, start) < Math.min(e, end));

    let m: RegExpExecArray | null;

    // 1. Full URLs
    if (hasProto) {
      URL_RE.lastIndex = 0;
      while ((m = URL_RE.exec(line)) !== null) {
        const parsed = parseForgeUrl(m[0]);
        if (parsed) {
          occupied.push([m.index, m.index + m[0].length]);
          found.push({
            ...parsed,
            line: lineIdx + 1,
            context: line.trim().slice(0, 90),
            source: "url",
          });
        }
      }
    }

    if (!hasHash && !hasBang) continue;

    // 2. Cross-repo shorthand: owner/repo#123 or group/sub/repo!45
    if (line.includes("/")) {
      CROSS_RE.lastIndex = 0;
      while ((m = CROSS_RE.exec(line)) !== null) {
        const fullStart = m.index + (m[0].length - (m[1].length + 1 + m[3].length));
        const fullEnd = fullStart + m[1].length + 1 + m[3].length;
        if (overlaps(fullStart, fullEnd)) continue;

        const repo = m[1];
        const sigil = m[2];
        const number = Number(m[3]);
        if (number <= 0) continue;

        if (SOURCE_EXT_RE.test(repo)) {
          continue;
        }

        const isSubgroup = repo.split("/").length > 2;
        const platform: Platform = sigil === "!" || isSubgroup ? "gitlab" : defaultPlatform;
        const host = platform === defaultPlatform ? defaultHost : (platform === "gitlab" ? "gitlab.com" : "github.com");
        const kind: RefKind = sigil === "!" ? "mr" : (platform === "gitlab" ? "issue" : "auto");

        occupied.push([fullStart, fullEnd]);
        found.push({
          raw: `${repo}${sigil}${number}`,
          platform,
          host,
          repo,
          kind,
          number,
          line: lineIdx + 1,
          context: line.trim().slice(0, 90),
          source: "cross-repo",
          key: `${platform}:${host}/${repo}:${kind}:${number}`,
        });
      }
    }

    // 3. Local shorthand: #123 or !45
    LOCAL_RE.lastIndex = 0;
    while ((m = LOCAL_RE.exec(line)) !== null) {
      const sigilOffset = m[0].indexOf(m[1]);
      const start = m.index + sigilOffset;
      const end = start + 1 + m[2].length;
      if (overlaps(start, end)) continue;

      const sigil = m[1];
      const digits = m[2];
      const number = Number(digits);
      if (number <= 0) continue;
      if (sigil === "#" && isLikelyHexColor(line, start, digits)) continue;

      if (sigil === "!" && defaultPlatform !== "gitlab" && !repoContext?.allowGitlabBang) {
        continue;
      }

      const platform: Platform = sigil === "!" ? "gitlab" : defaultPlatform;
      const host = defaultHost;
      const kind: RefKind = sigil === "!" ? "mr" : (platform === "gitlab" ? "issue" : "auto");

      occupied.push([start, end]);
      found.push({
        raw: `${sigil}${number}`,
        platform,
        host,
        repo: defaultRepo,
        kind,
        number,
        line: lineIdx + 1,
        context: line.trim().slice(0, 90),
        source: "shorthand",
        key: `${platform}:${host}/${defaultRepo || "_local"}:${kind}:${number}`,
      });
    }
  }

  const byKey = new Map<string, ForgeRef>();
  const deduped: ForgeRef[] = [];
  for (let i = found.length - 1; i >= 0; i--) {
    const item = found[i];
    const hostRepo = `${item.host}/${item.repo || "_local"}`.toLowerCase();
    // On GitHub, issues and PRs share one number namespace (#N), so merge shorthand + URL.
    // On GitLab, issues (#N) and MRs (!N) are separate namespaces.
    const dkey = item.platform === "github"
      ? `github:${hostRepo}:${item.number}`
      : `${item.platform}:${hostRepo}:${item.kind}:${item.number}`;

    const existing = byKey.get(dkey);
    if (existing) {
      if (existing.kind === "auto" && item.kind !== "auto") {
        existing.kind = item.kind;
        existing.key = item.key;
      }
      if (!existing.url && item.url) {
        existing.url = item.url;
      }
      continue;
    }

    byKey.set(dkey, item);
    deduped.push(item);
  }
  return deduped;
}

/**
 * Parse a single user selection or explicit CLI target string (e.g. "#123", "!45", "123", URL).
 */
export function parseSingleTarget(
  input: string | null | undefined,
  repoContext: Partial<RepoContext> | null = null
): ForgeRef | null {
  const trimmed = stripAnsi(input || "").trim();
  if (!trimmed) return null;

  if (/^\d{1,6}$/.test(trimmed)) {
    const number = Number(trimmed);
    if (number <= 0) return null;
    const platform: Platform = repoContext?.platform || "github";
    const host = repoContext?.host || (platform === "gitlab" ? "gitlab.com" : "github.com");
    const repo = repoContext?.repo || null;
    const kind: RefKind = platform === "gitlab" ? "issue" : "auto";
    return {
      raw: `#${number}`,
      platform,
      host,
      repo,
      kind,
      number,
      source: "bare-number",
      key: `${platform}:${host}/${repo || "_local"}:${kind}:${number}`,
    };
  }

  const asUrl = parseForgeUrl(trimmed);
  if (asUrl) return asUrl;

  const refs = extractReferences(trimmed, {
    ...(repoContext || {}),
    allowGitlabBang: true,
  });
  return refs[0] || null;
}
