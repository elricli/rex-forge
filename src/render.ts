import type { ForgeItem } from "./types.ts";

// Zero-dependency ANSI terminal renderer for GitHub/GitLab Issue, PR, MR, and Diff.

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const ITALIC = "\x1b[3m";
const UNDERLINE = "\x1b[4m";

const FG = {
  black: "\x1b[30m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
  gray: "\x1b[90m",
} as const;

const BG = {
  green: "\x1b[42m",
  red: "\x1b[41m",
  magenta: "\x1b[45m",
  gray: "\x1b[100m",
  yellow: "\x1b[43m",
  blue: "\x1b[44m",
} as const;

function visibleWidth(str: string): number {
  const plain = str.replace(/\x1b\[[0-9;]*m/g, "");
  let w = 0;
  for (const ch of plain) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0x1f300 && code <= 0x1f9ff)
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

function wrapPlainLine(line: string, width: number): string[] {
  if (width <= 8) return [line];
  if (visibleWidth(line) <= width) return [line];
  const out: string[] = [];
  let cur = "";
  let curW = 0;
  for (const ch of line) {
    const cw = visibleWidth(ch);
    if (curW + cw > width && cur.length > 0) {
      out.push(cur);
      cur = ch;
      curW = cw;
    } else {
      cur += ch;
      curW += cw;
    }
  }
  if (cur.length > 0) out.push(cur);
  return out.length ? out : [""];
}

function formatDate(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const diffMs = Date.now() - d.getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 60) return `${Math.max(1, mins)}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return d.toISOString().slice(0, 10);
}

function stateBadge(state: string): string {
  const s = String(state || "OPEN").toUpperCase();
  if (s === "OPEN" || s === "OPENED") return `${BG.green}${FG.black}${BOLD} OPEN ${RESET}`;
  if (s === "MERGED") return `${BG.magenta}${FG.white}${BOLD} MERGED ${RESET}`;
  if (s === "CLOSED") return `${BG.red}${FG.white}${BOLD} CLOSED ${RESET}`;
  if (s === "DRAFT") return `${BG.gray}${FG.white}${BOLD} DRAFT ${RESET}`;
  return `${BG.blue}${FG.white}${BOLD} ${s} ${RESET}`;
}

function renderInlineMarkdown(line: string): string {
  return line
    .replace(/`([^`]+)`/g, `${FG.cyan}$1${RESET}`)
    .replace(/\*\*([^*]+)\*\*/g, `${BOLD}$1${RESET}`)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, `${UNDERLINE}${FG.blue}$1${RESET} ${DIM}($2)${RESET}`);
}

function renderMarkdownBlock(md: string, width: number): string[] {
  if (!md || !md.trim()) {
    return [`${DIM}(No description provided)${RESET}`];
  }
  const rawLines = md.replace(/\r\n/g, "\n").split("\n");
  const lines: string[] = [];
  let inCode = false;

  for (const raw of rawLines) {
    if (raw.trim().startsWith("```")) {
      inCode = !inCode;
      lines.push(`${DIM}${"─".repeat(Math.min(width, 40))}${RESET}`);
      continue;
    }
    if (inCode) {
      for (const w of wrapPlainLine(raw, width - 2)) {
        lines.push(`  ${FG.cyan}${w}${RESET}`);
      }
      continue;
    }

    const heading = raw.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      lines.push("");
      lines.push(`${BOLD}${FG.yellow}${heading[2]}${RESET}`);
      continue;
    }

    if (raw.startsWith(">")) {
      const content = raw.replace(/^>\s?/, "");
      for (const w of wrapPlainLine(content, width - 3)) {
        lines.push(`${FG.gray}│ ${ITALIC}${renderInlineMarkdown(w)}${RESET}`);
      }
      continue;
    }

    const bullet = raw.match(/^(\s*[-*+]|\s*\d+\.)\s+(.*)$/);
    if (bullet) {
      const prefix = bullet[1].replace(/[-*+]/, "•");
      const wrapped = wrapPlainLine(bullet[2], width - prefix.length - 1);
      wrapped.forEach((w, idx) => {
        const pad = idx === 0 ? `${FG.cyan}${prefix}${RESET} ` : " ".repeat(prefix.length + 1);
        lines.push(`${pad}${renderInlineMarkdown(w)}`);
      });
      continue;
    }

    if (!raw.trim()) {
      lines.push("");
      continue;
    }

    for (const w of wrapPlainLine(raw, width)) {
      lines.push(renderInlineMarkdown(w));
    }
  }
  return lines;
}

