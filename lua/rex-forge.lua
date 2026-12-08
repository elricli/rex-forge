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
local CLI_BIN = REPO_ROOT .. "/bin/rex-forge.ts"
local WATCHER_LUA = LUA_DIR .. "/rex-forge-watcher.lua"
local PID_FILE = "/tmp/rex-forge-watcher.pid"

local HOME = os.getenv("HOME") or ""
local REX_APP_BIN = HOME ~= "" and (HOME .. "/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS") or ""

local function build_safe_path()
  local parts = {}
  local cur = os.getenv("PATH")
  if cur and cur ~= "" then table.insert(parts, cur) end
  local extras = {
    REX_APP_BIN,
    "/opt/homebrew/bin",
    "/usr/local/bin",
    HOME ~= "" and (HOME .. "/.local/share/mise/shims") or "",
    HOME ~= "" and (HOME .. "/.local/bin") or "",
    "/usr/bin",
    "/bin",
  }
  for _, p in ipairs(extras) do
    if p ~= "" and not (cur and cur:find(p, 1, true)) then
      table.insert(parts, p)
    end
  end
  return table.concat(parts, ":")
end

local SAFE_PATH = build_safe_path()

local function resolve_node(configured)
  if configured and configured:find("/", 1, true) then
    return configured
  end
  local candidates = {
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    HOME ~= "" and (HOME .. "/.local/share/mise/shims/node") or "",
  }
  for _, p in ipairs(candidates) do
    if p ~= "" then
      local f = io.open(p, "r")
      if f then
        f:close()
        return p
      end
    end
  end
  return configured or "node"
end

local function get_config()
  local user = _G.REX_FORGE_CONFIG or {}
  return {
    node = resolve_node(user.node),
    mode = user.mode or "split",         -- "split" | "floating"
    direction = user.direction or "right", -- "right" | "left" | "above" | "below"
    ratio = user.ratio or 0.42,
    focus = user.focus ~= false,
    auto_start_watcher = user.auto_start_watcher ~= false,
    watch_url = user.watch_url ~= false,
    watch_selection = user.watch_selection ~= false,
  }
end

local TERMINAL_CREATOR = "com.superlogical.terminal"

local function get_block_pwd(block_id, session_id)
  if not block_id then return "" end
  local params = { block_id = block_id }
  if session_id then params.session_id = session_id end
  local ok, res = pcall(rex.block.call, TERMINAL_CREATOR, "pwd", params)
  if not ok or not res then return "" end
  if type(res) == "table" and res.pwd then
    return res.pwd
  elseif type(res) == "string" then
    return res
  end
  return ""
end

local function capture_block_text(block_id, session_id)
  if not block_id then return "" end
  local params = {
    block_id = block_id,
    format = "text",
    trim = true,
    unwrap = true,
  }
  if session_id then params.session_id = session_id end
  local ok, res = pcall(rex.block.call, TERMINAL_CREATOR, "format", params)
  if not ok or not res then return "" end
  if type(res) == "table" and res.content then
    return res.content
  elseif type(res) == "table" and res.text then
    return res.text
  elseif type(res) == "string" then
    return res
  end
  return ""
end

local function truncate_text(str, max_cols)
  if type(str) ~= "string" then return "" end
  local cleaned = str:gsub("%s+", " "):match("^%s*(.-)%s*$") or ""
  if cleaned == "" then return "" end
  local cols = 0
  local i = 1
  local len = #cleaned
  local cut_at = nil
  while i <= len do
    local b = cleaned:byte(i)
    local char_len = 1
    local char_cols = 1
    if b >= 0xF0 then
      char_len = 4
      char_cols = 2
    elseif b >= 0xE0 then
      char_len = 3
      char_cols = 2
    elseif b >= 0xC0 then
      char_len = 2
      char_cols = 1
    end
    if cols + char_cols > max_cols - 3 then
      if cut_at == nil then cut_at = i - 1 end
    end
    cols = cols + char_cols
    i = i + char_len
  end
  if cols <= max_cols then return cleaned end
  return cleaned:sub(1, cut_at or max_cols) .. "..."
end

local EXEC_ENV = {
  PATH = SAFE_PATH,
  NODE_COMPILE_CACHE = "/tmp/rex-forge-v8-cache",
}

local function open_ref(ctx, target_or_json, is_json, pwd)
  local cfg = get_config()
  local argv = { cfg.node, CLI_BIN, "open" }
  if is_json then
    table.insert(argv, "--ref-json")
    table.insert(argv, target_or_json)
    table.insert(argv, "--skip-verify")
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

  local res = rex.exec(argv, { env = EXEC_ENV, timeout = 15 })
  if not res or res.code ~= 0 then
    local err = (res and res.stderr or ""):match("^%s*([^\r\n]+)") or "Failed to open reference"
    error(err, 0)
  end
end

