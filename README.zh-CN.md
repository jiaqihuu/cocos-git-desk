# Git Desk for Cocos Creator

[English](README.md)

Git Desk 在 Cocos Creator 里集中显示主仓库和递归子模块。Creator 2.4.15 和 3.8.x 都可以使用 Git 面板和 Git MCP。3.8.x 版还提供资源与场景编辑、调试预览和运行时检查器。

![Git Desk 面板：工作区改动与 main.scene 的逐行暂存差异](store/screenshot-2-git-desk.png)

![AI 客户端通过 MCP 改场景：建任务范围、改属性、保存、场景语义差异，Git Desk 面板同步显示改动](store/screenshot-3-ai-mcp.png)

![调试预览：运行中游戏的节点树与组件属性停靠在 Creator 原生面板旁，页面日志进入 Creator 控制台](store/screenshot-1-runtime-inspector.png)

## 与 funplay-cocos-mcp 的区别

| | funplay-cocos-mcp | cocos-git-desk |
| --- | --- | --- |
| 许可证 | MIT | MIT |
| 传输 | HTTP，固定 `127.0.0.1:8765` | stdio 适配器 → 本机回环随机端口，每次加载轮换令牌，连接文件 `0600` |
| 代码执行 | `execute_javascript` 在编辑器里执行任意代码 | 没有。固定工具集、只读消息白名单、检查器脚本方法白名单 |
| Git | — | Git 面板、17 个 Git MCP 工具、任务范围检查与一次性操作计划 |
| 工具目录 | 约 90 | Creator 2.4.15 提供 17 个 Git 工具，3.8.x 最多 104 个工具，默认会话按常用工具加载 |
| 编辑器界面 | — | 两版都有 Git Desk 面板，Creator 3 还提供调试预览、运行时层级和运行时属性面板 |

两者不互斥；本扩展覆盖的是日常真正用到的编辑器操作，因此不再需要第二个编辑器 MCP。

## 功能

- **Git Desk 面板。** 查看工作区和暂存区差异，逐行暂存，选择文件提交并保留其他暂存内容。支持提交历史、Blame、引用日志、分支、标签、Stash、远端、LFS 和子模块。推送前可核对提交清单和上游变化，按需重放提交、拣选提交、处理冲突，按仓库查看项目更新结果。
- **Git MCP。** 通过 `git_desk_query` 查看当前能力，记录任务基线，核对文件范围和提交内容，在隔离 worktree 中操作。常规 Git 操作计划一小时后过期，worktree 操作计划两分钟后过期。
- **Creator 3 编辑器工具。** 支持导入和移动资源、追踪引用、比较场景和 Prefab、在任务范围内编辑节点。用 `creator_environment_diagnose` 核对当前 MCP 会话、运行中的扩展和磁盘文件。
- **运行时检查器。** 内嵌调试预览里运行中游戏的层级与属性，停靠在 Creator 原生面板旁；点击选中、带撤销的属性编辑、打印到控制台、UI 平铺布局导出并与设计稿坐标对照、DrawCall 捕获。见 [docs/RUNTIME_INSPECTOR.md](docs/RUNTIME_INSPECTOR.md)。
- **页面事件采集。** 通过 CDP 采集预览的控制台、异常、失败的 HTTP、WebSocket 元数据与导航，带脱敏；支持标记、等待重载、区间对比与现场导出。
- **项目桥（Creator 3 可选）。** 在预览页接入项目桥后，可查询 UI 树、状态和请求时间线，在允许的测试环境中切换语言、操作预览、配置假响应。详见[配置说明](docs/CONFIG.md)。

完整工具清单与参数由脚本生成到 [docs/TOOLS.md](docs/TOOLS.md)。

## 环境要求

- Cocos Creator 2.4.15 或 3.8.x，按下方说明选择对应安装包。
- Git 2.26+ 在 `PATH`（或用 `COCOS_GIT_DESK_GIT` 指定）；「从提交新建分支」需要 Git 2.54+。
- Python 3.9+ 在 `PATH`，供 MCP 适配器和项目更新脚本使用（或用 `COCOS_GIT_DESK_PYTHON` 指定）。
- Git LFS 仅在项目使用 LFS 时需要；未安装时指针文件按指针显示，其他功能不受影响。
- 安装包包含编译产物。需要在 Creator 离线时使用受限 Git 功能的用户还需安装 Node.js。

## 安装

**Creator 2.4.15。** 将 `cocos-git-desk-<version>-creator2.zip` 解压到 `<项目>/packages/cocos-git-desk/`，重启编辑器，从「扩展 → Git Desk」打开。操作涉及资源时先保存场景并退出 Prefab 编辑。下方的源码安装说明和调试面板适用于 Creator 3。

**Creator 3.8.x。** 将 `cocos-git-desk-<version>.zip` 导入「扩展 → 扩展管理器 → 项目」，或解压到 `<项目>/extensions/cocos-git-desk/` 并启用。可用下载包对应的 SHA-256 文件校验。

```sh
shasum -a 256 -c cocos-git-desk-<version>.zip.sha256
```

**源码安装。**

```sh
cd <project>/extensions
git clone https://github.com/jiaqihuu/cocos-git-desk.git
cd cocos-git-desk
npm ci --ignore-scripts
npm run build
```

