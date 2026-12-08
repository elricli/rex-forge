# rex-forge

**GitHub & GitLab Issue / PR / MR Preview Pane for [Rex](https://www.superlogical.com/rex/docs) Terminal.**

Pick, select, or click any `#123`, `!45`, `owner/repo#123`, `group/sub/repo!45`, or full GitHub / GitLab URL in Rex terminal to open details & diffs in a **reusable split or floating pane** — powered directly by your local `gh` and `glab` CLI logins with zero extra tokens.

> 在 [Rex](https://www.superlogical.com/rex/docs) 终端中一键拾取、鼠标选中或点击 GitHub（`gh`）与 GitLab（`glab`）的 Issue / PR / MR 编号或链接，在**同 Tab 复用的右侧分屏（或浮窗）Pane** 中查看详情、评论与 Diff。

---

## Features / 特性

- **Dual-Platform, Zero Token Setup / 双平台零配置**：Reuses your authenticated `gh` (GitHub / GitHub Enterprise) and `glab` (GitLab / self-hosted GitLab with nested subgroups).
- **Smart Picker (`cmd+shift+i`) / 快捷键拾取列表**：
  - Scans the current terminal pane for `#123`, `!45`, cross-repo refs, and full URLs.
  - Deduplicates shorthand + URL for the same item, fetches real Issue/PR/MR titles in parallel (with a 5-minute local cache), and displays clean compact entries (no truncated full URLs).
  - Supports typing any `#123`, `!45`, `owner/repo#123`, or URL directly.
- **Auto-Preview Background Watcher / 自动预览监听**：
  - Auto-starts on Rex load (unique background process across all sessions).
  - Reacts to mouse selection (`terminal.selection_copied`), TUI OSC 52 copy (`terminal.clipboard_written`, e.g. `agy`, `claude`, `nvim`, `tmux`), and link clicks (`terminal.url_clicked`).
- **Single Reusable Pane per Tab / 同 Tab 单例复用**：
  - Clicking or picking different references in the same tab hot-reloads the existing preview pane via `SIGUSR1` instead of spawning cluttered splits.
- **Interactive Detail & Diff TUI / 交互式详情与 Diff 视图**：
  - Shows status badges, author, branches, diff stats, review decision, labels, CI checks, Markdown body, and comments.
  - Keys: `j/k` scroll, `d` toggle Diff, `o` open in browser, `c` copy URL, `r` refresh, `q` quit.
- **Zero Runtime Dependencies / 零运行时依赖**：Native TypeScript (Node.js 22.18+ / TypeScript 7.1 RC typecheck via `pnpm`) + thin Rex Lua glue.

---

## Requirements / 环境要求

- [Rex](https://www.superlogical.com/rex/docs) terminal & `rex` CLI
- Node.js `>= 22.18.0` (native TypeScript execution)
- [`gh`](https://cli.github.com/) (GitHub) and/or [`glab`](https://gitlab.com/gitlab-org/cli) (GitLab), already authenticated
- `pnpm` (for development / typechecking)

---

## Installation / 安装

```sh
git clone https://github.com/elricli/rex-forge.git
cd rex-forge

# Install into ~/.config/rex/init.lua (default hotkey: cmd+shift+i)
node install.ts

# Or use a custom hotkey:
node install.ts ctrl+alt+i
```

The installer backs up `~/.config/rex/init.lua`, appends `dofile(...)` and `rex.bind(...)`, and runs `rex config check && rex config reload` (automatically rolling back if validation fails).

---

## Configuration / 自定义配置

Set `_G.REX_FORGE_CONFIG` in `~/.config/rex/init.lua` **before** `dofile(...)`:

```lua
_G.REX_FORGE_CONFIG = {
  mode = "split",             -- "split" (default) or "floating"
  direction = "right",        -- "right" | "left" | "above" | "below"
  ratio = 0.42,               -- split pane ratio (0.2..0.8)
  focus = true,               -- focus preview pane when opened
  auto_start_watcher = true,  -- auto-start background watcher on Rex load
  watch_selection = true,     -- react to mouse selection & OSC 52 clipboard copy
  watch_url = true,           -- react to terminal URL clicks
}

dofile("/path/to/rex-forge/lua/rex-forge.lua")
rex.bind("cmd+shift+i", "forge_pick")
```

### Rex Command Palette Actions

| Action | Description |
| --- | --- |
| `forge_pick` | Pick an Issue / PR / MR from the current pane (`cmd+shift+i`) |
| `forge_input` | Type an Issue / PR / MR number or URL manually |
| `forge_watcher_start` | Start or restart the background auto-preview watcher |
| `forge_watcher_stop` | Stop the background watcher |

---

## CLI Usage / 命令行直接使用

```sh
# Preview directly in the current terminal
node bin/rex-forge.ts view '#123'
node bin/rex-forge.ts view 'https://github.com/cli/cli/issues/1'

# Open or hot-reload a Rex preview pane
node bin/rex-forge.ts open '#123' --mode split
node bin/rex-forge.ts open '!45' --mode floating
```

## Development / 开发

```sh
pnpm install
pnpm typecheck
pnpm test
```

## License

MIT
