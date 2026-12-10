-- rex-forge.lua: Rex init.lua integration for GitHub (gh) & GitLab (glab) issue/PR/MR preview panes.
-- Load from ~/.config/rex/init.lua via:
--   dofile("/path/to/rex-forge/lua/rex-forge.lua")
--   rex.bind("cmd+shift+i", "forge_pick")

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
local CLI_BIN = REPO_ROOT .. SEP .. "bin" .. SEP .. "rex-forge.ts"
local WATCHER_LUA = LUA_DIR .. SEP .. "rex-forge-watcher.lua"
local TMP_DIR = IS_WIN and (os.getenv("TEMP") or os.getenv("TMP") or ".") or "/tmp"
local PID_FILE = TMP_DIR .. SEP .. "rex-forge-watcher.pid"
local WATCHER_LOG = TMP_DIR .. SEP .. "rex-forge-watcher.log"
local COMPILE_CACHE_DIR = TMP_DIR .. SEP .. "rex-forge-v8-cache"

local HOME = os.getenv("HOME") or os.getenv("USERPROFILE") or ""
local XDG_CONFIG_HOME = os.getenv("XDG_CONFIG_HOME")
local CONFIG_DIR
if IS_WIN then
  local appdata = os.getenv("APPDATA") or (HOME ~= "" and (HOME .. "\\AppData\\Roaming") or ".")
  CONFIG_DIR = appdata .. "\\rex"
elseif XDG_CONFIG_HOME and XDG_CONFIG_HOME ~= "" then
  CONFIG_DIR = XDG_CONFIG_HOME .. "/rex"
else
  CONFIG_DIR = HOME ~= "" and (HOME .. "/.config/rex") or "."
end
local INIT_LUA_FILE = (os.getenv("REX_CONFIG") and os.getenv("REX_CONFIG") ~= "")
  and os.getenv("REX_CONFIG")
  or (CONFIG_DIR .. SEP .. "init.lua")
local SETTINGS_FILE = CONFIG_DIR .. SEP .. "rex-forge.json"
local REX_APP_BIN = (not IS_WIN and HOME ~= "")
  and (HOME .. "/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS")
  or ""

local function build_safe_path()
  local cur = os.getenv("PATH") or ""
  if IS_WIN then return cur end
  local parts = {}
  if cur ~= "" then table.insert(parts, cur) end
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
    if p ~= "" and not cur:find(p, 1, true) then
      table.insert(parts, p)
    end
  end
  return table.concat(parts, ":")
end

local SAFE_PATH = build_safe_path()

