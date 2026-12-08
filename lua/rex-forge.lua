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
local TITLE_CACHE_FILE = "/tmp/rex-forge-title-cache.json"
local FRESH_POSITIVE_TTL_S = 5 * 60
local STALE_POSITIVE_TTL_S = 24 * 60 * 60
local NEGATIVE_CACHE_TTL_S = 30 * 60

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

local function read_file_text(file_path)
  local f = io.open(file_path, "r")
  if not f then return nil end
  local content = f:read("*a")
  f:close()
  return content
end

local function normalize_path_segments(p)
  local is_abs = p:sub(1, 1) == "/"
  local stack = {}
  for seg in p:gmatch("[^/]+") do
    if seg == ".." then
      if #stack > 0 then table.remove(stack) end
    elseif seg ~= "." and seg ~= "" then
      table.insert(stack, seg)
    end
  end
  local joined = table.concat(stack, "/")
  return is_abs and ("/" .. joined) or joined
end

local function resolve_rel_path(base_dir, rel)
  if not rel or rel == "" then return base_dir end
  if rel:sub(1, 1) == "/" then return normalize_path_segments(rel) end
  return normalize_path_segments(base_dir .. "/" .. rel)
end

local function normalize_pwd(raw)
  if type(raw) ~= "string" then return nil end
  local trimmed = raw:match("^%s*(.-)%s*$")
  if not trimmed or trimmed == "" then return nil end
  if trimmed:sub(1, 7) == "file://" then
    local p = trimmed:match("^file://[^/]*(/.*)$") or trimmed:sub(8)
    p = p:gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end)
    return p
  end
  return trimmed
end

local function parse_git_remote_url(remote_url)
  if type(remote_url) ~= "string" then return nil end
  local trimmed = remote_url:match("^%s*(.-)%s*$")
  if not trimmed or trimmed == "" then return nil end

  local host, path_part
  if not trimmed:find("://", 1, true) then
    host, path_part = trimmed:match("^[^@]+@([^:/]+):(.+)$")
    if not host then
      host, path_part = trimmed:match("^([^:/]+):(.+)$")
    end
  else
    host, path_part = trimmed:match("^%a[%w+.-]*://[^/@]*@?([^/]+)/(.+)$")
  end
  if not host or not path_part then return nil end

  path_part = path_part:gsub("^/+", ""):gsub("/+$", ""):gsub("%.git$", "")
  if not path_part:find("/", 1, true) then return nil end

  local lower_host = host:lower()
  local _, slash_count = path_part:gsub("/", "")
  local platform = "github"
  if lower_host:find("gitlab", 1, true) or (lower_host:sub(1, 4) == "git." and slash_count > 1) then
    platform = "gitlab"
  elseif lower_host:find("github", 1, true) then
    platform = "github"
  elseif slash_count > 1 then
    platform = "gitlab"
  end

  return { host = host, repo = path_part, platform = platform }
end

local function read_remote_from_git_config(git_dir)
  local text = read_file_text(git_dir .. "/config")
  if not text then return nil end
  local remotes = {}
  local first_remote = nil
  local current = nil
  for raw_line in text:gmatch("[^\r\n]+") do
    local line = raw_line:match("^%s*(.-)%s*$")
    if line ~= "" and line:sub(1, 1) ~= "#" and line:sub(1, 1) ~= ";" then
      if line:sub(1, 1) == "[" then
        current = line:match('^%[remote%s+"([^"]+)"%]$')
      elseif current then
        local k, v = line:match("^([^=]+)=(.*)$")
        if k and k:match("^%s*(.-)%s*$") == "url" then
          local url = v:match("^%s*(.-)%s*$")
          remotes[current] = url
          if not first_remote then first_remote = url end
        end
      end
    end
  end
  return remotes["origin"] or remotes["upstream"] or first_remote
end

local function find_git_dir_fast(start_dir)
  local dir = normalize_path_segments(start_dir)
  while dir and dir ~= "" do
    -- 1. Standard .git directory
    if read_file_text(dir .. "/.git/config") then
      return dir .. "/.git"
    end
    -- 2. Git worktree / submodule (.git file with gitdir:)
    local dot_git = read_file_text(dir .. "/.git")
    if dot_git then
      local gd = dot_git:match("gitdir:%s*([^\r\n]+)")
      if gd then
        local resolved = resolve_rel_path(dir, gd:match("^%s*(.-)%s*$"))
        local common = read_file_text(resolved .. "/commondir")
        if common then
          resolved = resolve_rel_path(resolved, common:match("^%s*(.-)%s*$"))
        end
        if read_file_text(resolved .. "/config") then
          return resolved
        end
      end
    end
    -- 3. Jujutsu (.jj) repo or secondary jj workspace
    local jj_repo_dir = dir .. "/.jj/repo"
    local jj_repo_file = read_file_text(jj_repo_dir)
    if jj_repo_file then
      local target = jj_repo_file:match("^%s*([^\r\n]+)")
      if target and target ~= "" then
        jj_repo_dir = resolve_rel_path(dir .. "/.jj", target)
      end
    end
    local store_dir = jj_repo_dir .. "/store"
    local git_target = read_file_text(store_dir .. "/git_target")
    if git_target then
      local rel = git_target:match("^%s*([^\r\n]+)")
      if rel and rel ~= "" then
        local resolved = resolve_rel_path(store_dir, rel)
        if read_file_text(resolved .. "/config") then
          return resolved
        end
      end
    elseif read_file_text(store_dir .. "/git/config") then
      return store_dir .. "/git"
    end

    local parent = dir:match("^(.+)/[^/]+$")
    if not parent or parent == dir then break end
    dir = parent
  end
  return nil