export function renderItemLines(item: ForgeItem, width = 80): string[] {
  const safeW = Math.max(36, width - 2);
  const sep = `${DIM}${"─".repeat(safeW)}${RESET}`;
  const sigil = item.platform === "gitlab" && item.kind === "mr" ? "!" : "#";
  const kindLabel =
    item.kind === "pr" ? "Pull Request" : item.kind === "mr" ? "Merge Request" : "Issue";
  const platformLabel = item.platform === "gitlab" ? "GitLab" : "GitHub";

  const lines: string[] = [];
  lines.push(
    `${stateBadge(item.state)} ${BOLD}${FG.cyan}${item.repo || item.host}${sigil}${item.number}${RESET} ${DIM}(${platformLabel} ${kindLabel})${RESET}`
  );
  lines.push("");

  for (const t of wrapPlainLine(item.title || "(untitled)", safeW)) {
    lines.push(`${BOLD}${t}${RESET}`);
  }
  lines.push("");

  const meta = [
    `${DIM}Author:${RESET} @${item.author}`,
    item.updatedAt ? `${DIM}Updated:${RESET} ${formatDate(item.updatedAt)}` : null,
  ].filter((x): x is string => Boolean(x));
  lines.push(meta.join("   "));

  if (item.branch) {
    lines.push(`${DIM}Branch:${RESET} ${FG.magenta}${item.branch}${RESET}`);
  }
  if (item.diffStat) {
    lines.push(`${DIM}Changes:${RESET} ${FG.green}${item.diffStat}${RESET}`);
  }
  if (item.reviewDecision) {
    lines.push(`${DIM}Review:${RESET} ${FG.yellow}${item.reviewDecision}${RESET}`);
  }
  if (item.assignees?.length) {
    lines.push(`${DIM}Assignees:${RESET} ${item.assignees.map((a) => `@${a}`).join(", ")}`);
  }
  if (item.labels?.length) {
    const chips = item.labels.map((l) => `${FG.cyan}[${l}]${RESET}`).join(" ");
    lines.push(`${DIM}Labels:${RESET} ${chips}`);
  }
  if (item.url) {
    lines.push(`${DIM}URL:${RESET} ${UNDERLINE}${FG.blue}${item.url}${RESET}`);
  }

  if (item.checks?.length) {
    const pass = item.checks.filter((c) => c.status === "pass").length;
    const fail = item.checks.filter((c) => c.status === "fail").length;
    const pending = item.checks.length - pass - fail;
    const summaryParts: string[] = [];
    if (pass) summaryParts.push(`${FG.green}✓ ${pass} passed${RESET}`);
    if (fail) summaryParts.push(`${FG.red}✗ ${fail} failed${RESET}`);
    if (pending) summaryParts.push(`${FG.yellow}○ ${pending} pending${RESET}`);
    lines.push(`${DIM}Actions / Checks:${RESET} ${summaryParts.join("  ")}`);
    for (const c of item.checks.slice(0, 12)) {
      if (c.status === "pass") {
        lines.push(`  ${FG.green}✓ ${c.name}${RESET} ${DIM}(${c.raw})${RESET}`);
      } else if (c.status === "fail") {
        lines.push(`  ${FG.red}✗ ${c.name}${RESET} ${DIM}(${c.raw})${RESET}`);
      } else {
        lines.push(`  ${FG.yellow}○ ${c.name}${RESET} ${DIM}(${c.raw})${RESET}`);
      }
    }
    if (item.checks.length > 12) {
      lines.push(`  ${DIM}... and ${item.checks.length - 12} more checks${RESET}`);
    }
  }

  lines.push(sep);
  lines.push(...renderMarkdownBlock(item.body, safeW));

  if (item.reviews?.length) {
    lines.push("");
    lines.push(sep);
    lines.push(`${BOLD}${FG.yellow}Reviews (${item.reviews.length})${RESET}`);
    for (const r of item.reviews.slice(-10)) {
      const stateColor =
        r.state === "APPROVED"
          ? FG.green
          : r.state === "CHANGES_REQUESTED"
            ? FG.red
            : FG.yellow;
      lines.push("");
      lines.push(
        `${BOLD}${FG.cyan}@${r.author}${RESET} ${stateColor}[${r.state}]${RESET} ${DIM}· ${formatDate(r.createdAt)}${RESET}`
      );
      if (r.body && r.body.trim()) {
        lines.push(...renderMarkdownBlock(r.body, safeW));
      }
    }
  }

  if (item.comments?.length) {
    lines.push("");
    lines.push(sep);
    lines.push(`${BOLD}${FG.yellow}Comments (${item.comments.length})${RESET}`);
    const recent = item.comments.slice(-15);
    for (const c of recent) {
      lines.push("");
      lines.push(
        `${BOLD}${FG.cyan}@${c.author}${RESET} ${DIM}· ${formatDate(c.createdAt)}${RESET}`
      );
      lines.push(...renderMarkdownBlock(c.body, safeW));
    }
  }

  return lines;
}

export function renderDiffLines(diffText: string, width = 80): string[] {
  const safeW = Math.max(36, width - 2);
  if (!diffText || !diffText.trim()) {
    return [`${DIM}(Empty diff)${RESET}`];
  }
  const out: string[] = [];
  for (const raw of diffText.replace(/\r\n/g, "\n").split("\n")) {
    let color = "";
    if (raw.startsWith("diff --git") || raw.startsWith("+++") || raw.startsWith("---")) {
      color = `${BOLD}${FG.yellow}`;
    } else if (raw.startsWith("@@")) {
      color = FG.cyan;
    } else if (raw.startsWith("+")) {
      color = FG.green;
    } else if (raw.startsWith("-")) {
      color = FG.red;
    }
    for (const w of wrapPlainLine(raw, safeW)) {
      out.push(color ? `${color}${w}${RESET}` : w);
    }
  }
  return out;
}
