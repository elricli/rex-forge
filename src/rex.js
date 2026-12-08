import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, "..", "bin", "rex-forge.js");
const STATE_DIR = path.join(os.tmpdir(), "rex-forge-panes");

function runRex(args) {
  const out = execFileSync("rex", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 8000,
  });
  return out.trim();
}

function runRexJson(args) {
  const out = runRex(args);
  return out ? JSON.parse(out) : null;
}

function getStateFilePath(sessionId, windowId) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const key = crypto
    .createHash("sha1")
    .update(`${sessionId || "default"}:${windowId || "default"}`)
    .digest("hex")
    .slice(0, 12);
  return path.join(STATE_DIR, `pane-${key}.json`);
}

function isProcessAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isBlockAlive(sessionId, blockId) {
  if (!blockId) return false;
  try {
    const args = ["api", "call"];
    if (sessionId) args.push("-s", sessionId);
    args.push("session.describe_block", JSON.stringify({ block_id: blockId }));
    const res = runRexJson(args);
    return Boolean(res?.block?.block_id);
  } catch {
    return false;
  }
}

export function getBlockWindowId(sessionId, blockId) {
  if (!blockId) return null;
  try {
    const args = ["api", "call"];
    if (sessionId) args.push("-s", sessionId);
    args.push("session.describe_block", JSON.stringify({ block_id: blockId }));
    const res = runRexJson(args);
    return res?.block?.window_id || null;
  } catch {
    return null;
  }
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
  mode = "split", // "split" | "floating"
  direction = "right",
  ratio = 0.42,
  focus = true,
}) {
  const targetSession = sessionId || process.env.REX_BLOCK || null;
  const resolvedWindow = windowId || getBlockWindowId(targetSession, anchorBlockId);
  const stateFile = getStateFilePath(targetSession, resolvedWindow);
  const sigil = ref.platform === "gitlab" && ref.kind === "mr" ? "!" : "#";
  const label = `${ref.repo ? ref.repo.split("/").pop() : ref.platform}${sigil}${ref.number}`;

  // 1. Try to hot-reload existing reusable viewer pane in this window
  if (fs.existsSync(stateFile)) {
    try {
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (state.blockId && isProcessAlive(state.pid) && isBlockAlive(targetSession, state.blockId)) {
        fs.writeFileSync(
          stateFile,
          JSON.stringify({ ...state, ref, cwd }, null, 2)
        );
        process.kill(state.pid, "SIGUSR1");

        // Update block label and optionally focus it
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
  fs.writeFileSync(stateFile, JSON.stringify({ ref, cwd, blockId: null, pid: null }, null, 2));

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
  let res;

  if (mode === "floating") {
    const payload = {
      bounds: [0.12, 0.08, 0.76, 0.82],
      layout: blockSpec,
      focus,
    };
    if (resolvedWindow) payload.window_id = resolvedWindow;
    res = runRexJson([...apiBase, "session.new_layer", JSON.stringify(payload)]);
  } else {
    const splitDir = direction === "above" || direction === "below" ? "vertical" : "horizontal";
    const splitSide = direction === "left" || direction === "above" ? "before" : "after";
    const beforeRatio = splitSide === "after" ? Math.max(0.2, Math.min(0.8, 1 - ratio)) : Math.max(0.2, Math.min(0.8, ratio));

    const payload = {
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
    res = runRexJson([...apiBase, "session.new_split", JSON.stringify(payload)]);
  }

  const blockId = res?.block_ids?.[0] || null;
  if (blockId) {
    try {
      const current = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      fs.writeFileSync(stateFile, JSON.stringify({ ...current, blockId }, null, 2));
    } catch {
      // ignore
    }
  }

  return { reused: false, blockId, stateFile };
}
