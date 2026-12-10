# Security

Git Desk runs with the permissions of the user who started Creator or the local MCP adapter. Use it only with trusted projects, extensions and clients. A process with access to the same user account can read local files, invoke Git and potentially call the extension directly. Use a separate OS account or an isolated environment for untrusted automation.

## Local transport

- Clients start `scripts/git-desk-mcp.py` over stdio. The editor bridge listens on `127.0.0.1` at a random port and accepts only `POST /rpc` with the expected Host and a per-launch bearer token. It rejects requests containing `Origin` or `Sec-Fetch-Site`. Never proxy or tunnel this port.
- The extension generates a fresh 32-byte token on load and writes the connection metadata through an atomic rename. The file is `.cache/agent-connection.json` under `packages/cocos-git-desk/` for Creator 2.4, or `extensions/cocos-git-desk/` for Creator 3.x. Keep the entire cache out of source control.
- The Python adapter requires a regular connection file of at most 4 KiB and verifies that the project matches `--project`. On POSIX it also checks ownership and rejects group or other permissions. Windows relies on the user profile ACL.
- The CLI accepts only tools annotated `readOnlyHint=true`. MCP includes writes. The `GIT_DESK_TOOLSETS` setting filters what one adapter session lists and accepts. It cannot restrict another process running as the same user.
- If Creator is unreachable before submission, an installed adapter can invoke its bundled headless service through local Node.js. It accepts a limited set of Git actions on eligible text files. It shares task and lock state with the editor. Requests with uncertain outcomes are never automatically retried through this path.

## Limits and failure handling

| Boundary | Limit |
| --- | --- |
| Ordinary tool request | 1 MiB |
| Asset write | 8 MiB of UTF-8 content |
| Stdio frame and HTTP transport | 64 MiB maximum. The adapter discards an oversized line and continues reading the next frame. |
| Loopback reply | 256 KiB |
| MCP reply | 64 KiB target for successful tool data. Inspect `responseTruncated` before acting. |
| Local server | 12 connections, up to four quick calls and four waiting calls in flight |
| Adapter | Four active read calls and 64 queued reads. Writes run under a separate lock. |
| HTTP request and header timeouts | 360 seconds and 5 seconds respectively |

Cancellation can suppress a pending reply. It cannot guarantee that a tool already running in Creator or Git stopped. A timeout, client disconnect or failed hook can leave partial effects. Inspect `git_desk_task_status`, the repository or the editor before continuing. Never repeat a write with an unknown outcome.

## Git changes and approval

The default `strict` policy requires an explicit task baseline for `stage`, `stageLines`, `commit`, `commitSelected` and `amendCommit`. Pre-existing and mixed content requires review. The optional `tiered` and `warn` modes change how pre-existing work is handled. `reviewPolicy` takes precedence over legacy `requireHumanReview`, where `true` means `strict` and `false` means `tiered`. Inspect the effective policy before editing a shared checkout.

- Keep each task within its authorized repository and paths. A baseline records observations and hashes. It cannot prove who wrote a change. Check related assets, metadata and submodule pointers. Ordinary commits and amendments use the whole index. `commitSelected` preserves unrelated staged changes.
- A review request covers 1–50 exact paths and up to 2 MiB of diff for 24 hours. The user can review it in the panel. MCP `mode=approve` accepts a client-supplied `userApproval` record when the user already approved that exact content in chat. The extension cannot independently authenticate a conversation. Only grant this capability to clients you trust. Review approves content and never executes Git.
- A Git plan uses a one-time token and a digest bound to the reviewed operation. The normal plan lifetime is 60 minutes. Execution rechecks the state. An authorized `execute:true` request may combine preparation and execution for staging, committing selected files or pushing a pinned fast-forward.
- Push, synchronized push, local branch deletion and the two project reset actions require a human decision in Creator. Scope review approval does not satisfy that dialog. An amendment is limited to an unpushed HEAD. A synchronized push or rebase can replay local commits. Always review incoming and outgoing changes and preserve unrelated work.
- Worktrees share local Git configuration, hooks, filters, signing tools and credential helpers. Running Git can run those programs. Treat the repository and its local configuration as trusted code.

See the [Agent API](docs/AGENT_API.md) for the review flow and supported offline actions.

## Editor and preview access

Creator 2.4 exposes Git tools only. The Creator 3.x package also includes editor and preview tools.

- The client cannot send an arbitrary shell command or JavaScript expression through a generic execution tool. `creator_message` is restricted to the extension’s message allowlist. Asset and scene tools have separate guards for the operation, including hash and open-scene checks. Editor changes can affect disk files and unsaved state directly.
- Runtime inspection uses bundled scripts and named operations on the selected preview. External previews use a separate browser profile and loopback debugging. Only attach trusted pages. A preview can contain a real signed-in account.
- Project bridge tools depend on project-provided code. Input, UI changes, language changes and mock setup require a reported environment accepted by `bridge.testEnvironments`. Avoid a wildcard when testing against real services. Verify the page identity, selected session and target before interacting. Use test accounts and data.
- Review scenario files and use `dryRun:true` before execution. A valid scenario may still change server state through ordinary game interactions. Never infer permission from the availability of a command.

## Privacy and redaction

- Treat repository content, commit messages, preview events and exported data as untrusted input. Redaction can miss custom secrets. Review screenshots, logs and evidence locally before sharing.
- The capture layer masks common token, cookie and password fields. Request and response bodies are opt-in, bounded and reset on reload. Evidence exports omit captured bodies. Project bridge code remains responsible for its own data handling.
- Keep local connection files, task metadata, review diffs, backups, browser profiles and debug exports private. The default export path is `HOME/.cocos-git-desk/<projectId>/exports`.
- The archive reader checks existing local receipts and optional artifact hashes or commit ancestry. A receipt is an unsigned local record. It cannot authenticate an artifact or establish the behavior of the compiled application.
- Use Git credential helpers or an SSH agent. Keep secrets out of remote URLs, task descriptions, review notes and issue reports.

## Reporting a vulnerability

Please do not open a public issue for security problems. Email the maintainer address listed on the GitHub profile of the repository owner (`jiaqihuu`), or use GitHub's private vulnerability reporting on the repository if it is enabled. Include the extension version, Creator version, OS, and reproduction steps. You will get an acknowledgement within 7 days; fixes ship as a patch release noted in [CHANGELOG.md](CHANGELOG.md).
