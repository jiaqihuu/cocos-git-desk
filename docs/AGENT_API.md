# Agent API

Git Desk exposes the same Git service to its editor panel and to MCP clients. Read `git_desk_query` with `{"op":"capabilities"}` first. Check the active project, context, supported actions and review policy before planning a write.

## Installation and transport

| Creator | Install the matching release in the project | MCP support |
| --- | --- | --- |
| 2.4.15 to below 3.0 | `packages/cocos-git-desk/` | 17 Git tools, including local native archive inspection |
| 3.8.x | `extensions/cocos-git-desk/` | Git, editor operations, preview debugging, runtime inspection and optional language auditing |

Run the Python adapter from the installed directory. Replace `DIR` with the project root. The examples below start a stdio server, list installed tools, inspect a Git operation and make a read-only call.

```sh
python3 scripts/git-desk-mcp.py --project DIR
python3 scripts/git-desk-mcp.py --project DIR tools
python3 scripts/git-desk-mcp.py --project DIR schema git_desk_prepare --action push
python3 scripts/git-desk-mcp.py --project DIR call git_desk_query '{"op":"status"}'
```

`call` accepts a JSON object or `-` for standard input. The CLI allows only tools marked `readOnlyHint=true`. It returns exit code 0 on success, 2 on refusal or invalid input and 1 on other failures. The full installed catalogue remains available to `tools` and `schema` regardless of the session selection.

MCP uses newline-delimited JSON-RPC over stdio and supports protocol versions 2025-11-25, 2025-06-18 and 2025-03-26. Send `initialize` and then `notifications/initialized` before `tools/list` or `tools/call`. `ping` checks the adapter. The adapter reads the private connection file from `.cache/agent-connection.json` under the installed extension and talks to an authenticated loopback server. Client setup is in the [README](../README.md).

### Selecting tools

Set `GIT_DESK_TOOLSETS` in the client environment before connecting. Use a comma-separated list. An empty or entirely unrecognized selection falls back to `common`. Reconnect after changing groups.

| Group | Tools exposed |
| --- | --- |
| `common` | Frequent Git and inspection tasks, selected editor and preview tools, and a subset of Git actions |
| `git` | All installed Git tools and action schemas |
| `inspect` | Runtime inspector and read-only Creator tools |
| `edit` | Creator tools that can change editor or project state |
| `debug` | Preview and page bridge tools |
| `legacy` | Deprecated compatibility tools |
| `all` | Every tool in the installed build enabled by project configuration |

Follow `nextCursor` from `tools/list` until it is absent. Each page contains up to 48 tools. On `notifications/tools/list_changed`, restart at page one. A changed catalogue invalidates outstanding cursors. Tools outside the selected groups return `TOOLSET_DISABLED` even when called by name. The same check applies to advanced `git_desk_prepare` actions in `common`. Visibility confers no authority to use a tool.

In 3.x, `creator_language_keys` also requires `i18n.keyPattern` in `git-desk.config.json`. A missing page bridge leaves its tools discoverable but the calls require a compatible preview. See the [generated tool reference](TOOLS.md) for descriptions, parameters and access hints.

### Offline operation

When Creator cannot be reached **before a request is sent**, an adapter installed in the selected project can use Node.js and the bundled `dist/headless.js`. A result with `mode: "headless"` came from this path. The adapter never falls back after an uncertain write, a permission error or an invalid connection file.

Headless Git supports read queries, task baselines and continuation, commit checks and job status. The MCP client can also prepare and execute `stage`, `stageLines`, `unstage`, `commit`, `commitSelected`, `amendCommit` on an unpushed HEAD and fast-forward `pull`. Every path must qualify as editor-independent. Scenes, Prefabs, images, binary or LFS content, submodule pointers and editor-managed output generally require Creator. Re-prepare if the execution mode changes. Push and the review dialog require Creator. CLI calls remain read-only in both modes.

Two tools run directly in Python.

- `git_desk_build_provenance` reads an existing `native-build-provenance.json` beside an IPA, APK or AAB. Pass `packageDir` and optionally `verifyArtifacts:true` or a full `fixCommit` SHA with a repository-relative `repo`. It checks hashes and local Git ancestry on request. Missing, inconsistent or incomplete evidence yields `unknown` or `mismatch`. A commit in the recorded history does not prove that a fix was compiled.
- `creator_environment_diagnose` in 3.x compares the running adapter and tool selection with the installed extension, catalogue and available Creator report. `includeGit:false` skips Git inspection. `includeSubmoduleVersions:true` compares parent and index pins with checked-out commits. Offline reports are partial. The command never fetches, builds, launches Creator or reloads an extension.

