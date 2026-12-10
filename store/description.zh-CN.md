Git Desk 把项目主仓库和子模块放在同一个 Git 面板里。在 Cocos Creator 里就能查看差异、逐行暂存、提交和推送。扩展免费开源，采用 MIT 许可。

## 选择安装包

- **Creator 2.4.15** 支持 Git 面板和 Git MCP。把 2.x 包解压到项目的 `packages/cocos-git-desk/`，重启编辑器，在「扩展」菜单打开 Git Desk。
- **Creator 3.8.x** 还提供资源与场景工具、调试预览和运行时检查器。把 3.x 包解压到项目的 `extensions/cocos-git-desk/`，从「扩展管理器 → 项目」启用。快捷键为 macOS 的 `⌘⌥G` 或 Windows 的 `Ctrl+Alt+G`。

## Git 工作流

- 查看工作区、暂存区、提交历史、分支、标签、Stash、远端和 LFS 文件，检查资源和 `.meta` 的对应关系。
- 选择文件提交时保留其他已暂存内容。推送前可核对待推提交，远端有新提交时可预览同步方案。
- 多仓库更新会显示各仓库的结果。可预检本地改动与远端更新的冲突，查看备份、恢复提示和子模块指针。
- 通过随包的 Python 适配器接入 Claude Code、Codex 等 stdio MCP 客户端。支持任务范围检查、操作预览和敏感操作确认。

## 使用环境

需要本机 Git，使用 MCP 或项目更新流程需要 Python 3.9 及以上版本。使用 LFS 的项目还需安装 Git LFS。安装包已包含编译产物。已在 macOS 的 Creator 2.4.15 和 3.8.8 上实测。

[源码、文档和问题反馈](https://github.com/jiaqihuu/cocos-git-desk)
