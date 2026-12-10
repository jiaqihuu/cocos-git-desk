import { t } from './i18n';
import { promises as fs } from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { ChangedFile } from './types';
import { TaskLockOptions, TaskStoreLockedError, taskTempDirectory, withTaskLock } from './task-lock';

export interface TaskFile extends ChangedFile { fingerprint: string; workingFingerprint?: string; workingObject?: string; workingMode?: string; indexObject?: string; indexMode?: string; }
export interface TaskState { repo: string; head: string; branch: string; version: string; operation?: string; files: TaskFile[]; }
interface HumanApproval { id: string; at: string; head: string; branch: string; files: Record<string, TaskFile>; }
type TaskSummary = Pick<Session, 'id' | 'title' | 'createdAt' | 'paths'> & { head: string; branch: string; headChanged?: boolean; canContinue?: boolean; implicit?: true; };
interface Session { schema: 1; id: string; root: string; repo: string; title: string; createdAt: string; paths: string[]; baseline: TaskState; approvals?: HumanApproval[];
    continuation?: { head: string; branch: string };
    extensions?: { at: string; head: string; paths: string[]; files: TaskFile[] }[];
    commits?: { at: string; from: string; head: string; branch: string; paths: string[]; kind?: 'commit' | 'amend' }[];
    // git_desk_task_rebase 迁移锚点的记录：只移动延续锚点，baseline、extensions、approvals、commits 原样保留。
    rebases?: TaskRebase[];
    // 不带 taskId 预览时自动建的任务：基线就是预览那一刻，不能证明当时已有的改动是谁的（见 review 的 unattributed）。
    implicit?: true;
}
export interface TaskAnchor { head: string; branch: string; }
export type TaskRebaseSources = { upstream: number; task: number; replayed: number; unrelated: number; merges: number };
export interface TaskRebase { at: string; kind: 'branch' | 'history'; from: TaskAnchor; to: TaskAnchor; sources?: TaskRebaseSources; }
export interface ScopeQuery { mode: 'start' | 'list' | 'changes' | 'check'; id?: string; title?: string; paths?: string[]; includePointers?: boolean; candidatePaths?: string[]; }
// 任务审核策略。warn（单人机器）：tiered 会拦下的混合文件只给警告并附差异摘录，不阻止——单人机器上任务前的改动也是自己的。
// tiered：范围内、任务开始后没再变过的旧改动（preExisting）直接放行；混合文件（mixed）仍要 stageLines 拆分或人工审核。
// strict：沿用旧的 requireHumanReview:true，范围检查拦下所有任务开始前已有改动的文件。共享工作区用 tiered 或 strict，防止夹带他人改动。
export type ReviewPolicyMode = 'warn' | 'tiered' | 'strict';
export const REVIEW_POLICY_MODES: readonly ReviewPolicyMode[] = ['warn', 'tiered', 'strict'];
export interface ReviewPolicy {
    mode: ReviewPolicyMode;
    // 兼容旧字段：只有 strict 为 true；tiered 下混合文件仍需拆分或审核，warn 下只警告。
    required: boolean;
    source: 'project' | 'workspace' | 'default';
    // 生效值来自哪个设置项：reviewPolicy 优先，其次旧的 requireHumanReview（true→strict，false→tiered）。
    setting: 'reviewPolicy' | 'requireHumanReview' | 'default';
}
export type ReviewAction = 'stage' | 'stageLines' | 'commit' | 'commitSelected' | 'amendCommit';
// unattributed：隐式任务建立时已有的改动。隐式基线建在预览那一刻，不像事先建的任务那样能说明“这些是任务前的旧改动”，
// 所以按 mixed 处理（tiered 拦整文件纳入、warn 出警告附差异），不当成可直接放行的 preExisting。
export type ReviewGateFile = Pick<TaskFile, 'indexObject' | 'indexMode' | 'workingObject' | 'workingMode'> & { classification: 'preExisting' | 'mixed' | 'observedSinceStart'; stagedAtStart?: boolean; indexOnlyChange?: boolean; unattributed?: boolean };
// 混合文件的暂存区与磁盘完全一致：整份文件（含任务开始前的修改）都已暂存，不是按行拆出的结果。
const wholeFileStaged = (file: ReviewGateFile) => !!file.indexObject && !!file.workingObject && file.indexObject === file.workingObject && file.indexMode === file.workingMode;
// 任务范围检查（action 省略）与 MCP 写入前的整文件保护（带 action）共用这一条规则，两处结论一致；人工批准过的文件由调用方先排除。
// warn 不拦：同样按 tiered 判断，结论由 reviewWarnings 给出，进计划的 warnings。
export function reviewGate(mode: ReviewPolicyMode, file: ReviewGateFile, action?: ReviewAction): { code: string; message: string }[] {
    if (mode === 'warn') return [];
    return tieredOrStrict(mode, file, action);
}
// warn 策略下 tiered 本会报的阻止项；其他策略为空（它们已在 reviewGate 里拦下）。
export function reviewWarnings(mode: ReviewPolicyMode, file: ReviewGateFile, action?: ReviewAction): { code: string; message: string }[] {
    return mode === 'warn' ? tieredOrStrict('tiered', file, action) : [];
}
function tieredOrStrict(mode: 'tiered' | 'strict', file: ReviewGateFile, action?: ReviewAction): { code: string; message: string }[] {
    if (file.classification === 'observedSinceStart') return [];
    const wholeFile = action === 'stage' || action === 'commitSelected', indexCommit = action === 'commit' || action === 'amendCommit';
    const before = file.unattributed ? '隐式任务建立时已有、归属无法确认的修改' : '任务开始前的修改';
    const blockers: { code: string; message: string }[] = [];
    if (mode === 'strict') {
        if (action === undefined) blockers.push({ code: file.classification === 'mixed' ? 'MIXED_CHANGES' : 'PREEXISTING_CHANGES', message: `包含${before}；请人工拆分或申请具体文件审核，不自动认领。` });
        else if (wholeFile) blockers.push({ code: 'MIXED_WHOLE_FILE', message: `含${before}，请用 stageLines 拆分或审核整文件。` });
        else if (indexCommit && file.stagedAtStart) blockers.push({ code: 'PREEXISTING_INDEX', message: '任务开始时已有暂存内容，请核对归属并审核。' });
        return blockers;
    }
    // tiered：preExisting 和只动过暂存区的 mixed（磁盘仍是任务开始前的内容）放行；范围外路径仍由 OUTSIDE_SCOPE 拦下。
    // 隐式任务的 unattributed 文件按 mixed 走这里，不放行。
    if (file.classification !== 'mixed' || file.indexOnlyChange) return blockers;
    if (wholeFile) blockers.push({ code: 'MIXED_WHOLE_FILE', message: `含${before}，请用 stageLines 拆分或审核整文件。` });
    else if (action !== 'stageLines' && wholeFileStaged(file)) blockers.push({ code: 'MIXED_WHOLE_FILE', message: `含${before}且整文件已暂存；请取消暂存后用 stageLines 拆分，或审核整文件。` });
    if (indexCommit && file.stagedAtStart) blockers.push({ code: 'PREEXISTING_INDEX', message: '任务开始时已有暂存内容，请核对归属并审核。' });
    return blockers;
}
export interface ScopeReview {
    id: string; repo: string; snapshotVersion: string; headChanged: boolean; canProceed: boolean; reviewPolicy: ReviewPolicyMode; humanReviewRequired: boolean; reviewPolicySource: 'project' | 'workspace' | 'default'; canContinue: boolean;
    // warn 策略下不阻止、但需要看一眼的文件（混合文件整文件纳入等）；调用方可附上差异摘录。
    warnings?: { code: string; path?: string; message: string; diff?: string; diffTruncated?: boolean }[];
    // indexOnlyChange：mixed 只因暂存区变化，磁盘内容与任务开始时相同（文件里只有任务开始前的改动）。
    files: (TaskFile & { classification: 'preExisting' | 'mixed' | 'observedSinceStart'; inScope: boolean; humanReviewed: boolean; stagedAtStart?: boolean; indexOnlyChange?: boolean; unattributed?: boolean })[];
    resolvedPaths: string[]; candidatePaths: string[]; blockers: { code: string; path?: string; message: string }[];
    ownership: 'observed changes are not proof of authorship';
}
// A path copied from a project-relative message would otherwise be accepted and silently never match.
function repoRelative(repo: string, names: unknown[]): void {
    const wrong = repo === '.' ? undefined : names.find(name => typeof name === 'string' && name.startsWith(repo + '/')) as string | undefined;
    if (wrong) throw new Error(`子模块任务的路径要相对子模块：${wrong} 应写成 ${wrong.slice(repo.length + 1)}。`);
}
export function taskPath(value: unknown): string {
    if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0') || value.includes('\\') || value.startsWith('/') || value.startsWith('-') || value.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git') || /^[A-Za-z]:/.test(value)) throw new Error(t('agent.scopePathsRelative'));
    return value;
}
const staged = (file: ChangedFile) => file.index !== ' ' && file.index !== '?';
export class TaskScopeStore {
    constructor(private readonly cache: string, private readonly root: string, private readonly settingsCache = cache,
        private readonly unchangedHeadPaths?: (repo: string, from: string, to: string, paths: string[]) => Promise<boolean>,
        private readonly lockOptions: TaskLockOptions = {}) {}
    // Creator 记录的根路径来自 Editor.Project.path（不解析符号链接），无头模式来自适配器 resolve() 过的路径；
    // 两边写法可能不同，按解析符号链接后的真实路径判断是否同一项目，记录里仍写本进程的写法。
    private realRoot?: Promise<string>;
    private async sameRoot(recorded: unknown): Promise<boolean> {
        if (recorded === this.root) return true;
        if (typeof recorded !== 'string' || !path.isAbsolute(recorded)) return false;
        const real = (name: string) => fs.realpath(name).catch(() => path.resolve(name));
        this.realRoot ??= real(this.root);
        return await real(recorded) === await this.realRoot;
    }
    // 每次“读出—改—写回”都在跨进程锁里完成（见 task-lock.ts）：Creator 与无头模式共用同一个任务目录。
    private locked<T>(work: () => Promise<T>): Promise<T> { return withTaskLock(this.cache, work, this.lockOptions); }
    // 每个设置目录里 reviewPolicy 优先于旧的 requireHumanReview；都没配置时为 strict。
    async reviewPolicy(): Promise<ReviewPolicy> {
        for (const [directory, source] of [[this.cache, this.cache === this.settingsCache ? 'project' : 'workspace'], ...(this.cache === this.settingsCache ? [] : [[this.settingsCache, 'project']])] as [string, 'project' | 'workspace'][]) {
            let content: string;
            try { content = await fs.readFile(path.join(directory, 'agent-settings.json'), 'utf8'); }
            catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
            const settings: unknown = JSON.parse(content);
            if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error(t('agent.taskSettingsObject'));
            const { reviewPolicy: mode, requireHumanReview: required } = settings as { reviewPolicy?: unknown; requireHumanReview?: unknown };
            if (mode !== undefined && !REVIEW_POLICY_MODES.includes(mode as ReviewPolicyMode)) throw new Error('reviewPolicy 须为 "warn"、"tiered" 或 "strict"。');
            if (required !== undefined && typeof required !== 'boolean') throw new Error(t('agent.requireHumanReviewBoolean'));
            if (mode !== undefined) return { mode: mode as ReviewPolicyMode, required: mode === 'strict', source, setting: 'reviewPolicy' };
            if (required !== undefined) return { mode: required ? 'strict' : 'tiered', required, source, setting: 'requireHumanReview' };
        }
        // Keep the public extension’s review requirement for existing installations.
        return { mode: 'strict', required: true, source: 'default', setting: 'default' };
    }
    private async canContinue(item: Session, state: Pick<TaskState, 'repo' | 'head' | 'branch'>): Promise<boolean> {
        const anchor = item.continuation || item.baseline;
        if (item.repo !== state.repo) return false;
        // 在锚点提交上新建或切到另一个有名分支：提交历史没变，任务直接延续；之后的写入会把锚点记到新分支。
        if (anchor.head === state.head) return anchor.branch === state.branch || !!state.branch;
        if (anchor.branch !== state.branch) return false;
        return !!this.unchangedHeadPaths && await this.unchangedHeadPaths(state.repo, anchor.head, state.head, this.relatedPaths(item));
    }
    // 判断“任务相关提交”时看的路径：任务路径加上审核过的路径（关联 .meta 由调用方展开）。
    private relatedPaths(item: Session): string[] { return [...new Set([...item.paths, ...(item.approvals || []).flatMap(a => Object.keys(a.files))])]; }
    async continuable(id: string, state: Pick<TaskState, 'repo' | 'head' | 'branch'>): Promise<boolean> { return this.canContinue(await this.read(id), state); }
    // git_desk_task_rebase 的核对材料：当前锚点、任务相关路径和本任务记录过的提交。
    async rebaseInfo(id: string): Promise<{ repo: string; anchor: TaskAnchor; paths: string[]; related: string[]; commits: string[] }> {
        const item = await this.read(id), anchor = item.continuation || item.baseline;
        return { repo: item.repo, anchor: { head: anchor.head, branch: anchor.branch }, paths: [...item.paths], related: this.relatedPaths(item), commits: [...new Set((item.commits || []).map(entry => entry.head))] };
    }
    async rebase(state: TaskState, id: string, expected: TaskAnchor, kind: TaskRebase['kind'], sources?: TaskRebaseSources): Promise<TaskRebase> {
        return this.locked(() => this.rebaseLocked(state, id, expected, kind, sources));
    }
    private async rebaseLocked(state: TaskState, id: string, expected: TaskAnchor, kind: TaskRebase['kind'], sources?: TaskRebaseSources): Promise<TaskRebase> {
        const item = await this.read(id), anchor = item.continuation || item.baseline;
        if (item.repo !== state.repo) throw new Error(`这个任务属于仓库 ${item.repo}，不是 ${state.repo}。`);
        // 核对之后另一个调用（提交、审核、扩展）可能已经挪过锚点：这次的结论不再适用。
        if (anchor.head !== expected.head || anchor.branch !== expected.branch) throw new Error('核对期间任务记录的锚点已变化，没有迁移；请重新调用 git_desk_task_rebase。');
        if (!state.branch) throw new Error('当前不在有名分支上，不迁移任务基线。');
        if ((item.rebases?.length || 0) >= 64) throw new Error('任务基线迁移记录超过 64 条，请新建任务。');
        const entry: TaskRebase = { at: new Date().toISOString(), kind, from: { ...expected }, to: { head: state.head, branch: state.branch }, ...(sources ? { sources: { ...sources } } : {}) };
        item.rebases = [...(item.rebases || []), entry];
        item.continuation = { head: state.head, branch: state.branch };
        await this.write(item);
        return entry;
    }
    async paths(id: string): Promise<string[]> { return [...(await this.read(id)).paths]; }
    // One task by id, whichever repository it belongs to; null when it does not exist (or was archived).
    async lookup(id: string, current: (repo: string) => Promise<Pick<TaskState, 'head' | 'branch'>>): Promise<{ repo: string; paths: string[]; canContinue: boolean } | null> {
        let item: Session;
        try { item = await this.read(id); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
        return { repo: item.repo, paths: [...item.paths], canContinue: await this.canContinue(item, { repo: item.repo, ...await current(item.repo) }) };
    }
    async extend(state: TaskState, id: string, names: unknown) { return this.locked(() => this.extendLocked(state, id, names)); }
    private async extendLocked(state: TaskState, id: string, names: unknown) {
        const item = await this.read(id);
        if (item.repo !== state.repo) throw new Error(`这个任务属于仓库 ${item.repo}，调用时传 repo:"${item.repo}"，paths 写相对该仓库的路径。`);
        if (!Array.isArray(names) || !names.length || names.length > 500) throw new Error(t('agent.extendPathsRange'));
        repoRelative(state.repo, names);
        const added = [...new Set(names.map(taskPath))].filter(name => !item.paths.includes(name));
        if (!await this.canContinue(item, state)) throw new Error(t('agent.cannotExtendOldTask'));
        if (item.paths.length + added.length > 500 || (item.extensions?.length || 0) >= 64) throw new Error(t('agent.scopeOrExtensionsTooLarge'));
        if (added.length) {
            item.extensions = [...(item.extensions || []), { at: new Date().toISOString(), head: state.head, paths: added,
                files: state.files.filter(file => added.includes(file.path) || !!file.oldPath && added.includes(file.oldPath)) }];
            item.paths = [...item.paths, ...added];
            item.continuation = { head: state.head, branch: state.branch };
            await this.write(item);
        }
        return { id: item.id, paths: item.paths, added, baselinePreserved: true };
    }
    async recordCommit(id: string, repo: string, from: string, head: string, branch: string, paths: string[], kind: 'commit' | 'amend' = 'commit') {
        // 提交已经完成：等不到锁时不能沿用“什么都没写”的说法。
        try { return await this.locked(() => this.recordCommitLocked(id, repo, from, head, branch, paths, kind)); }
        catch (error) { if (error instanceof TaskStoreLockedError) throw new Error('提交已完成，但任务记录锁被另一个 Git Desk 进程占用，任务延续记录没能写入；请读取提交结果，不要重试提交。'); throw error; }
    }
    private async recordCommitLocked(id: string, repo: string, from: string, head: string, branch: string, paths: string[], kind: 'commit' | 'amend') {
        const item = await this.read(id);
        if (!await this.canContinue(item, { repo, head: from, branch }) || (item.commits?.length || 0) >= 128) throw new Error(t('agent.commitDoneContinuationUnconfirmed'));
        item.commits = [...(item.commits || []), { at: new Date().toISOString(), from, head, branch, paths: paths.map(taskPath), kind }];
        item.continuation = { head, branch };
        await this.write(item);
    }
    private get directory(): string { return path.join(this.cache, 'agent-tasks'); }
    private archiveDirectory(kind: 'expired' | 'completed'): string { return path.join(this.cache, 'agent-task-archives', kind); }
    // Archives keep the original baseline; an existing target stops the move so history is never overwritten.
    private async archive(id: string, kind: 'expired' | 'completed'): Promise<void> {
        const directory = this.archiveDirectory(kind), filename = id + '.json';
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        await fs.link(path.join(this.directory, filename), path.join(directory, filename));
        await fs.unlink(path.join(this.directory, filename));
    }
    async list(repo: string, current?: Pick<TaskState, 'head' | 'branch'>): Promise<TaskSummary[]> {
        let names: string[];
        try { names = await fs.readdir(this.directory); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; }
        const results = [];
        for (const name of names) {
            // 旧版本把临时文件写在任务目录里，写到一半中断会留下 <id>.<随机>.tmp；它不是任务记录。
            if (/^[a-f0-9-]{36}\.[a-f0-9-]{36}\.tmp$/.test(name)) continue;
            if (!/^[a-f0-9-]{36}\.json$/.test(name)) throw new Error(t('agent.taskDirUnknownRecord'));
            let item: Session;
            // 另一个进程可能在列目录之后把它归档了。
            try { item = await this.read(name.slice(0, -5)); }
            catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
            if (item.repo === repo) results.push({ id: item.id, title: item.title, createdAt: item.createdAt, paths: item.paths, head: item.baseline.head, branch: item.baseline.branch,
                headChanged: current ? item.baseline.head !== current.head || item.baseline.branch !== current.branch : undefined,
                canContinue: current ? await this.canContinue(item, { repo, ...current }) : undefined, ...(item.implicit ? { implicit: true as const } : {}) });
        }
        return results;
    }
    private async read(id: string): Promise<Session> {
        if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error(t('agent.invalidTaskId'));
        const filename = path.join(this.directory, id + '.json'), stat = await fs.lstat(filename);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) throw new Error(t('agent.taskRecordInvalid'));
        const value: Session = JSON.parse(await fs.readFile(filename, 'utf8'));
        if (value.schema !== 1 || value.id !== id || !await this.sameRoot(value.root) || typeof value.repo !== 'string' || !Array.isArray(value.paths) || !Array.isArray(value.baseline?.files) || value.baseline.repo !== value.repo || typeof value.baseline.head !== 'string' || typeof value.baseline.branch !== 'string') throw new Error(t('agent.taskRecordForeign'));
        value.paths.forEach(taskPath);
        for (const file of value.baseline.files) if (!file || typeof file.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(file.fingerprint)) throw new Error(t('agent.taskFileSnapshotCorrupt')); else taskPath(file.path);
        if (value.approvals !== undefined) {
            if (!Array.isArray(value.approvals) || value.approvals.length > 32) throw new Error(t('agent.reviewRecordCorrupt'));
            for (const approval of value.approvals) {
                if (!approval || typeof approval.id !== 'string' || typeof approval.head !== 'string' || typeof approval.branch !== 'string' || !approval.files || Array.isArray(approval.files) || Object.keys(approval.files).length > 50) throw new Error(t('agent.reviewRecordCorrupt'));
                for (const [name, file] of Object.entries(approval.files)) { taskPath(name); taskPath(file.path); if (!/^[a-f0-9]{64}$/.test(file.fingerprint) || file.workingFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(file.workingFingerprint)) throw new Error(t('agent.reviewFileSnapshotCorrupt')); }
            }
        }
        if (value.implicit !== undefined && value.implicit !== true) throw new Error('任务记录损坏。');
        if (value.continuation && (typeof value.continuation.head !== 'string' || typeof value.continuation.branch !== 'string')) throw new Error(t('agent.continuationRecordCorrupt'));
        if (value.rebases !== undefined) {
            if (!Array.isArray(value.rebases) || value.rebases.length > 64) throw new Error('任务基线迁移记录损坏。');
            const anchor = (entry: unknown) => !!entry && typeof (entry as TaskAnchor).head === 'string' && typeof (entry as TaskAnchor).branch === 'string';
            for (const entry of value.rebases) if (!entry || typeof entry.at !== 'string' || entry.kind !== 'branch' && entry.kind !== 'history' || !anchor(entry.from) || !anchor(entry.to)) throw new Error('任务基线迁移记录损坏。');
        }
        if (value.extensions !== undefined) {
            if (!Array.isArray(value.extensions) || value.extensions.length > 64) throw new Error(t('agent.extensionRecordCorrupt'));
            for (const entry of value.extensions) {
                if (!entry || typeof entry.at !== 'string' || typeof entry.head !== 'string' || !Array.isArray(entry.paths) || !Array.isArray(entry.files)) throw new Error(t('agent.extensionRecordCorrupt'));
                entry.paths.forEach(taskPath);
                for (const file of entry.files) if (!file || !/^[a-f0-9]{64}$/.test(file.fingerprint)) throw new Error(t('agent.scopeSnapshotCorrupt')); else taskPath(file.path);
            }
        }
        if (value.commits !== undefined) {
            if (!Array.isArray(value.commits) || value.commits.length > 128) throw new Error(t('agent.taskCommitRecordCorrupt'));
            for (const entry of value.commits) {
                if (!entry || typeof entry.from !== 'string' || typeof entry.head !== 'string' || typeof entry.branch !== 'string' || !Array.isArray(entry.paths) || entry.kind !== undefined && entry.kind !== 'commit' && entry.kind !== 'amend') throw new Error(t('agent.taskCommitRecordCorrupt'));
                entry.paths.forEach(taskPath);
            }
        }
        return value;
    }
    // 先写临时文件再落位，读的一方（可能在另一个进程）不会读到写了一半的记录。replace=false 时目标已存在就报 EEXIST。
    private async place(item: Session, bytes: string, replace: boolean): Promise<void> {
        const directory = taskTempDirectory(this.cache);
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        const temporary = path.join(directory, item.id + '.' + randomUUID() + '.tmp'), target = path.join(this.directory, item.id + '.json');
        try {
            await fs.writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
            if (replace) await fs.rename(temporary, target); else await fs.link(temporary, target);
        } finally { await fs.rm(temporary, { force: true }); }
    }
    private async write(item: Session): Promise<void> {
        const bytes = JSON.stringify(item); if (Buffer.byteLength(bytes) > 2 * 1024 * 1024) throw new Error(t('agent.taskRecordTooLarge'));
        await this.place(item, bytes, true);
    }
    async approve(state: TaskState, id: string, names: string[], reviewId: string): Promise<void> { return this.locked(() => this.approveLocked(state, id, names, reviewId)); }
    private async approveLocked(state: TaskState, id: string, names: string[], reviewId: string): Promise<void> {
        const item = await this.read(id);
        if (!await this.canContinue(item, state)) throw new Error(t('agent.taskRepoBranchChanged'));
        if (!names.length || names.length > 50 || (item.approvals?.length || 0) >= 32) throw new Error(t('agent.reviewScopeTooLarge'));
        const files: Record<string, TaskFile> = Object.create(null);
        for (const name of names.map(taskPath)) {
            const file = state.files.find(f => f.path === name || f.oldPath === name);
            if (!file || file.conflict) throw new Error('审核路径不再有改动或仍有冲突：' + name);
            files[name] = { ...file };
        }
        item.approvals = [...(item.approvals || []), { id: reviewId, at: new Date().toISOString(), head: state.head, branch: state.branch, files }];
        item.continuation = { head: state.head, branch: state.branch };
        await this.write(item);
    }
    // implicit：不带 taskId 预览时自动建的任务。同一仓库里已有能延续、路径集合完全相同的隐式任务就复用它（reused:true），
    // 反复预览（包括失败的预览）不会一次次新建任务，把别的会话正在用的任务挤出上限。
    async start(state: TaskState, title: unknown, paths: unknown, options: { implicit?: boolean } = {}): Promise<Pick<Session, 'id' | 'title' | 'createdAt' | 'paths'> & { archived?: { id: string; title: string; reason: string }[]; reused?: true }> {
        if (typeof title !== 'string' || !title.trim() || title.length > 200) throw new Error(t('agent.taskTitleLength'));
        if (!Array.isArray(paths) || !paths.length || paths.length > 500) throw new Error(t('agent.taskPathsRange'));
        repoRelative(state.repo, paths);
        const item: Session = { schema: 1, id: randomUUID(), root: this.root, repo: state.repo, title: title.trim(), createdAt: new Date().toISOString(), paths: [...new Set(paths.map(taskPath))], baseline: state, ...(options.implicit ? { implicit: true as const } : {}) };
        const bytes = JSON.stringify(item); if (Buffer.byteLength(bytes) > 2 * 1024 * 1024) throw new Error(t('agent.taskSnapshotTooLarge'));
        // 计数、归档和新建在同一把锁里：两个进程同时新建时不会都以为还有空位，也不会同时归档同一条记录。
        return this.locked(() => this.startLocked(state, item, bytes));
    }
    private async startLocked(state: TaskState, item: Session, bytes: string): Promise<Pick<Session, 'id' | 'title' | 'createdAt' | 'paths'> & { archived?: { id: string; title: string; reason: string }[]; reused?: true }> {
        const tasks = await this.list(state.repo, state);
        let active = tasks.filter(task => task.canContinue !== false);
        if (item.implicit) {
            const wanted = JSON.stringify([...item.paths].sort());
            const same = active.filter(task => task.implicit && JSON.stringify([...task.paths].sort()) === wanted).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
            if (same) return { id: same.id, title: same.title, createdAt: same.createdAt, paths: same.paths, reused: true };
        }
        const archived: { id: string; title: string; reason: string }[] = [];
        if (active.length >= 32) {
            // A task whose commits are recorded and whose paths carry no change any more is finished; the
            // oldest finished ones make room, so a long bug batch no longer stops at the task limit.
            // 还不够时先归档最早的隐式任务：它的基线建在预览那一刻，当时已有的改动本来就按归属不明处理，
            // 归档后重新建只会更严，不会放过什么；再不够才归档范围内没有改动的最早任务（重新建基线结果相同）。
            // 范围内有未提交改动的显式任务一律不自动归档：它的基线建在改动之前，归档就丢了“哪些改动是任务前的”的证据。
            // 归档只是把记录移到 agent-task-archives，原始基线保留，工作区和暂存区不受影响。
            const changed = new Set(state.files.map(file => file.path));
            const finished: TaskSummary[] = [], implicit: TaskSummary[] = [], idle: TaskSummary[] = [];
            for (const task of active) {
                const saved = await this.read(task.id), touched = saved.paths.some(name => changed.has(name));
                if ((saved.commits?.length || 0) > 0 && !touched) finished.push(task); else if (saved.implicit) implicit.push(task); else if (!touched) idle.push(task);
            }
            const oldest = (a: TaskSummary, b: TaskSummary) => a.createdAt.localeCompare(b.createdAt);
            const rounds: [TaskSummary[], 'completed' | 'expired', string][] = [
                [finished.sort(oldest), 'completed', t('agent.autoArchivedReason')],
                [implicit.sort(oldest), 'expired', '任务数已满，最早的隐式任务自动归档（记录保留；需要时不带 taskId 再预览会按当前状态重建）'],
                [idle.sort(oldest), 'expired', '任务数已满，范围内没有未提交改动的最早任务自动归档（记录保留，可在归档目录查到）'],
            ];
            for (const [candidates, kind, reason] of rounds) for (const task of candidates) {
                if (active.length < 32) break;
                await this.archive(task.id, kind);
                archived.push({ id: task.id, title: task.title, reason });
                active = active.filter(entry => entry.id !== task.id);
            }
        }
        if (active.length >= 32) throw new Error('当前仓库已有 32 项有效任务，且都是范围内仍有未提交改动的任务，不能自动归档；用 git_desk_task_list 找范围相近的任务，用 git_desk_task_extend 复用。');
        for (const task of tasks.filter(task => task.canContinue === false)) await this.archive(task.id, 'expired');
        await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
        await this.place(item, bytes, false);
        return { id: item.id, title: item.title, createdAt: item.createdAt, paths: item.paths, ...(archived.length ? { archived } : {}) };
    }
    async review(state: TaskState, id: string, candidatePaths?: string[], includePointers = false): Promise<ScopeReview> {
        const saved = await this.read(id);
        if (saved.repo !== state.repo) throw new Error(`这个任务属于仓库 ${saved.repo}，不是 ${state.repo}；主仓库和子模块须分别建立任务，调用时 repo 要和任务一致。`);
        const policy = await this.reviewPolicy(), humanReviewRequired = policy.required;
        const canContinue = await this.canContinue(saved, state);
        const baseline = new Map(saved.baseline.files.map(file => [file.path, file]));
        for (const extension of saved.extensions || []) {
            for (const name of extension.paths) baseline.delete(name);
            for (const file of extension.files) baseline.set(file.path, file);
        }
        const approved = (name: string, file: TaskFile): boolean => (saved.approvals || []).some(approval => {
            if (!canContinue || approval.branch !== state.branch) return false;
            const original = approval.files[name]; if (!original) return false;
            if (original.fingerprint === file.fingerprint) return true;
            return !!original.workingFingerprint && original.workingFingerprint === file.workingFingerprint
                && file.indexObject === original.workingObject && file.indexMode === original.workingMode;
        });
        const files = state.files.map(file => {
            const previous = baseline.get(file.path) || (file.oldPath ? baseline.get(file.oldPath) : undefined) || [...baseline.values()].find(old => old.oldPath === file.path);
            const humanReviewed = approved(file.path, file);
            // 隐式任务不认 indexOnlyChange：磁盘上“建立时的内容”本身归属不明，不能凭它放行。
            const indexOnlyChange = !saved.implicit && !!previous && previous.fingerprint !== file.fingerprint && !!previous.workingFingerprint && previous.workingFingerprint === file.workingFingerprint;
            // 隐式任务建立时已有的改动（含之后的扩展）归属不明：内容没变也按 mixed 处理并标 unattributed，不当成任务前的旧改动放行。
            const unattributed = !!saved.implicit && !!previous;
            const classification = previous ? (previous.fingerprint === file.fingerprint && !unattributed ? 'preExisting' as const : 'mixed' as const) : 'observedSinceStart' as const;
            return { ...file, ...(previous && staged(previous) ? { stagedAtStart: true } : {}), ...(indexOnlyChange ? { indexOnlyChange: true } : {}), ...(unattributed ? { unattributed: true } : {}), classification, inScope: saved.paths.includes(file.path) || humanReviewed, humanReviewed };
        });
        const candidates = [...new Set(candidatePaths === undefined ? state.files.filter(staged).flatMap(f => f.oldPath ? [f.path, f.oldPath] : [f.path]) : candidatePaths.map(taskPath))];
        const blockers: ScopeReview['blockers'] = [], warnings: NonNullable<ScopeReview['warnings']> = [];
        const headChanged = saved.baseline.head !== state.head || saved.baseline.branch !== state.branch;
        if (!canContinue) blockers.push({ code: 'HEAD_CHANGED', message: '分支或任务相关提交发生变化，请核对重叠内容；无关快进提交允许延续任务。换分支、rebase 或重放之后可先调用 git_desk_task_rebase 核对能否迁移基线。' });
        if (state.operation) blockers.push({ code: 'OPERATION_IN_PROGRESS', message: '请先完成现有 Git 操作：' + state.operation });
        if (!candidates.length && candidatePaths === undefined) blockers.push({ code: 'EMPTY_SCOPE', message: t('agent.blockerEmptyScope') });
        for (const name of candidates) {
            const file = files.find(f => f.path === name || f.oldPath === name);
            const reviewed = file && approved(name, file);
            if (!saved.paths.includes(name) && !reviewed) blockers.push({ code: 'OUTSIDE_SCOPE', path: name, message: t('agent.blockerOutsideScope') });
            if (file && !reviewed) for (const blocker of reviewGate(policy.mode, file)) blockers.push({ ...blocker, path: name });
            if (file && !reviewed) for (const warning of reviewWarnings(policy.mode, file)) warnings.push({ ...warning, path: name });
            if (file?.conflict) blockers.push({ code: 'CONFLICT', path: name, message: t('agent.blockerConflict') });
            if (file?.submodule && !includePointers) blockers.push({ code: 'SUBMODULE_POINTER', path: name, message: t('agent.blockerSubmodulePointer') });
            if (file && !file.submodule) {
                const related = [name.endsWith('.meta') ? name.slice(0, -5) : name + '.meta'];
                let dir = path.posix.dirname(name); while (dir !== '.') { related.push(dir + '.meta'); dir = path.posix.dirname(dir); }
                for (const item of related) if (state.files.some(f => f.path === item) && !candidates.includes(item)) blockers.push({ code: 'RELATED_PATH_MISSING', path: item, message: t('agent.blockerRelatedPathMissing') });
            }
        }
        const snapshotVersion = createHash('sha256').update(JSON.stringify({ id, repo: state.repo, head: state.head, branch: state.branch, operation: state.operation,
            files: state.files.filter(file => candidates.includes(file.path) || !!file.oldPath && candidates.includes(file.oldPath)),
            index: state.files.filter(staged).map(file => [file.path, file.oldPath, file.index, file.indexObject, file.indexMode]),
            candidates, includePointers, humanReviewRequired, reviewPolicy: policy.mode, policySource: policy.source, canContinue })).digest('hex');
        return { id, repo: state.repo, snapshotVersion, headChanged, canContinue, canProceed: !blockers.length, reviewPolicy: policy.mode, humanReviewRequired, reviewPolicySource: policy.source, files, resolvedPaths: saved.baseline.files.filter(f => !files.some(current => current.path === f.path)).map(f => f.path), candidatePaths: candidates, blockers, ...(warnings.length ? { warnings } : {}), ownership: 'observed changes are not proof of authorship' };
    }
}