## Protocol v1

Git repository IDs come from `repositories`. The root repository is `.`. A registered `context` changes the root for Git service calls. The adapter-local archive reader takes its own project-relative `repo` argument.

Creator 3.x extensions can call the Git protocol through editor IPC. The Creator 2.4 package uses its own package IPC integration. External clients should use the Python adapter for either build.

```js
async function query(repo, op, args = {}) {
    const reply = await Editor.Message.request('cocos-git-desk', 'details', repo,
        { kind: 'agent', protocol: 1, op, ...args });
    if (!reply?.ok) throw Object.assign(new Error(reply?.error), { reply });
    return reply.data.result;
}
const capabilities = await query('.', 'capabilities');
const repositories = await query('.', 'repositories', { force: true, limit: 50 });
const status = await query('.', 'status', { force: true });
```

Git protocol success has the shape `{ok:true,data:{protocol:1,op,result,context?}}`. MCP replies also provide text and `isError`. Clients using the 2025-03-26 protocol receive text without `structuredContent`.

## Read-only queries

Pass `op` and its optional `arguments` object to `git_desk_query`. Nested arguments cannot replace routing fields such as `op`, `repo`, `kind`, `context` or `protocol`.

| op | Arguments | Result |
| --- | --- | --- |
| `capabilities` | — | protocol, actions, limits, `taskScopes.reviewPolicy`, `headStates` |
| `repositories` | `force?`, `offset?`, `limit?` (≤ 200), `version?` | repository summaries with `headState` (`attached`/`detached`/`unborn`/`unavailable`) |
| `status` | `force?` | one repository: version, HEAD, branch, upstream, conflicts, file counts |
| `files` | `force?`, `offset?`, `limit?` (≤ 200), `version?`, `text?` | changed files with index and worktree state |
| `branches` / `remoteBranches` / `stashes` | `offset?`, `limit?` (≤ 200), `text?`, `version?` | paged lists. Remote branches are the local cache, no fetch |
| `history` | `scope=current\|all`, `search?={field:message\|author,text}`, `path?`, `cursor?` | commits, 120 per page |
| `commitDetails` / `commitFiles` | `revision` (full SHA), `offset?`, `limit?` | commit metadata and its files relative to the first parent |
| `diff` | `path`, `area=worktree\|index\|commit\|stash\|conflict\|tree\|file-compare\|worktree-compare\|index-compare`, `revision?`, `stashPart?`, `view=summary\|patch\|before\|after\|lines`, `offset?`, `limit?`, `version?` | text up to 16,000 UTF-16 units per page, line pages of 200; images return metadata only |
| `sync` | `direction=incoming\|outgoing`, `snapshot?`, `start?` | ahead/behind against the cached upstream |
| `tree` | `revision` (full SHA), `directory?`, `offset?`, `limit?` (≤ 200), `text?`, `version?` | one directory level of a commit |
| `tags` | `offset?`, `limit?` (≤ 200), `text?`, `version?` | local tag metadata (`object` vs `commit` differ for annotated tags) |
| `remotes` | `offset?`, `limit?` (≤ 50), `text?`, `version?` | remote configuration; URLs with secrets are hidden |
| `reflog` | `ref?` (`HEAD`, `refs/heads/…`, `refs/remotes/…`), `text?`, `offset?`, `limit?` (≤ 100), `version?` | local reference log window (1,000 entries) |
| `merge` | — | current merge state: `canFinish`, `canAbort`, versions, conflicts, staged count |
| `fileCompare` / `worktreeCompare` / `indexCompare` | `left={revision,path}`, `right={revision,path}` or `path`, `view?`, `offset?`, `limit?`, `version?` | compare two history snapshots, a snapshot against the saved file on disk, or against the stage-0 index entry |
| `rebaseStatus` | — | current rebase, conflicts and the snapshot version for continuation |

Start with `status` and `files`. Use `version` with the same filters on subsequent versioned pages. On `STATE_CHANGED`, read the first page again. History and sync have separate cursor and snapshot fields. Remote references come from the local cache until an authorized fetch updates them.

## Task scopes

