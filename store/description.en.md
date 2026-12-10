Git Desk brings the main repository and its submodules into one Git panel in Cocos Creator. Review diffs, stage individual lines, commit files and push branches from the editor. Git Desk is free and open source under the MIT license.

## Choose your package

- **Creator 2.4.15** includes the Git panel and Git MCP tools. Extract the Creator 2 archive into `packages/cocos-git-desk/` in the project, restart Creator and open Git Desk from the Extensions menu.
- **Creator 3.8.x** also includes asset and scene tools, Debug Preview and the runtime inspector. Extract the Creator 3 archive into `extensions/cocos-git-desk/` and enable it in Extension Manager under Project. Open the panel with `Cmd+Alt+G` on macOS or `Ctrl+Alt+G` on Windows.

## Git workflow

- Review working files, staged changes, history, branches, tags, stashes, remotes and LFS files. Check asset and `.meta` pairs before committing.
- Commit selected files while keeping other staged changes. Inspect outgoing commits and preview synchronization when the remote branch advances.
- Review project updates per repository, including potential conflicts, backups, recovery steps and submodule pointers.
- Connect a stdio MCP client such as Claude Code or Codex through the bundled Python adapter. Git Desk checks task scope and provides operation previews and confirmation dialogs for sensitive actions.

## Requirements

Install Git locally. MCP and project updates use Python 3.9 or later. Projects using LFS also need Git LFS. The archives contain prebuilt code. Both Creator 2.4.15 and 3.8.8 have been tested on macOS.

[Source, documentation and issues](https://github.com/jiaqihuu/cocos-git-desk)
