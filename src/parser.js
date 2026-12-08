/**
 * Parse GitHub and GitLab issue / PR / MR references from terminal text or URLs.
 *
 * Supported formats:
 * - GitHub URLs:
 *     https://github.com/owner/repo/issues/123
 *     https://github.com/owner/repo/pull/123
 *     https://ghe.example.com/owner/repo/pull/123/files#diff-...
 * - GitLab URLs (supports nested subgroups):
 *     https://gitlab.com/group/sub/repo/-/issues/123
 *     https://gitlab.com/group/sub/repo/-/merge_requests/45
 *     https://gitlab.internal.com/group/repo/issues/123
 * - Cross-repo shorthand:
 *     owner/repo#123
 *     group/subgroup/repo#123
 *     group/subgroup/repo!45
 * - Local repo shorthand:
 *     #123 (GitHub issue/PR or GitLab issue)
 *     !45  (GitLab MR)
 *     GH-123 / PR-123 / MR-45
 */

const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

export function stripAnsi(text) {
  return String(text || "").replace(ANSI_RE, "");
}

/**
 * Normalize a single URL into a structured reference, or null if not an issue/PR/MR URL.
 */
export function parseForgeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let cleaned = rawUrl.trim().replace(/[),.;:'"`\]>]+$/, "");
  let url;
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
    const kind = section === "merge_requests" ? "mr" : "issue";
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
    const kind = section === "pull" ? "pr" : "issue";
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

  // Older GitLab URL without /-/: /<group...>/<project>/(merge_requests)/<num>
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

function isLikelyHexColor(line, hashIndex, digits) {
  // Reject 3, 6, 8 digit hex-like tokens preceded by css/color indicators or followed by hex letters
  const after = line.slice(hashIndex + 1 + digits.length);
  if (/^[a-fA-F0-9]/.test(after)) return true;
  // Exact 6-digit number right after color/bg/fg/css colon like "color: #123456"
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
export function extractReferences(input, repoContext = null) {
  const text = stripAnsi(input);
  const lines = text.split(/\r?\n/);
  const found = [];

  const defaultPlatform = repoContext?.platform || "github";
  const defaultHost = repoContext?.host || (defaultPlatform === "gitlab" ? "gitlab.com" : "github.com");
  const defaultRepo = repoContext?.repo || null;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const occupied = [];

    const overlaps = (start, end) =>
      occupied.some(([s, e]) => Math.max(s, start) < Math.min(e, end));

    // 1. Full URLs
    const urlRe = /https?:\/\/[^\s<>"'`)\]]+/g;
    let m;
    while ((m = urlRe.exec(line)) !== null) {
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

    // 2. Cross-repo shorthand: owner/repo#123 or group/sub/repo!45
    const crossRe = /(?:^|[\s([{"'`])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)([#!])(\d{1,6})(?=$|[\s.,;:!?)\]}"'`/])/g;
    while ((m = crossRe.exec(line)) !== null) {
      const fullStart = m.index + (m[0].length - (m[1].length + 1 + m[3].length));
      const fullEnd = fullStart + m[1].length + 1 + m[3].length;
      if (overlaps(fullStart, fullEnd)) continue;

      const repo = m[1];
      const sigil = m[2];
      const number = Number(m[3]);
      if (number <= 0) continue;

      // Avoid matching URL paths or file paths like foo/bar.js#12
      if (/\.(?:js|ts|jsx|tsx|py|go|rs|rb|java|c|cpp|h|md|json|yaml|yml|toml|lua|sh|css|html)$/i.test(repo)) {
        continue;
      }

      const isSubgroup = repo.split("/").length > 2;
      const platform = sigil === "!" || isSubgroup ? "gitlab" : defaultPlatform;
      const host = platform === defaultPlatform ? defaultHost : (platform === "gitlab" ? "gitlab.com" : "github.com");
      const kind = sigil === "!" ? "mr" : (platform === "gitlab" ? "issue" : "auto");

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

    // 3. Local shorthand: #123 or !45
    const localRe = /(?:^|[\s([{"'`:/,])([#!])(\d{1,6})(?=$|[\s.,;:!?)\]}"'`/])/g;
    while ((m = localRe.exec(line)) !== null) {
      const sigilOffset = m[0].indexOf(m[1]);
      const start = m.index + sigilOffset;
      const end = start + 1 + m[2].length;
      if (overlaps(start, end)) continue;

      const sigil = m[1];
      const digits = m[2];
      const number = Number(digits);
      if (number <= 0) continue;
      if (sigil === "#" && isLikelyHexColor(line, start, digits)) continue;

      // Skip standalone "!1" history expansion noise if not in a gitlab repo unless explicitly selected
      if (sigil === "!" && defaultPlatform !== "gitlab" && !repoContext?.allowGitlabBang) {
        continue;
      }

      const platform = sigil === "!" ? "gitlab" : defaultPlatform;
      const host = defaultHost;
      const kind = sigil === "!" ? "mr" : (platform === "gitlab" ? "issue" : "auto");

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

  // Deduplicate keeping the most recent occurrence (bottom of screen first)
  const seen = new Set();
  const deduped = [];
  for (let i = found.length - 1; i >= 0; i--) {
    const item = found[i];
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    deduped.push(item);
  }
  return deduped;
}

/**
 * Parse a single user selection or explicit CLI target string (e.g. "#123", "!45", "123", URL).
 */
export function parseSingleTarget(input, repoContext = null) {
  const trimmed = stripAnsi(input || "").trim();
  if (!trimmed) return null;

  // Bare number like "123" when explicitly passed to CLI
  if (/^\d{1,6}$/.test(trimmed)) {
    const number = Number(trimmed);
    if (number <= 0) return null;
    const platform = repoContext?.platform || "github";
    const host = repoContext?.host || (platform === "gitlab" ? "gitlab.com" : "github.com");
    const repo = repoContext?.repo || null;
    const kind = platform === "gitlab" ? "issue" : "auto";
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

  // Direct URL
  const asUrl = parseForgeUrl(trimmed);
  if (asUrl) return asUrl;

  // Extract from selection snippet (allow !123 even outside gitlab detection)
  const refs = extractReferences(trimmed, {
    ...(repoContext || {}),
    allowGitlabBang: true,
  });
  return refs[0] || null;
}