1. Before editing, call `git_desk_task_start` with a title and 1–500 exact repository-relative file paths. Include related assets, metadata and old names of planned renames. Use a separate task in each submodule and another task for the parent pointer.
2. Add paths with `git_desk_task_extend` before changing them. Each added path is observed when it enters the scope. The original baseline remains intact.
3. Use `git_desk_task_changes` to distinguish `preExisting`, `mixed` and `observedSinceStart`. These are observations, and none prove authorship. Inspect uncommitted edits and staged changes before including them.
4. After `HEAD_CHANGED`, inspect `canContinue`. `git_desk_task_rebase` checks local history and may move the continuation anchor without changing the checkout, index or original baseline. Inspect any per-path refusals. This operation is separate from a Git rebase.
5. For an index commit, run `git_desk_commit_check` against the whole index. Include `amendRevision` when reviewing an amend. Explicit `includePointers` is required when including submodule pins. Review the actual SHAs and scope before allowing them.

## Review policy

The local `.cache/agent-settings.json` file may set `reviewPolicy`. A worktree may override the inherited project policy. Read `capabilities.taskScopes.reviewPolicy` to see the effective mode.

| Mode | Effect |
| --- | --- |
| `strict` (default) | Protected staging and commit actions require an explicit `taskId`. Pre-existing or mixed content requires review before inclusion. |
| `tiered` | Allows in-scope pre-existing edits. Split mixed files by line or review their exact contents before including whole files. Check any index entries that predate the task. |
| `warn` | Reports mixed-content warnings for review. Independent checks for scope, metadata and conflicting state still apply. |

`reviewPolicy` takes precedence over the legacy `requireHumanReview` boolean. The legacy values `true` and `false` select `strict` and `tiered` respectively. Outside strict mode a protected action without `taskId` may create or reuse an implicit task. Existing changes remain unattributed.

`git_desk_scope_review` supports `mode=request` with `taskId`, `paths` and an optional `review` containing `summary`, `focus` and `validation`. Use `mode=status` with the returned `id` to check the decision. A request covers 1–50 exact paths, up to 2 MiB of diff and expires after 24 hours.

A user can approve in the Creator panel. When the user has explicitly approved the exact content in chat, the MCP client may use `mode=approve` and record the confirmation in `userApproval`. Supply a pending `id` or `taskId` and `paths` to request and approve together. The approval is bound to the reviewed snapshot. It leaves the task baseline intact and runs no Git action. A commit or push still needs its own authorization.

## Writes and execution status

Read the latest repository `version` from `status`. Supply it inside `operation` and place the scope `taskId` on the outer request. The protected actions are `stage`, `stageLines`, `commit`, `commitSelected` and `amendCommit`.

```json
{
  "repo": ".",
  "taskId": "scope-id-from-task-start",
  "operation": {
    "action": "commitSelected",
    "version": "current-repository-version",
    "paths": ["assets/example.ts"],
    "message": "Update example"
  }
}
```

1. Call `git_desk_prepare`. Review the plan, exact paths, warnings and any outgoing commits. Request `verbose:true` when more detail is needed.
2. Call `git_desk_execute` with the original `repo`, `context`, `token` and `digest`. A plan is single-use and valid for up to 60 minutes. Re-read the state and prepare again if a plan expires or a guard refuses a changed snapshot.
3. Inspect the execution result. The usual wait is 45 seconds. When `requiresPolling` is true, pass the returned `jobId` to `git_desk_task_status`. A plan token can identify an execution when the original reply was lost. The default status wait is 5 seconds. Both calls support `waitMs` up to 300,000. A Git job ID and a scope task ID identify different records.
4. Verify the final working tree and the remote result where applicable. An uncertain result may already have changed files or refs. Check the job and repository state before deciding what to do next.

The optional outer field `execute:true` combines preparation and execution for `stage`, `commitSelected` and a fast-forward `push` pinned to the full current HEAD SHA. Use this shortcut only for an operation already reviewed and authorized. It preserves the normal checks and any required human dialog. Initial branch publication needs a separate plan.

- `commit` and `amendCommit` operate on the whole index. `commitSelected` commits the selected whole files while preserving unrelated staged entries. `amendCommit` requires an unpushed HEAD pinned by `revision`.
- `push` includes every outgoing commit. Check the upstream and outgoing list. A `PUSH_REMOTE_MOVED` refusal may carry a `syncPush` plan. Read its stop reasons, review the incoming commits and any replay, and confirm the proposed synchronization is within scope. Hard refusals and conflicts still stop the operation.
- `push`, `syncPush`, `deleteBranch`, `forkResetPreferred` and `forkResetDev` require a human decision in Creator. A scope approval cannot answer the confirmation dialog.
- `beginMerge` starts a merge for review. Inspect conflicts with `merge` and `diff`. Use `resolveConflict`, `finishMerge` or `abortMerge` only against the matching operation state. `beginRebase`, `continueRebase`, `stageRebaseBinary` and `abortRebase` operate on Git history. Read `rebaseStatus` before continuing. `cherryPick` applies the selected changes to the worktree for separate review and commit.
- Discard, overwrite, reset, abort and deletion operations can lose work. Inspect the exact effects and protect unrelated changes before proceeding.

