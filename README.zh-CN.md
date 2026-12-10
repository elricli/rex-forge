# rex-forge

[English](./README.md) | **简体中文**

**面向 [Rex](https://www.superlogical.com/rex/docs) 终端的 GitHub & GitLab Issue / PR / MR 预览插件。**

在 Rex 终端中一键拾取、鼠标选中或点击任意 `#123`、`!45`、`owner/repo#123`、`group/sub/repo!45` 或完整的 GitHub / GitLab 链接，直接在**同 Tab 复用的右侧分屏（或浮窗）Pane** 中查看详情、评论与 Diff——直接复用本地已登录的 `gh` 与 `glab`，零额外 Token 配置。

---

## 特性

- **双平台 & Git / Jujutsu（`.jj`）双 VCS 支持，零 Token 配置**：直接复用本地已登录的 `gh`（GitHub / GitHub Enterprise）与 `glab`（GitLab / 自建 GitLab，支持多级 subgroup）；自动识别 **Git**（`.git` 与 worktree）以及 **Jujutsu**（`.jj` colocated、非 colocated 仓库与独立 jj workspace）。
- **智能快捷键 Picker（默认 `cmd+shift+i`）**：
  - 自动扫描当前终端屏幕中的 `#123`、`!45`、跨仓引用与完整 URL（兼容中文全角标点边界）。
  - 自动合并同一编号的简写与完整链接，通过 GitHub GraphQL / GitLab 批量接口校验存在性，展示完整标题、类型、编号与状态（`open` / `closed` / `merged` / `draft`）。
  - 配合后台 watcher 自动预热、stale-while-revalidate 缓存与 Node.js 原生 `NODE_COMPILE_CACHE`（热路径 ~55 ms；切换 `bun` 可达 ~15 ms），Lua 仅作极薄宿主适配层，逻辑统一收口在 TypeScript。
  - 支持直接手动输入任意编号或链接；打开前先校验存在性，不存在时直接提示错误、不会展开多余的空 Pane。
- **我的 Issue / PR / MR 看板（默认 `cmd+shift+m`）**：
  - 打开当前仓库中我创建的、指派给我的以及参与/评审的 Issue / PR / MR。
  - 自适应 Master-Detail 布局：宽屏浮窗（`cols >= 100`）左列表 + 右详情双栏联动，窄屏自动切为列表 ↔ 详情切换模式。
  - 支持 `1`–`5` 过滤标签（All / Assigned / Created / PR-MR / Issues）、`/` 实时模糊搜索、`a` 切换是否包含已关闭、`j/k` 或 `ctrl+n/p` 上下导航。
- **默认自启后台 Watcher**：
  - Rex 加载 `init.lua` 时自动拉起唯一一个跨 Session 后台监听进程。
  - 同时响应鼠标选中（`terminal.selection_copied`）、TUI 应用的 OSC 52 复制（`terminal.clipboard_written`，兼容 `agy`、`claude`、`nvim`、`tmux` 等）以及链接点击（`terminal.url_clicked`）。
- **同 Tab 单例复用 + 热更新**：
  - 在同一 Tab 多次切换查看不同编号时，通过 `SIGUSR1` 原地刷新已有预览 Pane，不会越开越乱。
- **交互式详情与 Diff 视图**：
  - 拉取详情与 Diff 时展示盲文 Loading 动画与已耗时计数，状态一目了然。
  - 展示状态徽章、作者、分支、Diff 统计、Review 状态、Labels、GitHub Actions / CI Checks、PR Reviews、Markdown 正文与评论（带 5 分钟详情缓存，来回切换秒开）。
  - 快捷键：`j/k` 滚动、`d` 切换 Diff、`o` 浏览器打开、`c` 复制链接、`r` 强制刷新、`q` 退出。
- **零运行时依赖 & 跨平台支持**：原生 TypeScript（Node.js 22.18+ 直接运行，开发期通过 `pnpm` + TypeScript 7.1 RC 类型检查）+ 极薄 Rex Lua 胶水层。完整支持 **macOS / Windows / Linux**（Windows 自动适配 `%APPDATA%\rex`、`fs.watch` 热刷新、PowerShell 后台 watcher 与 `clip` 剪贴板）。

---

## 环境要求

- [Rex](https://www.superlogical.com/rex/docs) 终端与 `rex` CLI
- Node.js `>= 22.18.0`（支持原生执行 TypeScript）
- 已完成登录认证的 [`gh`](https://cli.github.com/)（GitHub）和/或 [`glab`](https://gitlab.com/gitlab-org/cli)（GitLab）
- `pnpm`（用于开发和类型检查）

---

## 安装

```sh
git clone https://github.com/elricli/rex-forge.git
cd rex-forge

# 安装到 ~/.config/rex/init.lua（默认快捷键：cmd+shift+i）
node install.ts

# 或指定自定义快捷键：
node install.ts ctrl+alt+i
```

安装脚本会自动备份 `~/.config/rex/init.lua`，写入 `dofile(...)` 与 `rex.bind(...)`，并执行 `rex config check && rex config reload`（校验失败时自动回滚）。

---

## 自定义配置

在 `~/.config/rex/init.lua` 中，可在 `dofile(...)` **之前**设置 `_G.REX_FORGE_CONFIG`：

```lua
_G.REX_FORGE_CONFIG = {
  mode = "split",             -- "split"（默认右侧分屏）或 "floating"（浮窗）
  direction = "right",        -- "right" | "left" | "above" | "below"
  ratio = 0.42,               -- 分屏占比（0.2..0.8）
  focus = true,               -- 打开时是否聚焦到预览 Pane
  auto_start_watcher = true,  -- Rex 加载 init.lua 时默认自动启动 watcher
  watch_selection = true,     -- 是否响应鼠标选中与 OSC 52 剪贴板复制
  watch_url = true,           -- 是否响应终端内点击链接
}

dofile("/path/to/rex-forge/lua/rex-forge.lua")
rex.bind("cmd+shift+i", "forge_pick")
rex.bind("cmd+shift+m", "forge_mine")
```

### Rex 命令面板操作

| Action | 说明 |
| --- | --- |
| `forge_pick` | 从当前终端 Pane 拾取 Issue / PR / MR（macOS `cmd+shift+i`，Windows/Linux `ctrl+shift+i`） |
| `forge_mine` | 查看当前仓库我创建的 / 指派给我的 / 参与的 Issue & PR/MR（macOS `cmd+shift+m`，Windows/Linux `ctrl+shift+m`） |
| `forge_settings` | 交互式设置面板（修改快捷键、预览模式、分屏方向/比例、watcher 开关及 `node`/`bun` 运行时） |
| `forge_input` | 手动输入 Issue / PR / MR 编号或 URL |
| `forge_watcher_start` | 启动或重启后台自动预览 watcher |
| `forge_watcher_stop` | 停止后台 watcher |

---

## 命令行直接使用

```sh
# 直接在当前终端预览
node bin/rex-forge.ts view '#123'
node bin/rex-forge.ts view 'https://github.com/cli/cli/issues/1'

# 从 Rex 内部打开或热刷新预览 Pane
node bin/rex-forge.ts open '#123' --mode split
node bin/rex-forge.ts open '!45' --mode floating

# 打开当前仓库「我的 Issue / PR / MR」看板 TUI
node bin/rex-forge.ts mine
```

## 开发

```sh
pnpm install
pnpm typecheck
pnpm test
```

## 开源协议

MIT
