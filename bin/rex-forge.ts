#!/usr/bin/env node
import fs from "node:fs";
import { extractReferences, parseSingleTarget } from "../src/parser.ts";
import { detectRepoFromCwd, normalizePwd } from "../src/repo.ts";
import type { ForgeRef, OpenPaneOptions, PaneState } from "../src/types.ts";

interface ParsedArgs {
  flags: Record<string, string | boolean>;
  positional: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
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

function flagStr(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === "string" ? val : undefined;
}

const MAX_SCAN_BYTES = 256 * 1024;

async function readStdin(maxTailBytes?: number): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    chunks.push(buf);
    total += buf.length;
  }
  if (total === 0) return "";
  const full = Buffer.concat(chunks, total);
  if (maxTailBytes && full.length > maxTailBytes) {
    return full.subarray(full.length - maxTailBytes).toString("utf8");
  }
  return full.toString("utf8");
}

function printUsage(): void {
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

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseArgs(rest);

  if (!cmd || cmd === "-h" || cmd === "--help") {
    printUsage();
    return;
  }

  const cwd = normalizePwd(flagStr(flags, "cwd")) || process.cwd();
  const repoContext = detectRepoFromCwd(cwd);

  if (cmd === "scan") {
    const text = await readStdin(MAX_SCAN_BYTES);
    let refs = extractReferences(text, repoContext);
    if (flags["with-titles"] || flags["verify"]) {
      const { enrichRefTitles } = await import("../src/forge.ts");
      refs = await enrichRefTitles(refs, { cwd, verify: Boolean(flags["verify"]) });
    }
    console.log(JSON.stringify({ repoContext, refs }));
    return;
  }

  if (cmd === "warm") {
    const text = await readStdin(MAX_SCAN_BYTES);
    const refs = extractReferences(text, repoContext);
    if (refs.length > 0) {
      const { enrichRefTitles } = await import("../src/forge.ts");
      await enrichRefTitles(refs, { cwd, verify: true, allowStale: false });
    }
    return;
  }

  if (cmd === "parse") {
    const target = positional[0] || (await readStdin());
    const ref = parseSingleTarget(target, repoContext);
    if (!ref) {
      console.log(JSON.stringify({ ok: false, ref: null }));
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, repoContext, ref }));
    return;
  }

  if (cmd === "open") {
    let ref: ForgeRef | null = null;
    const refJson = flagStr(flags, "ref-json");
    if (refJson) {
      ref = JSON.parse(refJson) as ForgeRef;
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

    if (!flags["skip-verify"]) {
      const { verifyRef } = await import("../src/forge.ts");
      const check = await verifyRef(ref, { cwd, timeout: 6000 });
      if (!check.exists) {
        console.error(check.error || `Reference "${ref.raw}" does not exist.`);
        process.exit(1);
      }
      if (ref.kind === "auto" && check.kind) ref.kind = check.kind;
      if (check.title) ref.title = check.title;
      if (!ref.url && check.url) ref.url = check.url;
    }

    const dir = flagStr(flags, "direction") as OpenPaneOptions["direction"] | undefined;
    const ratioStr = flagStr(flags, "ratio");
    const { openInRexPane } = await import("../src/rex.ts");

    const result = openInRexPane({
      ref,
      cwd,
      sessionId: flagStr(flags, "session"),
      anchorBlockId: flagStr(flags, "block") || process.env.REX_BLOCK,
      windowId: flagStr(flags, "window"),
      mode: flagStr(flags, "mode") === "floating" ? "floating" : "split",
      direction: dir || "right",
      ratio: ratioStr ? Number(ratioStr) : 0.42,
      focus: flags["no-focus"] ? false : true,
    });
    console.log(JSON.stringify({ ok: true, ref, ...result }));
    return;
  }

  if (cmd === "mine") {
    if (!repoContext) {
      console.error("Not inside a GitHub or GitLab repository.");
      process.exit(1);
    }
    if (flags["in-pane"]) {
      const { openMineInRexPane } = await import("../src/rex.ts");
      const mode = flagStr(flags, "mode") === "split" ? "split" : "floating";
      const result = openMineInRexPane({
        cwd,
        repoLabel: repoContext.repo,
        sessionId: flagStr(flags, "session"),
        anchorBlockId: flagStr(flags, "block") || process.env.REX_BLOCK,
        mode,
      });
      console.log(JSON.stringify({ ok: true, repo: repoContext.repo, ...result }));
      return;
    }
    const { runMineTui } = await import("../src/mine.ts");
    await runMineTui({
      repoContext,
      cwd,
      returnBlockId: flagStr(flags, "return-block"),
      sessionId: flagStr(flags, "session"),
    });
    return;
  }

  if (cmd === "view") {
    const { runViewer } = await import("../src/viewer.ts");
    const stateFile = flagStr(flags, "state-file");
    if (stateFile) {
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as PaneState;
      await runViewer({
        ref: state.ref,
        cwd: state.cwd || cwd,
        stateFile,
        returnBlockId: state.returnBlockId || undefined,
        sessionId: state.sessionId || undefined,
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

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(msg);
  process.exit(1);
});
