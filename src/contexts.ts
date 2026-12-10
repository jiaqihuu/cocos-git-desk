import { t } from './i18n';
import path from 'path';
import { GitDesk } from './git';
import { AgentBridge, AgentOptions, AgentReply } from './agent';
import { Action, Host, Task } from './types';
import { WorktreeRegistry } from './worktrees';
import { ScopeReviewQueue } from './scope-reviews';
import { RejectedBeforeWrite } from './tool-errors';

const object = (value: unknown): Record<string, unknown> => { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RejectedBeforeWrite(t('agent.requestMustBeObject')); return value as Record<string, unknown>; };
const text = (value: unknown, name: string): string => { if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0')) throw new RejectedBeforeWrite(t('agent.invalidParameterPrefix') + name); return value; };
const isolatedActions = new Set<Action>(['stage', 'unstage', 'stageLines', 'unstageLines', 'commit', 'commitSelected', 'amendCommit', 'merge', 'beginMerge', 'beginRebase', 'continueRebase', 'abortRebase', 'stageRebaseBinary', 'resolveConflict', 'finishMerge', 'abortMerge', 'push', 'syncPush', 'fetch', 'lfsFetch', 'pull', 'stashPush', 'stashSelected', 'stashApply', 'stashDrop', 'discardFiles', 'discardLines', 'restoreFiles', 'restoreStashFiles', 'switch', 'checkoutRemote', 'createBranch', 'createBranchAt', 'setUpstream']);
// A refusal before anything was written, with its own code: CAPABILITY_MISSING names a step the isolated context does
// not offer yet (so an agent reports the gap instead of falling back to raw Git); CONTEXT_SCOPE_REFUSED is a request
// outside what this context may touch.
class ContextRefusal extends Error {
    constructor(readonly code: 'CAPABILITY_MISSING' | 'CONTEXT_SCOPE_REFUSED', message: string, readonly details: Record<string, unknown> = {}) { super(message); }
}
interface ContextInstance { service: GitDesk; agent: AgentBridge; root: string; }
// An unload that stopped waiting leaves the old module's Git write running in this process (main.ts sets it). Kept on
// globalThis because a reload replaces module state; no context may start another write until that task ends.
export function orphanWrite(self?: unknown): { title: string; startedAt: string } | undefined {
    const key = Symbol.for('cocos-git-desk.orphan-write'), slot = globalThis as unknown as Record<symbol, { title: string; startedAt: string; alive(): boolean; owner?: unknown } | undefined>;
    if (slot[key] && !slot[key]!.alive()) slot[key] = undefined;
    return slot[key]?.owner === self && self ? undefined : slot[key];
}
export class WorkspaceContexts {
    readonly worktrees: WorktreeRegistry;
    readonly reviews: ScopeReviewQueue;
    private instances = new Map<string, ContextInstance>();
    private routing?: string;
    private readonly creatorAgent: AgentBridge;
    constructor(readonly source: GitDesk, private readonly navigate: ConstructorParameters<typeof AgentBridge>[1], private readonly notifyReview?: (id: string) => Promise<void>, private readonly options: AgentOptions = {}) {
        this.creatorAgent = new AgentBridge(source, navigate, options);
        this.worktrees = new WorktreeRegistry(source, path.join(source.cache, 'workspaces'), () => this.running());
        this.reviews = new ScopeReviewQueue(path.join(source.cache, 'workspaces'), id => this.service(id), () => this.running());
    }
    running(): boolean { return !!this.displayTask(false); }
    externallyBusy(context = 'creator'): boolean {
        if (orphanWrite(this)) return true;
        if (this.routing && this.routing !== context) return true;
        if (this.worktrees.task?.status === 'running') return true;
        if (context !== 'creator' && this.source.task()?.status === 'running') return true;
        for (const [id, instance] of this.instances) if (id !== context && instance.service.task()?.status === 'running') return true;
        return false;
    }
    displayTask(includeFinished = true): Task | null {
        const candidates: Task[] = [];
        const original = this.source.task(); if (original) candidates.push(original);
        if (this.worktrees?.task) candidates.push({ ...this.worktrees.task });
        for (const [id, instance] of this.instances) {
            const task = instance.service.task();
            if (task) candidates.push({ ...task, workspace: { id, root: instance.root, isolated: true }, title: t('agent.isolatedWorkspaceTitlePrefix') + task.title });
        }
        const running = candidates.find(t => t.status === 'running');
        return running || (includeFinished ? candidates.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] || null : null);
    }
    async service(id = 'creator'): Promise<GitDesk> {
        if (id === 'creator') return this.source;
        const context = await this.worktrees.get(id);
        let current = this.instances.get(id);
        if (current && current.root !== context.root) throw new Error(t('agent.contextRootChanged'));
        if (!current) {
            const available = () => { if (this.externallyBusy(id)) throw new Error(t('agent.otherContextRunning')); };
            // The worktree shares refs/remotes with the Creator checkout, so its preview probe counts as the Creator's remote check.
            const host: Host = { assertAvailable: available, checkEditor: async () => available(), beforeWorktreeChange: async () => available(), afterWorktreeChange: async () => {}, remoteProbe: active => this.source.host.remoteProbe?.(active) };
            const service = new GitDesk(context.root, path.join(this.source.cache, 'workspaces', 'contexts', id), host, this.source.settingsCache);
            const agent = new AgentBridge(service, async () => { throw new Error(t('agent.isolatedNoNavigation')); }, this.options);
            current = { service, agent, root: context.root }; this.instances.set(id, current);
        }
        return current.service;
    }
    // A mutation that arrives while another operation or task is running queues for a bounded time
    // instead of being refused; the human review path keeps refusing at once.
    private async idle(): Promise<void> {
        const busy = () => !!this.routing || this.running();
        if (!busy()) return;
        const deadline = Date.now() + (this.options.queueMs ?? 45000);
        while (busy() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, Math.max(1, Math.min(100, deadline - Date.now()))));
        if (busy()) throw new RejectedBeforeWrite('已有 Git 操作或预览正在处理，这次没有开始，请先查询任务。', 'BUSY');
    }
    async reviewDecision(id: string, digest: string, approve: boolean) {
        if (this.routing || this.running()) throw new Error(t('agent.waitForCurrentOperation'));
        this.routing = 'human-review';
        try { return await this.reviews.decide(id, digest, approve); } finally { this.routing = undefined; }
    }
    async handle(repo: string, value: unknown, context = 'creator'): Promise<AgentReply> {
        let op = 'unknown', mutation = false, ownsRouting = false;
        try {
            await this.worktrees.ready;
            if (typeof context !== 'string' || context.length > 128 || !context) throw new RejectedBeforeWrite(t('main.mcpInvalidContext'));
            const query = object(value); op = text(query.op, 'op');
            const writes = ['prepare', 'execute', 'scopeStart', 'scopeExtend', 'scopeRebase', 'scopeReviewRequest', 'scopeReviewApprove', 'contextRegister', 'contextForget', 'worktreePrepare', 'worktreeExecute'].includes(op);
            // A timeout while waiting in the queue means this call never started.
            if (writes) { await this.idle(); mutation = true; this.routing = context; ownsRouting = true; }
            let contextRoot: string | undefined;
            let result: unknown;
            if (op === 'contexts') {
                if (context !== 'creator') throw new RejectedBeforeWrite(t('agent.contextsFromCreatorOnly'));
                result = { creator: { id: 'creator', root: this.source.project }, contexts: await this.worktrees.list(), available: await this.worktrees.available(typeof query.baseRepo === 'string' ? query.baseRepo : '.') };
            } else if (op === 'contextRegister') {
                if (context !== 'creator') throw new RejectedBeforeWrite(t('agent.registerFromCreatorOnly'));
                result = await this.worktrees.register(text(query.path, 'path'), query.baseRepo === undefined ? '.' : text(query.baseRepo, 'baseRepo'));
            } else if (op === 'contextForget') {
                if (context === 'creator') throw new RejectedBeforeWrite(t('agent.cannotForgetCreator'));
                contextRoot = (await this.worktrees.list()).find(item => item.id === context)?.root;
                await this.worktrees.forget(context); this.instances.delete(context); result = { forgotten: context, filesRemoved: false };
            } else if (op === 'worktreePrepare') {
                if (context !== 'creator') throw new RejectedBeforeWrite(t('agent.worktreeLifecycleFromCreator'));
                if (query.mode !== 'create' && query.mode !== 'remove') throw new RejectedBeforeWrite(t('agent.modeCreateOrRemove'));
                result = await this.worktrees.prepare({ mode: query.mode, baseRepo: query.baseRepo === undefined ? '.' : text(query.baseRepo, 'baseRepo'), path: query.path === undefined ? undefined : text(query.path, 'path'), branch: query.branch === undefined ? undefined : text(query.branch, 'branch'), revision: query.revision === undefined ? undefined : text(query.revision, 'revision'), context: query.targetContext === undefined ? undefined : text(query.targetContext, 'targetContext') });
            } else if (op === 'worktreeExecute') {
                if (context !== 'creator') throw new RejectedBeforeWrite(t('agent.worktreeLifecycleFromCreator'));
                const started = this.worktrees.execute(text(query.token, 'token'), text(query.digest, 'digest'));
                result = { ...started, jobId: started.id };
            } else if (op === 'scopeReviewRequest') {
                if (!Array.isArray(query.paths) || query.paths.some(p => typeof p !== 'string')) throw new RejectedBeforeWrite(t('agent.pathsMustBeArray'));
                const requested = await this.reviews.request(context, repo, text(query.taskId, 'taskId'), query.paths.map(p => text(p, 'path')), query.review);
                let notification: 'sent' | 'unavailable' | 'failed' = 'unavailable';
                let notificationError: string | undefined;
                if (this.notifyReview) {
                    try { await this.notifyReview(requested.id); notification = 'sent'; }
                    catch (error) { notification = 'failed'; notificationError = (error instanceof Error ? error.message : String(error)).slice(0, 1000); }
                }
                result = { ...requested, notification, ...(notificationError ? { notificationError } : {}) };
            } else if (op === 'scopeReviewStatus') {
                result = await this.reviews.status(context, repo, query.id);
            } else if (op === 'scopeReviewApprove') {
                // 用户在对话里明确同意后由代理批准：批准已有的待审申请（id），或对 taskId + paths 当场生成申请并批准。
                // 两种都按申请时的完整差异快照核对，内容变了就作废；批准只把内容纳入任务，不执行 Git。
                if (typeof query.userApproval !== 'string' || !query.userApproval.trim() || query.userApproval.length > 1000 || query.userApproval.includes('\0')) throw new RejectedBeforeWrite('mode=approve 需要 userApproval：写明用户在对话里的同意（1–1000 字），会记入审核记录。');
                if (query.id !== undefined && (query.taskId !== undefined || query.paths !== undefined)) throw new RejectedBeforeWrite('mode=approve 传 id（批准已有申请）或 taskId + paths（当场申请并批准），不能同时传。');
                let id: string;
                if (query.id !== undefined) id = text(query.id, 'id');
                else {
                    if (!Array.isArray(query.paths) || query.paths.some(p => typeof p !== 'string')) throw new RejectedBeforeWrite(t('agent.pathsMustBeArray'));
                    id = (await this.reviews.request(context, repo, text(query.taskId, 'taskId'), query.paths.map(p => text(p, 'path')), query.review)).id;
                }
                result = await this.reviews.approveByAgent(context, repo, id, query.userApproval.trim());
            } else if (op === 'task' && context === 'creator' && this.worktrees.task && query.token === undefined && (query.jobId === undefined || query.taskId === undefined || query.jobId === query.taskId)
                && ((query.jobId ?? query.taskId) === this.worktrees.task.id || (query.jobId ?? query.taskId) === undefined && this.displayTask()?.id === this.worktrees.task.id)) {
                // 工作区生命周期任务也按 jobId（旧名 taskId）查询；预览令牌只认 Git 计划，交给 AgentBridge。
                if (query.logLimit !== undefined && (typeof query.logLimit !== 'number' || !Number.isInteger(query.logLimit) || query.logLimit < 0 || query.logLimit > 8000)) throw new RejectedBeforeWrite(t('agent.logLimitRange'));
                const limit = typeof query.logLimit === 'number' ? query.logLimit : 4000;
                if (query.waitMs !== undefined && (typeof query.waitMs !== 'number' || !Number.isInteger(query.waitMs) || query.waitMs < 0 || query.waitMs > 300000)) throw new RejectedBeforeWrite('waitMs 必须在 0–300000。');
                const deadline = Date.now() + (typeof query.waitMs === 'number' ? query.waitMs : 5000), since = Date.now();
                while (this.worktrees.task?.status === 'running' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
                const current = this.worktrees.task!;
                result = { ...current, jobId: current.id, log: limit ? current.log.slice(-limit) : '', requiresPolling: current.status === 'running', waitedMs: Date.now() - since };
            } else {
                const service = await this.service(context);
                // A missing, malformed or unknown action is left to the agent bridge, which answers INVALID_REQUEST or
                // UNSUPPORTED_ACTION exactly as in the creator context; only a real action not offered here is a missing capability.
                const operation = context !== 'creator' && op === 'prepare' && query.operation && typeof query.operation === 'object' && !Array.isArray(query.operation) ? query.operation as Record<string, unknown> : undefined;
                const action = typeof operation?.action === 'string' ? service.supportedActions().find(item => item === operation.action) : undefined;
                if (action) {
                    if (!isolatedActions.has(action)) throw new ContextRefusal('CAPABILITY_MISSING', `隔离上下文暂不支持 ${action}（缺少能力 isolatedActions:${action}）。没有执行任何操作。请先把这个缺口告诉用户，不要改用裸 Git 绕过任务基线、备份和完整暂存区检查；可用的动作见 capabilities 的 workspaces.isolatedActions。`, { missing: 'isolatedActions:' + action });
                    // Branch config lives in the common Git directory. An isolated context may only set the upstream of the
                    // branch checked out in its own worktree; GitDesk already refuses branches checked out elsewhere, and
                    // this also keeps it off idle branches that belong to nobody here. Execute re-checks the same branch state.
                    if (action === 'setUpstream') {
                        const current = (await service.snapshot(true)).repositories.find(item => item.id === repo);
                        if (!current?.branch || operation!.branch !== current.branch) throw new ContextRefusal('CONTEXT_SCOPE_REFUSED', `隔离上下文只能设置本工作区当前分支（${current?.branch || '无当前分支'}）的上游。没有执行任何操作；其他分支请在检出它的上下文或 creator 中设置。`, { currentBranch: current?.branch || null });
                    }
                }
                const agent = context === 'creator' ? this.creatorAgent : this.instances.get(context)!.agent;
                const reply = await agent.handle(repo, query);
                if (reply.ok && op === 'capabilities') reply.data.result = { ...object(reply.data.result), workspaces: { creator: this.source.project, explicitContext: true, noFallback: true, knownCommonGitDirectoryOnly: true, maximumContexts: 16, listTool: 'git_desk_context_list', registerTool: 'git_desk_context_register', lifecycle: ['git_desk_worktree_prepare', 'git_desk_worktree_execute'], isolatedActions: [...isolatedActions], isolatedSetUpstream: 'only the branch checked out in this context; another branch answers CONTEXT_SCOPE_REFUSED (nothing written)', humanReview: 'git_desk_scope_review request/status in the Git Desk UI; mode=approve with userApproval when the user agreed in chat; no Git execution on approval' } };
                if (reply.ok) reply.data.context = { id: context, root: service.project, isolated: context !== 'creator' };
                return reply;
            }
            return { ok: true, data: { protocol: 1, op, result, context: { id: context, root: context === 'creator' ? this.source.project : contextRoot || (await this.worktrees.get(context)).root, isolated: context !== 'creator' } } };
        } catch (error) {
            if (error instanceof ContextRefusal) return { ok: false, protocol: 1, op, code: error.code, ...error.details, error: error.message, refreshRequired: false, mayHaveSideEffects: false };
            // 参数校验和排队超时都发生在写入之前：报“写入前拒绝”，不要让代理以为可能已经改了东西。
            if (error instanceof RejectedBeforeWrite) return { ok: false, protocol: 1, op, code: error.code ?? 'INVALID_REQUEST', outcome: 'rejected', error: error.message, refreshRequired: false, mayHaveSideEffects: false };
            return { ok: false, protocol: 1, op, code: 'CONTEXT_OPERATION_FAILED', error: (error instanceof Error ? error.message : String(error)).slice(0, 8000), refreshRequired: true, mayHaveSideEffects: mutation };
        } finally { if (ownsRouting) this.routing = undefined; }
    }
}
