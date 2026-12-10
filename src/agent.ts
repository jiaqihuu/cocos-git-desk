import { t } from './i18n';
import type { RebaseStatus } from './rebase';
import { FileStateChangedError } from './types';
import { ReflogQuery, ReflogPage, ReflogStateChangedError } from './types';
import { FileCompareQuery, FileComparePage, FileRevision, FileComparisonStateChangedError } from './types';
import { WorktreeCompareQuery, WorktreeComparePage } from './types';
import { IndexCompareQuery, IndexComparePage } from './types';
import { StashStateChangedError, PLAN_TTL_MS, PlanRefusedError, PushRemoteMovedError, SCOPE_REVIEW_TTL_MS, SCOPE_REVIEW_PATCH_BYTES, TASK_REVIEW_CHECKS } from './types';
import { RemoteQuery, RemotePage, RemoteStateChangedError } from './types';
import { createHash } from 'crypto';
import { headState } from './branch-actions';
import { Action, OperationRequest, Plan, Repository, Snapshot, Task, TagPage, TagQuery, TagStateChangedError } from './types';
import { EditorFileAction, EditorFileResult } from './editor-files';
import { TreePage, TreeQuery, TreeStateChangedError, MergeState, MergeStateChangedError } from './types';
import { ReviewPolicy, ScopeReview, reviewGate, reviewWarnings } from './task-scope';
import { fitReply } from './reply-fit';
import { TaskStoreLockedError } from './task-lock';
import { MetaCheckOptions, MetaCheckResult } from './meta-check';
import { HistoryQuery, HistoryPage, DiffRequest, CommitDetails, ChangedFile, SyncQuery, SyncPage } from './types';

export type AgentQuery = { kind: 'agent'; protocol: 1 } & (
    { op: 'capabilities' } |
    { op: 'repositories'; force?: boolean; version?: string; offset?: number; limit?: number } |
    { op: 'status'; force?: boolean } |
    { op: 'files'; force?: boolean; version?: string; offset?: number; limit?: number; text?: string } |
    { op: 'tags'; version?: string; offset?: number; limit?: number; text?: string } |
    { op: 'tree'; revision: string; directory?: string; version?: string; offset?: number; limit?: number; text?: string } |
    { op: 'remotes'; version?: string; offset?: number; limit?: number; text?: string } |
    ({ op: 'fileCompare' } & FileCompareQuery) |
    ({ op: 'worktreeCompare' } & WorktreeCompareQuery) |
    ({ op: 'indexCompare' } & IndexCompareQuery) |
    { op: 'reflog'; ref?: string; text?: string; offset?: number; limit?: number; version?: string } |
    { op: 'merge' } |
    { op: 'branches' | 'remoteBranches' | 'stashes'; offset?: number; limit?: number; text?: string; version?: string } |
    ({ op: 'history' } & Partial<HistoryQuery>) |
    { op: 'commitDetails' | 'commitFiles'; revision: string; offset?: number; limit?: number } |
    { op: 'sync'; direction?: 'incoming' | 'outgoing'; snapshot?: string; start?: number } |
    { op: 'diff'; path: string; area?: 'worktree' | 'index' | 'commit' | 'stash' | 'conflict'; revision?: string; stashPart?: ChangedFile['stashPart']; view?: 'summary' | 'patch' | 'before' | 'after' | 'lines'; offset?: number; limit?: number; version?: string } |
    { op: 'scopeStart'; title: string; paths: string[] } |
    { op: 'scopeList' } |
    { op: 'scopeExtend'; id: string; paths: string[] } |
    { op: 'scopeRebase'; id: string } |
    { op: 'scopeChanges'; id: string; includePointers?: boolean } |
    { op: 'commitCheck'; id: string; includePointers?: boolean; amendRevision?: string } |
    { op: 'prepare'; operation: Omit<OperationRequest, 'repo'>; taskId?: string } |
    { op: 'execute'; token: string; digest: string } |
    { op: 'task'; jobId?: string; taskId?: string; token?: string; logLimit?: number; waitMs?: number } |
    { op: 'navigate'; path: string; action: EditorFileAction }
);
export type AgentReply = { ok: true; data: { protocol: 1; op: string; result: unknown; context?: { id: string; root: string; isolated: boolean } } } |
    { ok: false; protocol: 1; op: string; code: string; error: string; refreshRequired: boolean; mayHaveSideEffects: boolean; [detail: string]: unknown };
