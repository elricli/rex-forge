-- rex-forge-watcher.lua: Optional background watcher started via:
--   rex do /path/to/rex-forge/lua/rex-forge-watcher.lua --all
--
-- Reacts to:
--   1. terminal.selection_copied: selecting a concise #123, !45, owner/repo#123, or GitHub/GitLab URL
--   2. terminal.url_clicked: clicking a GitHub/GitLab issue, PR, or MR link

local IS_WIN = (package.config:sub(1, 1) == "\\") or (os.getenv("OS") == "Windows_NT")
local SEP = IS_WIN and "\\" or "/"

local function script_dir()
  local src = debug.getinfo(1, "S").source
  if src:sub(1, 1) == "@" then
    src = src:sub(2)
  end
  return src:match("^(.*)[/\\][^/\\]+$") or "."
end

local LUA_DIR = script_dir()
local REPO_ROOT = LUA_DIR:match("^(.*)[/\\][^/\\]+$") or "."
local NODE_BIN = os.getenv("REX_FORGE_NODE") or "node"
local CLI_BIN = os.getenv("REX_FORGE_CLI") or (REPO_ROOT .. SEP .. "bin" .. SEP .. "rex-forge.ts")
local MODE = os.getenv("REX_FORGE_MODE") or "split"
local DIRECTION = os.getenv("REX_FORGE_DIRECTION") or "right"
local RATIO = os.getenv("REX_FORGE_RATIO") or "0.42"
local FOCUS = os.getenv("REX_FORGE_FOCUS") ~= "0"
local WATCH_URL = os.getenv("REX_FORGE_WATCH_URL") ~= "0"
local WATCH_SELECTION = os.getenv("REX_FORGE_WATCH_SELECTION") ~= "0"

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

local function extract_concise_reference(text)
  if type(text) ~= "string" then return nil end
  local trimmed = text:match("^%s*(.-)%s*$")
  if not trimmed or trimmed == "" or #trimmed > 180 or trimmed:find("\n", 1, true) then
    return nil
  end
  -- Strip common surrounding wrappers such as (#123), [#123], `#123`, "#123"
  local cleaned = trimmed:match("^[%(%[%`'\"]*(.-)[%)%]%`'\",.;:]*$") or trimmed
  if cleaned == "" then return nil end
  -- Must look like a pure #123, !45, owner/repo#123, or http(s) URL
  if cleaned:match("^[#!][0-9]+$") then return cleaned end
  if cleaned:match("^[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+[#!][0-9]+$") then return cleaned end
  if cleaned:match("^https?://") then return cleaned end
  return nil
end

local last_open_key = nil
local last_open_at = 0

local function try_open(ctx, candidate, source)
  local now = os.time()
  local key = (ctx.block_id or "") .. "|" .. candidate
  if key == last_open_key and (now - last_open_at) <= 1 then
    return
  end
  last_open_key = key
  last_open_at = now

  local pwd = get_block_pwd(ctx.block_id, ctx.session_id)
  local open_argv = {
    NODE_BIN, CLI_BIN, "open",
    candidate,
    "--mode", MODE,
    "--direction", DIRECTION,
    "--ratio", RATIO,
  }
  if pwd ~= "" then
    table.insert(open_argv, "--cwd")
    table.insert(open_argv, pwd)
  end
  if ctx.session_id then
    table.insert(open_argv, "--session")
    table.insert(open_argv, ctx.session_id)
  end
  if ctx.block_id then
    table.insert(open_argv, "--block")
    table.insert(open_argv, ctx.block_id)
  end
  if not FOCUS then
    table.insert(open_argv, "--no-focus")
  end

  local res = rex.exec(open_argv, { timeout = 15 })
  if res and res.code ~= 0 then
    rex.log(string.format("[rex-forge] open failed (%s %s): %s", source or "event", candidate, res.stderr or ""))
  end
end

if WATCH_SELECTION then
  rex.on("terminal.selection_copied", function(ctx, ev)
    local ref = ev and extract_concise_reference(ev.text)
    if ref then
      try_open(ctx, ref, "selection")
    end
  end)

  -- TUI apps (agy, claude, nvim, tmux, etc.) copy selections via OSC 52
  rex.on("terminal.clipboard_written", function(ctx, ev)
    local ref = ev and extract_concise_reference(ev.text)
    if ref then
      try_open(ctx, ref, "clipboard")
    end
  end)
end

if WATCH_URL then
  rex.on("terminal.url_clicked", function(ctx, ev)
    if ev and ev.url and ev.url:match("^https?://") then
      try_open(ctx, ev.url, "url")
    end
  end)
end

-- Background pre-warm: keep title/state cache hot when agents finish turns or pwd changes
local last_warm_by_block = {}

local function prewarm_block(ctx)
  if not ctx or not ctx.block_id then return end
  local now = os.time()
  local prev = last_warm_by_block[ctx.block_id] or 0
  if (now - prev) < 8 then return end
  last_warm_by_block[ctx.block_id] = now

  local pwd = get_block_pwd(ctx.block_id, ctx.session_id)
  local params = {
    block_id = ctx.block_id,
    format = "text",
    trim = true,
    unwrap = true,
  }
  if ctx.session_id then params.session_id = ctx.session_id end
  local ok, fmt = pcall(rex.block.call, TERMINAL_CREATOR, "format", params)
  if not ok or type(fmt) ~= "table" or type(fmt.content) ~= "string" or fmt.content == "" then
    return
  end

  local argv = { NODE_BIN, CLI_BIN, "warm" }
  if pwd ~= "" then
    table.insert(argv, "--cwd")
    table.insert(argv, pwd)
  end
  rex.exec(argv, { stdin = fmt.content, timeout = 6 })
end

rex.on("terminal.program_status_changed", function(ctx, ev)
  local state = ev and ev.record and ev.record.state
  if state == "idle" or state == "done" or state == "blocked" then
    prewarm_block(ctx)
  end
end)

rex.on("terminal.desktop_notification", function(ctx)
  prewarm_block(ctx)
end)

rex.on("terminal.pwd_changed", function(ctx)
  prewarm_block(ctx)
end)
