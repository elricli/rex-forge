-- rex-forge.lua: Rex init.lua integration for GitHub (gh) & GitLab (glab) issue/PR/MR preview panes.
-- Load from ~/.config/rex/init.lua via:
--   dofile("/path/to/rex-forge/lua/rex-forge.lua")
--   rex.bind("cmd+shift+i", "forge_pick")

local function script_dir()
  local src = debug.getinfo(1, "S").source
  if src:sub(1, 1) == "@" then
    src = src:sub(2)
  end
  return src:match("^(.*)/[^/]+$") or "."
end

local LUA_DIR = script_dir()
local REPO_ROOT = LUA_DIR:match("^(.*)/[^/]+$") or "."
local CLI_BIN = REPO_ROOT .. "/bin/rex-forge.js"
local WATCHER_LUA = LUA_DIR .. "/rex-forge-watcher.lua"
local PID_FILE = "/tmp/rex-forge-watcher.pid"

local function get_config()
  local user = _G.REX_FORGE_CONFIG or {}
  return {
    node = user.node or "node",
    mode = user.mode or "split",         -- "split" | "floating"
    direction = user.direction or "right", -- "right" | "left" | "above" | "below"
    ratio = user.ratio or 0.42,
    focus = user.focus ~= false,
    watch_url = user.watch_url ~= false,
    watch_selection = user.watch_selection ~= false,
  }
end

local function get_block_pwd(block_id)
  if not block_id then return "" end
  local blk = rex.block(block_id)
  if not blk then return "" end
  local res = blk:pwd{}
  if type(res) == "table" and res.pwd then
    return res.pwd
  elseif type(res) == "string" then
    return res
  end
  return ""
end

local function capture_block_text(block_id)
  if not block_id then return "" end
  local blk = rex.block(block_id)
  if not blk then return "" end
  local res = blk:format{ format = "text", trim = true, unwrap = true }
  if type(res) == "table" and res.text then
    return res.text
  elseif type(res) == "table" and res.content then
    return res.content
  elseif type(res) == "string" then
    return res
  end
  return ""
end

local function open_ref(ctx, target_or_json, is_json, pwd)
  local cfg = get_config()
  local argv = { cfg.node, CLI_BIN, "open" }
  if is_json then
    table.insert(argv, "--ref-json")
    table.insert(argv, target_or_json)
  else
    table.insert(argv, target_or_json)
  end

  if pwd and pwd ~= "" then
    table.insert(argv, "--cwd")
    table.insert(argv, pwd)
  end
  if ctx.session_id then
    table.insert(argv, "--session")
    table.insert(argv, ctx.session_id)
  end
  if ctx.block_id then
    table.insert(argv, "--block")
    table.insert(argv, ctx.block_id)
  end
  table.insert(argv, "--mode")
  table.insert(argv, cfg.mode)
  table.insert(argv, "--direction")
  table.insert(argv, cfg.direction)
  table.insert(argv, "--ratio")
  table.insert(argv, tostring(cfg.ratio))
  if not cfg.focus then
    table.insert(argv, "--no-focus")
  end

  rex.exec(argv, { timeout = 15 })
end

