#!/usr/bin/env node
import fs from "node:fs";
import { extractReferences, parseSingleTarget } from "../src/parser.js";
import { detectRepoFromCwd, normalizePwd } from "../src/repo.js";
import { openInRexPane } from "../src/rex.js";
import { runViewer } from "../src/viewer.js";

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function readStdinSync() {
  if (process.stdin.isTTY) return "";
  return fs.readFileSync(0, "utf8");
}

function printUsage() {
  console.log(`rex-forge - Open GitHub/GitLab Issue & PR/MR details in a reusable Rex pane

Usage:
  rex-forge scan [--cwd DIR]                Extract references from stdin as JSON
  rex-forge parse <TARGET> [--cwd DIR]      Parse a single ref (#123, !45, URL) as JSON
  rex-forge open <TARGET> [options]         Open target in a reusable Rex pane
  rex-forge view --state-file PATH          Run interactive detail viewer TUI
  rex-forge view <TARGET> [--cwd DIR]       Run interactive detail viewer directly

Open options:
  --cwd DIR          Working directory of source pane (accepts file:// URLs)
  --session ID       Rex session ID
  --block ID         Anchor Rex block ID
  --window ID        Rex window ID
  --mode MODE        split (default) or floating
  --direction DIR    right (default), left, above, below
  --ratio NUM        Split pane ratio 0.2..0.8 (default 0.42)
  --no-focus         Keep focus in the originating pane
`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseArgs(rest);

  if (!cmd || cmd === "-h" || cmd === "--help") {
    printUsage();
    return;
  }

  const cwd = normalizePwd(flags.cwd) || process.cwd();
  const repoContext = detectRepoFromCwd(cwd);

  if (cmd === "scan") {
    const text = readStdinSync();
    const refs = extractReferences(text, repoContext);
    console.log(JSON.stringify({ repoContext, refs }));
    return;
  }

  if (cmd === "parse") {
    const target = positional[0] || readStdinSync();
    const ref = parseSingleTarget(target, repoContext);
    if (!ref) {
      console.log(JSON.stringify({ ok: false, ref: null }));
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, repoContext, ref }));
    return;
  }

  if (cmd === "open") {
    let ref = null;
    if (flags["ref-json"]) {
      ref = JSON.parse(flags["ref-json"]);
    } else {
      const target = positional[0];
      ref = parseSingleTarget(target, repoContext);
    }

    if (!ref) {
      console.error("No GitHub/GitLab issue, PR, or MR reference found.");
      process.exit(1);
    }
    if (!ref.repo) {
      console.error(`Reference "${ref.raw}" has no repository context. Run inside a git repo or specify owner/repo#N.`);
      process.exit(1);
    }

    const result = openInRexPane({
      ref,
      cwd,
      sessionId: flags.session,
      anchorBlockId: flags.block || process.env.REX_BLOCK,
      windowId: flags.window,
      mode: flags.mode === "floating" ? "floating" : "split",
      direction: flags.direction || "right",
      ratio: flags.ratio ? Number(flags.ratio) : 0.42,
      focus: flags["no-focus"] ? false : true,
    });
    console.log(JSON.stringify({ ok: true, ref, ...result }));
    return;
  }

  if (cmd === "view") {
    if (flags["state-file"]) {
      const state = JSON.parse(fs.readFileSync(flags["state-file"], "utf8"));
      await runViewer({
        ref: state.ref,
        cwd: state.cwd || cwd,
        stateFile: flags["state-file"],
      });
      return;
    }

    const target = positional[0];
    const ref = parseSingleTarget(target, repoContext);
    if (!ref) {
      console.error("No valid GitHub/GitLab reference provided.");
      process.exit(1);
    }
    await runViewer({ ref, cwd });
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  process.exit(1);
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