interface AgentService {
    snapshot(force?: boolean): Promise<Snapshot>;
    supportedActions(): Action[];
    tags(repo: string, query: TagQuery): Promise<TagPage>;
    tree(repo: string, query: TreeQuery): Promise<TreePage>;
    compareFilePage(repo: string, query: FileCompareQuery): Promise<FileComparePage>;
    compareWorktreePage(repo: string, query: WorktreeCompareQuery): Promise<WorktreeComparePage>;
    compareIndexPage(repo: string, query: IndexCompareQuery): Promise<IndexComparePage>;
    reflog(repo: string, query: ReflogQuery): Promise<ReflogPage>;
    remotePage(repo: string, query: RemoteQuery): Promise<RemotePage>;
    rebaseStatus?(repo: string): Promise<RebaseStatus>;
    mergeState(repo: string): Promise<MergeState>;
    prepare(operation: OperationRequest): Promise<Plan>;
    prepareValidated?(operation: OperationRequest): Promise<Plan>;
    /** immediate: executed in the same call that previewed it, so the preview's runner may go on (project update only). */
    execute(token: string, scopeTaskId?: string, immediate?: boolean): Task;
    task(): Task | null;
    /** 当前任务或最近结束的执行任务；没有这个 ID 时返回 null。 */
    recentTask?(id: string): Task | null;
    recentTaskByToken?(token: string): Task | null;
    metaCheck?(repo: string, options: MetaCheckOptions): Promise<MetaCheckResult>;
    scopeStart?(repo: string, title: string, paths: string[], options?: { implicit?: boolean }): Promise<unknown>;
    scopeList?(repo: string): Promise<unknown>;
    scopeExtend?(repo: string, id: string, paths: string[]): Promise<unknown>;
    scopeRebase?(repo: string, id: string): Promise<unknown>;
    /** HEAD→磁盘的差异摘录，附在 warn 策略的警告上，让看计划的人知道这个混合文件里有什么。 */
    reviewDiff?(repo: string, path: string, limit: number): Promise<{ text: string; truncated: boolean }>;
    scopePolicy?(): Promise<ReviewPolicy>;
    scopeReview?(repo: string, id: string, paths?: string[], includePointers?: boolean, amendRevision?: string): Promise<ScopeReview>;
    scopeTaskPaths?(id: string): Promise<{ paths: string[]; canContinue: boolean } | null>;
    historyPage?(repo: string, query: HistoryQuery): Promise<HistoryPage>;
    commitDetails?(repo: string, revision: string): Promise<CommitDetails>;
    commitFiles?(repo: string, revision: string): Promise<ChangedFile[]>;
    syncPage?(repo: string, query: SyncQuery): Promise<SyncPage>;
    agentReferencePage?(repo: string, kind: 'branches' | 'remoteBranches' | 'stashes', query: { offset: number; limit: number; text?: string; version?: string }): Promise<unknown>;
    agentDiffPage?(repo: string, query: { path: string; area: 'worktree' | 'index' | 'commit' | 'stash' | 'conflict'; revision?: string; stashPart?: ChangedFile['stashPart']; view: 'summary' | 'patch' | 'before' | 'after' | 'lines'; offset: number; limit: number; version?: string }): Promise<unknown>;
}
type Navigate = (repo: string, name: string, action: EditorFileAction) => Promise<EditorFileResult>;
const RESPONSE_LIMIT = 256 * 1024;
const INPUT_LIMIT = 1024 * 1024;
const PLAN_LIMIT = 32;
// 本桥执行过的计划令牌 → 执行任务 ID，最多记最近这么多个，与服务保留的已结束任务数一致。
const JOB_LIMIT = 16;
// An expired plan is kept this long after expiry only so execute can answer PLAN_EXPIRED instead of PLAN_UNKNOWN.
const EXPIRED_PLAN_MEMORY_MS = 30 * 60 * 1000;
const queryKeys: Record<string, string[]> = {
    branches: ['offset', 'limit', 'text', 'version'], remoteBranches: ['offset', 'limit', 'text', 'version'], stashes: ['offset', 'limit', 'text', 'version'],
    history: ['scope', 'cursor', 'search', 'path'], commitDetails: ['revision'], commitFiles: ['revision', 'offset', 'limit'], sync: ['direction', 'snapshot', 'start'],
    diff: ['path', 'area', 'revision', 'stashPart', 'view', 'offset', 'limit', 'version'],
    capabilities: [], repositories: ['force', 'version', 'offset', 'limit'], status: ['force'],
    files: ['force', 'version', 'offset', 'limit', 'text'], tags: ['version', 'offset', 'limit', 'text'], prepare: ['operation', 'taskId', 'verbose', 'execute', 'wait', 'waitMs'],
    scopeStart: ['title', 'paths'], scopeList: [], scopeExtend: ['id', 'paths'], scopeRebase: ['id'], scopeChanges: ['id', 'verbose'], commitCheck: ['id', 'includePointers', 'amendRevision', 'verbose'],
    tree: ['revision', 'directory', 'version', 'offset', 'limit', 'text'],
    fileCompare: ['left', 'right', 'view', 'offset', 'limit', 'version', 'force'],
    worktreeCompare: ['left', 'path', 'view', 'offset', 'limit', 'version'],
    indexCompare: ['left', 'path', 'view', 'offset', 'limit', 'version'],
    remotes: ['version', 'offset', 'limit', 'text'], reflog: ['ref', 'text', 'offset', 'limit', 'version'], merge: [], rebaseStatus: [],
    execute: ['token', 'digest', 'wait', 'waitMs'], task: ['jobId', 'taskId', 'token', 'logLimit', 'waitMs'], navigate: ['path', 'action'],
};
class AgentError extends Error {
    // details are structured fields added to the error reply (for example expiresAt or missing), never a replacement for code.
    constructor(readonly code: string, message: string, readonly refreshRequired = false, readonly details: Record<string, unknown> = {}) { super(message); }
}
function object(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AgentError('INVALID_REQUEST', t('agent.requestMustBeJsonObject'));
    return value as Record<string, unknown>;
}
function text(value: unknown, name: string, max = 4096): string {
    if (typeof value !== 'string' || !value || value.length > max || value.includes('\0')) throw new AgentError('INVALID_REQUEST', name + t('agent.mustBeNonEmptyString'));
    return value;
}
function integer(value: unknown, fallback: number, min: number, max: number): number {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new AgentError('INVALID_REQUEST', t('agent.integerRange', { min, max }));
    return value;
}
function choice<T extends string>(value: unknown, values: readonly T[], fallback: T): T {
    if (value === undefined) return fallback;
    const found = values.find(item => item === value);
    if (found === undefined) throw new AgentError('INVALID_REQUEST', t('agent.unsupportedEnum'));
    return found;
}
function keys(value: Record<string, unknown>, allowed: string[]): void {
    if (Object.keys(value).some(key => !allowed.includes(key))) throw new AgentError('INVALID_REQUEST', t('agent.unknownFields'));
}
function summary(repo: Repository): unknown {
    return {
        id: repo.id, path: repo.path, name: repo.name, parent: repo.parent, initialized: repo.initialized,
        branch: repo.branch, head: repo.head, headState: headState(repo), upstream: repo.upstream, ahead: repo.ahead, behind: repo.behind,
        version: repo.version, operation: repo.operation, error: repo.error,
        counts: {
            files: repo.files.length, conflicts: repo.files.filter(file => file.conflict).length,
            worktree: repo.files.filter(file => !file.conflict && file.worktree !== ' ').length,
            index: repo.files.filter(file => !file.conflict && file.index !== ' ' && file.index !== '?').length,
        }, remoteCacheOnly: true,
    };
}
function verbose(query: Record<string, unknown>): boolean {
    if (query.verbose !== undefined && typeof query.verbose !== 'boolean') throw new AgentError('INVALID_REQUEST', t('agent.verboseBoolean'));
    return query.verbose === true;
}
// MCP replies default to what an agent acts on: paths, classifications and blockers. Fingerprints,
// object ids and patch bodies stay available with verbose: true (the panel keeps using the full data).
function compactReview(review: ScopeReview, full: boolean): unknown {
    if (full) return review;
    const counts: Record<string, number> = {};
    for (const file of review.files) counts[file.classification] = (counts[file.classification] ?? 0) + 1;
    return { ...review, files: review.files.map(file => ({ path: file.path, index: file.index, worktree: file.worktree, classification: file.classification, inScope: file.inScope, humanReviewed: file.humanReviewed, ...(file.stagedAtStart ? { stagedAtStart: true } : {}), ...(file.indexOnlyChange ? { indexOnlyChange: true } : {}), ...(file.submodule ? { submodule: true } : {}), ...(file.conflict ? { conflict: true } : {}) })),
        summary: { files: review.files.length, inScope: review.files.filter(file => file.inScope).length, byClassification: counts, blockers: review.blockers.length }, compact: true, note: t('agent.verboseNoteFingerprints') };
}
function protectTaskContent(review: ScopeReview, action: Action, paths: string[]): ScopeReview {
    const blockers = [...review.blockers], warnings = [...review.warnings ?? []];
    // 与范围检查同一条规则（reviewGate）；旧版后端没有 reviewPolicy 字段时按 humanReviewRequired 映射。
    const mode = review.reviewPolicy ?? (review.humanReviewRequired ? 'strict' : 'tiered');
    if (action !== 'stage' && action !== 'stageLines' && action !== 'commit' && action !== 'commitSelected' && action !== 'amendCommit') return review;
    for (const f of review.files) {
        if (!paths.includes(f.path) || f.humanReviewed) continue;
        for (const blocker of reviewGate(mode, f, action)) {
            // 范围检查已报过同一路径同一原因时不重复。
            if (!blockers.some(item => item.code === blocker.code && item.path === f.path)) blockers.push({ ...blocker, path: f.path });
        }
        // warn 策略：同样的判断只当警告，不阻止。
        for (const warning of reviewWarnings(mode, f, action)) {
            if (!warnings.some(item => item.code === warning.code && item.path === f.path)) warnings.push({ ...warning, path: f.path });
        }
    }
    return { ...review, blockers, ...(warnings.length ? { warnings } : {}), canProceed: review.canProceed && !blockers.length };
}
// 警告附上的差异摘录：每个文件最多这么多字符，最多附这么多个文件，其余只列路径（用 git_desk_query diff 看全文）。
const WARNING_DIFF_CHARS = 6000, WARNING_DIFF_FILES = 8;
// 一步完成（prepare 带 execute:true）只开放给不改写历史、不动工作区的三个动作；推送只能是钉住 HEAD 的快进推送。
const ONE_STEP_ACTIONS = new Set<Action>(['stage', 'commitSelected', 'push']);
const PROTECTED_ACTIONS = ['stage', 'stageLines', 'commit', 'commitSelected', 'amendCommit'];
// 结构化回复里最多带这么多条 blockers（按条数和 JSON 字节数取先到的上限），整份回复要留在 256 KiB 以内。
const BLOCKER_LIMIT = 200, BLOCKER_BYTES = 64 * 1024, BLOCKER_TEXT_ITEMS = 10;
// 范围或 .meta 检查挡住预览：blockers 放进数组字段给脚本读，error 只写一段可读摘要，不再把 JSON 塞进文字。
function blockerFields(blockers: ScopeReview['blockers']): Record<string, unknown> {
    const kept: ScopeReview['blockers'] = [];
    let bytes = 0;
    for (const item of blockers) {
        const size = Buffer.byteLength(JSON.stringify(item));
        if (kept.length >= BLOCKER_LIMIT || bytes + size > BLOCKER_BYTES) break;
        kept.push(item); bytes += size;
    }
    return { blockers: kept, blockersTotal: blockers.length, ...(kept.length < blockers.length ? { blockersTruncated: true } : {}) };
}
function blockedError(code: 'SCOPE_BLOCKED' | 'META_BLOCKED', blockers: ScopeReview['blockers'], extra: Record<string, unknown> = {}): AgentError {
    const lines = blockers.slice(0, BLOCKER_TEXT_ITEMS).map(item => item.code + (item.path ? ' ' + item.path : '') + '：' + item.message.replace(/[。；]+$/, ''));
    const title = code === 'SCOPE_BLOCKED' ? '任务范围检查未通过' : '资源与 .meta 检查未通过';
    const message = `${title}（共 ${blockers.length} 项，完整列表见 blockers 字段）：${lines.join('；')}${blockers.length > lines.length ? `；另有 ${blockers.length - lines.length} 项` : ''}。没有生成预览。`;
    return new AgentError(code, message, true, { ...blockerFields(blockers), ...extra });
}
// 单提交推送因远端前进被拒；按 code 判断，兼容跨模块边界后 instanceof 失效的情况。
function remoteMoved(error: unknown): boolean {
    return error instanceof PushRemoteMovedError || (!!error && typeof error === 'object' && (error as { code?: unknown }).code === 'PUSH_REMOTE_MOVED');
}
function compactPlan(plan: Plan, full: boolean): unknown {
    if (full || plan.patch === undefined) return plan;
    const { patch, ...rest } = plan;
    return { ...rest, patchBytes: Buffer.byteLength(patch), compact: true, note: t('agent.verboseNotePatch') };
}
// Bounded waits keep one MCP call under the adapter's 120-second HTTP timeout even when a call first
// queues behind another operation (up to queueMs) and then waits for its own task.
// 等待上限 300 秒：适配器与传输层对这几个工具的超时相应放宽到 360 秒（见 git-desk-mcp.py 的 timeoutClass long）。
const EXECUTE_WAIT_LIMIT = 300000, STATUS_WAIT_LIMIT = 300000;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.max(1, ms)));
// 需要人在 Creator 里点确认的动作：覆盖或丢弃别人可能还要的东西（fork 强制同步的 reset --hard／clean -fd、推送、删分支）。
// 代理只能发起，不能自己批准：确认框是 Creator 的原生对话框，MCP 工具点不到；没有界面（无头、CLI）时直接拒绝。
export const HUMAN_CONFIRM_ACTIONS: ReadonlySet<Action> = new Set<Action>(['forkResetPreferred', 'forkResetDev', 'push', 'syncPush', 'deleteBranch']);
// 等人确认的上限：适配器对 execute 等 360 秒，留出排队和执行的时间。超时后这份预览作废，晚到的点击不会再执行它。
export const HUMAN_CONFIRM_WAIT_MS = 240000;
const HUMAN_CONFIRM_EFFECTS: Partial<Record<Action, string>> = { push: '推送到远端', syncPush: '重放本地提交后推送到远端', deleteBranch: '删除分支', forkResetPreferred: '强制把仓库同步到首选分支（reset --hard）', forkResetDev: '强制把仓库同步到 dev 并清理未跟踪文件（reset --hard、clean -fd）' };
export interface HumanConfirmRequest { repo: string; action: Action; title: string; description: string; paths: string[]; warnings: string[]; }
export interface AgentOptions { queueMs?: number; waitMs?: number; pollMs?: number;
    /** 在界面里问人；true 才执行。不提供时，HUMAN_CONFIRM_ACTIONS 里的动作一律拒绝（HUMAN_CONFIRMATION_REQUIRED）。 */
    confirmHuman?: (request: HumanConfirmRequest, options?: { deadline: number }) => Promise<boolean>;
    confirmWaitMs?: number; }
// 执行任务 ID 叫 jobId，与范围记录的 taskId 区分；id 保留给旧调用方。
function taskView(task: Task | null, limit: number): unknown {
    return task && { ...task, jobId: task.id, repositories: task.repositories?.map(row => ({ ...row, detail: row.detail.slice(0, 150), detailTruncated: row.detail.length > 150 })), log: limit ? task.log.slice(-limit) : '', logTruncated: task.log.length > limit, requiresPolling: task.status === 'running' };
}

export interface HeldAgentPlan { repo: string; digest: string; expires: number; confirm?: HumanConfirmRequest; scope?: { id: string; version: string; paths: string[]; action: Action; includePointers: boolean; amendRevision?: string } }
export class AgentBridge {
    private plans = new Map<string, HeldAgentPlan>();
    private preparing = false;
    // 只供无头模式（headless.ts）使用：登记随进程结束而消失，执行时从磁盘放回同一份摘要和任务范围，再走同一个 execute。
    heldPlan(token: string): HeldAgentPlan | undefined { return this.plans.get(token); }
    restorePlan(token: string, entry: HeldAgentPlan): void { this.plans.set(token, entry); }
    private jobs: Array<{ jobId: string; token: string }> = [];

