import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OpenPaneOptions, PaneState } from "./types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, "..", "bin", "rex-forge.ts");
const STATE_DIR = path.join(os.tmpdir(), "rex-forge-panes");

function runRex(args: string[]): string {
  const out = execFileSync("rex", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 8000,
  });
  return out.trim();
}

function runRexJson<T>(args: string[]): T | null {
  const out = runRex(args);
  return out ? (JSON.parse(out) as T) : null;
}

function getStateFilePath(sessionId: string | null, windowId: string | null): string {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const key = crypto
    .createHash("sha1")
    .update(`${sessionId || "default"}:${windowId || "default"}`)
    .digest("hex")
    .slice(0, 12);
  return path.join(STATE_DIR, `pane-${key}.json`);
}

function isProcessAlive(pid: number | null | undefined): boolean {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isBlockAlive(sessionId: string | null, blockId: string | null): boolean {
  if (!blockId) return false;
  try {
    const args = ["api", "call"];
    if (sessionId) args.push("-s", sessionId);
    args.push("session.describe_block", JSON.stringify({ block_id: blockId }));
    const res = runRexJson<{ block?: { block_id?: string } }>(args);
    return Boolean(res?.block?.block_id);
  } catch {
    return false;
  }
}

export function focusRexBlock(sessionId?: string | null, blockId?: string | null): void {
  if (!blockId) return;
  const targetSession = sessionId || process.env.REX_BLOCK || null;
  const args = targetSession ? ["api", "call", "-s", targetSession] : ["api", "call"];
  try {
    execFileSync("rex", [...args, "session.focus_block", JSON.stringify({ block_id: blockId })], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 1500,
    });
  } catch {
  }
}

export function getBlockWindowId(sessionId: string | null, blockId?: string): string | null {
  if (!blockId) return null;
  try {
    const args = ["api", "call"];
    if (sessionId) args.push("-s", sessionId);
    args.push("session.describe_block", JSON.stringify({ block_id: blockId }));
    const res = runRexJson<{ block?: { window_id?: string } }>(args);
    return res?.block?.window_id || null;
  } catch {
    return null;
  }
}

export interface OpenPaneResult {
  reused: boolean;
  blockId: string | null;
  stateFile: string;
}

/**
 * Open or hot-reload a reusable Rex detail pane (split or floating) for a reference.
 */
