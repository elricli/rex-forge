import fs from "node:fs";
import { spawn } from "node:child_process";
import { fetchForgeItem, fetchForgeDiff } from "./forge.ts";
import { renderItemLines, renderDiffLines } from "./render.ts";
import { focusRexBlock } from "./rex.ts";
import type { ForgeItem, ForgeRef, PaneState } from "./types.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const BG_BAR = "\x1b[48;5;236m\x1b[38;5;252m";
const FG_RED = "\x1b[31m";
const FG_CYAN = "\x1b[36m";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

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

export interface ViewerOptions {
  ref: ForgeRef;
  cwd?: string;
  stateFile?: string;
  returnBlockId?: string;
  sessionId?: string;
}

export async function runViewer({ ref, cwd, stateFile, returnBlockId, sessionId }: ViewerOptions): Promise<void> {
  let currentRef: ForgeRef = ref;
  let currentCwd = cwd || process.cwd();
  let currentReturnBlockId: string | null = returnBlockId || null;
  let currentSessionId: string | null = sessionId || null;
  let currentItem: ForgeItem | null = null;
  let mode: "detail" | "diff" = "detail";
  let lines: string[] = [];
  let scroll = 0;
  let statusMessage = "";
  let loading = true;
  let loadingLabel = "";
  let loadingStartedAt = 0;
  let spinnerIdx = 0;
  let spinnerTimer: ReturnType<typeof setInterval> | null = null;
  let loadSeq = 0;
  let errorText: string | null = null;

  const isTty = Boolean(process.stdout.isTTY && process.stdin.isTTY);

  const updateStatePid = (): void => {
    if (!stateFile) return;
    try {
      let existing: Partial<PaneState> = {};
      if (fs.existsSync(stateFile)) {
        existing = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Partial<PaneState>;
      }
      fs.writeFileSync(
        stateFile,
        JSON.stringify({ ...existing, pid: process.pid, ref: currentRef, cwd: currentCwd }, null, 2)
      );
    } catch {
      // Ignore state file errors
    }
  };

  const getSize = () => ({
    cols: process.stdout.columns || 80,
    rows: process.stdout.rows || 24,
  });

  const draw = (): void => {
    if (!isTty) return;
    const { cols, rows } = getSize();
    const bodyHeight = Math.max(1, rows - 2);
    const maxScroll = Math.max(0, lines.length - bodyHeight);
    if (scroll > maxScroll) scroll = maxScroll;
    if (scroll < 0) scroll = 0;

    let buf = "\x1b[H\x1b[2J";

    if (loading) {
      const frame = SPINNER_FRAMES[spinnerIdx % SPINNER_FRAMES.length];
      const elapsed = ((Date.now() - loadingStartedAt) / 1000).toFixed(1);
      const label = loadingLabel || `${currentRef.repo || currentRef.host}${currentRef.platform === "gitlab" && currentRef.kind === "mr" ? "!" : "#"}${currentRef.number}`;
      buf += `\n  ${FG_CYAN}${BOLD}${frame}${RESET} ${FG_CYAN}Loading ${label}...${RESET} ${DIM}(${elapsed}s)${RESET}\n`;
    } else if (errorText) {
      buf += `\n  ${FG_RED}${BOLD}Failed to load reference${RESET}\n\n`;
      for (const l of String(errorText).split("\n").slice(0, bodyHeight - 4)) {
        buf += `  ${l}\n`;
      }
    } else {
      const visible = lines.slice(scroll, scroll + bodyHeight);
      for (let i = 0; i < bodyHeight; i++) {
        buf += (visible[i] ?? "") + "\x1b[K\n";
      }
    }

    const pos = lines.length > 0 ? `${Math.min(scroll + bodyHeight, lines.length)}/${lines.length}` : "";
    const diffHint = currentItem && (currentItem.kind === "pr" || currentItem.kind === "mr")
      ? (mode === "diff" ? " [d] Detail" : " [d] Diff")
      : "";
    const barText = statusMessage
      ? ` ${statusMessage}`
      : ` [j/k] Scroll  [o] Browser  [c] Copy URL${diffHint}  [r] Refresh  [q] Quit   ${pos}`;
    const padded = barText.slice(0, cols).padEnd(cols, " ");
    buf += `\x1b[${rows};1H${BG_BAR}${padded}${RESET}`;
    process.stdout.write(buf);
  };

  const stopSpinner = (): void => {
    if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
  };

  const startSpinner = (label: string): void => {
    stopSpinner();
    loading = true;
    loadingLabel = label;
    loadingStartedAt = Date.now();
    spinnerIdx = 0;
    draw();
    if (isTty) {
      spinnerTimer = setInterval(() => {
        spinnerIdx = (spinnerIdx + 1) % SPINNER_FRAMES.length;
        draw();
      }, 80);
    }
  };

  const setTerminalTitle = (): void => {
    if (!isTty) return;
    const sigil = currentRef.platform === "gitlab" && currentRef.kind === "mr" ? "!" : "#";
    const base = currentRef.repo ? currentRef.repo.split("/").pop() || currentRef.repo : currentRef.platform;
    const title = `${base}${sigil}${currentRef.number}`.replace(/[\x00-\x1f\x7f]/g, "");
    process.stdout.write(`\x1b]0;${title}\x07`);
  };

  const loadCurrent = async (forceRefresh = false): Promise<void> => {
    const seq = ++loadSeq;
    const sigil = currentRef.platform === "gitlab" && currentRef.kind === "mr" ? "!" : "#";
    errorText = null;
    mode = "detail";
    scroll = 0;
    statusMessage = "";
    setTerminalTitle();
    startSpinner(`${currentRef.repo || currentRef.host}${sigil}${currentRef.number}`);

    const res = await fetchForgeItem(currentRef, { cwd: currentCwd, forceRefresh });
    if (seq !== loadSeq) return;
    stopSpinner();
    loading = false;
    if (!res.ok) {
      currentItem = null;
      errorText = res.error;
      lines = [];
      draw();
      return;
    }

    currentItem = res.item;
    lines = renderItemLines(currentItem, getSize().cols);
    draw();
  };

  const toggleDiff = async (): Promise<void> => {
    if (!currentItem || (currentItem.kind !== "pr" && currentItem.kind !== "mr")) return;
    if (mode === "diff") {
      mode = "detail";
      scroll = 0;
      lines = renderItemLines(currentItem, getSize().cols);
      draw();
      return;
    }
    const seq = ++loadSeq;
    const sigil = currentItem.platform === "gitlab" && currentItem.kind === "mr" ? "!" : "#";
    statusMessage = "Loading diff...";
    startSpinner(`diff for ${currentItem.repo}${sigil}${currentItem.number}`);
    const res = await fetchForgeDiff(currentItem, { cwd: currentCwd });
    if (seq !== loadSeq) return;
    stopSpinner();
    loading = false;
    statusMessage = "";
    if (!res.ok) {
      statusMessage = `Diff failed: ${res.error.split("\n")[0]}`;
      draw();
      return;
    }
    mode = "diff";
    scroll = 0;
    lines = renderDiffLines(res.diff, getSize().cols);
    draw();
  };

  if (!isTty) {
    const res = await fetchForgeItem(currentRef, { cwd: currentCwd });
    if (!res.ok) {
      console.error(res.error);
      process.exit(1);
    }
    console.log(renderItemLines(res.item, 80).join("\n"));
    return;
  }

  process.stdout.write("\x1b[?1049h\x1b[?25l");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  let stateWatcher: fs.FSWatcher | null = null;
  let lastStateKey = currentRef.key;

  const reloadFromStateFile = (): void => {
    if (!stateFile || !fs.existsSync(stateFile)) return;
    try {
      const next = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Partial<PaneState>;
      if (next.returnBlockId !== undefined) currentReturnBlockId = next.returnBlockId;
      if (next.sessionId !== undefined) currentSessionId = next.sessionId;
      if (next.ref && (next.ref.key !== lastStateKey || next.cwd !== currentCwd)) {
        lastStateKey = next.ref.key;
        currentRef = next.ref;
        if (next.cwd) currentCwd = next.cwd;
        void loadCurrent();
      }
    } catch {
      // ignore malformed state
    }
  };

  const cleanup = (): void => {
    stopSpinner();
    if (stateWatcher) {
      stateWatcher.close();
      stateWatcher = null;
    }
    process.stdout.write("\x1b[?25h\x1b[?1049l");
    try {
      process.stdin.setRawMode(false);
    } catch {
      // ignore
    }
  };

  const exitViewer = (code = 0, restoreFocus = true): void => {
    cleanup();
    if (restoreFocus && currentReturnBlockId) {
      focusRexBlock(currentSessionId, currentReturnBlockId);
    }
    process.exit(code);
  };

  process.on("SIGINT", () => exitViewer(0, true));
  process.on("SIGTERM", () => exitViewer(0, false));

  process.stdout.on("resize", () => {
    if (!currentItem) return;
    if (mode === "detail") {
      lines = renderItemLines(currentItem, getSize().cols);
    }
    draw();
  });

  if (process.platform !== "win32") {
    process.on("SIGUSR1", () => {
      if (!stateFile || !fs.existsSync(stateFile)) return;
      try {
        const next = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Partial<PaneState>;
        if (next.returnBlockId !== undefined) currentReturnBlockId = next.returnBlockId;
        if (next.sessionId !== undefined) currentSessionId = next.sessionId;
        if (next.ref) {
          lastStateKey = next.ref.key;
          currentRef = next.ref;
          if (next.cwd) currentCwd = next.cwd;
          void loadCurrent();
        }
      } catch {
        // ignore malformed state
      }
    });
  } else if (stateFile && fs.existsSync(stateFile)) {
    try {
      stateWatcher = fs.watch(stateFile, () => {
        reloadFromStateFile();
      });
    } catch {
      // non-fatal
    }
  }

  process.stdin.on("data", (key: string) => {
    const { rows } = getSize();
    const page = Math.max(1, rows - 4);
    statusMessage = "";

    if (key === "q" || key === "\u0003" || key === "\u001b") {
      exitViewer(0);
      return;
    }
    if (key === "j" || key === "\x1b[B") {
      scroll += 1;
      draw();
    } else if (key === "k" || key === "\x1b[A") {
      scroll -= 1;
      draw();
    } else if (key === " " || key === "\u0006" || key === "\x1b[6~") {
      scroll += page;
      draw();
    } else if (key === "b" || key === "\u0015" || key === "\x1b[5~") {
      scroll -= page;
      draw();
    } else if (key === "g") {
      scroll = 0;
      draw();
    } else if (key === "G") {
      scroll = lines.length;
      draw();
    } else if (key === "r") {
      void loadCurrent(true);
    } else if (key === "d") {
      void toggleDiff();
    } else if (key === "o") {
      if (currentItem?.url) {
        openInBrowser(currentItem.url);
        statusMessage = `Opened ${currentItem.url}`;
        draw();
      }
    } else if (key === "c") {
      if (currentItem?.url) {
        copyToClipboard(currentItem.url);
        statusMessage = `Copied ${currentItem.url}`;
        draw();
      }
    }
  });

  updateStatePid();
  await loadCurrent();
}