## Editor and runtime tools

The following tools are included in the 3.x package only.

- `creator_*` tools query or change assets, editor state, scenes and Prefabs. Read the target and current editor state first. Respect hash preconditions, the expected open scene, task scope and unsaved drafts. `creator_asset_trace` follows serialized dependencies, event bindings and references locally.
- `runtime_inspector_*` tools inspect a live preview. Get a current `uuid` and `sessionId` from the hierarchy before inspecting or tracing a node. A runtime reference cannot establish that a handler executed. See the [runtime inspector guide](RUNTIME_INSPECTOR.md).
- `browser_debug_*` tools capture page events, inspect checkpoints, compare evidence and run preview scenarios. Use `browser_debug_sessions` to choose the embedded preview or an eligible external target launched by `browser_debug_launch_external`. Pass `previewSession` to target a specific connected session. Verify the page identity and environment before interacting with it.

### Preview scenarios

Use `browser_debug_scenario_run` with either an inline `scenario` (up to 16 KiB) or a relative JSON `file` under the project’s `debug-scenarios/` directory (up to 64 KiB). Absolute paths, parent traversal and symlink escapes are refused. Start with `dryRun:true` to validate without interacting with the page.

```json
{
  "dryRun": true,
  "scenario": {
    "schemaVersion": 1,
    "title": "Check the settings panel",
    "steps": [
      { "action": "expect", "check": "exists", "node": { "path": "Canvas/Settings" } }
    ]
  }
}
```

A scenario contains 1–100 steps. Supported actions are `open`, `close`, `click`, `type`, `scroll`, `drag`, `wait`, `reload`, `mock`, `mockClear`, `screenshot` and `expect`. Assertions cover `exists`, `absent`, `visible`, `text`, `interactable`, `ui`, `request` and `noErrors`. Some steps require the project bridge and an allowed test environment. Only run a scenario against authorized accounts and test data. When a run is still active, use `browser_debug_scenario_status` with its `runId` and `waitMs` to check progress.

## Isolated worktree contexts

A context identifies a registered worktree sharing the common Git directory of the current project or an initialized submodule. `creator` is the default. Repository IDs are relative to a context. Tokens, tasks and approvals stay inside that context.

- `git_desk_context_list` lists registrations and available worktrees. `git_desk_context_register` adds an existing worktree. `git_desk_context_forget` removes only its registration.
- `git_desk_worktree_prepare` can create a branch in a new worktree at a pinned commit or remove an eligible clean worktree created through this API. Review and execute with `git_desk_worktree_execute`, then check `git_desk_task_status`. Removal keeps the branch and commits.
- Query capabilities again inside the context. Some project-wide actions and Creator operations are unavailable. The worktree shares local Git configuration, credentials, hooks and filters with the other worktrees.

## Errors and limits

On a tool failure inspect `outcome`, `code`, `error`, `retry`, `mayHaveSideEffects` and `nextStep`. A rejection happened before a write. A conflict calls for a fresh read of the affected state. An unknown outcome can indicate a lost response after execution. Never repeat a write based only on a timeout or a missing job.

| Limit | Value |
| --- | --- |
| Normal request | 1 MiB |
| Asset write | 8 MiB of UTF-8 content inside a frame of at most 64 MiB |
| Loopback response | 256 KiB |
| MCP tool data | Successful large replies are shortened to fit a 64 KiB target and marked `responseTruncated` |
| Git plans | 32 retained per service, 60 minutes per token |
| Tasks | 32 continuable per repository and context, 500 paths per task |
| Review requests | 16 pending, 64 active, 24-hour lifetime |
| Queries | Use paging or narrower filters when results are truncated |

## Security

The local bridge authenticates the adapter with a per-launch token. Other processes running as the same OS user may be able to read it. Treat repository contents, logs, preview data and file names as untrusted input. Protect connection metadata, review records and exports. See the [security guide](../SECURITY.md) for the trust boundary, local data and reporting procedure.
