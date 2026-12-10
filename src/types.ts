import type { ParkedPrefab } from './editor-preparation';
export interface ChangedFile {
    path: string;
    oldPath?: string;
    index: string;
    worktree: string;
    conflict: boolean;
    submodule: boolean;
    stashPart?: 'tracked' | 'index' | 'untracked';
}
export interface Repository {
    id: string;
    path: string;
    name: string;
    parent?: string;
    expected?: string;
    head: string;
    branch: string;
    upstream: string;
    ahead: number;
    behind: number;
    initialized: boolean;
    files: ChangedFile[];
    version: string;
    remoteVersion?: string;
    /** Newest commits of the cached upstream not yet in HEAD (at most INCOMING_LIMIT), read only when behind > 0; no network. */
    incoming?: IncomingCommit[];
    operation: string;
    error?: string;
}
export interface IncomingCommit { sha: string; subject: string; author: string; date: string; }
export interface BranchTracking { state: 'none' | 'tracked' | 'gone' | 'invalid'; remote?: string; merge?: string; ahead?: number; behind?: number; }
export interface Branch { name: string; current: boolean; upstream: string; upstreamRef?: string; sha: string; worktree?: string; tracking?: BranchTracking; }
export interface RemoteBranch { ref: string; name: string; remote: string; branch: string; sha: string; }
export interface Stash { ref: string; sha: string; date: string; subject: string; }
export interface Tag { ref: string; name: string; }
export interface TagEntry extends Tag {
    object: string;
    objectType: string;
    kind: 'lightweight' | 'annotated' | 'symbolic';
    target: string;
    targetType: string;
    commit?: string;
    symbolic?: string;
}
export interface TagQuery { kind: 'tags'; text?: string; offset?: number; limit?: number; version?: string; }
export interface TagPage {
    repo: string; version: string; tags: TagEntry[]; offset: number; limit: number;
    total: number; tagCount: number; nextOffset?: number; capturedAt: string;
}
export class TagStateChangedError extends Error {}
export interface TreeEntry { path: string; name: string; mode: string; object: string; type: 'tree' | 'blob' | 'commit'; kind: 'directory' | 'file' | 'executable' | 'symlink' | 'submodule'; }
export interface TreeQuery { kind: 'tree'; revision: string; directory?: string; text?: string; offset?: number; limit?: number; version?: string; }
export interface TreePage { repo: string; revision: string; directory: string; tree: string; version: string; entries: TreeEntry[]; offset: number; limit: number; total: number; nextOffset?: number; }
export class TreeStateChangedError extends Error {}
export interface MergeQuery { kind: 'merge'; }
export interface MergeState {
    repo: string; repoVersion: string; version: string; active: boolean; canFinish: boolean;
    head: string; branch: string; mergeHead?: string; conflicts: number; staged: number | null;
    pointers: boolean; message: string; messageNotice?: string; reason?: string;
    canAbort?: boolean; abortVersion?: string; abortReason?: string;
}
export class MergeStateChangedError extends Error {}
export interface RemoteEntry { name: string; fetchUrls: string[]; pushUrls: string[]; fetchCount: number; pushCount: number; pushUsesFetch: boolean; editable: boolean; reason?: string; }
export interface RemoteQuery { kind: 'remotes'; offset?: number; limit?: number; version?: string; text?: string; }
export interface RemotePage { repo: string; repoVersion: string; version: string; remoteVersion: string; entries: RemoteEntry[]; total: number; offset: number; limit: number; nextOffset?: number; canAdd: boolean; reason?: string; }
export class RemoteStateChangedError extends Error {}
export interface ReflogEntry { index: number; revision: string; selector: string; date: string; actor: string; email: string; subject: string; subjectTruncated: boolean; identityTruncated: boolean; }
export interface ReflogQuery { kind: 'reflog'; ref?: string; text?: string; offset?: number; limit?: number; version?: string; }
export interface ReflogPage { repo: string; repoVersion: string; ref: string; version: string; entries: ReflogEntry[]; total: number; sampled: number; truncated: boolean; available: boolean; offset: number; limit: number; nextOffset?: number; capturedAt: string; notice: string; }
export class ReflogStateChangedError extends Error {}
export interface RepoDetails { repo: Repository; branches: Branch[]; remotes: string[]; remoteBranches: RemoteBranch[]; stashes: Stash[]; tags: Tag[]; }
export interface CommitDraft { message: string; version: string; updatedAt?: string; }
export type DraftQuery = { kind: 'draft'; action: 'read' } | { kind: 'draft'; action: 'save'; message: string; version: string };
export interface Commit { sha: string; short: string; author: string; date: string; subject: string; refs: string; parents: string[]; boundary?: boolean; }
export interface CommitPerson { name: string; email: string; date: string; }
export interface CommitDetails { sha: string; subject: string; message: string; parents: string[]; author: CommitPerson; committer: CommitPerson; shallow: boolean; }
export interface BlameLine { line: number; originalLine: number; sha: string; author: string; email: string; date: string; summary: string; originalPath: string; boundary: boolean; text: string; }
export interface BlameQuery { revision: string; path: string; start?: number; boundary?: string; }
export interface FileBlame { revision: string; path: string; start: number; totalLines: number; lines: BlameLine[]; nextStart?: number; boundary: string; shallow: boolean; notice?: string; }
export type InspectQuery = { kind: 'commit'; revision: string } | ({ kind: 'blame' } & BlameQuery);
export interface HistorySearch { field: 'message' | 'author'; text: string; }
export interface HistoryQuery { scope: 'current' | 'all'; cursor?: string; search?: HistorySearch; path?: string; }
export interface HistoryPage { commits: Commit[]; cursor?: string; scope: HistoryQuery['scope']; tipCount: number; shallow: boolean; filtered: boolean; search?: HistorySearch; path?: string; }
export type SyncDirection = 'outgoing' | 'incoming';
export interface SyncQuery { kind: 'sync'; direction?: SyncDirection; snapshot?: string; start?: number; }
export interface SyncPage {
    snapshot: string; direction: SyncDirection; start: number; nextStart?: number; commits: Commit[];
    state: 'ready' | 'unborn' | 'detached' | 'no-upstream' | 'gone' | 'invalid';
    relation?: 'equal' | 'ahead' | 'behind' | 'diverged' | 'unrelated' | 'unknown';
    branch: string; head: string; upstreamRef: string; upstreamHead: string; remote?: string;
    ahead?: number; behind?: number; shallow: boolean; capturedAt: string; fetchedAt?: string; notice: string;
}
export interface CompareQuery { base: string; target: string; mode: 'direct' | 'merge-base'; }
export interface Comparison { base: string; target: string; baseLabel: string; targetLabel: string; effectiveBase: string; mode: CompareQuery['mode']; files: ChangedFile[]; leftOnly: number; rightOnly: number; shallow: boolean; }
export type Action = 'forkResetPreferred' | 'forkSmartGit' | 'forkResetDev' | 'merge' | 'commitSelected' | 'beginMerge' | 'abortMerge' | 'beginRebase' | 'continueRebase' | 'abortRebase' | 'stageRebaseBinary' | 'discardLines' | 'discardFiles' | 'restoreFiles' | 'restoreStashFiles' | 'stage' | 'unstage' | 'stageLines' | 'unstageLines' | 'resolveConflict' | 'commit' | 'amendCommit' | 'finishMerge' | 'addRemote' | 'setRemoteUrl' | 'setRemotePushUrl' | 'resetRemotePushUrl' | 'fetch' | 'fetchAll' | 'updateAll' | 'push' | 'syncPush' | 'pull' | 'switch' | 'createBranch' | 'createBranchAt' | 'renameBranch' | 'deleteBranch' | 'setUpstream' | 'unsetUpstream' | 'checkoutRemote' | 'createTag' | 'deleteTag' | 'stashPush' | 'stashSelected' | 'stashApply' | 'stashDrop' | 'syncSubmodules' | 'lfsFetch' | 'cherryPick';
export interface OperationRequest {
    repo: string;
    version: string;
    action: Action;
    paths?: string[];
    includePointers?: boolean;
    /** syncPush only: push the replayed commits straight to the upstream branch; the local branch and worktree stay as they are. */
    keepWorktree?: boolean;
    message?: string;
    branch?: string;
    newBranch?: string;
    remote?: string;
    revision?: string;
    /** cherryPick only: parent number (1-based) to diff a merge commit against. */
    mainline?: number;
    /** pull only: a Prefab open without unsaved edits is closed for the pull, then reopened with its node selection restored. */
    reopenPrefab?: boolean;
    remoteBranch?: string;
    upstreamRevision?: string;
    tag?: string;
    tagKind?: 'lightweight' | 'annotated';
    tagObject?: string;
    mergeVersion?: string;
    rebaseVersion?: string;
    remoteVersion?: string;
    url?: string;
    stashRef?: string;
    stashPart?: ChangedFile['stashPart'];
    includeUntracked?: boolean;
    restoreIndex?: boolean;
    lines?: { path: string; version: string; ids: string[] };
    resolution?: { path: string; version: string; mode: 'content' | 'delete' | 'stage2' | 'stage3' | 'edited' | 'submodule'; text?: string; commit?: string };
    /** Filled in by the agent bridge for a commit bound to a task, never taken from a caller: the task's files, project-relative. */
    taskPaths?: string[];
    /**
     * updateAll from the panel only: one repository the conflict pre-check stopped is updated with the conflicting files
     * taken from the update ('remote') or kept as they are locally ('mine'); the local edits are first backed up to a kept
     * Stash entry. Bound to the reported HEAD, target commit and files. Not offered to agents.
     */
    conflictChoice?: { repo: string; side: 'mine' | 'remote'; files: string[]; head: string; upstream: string };
}
export interface OperationMetrics { elapsedMs: number; gitCalls: number; gitMs: number; networkGitMs: number; }
export interface Plan {
    metrics?: OperationMetrics;
    token: string;
    title: string;
    description: string;
    paths: string[];
    warnings: string[];
    /** General guidance only; warnings remains the complete list for all clients. */
    generalWarnings?: string[];
    /**
     * Stable ids for some general guidance (text → id). A client remembers an acknowledged note by its id, so rewording a
     * note does not show it again; a note whose meaning changes gets a new id.
     */
    warningKeys?: Record<string, string>;
    /** Optional structured presentation; description remains complete for older clients. */
    descriptionSummary?: string;
    repositories?: string[];
    /** Only updateAll may reuse an explicitly confirmed project/rules key. */
    repeatConfirmationKey?: string;
    /** Epoch ms; prepare sets it PLAN_TTL_MS ahead. */
    expiresAt: number;
    patch?: string;
    /** Panel hint only; the same one-time token and execution checks still apply. */
    directIndexAction?: 'stage' | 'unstage';
    /** syncPush only: whether an existing push authorization covers this plan (own commits, no unverified overlap, no pointers, no asset conflict). */
    syncPushReview?: SyncPushReview;
    /** push only: every local commit the fast-forward push sends, oldest first (the remote tip is their base). */
    pushCommits?: PushCommit[];
}
export interface PushCommit { sha: string; subject: string; author: string; merge?: boolean; }
export interface SyncPushReview { pendingCommits: number; autoProceed: boolean; stopReasons: string[]; }
// 单提交推送因远端已前进被拒绝；代理桥据此附上可执行的同步后推送预览。
export class PushRemoteMovedError extends Error {
    readonly code = 'PUSH_REMOTE_MOVED';
    constructor(message: string, readonly remoteTip: string) { super(message); }
}
// How long a prepared Git plan stays executable. Execute still re-checks fingerprints, scope and remote state,
// so the window only has to cover reviewing the plan; GitDesk and the agent bridge both read this one constant.
// 60 分钟：执行前的指纹、范围和远端复核不变，延长只是让人看完计划、跑完检查后不必重新预览。
export const PLAN_TTL_MS = 60 * 60 * 1000;
// 范围审核申请（git_desk_scope_review mode=request）的有效期与完整差异上限；审核队列、capabilities 和环境诊断读同一份常量。
// 24 小时：申请常隔夜才处理，批准时仍按申请时的内容快照核对，内容变了照样作废。差异上限 2 MB，更大的分批申请。
export const SCOPE_REVIEW_TTL_MS = 24 * 60 * 60 * 1000;
export const SCOPE_REVIEW_PATCH_BYTES = 2 * 1024 * 1024;
// 范围检查（git_desk_task_status、prepare/execute/commit_check 共用）与 MCP 写入前的整文件保护（protectTaskContent）
// 共用 task-scope.ts 的 reviewGate，按同一个 reviewPolicy.mode 判断；这里只做说明。
export const TASK_REVIEW_CHECKS = {
    scopeReview: 'warn（可选，单人机器）：tiered 会拦下的 mixed 文件改成 warnings（附 HEAD→磁盘差异摘录），不阻止。tiered：范围内的 preExisting 文件放行；mixed 文件整文件已暂存（暂存区与磁盘一致）且未经人工审核时报 MIXED_WHOLE_FILE。strict（默认）：实际操作路径中 preExisting / mixed 文件未经人工审核时报 PREEXISTING_CHANGES / MIXED_CHANGES。范围外路径在三种策略下都报 OUTSIDE_SCOPE。',
    protectTaskContent: '与范围检查同一条规则，按动作细分：stage、commitSelected 整文件纳入 mixed 文件（strict 下含 preExisting）且未经人工审核时报 MIXED_WHOLE_FILE；commit、amendCommit 中任务开始时已有暂存内容的文件（tiered 下仅 mixed）未经人工审核时报 PREEXISTING_INDEX；stageLines 只按选中行纳入，tiered 下不拦。warn 下同样的判断只进 warnings。',
    effect: 'reviewPolicy.mode 由 agent-settings.json 的 reviewPolicy（"warn" / "tiered" / "strict"）决定；未配置时沿用旧的 requireHumanReview（true→strict，false→tiered）；都没有时为 strict。共享工作区（可能混有他人未提交改动）请设 strict 或 tiered：mixed 文件要 stageLines 拆分或经 git_desk_scope_review 批准。',
} as const;
// execute refused a plan before any task started: the token is not held (PLAN_UNKNOWN) or its window has passed (PLAN_EXPIRED).
export class PlanRefusedError extends Error {
    constructor(readonly code: 'PLAN_UNKNOWN' | 'PLAN_EXPIRED', message: string, readonly expiresAt?: number) { super(message); }
}
export type UpdatePhase = 'waiting' | 'notRun' | 'stopped' | 'uninitialized' | 'fetchCheck' | 'notUpdated' | 'stashFastForward' | 'fastForward' | 'done' | 'unfinished' | 'waitingRun' | 'skipped' | 'running';
export interface RepositoryUpdate { id: string; status: 'queued' | 'running' | 'success' | 'failed' | 'skipped'; phase: string; phaseId?: UpdatePhase; detail: string; codes?: string[]; branch?: string; head?: string; stashOid?: string; mergeAlternative?: { head: string; upstream: string; trackingRef: string }; /** Stopped by the conflict pre-check: the files, and the HEAD and target commit a one-click choice is bound to. */ conflicts?: { files: string[]; head: string; upstream: string }; /** Full per-commit report of a diverged repository (skipped/replayed commits or the overlap table). */ report?: string; }
export interface Task {
    kind?: 'updateAll';
    metrics?: OperationMetrics;
    recovery?: 'repreview';
    remoteOnly?: boolean;
    /** Neither reads nor writes the files of the checkout, so editing in Creator can go on while it runs. */
    editorFree?: boolean;
    workspace?: { id: string; root: string; isolated: boolean };
    id: string;
    title: string;
    status: 'running' | 'success' | 'failed';
    log: string;
    startedAt: string;
    finishedAt?: string;
    repositories?: RepositoryUpdate[];
}
export interface Snapshot { project: string; root: string; repositories: Repository[]; task: Task | null; lastProjectUpdate?: Task; fetchedAt: Record<string, string>; }
export interface FileRevision { revision: string; path: string; }
export interface FileSnapshot extends FileRevision { object: string; mode: string; kind: TreeEntry['kind']; }
export interface FileComparisonInfo { version: string; left: FileSnapshot; right: FileSnapshot; }
export interface FileCompareQuery { left: FileRevision; right: FileRevision; view?: 'summary' | 'patch' | 'before' | 'after'; offset?: number; limit?: number; version?: string; force?: boolean; }
export interface FileComparePage {
    repo: string; comparison: FileComparisonInfo; summary: string; view: 'summary' | 'patch' | 'before' | 'after';
    before: { kind: 'text' | 'image' | 'notice'; characters: number; lfs: boolean; notice?: string };
    after: { kind: 'text' | 'image' | 'notice'; characters: number; lfs: boolean; notice?: string };
    patchAvailable: boolean; patchNotice?: string; text: string; offset: number; limit: number; total: number; nextOffset?: number; cachedUpToMs: number;
}
export class FileComparisonStateChangedError extends Error {}
export class StashStateChangedError extends Error {}
export interface WorktreeSnapshot { path: string; kind: 'file' | 'missing'; hash: string; mode: number; size: number; }
export interface WorktreeComparisonInfo { version: string; left: FileSnapshot; right: WorktreeSnapshot; diskOnly: true; normalization: 'raw'; }
export interface WorktreeCompareQuery { left: FileRevision; path: string; view?: FileCompareQuery['view']; offset?: number; limit?: number; version?: string; }
export interface WorktreeComparePage extends Omit<FileComparePage, 'comparison'> { comparison: WorktreeComparisonInfo; }
export interface IndexSnapshot { path: string; kind: 'file' | 'missing'; object?: string; mode: string; stage: 0; entryVersion: string; size: number; }
export interface IndexComparisonInfo { version: string; left: FileSnapshot; right: IndexSnapshot; indexOnly: true; normalization: 'raw'; }
export type IndexCompareQuery = WorktreeCompareQuery;
export interface IndexComparePage extends Omit<FileComparePage, 'comparison'> { comparison: IndexComparisonInfo; }
export interface DiffRequest { repo: string; path: string; area: 'worktree' | 'index' | 'commit' | 'stash' | 'compare' | 'conflict' | 'tree' | 'file-compare' | 'worktree-compare' | 'index-compare'; revision?: string; baseRevision?: string; stashPart?: ChangedFile['stashPart']; left?: FileRevision; right?: FileRevision; force?: boolean; }
export interface FileContent { exists?: boolean; text?: string; image?: string; notice?: string; lfs?: boolean; }
export interface PatchLine { id?: string; kind: ' ' | '+' | '-'; text: string; oldLine?: number; newLine?: number; noNewline?: boolean; }
export interface PatchHunk { header: string; oldStart: number; oldCount: number; newStart: number; newCount: number; lines: PatchLine[]; }
export interface PartialDiff { version: string; hunks: PatchHunk[]; }
export interface ConflictStage { stage: 1 | 2 | 3; mode: string; object: string; content: FileContent; }
/** 子模块指针冲突：只列出不会丢掉任一侧子模块提交的记录选项（所选提交同时包含 stage 2 与 stage 3）。 */
export interface SubmoduleConflictChoice { commit: string; source: 'stage2' | 'stage3' | 'checkout'; label: string; }
export interface SubmoduleConflict { checkout?: string; choices: SubmoduleConflictChoice[]; }
export interface ConflictView { path: string; status: string; operation: string; version: string; stages: ConflictStage[]; working: FileContent; workingExists: boolean; sideChoices?: (2 | 3)[]; recovery?: { stashOid: string; head: string }; resolution?: 'content' | 'delete'; blockedReason?: string; submodule?: SubmoduleConflict; }
export interface FileDiff { path: string; before: FileContent; after: FileContent; patch: string; partial?: PartialDiff; partialReason?: string; summary?: string; conflict?: ConflictView; comparison?: FileComparisonInfo; worktreeComparison?: WorktreeComparisonInfo; indexComparison?: IndexComparisonInfo; patchNotice?: string; }
export interface Host {
    assertAvailable?(): void;
    // Creator 主工程给出忙标记文件：execute 到任务结束期间写着它，无头模式据此不在 Creator 的 Git 任务中间写入。
    gitBusyMarker?: string;
    // relevant: project-relative files of a commit and of the task behind it. Given these, an unsaved tab stops the
    // commit only when it is one of them; any other is let through, and the answer is the note to show for it.
    // worktreeChange 与 relevant 同时给出时，relevant 是这次操作会改写的工程相对路径（拉取、切换、同步）：
    // 只有未保存或正在 Prefab 编辑的文件在其中时才拒绝；没给 relevant 时仍要求保存全部场景并退出 Prefab 编辑。
    checkEditor(worktreeChange?: boolean, relevant?: string[]): Promise<string | void>;
    beforeWorktreeChange(relevant?: string[]): Promise<void>;
    // A returned string is a note for the operation log (e.g. scripts touched so Creator re-resolves new imports).
    // written: every file the operation changed (absolute paths), when known exactly. Only those folders are refreshed,
    // and an empty list (nothing under assets/ changed) skips the refresh and scene reload; omitted refreshes everything.
    afterWorktreeChange(relevant?: string[], written?: string[]): Promise<void | string>;
    // Reports a syncPush preview's network probe and fetch, which run outside a task, so the host can treat them as busy.
    remoteProbe?(active: boolean): void;
    // pull 的 reopenPrefab，只有 Creator 主工程提供：预览时核对（有草稿即拒绝，未在编辑 Prefab 返回 null），
    // 执行时关闭并记下选中节点，拉取后重新打开并恢复选中，返回写进任务日志的说明。
    prefabForReopen?(): Promise<{ uuid: string; name: string } | null>;
    parkPrefab?(): Promise<ParkedPrefab | null>;
    reopenPrefab?(parked: ParkedPrefab): Promise<string>;
}
export type Reply<T> = { ok: true; data: T } | { ok: false; error: string; code?: 'EDITOR_PREPARATION_REQUIRED' | 'PANEL_SESSION_REQUIRED'; worktreeChange?: boolean };

export class FileStateChangedError extends Error {}

export interface RemoteCheckResult { state: 'busy' | 'unchanged' | 'changed'; checkedAt?: string; task?: Task; }