export function openInRexPane({
  ref,
  cwd,
  sessionId,
  anchorBlockId,
  windowId,
  mode = "split",
  direction = "right",
  ratio = 0.42,
  focus = true,
}: OpenPaneOptions): OpenPaneResult {
  const targetSession = sessionId || process.env.REX_BLOCK || null;
  const resolvedWindow = windowId || getBlockWindowId(targetSession, anchorBlockId);
  const stateFile = getStateFilePath(targetSession, resolvedWindow);
  const sigil = ref.platform === "gitlab" && ref.kind === "mr" ? "!" : "#";
  const label = `${ref.repo ? ref.repo.split("/").pop() : ref.platform}${sigil}${ref.number}`;

  // 1. Try to hot-reload existing reusable viewer pane in this window
  if (fs.existsSync(stateFile)) {
    try {
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as PaneState;
      if (state.blockId && isProcessAlive(state.pid) && isBlockAlive(targetSession, state.blockId)) {
        const nextReturnBlockId =
          mode === "floating" && anchorBlockId ? anchorBlockId : state.returnBlockId;
        const nextSessionId =
          mode === "floating" ? (targetSession || state.sessionId || null) : state.sessionId;
        fs.writeFileSync(
          stateFile,
          JSON.stringify(
            { ...state, ref, cwd, returnBlockId: nextReturnBlockId, sessionId: nextSessionId },
            null,
            2
          )
        );
        // On Unix, notify viewer immediately via SIGUSR1; on Windows, viewer watches stateFile via fs.watch
        if (state.pid && process.platform !== "win32") {
          process.kill(state.pid, "SIGUSR1");
        }

        try {
          const base = targetSession ? ["api", "call", "-s", targetSession] : ["api", "call"];
          runRex([...base, "session.set_block_label", JSON.stringify({ block_id: state.blockId, label })]);
          if (focus) {
            runRex([...base, "session.focus_block", JSON.stringify({ block_id: state.blockId })]);
          }
        } catch {
          // non-fatal
        }
        return { reused: true, blockId: state.blockId, stateFile };
      }
    } catch {
      // stale state file, recreate pane
    }
  }

  // 2. Write initial state and spawn a new Rex pane (split or floating layer)
  const initialState: PaneState = {
    ref,
    cwd,
    blockId: null,
    pid: null,
    returnBlockId: mode === "floating" ? (anchorBlockId || null) : null,
    sessionId: mode === "floating" ? targetSession : null,
  };
  fs.writeFileSync(stateFile, JSON.stringify(initialState, null, 2));

  const viewerCommand = [
    process.execPath,
    CLI_BIN,
    "view",
    "--state-file",
    stateFile,
  ];

  const blockSpec = {
    block: {
      flavor: "com.superlogical.terminal.shell",
      label,
      options: {
        shell: "none",
        command: viewerCommand,
        cwd: cwd || process.cwd(),
        exit: {
          on_completion: true,
          quick_exit_threshold_ms: 400,
        },
      },
    },
  };

  const apiBase = targetSession ? ["api", "call", "-s", targetSession] : ["api", "call"];
  let res: { block_ids?: string[] } | null;

  if (mode === "floating") {
    const payload: Record<string, unknown> = {
      bounds: [0.12, 0.08, 0.76, 0.82],
      layout: blockSpec,
      focus,
    };
    if (resolvedWindow) payload.window_id = resolvedWindow;
    res = runRexJson<{ block_ids?: string[] }>([...apiBase, "session.new_layer", JSON.stringify(payload)]);
  } else {
    const splitDir = direction === "above" || direction === "below" ? "vertical" : "horizontal";
    const splitSide = direction === "left" || direction === "above" ? "before" : "after";
    const beforeRatio = splitSide === "after"
      ? Math.max(0.2, Math.min(0.8, 1 - ratio))
      : Math.max(0.2, Math.min(0.8, ratio));

    const payload: Record<string, unknown> = {
      direction: splitDir,
      side: splitSide,
      ratio: beforeRatio,
      layout: blockSpec,
      focus,
    };
    if (anchorBlockId) {
      payload.anchor_id = anchorBlockId;
    } else if (resolvedWindow) {
      payload.window_id = resolvedWindow;
    }
    res = runRexJson<{ block_ids?: string[] }>([...apiBase, "session.new_split", JSON.stringify(payload)]);
  }

  const blockId = res?.block_ids?.[0] || null;
  if (blockId) {
    try {
      const current = JSON.parse(fs.readFileSync(stateFile, "utf8")) as PaneState;
      fs.writeFileSync(stateFile, JSON.stringify({ ...current, blockId }, null, 2));
    } catch {
      // ignore
    }
  }

  return { reused: false, blockId, stateFile };
}

/**
 * Open a floating (or split) Rex pane showing the user's Issues & PRs/MRs in the current repo.
 */
export function openMineInRexPane({
  cwd,
  repoLabel,
  sessionId,
  anchorBlockId,
  mode = "floating",
}: {
  cwd: string;
  repoLabel: string;
  sessionId?: string;
  anchorBlockId?: string;
  mode?: "floating" | "split";
}): { blockId: string | null } {
  const targetSession = sessionId || process.env.REX_BLOCK || null;
  const resolvedWindow = getBlockWindowId(targetSession, anchorBlockId);
  const label = `Mine · ${repoLabel.split("/").pop() || repoLabel}`;

  const command = [process.execPath, CLI_BIN, "mine", "--cwd", cwd];
  if (mode === "floating" && anchorBlockId) {
    command.push("--return-block", anchorBlockId);
    if (targetSession) {
      command.push("--session", targetSession);
    }
  }

  const blockSpec = {
    block: {
      flavor: "com.superlogical.terminal.shell",
      label,
      options: {
        shell: "none",
        command,
        cwd,
        exit: {
          on_completion: true,
          quick_exit_threshold_ms: 400,
        },
      },
    },
  };

  const apiBase = targetSession ? ["api", "call", "-s", targetSession] : ["api", "call"];
  let res: { block_ids?: string[] } | null;

  if (mode === "split") {
    const payload: Record<string, unknown> = {
      direction: "horizontal",
      side: "after",
      ratio: 0.45,
      layout: blockSpec,
      focus: true,
    };
    if (anchorBlockId) payload.anchor_id = anchorBlockId;
    else if (resolvedWindow) payload.window_id = resolvedWindow;
    res = runRexJson<{ block_ids?: string[] }>([...apiBase, "session.new_split", JSON.stringify(payload)]);
  } else {
    const payload: Record<string, unknown> = {
      bounds: [0.06, 0.06, 0.88, 0.88],
      layout: blockSpec,
      focus: true,
    };
    if (resolvedWindow) payload.window_id = resolvedWindow;
    res = runRexJson<{ block_ids?: string[] }>([...apiBase, "session.new_layer", JSON.stringify(payload)]);
  }

  return { blockId: res?.block_ids?.[0] || null };
}
