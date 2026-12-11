import { spawn } from "node:child_process";
import { fetchForgeDiff, fetchForgeItem, fetchMyForgeItems } from "./forge.ts";
import { renderDiffLines, renderItemLines } from "./render.ts";
import { focusRexBlock } from "./rex.ts";
import type { ForgeItem, MyForgeItem, RepoContext } from "./types.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const REVERSE = "\x1b[7m";
const BG_BAR = "\x1b[48;5;236m\x1b[38;5;252m";
const FG_RED = "\x1b[31m";
const FG_GREEN = "\x1b[32m";
const FG_YELLOW = "\x1b[33m";
const FG_MAGENTA = "\x1b[35m";
const FG_CYAN = "\x1b[36m";
const FG_GRAY = "\x1b[90m";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

type FilterTab = "all" | "assigned" | "created" | "pr" | "issue";

const TABS: Array<{ id: FilterTab; key: string; label: string }> = [
  { id: "all", key: "1", label: "All" },
  { id: "assigned", key: "2", label: "Assigned" },
  { id: "created", key: "3", label: "Created" },
  { id: "pr", key: "4", label: "PR/MR" },
  { id: "issue", key: "5", label: "Issues" },
];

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

function truncatePlain(str: string, maxCols: number): string {
  if (maxCols <= 3) return str.slice(0, Math.max(0, maxCols));
  let w = 0;
  let out = "";
  let cut = "";
  for (const ch of str.replace(/\s+/g, " ").trim()) {
    const cw = visibleWidth(ch);
    if (w + cw <= maxCols - 3) cut += ch;
    if (w + cw > maxCols) return cut + "...";
    out += ch;
    w += cw;
  }
  return out;
}

function padRightAnsi(str: string, targetCols: number): string {
  const w = visibleWidth(str);
  if (w >= targetCols) return str;
  return str + " ".repeat(targetCols - w);
}

function clipAnsi(str: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  let w = 0;
  let out = "";
  let i = 0;
  while (i < str.length) {
    if (str[i] === "\x1b" && str[i + 1] === "[") {
      const end = str.indexOf("m", i);
      if (end !== -1) {
        out += str.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    const cp = str.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    const cw = visibleWidth(ch);
    if (w + cw > maxCols) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  return out + RESET;
}

function formatAge(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const mins = Math.floor((Date.now() - d.getTime()) / 60000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d`;
  return d.toISOString().slice(0, 10);
}

function openInBrowser(url: string): void {
  if (!url) return;
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(cmd, args, { stdio: "ignore", detached: true });
  child.unref();
}

function copyToClipboard(text: string): void {
  if (!text) return;
  let cmd: string;
  let args: string[];
  if (process.platform === "darwin") {
    cmd = "pbcopy";
    args = [];
  } else if (process.platform === "win32") {
    cmd = "clip";
    args = [];
  } else if (process.env.WAYLAND_DISPLAY) {
    cmd = "wl-copy";
    args = [];
  } else {
    cmd = "xclip";
    args = ["-selection", "clipboard"];
  }
  const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"] });
  child.on("error", () => {});
  child.stdin.write(text);
  child.stdin.end();
}

export interface MineTuiOptions {
  repoContext: RepoContext;
  cwd: string;
  returnBlockId?: string;
  sessionId?: string;
}

export async function runMineTui({ repoContext, cwd, returnBlockId, sessionId }: MineTuiOptions): Promise<void> {
  const isTty = Boolean(process.stdout.isTTY && process.stdin.isTTY);

  let viewerLogin = "me";
  let allItems: MyForgeItem[] = [];
  let listLoading = true;
  let listError: string | null = null;
  let includeClosed = false;

  let activeTab: FilterTab = "all";
  let searchMode = false;
  let searchQuery = "";
  let selectedIdx = 0;
  let listScroll = 0;

  let focusPane: "list" | "detail" = "list";
  let detailMode: "detail" | "diff" = "detail";
  let detailLoading = false;
  let detailError: string | null = null;
  let detailItem: ForgeItem | null = null;
  let detailLines: string[] = [];
  let detailScroll = 0;
  let detailKeyLoaded: string | null = null;

  let statusMessage = "";
  let spinnerIdx = 0;
  let spinnerStartedAt = Date.now();
  let spinnerTimer: ReturnType<typeof setInterval> | null = null;
  let previewDebounce: ReturnType<typeof setTimeout> | null = null;
  let detailSeq = 0;
  let listSeq = 0;

  const getSize = () => ({
    cols: process.stdout.columns || 100,
    rows: process.stdout.rows || 28,
  });

  const isWide = (): boolean => getSize().cols >= 100;

  const filteredItems = (): MyForgeItem[] => {
    const q = searchQuery.trim().toLowerCase();
    return allItems.filter((item) => {
      if (activeTab === "assigned" && !item.relations.includes("assigned")) return false;
      if (activeTab === "created" && !item.relations.includes("created")) return false;
      if (activeTab === "pr" && item.ref.kind !== "pr" && item.ref.kind !== "mr") return false;
      if (activeTab === "issue" && item.ref.kind !== "issue") return false;
      if (q) {
        const hay = `${item.ref.number} ${item.title} ${item.labels.join(" ")} ${item.relations.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  };

  const currentSelection = (): MyForgeItem | null => {
    const items = filteredItems();
    if (items.length === 0) return null;
    if (selectedIdx >= items.length) selectedIdx = items.length - 1;
    if (selectedIdx < 0) selectedIdx = 0;
    return items[selectedIdx];
  };

  const syncSpinner = (): void => {
    const active = listLoading || detailLoading;
    if (active && !spinnerTimer && isTty) {
      spinnerStartedAt = Date.now();
      spinnerIdx = 0;
      spinnerTimer = setInterval(() => {
        spinnerIdx = (spinnerIdx + 1) % SPINNER_FRAMES.length;
        draw();
      }, 80);
    } else if (!active && spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
  };

  const getDetailWidth = (): number => {
    const { cols } = getSize();
    if (!isWide()) return Math.max(36, cols);
    const leftW = Math.max(34, Math.min(48, Math.floor(cols * 0.38)));
    return Math.max(40, cols - leftW - 3);
  };

  const renderStateDot = (state: string): string => {
    const s = state.toLowerCase();
    if (s === "open") return `${FG_GREEN}●${RESET}`;
    if (s === "merged") return `${FG_MAGENTA}●${RESET}`;
    if (s === "closed") return `${FG_RED}●${RESET}`;
    return `${FG_GRAY}●${RESET}`;
  };

  const buildListColumn = (width: number, height: number): string[] => {
    const out: string[] = [];
    if (listLoading) {
      const frame = SPINNER_FRAMES[spinnerIdx % SPINNER_FRAMES.length];
      const elapsed = ((Date.now() - spinnerStartedAt) / 1000).toFixed(1);
      out.push("");
      out.push(`  ${FG_CYAN}${BOLD}${frame}${RESET} ${FG_CYAN}Loading your items...${RESET} ${DIM}(${elapsed}s)${RESET}`);
      return out;
    }
    if (listError) {
      out.push("");
      out.push(`  ${FG_RED}${BOLD}Failed to load list${RESET}`);
      out.push(`  ${truncatePlain(listError, width - 3)}`);
      return out;
    }

    const items = filteredItems();
    if (items.length === 0) {
      out.push("");
      out.push(`  ${DIM}No matching items${RESET}`);
      if (!includeClosed) {
        out.push(`  ${DIM}Press [a] to include closed${RESET}`);
      }
      return out;
    }

    if (selectedIdx >= items.length) selectedIdx = items.length - 1;
    if (selectedIdx < 0) selectedIdx = 0;

    const rowsPerItem = 2;
    const visibleSlots = Math.max(1, Math.floor(height / rowsPerItem));
    if (selectedIdx < listScroll) listScroll = selectedIdx;
    if (selectedIdx >= listScroll + visibleSlots) listScroll = selectedIdx - visibleSlots + 1;

    const slice = items.slice(listScroll, listScroll + visibleSlots);
    slice.forEach((item, offset) => {
      const idx = listScroll + offset;
      const isSelected = idx === selectedIdx;
      const sigil = item.ref.platform === "gitlab" && item.ref.kind === "mr" ? "!" : "#";
      const kind = item.ref.kind === "pr" ? "PR" : item.ref.kind === "mr" ? "MR" : "Issue";
      const rel = item.relations.join(",");
      const age = formatAge(item.updatedAt);
      const titleMax = Math.max(12, width - 5);
      const titleText = truncatePlain(item.title, titleMax);
      const metaText = truncatePlain(
        `${kind} ${sigil}${item.ref.number} · ${item.state} · ${rel}${age ? ` · ${age}` : ""}`,
        Math.max(12, width - 4)
      );

      if (isSelected) {
        const marker = focusPane === "list" ? "▸" : "▪";
        const row1 = padRightAnsi(` ${marker} ${titleText}`, width);
        const row2 = padRightAnsi(`   ${metaText}`, width);
        const style = focusPane === "list" ? `${REVERSE}${BOLD}` : `${REVERSE}`;
        out.push(`${style}${clipAnsi(row1, width)}${RESET}`);
        out.push(`${style}${clipAnsi(row2, width)}${RESET}`);
      } else {
        out.push(` ${renderStateDot(item.state)} ${titleText}`);
        out.push(`   ${DIM}${metaText}${RESET}`);
      }
    });
    return out;
  };

  const buildDetailColumn = (width: number, height: number): string[] => {
    const sel = currentSelection();
    if (!sel) {
      return ["", `  ${DIM}Select an item to preview${RESET}`];
    }
    if (detailLoading) {
      const frame = SPINNER_FRAMES[spinnerIdx % SPINNER_FRAMES.length];
      const elapsed = ((Date.now() - spinnerStartedAt) / 1000).toFixed(1);
      const sigil = sel.ref.platform === "gitlab" && sel.ref.kind === "mr" ? "!" : "#";
      return [
        "",
        `  ${FG_CYAN}${BOLD}${frame}${RESET} ${FG_CYAN}Loading ${sel.ref.repo}${sigil}${sel.ref.number}...${RESET} ${DIM}(${elapsed}s)${RESET}`,
      ];
    }
    if (detailError) {
      return ["", `  ${FG_RED}${BOLD}Failed to load detail${RESET}`, `  ${truncatePlain(detailError, width - 3)}`];
    }
    const maxScroll = Math.max(0, detailLines.length - height);
    if (detailScroll > maxScroll) detailScroll = maxScroll;
    if (detailScroll < 0) detailScroll = 0;
    return detailLines.slice(detailScroll, detailScroll + height);
  };

  const draw = (): void => {
    if (!isTty) return;
    const { cols, rows } = getSize();
    const wide = isWide();
    const bodyHeight = Math.max(1, rows - 3);

    // Header row 1: repo + tabs
    const tabParts = TABS.map((t) => {
      const count =
        t.id === "all"
          ? allItems.length
          : allItems.filter((it) =>
              t.id === "assigned"
                ? it.relations.includes("assigned")
                : t.id === "created"
                  ? it.relations.includes("created")
                  : t.id === "pr"
                    ? it.ref.kind === "pr" || it.ref.kind === "mr"
                    : it.ref.kind === "issue"
            ).length;
      const label = `[${t.key}] ${t.label}(${count})`;
      return t.id === activeTab ? `${BOLD}${FG_CYAN}${label}${RESET}` : `${DIM}${label}${RESET}`;
    });
    const scopeTag = includeClosed ? `${FG_YELLOW}[All States]${RESET}` : `${FG_GREEN}[Open]${RESET}`;
    const headerLeft = `${BOLD}${repoContext.repo}${RESET} ${DIM}@${viewerLogin}${RESET}  ${scopeTag}`;
    const headerLine = clipAnsi(`${headerLeft}   ${tabParts.join("  ")}`, cols);

    // Row 2: search bar or separator
    const row2 = searchMode
      ? `${FG_CYAN}/${RESET} ${searchQuery}${REVERSE} ${RESET}`
      : searchQuery
        ? `${DIM}Filter: "${searchQuery}" ([/] edit, [Esc] clear)${RESET}`
        : `${DIM}${"─".repeat(Math.max(1, cols))}${RESET}`;

    let buf = "\x1b[H\x1b[2J";
    buf += headerLine + "\x1b[K\n";
    buf += clipAnsi(row2, cols) + "\x1b[K\n";

    if (wide) {
      const leftW = Math.max(34, Math.min(48, Math.floor(cols * 0.38)));
      const rightW = Math.max(20, cols - leftW - 3);
      const leftLines = buildListColumn(leftW, bodyHeight);
      const rightLines = buildDetailColumn(rightW, bodyHeight);
      const divColor = focusPane === "detail" ? FG_CYAN : FG_GRAY;

      for (let i = 0; i < bodyHeight; i++) {
        const l = padRightAnsi(clipAnsi(leftLines[i] ?? "", leftW), leftW);
        const r = clipAnsi(rightLines[i] ?? "", rightW);
        buf += `${l} ${divColor}│${RESET} ${r}\x1b[K\n`;
      }
    } else if (focusPane === "detail") {
      const rightLines = buildDetailColumn(cols, bodyHeight);
      for (let i = 0; i < bodyHeight; i++) {
        buf += clipAnsi(rightLines[i] ?? "", cols) + "\x1b[K\n";
      }
    } else {
      const leftLines = buildListColumn(cols, bodyHeight);
      for (let i = 0; i < bodyHeight; i++) {
        buf += clipAnsi(leftLines[i] ?? "", cols) + "\x1b[K\n";
      }
    }

    // Bottom status bar
    const sel = currentSelection();
    const diffHint = sel && (sel.ref.kind === "pr" || sel.ref.kind === "mr")
      ? (detailMode === "diff" ? " [d] Detail" : " [d] Diff")
      : "";
    const navHint = focusPane === "detail"
      ? `[j/k] Scroll  [h/Esc] List${diffHint}  [o] Open  [c] Copy  [r] Refresh  [q] Quit`
      : `[j/k] Move  [Enter/l] Detail  [1-5] Filter  [/] Search  [a] Closed  [o] Open  [r] Refresh  [q] Quit`;
    const barText = statusMessage ? ` ${statusMessage}` : ` ${navHint}`;
    const paddedBar = truncatePlain(barText, cols).padEnd(cols, " ");
    buf += `\x1b[${rows};1H${BG_BAR}${paddedBar}${RESET}`;
    process.stdout.write(buf);
  };

  const loadDetailForSelection = async (forceRefresh = false): Promise<void> => {
    const sel = currentSelection();
    if (!sel) {
      detailItem = null;
      detailLines = [];
      detailKeyLoaded = null;
      detailLoading = false;
      syncSpinner();
      draw();
      return;
    }
    if (!forceRefresh && detailKeyLoaded === sel.ref.key && detailItem && detailMode === "detail") {
      return;
    }

    const seq = ++detailSeq;
    detailLoading = true;
    detailError = null;
    detailMode = "detail";
    detailScroll = 0;
    syncSpinner();
    draw();

    const res = await fetchForgeItem(sel.ref, { cwd, forceRefresh });
    if (seq !== detailSeq) return;
    detailLoading = false;
    syncSpinner();
    if (!res.ok) {
      detailItem = null;
      detailLines = [];
      detailError = res.error;
      detailKeyLoaded = null;
      draw();
      return;
    }
    detailItem = res.item;
    detailKeyLoaded = sel.ref.key;
    detailLines = renderItemLines(detailItem, getDetailWidth());
    draw();
  };

  const schedulePreviewLoad = (): void => {
    if (!isWide()) return;
    if (previewDebounce) clearTimeout(previewDebounce);
    previewDebounce = setTimeout(() => {
      previewDebounce = null;
      void loadDetailForSelection(false);
    }, 120);
  };

  const loadList = async (): Promise<void> => {
    const seq = ++listSeq;
    listLoading = true;
    listError = null;
    syncSpinner();
    draw();

    const res = await fetchMyForgeItems(repoContext, { cwd, includeClosed });
    if (seq !== listSeq) return;
    listLoading = false;
    syncSpinner();
    if (!res.ok) {
      listError = res.error;
      allItems = [];
      draw();
      return;
    }
    viewerLogin = res.item.viewer;
    allItems = res.item.items;
    selectedIdx = 0;
    listScroll = 0;
    draw();
    if (isWide() && filteredItems().length > 0) {
      void loadDetailForSelection(false);
    }
  };

  const toggleDiff = async (): Promise<void> => {
    if (!detailItem || (detailItem.kind !== "pr" && detailItem.kind !== "mr")) return;
    if (detailMode === "diff") {
      detailMode = "detail";
      detailScroll = 0;
      detailLines = renderItemLines(detailItem, getDetailWidth());
      draw();
      return;
    }
    const seq = ++detailSeq;
    detailLoading = true;
    syncSpinner();
    draw();
    const res = await fetchForgeDiff(detailItem, { cwd });
    if (seq !== detailSeq) return;
    detailLoading = false;
    syncSpinner();
    if (!res.ok) {
      statusMessage = `Diff failed: ${res.error.split("\n")[0]}`;
      draw();
      return;
    }
    detailMode = "diff";
    detailScroll = 0;
    detailLines = renderDiffLines(res.diff, getDetailWidth());
    draw();
  };

  if (!isTty) {
    const res = await fetchMyForgeItems(repoContext, { cwd, includeClosed });
    if (!res.ok) {
      console.error(res.error);
      process.exit(1);
    }
    console.log(JSON.stringify(res.item, null, 2));
    return;
  }

  const shortRepo = repoContext.repo.split("/").pop() || repoContext.repo;
  const terminalTitle = `Mine · ${shortRepo}`.replace(/[\x00-\x1f\x7f]/g, "");
  process.stdout.write(`\x1b[?1049h\x1b[?25l\x1b]0;${terminalTitle}\x07`);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  const cleanup = (): void => {
    if (spinnerTimer) clearInterval(spinnerTimer);
    if (previewDebounce) clearTimeout(previewDebounce);
    process.stdout.write("\x1b[?25h\x1b[?1049l");
    try {
      process.stdin.setRawMode(false);
    } catch {
      // ignore
    }
  };

  const exitTui = (code = 0, restoreFocus = true): void => {
    cleanup();
    if (restoreFocus && returnBlockId) {
      focusRexBlock(sessionId, returnBlockId);
    }
    process.exit(code);
  };

  process.on("SIGINT", () => exitTui(0, true));
  process.on("SIGTERM", () => exitTui(0, false));

  process.stdout.on("resize", () => {
    if (detailItem) {
      if (detailMode === "detail") {
        detailLines = renderItemLines(detailItem, getDetailWidth());
      }
    }
    draw();
  });

  process.stdin.on("data", (key: string) => {
    statusMessage = "";
    if (key === "\u0003") {
      exitTui(0);
      return;
    }

    if (searchMode) {
      if (key === "\u001b") {
        searchMode = false;
        searchQuery = "";
        selectedIdx = 0;
        listScroll = 0;
        draw();
        schedulePreviewLoad();
      } else if (key === "\r" || key === "\n") {
        searchMode = false;
        draw();
        schedulePreviewLoad();
      } else if (key === "\x7f" || key === "\b") {
        searchQuery = searchQuery.slice(0, -1);
        selectedIdx = 0;
        listScroll = 0;
        draw();
        schedulePreviewLoad();
      } else if (key.length === 1 && key >= " ") {
        searchQuery += key;
        selectedIdx = 0;
        listScroll = 0;
        draw();
        schedulePreviewLoad();
      }
      return;
    }

    if (key === "q") {
      exitTui(0);
      return;
    }

    if (key === "\u001b") {
      if (focusPane === "detail") {
        focusPane = "list";
        draw();
      } else if (searchQuery) {
        searchQuery = "";
        selectedIdx = 0;
        listScroll = 0;
        draw();
        schedulePreviewLoad();
      } else {
        exitTui(0);
      }
      return;
    }

    // Tab switching 1..5
    const tabMatch = TABS.find((t) => t.key === key);
    if (tabMatch) {
      activeTab = tabMatch.id;
      selectedIdx = 0;
      listScroll = 0;
      focusPane = "list";
      draw();
      schedulePreviewLoad();
      return;
    }

    if (key === "/") {
      searchMode = true;
      focusPane = "list";
      draw();
      return;
    }

    if (key === "a") {
      includeClosed = !includeClosed;
      focusPane = "list";
      void loadList();
      return;
    }

    if (key === "o") {
      const url = detailItem?.url || currentSelection()?.ref.url;
      if (url) {
        openInBrowser(url);
        statusMessage = `Opened ${url}`;
        draw();
      }
      return;
    }

    if (key === "c") {
      const url = detailItem?.url || currentSelection()?.ref.url;
      if (url) {
        copyToClipboard(url);
        statusMessage = `Copied ${url}`;
        draw();
      }
      return;
    }

    if (key === "r") {
      if (focusPane === "detail") {
        void loadDetailForSelection(true);
      } else {
        void loadList();
      }
      return;
    }

    if (key === "d") {
      if (detailItem && (detailItem.kind === "pr" || detailItem.kind === "mr")) {
        focusPane = "detail";
        void toggleDiff();
      }
      return;
    }

    if (key === "\t") {
      focusPane = focusPane === "list" ? "detail" : "list";
      if (focusPane === "detail") {
        void loadDetailForSelection(false);
      } else {
        draw();
      }
      return;
    }

    if (focusPane === "list") {
      const items = filteredItems();
      if (key === "j" || key === "\x1b[B" || key === "\u000e") {
        if (items.length > 0) {
          selectedIdx = Math.min(items.length - 1, selectedIdx + 1);
          draw();
          schedulePreviewLoad();
        }
      } else if (key === "k" || key === "\x1b[A" || key === "\u0010") {
        if (items.length > 0) {
          selectedIdx = Math.max(0, selectedIdx - 1);
          draw();
          schedulePreviewLoad();
        }
      } else if (key === "\r" || key === "\n" || key === "l" || key === "\x1b[C") {
        if (currentSelection()) {
          focusPane = "detail";
          draw();
          void loadDetailForSelection(false);
        }
      }
    } else {
      const page = Math.max(1, getSize().rows - 6);
      if (key === "j" || key === "\x1b[B" || key === "\u000e") {
        detailScroll += 1;
        draw();
      } else if (key === "k" || key === "\x1b[A" || key === "\u0010") {
        detailScroll -= 1;
        draw();
      } else if (key === " " || key === "\u0006" || key === "\x1b[6~") {
        detailScroll += page;
        draw();
      } else if (key === "b" || key === "\u0015" || key === "\x1b[5~") {
        detailScroll -= page;
        draw();
      } else if (key === "g") {
        detailScroll = 0;
        draw();
      } else if (key === "G") {
        detailScroll = detailLines.length;
        draw();
      } else if (key === "h" || key === "\x1b[D" || key === "\x7f" || key === "\b") {
        focusPane = "list";
        draw();
      }
    }
  });

  await loadList();
}
