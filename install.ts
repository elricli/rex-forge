#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LUA_ENTRY = path.join(__dirname, "lua", "rex-forge.lua");
const MARKER = "-- rex-forge: GitHub/GitLab issue & PR/MR preview pane";

function resolveInitLua(): string {
  if (process.env.REX_CONFIG) return process.env.REX_CONFIG;
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "rex", "init.lua");
  }
  if (process.env.XDG_CONFIG_HOME) {
    return path.join(process.env.XDG_CONFIG_HOME, "rex", "init.lua");
  }
  return path.join(os.homedir(), ".config", "rex", "init.lua");
}

function main(): void {
  const defaultPickKey = process.platform === "darwin" ? "cmd+shift+i" : "ctrl+shift+i";
  const defaultMineKey = process.platform === "darwin" ? "cmd+shift+m" : "ctrl+shift+m";
  const key = process.argv[2] || defaultPickKey;
  const initPath = resolveInitLua();
  fs.mkdirSync(path.dirname(initPath), { recursive: true });

  const prev = fs.existsSync(initPath) ? fs.readFileSync(initPath, "utf8") : "";
  if (prev.includes(LUA_ENTRY)) {
    console.log(`Already configured in ${initPath}`);
    return;
  }

  const backupPath = `${initPath}.bak-rex-forge`;
  if (prev) {
    fs.writeFileSync(backupPath, prev, "utf8");
  }

  const block = [
    "",
    MARKER,
    `dofile(${JSON.stringify(LUA_ENTRY)})`,
    `rex.bind(${JSON.stringify(key)}, "forge_pick")`,
    `rex.bind(${JSON.stringify(defaultMineKey)}, "forge_mine")`,
    "",
  ].join("\n");

  const next = prev.endsWith("\n") || prev === "" ? prev + block : prev + "\n" + block;
  fs.writeFileSync(initPath, next, "utf8");

  try {
    execFileSync("rex", ["config", "check"], { stdio: "inherit" });
    execFileSync("rex", ["config", "reload"], { stdio: "inherit" });
    console.log(`\nInstalled rex-forge into ${initPath} (key: ${key}).`);
    console.log("Background watcher auto-starts on Rex load (set auto_start_watcher = false to disable).");
  } catch {
    fs.writeFileSync(initPath, prev, "utf8");
    console.error(`\nrex config check failed; rolled back ${initPath}.`);
    process.exit(1);
  }
}

main();