end

local function detect_repo_fast(raw_pwd)
  local pwd = normalize_pwd(raw_pwd)
  if not pwd then return nil end
  local git_dir = find_git_dir_fast(pwd)
  if not git_dir then return nil end
  local remote_url = read_remote_from_git_config(git_dir)
  if not remote_url then return nil end
  return parse_git_remote_url(remote_url)
end

local SOURCE_EXTS = {
  js = true, ts = true, jsx = true, tsx = true, py = true, go = true, rs = true,
  rb = true, java = true, c = true, cpp = true, h = true, md = true, json = true,
  yaml = true, yml = true, toml = true, lua = true, sh = true, css = true, html = true,
}

local function is_ident_byte(b)
  if not b then return false end
  return (b >= 48 and b <= 57) or (b >= 65 and b <= 90) or (b >= 97 and b <= 122) or b == 95
end

local function is_hex_byte(b)
  if not b then return false end
  return (b >= 48 and b <= 57) or (b >= 65 and b <= 70) or (b >= 97 and b <= 102)
end

local function trim_url_tail(u)
  -- Strip trailing ASCII and common UTF-8 CJK punctuation
  local prev
  repeat
    prev = u
    u = u:gsub("[%.,;:!%?)%]'\">}`]+$", "")
    for _, suf in ipairs({ "，", "。", "、", "：", "；", "！", "？", "（", "）", "【", "】", "《", "》", "「", "」", "『", "』", "“", "”", "‘", "’" }) do
      if #u >= #suf and u:sub(-#suf) == suf then
        u = u:sub(1, #u - #suf)
      end
    end
  until u == prev
  return u
end

local function parse_forge_url_fast(raw_url)
  local cleaned = trim_url_tail(raw_url)
  local proto, host, pathname = cleaned:match("^(https?)://([^/%s]+)(/[^%s]*)$")
  if not proto or not host or not pathname then return nil end
  pathname = pathname:gsub("/+$", "")

  local gl_repo, gl_sec, gl_num = pathname:match("^/(.+)/%-/(issues)/(%d+)")
  if not gl_repo then
    gl_repo, gl_sec, gl_num = pathname:match("^/(.+)/%-/(merge_requests)/(%d+)")
  end
  if gl_repo then
    local n = tonumber(gl_num)
    local kind = gl_sec == "merge_requests" and "mr" or "issue"
    return {
      raw = cleaned,
      platform = "gitlab",
      host = host,
      repo = gl_repo,
      kind = kind,
      number = n,
      url = string.format("%s://%s/%s/-/%s/%d", proto, host, gl_repo, gl_sec, n),
      key = string.format("gitlab:%s/%s:%s:%d", host, gl_repo, kind, n),
    }
  end

  local gh_owner, gh_name, gh_sec, gh_num = pathname:match("^/([^/]+)/([^/]+)/(issues)/(%d+)")
  if not gh_owner then
    gh_owner, gh_name, gh_sec, gh_num = pathname:match("^/([^/]+)/([^/]+)/(pull)/(%d+)")
  end
  if gh_owner then
    local n = tonumber(gh_num)
    local repo = gh_owner .. "/" .. gh_name
    local kind = gh_sec == "pull" and "pr" or "issue"
    return {
      raw = cleaned,
      platform = "github",
      host = host,
      repo = repo,
      kind = kind,
      number = n,
      url = string.format("%s://%s/%s/%s/%d", proto, host, repo, gh_sec, n),
      key = string.format("github:%s/%s:%s:%d", host, repo, kind, n),
    }
  end

  local gl_leg_repo, gl_leg_num = pathname:match("^/(.+)/merge_requests/(%d+)")
  if gl_leg_repo then
    local n = tonumber(gl_leg_num)
    return {
      raw = cleaned,
      platform = "gitlab",
      host = host,
      repo = gl_leg_repo,
      kind = "mr",
      number = n,
      url = string.format("%s://%s/%s/-/merge_requests/%d", proto, host, gl_leg_repo, n),
      key = string.format("gitlab:%s/%s:mr:%d", host, gl_leg_repo, n),
    }
  end

  return nil
end

local function extract_refs_fast(text, repo_ctx)
  if type(text) ~= "string" or text == "" then return {} end
  if #text > 262144 then
    text = text:sub(#text - 262143)
  end
  if text:find("\27", 1, true) then
    text = text:gsub("\27%[[0-?]*[ -/]*[@-~]", "")
  end

  local default_platform = (repo_ctx and repo_ctx.platform) or "github"
  local default_host = (repo_ctx and repo_ctx.host) or (default_platform == "gitlab" and "gitlab.com" or "github.com")
  local default_repo = repo_ctx and repo_ctx.repo or nil

  local found = {}
  local line_idx = 0
  for line in (text .. "\n"):gmatch("(.-)\r?\n") do
    line_idx = line_idx + 1
    local has_hash = line:find("#", 1, true) ~= nil
    local has_bang = line:find("!", 1, true) ~= nil
    local has_proto = line:find("://", 1, true) ~= nil
    if has_hash or has_bang or has_proto then
      local occupied = {}
      local function overlaps(s, e)
        for _, span in ipairs(occupied) do
          if math.max(span[1], s) < math.min(span[2], e) then return true end
        end
        return false
      end

      -- 1. Full URLs
      if has_proto then
        local pos = 1
        while true do
          local s, e, raw_u = line:find("(https?://[^%s<>\"'`%)%]}]+)", pos)
          if not s then break end
          pos = e + 1
          local parsed = parse_forge_url_fast(raw_u)
          if parsed then
            table.insert(occupied, { s, s + #parsed.raw })
            parsed.line = line_idx
            parsed.context = line:match("^%s*(.-)%s*$"):sub(1, 90)
            parsed.source = "url"
            table.insert(found, parsed)
          end
        end
      end

      -- 2. Cross-repo shorthand: owner/repo#123 or group/sub/repo!45
      if (has_hash or has_bang) and line:find("/", 1, true) then
        local pos = 1
        while true do
          local s, e, repo_part, sigil, digits = line:find("([%w_%.%-]+/[%w_%.%-%/]+)([#!])(%d+)", pos)
          if not s then break end
          pos = e + 1
          local prev_b = s > 1 and line:byte(s - 1) or nil
          local next_b = e < #line and line:byte(e + 1) or nil
          local n = tonumber(digits)
          local ext = repo_part:match("%.([%a]+)$")
          local is_source_ext = ext and SOURCE_EXTS[ext:lower()]
          if not overlaps(s, e + 1)
            and not is_ident_byte(prev_b) and prev_b ~= 46 and prev_b ~= 47 and prev_b ~= 45
            and not is_ident_byte(next_b)
            and #digits <= 6 and n and n > 0
            and not is_source_ext
          then
            local _, slashes = repo_part:gsub("/", "")
            local platform = (sigil == "!" or slashes > 1) and "gitlab" or default_platform
            local host = platform == default_platform and default_host or (platform == "gitlab" and "gitlab.com" or "github.com")
            local kind = sigil == "!" and "mr" or (platform == "gitlab" and "issue" or "auto")
            table.insert(occupied, { s, e + 1 })
            table.insert(found, {
              raw = repo_part .. sigil .. digits,
              platform = platform,
              host = host,
              repo = repo_part,
              kind = kind,
              number = n,
              line = line_idx,
              context = line:match("^%s*(.-)%s*$"):sub(1, 90),
              source = "cross-repo",
              key = string.format("%s:%s/%s:%s:%d", platform, host, repo_part, kind, n),
            })
          end
        end
      end

      -- 3. Local shorthand: #123 or !45
      if has_hash or has_bang then
        local pos = 1
        while true do
          local s, e, sigil, digits = line:find("([#!])(%d+)", pos)
          if not s then break end
          pos = e + 1
          local prev_b = s > 1 and line:byte(s - 1) or nil
          local next_b = e < #line and line:byte(e + 1) or nil
          local n = tonumber(digits)
          local ok_boundary = not is_ident_byte(prev_b) and prev_b ~= 38 and prev_b ~= 35 and not is_ident_byte(next_b)
          local is_hex = false
          if sigil == "#" then
            if is_hex_byte(next_b) then
              is_hex = true
            elseif #digits == 6 then
              local before = line:sub(math.max(1, s - 20), s - 1):lower()
              if before:find("color") or before:find("bg") or before:find("fg") or before:find("hex") or before:find("fill") or before:find("border") or before:find("background") then
                is_hex = true
              end
            end
          end
          if ok_boundary and not is_hex and not overlaps(s, e + 1)
            and #digits <= 6 and n and n > 0
            and not (sigil == "!" and default_platform ~= "gitlab")
          then
            local platform = sigil == "!" and "gitlab" or default_platform
            local host = default_host
            local kind = sigil == "!" and "mr" or (platform == "gitlab" and "issue" or "auto")
            table.insert(occupied, { s, e + 1 })
            table.insert(found, {
              raw = sigil .. digits,
              platform = platform,
              host = host,
              repo = default_repo,
              kind = kind,
              number = n,
              line = line_idx,
              context = line:match("^%s*(.-)%s*$"):sub(1, 90),
              source = "shorthand",
              key = string.format("%s:%s/%s:%s:%d", platform, host, default_repo or "_local", kind, n),
            })
          end
        end
      end
    end
  end

  local by_key = {}
  local deduped = {}
  for i = #found, 1, -1 do
    local item = found[i]
    local host_repo = (item.host .. "/" .. (item.repo or "_local")):lower()
    local dkey = item.platform == "github"
      and ("github:" .. host_repo .. ":" .. tostring(item.number))
      or (item.platform .. ":" .. host_repo .. ":" .. item.kind .. ":" .. tostring(item.number))
    local existing = by_key[dkey]
    if existing then
      if existing.kind == "auto" and item.kind ~= "auto" then
        existing.kind = item.kind
        existing.key = item.key
      end
      if not existing.url and item.url then
        existing.url = item.url
      end
    else
      by_key[dkey] = item
      table.insert(deduped, item)
    end
  end
  return deduped
end

local function try_fast_lua_scan(text, pwd, cfg)
  local repo_ctx = detect_repo_fast(pwd)
  local refs = extract_refs_fast(text, repo_ctx)
  local candidates = {}
  for _, r in ipairs(refs) do
    if r.repo and r.repo ~= "" then
      table.insert(candidates, r)
      if #candidates >= 20 then break end
    end
  end
  if #candidates == 0 then
    return {}
  end

  local raw_cache = read_file_text(TITLE_CACHE_FILE)
  if not raw_cache or raw_cache == "" then return nil end
  local ok, cache = pcall(rex.json.decode, raw_cache)
  if not ok or type(cache) ~= "table" then return nil end

  local now_s = os.time()
  local verified = {}
  local stale = {}

  for _, r in ipairs(candidates) do
    local ckey = string.format(
      "%s:%s/%s:%s:%d",
      r.platform,
      r.host,
      r.repo,
      r.platform == "gitlab" and r.kind or "any",
      r.number
    ):lower()
    local entry = cache[ckey]
    if type(entry) ~= "table" or type(entry.exists) ~= "boolean" or type(entry.ts) ~= "number" then
      return nil
    end
    local age_s = now_s - math.floor(entry.ts / 1000)
    if entry.exists then
      if age_s >= STALE_POSITIVE_TTL_S or not entry.state then
        return nil
      end
      if entry.title then r.title = entry.title end
      if entry.state then r.state = entry.state end
      if r.kind == "auto" and entry.kind then r.kind = entry.kind end
      if not r.url and entry.url then r.url = entry.url end
      table.insert(verified, r)
      if age_s >= FRESH_POSITIVE_TTL_S then
        table.insert(stale, r)
      end
    else
      if age_s >= NEGATIVE_CACHE_TTL_S then
        return nil
      end
    end
  end

  if #stale > 0 then
    local lines = {}
    for _, r in ipairs(stale) do
      local sigil = (r.platform == "gitlab" and r.kind == "mr") and "!" or "#"
      table.insert(lines, r.url or string.format("%s%s%d", r.repo, sigil, r.number))
    end
    local warm_cmd = string.format(
      'nohup "%s" "%s" warm %s >/dev/null 2>&1 </dev/null &',
      cfg.node,
      CLI_BIN,
      (pwd and pwd ~= "") and string.format('--cwd "%s"', pwd:gsub('"', '\\"')) or ""
    )
    rex.exec({ "/bin/sh", "-c", warm_cmd }, { env = { PATH = SAFE_PATH }, stdin = table.concat(lines, "\n"), timeout = 2 })
  end

  return verified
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

  local res = rex.exec(argv, { env = { PATH = SAFE_PATH }, timeout = 15 })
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

  local refs = try_fast_lua_scan(text, pwd, cfg)
  if refs == nil then
    refs = {}
    local scan_argv = { cfg.node, CLI_BIN, "scan", "--with-titles", "--verify" }
    if pwd ~= "" then
      table.insert(scan_argv, "--cwd")
      table.insert(scan_argv, pwd)
    end

    local res = rex.exec(scan_argv, { env = { PATH = SAFE_PATH }, stdin = text, timeout = 6 })
    if res and res.stdout and res.stdout ~= "" then
      local ok, decoded = pcall(rex.json.decode, res.stdout)
      if ok and type(decoded) == "table" and type(decoded.refs) == "table" then
        refs = decoded.refs
      end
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