然后在扩展管理器启用（已启用则重载）。用「Git Desk → 打开 Git Desk」或 `Cmd+Alt+G`／`Ctrl+Alt+G` 打开面板。

同一时间只启用一份：项目版和全局版同时存在时停用其中一个。

## 接入 AI 客户端

用已安装扩展里的 `scripts/git-desk-mcp.py` 启动 stdio 适配器。Creator 2 用户请将下方示例中的 `extensions/cocos-git-desk` 换成 `packages/cocos-git-desk`。适配器从扩展的 `.cache/` 读取每次启动时生成的连接信息。Creator 离线时可使用部分 Git 功能。连接前设置 `GIT_DESK_TOOLSETS=all` 可加载已安装版本的完整工具目录。

**Claude Code** — 把 [`templates/mcp.json`](templates/mcp.json) 复制为 `<project>/.mcp.json`。它通过 `CLAUDE_PROJECT_DIR` 定位适配器，可以随仓库提交共享：

```json
{
  "mcpServers": {
    "cocos-git-desk": {
      "type": "stdio",
      "command": "python3",
      "args": [
        "-c",
        "import os,runpy,sys; from pathlib import Path; root=Path(os.environ.get('CLAUDE_PROJECT_DIR') or os.getcwd()).resolve(); script=root/'extensions/cocos-git-desk/scripts/git-desk-mcp.py'; sys.argv=[str(script),'--project',str(root)]; runpy.run_path(str(script),run_name='__main__')"
      ]
    }
  }
}
```

**Codex** — 把 [`templates/codex-config.toml`](templates/codex-config.toml) 里的块加到 `<project>/.codex/config.toml`，`<project>` 换成绝对路径：

```toml
[mcp_servers.cocos-git-desk]
command = "python3"
args = ["<project>/extensions/cocos-git-desk/scripts/git-desk-mcp.py", "--project", "<project>"]
cwd = "<project>"
startup_timeout_sec = 30
tool_timeout_sec = 150
```

**其他 stdio MCP 客户端** — 启动命令：

```sh
python3 <project>/extensions/cocos-git-desk/scripts/git-desk-mcp.py --project <project>
```

适配器实现 `initialize`、`ping`、`tools/list`、`tools/call`，支持 MCP 协议版本 2025-11-25、2025-06-18、2025-03-26；不实现 HTTP 传输、resources、prompts 或取消。Windows 上把 `python3` 换成本机 Python 3 可执行文件路径。

连接后先调用 `git_desk_query` 的 `op: "capabilities"`；协议、任务流程与审核策略见 [docs/AGENT_API.md](docs/AGENT_API.md)。

## 配置

两个文件，都可缺省：

- `<project>/git-desk.config.json` — 随项目提交：预览地址与允许的引擎版本、桥对象名、指纹扫描根、多语言审计设置、允许面板写入哪些 AI 客户端配置。
- `<扩展目录>/.cache/agent-settings.json` 用于指定本机审核策略、调试状态和导出目录。

全部键、默认值与含义见 [docs/CONFIG.md](docs/CONFIG.md)。

## 安全模型

- RPC 只绑定 `127.0.0.1` 随机端口；请求必须携带本次加载的令牌，带 `Origin` 或 `Sec-Fetch-Site` 头或 `Host` 不符的请求一律拒绝。
- 普通 RPC 请求上限 1 MiB，响应上限 256 KiB。需要等待的调用与快速查询各有 4 个并发名额。
- 没有工具执行任意代码。`creator_message` 只接受固定的只读编辑器消息列表；检查器脚本随扩展打包，方法集固定。
- 默认 `strict` 策略保护已有改动和混合改动。用户明确同意后可登记针对具体内容的审核记录。敏感操作另需在 Creator 内确认。
- 同一系统账户下可读连接文件的程序都可以调用本机 RPC，请妥善保管该文件。

细节与报告渠道见 [SECURITY.md](SECURITY.md)。

## 限制与实测范围

- 已在 macOS 上用独立工程实测 Creator 2.4.15 和 3.8.8。CI 配置覆盖 macOS、Linux 和 Windows。
- Windows 不允许文件名含 `* ? : " < > |` 或控制字符，针对这类文件名的字面路径保护只在 macOS 与 Linux 上有意义。
- Windows 上令牌文件的保护依赖用户目录 ACL，请使用独立系统账户。
- Creator 3 支持内嵌调试预览，也可以显式附着到由 Git Desk 启动的外部浏览器会话。检查器默认引擎版本为 `3.8.x`。
- 单文件预览 5 MiB；差异渲染 15000 行；Git 命令输出 8 MiB；MCP 响应 256 KiB。用 `offset`／`limit`／`contains` 分页。
- 沿用本机 Git 凭据、hooks、过滤器与签名配置，不保存口令。
- Git 任务执行期间不要重载扩展或关闭 Creator。

## 开发

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test          # 集成测试使用临时仓库
npm run test:en   # 每个消息 id 都有英文
npm run package   # 在 releases/ 生成两套 ZIP 及其 SHA-256 校验文件
```

i18n 约定、提交信息与测试布局见 [CONTRIBUTING.md](CONTRIBUTING.md)；变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

[MIT](LICENSE)。
