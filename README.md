# Git Desk for Cocos Creator

[中文说明](README.zh-CN.md)

Git Desk puts the main repository and recursive submodules into one Cocos Creator panel. Both packages include Git tools for stdio MCP clients. The Creator 3 package adds asset and scene editing, Debug Preview and runtime inspection.

![Git Desk panel: working tree changes and a line-staging diff of main.scene](store/screenshot-2-git-desk.png)

![AI client editing a scene through MCP: scoped task, property change, save, semantic scene diff, while Git Desk shows the change](store/screenshot-3-ai-mcp.png)

![Debug preview: runtime hierarchy and properties of the running game docked next to Creator's panels, with the page's console output in Creator's console](store/screenshot-1-runtime-inspector.png)

## How it differs from funplay-cocos-mcp

| | funplay-cocos-mcp | cocos-git-desk |
| --- | --- | --- |
| License | MIT | MIT |
| Transport | HTTP on `127.0.0.1:8765` | stdio adapter → loopback RPC on a random port, per-launch token, connection file `0600` |
| Code execution | `execute_javascript` runs arbitrary code in the editor | None. Fixed tool set, read-only message allowlist, inspector scripts with a method allowlist |
| Git | — | Git panel, 17 Git MCP tools, scoped changes and one-time plans |
| Tool catalogue | about 90 | Creator 2.4.15 has 17 Git tools. Creator 3.8 has up to 104 tools across four groups. The default session exposes common tools. |
| Editor UI | — | Git Desk on both versions, plus Debug Preview, Runtime Hierarchy and Runtime Properties on Creator 3 |

The two are not exclusive; this extension covers the editor operations we actually used day to day so a second editor MCP is not required.

## What is included

- **Git Desk panel.** Review and stage individual lines, commit selected files while keeping other staged entries, inspect history, blame, reflog, branches, tags, remotes, stashes, LFS and submodules. Preview outgoing commits and incoming changes, replay compatible local commits, cherry-pick, resolve conflicts and inspect project updates per repository.
- **Git MCP.** Read capabilities, record task baselines, review paths and commit checks, inspect selected changes and run operations in an isolated worktree. Git plans expire after one hour. Worktree plans have a separate two-minute window.
- **Creator 3 tools.** Query, import and move assets, trace references, compare serialized scenes and prefabs, edit nodes under task scope and inspect diagnostics. Use `creator_environment_diagnose` to compare the active MCP session with the installed extension.
- **Runtime inspector.** Hierarchy and properties of the running game in the embedded Debug Preview, docked next to Creator's own panels; click-to-select, property editing with undo, print to console, flat UI layout export and comparison against design coordinates, DrawCall capture. See [docs/RUNTIME_INSPECTOR.md](docs/RUNTIME_INSPECTOR.md).
- **Page event capture.** Console, exceptions, failed HTTP, WebSocket metadata and navigations of the preview, collected over CDP with redaction; marks, reload waits, range comparison and evidence export.
- **Project bridge (Creator 3, optional).** Expose a configured page bridge to inspect UI state and request history, switch languages, test input and work with preview mocks. See [the bridge settings](docs/CONFIG.md).

The full tool list with parameters is generated into [docs/TOOLS.md](docs/TOOLS.md).

## Requirements

- Cocos Creator 2.4.15 or 3.8.x. Pick the matching archive below.
- Git 2.26 or newer on `PATH` (or `COCOS_GIT_DESK_GIT`). "Create branch at commit" needs Git 2.54+.
- Python 3.9+ on `PATH` for the MCP adapter and the project update scripts (or `COCOS_GIT_DESK_PYTHON`).
- Git LFS only if the project uses it. Without LFS installed, pointer files are shown as pointers; nothing else changes.
- The archives include compiled JavaScript. Headless Git operations when Creator is offline also need a local Node.js runtime.

## Install

**Creator 2.4.15.** Extract `cocos-git-desk-<version>-creator2.zip` into `<project>/packages/cocos-git-desk/`. Restart Creator and open **Extensions → Git Desk**. Save scenes and leave Prefab editing before operations that change assets. The following editor panels and source install instructions apply to Creator 3.

**Creator 3.8.x.** Import `cocos-git-desk-<version>.zip` under **Extension → Extension Manager → Project** or extract it into `<project>/extensions/cocos-git-desk/`. Enable Git Desk. Verify the matching download using its checksum file.

```sh
shasum -a 256 -c cocos-git-desk-<version>.zip.sha256
```

**From source.**

```sh
cd <project>/extensions
git clone https://github.com/jiaqihuu/cocos-git-desk.git
cd cocos-git-desk
npm ci --ignore-scripts
npm run build
```

Then enable the extension in the Extension Manager (or reload it if it was already enabled). Open the panel with *Git Desk → Open Git Desk* or `Cmd+Alt+G` / `Ctrl+Alt+G`.

Keep only one copy enabled: if a project copy and a global copy both exist, disable one.

## Connect an AI client

Use the bundled `scripts/git-desk-mcp.py` from the installed package. For Creator 2 replace `extensions/cocos-git-desk` with `packages/cocos-git-desk` in the examples below. The adapter reads the per-launch connection file under `.cache/`. With Creator offline it supports a restricted set of Git operations. Set `GIT_DESK_TOOLSETS=all` before connecting to expose the full installed catalogue.

**Claude Code** — copy [`templates/mcp.json`](templates/mcp.json) to `<project>/.mcp.json`. It locates the adapter through `CLAUDE_PROJECT_DIR`, so the file can be committed and shared:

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

**Codex** — add the block from [`templates/codex-config.toml`](templates/codex-config.toml) to `<project>/.codex/config.toml`, replacing `<project>` with the absolute path:

```toml
[mcp_servers.cocos-git-desk]
command = "python3"
args = ["<project>/extensions/cocos-git-desk/scripts/git-desk-mcp.py", "--project", "<project>"]
cwd = "<project>"
startup_timeout_sec = 30
tool_timeout_sec = 150
```

**Any other stdio MCP client** — run:

```sh
python3 <project>/extensions/cocos-git-desk/scripts/git-desk-mcp.py --project <project>
```

The adapter implements `initialize`, `ping`, `tools/list` and `tools/call` for MCP protocol versions 2025-11-25, 2025-06-18 and 2025-03-26. It does not implement HTTP transport, resources, prompts or cancellation. On Windows replace `python3` with the path to your Python 3 executable.

After connecting, read `git_desk_query` with `op: "capabilities"` first; the protocol, task flow and review policy are described in [docs/AGENT_API.md](docs/AGENT_API.md).

## Configure

Two files, both optional:

- `<project>/git-desk.config.json` — committed with the project: preview URL and allowed engine versions, bridge object names, revision scan roots, language key audit settings, which AI client configs the panel may write.
- `<extension>/.cache/agent-settings.json` — local review policy and debug state/export directories.

Every key, default and meaning is in [docs/CONFIG.md](docs/CONFIG.md).

## Security model

- The RPC server binds `127.0.0.1` on a random port; requests need the per-launch token and are rejected when they carry `Origin` or `Sec-Fetch-Site` headers or a wrong `Host`.
- Ordinary RPC requests are limited to 1 MiB and responses to 256 KiB. Waiting and quick calls each have four slots.
- No tool runs arbitrary code. `creator_message` accepts a fixed list of read-only editor messages. Inspector scripts are bundled with the extension and expose a fixed method set.
- The default `strict` policy protects pre-existing and mixed edits. A review can record explicit user approval for exact content. Sensitive operations require a separate confirmation inside Creator.
- Programs that can read the connection file can call the local RPC service. Keep that file private.

Details and the reporting channel are in [SECURITY.md](SECURITY.md).

## Limits and tested scope

- Tested in isolated projects on macOS with Creator 2.4.15 and 3.8.8. The CI matrix covers macOS, Linux and Windows.
- On Windows, file names containing `* ? : " < > |` or control characters cannot exist, so the literal-path protections for such names only matter on macOS and Linux.
- On Windows the token file's protection depends on the user profile ACL; use a dedicated OS account.
- Creator 3 supports the embedded preview and explicitly attached browser sessions launched by Git Desk. The default inspector engine pattern is `3.8.x`.
- Single-file preview limit 5 MiB; diff rendering 15,000 lines; Git command output 8 MiB; MCP response 256 KiB. Use `offset`/`limit`/`contains` to page.
- The extension uses your local Git credentials, hooks, filters and signing configuration and never stores passwords.
- Do not reload the extension or close Creator while a Git task is running.

## Development

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test          # integration tests use temporary repositories
npm run test:en   # every message id has an English text
npm run package   # Creator 2 and 3 ZIPs and SHA-256 files in releases/
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the i18n conventions, commit messages and test layout. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE).