rex.action{
  name = "forge_pick",
  title = "Open GitHub/GitLab Issue or PR/MR",
  description = "Pick an issue, PR, or MR reference from the current terminal pane and preview it in a reusable pane",
  category = "Forge",
  keywords = "github gitlab issue pr mr pull merge request preview pane gh glab",
  run = function(ctx)
  local cfg = get_config()
  local pwd = get_block_pwd(ctx.block_id)
  local text = capture_block_text(ctx.block_id)

  local scan_argv = { cfg.node, CLI_BIN, "scan" }
  if pwd ~= "" then
    table.insert(scan_argv, "--cwd")
    table.insert(scan_argv, pwd)
  end

  local res = rex.exec(scan_argv, { stdin = text, timeout = 5 })
  local refs = {}
  if res and res.stdout and res.stdout ~= "" then
    local ok, decoded = pcall(rex.json.decode, res.stdout)
    if ok and type(decoded) == "table" and type(decoded.refs) == "table" then
      refs = decoded.refs
    end
  end

  if #refs == 0 then
    local manual = rex.ui.input{
      title = "Open Issue / PR / MR",
      placeholder = "Enter #123, !45, owner/repo#123, or full URL",
    }
    if manual and manual ~= "" then
      open_ref(ctx, manual, false, pwd)
    end
    return
  end

  local items = {}
  local by_id = {}
  for idx, r in ipairs(refs) do
    local id = tostring(idx)
    local kind_tag = r.kind == "pr" and "PR" or (r.kind == "mr" and "MR" or (r.kind == "issue" and "Issue" or "Ref"))
    local repo_label = r.repo or r.host or r.platform
    table.insert(items, {
      id = id,
      title = r.raw,
      subtitle = r.context or "",
      detail = string.format("%s · %s · L%d", repo_label, kind_tag, r.line or 0),
    })
    by_id[id] = r
  end

  local choice = rex.ui.pick{
    title = "Pick Issue / PR / MR (or type #123 / !45 / URL)",
    items = items,
    allow_other = true,
  }

  if not choice then return end
  if type(choice) == "table" and choice.text and choice.text ~= "" then
    open_ref(ctx, choice.text, false, pwd)
  elseif type(choice) == "string" and by_id[choice] then
    open_ref(ctx, rex.json.encode(by_id[choice]), true, pwd)
  end
  end,
}

rex.action{
  name = "forge_input",
  title = "Open GitHub/GitLab Reference by Input",
  description = "Type an issue/PR/MR number or URL to open in the preview pane",
  category = "Forge",
  keywords = "github gitlab issue pr mr input gh glab",
  run = function(ctx)
  local pwd = get_block_pwd(ctx.block_id)
  local input = rex.ui.input{
    title = "Open Issue / PR / MR",
    placeholder = "#123, !45, owner/repo#123, or URL",
  }
  if input and input ~= "" then
    open_ref(ctx, input, false, pwd)
  end
  end,
}

rex.action{
  name = "forge_watcher_start",
  title = "Start Forge Auto-Preview Watcher",
  description = "Watch terminal selection & link clicks across all Rex sessions to auto-open Issue/PR/MR panes",
  category = "Forge",
  keywords = "github gitlab watcher auto click selection",
  run = function()
  local cfg = get_config()
  local env = {
    REX_FORGE_NODE = cfg.node,
    REX_FORGE_CLI = CLI_BIN,
    REX_FORGE_MODE = cfg.mode,
    REX_FORGE_DIRECTION = cfg.direction,
    REX_FORGE_RATIO = tostring(cfg.ratio),
    REX_FORGE_FOCUS = cfg.focus and "1" or "0",
    REX_FORGE_WATCH_URL = cfg.watch_url and "1" or "0",
    REX_FORGE_WATCH_SELECTION = cfg.watch_selection and "1" or "0",
  }
  rex.exec.start({
    "/bin/sh", "-c",
    string.format(
      'if [ -f "%s" ] && kill -0 "$(cat "%s")" 2>/dev/null; then exit 0; fi; rex do "%s" --all >/tmp/rex-forge-watcher.log 2>&1 & echo $! > "%s"',
      PID_FILE, PID_FILE, WATCHER_LUA, PID_FILE
    ),
  }, { env = env })
  end,
}

rex.action{
  name = "forge_watcher_stop",
  title = "Stop Forge Auto-Preview Watcher",
  description = "Stop the background selection/link watcher for rex-forge",
  category = "Forge",
  keywords = "github gitlab watcher stop",
  run = function()
  rex.exec({
    "/bin/sh", "-c",
    string.format('if [ -f "%s" ]; then kill "$(cat "%s")" 2>/dev/null || true; rm -f "%s"; fi', PID_FILE, PID_FILE, PID_FILE),
  }, { timeout = 5 })
  end,
}
