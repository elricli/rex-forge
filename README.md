# rex-forge

在 [Rex](https://www.superlogical.com/rex/docs) 终端中，一键拾取或选中/点击 GitHub（`gh`）与 GitLab（`glab`）的 Issue / PR / MR 序号（`#123`、`!45`、`owner/repo#123`、`group/sub/repo!45` 或完整 URL），在**同 Tab 复用的右侧分屏（或浮窗）Pane** 中查看详情与 Diff。

## 特性

- **双平台支持（零额外 Token 配置）**：直接复用本地已登录的 `gh`（GitHub / GitHub Enterprise）与 `glab`（GitLab / 自建 GitLab，支持多级 subgroup）。
- **双触发模式**：
  - **零常驻快捷键 Picker（默认 `cmd+shift+i`）**：抓取当前终端屏幕里的所有 `#123` / `!45` / 跨仓引用 / URL，弹出 Rex 原生 `rex.ui.pick` 列表，也支持直接输入任意编号或链接。
  - **可选后台 Watcher**：在 Rex 命令面板执行 **Start Forge Auto-Preview Watcher**，即可在任意 Session 中**鼠标选中 `#123` / `!45` / 跨仓引用**或**点击 GitHub/GitLab 链接**时自动弹出预览 Pane。
- **同 Tab 单例复用 + 热更新**：同一 Tab 多次点击不同序号时，通过 `SIGUSR1` 原地刷新已有预览 Pane，不会越点越乱。
- **交互式详情视图**：展示状态徽章、作者、分支、Diff 统计、Review 状态、Labels、CI Checks、Markdown 正文与评论；支持 `j/k` 滚动、`d` 切换 Diff、`o` 浏览器打开、`c` 复制链接、`r` 刷新、`q` 退出。
- **零外部 npm 依赖**：纯 Node.js 20+ 原生模块 + 极薄 Rex Lua 胶水层。

## 安装

确保已安装 Node.js 20+、`rex` CLI，以及登录好的 `gh` 或 `glab`：

```sh
node install.js
# 或指定自定义快捷键：
node install.js ctrl+alt+i
```

安装脚本会自动备份 `~/.config/rex/init.lua`，写入 `dofile` 与快捷键绑定，并执行 `rex config check && rex config reload`（校验失败会自动回滚）。

## 自定义配置

在 `~/.config/rex/init.lua` 中，可在 `dofile(...)` **之前**设置 `_G.REX_FORGE_CONFIG`：

```lua
_G.REX_FORGE_CONFIG = {
  mode = "split",        -- "split"（默认右侧分屏）或 "floating"（浮窗）
  direction = "right",   -- "right" | "left" | "above" | "below"
  ratio = 0.42,          -- 分屏占比
  focus = true,          -- 打开时是否聚焦到预览 pane
  watch_selection = true,-- watcher 是否响应选中 #123 / !45
  watch_url = true,      -- watcher 是否响应点击 GitHub/GitLab URL
}
```

## CLI 直接使用

```sh
# 直接在当前终端查看
node bin/rex-forge.js view '#123'
node bin/rex-forge.js view 'https://github.com/cli/cli/issues/1'

# 从 Rex 内部打开/刷新右侧预览 Pane
node bin/rex-forge.js open '#123' --mode split
node bin/rex-forge.js open '!45' --mode floating
```