rex.action{
  name = "forge_pick",
  title = "Open GitHub/GitLab Issue or PR/MR",
  description = "Pick an issue, PR, or MR reference from the current terminal pane and preview it in a reusable pane",
  category = "Forge",
  keywords = "github gitlab issue pr mr pull merge request preview pane gh glab",
  run = function(ctx)
  local cfg = get_config()
  local pwd = get_block_pwd(ctx.block_id, ctx.session_id)
  local text = capture_block_text(ctx.block_id, ctx.session_id)

  local scan_argv = { cfg.node, CLI_BIN, "scan", "--with-titles", "--verify" }
  if pwd ~= "" then
    table.insert(scan_argv, "--cwd")
    table.insert(scan_argv, pwd)
  end

  local res = rex.exec(scan_argv, { env = EXEC_ENV, stdin = text, timeout = 6 })
  local refs = {}
  if res and res.stdout and res.stdout ~= "" then
    local ok, decoded = pcall(rex.json.decode, res.stdout)
    if ok and type(decoded) == "table" and type(decoded.refs) == "table" then
      refs = decoded.refs
    end
  end

  if #refs == 0 then
    local manual = rex.ui.input{
      title = "Open #123 / !45 / URL",
      placeholder = "#123, !45, or URL",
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
    local sigil = (r.platform == "gitlab" and r.kind == "mr") and "!" or "#"
    local kind_label = r.kind == "pr" and "PR" or (r.kind == "mr" and "MR" or (r.kind == "issue" and "Issue" or "Ref"))
    local short_repo = (r.repo and r.repo:match("([^/]+)$")) or r.host or r.platform
    local ref_part = string.format("%s %s%d", kind_label, sigil, r.number or 0)
    local subtitle = (type(r.state) == "string" and r.state ~= "")
      and string.format("%s · %s · %s", ref_part, r.state, short_repo)
      or string.format("%s · %s", ref_part, short_repo)
    local raw_title = (type(r.title) == "string" and r.title ~= "") and r.title or (r.context or ref_part)
    local title = truncate_text(raw_title, 56)

    table.insert(items, {
      id = id,
      title = title,
      subtitle = subtitle,
    })
    by_id[id] = r
  end

  local choice = rex.ui.pick{
    title = "Pick #123 / !45 / URL",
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
  name = "forge_mine",
  title = "My GitHub/GitLab Issues & PRs/MRs",
  description = "Browse issues and PRs/MRs created by, assigned to, or involving you in the current repository",
  category = "Forge",
  keywords = "github gitlab my mine assigned created subscribed issue pr mr dashboard tui",
  run = function(ctx)
    local cfg = get_config()
    local pwd = get_block_pwd(ctx.block_id, ctx.session_id)
    local argv = { cfg.node, CLI_BIN, "mine", "--in-pane", "--mode", "floating" }
    if pwd ~= "" then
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
    local res = rex.exec(argv, { env = EXEC_ENV, timeout = 15 })
    if not res or res.code ~= 0 then
      local err = (res and res.stderr or ""):match("^%s*([^\r\n]+)") or "Failed to open My Issues & PRs/MRs"
      error(err, 0)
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
  local pwd = get_block_pwd(ctx.block_id, ctx.session_id)
  local input = rex.ui.input{
    title = "Open #123 / !45 / URL",
    placeholder = "#123, !45, or URL",
  }
  if input and input ~= "" then
    open_ref(ctx, input, false, pwd)
  end
  end,
}

local function start_watcher(restart)
  local cfg = get_config()
  local env = {
    PATH = SAFE_PATH,
    NODE_COMPILE_CACHE = "/tmp/rex-forge-v8-cache",
    REX_FORGE_NODE = cfg.node,
    REX_FORGE_CLI = CLI_BIN,
    REX_FORGE_MODE = cfg.mode,
    REX_FORGE_DIRECTION = cfg.direction,
    REX_FORGE_RATIO = tostring(cfg.ratio),
    REX_FORGE_FOCUS = cfg.focus and "1" or "0",
    REX_FORGE_WATCH_URL = cfg.watch_url and "1" or "0",
    REX_FORGE_WATCH_SELECTION = cfg.watch_selection and "1" or "0",
  }
  local script
  if restart then
    script = string.format(
      'if [ -f "%s" ]; then kill "$(cat "%s")" 2>/dev/null || true; rm -f "%s"; fi; nohup rex do "%s" --all >/tmp/rex-forge-watcher.log 2>&1 </dev/null & echo $! > "%s"',
      PID_FILE, PID_FILE, PID_FILE, WATCHER_LUA, PID_FILE
    )
  else
    script = string.format(
      'if [ -f "%s" ]; then pid=$(cat "%s"); if kill -0 "$pid" 2>/dev/null && ps -p "$pid" -o args= 2>/dev/null | grep -q "rex-forge-watcher"; then exit 0; fi; fi; nohup rex do "%s" --all >/tmp/rex-forge-watcher.log 2>&1 </dev/null & echo $! > "%s"',
      PID_FILE, PID_FILE, WATCHER_LUA, PID_FILE
    )
  end
  rex.exec({ "/bin/sh", "-c", script }, { env = env, timeout = 5 })
end

rex.action{
  name = "forge_watcher_start",
  title = "Start Forge Auto-Preview Watcher",
  description = "Watch terminal selection & link clicks across all Rex sessions to auto-open Issue/PR/MR panes",
  category = "Forge",
  keywords = "github gitlab watcher auto click selection",
  run = function()
    start_watcher(true)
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

if get_config().auto_start_watcher then
  start_watcher(false)
end
