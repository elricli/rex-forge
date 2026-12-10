# rex-forge

**English** | [简体中文](./README.zh-CN.md)

**GitHub & GitLab Issue / PR / MR Preview Pane for [Rex](https://www.superlogical.com/rex/docs) Terminal.**

Pick, select, or click any `#123`, `!45`, `owner/repo#123`, `group/sub/repo!45`, or full GitHub / GitLab URL in Rex terminal to open details & diffs in a **reusable split or floating pane** — powered directly by your local `gh` and `glab` CLI logins with zero extra tokens.

---

## Features

- **Dual-Platform & Dual-VCS, Zero Token Setup**: Reuses your authenticated `gh` (GitHub / GitHub Enterprise) and `glab` (GitLab / self-hosted GitLab with nested subgroups). Auto-detects repositories from **Git** (`.git` & worktrees) and **Jujutsu** (`.jj` colocated, non-colocated, and secondary workspaces).
- **Smart Picker (`cmd+shift+i`)**:
  - Scans the current terminal pane for `#123`, `!45`, cross-repo references, and full URLs (including CJK fullwidth punctuation boundaries).
  - Deduplicates shorthand + URL, batch-verifies existence via GitHub GraphQL / GitLab API, and shows full titles with type, number, and state (`open` / `closed` / `merged` / `draft`).
  - Backed by stale-while-revalidate caching, background pre-warming in the watcher, and Node.js `NODE_COMPILE_CACHE` (~55 ms warm opens; also works with `bun` at ~15 ms).
  - Supports typing any `#123`, `!45`, `owner/repo#123`, or URL directly — validates existence before opening a pane and shows an inline Rex error if not found.
- **My Issues & PRs/MRs Dashboard (`cmd+shift+m`)**:
  - Opens an adaptive Master-Detail TUI for the current repository showing items created by, assigned to, or involving you.
  - Wide floating view (`cols >= 100`) renders a left list + right live detail/diff preview; narrow panes switch cleanly between list and detail.
  - Filter tabs (`1`–`5`: All / Assigned / Created / PR-MR / Issues), `/` fuzzy search, `a` toggle closed items, `j/k` or `ctrl+n/p` navigation.
- **Auto-Preview Background Watcher**:
  - Auto-starts on Rex load (a single background process across all sessions).
  - Reacts to mouse selection (`terminal.selection_copied`), TUI OSC 52 clipboard copy (`terminal.clipboard_written`, e.g. `agy`, `claude`, `nvim`, `tmux`), and link clicks (`terminal.url_clicked`).
- **Single Reusable Pane per Tab**:
  - Picking or selecting different references in the same tab hot-reloads the existing preview pane via `SIGUSR1` instead of spawning cluttered splits.
- **Interactive Detail & Diff TUI**:
  - Animated loading spinner with elapsed timer while fetching details or diffs.
  - Displays status badges, author, branches, diff stats, review decision, labels, GitHub Actions / CI checks, PR reviews, Markdown body, and comments (with 5-minute item caching for instant switching).
  - Keys: `j/k` scroll, `d` toggle Diff, `o` open in browser, `c` copy URL, `r` force refresh, `q` quit.
- **Zero Runtime Dependencies & Cross-Platform**: Native TypeScript (Node.js 22.18+, typechecked with TypeScript 7.1 RC via `pnpm`) + thin Rex Lua glue. Works on **macOS, Windows, and Linux** (`%APPDATA%\rex` + `fs.watch` hot-reload + PowerShell watcher on Windows, `pbcopy`/`clip`/`wl-copy`/`xclip` clipboard).

---

## Requirements

- [Rex](https://www.superlogical.com/rex/docs) terminal & `rex` CLI
- Node.js `>= 22.18.0` (native TypeScript execution)
- [`gh`](https://cli.github.com/) (GitHub) and/or [`glab`](https://gitlab.com/gitlab-org/cli) (GitLab), already authenticated
- `pnpm` (for development / typechecking)

---

## Installation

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

## Configuration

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
rex.bind("cmd+shift+m", "forge_mine")
```

### Rex Command Palette Actions

| Action | Description |
| --- | --- |
| `forge_pick` | Pick an Issue / PR / MR from the current pane (`cmd+shift+i` on macOS, `ctrl+shift+i` on Windows/Linux) |
| `forge_mine` | Browse your created, assigned, and involved Issues & PRs/MRs (`cmd+shift+m` on macOS, `ctrl+shift+m` on Windows/Linux) |
| `forge_settings` | Interactive settings menu (hotkeys, preview mode, split layout, watcher, and `node`/`bun` runtime) |
| `forge_input` | Type an Issue / PR / MR number or URL manually |
| `forge_watcher_start` | Start or restart the background auto-preview watcher |
| `forge_watcher_stop` | Stop the background watcher |

---

## CLI Usage

```sh
# Preview directly in the current terminal
node bin/rex-forge.ts view '#123'
node bin/rex-forge.ts view 'https://github.com/cli/cli/issues/1'

# Open or hot-reload a Rex preview pane
node bin/rex-forge.ts open '#123' --mode split
node bin/rex-forge.ts open '!45' --mode floating

# Open the My Issues & PRs/MRs dashboard TUI for the current repo
node bin/rex-forge.ts mine
```

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
```

## License

MIT