local function resolve_runtime(configured)
  local bin = configured or "node"
  if IS_WIN or bin:find("/", 1, true) or bin:find("\\", 1, true) then
    return bin
  end
  local candidates = {
    "/opt/homebrew/bin/" .. bin,
    "/usr/local/bin/" .. bin,
    HOME ~= "" and (HOME .. "/.bun/bin/" .. bin) or "",
    HOME ~= "" and (HOME .. "/.local/share/mise/shims/" .. bin) or "",
    HOME ~= "" and (HOME .. "/.local/bin/" .. bin) or "",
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
  return bin
end

local function load_saved_settings()
  local f = io.open(SETTINGS_FILE, "r")
  if not f then return {} end
  local raw = f:read("*a")
  f:close()
  if not raw or raw == "" then return {} end
  local ok, decoded = pcall(rex.json.decode, raw)
  if ok and type(decoded) == "table" then
    return decoded
  end
  return {}
end

local function save_settings(tbl)
  local f = io.open(SETTINGS_FILE, "w")
  if not f then
    error("Cannot write settings to " .. SETTINGS_FILE, 0)
  end
  f:write(rex.json.encode(tbl) .. "\n")
  f:close()
end

local function get_config()
  local user = _G.REX_FORGE_CONFIG or {}
  local saved = load_saved_settings()
  local function pick_val(key, default_val)
    if saved[key] ~= nil then return saved[key] end
    if user[key] ~= nil then return user[key] end
    return default_val
  end
  local raw_node = pick_val("node", "node")
  return {
    node = resolve_runtime(raw_node),
    raw_node = raw_node,
    mode = pick_val("mode", "split"),           -- "split" | "floating"
    direction = pick_val("direction", "right"), -- "right" | "left" | "above" | "below"
    ratio = tonumber(pick_val("ratio", 0.42)) or 0.42,
    focus = pick_val("focus", true) ~= false,
    auto_start_watcher = pick_val("auto_start_watcher", true) ~= false,
    watch_url = pick_val("watch_url", true) ~= false,
    watch_selection = pick_val("watch_selection", true) ~= false,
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
  NODE_COMPILE_CACHE = COMPILE_CACHE_DIR,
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

local function ps_quote(s)
  return "'" .. tostring(s):gsub("'", "''") .. "'"
end

local function start_watcher(restart)
  local cfg = get_config()
  local env = {
    PATH = SAFE_PATH,
    NODE_COMPILE_CACHE = COMPILE_CACHE_DIR,
    REX_FORGE_NODE = cfg.node,
    REX_FORGE_CLI = CLI_BIN,
    REX_FORGE_MODE = cfg.mode,
    REX_FORGE_DIRECTION = cfg.direction,
    REX_FORGE_RATIO = tostring(cfg.ratio),
    REX_FORGE_FOCUS = cfg.focus and "1" or "0",
    REX_FORGE_WATCH_URL = cfg.watch_url and "1" or "0",
    REX_FORGE_WATCH_SELECTION = cfg.watch_selection and "1" or "0",
  }
  if IS_WIN then
    local pid_q = ps_quote(PID_FILE)
    local watcher_q = ps_quote(WATCHER_LUA)
    local log_q = ps_quote(WATCHER_LOG)
    local ps_cmd
    if restart then
      ps_cmd = string.format(
        'if (Test-Path %s) { $old = Get-Content %s -ErrorAction SilentlyContinue; if ($old) { Stop-Process -Id $old -ErrorAction SilentlyContinue }; Remove-Item %s -Force -ErrorAction SilentlyContinue }; $p = Start-Process -WindowStyle Hidden -FilePath rex -ArgumentList @("do", %s, "--all") -RedirectStandardOutput %s -PassThru; Set-Content -Path %s -Value $p.Id',
        pid_q, pid_q, pid_q, watcher_q, log_q, pid_q
      )
    else
      ps_cmd = string.format(
        'if (Test-Path %s) { $old = Get-Content %s -ErrorAction SilentlyContinue; if ($old -and (Get-Process -Id $old -ErrorAction SilentlyContinue)) { exit 0 } }; $p = Start-Process -WindowStyle Hidden -FilePath rex -ArgumentList @("do", %s, "--all") -RedirectStandardOutput %s -PassThru; Set-Content -Path %s -Value $p.Id',
        pid_q, pid_q, watcher_q, log_q, pid_q
      )
    end
    rex.exec({ "powershell.exe", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps_cmd }, { env = env, timeout = 8 })
    return
  end

  local script
  if restart then
    script = string.format(
      'if [ -f "%s" ]; then kill "$(cat "%s")" 2>/dev/null || true; rm -f "%s"; fi; nohup rex do "%s" --all >"%s" 2>&1 </dev/null & echo $! > "%s"',
      PID_FILE, PID_FILE, PID_FILE, WATCHER_LUA, WATCHER_LOG, PID_FILE
    )
  else
    script = string.format(
      'if [ -f "%s" ]; then pid=$(cat "%s"); if kill -0 "$pid" 2>/dev/null && ps -p "$pid" -o args= 2>/dev/null | grep -q "rex-forge-watcher"; then exit 0; fi; fi; nohup rex do "%s" --all >"%s" 2>&1 </dev/null & echo $! > "%s"',
      PID_FILE, PID_FILE, WATCHER_LUA, WATCHER_LOG, PID_FILE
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

local function stop_watcher()
  if IS_WIN then
    local pid_q = ps_quote(PID_FILE)
    local ps_cmd = string.format(
      'if (Test-Path %s) { $old = Get-Content %s -ErrorAction SilentlyContinue; if ($old) { Stop-Process -Id $old -ErrorAction SilentlyContinue }; Remove-Item %s -Force -ErrorAction SilentlyContinue }',
      pid_q, pid_q, pid_q
    )
    rex.exec({ "powershell.exe", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps_cmd }, { env = EXEC_ENV, timeout = 5 })
    return
  end
  rex.exec({
    "/bin/sh", "-c",
    string.format('if [ -f "%s" ]; then kill "$(cat "%s")" 2>/dev/null || true; rm -f "%s"; fi', PID_FILE, PID_FILE, PID_FILE),
  }, { timeout = 5 })
end

rex.action{
  name = "forge_watcher_stop",
  title = "Stop Forge Auto-Preview Watcher",
  description = "Stop the background selection/link watcher for rex-forge",
  category = "Forge",
  keywords = "github gitlab watcher stop",
  run = function()
    stop_watcher()
  end,
}

local function read_bound_key(action_name, fallback)
  local f = io.open(INIT_LUA_FILE, "r")
  if not f then return fallback end
  local text = f:read("*a")
  f:close()
  if not text then return fallback end
  local pat = 'rex%.bind%(%s*["\']([^"\']+)["\']%s*,%s*["\']' .. action_name .. '["\']%s*%)'
  return text:match(pat) or fallback
end

local function update_bound_key(action_name, new_key)
  local trimmed = type(new_key) == "string" and new_key:match("^%s*(.-)%s*$") or ""
  if trimmed == "" then return false, "Keybinding cannot be empty" end
  local f = io.open(INIT_LUA_FILE, "r")
  local prev = f and f:read("*a") or ""
  if f then f:close() end

  local new_line = string.format('rex.bind(%q, %q)', trimmed, action_name)
  local pat = 'rex%.bind%(%s*["\'][^"\']+["\']%s*,%s*["\']' .. action_name .. '["\']%s*%)'
  local updated, count = prev:gsub(pat, new_line, 1)
  if count == 0 then
    if prev ~= "" and prev:sub(-1) ~= "\n" then
      updated = prev .. "\n" .. new_line .. "\n"
    else
      updated = prev .. new_line .. "\n"
    end
  end

  local wf = io.open(INIT_LUA_FILE, "w")
  if not wf then return false, "Cannot write " .. INIT_LUA_FILE end
  wf:write(updated)
  wf:close()

  local check_argv = IS_WIN and { "cmd.exe", "/c", "rex config check" } or { "/bin/sh", "-c", "rex config check" }
  local reload_argv = IS_WIN and { "cmd.exe", "/c", "rex config reload" } or { "/bin/sh", "-c", "rex config reload" }
  local chk = rex.exec(check_argv, { env = EXEC_ENV, timeout = 5 })
  if not chk or chk.code ~= 0 then
    local rf = io.open(INIT_LUA_FILE, "w")
    if rf then
      rf:write(prev)
      rf:close()
    end
    local err = (chk and chk.stderr or ""):match("^%s*([^\r\n]+)") or "Invalid keybinding"
    return false, err
  end

  rex.exec(reload_argv, { env = EXEC_ENV, timeout = 5 })
  return true, nil
end

rex.action{
  name = "forge_settings",
  title = "Forge Settings",
  description = "Configure rex-forge hotkeys, preview mode, split layout, watcher, and runtime",
  category = "Forge",
  keywords = "github gitlab forge settings preferences config hotkey keybinding shortcut split floating watcher bun node",
  run = function()
    while true do
      local cfg = get_config()
      local saved = load_saved_settings()
      local pick_key = read_bound_key("forge_pick", IS_WIN and "ctrl+shift+i" or "cmd+shift+i")
      local mine_key = read_bound_key("forge_mine", IS_WIN and "ctrl+shift+m" or "cmd+shift+m")
      local choice = rex.ui.pick{
        title = "Forge Settings (Enter to edit)",
        items = {
          { id = "pick_key", title = "Hotkey: Pick Issue / PR / MR", subtitle = "Shortcut for forge_pick in " .. INIT_LUA_FILE, detail = pick_key },
          { id = "mine_key", title = "Hotkey: My Issues & PRs/MRs", subtitle = "Shortcut for forge_mine in " .. INIT_LUA_FILE, detail = mine_key },
          { id = "mode", title = "Preview Mode", subtitle = "Open references in split pane or floating layer", detail = cfg.mode },
          { id = "direction", title = "Split Direction", subtitle = "Side relative to current pane", detail = cfg.direction },
          { id = "ratio", title = "Split Ratio", subtitle = "Fraction of window width or height", detail = tostring(cfg.ratio) },
          { id = "focus", title = "Focus Preview on Open", subtitle = "Move focus to the preview pane automatically", detail = cfg.focus and "on" or "off" },
          { id = "auto_start_watcher", title = "Auto-Start Watcher", subtitle = "Run background selection & link watcher on Rex load", detail = cfg.auto_start_watcher and "on" or "off" },
          { id = "watch_selection", title = "Watch Selection & OSC 52 Copy", subtitle = "Auto-preview concise #N / !N / URL when selected", detail = cfg.watch_selection and "on" or "off" },
          { id = "watch_url", title = "Watch URL Clicks", subtitle = "Open preview pane when clicking GitHub/GitLab links", detail = cfg.watch_url and "on" or "off" },
          { id = "node", title = "TS Runtime", subtitle = "Executable used to run rex-forge.ts (node or bun)", detail = cfg.raw_node },
          { id = "reset", title = "Reset to Defaults", subtitle = "Remove overrides in " .. SETTINGS_FILE, detail = "" },
        },
      }
      if not choice or type(choice) ~= "string" then
        return
      end

      if choice == "pick_key" then
        local v = rex.ui.input{
          title = "Hotkey for Pick Issue / PR / MR",
          placeholder = "Current: " .. pick_key .. " (e.g. cmd+shift+i, ctrl+alt+i)",
        }
        if type(v) == "string" and v ~= "" then
          local ok, err = update_bound_key("forge_pick", v)
          if not ok then error(err, 0) end
        end
      elseif choice == "mine_key" then
        local v = rex.ui.input{
          title = "Hotkey for My Issues & PRs/MRs",
          placeholder = "Current: " .. mine_key .. " (e.g. cmd+shift+m, ctrl+alt+m)",
        }
        if type(v) == "string" and v ~= "" then
          local ok, err = update_bound_key("forge_mine", v)
          if not ok then error(err, 0) end
        end
      elseif choice == "mode" then
        local v = rex.ui.pick{
          title = "Preview Mode",
          items = {
            { id = "split", title = "split", subtitle = "Reusable split pane in the current tab" },
            { id = "floating", title = "floating", subtitle = "Floating overlay layer" },
          },
        }
        if type(v) == "string" then
          saved.mode = v
          save_settings(saved)
          if cfg.auto_start_watcher then start_watcher(true) end
        end
      elseif choice == "direction" then
        local v = rex.ui.pick{
          title = "Split Direction",
          items = {
            { id = "right", title = "right" },
            { id = "left", title = "left" },
            { id = "below", title = "below" },
            { id = "above", title = "above" },
          },
        }
        if type(v) == "string" then
          saved.direction = v
          save_settings(saved)
          if cfg.auto_start_watcher then start_watcher(true) end
        end
      elseif choice == "ratio" then
        local v = rex.ui.pick{
          title = "Split Ratio (0.2..0.8)",
          items = {
            { id = "0.35", title = "0.35", subtitle = "Compact" },
            { id = "0.42", title = "0.42", subtitle = "Default" },
            { id = "0.5", title = "0.50", subtitle = "Half screen" },
            { id = "0.6", title = "0.60", subtitle = "Wide" },
          },
          allow_other = true,
        }
        local raw = type(v) == "table" and v.text or v
        local num = tonumber(raw)
        if num and num >= 0.2 and num <= 0.8 then
          saved.ratio = num
          save_settings(saved)
          if cfg.auto_start_watcher then start_watcher(true) end
        end
      elseif choice == "focus" then
        saved.focus = not cfg.focus
        save_settings(saved)
        if cfg.auto_start_watcher then start_watcher(true) end
      elseif choice == "auto_start_watcher" then
        saved.auto_start_watcher = not cfg.auto_start_watcher
        save_settings(saved)
        if saved.auto_start_watcher then
          start_watcher(true)
        else
          stop_watcher()
        end
      elseif choice == "watch_selection" then
        saved.watch_selection = not cfg.watch_selection
        save_settings(saved)
        if cfg.auto_start_watcher then start_watcher(true) end
      elseif choice == "watch_url" then
        saved.watch_url = not cfg.watch_url
        save_settings(saved)
        if cfg.auto_start_watcher then start_watcher(true) end
      elseif choice == "node" then
        local v = rex.ui.pick{
          title = "TS Runtime",
          items = {
            { id = "node", title = "node", subtitle = "Node.js 22.18+ with NODE_COMPILE_CACHE (~55ms)" },
            { id = "bun", title = "bun", subtitle = "Bun native TS runtime (~15ms)" },
          },
          allow_other = true,
        }
        local raw = type(v) == "table" and v.text or v
        if type(raw) == "string" and raw ~= "" then
          saved.node = raw
          save_settings(saved)
          if cfg.auto_start_watcher then start_watcher(true) end
        end
      elseif choice == "reset" then
        os.remove(SETTINGS_FILE)
        local fresh = get_config()
        if fresh.auto_start_watcher then
          start_watcher(true)
        else
          stop_watcher()
        end
      end
    end
  end,
}

if get_config().auto_start_watcher then
  start_watcher(false)
end