    constructor(private service: AgentService, private navigate: Navigate, private options: AgentOptions = {}) {}
    // Callers that arrive while a preview or task is running wait their turn for a bounded time instead
    // of being refused at once; agents that fire calls in parallel otherwise just retry in a loop.
    // 预览令牌只在这里登记：摘要覆盖完整预览，超量时先清掉过期的，再挤出最早的。
    private holdPlan(repo: string, plan: Plan, action: Action | undefined, scope?: { id: string; version: string; paths: string[]; action: Action; includePointers: boolean; amendRevision?: string }): string {
        const digest = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
        if (Buffer.byteLength(JSON.stringify(plan)) > RESPONSE_LIMIT - 1024) throw new AgentError('RESPONSE_TOO_LARGE', t('agent.previewTooLarge'));
        while (this.plans.size >= PLAN_LIMIT) { const stale = [...this.plans].find(([, item]) => item.expires <= Date.now()); this.plans.delete(stale ? stale[0] : this.plans.keys().next().value!); }
        this.plans.set(plan.token, { repo, digest, expires: plan.expiresAt, scope, ...(action && HUMAN_CONFIRM_ACTIONS.has(action) ? { confirm: { repo, action, title: plan.title, description: plan.description, paths: plan.paths.slice(0, 20), warnings: plan.warnings } } : {}) });
        return digest;
    }
    // 单提交推送因远端前进被拒时，附上可执行的同步后推送预览（syncPush.plan.token / syncPush.digest）。
    // 按 plan.syncPushReview 核对技术风险，并复用已明确覆盖对应原因的授权；未覆盖的原因再确认。
    private async remoteMovedPush(repo: string, operation: OperationRequest, refusal: Error & { remoteTip?: string }, full: boolean): Promise<AgentError> {
        const sync: OperationRequest = { repo, version: operation.version, action: 'syncPush', ...(operation.remote ? { remote: operation.remote } : {}) };
        let plan: Plan;
        try { plan = await (this.service.prepareValidated ? this.service.prepareValidated(sync) : this.service.prepare(sync)); }
        catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            // 顶层 retry/nextStep 由这里明确给出，适配器不再按通用“被拒绝、修正后再调用”补齐。
            return new AgentError('PUSH_REMOTE_MOVED', `${refusal.message} 同步后推送预览也被拒绝：${reason} 没有推送任何提交；请把原因告诉用户。`, true, { remoteTip: refusal.remoteTip, syncPushRefused: reason, retry: false, nextStep: '没有推送任何提交：把 syncPushRefused 的原因告诉用户，等用户决定；不要重复预览推送，也不要改用裸 Git。' });
        }
        const digest = this.holdPlan(repo, plan, 'syncPush');
        const review = plan.syncPushReview ?? { pendingCommits: 0, autoProceed: false, stopReasons: ['预览缺少同步审核结果；需要用户确认。'] };
        const nextStep = review.autoProceed
            ? '可自动继续：先向用户说明将重放的提交、SHA 会改变、远端带来的文件数（plan.paths）、三方文本重放与临时 Stash（如有）和备份引用，然后在原推送授权下用 syncPush.plan.token / syncPush.digest 执行；用户反对时不执行。'
            : `逐项审核停止原因：${review.stopReasons.join(' ')} 核对已有具体或持续授权；已明确覆盖的确认原因不重复询问，未覆盖的先确认。工具硬拒绝、冲突和不确定写入不得绕过。`;
        return new AgentError('PUSH_REMOTE_MOVED', `${refusal.message} 已附带同步后推送预览（syncPush）；${nextStep}`, false, {
            remoteTip: refusal.remoteTip, retry: false, nextStep,
            syncPush: { plan: compactPlan(plan, full), digest, autoProceed: review.autoProceed, pendingCommits: review.pendingCommits, stopReasons: review.stopReasons, requiresReview: true, executed: false, nextStep },
        });
    }
    private async idle(message: string, preparingCounts = true): Promise<void> {
        const busy = () => (preparingCounts && this.preparing) || this.service.task()?.status === 'running';
        if (!busy()) return;
        const deadline = Date.now() + (this.options.queueMs ?? 45000);
        while (busy() && Date.now() < deadline) await sleep(Math.min(100, deadline - Date.now()));
        if (busy()) throw new AgentError('BUSY', message);
    }
    // Asset/.meta pairing, staging consistency and uuid checks join the task review of a commit, so a
    // commit that would leave an asset without its .meta is blocked before it reaches Git.
    private async withMeta(repo: string, review: ScopeReview, options: MetaCheckOptions): Promise<ScopeReview & { meta?: MetaCheckResult }> {
        if (!this.service.metaCheck) return review;
        const meta = await this.service.metaCheck(repo, options);
        const blockers = meta.blockers.map(issue => ({ code: issue.code, path: issue.path, message: issue.message + (issue.related ? '（' + issue.related + '）' : '') }));
        return { ...review, meta, blockers: [...review.blockers, ...blockers], canProceed: review.canProceed && blockers.length === 0 };
    }
    private async settle(taskId: string, waitMs: number): Promise<Task | null> {
        const deadline = Date.now() + waitMs;
        let current = this.service.task();
        while (current?.status === 'running' && current.id === taskId && Date.now() < deadline) { await sleep(Math.min(100, deadline - Date.now())); current = this.service.task(); }
        return current;
    }

    // warn 策略的警告附上 HEAD→磁盘差异摘录（最多 WARNING_DIFF_FILES 个文件），让看计划的人知道混合文件里有哪些改动会一起进去。
    private async warningDiffs(repo: string, review: ScopeReview): Promise<ScopeReview> {
        if (!review.warnings?.length || !this.service.reviewDiff) return review;
        const warnings: NonNullable<ScopeReview['warnings']> = [], shown = new Set<string>();
        for (const warning of review.warnings) {
            if (!warning.path || shown.has(warning.path) || shown.size >= WARNING_DIFF_FILES) { warnings.push(warning); continue; }
            try {
                const diff = await this.service.reviewDiff(repo, warning.path, WARNING_DIFF_CHARS);
                shown.add(warning.path);
                warnings.push({ ...warning, diff: diff.text, ...(diff.truncated ? { diffTruncated: true } : {}) });
            } catch { warnings.push(warning); }
        }
        return { ...review, warnings };
    }
    // 破坏性动作的人工确认。返回等待用的毫秒数，从执行等待里扣掉，整个调用仍在适配器超时内。
    // 不管结果如何，这份预览只给人看一次：拒绝、超时或没有界面都删掉令牌，代理要再试只能重新预览、再问一次人。
    private confirming = new Set<string>();
    private async confirmHuman(token: string, plan: HeldAgentPlan, request: HumanConfirmRequest): Promise<number> {
        const ask = this.options.confirmHuman;
        const details = { action: request.action, retry: false, humanOnly: true };
        if (!ask) {
            this.plans.delete(token);
            throw new AgentError('HUMAN_CONFIRMATION_REQUIRED', `${request.action}（${HUMAN_CONFIRM_EFFECTS[request.action] ?? request.action}）必须由人在 Creator 的 Git Desk 里确认；当前没有可确认的界面（无头模式或命令行）。没有执行任何操作。`, false,
                { ...details, nextStep: '把这一步交给用户：请用户打开 Creator，在 Git Desk 面板里自己操作，或让你重新预览后在 Creator 弹出的确认框里点“确认执行”。不要改用裸 Git。' });
        }
        if (this.confirming.has(token)) throw new AgentError('BUSY', '这个预览已经在等用户确认，不要重复执行。', false, { retry: false });
        this.confirming.add(token);
        const since = Date.now(), limit = this.options.confirmWaitMs ?? HUMAN_CONFIRM_WAIT_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let answer: boolean | 'timeout';
        try {
            answer = await Promise.race([
                // deadline 让界面在超时时自己关掉确认窗口；超时判定仍以这里的计时为准。
                ask(request, { deadline: since + limit }).then(value => value === true, () => false),
                new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), limit); }),
            ]);
        } finally { if (timer) clearTimeout(timer); this.confirming.delete(token); }
        if (answer !== true) {
            this.plans.delete(token);
            if (answer === 'timeout') throw new AgentError('HUMAN_CONFIRMATION_TIMEOUT', `等了 ${Math.round(limit / 1000)} 秒没有人在 Creator 里确认，这个预览已作废，之后再点确认也不会执行。没有执行任何操作。`, true,
                { ...details, nextStep: '问用户是否还要做；用户同意后重新预览，再请用户在 Creator 弹出的确认框里点“确认执行”。不要改用裸 Git。' });
            throw new AgentError('HUMAN_DECLINED', `用户在 Creator 里拒绝了 ${request.action}。没有执行任何操作，这个预览已作废。`, false,
                { ...details, nextStep: '告诉用户这一步没做；除非用户再次明确要求，不要重新预览同一操作，也不要改用裸 Git。' });
        }
        // 确认期间预览可能已过期或被挤出：仍按原规则拒绝。
        if (this.plans.get(token) !== plan) throw new AgentError('PLAN_UNKNOWN', '等待确认期间这个预览已被清理。没有执行任何操作，请重新预览。', true);
        return Date.now() - since;
    }
    // git_desk_execute 与 prepare 的 execute:true 共用：每种拒绝都发生在任何任务开始之前，什么都没执行。
    private async executePlan(repo: string, token: string, digest: string, wait: boolean, waitMs: number, effects: (value: boolean) => void, immediate = false): Promise<unknown> {
        const plan = this.plans.get(token);
        // Each refusal names one cause; none of them started anything, so a fresh prepare is always safe.
        if (!plan) throw new AgentError('PLAN_UNKNOWN', `没有这个预览令牌：可能已经执行过、被更新的预览挤出（最多保留 ${PLAN_LIMIT} 个）、过期太久、扩展重载过，或属于其他上下文。没有执行任何操作，请重新预览。`, true);
        if (plan.repo !== repo) throw new AgentError('PLAN_REPO_MISMATCH', `这个预览属于仓库 ${plan.repo}，不是 ${repo}。没有执行任何操作；请用预览时的 repo 和 context 执行，或重新预览。`, true, { planRepo: plan.repo });
        if (plan.expires <= Date.now()) throw new AgentError('PLAN_EXPIRED', `预览已在 ${new Date(plan.expires).toISOString()} 过期。没有执行任何操作，请重新预览后再执行。`, true, { expiresAt: plan.expires });
        if (plan.digest !== digest) throw new AgentError('PLAN_DIGEST_MISMATCH', '摘要与预览不符：请原样回传 prepare 返回的 digest。没有执行任何操作；不确定计划内容时重新预览。', true);
        if (plan.confirm) waitMs = Math.max(0, waitMs - await this.confirmHuman(token, plan, plan.confirm));
        await this.idle(t('agent.busyReadTaskFirst'));
        // The queue can hold a call for up to queueMs: the plan may have expired or been used meanwhile.
        if (this.plans.get(token) !== plan) throw new AgentError('PLAN_UNKNOWN', '排队期间这个预览已被执行、挤出或清理。没有执行任何操作，请重新预览。', true);
        if (plan.expires <= Date.now()) throw new AgentError('PLAN_EXPIRED', `预览在排队期间于 ${new Date(plan.expires).toISOString()} 过期。没有执行任何操作，请重新预览后再执行。`, true, { expiresAt: plan.expires });
        this.preparing = true;
        let started: Task | undefined;
        try {
            if (plan.scope) {
                if (!this.service.scopeReview) throw new AgentError('SCOPE_BLOCKED', t('agent.taskScopeBackendUnavailable'));
                const review = protectTaskContent(await this.service.scopeReview(repo, plan.scope.id, plan.scope.paths, plan.scope.includePointers, plan.scope.amendRevision), plan.scope.action, plan.scope.paths);
                if (!review.canProceed || review.snapshotVersion !== plan.scope.version) { this.plans.delete(token); throw new AgentError('SCOPE_CHANGED', t('agent.scopeChangedAfterPreview'), true, review.blockers.length ? blockerFields(review.blockers) : {}); }
            }
            this.plans.delete(token); effects(true);
            try {
                started = this.service.execute(token, plan.scope?.id, immediate);
                this.jobs = [{ jobId: started.id, token }, ...this.jobs.filter(item => item.token !== token)].slice(0, JOB_LIMIT);
            }
            catch (error) {
                // GitDesk keeps its own plan store (32 plans, 8 MiB): it can drop or expire a token this bridge still holds.
                // Its refusal comes before any task starts, so nothing ran.
                if (!(error instanceof PlanRefusedError)) throw error;
                effects(false);
                throw new AgentError(error.code, error.code === 'PLAN_EXPIRED' ? `预览已在 ${new Date(error.expiresAt ?? plan.expires).toISOString()} 过期。没有执行任何操作，请重新预览后再执行。`
                    : 'Git Desk 已不再保留这个预览（可能被更新或更大的预览挤出）。没有执行任何操作，请重新预览。', true, error.code === 'PLAN_EXPIRED' ? { expiresAt: error.expiresAt ?? plan.expires } : {});
            }
        } finally { this.preparing = false; }
        // The reply carries the final status when the task ends within the wait budget; otherwise the
        // caller continues with task_status and waitMs rather than a polling loop.
        const since = Date.now();
        const current = wait && waitMs > 0 && started.status === 'running' ? await this.settle(started.id, waitMs) : this.service.task();
        const final = current?.id === started.id ? current : this.service.recentTask?.(started.id) ?? started;
        return { ...(taskView(final, 4000) as Record<string, unknown>), completed: final.status !== 'running', requiresPolling: final.status === 'running', waitedMs: Date.now() - since,
            ...(final.status === 'running' ? { note: '任务仍在执行；用 git_desk_task_status {jobId, waitMs} 继续等待，不要循环轮询' } : {}) };
    }

    private operation(repo: string, value: unknown): OperationRequest {
        const input = object(value);
        const strings = ['version', 'action', 'message', 'branch', 'newBranch', 'remote', 'revision', 'remoteBranch', 'upstreamRevision', 'stashRef', 'stashPart', 'tag', 'tagKind', 'tagObject', 'mergeVersion', 'rebaseVersion', 'remoteVersion', 'url'];
        const booleans = ['includePointers', 'keepWorktree', 'includeUntracked', 'restoreIndex', 'reopenPrefab'];
        keys(input, [...strings, ...booleans, 'paths', 'lines', 'resolution', 'mainline']);
        if (input.mainline !== undefined && (typeof input.mainline !== 'number' || !Number.isInteger(input.mainline) || input.mainline < 1 || input.mainline > 16)) throw new AgentError('INVALID_REQUEST', 'mainline 必须为 1–16 的整数。');
        text(input.version, 'version', 256);
        const action = text(input.action, 'action', 64);
        if (!this.service.supportedActions().some(item => item === action)) throw new AgentError('UNSUPPORTED_ACTION', t('agent.actionUnsupported'));
        for (const key of strings) if (input[key] !== undefined) text(input[key], key, key === 'message' ? 5000 : 4096);
        for (const key of booleans) if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new AgentError('INVALID_REQUEST', key + t('agent.mustBeBoolean'));
        if (action === 'amendCommit' && input.paths !== undefined) throw new AgentError('INVALID_REQUEST', '修订提交使用整个暂存区，不接受 paths；请先整理索引。');
        if (input.tagKind !== undefined && input.tagKind !== 'lightweight' && input.tagKind !== 'annotated') throw new AgentError('INVALID_REQUEST', t('agent.tagKindValues'));
        if (input.stashPart !== undefined && input.stashPart !== 'tracked' && input.stashPart !== 'index' && input.stashPart !== 'untracked') throw new AgentError('INVALID_REQUEST', t('agent.stashPartValues'));
        if (input.paths !== undefined) {
            if (!Array.isArray(input.paths) || input.paths.length > 5000) throw new AgentError('INVALID_REQUEST', t('agent.pathsLimit5000'));
            for (const item of input.paths) text(item, 'path');
        }
        if (input.lines !== undefined) {
            const lines = object(input.lines); keys(lines, ['path', 'version', 'ids']);
            text(lines.path, 'lines.path'); text(lines.version, 'lines.version', 256);
            if (!Array.isArray(lines.ids) || !lines.ids.length || lines.ids.length > 15000) throw new AgentError('INVALID_REQUEST', t('agent.lineIdsInvalid'));
            for (const id of lines.ids) text(id, 'line id', 128);
        }
        if (input.resolution !== undefined) {
            const resolution = object(input.resolution); keys(resolution, ['path', 'version', 'mode', 'text', 'commit']);
            text(resolution.path, 'resolution.path'); text(resolution.version, 'resolution.version', 256);
            if (!['content', 'delete', 'stage2', 'stage3', 'edited', 'submodule'].includes(String(resolution.mode))) throw new AgentError('INVALID_REQUEST', t('agent.invalidResolution'));
            if (resolution.mode === 'submodule' ? typeof resolution.commit !== 'string' || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(resolution.commit) : resolution.commit !== undefined)
                throw new AgentError('INVALID_REQUEST', 'commit 仅用于 submodule 方式，取冲突读取结果 conflict.submodule.choices 中的完整提交 SHA。');
            if (resolution.mode === 'edited' ? typeof resolution.text !== 'string' || resolution.text.length > 200000 : resolution.text !== undefined)
                throw new AgentError('INVALID_REQUEST', '合并结果仅用于 edited 方式，最多 200000 字符。');
        }
        // The JSON round trip freezes caller-owned arrays before any asynchronous preparation.
        return { ...JSON.parse(JSON.stringify(input)), repo };
    }

    async handle(repo: string, value: unknown): Promise<AgentReply> {
        let op = 'unknown', mayHaveSideEffects = false;
        try {
            text(repo, 'repo');
            let encoded: string;
            try { encoded = JSON.stringify(value); } catch { throw new AgentError('INVALID_REQUEST', t('agent.requestNotSerializable')); }
            if (!encoded || Buffer.byteLength(encoded) > INPUT_LIMIT) throw new AgentError('INVALID_REQUEST', '请求超过 1 MiB 或不是 JSON。');
            const query = object(JSON.parse(encoded));
            if (query.kind !== 'agent' || query.protocol !== 1) throw new AgentError('UNSUPPORTED_PROTOCOL', t('agent.kindProtocol'));
            op = text(query.op, 'op', 64);
            const allowed = Object.prototype.hasOwnProperty.call(queryKeys, op) ? queryKeys[op] : undefined;
            if (!allowed) throw new AgentError('UNSUPPORTED_OPERATION', t('agent.unknownOp'));
            keys(query, ['kind', 'protocol', 'op', ...allowed]);
            if (query.force !== undefined && typeof query.force !== 'boolean') throw new AgentError('INVALID_REQUEST', t('agent.forceBoolean'));
            for (const [token, plan] of this.plans) if (plan.expires + EXPIRED_PLAN_MEMORY_MS <= Date.now()) this.plans.delete(token);
            let result: unknown;
            if (op === 'capabilities') {
                const reviewPolicy = await this.service.scopePolicy?.();
                const taskIdRequired = reviewPolicy?.mode === 'strict';
                result = {
                    protocol: 1, entry: "Editor.Message.request('cocos-git-desk', 'details', repo, query)",
                    operations: Object.keys(queryKeys), actions: this.service.supportedActions(),
                    limits: { requestBytes: INPUT_LIMIT, responseBytes: RESPONSE_LIMIT, pageSize: 200, treeDirectoryEntries: 20000, reflogPageSize: 100, reflogRecentEntries: 1000, remotePageSize: 50, fileComparisonCharacters: 16000, fileComparisonCacheBytes: 8388608, fileComparisonCacheMs: 10000, fileComparisonConcurrentReads: 2, worktreeComparisonFileBytes: 5242880, worktreeComparisonPatchTextBytes: 2097152, worktreeComparisonCacheMs: 0, indexComparisonFileBytes: 5242880, indexComparisonPatchTextBytes: 2097152, indexComparisonCacheMs: 0, remoteCount: 1000, tagReferences: 10000, pendingPlans: PLAN_LIMIT, recentJobs: JOB_LIMIT, planTtlMs: PLAN_TTL_MS, taskLogCharacters: 8000 },
                    headStates: { attached: 'HEAD is on a local branch', detached: 'HEAD is a commit without a current branch; createBranchAt can preserve a pinned commit without switching', unborn: 'no current commit; do not infer detached from an empty branch name', unavailable: 'uninitialized or failed repository read; refresh before planning' },
                    writeFlow: ['status: read version', 'prepare: inspect full plan, paths and warnings', 'execute: echo token and digest after review', 'execute waits for its task by default (wait, waitMs up to 300000); task: jobId (or the plan token) with waitMs long-polls instead of looping; taskId is the old name of jobId, not a scope task ID', 'a task commit is one round: commitSelected with the task paths, instead of stage then commit', 'one step: prepare with execute:true runs stage, commitSelected or a pinned fast-forward push right after the same checks and returns plan, digest and execution together', 'In tiered or warn mode, stage/stageLines/commit/commitSelected/amendCommit without taskId create or reuse an implicit task at the current state (implicitTask in the reply); its pre-existing changes count as unattributed mixed files; strict reviewPolicy and plans over 500 paths still require an explicit task (TASK_REQUIRED)', 'read queries (git_desk_query, task list/changes, commit_check) may run in parallel; writes queue'],
                    planErrors: { PLAN_UNKNOWN: 'token not held: already executed, pushed out by newer previews, forgotten after reload or from another context; prepare again', PLAN_REPO_MISMATCH: 'token belongs to planRepo; execute with the repo/context used for prepare', PLAN_EXPIRED: 'expiresAt (epoch ms) has passed; prepare again', PLAN_DIGEST_MISMATCH: 'echo the digest returned by prepare unchanged', nothingExecuted: true, planTtlMs: PLAN_TTL_MS },
                    capabilityMissing: { code: 'CAPABILITY_MISSING', missing: 'names the absent capability (for example isolatedActions:<action>)', next: 'report the gap to the user; do not fall back to raw Git, which skips the task baseline, backups and full index checks' },
                    taskScopes: { persistedLocally: true, perRepository: true, exactPaths: true, maximumTasks: 32, taskLimitScope: 'continuable tasks per repository per context', taskLimitReached: 'scopeStart archives finished tasks first, then the oldest implicit tasks, then the oldest explicit tasks without changes in their paths; explicit tasks with uncommitted changes in their paths are never auto-archived (start fails instead); records move to agent-task-archives and are listed under archived', staleTasks: 'incompatible tasks archived on scopeStart; original baseline retained', implicitTask: 'In tiered or warn mode, prepare without taskId for a protected action starts a task over the plan paths at the current state, or reuses a continuable implicit task with the same path set (implicitTask.reused); the reply names it (implicitTask.id); changes already present when it started are unattributed and reviewed like mixed files (warn: warning with diff; tiered: stageLines or approval); not created for message-only amends; more than 500 paths without taskId is refused with TASK_REQUIRED', headChangedOnPrepare: 'prepare with a taskId whose HEAD_CHANGED runs the same check as git_desk_task_rebase first and continues when the anchor moved (taskRebase in the reply)', continuation: 'same branch, unrelated fast-forward commits or verified scoped commits/amends; a new or other named branch at the anchor commit continues directly; original baseline retained', extendTool: 'git_desk_task_extend', rebaseTool: 'git_desk_task_rebase', rebase: 'after HEAD_CHANGED: moves only the continuation anchor when every commit touching task paths is upstream, a recorded task commit or a replay (patch-id) and no task path that differs between anchors has uncommitted changes; per-path refusals otherwise; never touches worktree or index', reviewPolicy, reviewTtlMs: SCOPE_REVIEW_TTL_MS, reviewPatchBytes: SCOPE_REVIEW_PATCH_BYTES, reviewChecks: TASK_REVIEW_CHECKS, maximumDirtyFiles: 500, maximumFileBytes: 16777216, maximumTotalBytes: 134217728, ownershipInferred: false, protectedActions: PROTECTED_ACTIONS, mcpRequiresTaskId: taskIdRequired, legacyIpcTaskIdOptional: !taskIdRequired, mixedChanges: 'scope check and whole-file protection share one rule chosen by reviewPolicy.mode: warn (opt-in, single-user machine) lets mixed files through as reviewWarnings with a HEAD-to-disk diff excerpt; tiered lets in-scope preExisting files through and requires stageLines or an exact approval for mixed files; strict (default) blocks every preExisting/mixed file until approved (see reviewChecks); approved content must match exactly; baseline remains unchanged', scopeReviewApproval: 'git_desk_scope_review mode=approve with userApproval (the user agreed in chat) approves a pending request id, or requests and approves taskId+paths in one call; same exact-content snapshot as the panel', mcpTransport: 'Python 3 stdio to authenticated loopback RPC; not remote HTTP MCP', mcpTokensSeparateFromIpc: true },
                    actionParameters: {
                        merge: { required: ['version','revision'], optional: ['message','includePointers'], fastForward: true, automaticCommit: 'when conflict-free', conflicts: 'leave pending merge', previewContentLimits: false },
                        commitSelected: { required: ['version','paths','message'], taskIdRequired, wholeFiles: true, rejectsStagedOutsideSelection: false, keepsOtherStagedEntries: 'other staged files are not committed and stay staged as they were: the commit is built in a temporary index from HEAD plus the selected paths, then the selected index entries are set to the new HEAD', previewUsesTemporaryIndex: true, oneStep: 'execute:true' },
                        ...(this.service.supportedActions().includes('amendCommit') ? { amendCommit: { required: ['version', 'revision', 'message'], optional: ['includePointers'], taskIdRequired, fullCurrentHeadShaOnly: true, entireIndex: true, acceptsPaths: false, messageOnly: true, commitCheckParameter: 'amendRevision', rewritesHead: true, rejectsCachedPublishedCommits: true, remoteCacheProvesUnpublished: false, explainBeforeUse: true, requiresAmendAuthorization: 'not for an unpushed HEAD (no remote-tracking ref contains it): the commit authorization covers it; a published commit is refused as a history rewrite', preservesTaskBaseline: true, pushes: false, automaticRetry: false } } : {}),
                        projectTools: { actions: this.service.supportedActions().filter(action => action.startsWith('fork')), required: ['version', 'branch'], optional: ['remote'], platform: 'native Git / Python 3 discovery', scope: 'entire Creator project initialized repositories', previewRemote: 'local cache only', executeFetchesAndPinsTarget: true, executeOpensTerminal: false, resetsDiscardTrackedChanges: true, cleanVariantRemovesUntracked: true, requiresSavedEditor: true },
                        ...(this.service.supportedActions().includes('updateAll') ? {updateAll:{required:['version'],acceptsPaths:false,scope:'entire Creator project including initialized nested submodules',prepareFetches:false,executeFetches:'parallel ls-remote of every repository remote first; fetches the repositories whose upstream head differs from the local tracking ref in parallel (others reuse it; a failed probe falls back to the original per-repository query), then prefetches in parallel the Git LFS objects of every fast-forward that changes filter=lfs paths (git lfs fetch <remote> <target>; failures only logged, the merge downloads on demand), then checks and fast-forwards each repository sequentially',fastForwardOnly:false,diverged:'attached branch that diverged from its upstream: local commits whose patch-id matches an upstream commit (git cherry \'=\') are dropped; merge commits are dropped only when re-merging their parents gives their exact tree; the remaining truly local commits are replayed oldest-first onto the upstream tip (same raw-entry replay and checks as syncPush, no pointers) when none of their paths overlaps upstream changes; the tree is verified, refs/git-desk/backup/<branch>-<time>-<random> keeps the old HEAD and the branch moves with reset --keep; never pushes. Uncommitted edits on incoming paths (with their .meta, related paths and all staged paths) are stashed as \'Git Desk 临时保存（同步前）<branch> <time>\' before reset --keep and restored with stash apply --index, dropped only when clean; a conflicting restore keeps the stash and the conflict (phase 已同步，恢复本地改动冲突, branch already moved, backup named). Overlap, merges with own content, rewritten remote, occupied incoming paths, gitlinks/.gitmodules/conflicts/intent-to-add in the stash scope, local gitlink commits or gpgsign stop that repository only with report (overlapping commits sha/subject/author/date vs files, same-issue hint) and Fork as the manual fallback',detachedHead:'select latest remote branch using migrated Fork rules; ambiguous selection fails',temporaryStash:'overlapping edits and staged paths; restore index; retain on conflict',pushes:false,initializesSubmodules:false,automaticRetry:false,progress:'task.repositories: id,status,phase,detail,branch,head,report (diverged repositories: skipped/replayed commits or the overlap table)',requiresSavedEditor:true}} : {}),
                        ...(this.service.supportedActions().includes('beginMerge')?{beginMerge:{required:['version','revision'],fullCommitShaOnly:true,minimumGit:'2.34',requiresCleanTree:true,strategy:'ort',fastForward:false,automaticCommit:false,autoStash:false,renameDetection:false,rerereReuse:false,recordsCleanStart:true,maxPaths:50}}:{}),
                        ...(this.service.supportedActions().includes('abortMerge')?{abortMerge:{required:['version','mergeVersion'],reads:'merge.abortVersion',requiresRecordedCleanStart:true,alwaysBacksUp:false,automaticRetry:false}}:{}),
                        ...Object.fromEntries(['discardFiles','restoreFiles'].filter(action=>this.service.supportedActions().some(value=>value===action)).map(action=>[action,{required:['version','paths',...(action==='restoreFiles'?['revision']:[])],worktreeOnly:true,preservesIndex:true,alwaysBacksUp:false,maxPaths:50,fileBytes:10485760,totalBytes:52428800,requiresSavedEditor:true,restoreSource:action==='discardFiles'?'index':'full commit SHA',runsCustomFilters:false,lfs:'filter=lfs via git-lfs only (also restoreStashFiles); LFS object must already be local (run lfsFetch first, else refused before writing); real content verified by sha256/size, never leaves a pointer; discardLines and merges still refuse LFS',postCheckoutHooks:true}])),
                        ...(this.service.supportedActions().includes('restoreStashFiles') ? {restoreStashFiles:{required:['version','paths','stashRef','revision','stashPart'],stashParts:['tracked','index','untracked'],revision:'full retained stash commit SHA matching stashRef',worktreeOnly:true,preservesIndex:true,preservesStash:true,alwaysBacksUp:false,maxPaths:50,fileBytes:10485760,totalBytes:52428800,requiresSavedEditor:true,expandsAssetMeta:true,requiresExistingParents:true,rejectsDeletionEntries:true,rejectsUntrackedCollisions:true,runsCustomFilters:false,postCheckoutHooks:true,automaticRetry:false}} : {}),
                        ...(this.service.supportedActions().includes('discardLines') ? {discardLines:{required:['version','lines'],reads:'diff worktree -> partial.version and hunk line ids',worktreeOnly:true,preservesIndex:true,preservesUnselectedContent:true,alwaysBacksUp:false,maxPaths:1,fileBytes:5242880,patchJsonBytes:131072,maxLineIds:15000,encoding:'UTF-8 LF only',expandsAssetMeta:false,requiresSavedEditor:true,runsCustomFilters:false,automaticRetry:false}} : {}),
                        ...(this.service.supportedActions().includes('pull') ? { pull: { required: ['version'], optional: ['remote', 'includePointers', 'reopenPrefab'], reopenPrefab: 'when the only editor blocker is a Prefab open in prefab mode with no unsaved edits: execute closes it, pulls, refreshes assets, reopens the same Prefab and reselects the previously selected nodes by name/sibling-index path (node uuids change on reopen); any unsaved scene or Prefab still refuses with EDITOR_PREPARATION_REQUIRED; a dirty scene found under the Prefab after closing stops without pulling (the Prefab is not switched back over a dirty scene; the task log says so); a failed reopen is only logged in the task; Creator project only', fastForwardOnly: true, fetchesUpstreamBranchOnExecute: true, submoduleRecursion: false, includePointers: 'same meaning as merge/commitSelected: only lets an unstaged local submodule checkout that differs from the recorded gitlink pass when the incoming commits also change that gitlink; the parent pointer moves, the submodule worktree does not (syncSubmodules afterwards); staged pointers, submodule-internal edits and other overlapping files still refuse' } } : {}),
                        ...(this.service.supportedActions().includes('push') ? { push: { required: ['version'], withUpstream: 'revision = expected full HEAD SHA; the remote tip must be an ancestor of it: a fast-forward push sends every local commit after the remote tip (plan.pushCommits lists them oldest first, also in the description) with --force-with-lease pinned to that tip; never syncs or replays itself', remoteMoved: 'when the remote has commits HEAD lacks, prepare fails with code PUSH_REMOTE_MOVED and carries an executable syncPush preview (syncPush.plan.token, syncPush.digest, autoProceed, stopReasons); with autoProceed=true execute it under the same push authorization after telling the user, otherwise review stopReasons against existing explicit or standing authorization and ask only for uncovered reasons; hard refusals remain blocked', firstPublish: 'without upstream or revision, preview publishing the branch', oneStep: 'execute:true with revision' } } : {}),
                        ...(this.service.supportedActions().includes('resolveConflict') ? { resolveConflict: { required: ['version', 'resolution.path', 'resolution.version', 'resolution.mode'], contentOrDelete: 'mark the reviewed disk result in the index', submodule: 'only for conflict.submodule (all stages are gitlinks): resolution.commit must be one of conflict.submodule.choices (a commit containing both stage 2 and stage 3, both of which descend from stage 1); writes that single gitlink to the index and drops its conflict stages; never moves the submodule checkout, commits or continues the operation; blocked when a side rolled the pointer back, the submodule is uninitialized, shallow or missing objects', stage2OrStage3: 'use only when conflict.sideChoices includes that stage; backs up current work, replaces one ordinary text workfile, leaves all conflict stages for a separate review', edited: 'ordinary UTF-8 text only; resolution.text up to 200000 characters; preview, back up and save the workfile without staging; separately mark resolved after review', continuesGitOperation: false } } : {}),
                        ...(this.service.supportedActions().includes('syncPush') ? { syncPush: { required: ['version'], optional: ['remote', 'includePointers'], useFor: 'explicit branch synchronization and push; review all outgoing commits and any replay', prepareProbesRemote: 'ls-remote of the upstream head; fetches only that branch when it moved, into a private ref first, without writing FETCH_HEAD; the tracking ref is not moved when the preview is refused as a rewrite', nothingIncoming: 'plain push', incoming: 'updates the current local branch even without local commits; drops already-delivered commits only after content checks; replays local commits from raw entries or preflighted three-way UTF-8 text trees as single-parent commits, then backup and reset --keep; no merge commits; resource conflicts stop before the branch moves', explainBeforeUse: 'when plan.title is the replay plan (同步后推送当前分支), tell the user before execute: the commits to replay, that their SHAs change, the incoming file count (plan.paths), any three-way replay or temporary stash and the backup ref. plan.syncPushReview.autoProceed=true means the existing push authorization (提交推送) covers it: execute unless the user objects. It stays true for several commits, three-way text replays already verified by the dry run, an autoStash whose every restore was dry-run merged cleanly, and incoming Creator assets that no local change touches. autoProceed=false lists stopReasons, only for: a committer that is not the current identity (or unknown), local or incoming submodule pointers, overlapping paths not covered by a verified text replay (asset/.meta counted as one), Creator assets (.prefab/.scene/.meta or under assets/) on both sides, and a stash restore that may conflict: match each reason against existing explicit or standing authorization; ask before execute only for uncovered reasons. Hard refusals, conflicts and uncertain writes cannot be bypassed', refusesWhen: ['remote history rewritten (old tracking tip not an ancestor, or a commit to push was on an earlier tracking-ref value)', 'merge commit in local range whose tree differs from re-merging its parents (clean merges are dropped; commits already upstream by patch-id are skipped and listed separately)', 'unresolved same-path text conflicts, binary/LFS/Prefab conflicts, custom merge drivers, case/file-directory/resource-meta clashes or possibly reverted content', 'local gitlink change without includePointers (the panel offers an explicit opt-in)', 'uncommitted changes on incoming paths or their .meta pairs only when the stash scope holds a gitlink, .gitmodules, an unmerged path or an intent-to-add entry (other uncommitted edits are stashed and restored, see autoStash)', 'ignored or untracked files on disk where incoming adds a path', 'commit.gpgsign=true', 'unsaved Creator scenes when incoming touches Creator assets', 'remote branch deleted (fetch to prune, then push)'], autoStash: 'dirty incoming paths plus their changed .meta/folder .meta/rename partners and every staged path are listed in the plan warnings, stashed after the pre-move re-check (literal pathspecs, submodule.recurse=false, --include-untracked only for untracked related files, never ignored files) as \'Git Desk 临时保存（同步前）<branch> <time>\', re-applied with stash apply --index after reset --keep and dropped only when clean; on conflict the stash and the conflict stay, the task fails with the conflicting files, the moved branch and its backup ref, and nothing is pushed; any failure before the move re-applies and drops the stash (kept and reported if that fails); never retried', requiresLocalSync: true, keepWorktree: { supported: false, reason: 'Every push must update the current local branch first; keepWorktree is rejected.' }, completion: 'Read the actual remote tip after the operation and require local HEAD/upstream to match with ahead=0 and behind=0; report incomplete otherwise; no automatic retry', incomingPointers: 'applied to HEAD and the index only; submodule worktrees are not updated; suggest syncSubmodules afterwards', rewritesUnpushedShas: true, keepsMessageAuthorAndAuthorDate: true, backupRef: 'refs/git-desk/backup/<branch>-<timestamp>-<random>; the newest 5 per branch are kept after a successful run', failedMove: 'a failed reset --keep restores what it wrote and drops the backup only after a clean re-check; otherwise the task log lists the paths and keeps the backup', executeRechecksRemote: true, force: false, automaticRetry: false } } : {}),
                        ...(this.service.supportedActions().includes('cherryPick') ? { cherryPick: { required: ['version', 'revision'], optional: ['mainline', 'includePointers'], fullCommitShaOnly: true, minimumGit: '2.40', mainline: 'required for merge commits (1-based parent), rejected otherwise', writesWorktreeOnly: true, stages: false, commits: false, then: 'git_desk_task_start the listed paths, then commitSelected', dryRun: 'merge-tree --write-tree against the commit parent before any write; conflicts refuse with the conflicting paths and no partial writes', refuses: ['commit already contained in HEAD or patch-id equivalent present', 'result identical to HEAD', 'root commit', 'operation in progress, conflicts or staged changes', 'local edits overlapping written paths (case-insensitive, asset/.meta pairs)', 'untracked or ignored files where the pick adds paths', 'submodule pointer changes unless includePointers (then skipped, never written)'], keepsUnrelatedLocalChanges: true, verifiesWorktreeAgainstDryRun: true, requiresSavedEditor: true, autoStash: false, automaticRetry: false } } : {}),
                        ...(this.service.supportedActions().includes('createBranchAt') ? { createBranchAt: { required: ['version', 'branch', 'revision'], fullCommitShaOnly: true, minimumGit: '2.54', createsRefOnly: true, switchesBranch: false, acceptsPaths: false, runsReferenceTransactionHooks: true, setsUpstream: false, pushes: false } } : {}),
                        ...Object.fromEntries(['addRemote', 'setRemoteUrl', 'setRemotePushUrl', 'resetRemotePushUrl'].filter(action => this.service.supportedActions().some(value => value === action)).map(action => [action, { required: ['version', 'remoteVersion', 'remote', ...(action === 'resetRemotePushUrl' ? [] : ['url'])], reads: 'remotes', changesLocalConfig: true, atomicConfigFile: true, connectsRemote: false, rejectsInheritedOrRewrittenConfig: true }])),
                        ...(this.service.supportedActions().includes('stashSelected') ? { stashSelected: { required: ['version', 'paths'], optional: ['message', 'includeUntracked'], maximumPaths: 5000, wholeFiles: true, includesIndexAndWorktree: true, expandsRelatedAssetsAndMeta: true, rejectsStagedOutsideScope: true, changesWorktree: true, requiresSavedEditor: true } } : {}),
                        ...(this.service.supportedActions().includes('finishMerge') ? { finishMerge: { required: ['version', 'mergeVersion', 'message'], optional: ['includePointers'], reads: 'merge', entireIndex: true, acceptsPaths: false, ordinaryTwoParentMergeOnly: true, requiresSavedEditor: true, preservesHooksAndSigning: true, pushes: false } } : {}),
                    },
                    rules: ['Same GitDesk service and editor protections as the panel; MCP uses authenticated loopback RPC, no arbitrary shell or eval.', 'A prepared plan is not user authorization. Follow the human instruction scope.', `Executing ${[...HUMAN_CONFIRM_ACTIONS].join(', ')} opens a confirmation dialog in Creator that only a person can answer; chat approval does not replace it. HUMAN_DECLINED means do not retry unless the user asks again; without Creator (headless) they are refused with HUMAN_CONFIRMATION_REQUIRED.`, 'All commits include the whole index; staging can expand related asset/meta paths.', 'amendCommit only rewrites an unpushed HEAD (refused when a remote-tracking ref contains it), so commit authorization covers it; report the original and new SHA and the staged scope afterwards. A published commit is a history rewrite and is refused here.', 'Never retry a failed or uncertain write automatically. Refresh and inspect task status.', 'Remote references are cached; read queries do not fetch.', 'For ordinary push requests use push with revision pinned to the current HEAD on an existing upstream; every local commit after the remote tip goes out (plan.pushCommits). When that push is refused with PUSH_REMOTE_MOVED, the refusal carries a syncPush preview: if syncPush.autoProceed is true, the push authorization covers it, so state the commit to replay, that its SHA changes, the incoming file count and the backup ref, then execute that token/digest; if false, review stopReasons against existing explicit or standing authorization and ask only for uncovered reasons; never bypass hard refusals, conflicts or uncertain writes. Other syncPush use needs an explicitly requested branch synchronization. Never start a fresh syncPush on your own after any other push refusal. Rebuild and reload are required for source changes; do not claim activated from typecheck alone.'],
                    reads: {
                        rebaseStatus: 'Git Desk 本地 Rebase 会话、固定上游、备份、冲突和暂存结果；version 用于继续、终止或暂存二进制决议。不读远端、不写仓库。',
                        merge: 'op=merge -> canFinish/version are for finishing; canAbort/abortVersion/abortReason are separate and require a matching clean-start journal; beginMerge task success means pending merge, possibly conflicts, not a created commit',
                        reflog: 'op=reflog -> local HEAD, refs/heads or refs/remotes log entries (remote-tracking events on this machine only; no network); recent readable window, versioned pages, event dates; selectors are display only, recovery uses pinned commit SHA',
                        fileCompare: 'op=fileCompare -> two pinned commit/path snapshots, metadata or bounded text fragments; image bytes omitted; no worktree writes or implicit LFS fetch',
                        worktreeCompare: 'op=worktreeCompare -> left pinned commit/path versus path on saved disk; raw bytes, no editor buffers/filters/LFS expansion; always rereads disk, cachedUpToMs=0; pagination requires comparison.version, STATE_CHANGED on edit; image bytes omitted; read-only',
                        indexCompare: 'op=indexCompare -> left pinned commit/path versus exact current index stage-0 path, excluding disk edits; raw objects, no LFS expansion; missing distinct from empty; conflicts and intent-to-add rejected; no completed cache; pagination binds comparison.version for this entry only; image bytes omitted; read-only',
                        remotes: 'op=remotes -> raw local configuration pages; remoteVersion binds writes, version binds pagination; inherited/rewrite/multivalue configurations are read-only',
                        details: 'Use op=branches/remoteBranches/stashes for bounded versioned pages; no network fetch', tags: 'op=tags -> versioned local metadata pages; object is the ref OID, commit is the direct commit target when available; no annotation text or signature verification', history: 'op=history, scope=current|all, optional search={field:message|author,text}, path, cursor; op=sync direction=incoming|outgoing snapshot/start',
                        diff: 'op=diff path/area/revision/stashPart view=summary|patch|before|after|lines; offset/limit/version, image bytes omitted; partialVersion and line IDs support protected line writes', commitFiles: "commit-files(repo, revision, 'commit' | 'stash')",
                        tree: "op=tree -> one directory at a pinned commit; diff({repo,path,area:'tree',revision}) reads its historical snapshot, including unchanged files",
                    }, navigation: ['describe', 'reveal', 'open'],
                };
            } else if (['branches', 'remoteBranches', 'stashes', 'history', 'diff', 'sync', 'commitDetails', 'commitFiles'].includes(op)) {
                // 只读查询之间可以并行，也不等别人的预览；只等正在执行的 Git 任务，免得读到写了一半的状态。
                await this.idle(t('agent.waitForGitBeforeRead'), false);
                if (op === 'branches' || op === 'remoteBranches' || op === 'stashes') {
                    if (!this.service.agentReferencePage) throw new AgentError('UNSUPPORTED_OPERATION', t('agent.noRefPaging'));
                    result = await this.service.agentReferencePage(repo, op, { offset: integer(query.offset, 0, 0, 100000), limit: integer(query.limit, 100, 1, 200), text: query.text === undefined ? undefined : text(query.text, 'text', 500), version: query.version === undefined ? undefined : text(query.version, 'version', 256) });
                } else if (op === 'history') {
                    if (!this.service.historyPage) throw new AgentError('UNSUPPORTED_OPERATION', t('agent.noHistoryPaging'));
                    let search: HistoryQuery['search'];
                    if (query.search !== undefined) { const item = object(query.search); keys(item, ['field', 'text']); search = { field: choice(item.field, ['author', 'message'], 'message'), text: text(item.text, 'search.text', 500) }; }
                    result = await this.service.historyPage(repo, { scope: choice(query.scope, ['current', 'all'], 'current'), cursor: query.cursor === undefined ? undefined : text(query.cursor, 'cursor', 256), path: query.path === undefined ? undefined : text(query.path, 'path'), search });
                } else if (op === 'sync') {
                    if (!this.service.syncPage) throw new AgentError('UNSUPPORTED_OPERATION', t('agent.noSyncOverview'));
                    result = await this.service.syncPage(repo, { kind: 'sync', direction: choice<SyncQuery['direction'] & string>(query.direction, ['incoming', 'outgoing'], 'outgoing'), snapshot: query.snapshot === undefined ? undefined : text(query.snapshot, 'snapshot', 256), start: integer(query.start, 0, 0, 100000) });
                } else if (op === 'diff') {
                    if (!this.service.agentDiffPage) throw new AgentError('UNSUPPORTED_OPERATION', t('agent.noDiffPaging'));
                    const area = choice(query.area, ['worktree', 'index', 'commit', 'stash', 'conflict'], 'worktree');
                    const revision = query.revision === undefined ? undefined : text(query.revision, 'revision', 64);
                    if ((area === 'commit' || area === 'stash') && (!revision || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision))) throw new AgentError('INVALID_REQUEST', t('agent.historyDiffNeedsSha'));
                    if (area !== 'commit' && area !== 'stash' && revision !== undefined) throw new AgentError('INVALID_REQUEST', t('agent.worktreeDiffNoRevision'));
                    result = await this.service.agentDiffPage(repo, { path: text(query.path, 'path'), area, revision, stashPart: query.stashPart === undefined ? undefined : choice<'tracked' | 'index' | 'untracked'>(query.stashPart, ['tracked', 'index', 'untracked'], 'tracked'), view: choice(query.view, ['summary', 'patch', 'before', 'after', 'lines'], 'summary'), offset: integer(query.offset, 0, 0, 10000000), limit: integer(query.limit, 8000, 1, 16000), version: query.version === undefined ? undefined : text(query.version, 'version', 256) });
                } else {
                    const revision = text(query.revision, 'revision', 64);
                    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw new AgentError('INVALID_REQUEST', t('agent.useFullSha'));
                    if (op === 'commitDetails') { if (!this.service.commitDetails) throw new AgentError('UNSUPPORTED_OPERATION', t('agent.noCommitDetails')); result = await this.service.commitDetails(repo, revision); }
                    else { if (!this.service.commitFiles) throw new AgentError('UNSUPPORTED_OPERATION', t('agent.noCommitFiles')); const files = await this.service.commitFiles(repo, revision), offset = integer(query.offset, 0, 0, 100000), limit = integer(query.limit, 100, 1, 200); result = { revision, files: files.slice(offset, offset + limit), total: files.length, offset, nextOffset: offset + limit < files.length ? offset + limit : undefined }; }
                }
            } else if (op === 'reflog') {
                const offset = integer(query.offset, 0, 0, Number.MAX_SAFE_INTEGER), limit = integer(query.limit, 20, 1, 100);
                if (query.ref !== undefined) text(query.ref, 'ref', 512);
                if (query.text !== undefined && (typeof query.text !== 'string' || query.text.length > 512 || query.text.includes('\0'))) throw new AgentError('INVALID_REQUEST', t('agent.textLiteral512'));
                if (query.version !== undefined && !/^[a-f0-9]{64}$/.test(text(query.version, 'version', 64))) throw new AgentError('INVALID_REQUEST', t('agent.versionNeedsReflogDigest'));
                if (offset > 0 && !query.version) throw new AgentError('STATE_CHANGED', t('agent.reflogPagingNeedsVersion'), true);
                await this.idle(t('agent.taskRunningReflog'), false);
                result = await this.service.reflog(repo, { kind: 'reflog', ref: typeof query.ref === 'string' ? query.ref : 'HEAD', text: typeof query.text === 'string' ? query.text : '', offset, limit, version: typeof query.version === 'string' ? query.version : undefined });
            } else if (op === 'fileCompare' || op === 'worktreeCompare' || op === 'indexCompare') {
                const edge = (value: unknown): FileRevision => {
                    const item = object(value); keys(item, ['revision', 'path']);
                    const revision = text(item.revision, 'revision', 64), path = text(item.path, 'path');
                    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw new AgentError('INVALID_REQUEST', t('agent.revisionNeedsSha'));
                    return { revision, path };
                };
                const left = edge(query.left), view = query.view === undefined ? 'summary' : query.view;
                if (view !== 'summary' && view !== 'patch' && view !== 'before' && view !== 'after') throw new AgentError('INVALID_REQUEST', t('agent.viewValues'));
                const offset = integer(query.offset, 0, 0, Number.MAX_SAFE_INTEGER), limit = integer(query.limit, 8000, 1, 16000);
                if (query.version !== undefined && !/^[a-f0-9]{64}$/.test(text(query.version, 'version', 64))) throw new AgentError('INVALID_REQUEST', t('agent.versionNeedsCompareDigest'));
                if (view === 'summary' && offset !== 0) throw new AgentError('INVALID_REQUEST', t('agent.summaryNoOffset'));
                if (offset > 0 && !query.version) throw new AgentError('STATE_CHANGED', t('agent.laterChunkNeedsVersion'), true);
                await this.idle(t('git.compare.taskRunning'), false);
                const version = typeof query.version === 'string' ? query.version : undefined;
                if (op === 'fileCompare') result = await this.service.compareFilePage(repo, { left, right: edge(query.right), view, offset, limit, version, force: query.force === true });
                else if (op === 'worktreeCompare') result = await this.service.compareWorktreePage(repo, { left, path: text(query.path, 'path'), view, offset, limit, version });
                else result = await this.service.compareIndexPage(repo, { left, path: text(query.path, 'path'), view, offset, limit, version });
            } else if (op === 'remotes') {
                const offset = integer(query.offset, 0, 0, Number.MAX_SAFE_INTEGER), limit = integer(query.limit, 20, 1, 50);
                if (query.version !== undefined) text(query.version, 'version', 64);
                if (query.text !== undefined && (typeof query.text !== 'string' || query.text.length > 512 || query.text.includes('\0'))) throw new AgentError('INVALID_REQUEST', t('agent.textKeyword512'));
                await this.idle(t('agent.taskRunningRemotes'), false);
                result = await this.service.remotePage(repo, { kind: 'remotes', offset, limit, text: typeof query.text === 'string' ? query.text : '', version: typeof query.version === 'string' ? query.version : undefined });
            } else if (op === 'rebaseStatus') {
                await this.idle('Git 任务正在执行，请结束后读取 Rebase 状态。', false);
                if (!this.service.rebaseStatus) throw new AgentError('CAPABILITY_MISSING', '当前服务未提供 Rebase 状态。');
                result = await this.service.rebaseStatus(repo);
            } else if (op === 'merge') {
                await this.idle(t('agent.taskRunningMerge'), false);
                result = await this.service.mergeState(repo);
            } else if (op === 'tree') {
                const revision = text(query.revision, 'revision', 64);
                if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw new AgentError('INVALID_REQUEST', t('agent.treeRevisionNeedsSha'));
                const offset = integer(query.offset, 0, 0, Number.MAX_SAFE_INTEGER), limit = integer(query.limit, 100, 1, 200);
                for (const key of ['directory', 'text']) if (query[key] !== undefined && (typeof query[key] !== 'string' || query[key].length > 4096 || query[key].includes('\0'))) throw new AgentError('INVALID_REQUEST', key + t('agent.mustBeString4096'));
                if (query.version !== undefined) text(query.version, 'version', 256);
                if (offset > 0 && !query.version) throw new AgentError('STATE_CHANGED', t('agent.treePagingNeedsVersion'), true);
                await this.idle(t('git.tree.taskRunning'), false);
                result = await this.service.tree(repo, { kind: 'tree', revision, directory: typeof query.directory === 'string' ? query.directory : '', text: typeof query.text === 'string' ? query.text : '', offset, limit, version: typeof query.version === 'string' ? query.version : undefined });
            } else if (op === 'tags') {
                const offset = integer(query.offset, 0, 0, Number.MAX_SAFE_INTEGER), limit = integer(query.limit, 100, 1, 200);
                if (query.version !== undefined) text(query.version, 'version', 256);
                if (offset > 0 && !query.version) throw new AgentError('STATE_CHANGED', t('agent.tagPagingNeedsVersion'), true);
                if (query.text !== undefined && (typeof query.text !== 'string' || query.text.length > 4096 || query.text.includes('\0'))) throw new AgentError('INVALID_REQUEST', t('agent.textLiteral4096'));
                await this.idle(t('agent.taskRunningTags'), false);
                result = await this.service.tags(repo, { kind: 'tags', offset, limit, text: typeof query.text === 'string' ? query.text : '', version: typeof query.version === 'string' ? query.version : undefined });
            } else if (op === 'task') {
                const limit = integer(query.logLimit, 4000, 0, 8000), waitMs = integer(query.waitMs, this.options.pollMs ?? 5000, 0, STATUS_WAIT_LIMIT);
                // jobId 是执行任务 ID；taskId 是它的旧名（不是范围记录 ID），两者同时给出必须一致。
                const jobId = query.jobId === undefined ? undefined : text(query.jobId, 'jobId', 128), alias = query.taskId === undefined ? undefined : text(query.taskId, 'taskId', 128);
                if (jobId !== undefined && alias !== undefined && jobId !== alias) throw new AgentError('INVALID_REQUEST', 'jobId 与旧名 taskId 指向不同任务；只传 jobId。');
                let id = jobId ?? alias;
                if (query.token !== undefined) {
                    const token = text(query.token, 'token', 128), job = this.jobs.find(item => item.token === token)?.jobId ?? this.service.recentTaskByToken?.(token)?.id;
                    if (!job) throw new AgentError('TASK_NOT_FOUND', `没有用这个预览令牌启动过、或已结束并记录在本机的任务（只记最近 ${JOB_LIMIT} 个；扩展重载时仍在执行的任务结束后才能查到，其他上下文的不算）；请读取 status，勿自动重试写操作。`, true);
                    if (id !== undefined && id !== job) throw new AgentError('INVALID_REQUEST', 'token 启动的任务与 jobId 不一致。');
                    id = job;
                }
                let current = this.service.task();
                if (id !== undefined && current?.id !== id) {
                    current = this.service.recentTask?.(id) ?? null;
                    if (!current) throw new AgentError('TASK_NOT_FOUND', `此任务既不是当前任务，也不在最近结束的 ${JOB_LIMIT} 个任务里；请读取 status，勿自动重试写操作。`, true);
                }
                const started = Date.now();
                if (current?.status === 'running' && waitMs > 0) {
                    const settled = await this.settle(current.id, waitMs);
                    // 等待期间任务结束并被新任务替换时，从最近结束的任务里取回它自己的结果。
                    current = settled?.id === current.id ? settled : this.service.recentTask?.(current.id) ?? current;
                }
                result = current ? { ...(taskView(current, limit) as Record<string, unknown>), requiresPolling: current.status === 'running', waitedMs: Date.now() - started, ...(current.status === 'running' ? { note: '任务仍在执行；再调用 git_desk_task_status 带 jobId 和 waitMs 继续等待，不要循环轮询' } : {}) } : null;
            } else if (op === 'scopeStart' || op === 'scopeList' || op === 'scopeExtend' || op === 'scopeRebase' || op === 'scopeChanges' || op === 'commitCheck') {
                // 只读的任务查询（列表、改动、提交检查）可以并行，不占预览；写任务记录的仍排队。
                const reading = op === 'scopeList' || op === 'scopeChanges' || op === 'commitCheck';
                await this.idle(t('agent.waitForExistingTask'), !reading);
                if (!reading) this.preparing = true;
                try {
                    if (!this.service.scopeStart || !this.service.scopeList || !this.service.scopeReview) throw new AgentError('UNSUPPORTED_OPERATION', t('agent.noTaskScope'));
                    if (op === 'scopeList') result = await this.service.scopeList(repo);
                    else if (op === 'scopeExtend') {
                        if (!this.service.scopeExtend) throw new AgentError('UNSUPPORTED_OPERATION', t('agent.noTaskExtend'));
                        if (!Array.isArray(query.paths) || !query.paths.length || query.paths.length > 500) throw new AgentError('INVALID_REQUEST', t('agent.pathsExplicit500'));
                        mayHaveSideEffects = true;
                        result = await this.service.scopeExtend(repo, text(query.id, 'id', 128), query.paths.map(item => text(item, 'path')));
                    } else if (op === 'scopeRebase') {
                        if (!this.service.scopeRebase) throw new AgentError('UNSUPPORTED_OPERATION', '当前后端不支持任务基线迁移。');
                        const id = text(query.id, 'id', 128);
                        // 只可能写任务记录（迁移成功时），不碰工作区和暂存区。
                        mayHaveSideEffects = true;
                        result = await this.service.scopeRebase(repo, id);
                    } else if (op === 'scopeStart') {
                        const title = text(query.title, 'title', 200);
                        if (!Array.isArray(query.paths) || !query.paths.length || query.paths.length > 500) throw new AgentError('INVALID_REQUEST', t('agent.pathsExplicit500'));
                        mayHaveSideEffects = true;
                        result = await this.service.scopeStart(repo, title, query.paths.map(item => text(item, 'path')));
                    } else {
                        if (query.includePointers !== undefined && typeof query.includePointers !== 'boolean') throw new AgentError('INVALID_REQUEST', t('agent.includePointersBoolean'));
                        const amendRevision = query.amendRevision === undefined ? undefined : text(query.amendRevision, 'amendRevision', 64);
                        let review = await this.service.scopeReview(repo, text(query.id, 'id', 128), op === 'scopeChanges' ? [] : undefined, query.includePointers === true, amendRevision);
                        if (op === 'commitCheck') review = await this.withMeta(repo, protectTaskContent(review, amendRevision ? 'amendCommit' : 'commit', review.files.filter(f => f.index !== ' ' && f.index !== '?').map(f => f.path)), { scope: 'index' });
                        result = compactReview(review, verbose(query));
                    }
                } finally { if (!reading) this.preparing = false; }
            } else if (op === 'prepare') {
                await this.idle(t('agent.busyReadTaskLater'));
                const operation = this.operation(repo, query.operation);
                for (const key of ['execute', 'wait']) if (query[key] !== undefined && typeof query[key] !== 'boolean') throw new AgentError('INVALID_REQUEST', key + t('agent.mustBeBoolean'));
                const executeNow = query.execute === true;
                if (!executeNow && (query.wait !== undefined || query.waitMs !== undefined)) throw new AgentError('INVALID_REQUEST', 'wait、waitMs 只和 execute:true 一起使用。');
                if (executeNow && !ONE_STEP_ACTIONS.has(operation.action)) throw new AgentError('INVALID_REQUEST', `execute:true 只用于 ${[...ONE_STEP_ACTIONS].join('、')}（推送须钉住 revision 为当前 HEAD）；${operation.action} 请先预览，再用 git_desk_execute 执行。`);
                if (executeNow && operation.action === 'push' && operation.revision === undefined) throw new AgentError('INVALID_REQUEST', '首次发布分支不支持 execute:true；请先预览再执行。');
                const waitMs = integer(query.waitMs, this.options.waitMs ?? 45000, 0, EXECUTE_WAIT_LIMIT);
                let taskId = query.taskId === undefined ? undefined : text(query.taskId, 'taskId', 128);
                if (taskId !== undefined && (!this.service.scopeReview || !PROTECTED_ACTIONS.includes(operation.action))) throw new AgentError('INVALID_REQUEST', 'taskId 仅支持暂存、逐行暂存、普通提交和修订提交。');
                // 没带 taskId 的暂存和提交：以当前状态自动建一个隐式任务（基线就是现在），照常走范围和 .meta 检查。
                // strict（共享工作区）下这样的基线会把所有现有改动当成任务前的改动，等于没有保护，所以仍要求事先建任务。
                const implicit = taskId === undefined && PROTECTED_ACTIONS.includes(operation.action) && !!this.service.scopeStart && !!this.service.scopeReview;
                if (implicit && this.service.scopePolicy && (await this.service.scopePolicy()).mode === 'strict') throw new AgentError('TASK_REQUIRED', 'strict 审核策略（共享工作区）要求改文件前先用 git_desk_task_start 建立任务基线，再带 taskId 预览暂存或提交；没有生成预览。', false, { retry: false, nextStep: '用已有任务的 taskId 重新预览；还没有任务时告诉用户：现有改动无法证明归属，需要 stageLines 拆分或 git_desk_scope_review 审核。' });
                if (!this.service.prepareValidated) {
                    const snapshot = await this.service.snapshot(true), current = snapshot.repositories.find(item => item.id === repo);
                    if (!current || !current.initialized || current.error) throw new AgentError('REPOSITORY_UNAVAILABLE', current?.error || t('agent.repositoryUnavailable'), true);
                    if (current.version !== operation.version) throw new AgentError('STATE_CHANGED', t('agent.repositoryVersionChanged'), true);
                }
                await this.idle(t('agent.busyPreview'));
                this.preparing = true;
                let ready: { token: string; digest: string } | undefined;
                try {
                    // A commit reads its files from disk. With the task known, an unsaved tab in Creator only matters
                    // when it is one of the task's files or of the commit's. 隐式任务的范围就是这次提交本身。
                    if (['commit', 'commitSelected', 'amendCommit'].includes(operation.action)) {
                        if (taskId !== undefined) operation.taskPaths = (await this.service.scopeTaskPaths?.(taskId))?.paths;
                        else if (implicit) operation.taskPaths = [];
                    }
                    let plan: Plan;
                    try { plan = await (this.service.prepareValidated ? this.service.prepareValidated(operation) : this.service.prepare(operation)); }
                    catch (error) {
                        if (operation.action === 'push' && query.taskId === undefined && remoteMoved(error) && this.service.supportedActions().includes('syncPush')) throw await this.remoteMovedPush(repo, operation, error as Error & { remoteTip?: string }, verbose(query));
                        throw error;
                    }
                    let scope: { id: string; version: string; paths: string[]; action: Action; includePointers: boolean; amendRevision?: string } | undefined;
                    let scopeReview: ScopeReview | undefined;
                    let implicitTask: Record<string, unknown> | undefined, taskRebase: unknown;
                    // 只改说明的修订（暂存区没有变化）不建隐式任务：没有文件要核对。
                    // 超过 500 个路径时任务建不出来，范围、整文件保护和 .meta 配对检查都无从做起，不能悄悄跳过，直接拒绝。
                    if (implicit && plan.paths.length > 500) throw new AgentError('TASK_REQUIRED', `这次${plan.title}涉及 ${plan.paths.length} 个路径，超过任务上限 500，不能自动建隐式任务，也就做不了范围和 .meta 检查；没有生成预览。`, false, { retry: false, nextStep: '缩小 paths（commitSelected、stage 分批），或先分批暂存后再提交；需要一次提交这么多文件时请用户在面板里操作。' });
                    if (implicit && plan.paths.length) {
                        const created = await this.service.scopeStart!(repo, ('隐式任务：' + plan.title).slice(0, 200), plan.paths, { implicit: true }) as { id?: unknown; archived?: unknown; reused?: unknown };
                        if (typeof created?.id !== 'string') throw new AgentError('OPERATION_FAILED', '隐式任务没有建成，没有生成预览；可以先用 git_desk_task_start 建任务再带 taskId 预览。', true);
                        taskId = created.id;
                        implicitTask = { id: taskId, created: created.reused !== true, ...(created.reused === true ? { reused: true } : {}), paths: plan.paths.length, ...(created.archived ? { archived: created.archived } : {}),
                            note: created.reused === true ? '没带 taskId，复用了同一批路径已有的隐式任务。' : '没带 taskId，已按当前状态自动建了隐式任务（基线就是现在）；之后同一批文件可继续带这个 taskId。',
                            attribution: '隐式任务建立时已有的改动无法证明归属，按混合文件处理（unattributed）：warn 出警告并附差异，tiered 要 stageLines 拆分或 git_desk_scope_review 审核。' };
                    }
                    try {
                        if (taskId !== undefined && this.service.scopeReview) {
                            const id = taskId;
                            const amendRevision = operation.action === 'amendCommit' ? operation.revision : undefined;
                            scopeReview = await this.service.scopeReview(repo, id, plan.paths, operation.includePointers === true, amendRevision);
                            // HEAD 变了（换分支、重放、别的提交）：先自动尝试迁移任务锚点，能迁就按新锚点重新检查，迁不了才报 HEAD_CHANGED。
                            if (scopeReview.blockers.some(item => item.code === 'HEAD_CHANGED') && this.service.scopeRebase) {
                                taskRebase = await this.service.scopeRebase(repo, id);
                                if ((taskRebase as { rebased?: unknown } | null)?.rebased === true) scopeReview = await this.service.scopeReview(repo, id, plan.paths, operation.includePointers === true, amendRevision);
                            }
                            scopeReview = protectTaskContent(scopeReview, operation.action, plan.paths);
                            if (!scopeReview.canProceed) throw blockedError('SCOPE_BLOCKED', scopeReview.blockers, taskRebase ? { taskRebase } : {});
                            if (operation.action === 'commit' || operation.action === 'commitSelected' || operation.action === 'amendCommit') {
                                scopeReview = await this.withMeta(repo, scopeReview, operation.action === 'commitSelected' ? { scope: 'worktree', paths: plan.paths } : { scope: 'index' });
                                if (!scopeReview.canProceed) throw blockedError('META_BLOCKED', scopeReview.blockers);
                            }
                            scope = { id, action: operation.action, version: scopeReview.snapshotVersion, paths: [...plan.paths], includePointers: operation.includePointers === true, amendRevision };
                            scopeReview = await this.warningDiffs(repo, scopeReview);
                        }
                    } catch (error) {
                        // 隐式任务已经建好：失败回复里带上它的 ID，修正后可以直接复用，不必再建一个。
                        if (implicitTask && error instanceof AgentError) Object.assign(error.details, { implicitTask: { id: implicitTask.id } });
                        throw error;
                    }
                    const digest = this.holdPlan(repo, plan, operation.action as Action, scope);
                    // The digest covers the full plan; a compact reply only leaves out the patch body and file fingerprints.
                    result = { plan: compactPlan(plan, verbose(query) || operation.action === 'commit' || operation.action === 'commitSelected'), digest, scopeReview: scopeReview && compactReview(scopeReview, verbose(query)),
                        ...(scopeReview?.warnings?.length ? { reviewWarnings: scopeReview.warnings } : {}), ...(implicitTask ? { implicitTask } : {}), ...(taskRebase ? { taskRebase } : {}),
                        requiresReview: !executeNow, reviewMode: 'agentPlanReview', ...(HUMAN_CONFIRM_ACTIONS.has(operation.action as Action) ? { humanConfirmation: 'required: execute opens a Creator dialog; only a person can approve it' } : {}), authorizationPolicy: 'reuse existing human authorization within its scope; ask only for new scope or destructive effects', executed: false };
                    if (executeNow) ready = { token: plan.token, digest };
                } finally { this.preparing = false; }
                // 一步完成：预览已登记，直接走与 git_desk_execute 相同的执行路径（同样的过期、摘要和任务范围复核）。
                if (ready) {
                    // One call previewed and executes: nobody looked at the plan in between, like the panel's repeated update.
                    const execution = await this.executePlan(repo, ready.token, ready.digest, query.wait !== false, waitMs, value => { mayHaveSideEffects = value; }, true);
                    result = { ...result as Record<string, unknown>, executed: true, execution };
                }
            } else if (op === 'execute') {
                if (query.wait !== undefined && typeof query.wait !== 'boolean') throw new AgentError('INVALID_REQUEST', t('agent.waitBoolean'));
                const wait = query.wait !== false, waitMs = integer(query.waitMs, this.options.waitMs ?? 45000, 0, EXECUTE_WAIT_LIMIT);
                result = await this.executePlan(repo, text(query.token, 'token', 128), text(query.digest, 'digest', 64), wait, waitMs, value => { mayHaveSideEffects = value; });
            } else if (op === 'navigate') {
                const name = text(query.path, 'path'), action = query.action;
                if (action !== 'describe' && action !== 'reveal' && action !== 'open') throw new AgentError('INVALID_REQUEST', t('agent.navigateActionValues'));
                if (action !== 'describe') await this.idle(t('agent.taskRunningOpenAsset'), false);
                mayHaveSideEffects = action !== 'describe'; result = await this.navigate(repo, name, action);
            } else {
                const snapshot = await this.service.snapshot(query.force === true);
                const duringTask = snapshot.task?.status === 'running';
                const observation = { respondedAt: new Date().toISOString(), cachedUpToMs: duringTask ? null : 4000, duringTask, frozenDuringTask: duringTask, task: taskView(snapshot.task, 0) };
                if (op === 'repositories') {
                    const offset = integer(query.offset, 0, 0, Number.MAX_SAFE_INTEGER), limit = integer(query.limit, 50, 1, 200);
                    const repos = snapshot.repositories;
                    const version = createHash('sha256').update(JSON.stringify(repos.map(item => [item.id, item.path, item.version, item.initialized, item.error]))).digest('hex');
                    if (query.version !== undefined) text(query.version, 'version', 256);
                    if ((offset > 0 && !query.version) || (query.version !== undefined && query.version !== version)) throw new AgentError('STATE_CHANGED', t('agent.repositoryListChanged'), true);
                    result = { ...observation, version, project: snapshot.project, root: snapshot.root, repositories: repos.slice(offset, offset + limit).map(summary), total: repos.length, offset, nextOffset: offset + limit < repos.length ? offset + limit : undefined };
                } else {
                    const current = snapshot.repositories.find(item => item.id === repo);
                    if (!current) throw new AgentError('REPOSITORY_NOT_FOUND', t('agent.repositoryOutOfScope'), true);
                    if (op === 'status') result = { ...observation, repository: summary(current), fetchedAt: snapshot.fetchedAt[repo] };
                    else {
                        if (!current.initialized || current.error) throw new AgentError('REPOSITORY_UNAVAILABLE', current.error || t('agent.repositoryUninitialized'), true);
                        const offset = integer(query.offset, 0, 0, Number.MAX_SAFE_INTEGER), limit = integer(query.limit, 100, 1, 200);
                        if (query.version !== undefined) text(query.version, 'version', 256);
                        if ((offset > 0 && !query.version) || (query.version !== undefined && query.version !== current.version)) throw new AgentError('STATE_CHANGED', t('agent.pagingVersionMismatch'), true);
                        if (query.text !== undefined && (typeof query.text !== 'string' || query.text.length > 4096 || query.text.includes('\0'))) throw new AgentError('INVALID_REQUEST', t('agent.textPathKeyword4096'));
                        const needle = typeof query.text === 'string' ? query.text.toLowerCase() : '';
                        const files = current.files.filter(file => file.path.toLowerCase().includes(needle) || file.oldPath?.toLowerCase().includes(needle));
                        result = { ...observation, repo, version: current.version, files: files.slice(offset, offset + limit).map(file => ({ ...file })), total: files.length, offset, nextOffset: offset + limit < files.length ? offset + limit : undefined };
                    }
                }
            }
            const response: AgentReply = { ok: true, data: { protocol: 1, op, result } };
            // 超过上限时截短最大的数组和文本并在结果里说明，不再整份拒绝：写操作此时已经执行，拒绝只会让结果变成未知。
            if (Buffer.byteLength(JSON.stringify(response)) > RESPONSE_LIMIT) return { ok: true, data: { protocol: 1, op, result: fitReply(result, RESPONSE_LIMIT - 8192) } };
            return response;
        } catch (error) {
            // 等任务记录锁超时发生在读写记录之前，这次什么都没写。
            if (error instanceof TaskStoreLockedError) return { ok: false, protocol: 1, op, code: 'BUSY', error: error.message.slice(0, 8000), refreshRequired: false, mayHaveSideEffects: false };
            return { ok: false, protocol: 1, op, code: error instanceof StashStateChangedError || error instanceof FileStateChangedError || error instanceof ReflogStateChangedError || error instanceof FileComparisonStateChangedError || error instanceof RemoteStateChangedError || error instanceof TagStateChangedError || error instanceof TreeStateChangedError || error instanceof MergeStateChangedError ? 'STATE_CHANGED' : error instanceof AgentError ? error.code : 'OPERATION_FAILED',
                error: (error instanceof Error ? error.message : String(error)).slice(0, 8000),
                refreshRequired: error instanceof AgentError ? error.refreshRequired : true, mayHaveSideEffects, ...(error instanceof AgentError ? error.details : {}) };
        }
    }
}
