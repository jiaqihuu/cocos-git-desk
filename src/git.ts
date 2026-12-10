import { t } from './i18n';
import { AsyncLocalStorage } from 'async_hooks';
import type { OperationMetrics } from './types';
import { gitEnvironment, redactSecrets } from './git-env';
import { EditorPreparationRequiredError, type ParkedPrefab } from './editor-preparation';
import { ForkToolPreview, previewForkTool, executeForkTool, forkToolNames } from './fork-tools';
import { ProjectConflictChoice, ProjectUpdatePreview, ProjectUpdateSession, ProjectUpdateWrites, openProjectUpdateSession, executeProjectUpdate, ProjectUpdateStateChangedError, PROJECT_UPDATE_RULES_VERSION } from './project-update';
import { RecoveryStore, RECOVERY_FILE_BYTES, RECOVERY_TOTAL_BYTES, RECOVERY_PATHS } from './recovery';
import { FileStateChangedError } from './types';
import { ReflogEntry, ReflogPage, ReflogQuery, ReflogStateChangedError } from './types';
import { FileRevision, FileSnapshot, FileComparisonInfo, FileCompareQuery, FileComparePage, FileComparisonStateChangedError } from './types';
import { WorktreeComparisonInfo, WorktreeCompareQuery, WorktreeComparePage } from './types';
import { IndexSnapshot, IndexComparisonInfo, IndexCompareQuery, IndexComparePage } from './types';
import { StashStateChangedError, PLAN_TTL_MS, PlanRefusedError, PushCommit, PushRemoteMovedError, SyncPushReview } from './types';
import { RemoteStore } from './remotes';
import { RemotePage, RemoteQuery } from './types';
import { spawn } from 'child_process';
import { superviseFastForward, FastForwardInterruptedError } from './git-fast-forward-process';
import { killTree } from './process-tree';
import { createHash, randomUUID } from 'crypto';
import { promises as fs, createReadStream, constants } from 'fs';
import path from 'path';
import os from 'os';
import { Action, BlameQuery, Branch, BranchTracking, ChangedFile, Commit, CommitDetails, CommitDraft, CompareQuery, Comparison, ConflictStage, ConflictView, DiffRequest, DraftQuery, FileBlame, FileContent, FileDiff, HistoryPage, HistoryQuery, HistorySearch, Host, OperationRequest, Plan, RemoteBranch, RepoDetails, Repository, Snapshot, Stash, SyncPage, SyncQuery, Task } from './types';
import { parsePatch, ParsedPatch, selectPatch, applyPatchText } from './patch';
import { parseBlame } from './blame';
import { DraftStore } from './drafts';
import { isRebaseAction, REBASE_CHECK, rebaseConfig, rebaseEnv, rebaseHash, RebaseSession, RebaseStatus } from './rebase';
import { UpdateResultStore } from './update-results';
import { Replay, ReplayCommit, ReplayTree, StashRestoreStop, SYNC_BACKUPS } from './replay';
import { dataPaths, resolveDataRoot } from './data-dir';
import { TaskScopeStore, TaskState, TaskFile, TaskAnchor, TaskRebaseSources, taskPath } from './task-scope';
import { TagEntry, TagPage, TagQuery, TagStateChangedError } from './types';
import type { IncomingCommit, SubmoduleConflictChoice } from './types';
import { TreeEntry, TreePage, TreeQuery, TreeStateChangedError, MergeState, MergeStateChangedError } from './types';

const READ_LIMIT = 8 * 1024 * 1024;
const CONTENT_LIMIT = 5 * 1024 * 1024;
const DISCARD_LINE_APPLY = ['--no-replace-objects','-c','apply.ignoreWhitespace=no','-c','core.autocrlf=false','-c','core.eol=lf','apply','--whitespace=nowarn','--unidiff-zero','-p1'];
const ACTIONS = new Set<Action>(['forkResetPreferred', 'forkSmartGit', 'forkResetDev', 'merge', 'beginMerge', 'beginRebase', 'continueRebase', 'abortRebase', 'stageRebaseBinary', 'abortMerge', 'discardLines', 'discardFiles', 'restoreFiles', 'restoreStashFiles', 'stage', 'unstage', 'stageLines', 'unstageLines', 'resolveConflict', 'commitSelected', 'commit', 'amendCommit', 'finishMerge', 'addRemote', 'setRemoteUrl', 'setRemotePushUrl', 'resetRemotePushUrl', 'fetch', 'fetchAll', 'updateAll', 'push', 'syncPush', 'pull', 'switch', 'createBranch', 'createBranchAt', 'renameBranch', 'deleteBranch', 'setUpstream', 'unsetUpstream', 'checkoutRemote', 'createTag', 'deleteTag', 'stashPush', 'stashSelected', 'stashApply', 'stashDrop', 'syncSubmodules', 'lfsFetch', 'cherryPick']);
// 这些操作不改工作文件；显式 syncPush 另按计划判断是否需要编辑器保护。
// git_desk_task_status 可按 jobId 查到的已结束任务数；日志只留尾部，最大 logLimit（8000）仍能判断是否截断。
const RECENT_TASK_LIMIT = 16, RECENT_TASK_LOG = 16000;
const SCAN_LIMIT_MAX = 1000;
const EDITOR_FREE_ACTIONS = new Set<Action>(['fetch', 'fetchAll', 'lfsFetch', 'push']);
// 一次快进推送最多列这么多个提交；更多时多半是分支基点不对，先核对历史。
const PUSH_COMMIT_LIMIT = 500;
// 悬停提示每个仓库最多列几条待拉取提交；再多的只写还有几个。
const INCOMING_LIMIT = 5;
const WORKTREE_ACTIONS = new Set(['forkResetPreferred', 'forkSmartGit', 'forkResetDev', 'updateAll', 'merge', 'beginMerge', 'abortMerge', 'beginRebase', 'continueRebase', 'abortRebase', 'discardLines', 'discardFiles', 'restoreFiles', 'restoreStashFiles', 'pull', 'switch', 'createBranch', 'checkoutRemote', 'stashPush', 'stashSelected', 'stashApply', 'syncSubmodules', 'cherryPick']);
const HASH = /^[a-f0-9]{40,64}$/;
const STAGED = (f: ChangedFile) => f.index !== ' ' && f.index !== '?';
const UNSTAGED = (f: ChangedFile) => f.worktree !== ' ' && f.worktree !== '!';
const EDITOR_ASSET = (name: string) => name.startsWith('assets/') || /\.(?:meta|prefab|scene|fire)$/i.test(name);

const redact = redactSecrets;
function message(e: unknown): string { return e instanceof Error ? e.message : String(e); }
function inside(root: string, value: string): boolean {
    const rel = path.relative(root, value);
    return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
function sha(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
// 任务路径连同资源与 .meta 的配对、各级目录 .meta：判断“提交是否改到任务文件”时一起看。
function relatedTaskPaths(paths: string[]): string[] {
    const related = new Set(paths);
    for (const name of paths) {
        related.add(name.endsWith('.meta') ? name.slice(0, -5) : name + '.meta');
        let dir = path.posix.dirname(name); while (dir !== '.') { related.add(dir + '.meta'); dir = path.posix.dirname(dir); }
    }
    return [...related];
}
export interface TaskRebaseRefusal { code: string; path?: string; commit?: string; message: string; }
// 迁移核对最多看这么多提交；更大的跨度说明不是一次普通的换分支或重放，交给人判断。
const REBASE_COMMIT_LIMIT = 5000, REBASE_MERGE_LIMIT = 64, REBASE_REFUSAL_LIMIT = 200;

export function parseStatus(raw: string, gitlinks = new Set<string>()): ChangedFile[] {
    const fields = raw.split('\0');
    const files: ChangedFile[] = [];
    for (let i = 0; i < fields.length; i++) {
        const field = fields[i];
        if (!field) continue;
        const index = field[0] || ' ', worktree = field[1] || ' ';
        const file: ChangedFile = { path: field.slice(3), index, worktree, conflict: index === 'U' || worktree === 'U' || ['AA', 'DD'].includes(index + worktree), submodule: gitlinks.has(field.slice(3)) };
        if ('RC'.includes(index) || 'RC'.includes(worktree)) file.oldPath = fields[++i];
        files.push(file);
    }
    return files;
}

interface CommandResult { code: number; stdout: Buffer; stderr: string; }
interface MergeSession { native?: true; schema: 1; phase: 'prepared' | 'active'; nonce: string; head: string; target: string; base: string; branch: string; index: string; policy: string; paths: string; }
interface SyncPushPlan { mode: 'push' | 'replay'; trackingRef: string; head: string; upstream: string; base: string; commits: ReplayCommit[]; equivalent: ReplayCommit[]; merges: ReplayCommit[]; localPaths: string[]; added: string[]; removed: string[]; incomingLinks: string[]; editorAssets: boolean; stash: string[]; replayTrees?: ReplayTree[]; mergedPaths?: string[]; sign?: boolean; }
export interface StoredPlan { /** push：预览时核对过的远端 tip，执行时作为 --force-with-lease 的期望值。 */ pushBase?: string; syncPush?: SyncPushPlan; expectedTree?: string; forkTool?: ForkToolPreview; projectUpdate?: ProjectUpdatePreview; /** updateAll：预览时发现、执行时代为关闭再重开的干净 Prefab。 */ reopenPrefab?: { uuid: string; name: string }; public: Plan; request: OperationRequest; root: string; fingerprint: string; scope: string; remote?: string; target?: string; destination?: string; stashVersion?: string; branchState?: string; amendState?: string; tagPayload?: string; mergeState?: string; recoveryState?: string; bytes: number; }
// 编辑器里不可能有未保存内容的文件：脚本、文本、配置，以及它们的 .meta 和文件夹的 .meta。提交是否要先核对编辑器、
// 无头模式能否离线暂存和提交 assets 下的文件，都按这一条判断。
// A .meta goes with its asset: the one of a script or of a folder holds nothing the scene editor could have unsaved.
export function editorFreePath(name: string): boolean {
    const asset = name.replace(/\.meta$/i, '');
    return /\.(?:[cm]?[jt]sx?|json|md|txt|csv|css|html|proto|ya?ml)$/i.test(asset) || asset !== name && !path.posix.basename(asset).includes('.');
}
interface HistorySession { root: string; scope: HistoryQuery['scope']; tips: string[]; labels: Record<string, string[]>; skip: number; expires: number; shallow: string; filters: string; search?: HistorySearch; path?: string; }
interface LinePatch { version: string; parsed?: ParsedPatch; reason?: string; }
interface TreeChange extends ChangedFile { beforeMode: string; afterMode: string; beforeObject: string; afterObject: string; }
type SyncReferences = Pick<SyncPage, 'state' | 'branch' | 'head' | 'upstreamRef' | 'upstreamHead' | 'remote'>;
interface SyncSession { root: string; expires: number; boundary: string; metadata: Omit<SyncPage, 'direction' | 'start' | 'nextStart' | 'commits'>; }

import { checkMeta, MetaCheckOptions, MetaCheckResult } from './meta-check';
import { auditLanguageKeys, LanguageKeyOptions, LanguageKeyAudit } from './language-keys';
import { clearBusySync, markBusySync } from './task-lock';
import { RecentTaskStore } from './recent-tasks';
export class GitDesk {
    private root = '';
    private repositories: Repository[] = [];
    private plans = new Map<string, StoredPlan>();
    private taskState: Task | null = null;
    // 最近结束的执行任务（环形，最多 RECENT_TASK_LIMIT 个）：超时后再查时，任务可能已被面板上的新任务替换。
    private recentTasks: Task[] = [];
    private readonly updateResults: UpdateResultStore;
    private readonly recentStore: RecentTaskStore;
    private lastProjectUpdate?: Task;
    private fetchedAt: Record<string, string> = {};
    private scanPromise: Promise<Repository[]> | null = null;
    private scanScope?: string;
    private scopedReadTimes = new Map<string, number>();
    private lastScan = 0;
    private indexVersions = new WeakMap<Repository, string>();
    private diffPairTail: Promise<void> = Promise.resolve();
    private histories = new Map<string, HistorySession>();
    private syncSessions = new Map<string, SyncSession>();
    private mergeReads = new Map<string, Promise<MergeState>>();
    private reflogReads = new Map<string, Promise<{ raw: string; available: boolean }>>();
    private tagReads = new Map<string, Promise<string>>();
    private fileComparisons = new Map<string, { value: FileDiff & { comparison: FileComparisonInfo }; bytes: number; expires: number }>();
    private fileComparisonTimer?: ReturnType<typeof setTimeout>;
    private fileComparisonReads = new Map<string, Promise<FileDiff & { comparison: FileComparisonInfo }>>();
    private worktreeComparisonReads = new Map<string, Promise<FileDiff & { worktreeComparison: WorktreeComparisonInfo }>>();
    private indexComparisonReads = new Map<string, Promise<FileDiff & { indexComparison: IndexComparisonInfo }>>();
    private remoteReads = new Map<string, Promise<RemotePage>>();
    private mergeSessions: DraftStore;
    private rebaseSessions: DraftStore;
    private drafts: DraftStore;
    private recovery: RecoveryStore;

    constructor(readonly project: string, readonly cache: string, readonly host: Host, readonly settingsCache = cache) {
        this.mergeSessions=new DraftStore(path.join(cache,'merge-sessions'));
        this.rebaseSessions = new DraftStore(path.join(cache, 'rebase-sessions')); this.drafts = new DraftStore(cache); this.recovery = new RecoveryStore();
        this.updateResults = new UpdateResultStore(cache, project); this.lastProjectUpdate = this.updateResults.read();
        this.recentStore = new RecentTaskStore(cache, project, RECENT_TASK_LIMIT);
    }

    private metricsContext = new AsyncLocalStorage<OperationMetrics>();

    private async git(cwd: string, args: string[], options: { allowed?: number[]; input?: string | Buffer; timeout?: number; log?: boolean; indexFile?: string; env?: Record<string, string>; previewBytes?: number } = {}): Promise<CommandResult> {
        const gitPath = process.env.COCOS_GIT_DESK_GIT || 'git';
        const searchPath = process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].join(path.delimiter) : process.env.PATH;
        const environment = gitEnvironment();
        // Creator may be launched from a shell with Git variables for a different checkout.
        const metrics = this.metricsContext.getStore(), started = Date.now();
        if (metrics) metrics.gitCalls++;
        let commandIndex = 0;
        while (args[commandIndex]?.startsWith('-')) commandIndex += args[commandIndex] === '-c' ? 2 : 1;
        const networkCommand = ['fetch', 'push', 'ls-remote'].includes(args[commandIndex] || '') || args[commandIndex] === 'lfs' && args[commandIndex + 1] === 'fetch';
        const isolateGitProcess = process.platform !== 'win32' && (args[commandIndex] === 'merge' && args[commandIndex + 1] === '--ff-only' || args[commandIndex] === 'rebase' || args[commandIndex] === 'hook');
        return new Promise<CommandResult>((resolve, reject) => {
            const child = spawn(gitPath, ['--no-pager', '--literal-pathspecs', '-c', 'color.ui=false', '-c', 'core.quotepath=false', ...args], {
                cwd, shell: false, windowsHide: true, detached: isolateGitProcess,
                env: { ...environment, PATH: searchPath, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C', ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}), ...options.env },
                stdio: ['pipe', 'pipe', 'pipe'],
            });
            const chunks: Buffer[] = [];
            let stderr = '', size = 0, failure = '';
            const timeoutReason = t('git.timeout');
            const fastForward = isolateGitProcess ? superviseFastForward(child, options.timeout || 30000, reason => {
                if (options.log) this.log('\n' + reason + '\n');
            }, { operation: args[commandIndex] === 'rebase' ? 'Rebase ' : args[commandIndex] === 'hook' ? 'Git 钩子' : '快进' }) : undefined;
            let killTimer: ReturnType<typeof setTimeout> | undefined;
            const terminate = (reason: string) => {
                if (fastForward) { fastForward.interrupt(reason); return; }
                if (failure) return;
                failure = reason;
                killTree(child, 'SIGTERM');
                killTimer = setTimeout(() => killTree(child, 'SIGKILL'), 2500);
            };
            const timer = fastForward ? undefined : setTimeout(() => terminate(timeoutReason), options.timeout || 30000);
            child.stdout.on('data', (chunk: Buffer) => {
                const previous = size;
                size += chunk.length;
                if (options.previewBytes !== undefined) {
                    if (previous < options.previewBytes) chunks.push(chunk.subarray(0, options.previewBytes - previous));
                } else if (size > READ_LIMIT) terminate(t('git.outputTooLarge'));
                else chunks.push(chunk);
                if (options.log) this.log(chunk.toString('utf8'));
            });
            child.stderr.on('data', (chunk: Buffer) => {
                stderr = (stderr + chunk.toString('utf8')).slice(-50000);
                if (options.log) this.log(chunk.toString('utf8'));
            });
            const finish = (code: number | null) => {
                clearTimeout(timer);
                if (killTimer) clearTimeout(killTimer);
                const result = { code: code ?? -1, stdout: Buffer.concat(chunks), stderr: redact(stderr) };
                if (failure) reject(new Error(failure));
                else if (!(options.allowed || [0]).includes(result.code)) reject(new Error(result.stderr.trim() || t('git.exitCode', { command: args[0], code: result.code })));
                else resolve(result);
            };
            if (fastForward) void fastForward.done.then(code => finish(code), reject);
            else {
                child.once('error', e => { clearTimeout(timer); if (killTimer) clearTimeout(killTimer); reject(new Error('无法运行 Git：' + message(e))); });
                child.once('close', code => finish(code));
            }
            child.stdin.on('error', e => { if ((e as NodeJS.ErrnoException).code !== 'EPIPE') terminate(message(e)); });
            child.stdin.end(options.input);
        }).finally(() => { if (metrics) { const elapsed = Date.now() - started; metrics.gitMs += elapsed; if (networkCommand) metrics.networkGitMs += elapsed; } });
    }

    private async text(cwd: string, args: string[], allowed?: number[]): Promise<string> {
        return (await this.git(cwd, args, { allowed })).stdout.toString('utf8').trimEnd();
    }

    private log(value: string): void {
        if (this.taskState) this.taskState.log = (this.taskState.log + redact(value)).slice(-100000);
    }

    private async links(repo: string): Promise<Map<string, string>> {
        const result = await this.git(repo, ['ls-files', '--stage', '-z']);
        const links = new Map<string, string>();
        for (const record of result.stdout.toString('utf8').split('\0')) {
            const m = /^160000 ([a-f0-9]+) 0\t([\s\S]+)$/.exec(record);
            if (m?.[1] && m[2]) links.set(m[2], m[1]);
        }
        return links;
    }

    private async readRepo(repo: string, parent?: string, expected?: string, collectedLinks?: Map<string, string>): Promise<Repository> {
        const id = path.relative(this.root, repo).split(path.sep).join('/') || '.';
        const result: Repository = { id, path: repo, name: id === '.' ? path.basename(repo) : path.basename(repo), parent, expected, head: '', branch: '', upstream: '', ahead: 0, behind: 0, initialized: false, files: [], version: '', operation: '' };
        try {
            const exists = await fs.lstat(path.join(repo, '.git')).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; });
            if (!exists) return result;
            const real = await fs.realpath(repo);
            if (!inside(this.root, real) || real !== repo) throw new Error(t('git.externalSymlink'));
            const top = await this.text(repo, ['rev-parse', '--show-toplevel']);
            if (await fs.realpath(top) !== repo) throw new Error(t('git.submoduleNotInitialized'));
            result.initialized = true;
            // Older supported Git versions can ignore GIT_NO_LAZY_FETCH. Reject
            // partial clones before reading objects or status to keep reads local.
            const partial = await this.git(repo, ['config', '--get', 'extensions.partialClone'], { allowed: [0, 1] });
            const promisors = await this.text(repo, ['config', '--type=bool', '--get-regexp', '^remote\\..*\\.promisor$'], [0, 1]);
            if (partial.code === 0 || /\s+true$/m.test(promisors)) throw new Error(t('git.partialClone'));
            const gitDir = await this.text(repo, ['rev-parse', '--absolute-git-dir']);
            const readIndex = () => fs.readFile(path.join(gitDir, 'index')).catch(e => { if (e.code === 'ENOENT') return Buffer.alloc(0); throw e; });
            const initialIndex = await readIndex();
            const links = await this.links(repo);
            for (const [child, target] of links) collectedLinks?.set(child, target);
            // 子模块内部的改动由它自己的扫描读出，再由 markDirtySubmodules 补到父仓库，父仓库不再替它重扫一遍工作区。
            const status = await this.git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty']);
            result.files = parseStatus(status.stdout.toString('utf8'), new Set(links.keys()));
            const headRef = await this.text(repo, ['symbolic-ref', '--quiet', 'HEAD'], [0, 1]);
            result.branch = headRef.startsWith('refs/heads/') ? headRef.slice(11) : '';
            result.head = await this.text(repo, ['rev-parse', '--verify', 'HEAD'], [0, 128]);
            const upstream = await this.git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { allowed: [0, 128] });
            if (upstream.code === 0) {
                result.upstream = upstream.stdout.toString('utf8').trim();
                const counts = await this.text(repo, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
                const [ahead, behind] = counts.split(/\s+/).map(Number);
                result.ahead = ahead || 0; result.behind = behind || 0;
                if (result.behind > 0) result.incoming = await this.incoming(repo);
            }
            result.remoteVersion = sha(await this.text(repo, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', 'refs/remotes']));
            for (const state of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG']) {
                if (await fs.stat(path.join(gitDir, state)).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; })) result.operation = state;
            }
            const index = await readIndex();
            if (!index.equals(initialIndex)) throw new Error(t('git.indexChangedWhileReading'));
            const config = await this.git(repo, ['config', '--local', '--null', '--list']);
            result.version = sha(status.stdout.toString('utf8') + result.head + result.branch + result.upstream + result.operation + sha(index) + sha(config.stdout));
            this.indexVersions.set(result, sha(result.head + result.branch + result.operation + sha(index) + sha(config.stdout)));
        } catch (error) { result.error = message(error); }
        return result;
    }

    // 「整体更新项目」悬停提示要列出待拉取的提交标题：只读已获取的远端跟踪分支，不联网；读不出来只是不列，不影响扫描。
    private async incoming(repo: string): Promise<IncomingCommit[] | undefined> {
        try {
            const raw = this.utf8((await this.git(repo, ['--no-replace-objects', 'log', '--topo-order', '--encoding=UTF-8', '--no-decorate', '--no-show-signature', '--no-notes', '--no-color', '--no-use-mailmap',
                `--max-count=${INCOMING_LIMIT}`, '--format=%h%x00%an%x00%aI%x00%s', '-z', 'HEAD..@{upstream}', '--'])).stdout);
            const fields = raw.split('\0');
            const commits: IncomingCommit[] = [];
            for (let i = 0; i + 3 < fields.length; i += 4) commits.push({ sha: fields[i]!, author: fields[i + 1]!, date: fields[i + 2]!, subject: fields[i + 3]! });
            return commits;
        } catch { return undefined; }
    }

    // 父仓库 status 用 --ignore-submodules=dirty 后，子模块里有未提交或未跟踪的文件时，按子模块自己的扫描结果补上
    // Git 用 --ignore-submodules=none 时会给的 " M" 标记，并把它计入父仓库版本，依赖这个标记的检查照旧生效。
    // 读不了的子模块（error）没有自己的结果，只对这些路径在父仓库按 none 再问一次 Git。
    private async markDirtySubmodules(parent: Repository, children: Repository[]): Promise<void> {
        if (!parent.initialized || parent.error) return;
        const dirty = new Set<string>(), unknown: string[] = [];
        for (const child of children) {
            const name = path.relative(parent.path, child.path).split(path.sep).join('/');
            if (child.error) unknown.push(name);
            else if (child.initialized && child.files.length) dirty.add(name);
        }
        if (unknown.length) {
            try {
                const raw = await this.git(parent.path, ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none', '--', ...unknown]);
                for (const file of parseStatus(raw.stdout.toString('utf8'))) if (unknown.includes(file.path) && file.worktree === 'M') dirty.add(file.path);
            } catch { for (const name of unknown) dirty.add(name); }
        }
        if (!dirty.size) return;
        const names = [...dirty].sort();
        for (const name of names) {
            const file = parent.files.find(item => item.path === name);
            if (file) { if (file.worktree === ' ') file.worktree = 'M'; continue; }
            const at = parent.files.findIndex(item => item.path > name);
            parent.files.splice(at < 0 ? parent.files.length : at, 0, { path: name, index: ' ', worktree: 'M', conflict: false, submodule: true });
        }
        parent.version = sha(parent.version + '\0dirty-submodules\0' + names.join('\0'));
    }

    private async readRepositoryChain(id: string): Promise<Repository[] | undefined> {
        if (!this.repositories.some(repo => repo.id === id)) return undefined;
        let current: Repository | undefined = await this.remoteProbeRepo(id);
        const refreshed = new Map<string, Repository>();
        while (current) {
            const links = new Map<string, string>();
            const fresh = await this.readRepo(current.path, current.parent, current.expected, links);
            if (!fresh.initialized || fresh.error) return undefined;
            const ancestor = current;
            const children = this.repositories.filter(repo => repo.parent === ancestor.id);
            if (links.size !== children.length || [...links].some(([name, target]) => !children.some(child => child.path === path.resolve(ancestor.path, name) && child.expected === target))) return undefined;
            await this.markDirtySubmodules(fresh, children.map(child => refreshed.get(child.id) || child));
            refreshed.set(current.id, fresh);
            const parent: string | undefined = current.parent;
            current = parent === undefined ? undefined : this.repositories.find(repo => repo.id === parent);
            if (parent !== undefined && !current) return undefined;
        }
        for (const key of refreshed.keys()) this.scopedReadTimes.set(key, Date.now());
        return this.repositories.map(repo => refreshed.get(repo.id) || repo);
    }

    // 扫描上限和并发可在主仓库用 git config 调：gitdesk.repositoryLimit（默认 100）、gitdesk.scanConcurrency（默认按 CPU，最多 4）。
    private async scanSettings(): Promise<{ limit: number; concurrency: number }> {
        const read = async (key: string, fallback: number, max: number) => {
            const value = Number((await this.text(this.root, ['config', '--type=int', '--get', key], [0, 1]).catch(() => '')).trim());
            return Number.isInteger(value) && value >= 1 ? Math.min(value, max) : fallback;
        };
        return { limit: await read('gitdesk.repositoryLimit', 100, SCAN_LIMIT_MAX),
            concurrency: await read('gitdesk.scanConcurrency', Math.max(2, Math.min(4, os.cpus().length || 2)), 16) };
    }

    private async scan(force = false, changedRepo?: string): Promise<Repository[]> {
        if (this.scanPromise) {
            if (this.scanScope && this.scanScope !== changedRepo) { await this.scanPromise; return this.scan(force, changedRepo); }
            return this.scanPromise;
        }
        if (!force && !changedRepo && this.repositories.length && Date.now() - this.lastScan < 4000) return this.repositories;
        this.scanScope = changedRepo;
        this.scanPromise = (async () => {
            if (changedRepo) {
                const refreshed = await this.readRepositoryChain(changedRepo);
                // A scoped read must not postpone the next complete project scan.
                if (refreshed) { this.repositories = refreshed; return refreshed; }
            }
            this.scanScope = undefined;
            const top = await this.text(this.project, ['rev-parse', '--show-toplevel']);
            this.root = await fs.realpath(top);
            const { limit, concurrency } = await this.scanSettings();
            let count = 0, active = 0;
            const waiting: Array<() => void> = [];
            const visit = async (repo: string, parent?: string, expected?: string): Promise<Repository[]> => {
                if (++count > limit) throw new Error(`仓库超过 ${limit} 个，无法完整扫描；子模块确实这么多时，在主仓库运行 git config gitdesk.repositoryLimit <个数>（最多 ${SCAN_LIMIT_MAX}）后刷新。`);
                if (!inside(this.root, repo)) throw new Error(t('git.submoduleOutside'));
                if (active >= concurrency) await new Promise<void>(resolve => waiting.push(resolve)); else active++;
                let current: Repository;
                const links = new Map<string, string>();
                try {
                    current = await this.readRepo(repo, parent, expected, links);
                    if (!current.initialized || current.error) links.clear();
                } finally {
                    const next = waiting.shift();
                    if (next) next(); else active--;
                }
                // Drain every sibling before releasing scanPromise, even if one subtree fails.
                const children = await Promise.allSettled([...links].map(([child, target]) => visit(path.resolve(repo, child), current.id, target)));
                const failed = children.find((child): child is PromiseRejectedResult => child.status === 'rejected');
                if (failed) throw failed.reason;
                const read = children.flatMap(child => child.status === 'fulfilled' ? child.value : []);
                await this.markDirtySubmodules(current, read.filter(child => child.parent === current.id));
                return [current, ...read];
            };
            const results = await visit(this.root);
            this.repositories = results;
            this.scopedReadTimes.clear();
            this.lastScan = Date.now();
            return results;
        })();
        try { return await this.scanPromise; } finally { this.scanPromise = null; this.scanScope = undefined; }
    }

    async snapshot(force = false, changedRepo?: string): Promise<Snapshot> {
        const repositories = this.taskState?.status === 'running' && this.repositories.length ? this.repositories : await this.scan(force, changedRepo);
        const lastProjectUpdate = this.lastProjectUpdate ? { ...this.lastProjectUpdate, repositories: this.lastProjectUpdate.repositories?.map(row => ({ ...row })) } : undefined;
        return { project: this.project, root: this.root, repositories, task: this.task(), lastProjectUpdate, fetchedAt: { ...this.fetchedAt } };
    }

    private async repo(id: string, fresh = false): Promise<Repository> {
        const recent = !fresh && !this.scanPromise && Date.now() - (this.scopedReadTimes.get(id) || 0) < 4000;
        const repo = (recent ? this.repositories : await this.scan(fresh)).find(r => r.id === id);
        if (!repo?.initialized || repo.error) throw new Error(repo?.error || t('git.notInitializedSync'));
        return repo;
    }

    private localIndexAction(action?: Action): boolean {
        return action === 'stage' || action === 'unstage' || action === 'commit' || action === 'commitSelected';
    }

    private async scopedRepo(id: string): Promise<Repository> {
        const repo = (await this.scan(true, id)).find(item => item.id === id);
        if (!repo?.initialized || repo.error) throw new Error(repo?.error || t('git.notInitialized'));
        return repo;
    }

    private operationRepo(id: string, action: Action): Promise<Repository> {
        return this.localIndexAction(action) || action === 'fetch' || action === 'push' ? this.scopedRepo(id) : this.repo(id, true);
    }

    // AgentBridge delegates validation here so prepare owns a single fresh snapshot.
    async prepareValidated(request: OperationRequest): Promise<Plan> { return this.prepare(request); }

    private async repoForDiff(id: string): Promise<Repository> {
        const recent = Date.now() - Math.max(this.lastScan, this.scopedReadTimes.get(id) || 0) < 4000;
        const known = this.repositories.find(repo => repo.id === id);
        if ((!this.scanPromise && recent) || !known?.initialized || known.error) return this.repo(id);
        const repo = (await this.scan(false, id)).find(repo => repo.id === id);
        if (!repo?.initialized || repo.error) throw new Error(repo?.error || t('git.notInitializedSync'));
        return repo;
    }

    private treePath(repo: Repository, value: unknown, root = false): string {
        if (typeof value !== 'string' || value.length > 4096 || (!value && !root) || value.includes('\0')) throw new Error(t('git.tree.invalidPath'));
        if (!value && root) return '';
        if (value.split('/').some(part => !part || part === '.' || part === '..')) throw new Error(t('git.tree.pathNotNormalized'));
        this.safePath(repo, value);
        return value;
    }

    private treeEntries(raw: Buffer, directory = ''): TreeEntry[] {
        const fields = this.utf8(raw).split('\0').filter(Boolean);
        if (fields.length > 20000) throw new Error(t('git.tree.tooManyEntries'));
        return fields.map(field => {
            const match = /^(040000|100644|100755|120000|160000) (tree|blob|commit) ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/.exec(field);
            if (!match) throw new Error(t('git.tree.unparsable'));
            const mode = match[1]!, type = match[2]!, object = match[3]!, name = match[4]!;
            if ((mode === '040000' ? type !== 'tree' : mode === '160000' ? type !== 'commit' : type !== 'blob') || name === '.' || name === '..' || name.includes('/')) throw new Error(t('git.tree.invalidEntry'));
            return { name, path: directory ? directory + '/' + name : name, mode, object,
                type: mode === '040000' ? 'tree' : mode === '160000' ? 'commit' : 'blob',
                kind: mode === '040000' ? 'directory' : mode === '160000' ? 'submodule' : mode === '120000' ? 'symlink' : mode === '100755' ? 'executable' : 'file' };
        });
    }

    async tree(id: string, query: TreeQuery): Promise<TreePage> {
        if (!query || query.kind !== 'tree' || Object.keys(query).some(key => !['kind', 'revision', 'directory', 'text', 'offset', 'limit', 'version'].includes(key))) throw new Error(t('git.tree.invalidQuery'));
        const { offset = 0, limit = 100, text = '', version } = query;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200 || typeof text !== 'string' || text.length > 4096 || text.includes('\0') || (version !== undefined && (typeof version !== 'string' || !version || version.length > 256))) throw new Error(t('git.tree.invalidPaging'));
        if (this.task()?.status === 'running') throw new Error(t('git.tree.taskRunning'));
        const repo = await this.repo(id), revision = await this.revision(repo, query.revision, true);
        const directory = this.treePath(repo, query.directory === undefined ? '' : query.directory, true);
        const tree = await this.text(repo.path, ['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', directory ? `${revision}:${directory}` : revision + '^{tree}']);
        if (!HASH.test(tree) || await this.text(repo.path, ['--no-replace-objects', 'cat-file', '-t', tree]) !== 'tree') throw new Error(t('git.tree.notDirectory'));
        const raw = (await this.git(repo.path, ['--no-replace-objects', 'ls-tree', '-z', tree])).stdout;
        const entries = this.treeEntries(raw, directory), needle = text.toLowerCase();
        const matches = entries.filter(entry => entry.name.toLowerCase().includes(needle));
        matches.sort((left, right) => Number(right.kind === 'directory') - Number(left.kind === 'directory') || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
        const currentVersion = sha(JSON.stringify([repo.id, repo.path, revision, directory, tree, needle]));
        if ((offset > 0 && !version) || (version !== undefined && version !== currentVersion)) throw new TreeStateChangedError(t('git.tree.changed'));
        if (this.task()?.status === 'running') throw new Error(t('git.taskStartedWhileReading'));
        return { repo: id, revision, directory, tree, version: currentVersion, offset, limit, entries: matches.slice(offset, offset + limit), total: matches.length, nextOffset: offset + limit < matches.length ? offset + limit : undefined };
    }

    private fileRevision(value: FileRevision): FileRevision {
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['revision', 'path'].includes(key)) || typeof value.revision !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.revision) || typeof value.path !== 'string' || !value.path || value.path.length > 4096 || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value.path)) throw new Error(t('git.history.invalidRevisionPath'));
        return { revision: value.revision, path: value.path };
    }

    private async historicalFile(repo: Repository, source: FileRevision, rawContent = false): Promise<{ snapshot: FileSnapshot; content: FileContent }> {
        const revision = await this.revision(repo, source.revision, true), name = this.treePath(repo, source.path);
        const slash = name.lastIndexOf('/'), directory = slash < 0 ? '' : name.slice(0, slash), leaf = name.slice(slash + 1);
        const parent = await this.text(repo.path, ['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', directory ? `${revision}:${directory}` : revision + '^{tree}']);
        if (!HASH.test(parent) || await this.text(repo.path, ['--no-replace-objects', 'cat-file', '-t', parent]) !== 'tree') throw new Error(t('git.history.parentUnavailable'));
        const raw = (await this.git(repo.path, ['--no-replace-objects', 'ls-tree', '-z', parent, '--', leaf])).stdout;
        const entry = this.treeEntries(raw, directory).find(entry => entry.path === name);
        if (!entry) throw new Error(t('git.history.pathNotInCommit'));
        if (entry.kind === 'directory') throw new Error(t('git.history.chooseFile'));
        let after: FileContent;
        if (entry.kind === 'submodule') after = { notice: t('git.history.submodulePointer', { object: entry.object }) };
        else {
            const size = Number(await this.text(repo.path, ['--no-replace-objects', 'cat-file', '-s', entry.object]));
            if (!Number.isSafeInteger(size) || size < 0) throw new Error(t('git.history.invalidSize'));
            if (size > CONTENT_LIMIT) after = { notice: t('git.history.tooLarge', { size }) };
            else {
                const buffer = (await this.git(repo.path, ['--no-replace-objects', 'cat-file', 'blob', entry.object])).stdout;
                after = entry.kind === 'symlink' ? { text: this.utf8(buffer) } : rawContent ? await this.rawComparisonContent(repo, name, buffer) : await this.content(repo, name, buffer, true);
                if (after.lfs && after.notice) after = { ...after, notice: after.notice.replace('选择“获取 LFS”后重试。', '请在对应历史提交中获取 LFS 后重读；此浏览器不自动下载。') };
            }
        }
        return { snapshot: { revision, path: name, object: entry.object, mode: entry.mode, kind: entry.kind }, content: after };
    }

    private async treeFile(repo: Repository, request: DiffRequest): Promise<FileDiff> {
        const { snapshot, content } = await this.historicalFile(repo, { revision: request.revision || '', path: request.path });
        return { path: snapshot.path, before: { notice: t('git.history.snapshotNotice') }, after: content, patch: '', summary: t('git.history.snapshotSummary', { revision: snapshot.revision, object: snapshot.object, mode: snapshot.mode, symlink: snapshot.kind === 'symlink' ? ' · 符号链接仅显示链接文本，不访问目标' : '' }) };
    }

    private expireFileComparisons(): void {
        if (this.fileComparisonTimer) clearTimeout(this.fileComparisonTimer);
        this.fileComparisonTimer = undefined;
        for (const [key, item] of this.fileComparisons) if (item.expires <= Date.now()) this.fileComparisons.delete(key);
        if (this.fileComparisons.size) {
            const due = Math.min(...[...this.fileComparisons.values()].map(item => item.expires));
            this.fileComparisonTimer = setTimeout(() => this.expireFileComparisons(), Math.max(1, due - Date.now()));
            this.fileComparisonTimer.unref();
        }
    }

    private async fileComparison(repo: Repository, leftValue: FileRevision, rightValue: FileRevision, force = false): Promise<FileDiff & { comparison: FileComparisonInfo }> {
        const left = this.fileRevision(leftValue), right = this.fileRevision(rightValue);
        this.treePath(repo, left.path); this.treePath(repo, right.path);
        if (this.task()?.status === 'running') throw new Error(t('git.compare.taskRunning'));
        const key = sha(JSON.stringify([repo.path, left, right]));
        this.expireFileComparisons();
        const copy = (value: FileDiff & { comparison: FileComparisonInfo }): FileDiff & { comparison: FileComparisonInfo } => ({ ...value, before: { ...value.before }, after: { ...value.after }, comparison: { ...value.comparison, left: { ...value.comparison.left }, right: { ...value.comparison.right } } });
        if (force) this.fileComparisons.delete(key);
        const cached = this.fileComparisons.get(key);
        if (cached) return copy(cached.value);
        let reading = this.fileComparisonReads.get(key);
        if (!reading) {
            if (this.fileComparisonReads.size + this.worktreeComparisonReads.size + this.indexComparisonReads.size >= 2) throw new Error(t('git.compare.tooManyQueries'));
            reading = this.readFileComparison(repo, left, right);
            this.fileComparisonReads.set(key, reading);
        }
        try {
            const value = await reading;
            if (this.task()?.status === 'running') throw new Error(t('git.compare.taskStartedRereadFile'));
            const bytes = 2 * [value.before.text, value.before.image, value.before.notice, value.after.text, value.after.image, value.after.notice, value.patch, value.summary].reduce<number>((sum, text) => sum + (text?.length || 0), 2048 + JSON.stringify(value.comparison).length);
            if (bytes <= READ_LIMIT && !this.fileComparisons.has(key)) {
                let retained = [...this.fileComparisons.values()].reduce((sum, item) => sum + item.bytes, 0);
                while (this.fileComparisons.size >= 4 || retained + bytes > READ_LIMIT) {
                    const oldest = this.fileComparisons.keys().next().value!;
                    retained -= this.fileComparisons.get(oldest)!.bytes; this.fileComparisons.delete(oldest);
                }
                this.fileComparisons.set(key, { value, bytes, expires: Date.now() + 10000 });
                this.expireFileComparisons();
            }
            return copy(value);
        } finally { if (this.fileComparisonReads.get(key) === reading) this.fileComparisonReads.delete(key); }
    }

    private async readFileComparison(repo: Repository, left: FileRevision, right: FileRevision): Promise<FileDiff & { comparison: FileComparisonInfo }> {
        const before = await this.historicalFile(repo, left);
        const after = left.revision === right.revision && left.path === right.path ? before : await this.historicalFile(repo, right);
        const summary = t('git.compare.revisionsSummary', { revision: before.snapshot.revision, path: before.snapshot.path, object: before.snapshot.object, mode: before.snapshot.mode, revision2: after.snapshot.revision, path2: after.snapshot.path, object2: after.snapshot.object, mode2: after.snapshot.mode });
        const size = Buffer.byteLength(before.content.text || '') + Buffer.byteLength(after.content.text || '');
        let diff: FileDiff;
        if (size > 2 * 1024 * 1024) diff = { path: right.path, before: before.content, after: after.content, patch: '', summary, patchNotice: t('git.compare.textTooLargeSeparately') };
        else if (before.content.text !== undefined && before.content.text === after.content.text) diff = { path: right.path, before: before.content, after: after.content, patch: '', summary };
        else diff = await this.renderFileDiff(repo, right.path, before.content, after.content, summary, left.path);
        if (before.content.text === undefined || after.content.text === undefined) diff.patchNotice = t('git.compare.notTextSide');
        const contentKey = (content: FileContent) => [content.lfs === true, sha(content.text ?? content.image ?? content.notice ?? '')];
        const version = sha(JSON.stringify([before.snapshot, after.snapshot, contentKey(diff.before), contentKey(diff.after), sha(diff.patch), diff.patchNotice]));
        return { ...diff, comparison: { version, left: before.snapshot, right: after.snapshot } };
    }

    async compareFilePage(id: string, query: FileCompareQuery): Promise<FileComparePage> {
        if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some(key => !['left', 'right', 'view', 'offset', 'limit', 'version', 'force'].includes(key))) throw new Error(t('git.compare.invalidQuery'));
        const { view = 'summary', offset = 0, limit = 8000, version, force = false } = query;
        if (!['summary', 'patch', 'before', 'after'].includes(view) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 16000 || typeof force !== 'boolean' || (version !== undefined && (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)))) throw new Error(t('git.compare.invalidRange'));
        if (view === 'summary' && offset !== 0) throw new Error(t('agent.summaryNoOffset'));
        if (offset > 0 && !version) throw new FileComparisonStateChangedError(t('git.compare.needFirstVersion'));
        const repo = await this.repo(id), result = await this.fileComparison(repo, query.left, query.right, force);
        if ((offset > 0 && !version) || (version !== undefined && version !== result.comparison.version)) throw new FileComparisonStateChangedError(t('git.compare.contentChanged'));
        const content = view === 'before' ? result.before : result.after;
        const text = view === 'summary' ? '' : view === 'patch' ? result.patchNotice || result.patch : content.text || '';
        const metadata = (content: FileContent): FileComparePage['before'] => ({ kind: content.text !== undefined ? 'text' : content.image !== undefined ? 'image' : 'notice', characters: content.text?.length || 0, lfs: content.lfs === true, notice: content.notice });
        return { repo: id, comparison: result.comparison, summary: result.summary || '', view, before: metadata(result.before), after: metadata(result.after),
            patchAvailable: !result.patchNotice, patchNotice: result.patchNotice, text: text.slice(offset, offset + limit), offset, limit, total: text.length, nextOffset: offset + limit < text.length ? offset + limit : undefined, cachedUpToMs: 10000 };
    }

    private async rawComparisonContent(repo: Repository, name: string, buffer: Buffer): Promise<FileContent> {
        if (/^version https:\/\/git-lfs.github.com\/spec\/v1\r?\n/.test(buffer.subarray(0, 128).toString('utf8'))) return { lfs: true, notice: t('git.compare.lfsPointerRaw') };
        const content = await this.content(repo, name, buffer, true);
        if (content.notice) content.notice = content.notice.replace('历史文件不是', '文件不是');
        return content;
    }

    private async readWorktreeComparison(repo: Repository, left: FileRevision, name: string): Promise<FileDiff & { worktreeComparison: WorktreeComparisonInfo }> {
        const disk = await this.recovery.readDisk(repo.path, name, CONTENT_LIMIT);
        const before = await this.historicalFile(repo, left, true);
        if (before.snapshot.kind !== 'file' && before.snapshot.kind !== 'executable') throw new Error(t('git.compare.worktreePlainOnly'));
        const after = disk.bytes === undefined ? { text: '' } : await this.rawComparisonContent(repo, name, disk.bytes);
        const right = { path: name, kind: disk.stamp.exists ? 'file' as const : 'missing' as const, hash: disk.stamp.hash, mode: disk.stamp.mode, size: disk.stamp.size };
        const summary = t('git.compare.worktreeSummary', { revision: before.snapshot.revision, path: left.path, object: before.snapshot.object, mode: before.snapshot.mode, name, value: right.kind === 'missing' ? '路径缺失' : right.size + ' 字节 · 权限 ' + right.mode.toString(8), hash: right.hash });
        const size = Buffer.byteLength(before.content.text || '') + Buffer.byteLength(after.text || '');
        let diff: FileDiff;
        if (size > 2 * 1024 * 1024) diff = { path: name, before: before.content, after, patch: '', summary, patchNotice: t('git.compare.textTooLarge') };
        else if (before.content.text !== undefined && before.content.text === after.text) diff = { path: name, before: before.content, after, patch: '', summary };
        else diff = await this.renderFileDiff(repo, name, before.content, after, summary, left.path);
        if (before.content.text === undefined || after.text === undefined) diff.patchNotice = t('git.compare.notTextSideLfs');
        const contentKey = (value: FileContent) => [value.lfs === true, sha(value.text ?? value.image ?? value.notice ?? '')];
        const version = sha(JSON.stringify([before.snapshot, right, contentKey(diff.before), contentKey(diff.after), sha(diff.patch), diff.patchNotice]));
        return { ...diff, worktreeComparison: { version, left: before.snapshot, right, diskOnly: true, normalization: 'raw' } };
    }

    private async worktreeComparison(repo: Repository, leftValue: FileRevision, pathValue: string): Promise<FileDiff & { worktreeComparison: WorktreeComparisonInfo }> {
        const left = this.fileRevision(leftValue);
        const name = this.treePath(repo, this.fileRevision({ revision: left.revision, path: pathValue }).path);
        this.treePath(repo, left.path);
        if (this.task()?.status === 'running') throw new Error(t('git.compare.taskRunningWorktree'));
        const key = sha(JSON.stringify([repo.path, left, name]));
        let reading = this.worktreeComparisonReads.get(key);
        if (!reading) {
            if (this.fileComparisonReads.size + this.worktreeComparisonReads.size + this.indexComparisonReads.size >= 2) throw new Error(t('git.compare.tooManyQueries'));
            reading = this.readWorktreeComparison(repo, left, name);
            this.worktreeComparisonReads.set(key, reading);
        }
        try {
            const value = await reading, disk = await this.recovery.readDisk(repo.path, name, CONTENT_LIMIT), right = value.worktreeComparison.right;
            if (this.task()?.status === 'running') throw new FileComparisonStateChangedError(t('git.compare.taskStartedReread'));
            if (disk.stamp.hash !== right.hash || disk.stamp.mode !== right.mode || disk.stamp.size !== right.size || disk.stamp.exists !== (right.kind === 'file')) throw new FileComparisonStateChangedError(t('git.compare.diskChanged'));
            return { ...value, before: { ...value.before }, after: { ...value.after }, worktreeComparison: { ...value.worktreeComparison, left: { ...value.worktreeComparison.left }, right: { ...right } } };
        } finally { if (this.worktreeComparisonReads.get(key) === reading) this.worktreeComparisonReads.delete(key); }
    }

    async compareWorktreePage(id: string, query: WorktreeCompareQuery): Promise<WorktreeComparePage> {
        if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some(key => !['left', 'path', 'view', 'offset', 'limit', 'version'].includes(key))) throw new Error(t('git.compare.invalidWorktreeQuery'));
        const { view = 'summary', offset = 0, limit = 8000, version } = query;
        if (!['summary', 'patch', 'before', 'after'].includes(view) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 16000 || (version !== undefined && (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)))) throw new Error(t('git.compare.invalidWorktreeRange'));
        if (view === 'summary' && offset !== 0) throw new Error(t('agent.summaryNoOffset'));
        if (offset > 0 && !version) throw new FileComparisonStateChangedError(t('git.compare.needFirstVersion'));
        const repo = await this.repo(id), result = await this.worktreeComparison(repo, query.left, query.path);
        if (version !== undefined && version !== result.worktreeComparison.version) throw new FileComparisonStateChangedError(t('git.compare.diskOrResultChanged'));
        const content = view === 'before' ? result.before : result.after;
        const text = view === 'summary' ? '' : view === 'patch' ? result.patchNotice || result.patch : content.text || '';
        const metadata = (value: FileContent): FileComparePage['before'] => ({ kind: value.text !== undefined ? 'text' : value.image !== undefined ? 'image' : 'notice', characters: value.text?.length || 0, lfs: value.lfs === true, notice: value.notice });
        return { repo: id, comparison: result.worktreeComparison, summary: result.summary || '', view, before: metadata(result.before), after: metadata(result.after),
            patchAvailable: !result.patchNotice, patchNotice: result.patchNotice, text: text.slice(offset, offset + limit), offset, limit, total: text.length, nextOffset: offset + limit < text.length ? offset + limit : undefined, cachedUpToMs: 0 };
    }


    private async indexComparisonState(repo: Repository, name: string) {
        const state = await this.conflictIndex(repo, name);
        if (state.entries.some(entry => entry.path === name && entry.stage !== 0)) throw new Error(t('git.compare.indexConflict'));
        if ((state.raw && !state.raw.endsWith('\0')) || state.entries.length > 1 || state.entries.some(entry => entry.path !== name)) throw new Error(t('git.compare.indexAmbiguous'));
        const entry = state.entries[0];
        if (entry) {
            if (!['100644', '100755'].includes(entry.mode) || /^0+$/.test(entry.object)) throw new Error(t('git.compare.indexPlainOnly'));
            const empty = createHash(entry.object.length === 40 ? 'sha1' : 'sha256').update('blob 0\0').digest('hex');
            if (entry.object === empty) {
                const args = ['--no-replace-objects', 'diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-relative', '--ignore-submodules=none', '-z'];
                const visible = (await this.git(repo.path, [...args, '--ita-visible-in-index', '--', name])).stdout;
                const invisible = (await this.git(repo.path, [...args, '--ita-invisible-in-index', '--', name])).stdout;
                if (!visible.equals(invisible)) throw new Error(t('git.compare.intentToAdd'));
            }
        }
        return { entry, version: sha(state.raw) };
    }

    private async readIndexComparison(repo: Repository, left: FileRevision, name: string): Promise<FileDiff & { indexComparison: IndexComparisonInfo }> {
        const state = await this.indexComparisonState(repo, name), before = await this.historicalFile(repo, left, true);
        if (!['file', 'executable'].includes(before.snapshot.kind)) throw new Error(t('git.compare.indexHistoryPlainOnly'));
        let after: FileContent = { text: '' }, size = 0;
        if (state.entry) {
            const metadata = (await this.git(repo.path, ['--no-replace-objects', 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { input: state.entry.object + '\n' })).stdout.toString('utf8').trim();
            const parsed = /^([a-f0-9]+) blob ([0-9]+)$/.exec(metadata);
            size = Number(parsed?.[2]);
            if (!parsed || parsed[1] !== state.entry.object || !Number.isSafeInteger(size) || size < 0) throw new Error(t('git.compare.indexObjectInvalid'));
            if (size > CONTENT_LIMIT) after = { notice: t('git.compare.indexTooLarge', { size }) };
            else {
                const bytes = (await this.git(repo.path, ['--no-replace-objects', 'cat-file', 'blob', state.entry.object])).stdout;
                if (bytes.length !== size) throw new Error(t('git.compare.indexObjectIncomplete'));
                after = await this.rawComparisonContent(repo, name, bytes);
            }
        }
        const right: IndexSnapshot = { path: name, kind: state.entry ? 'file' : 'missing', object: state.entry?.object, mode: state.entry?.mode || '000000', stage: 0, entryVersion: state.version, size };
        const summary = t('git.compare.indexSummary', { revision: before.snapshot.revision, path: left.path, object: before.snapshot.object, mode: before.snapshot.mode, name, value: right.kind === 'missing' ? '索引无此路径' : right.object + ' · Git 模式 ' + right.mode + ' · ' + size + ' 字节' });
        const textSize = Buffer.byteLength(before.content.text || '') + Buffer.byteLength(after.text || '');
        let diff: FileDiff;
        if (textSize > 2 * 1024 * 1024) diff = { path: name, before: before.content, after, patch: '', summary, patchNotice: t('git.compare.textTooLarge') };
        else if (before.content.text !== undefined && before.content.text === after.text) diff = { path: name, before: before.content, after, patch: '', summary };
        else diff = await this.renderFileDiff(repo, name, before.content, after, summary, left.path);
        if (before.content.text === undefined || after.text === undefined) diff.patchNotice = t('git.compare.notTextSideLfs');
        const contentKey = (value: FileContent) => [value.lfs === true, sha(value.text ?? value.image ?? value.notice ?? '')];
        const version = sha(JSON.stringify([before.snapshot, right, contentKey(diff.before), contentKey(diff.after), sha(diff.patch), diff.patchNotice]));
        return { ...diff, indexComparison: { version, left: before.snapshot, right, indexOnly: true, normalization: 'raw' } };
    }

    private async indexComparison(repo: Repository, leftValue: FileRevision, pathValue: string): Promise<FileDiff & { indexComparison: IndexComparisonInfo }> {
        const left = this.fileRevision(leftValue), name = this.treePath(repo, this.fileRevision({ revision: left.revision, path: pathValue }).path);
        this.treePath(repo, left.path);
        if (this.task()?.status === 'running') throw new Error(t('git.compare.taskRunningIndex'));
        const key = sha(JSON.stringify([repo.path, left, name]));
        let reading = this.indexComparisonReads.get(key);
        if (!reading) {
            if (this.fileComparisonReads.size + this.worktreeComparisonReads.size + this.indexComparisonReads.size >= 2) throw new Error(t('git.compare.tooManyQueries'));
            reading = this.readIndexComparison(repo, left, name); this.indexComparisonReads.set(key, reading);
        }
        try {
            const value = await reading, state = await this.indexComparisonState(repo, name);
            if (this.task()?.status === 'running' || state.version !== value.indexComparison.right.entryVersion) throw new FileComparisonStateChangedError(t('git.compare.indexChangedOrTask'));
            return { ...value, before: { ...value.before }, after: { ...value.after }, indexComparison: { ...value.indexComparison, left: { ...value.indexComparison.left }, right: { ...value.indexComparison.right } } };
        } finally { if (this.indexComparisonReads.get(key) === reading) this.indexComparisonReads.delete(key); }
    }

    async compareIndexPage(id: string, query: IndexCompareQuery): Promise<IndexComparePage> {
        if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some(key => !['left', 'path', 'view', 'offset', 'limit', 'version'].includes(key))) throw new Error(t('git.compare.invalidIndexQuery'));
        const { view = 'summary', offset = 0, limit = 8000, version } = query;
        if (!['summary', 'patch', 'before', 'after'].includes(view) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 16000 || (version !== undefined && (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)))) throw new Error(t('git.compare.invalidIndexRange'));
        if (view === 'summary' && offset !== 0) throw new Error(t('agent.summaryNoOffset'));
        if (offset > 0 && !version) throw new FileComparisonStateChangedError(t('git.compare.needFirstVersion'));
        const result = await this.indexComparison(await this.repo(id), query.left, query.path);
        if (version !== undefined && version !== result.indexComparison.version) throw new FileComparisonStateChangedError(t('git.compare.indexOrResultChanged'));
        const content = view === 'before' ? result.before : result.after, text = view === 'summary' ? '' : view === 'patch' ? result.patchNotice || result.patch : content.text || '';
        const metadata = (value: FileContent): FileComparePage['before'] => ({ kind: value.text !== undefined ? 'text' : value.image !== undefined ? 'image' : 'notice', characters: value.text?.length || 0, lfs: value.lfs === true, notice: value.notice });
        return { repo: id, comparison: result.indexComparison, summary: result.summary || '', view, before: metadata(result.before), after: metadata(result.after),
            patchAvailable: !result.patchNotice, patchNotice: result.patchNotice, text: text.slice(offset, offset + limit), offset, limit, total: text.length, nextOffset: offset + limit < text.length ? offset + limit : undefined, cachedUpToMs: 0 };
    }

    async tags(id: string, query: TagQuery): Promise<TagPage> {
        if (!query || query.kind !== 'tags' || Object.keys(query).some(key => !['kind', 'text', 'offset', 'limit', 'version'].includes(key))) throw new Error(t('git.tags.invalidQuery'));
        const { offset = 0, limit = 100, text = '', version } = query;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error(t('git.tags.invalidPaging'));
        if (typeof text !== 'string' || text.length > 4096 || text.includes('\0') || (version !== undefined && (typeof version !== 'string' || !version || version.length > 256))) throw new Error(t('git.tags.invalidFilter'));
        if (this.taskState?.status === 'running') throw new Error(t('agent.taskRunningTags'));
        const repo = await this.repo(id);
        let reading = this.tagReads.get(repo.path);
        if (!reading) {
            reading = this.text(repo.path, ['--no-replace-objects', 'for-each-ref', '--sort=refname', '--count=10001', '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(symref)', 'refs/tags/']);
            this.tagReads.set(repo.path, reading);
        }
        let raw: string;
        try { raw = await reading; }
        finally { if (this.tagReads.get(repo.path) === reading) this.tagReads.delete(repo.path); }
        const lines = raw ? raw.split('\n') : [];
        if (lines.length > 10000) throw new Error(t('git.tags.tooMany'));
        const currentVersion = sha(JSON.stringify([repo.id, repo.path, text.toLowerCase(), raw]));
        if ((offset > 0 && !version) || (version !== undefined && version !== currentVersion)) throw new TagStateChangedError(t('git.tags.changed'));
        const entries: TagEntry[] = lines.map(line => {
            const [ref = '', object = '', objectType = '', peeled = '', peeledType = '', symbolic = ''] = line.split('\0');
            if (!ref.startsWith('refs/tags/') || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(object) || !['commit', 'tag', 'tree', 'blob'].includes(objectType)) throw new Error(t('git.tags.invalidRefData'));
            const target = objectType === 'tag' ? peeled : object, targetType = objectType === 'tag' ? peeledType : objectType;
            return { ref, name: ref.slice(10), object, objectType, kind: symbolic ? 'symbolic' : objectType === 'tag' ? 'annotated' : 'lightweight',
                target, targetType, commit: !symbolic && targetType === 'commit' && HASH.test(target) ? target : undefined, symbolic: symbolic || undefined };
        });
        const needle = text.toLowerCase();
        const matches = entries.filter(tag => [tag.name, tag.ref, tag.object, tag.target].some(value => value.toLowerCase().includes(needle)));
        if (this.task()?.status === 'running') throw new Error(t('git.tags.taskStarted'));
        return { repo: id, version: currentVersion, tags: matches.slice(offset, offset + limit), offset, limit, total: matches.length, tagCount: entries.length,
            nextOffset: offset + limit < matches.length ? offset + limit : undefined, capturedAt: new Date().toISOString() };
    }

    private async tagRef(repo: Repository, name: unknown): Promise<string> {
        if (typeof name !== 'string' || !name || name.length > 512 || name.startsWith('-') || name.startsWith('refs/') || /[\x00-\x20\x7f]/.test(name)) throw new Error(t('git.tags.invalidName'));
        const ref = 'refs/tags/' + name;
        await this.git(repo.path, ['check-ref-format', ref]);
        return ref;
    }

    private async tagObject(repo: Repository, ref: string): Promise<string | undefined> {
        const symbolic = await this.git(repo.path, ['symbolic-ref', '-q', ref], { allowed: [0, 1] });
        if (!symbolic.code) throw new Error(t('git.tags.symbolicRef'));
        const result = await this.git(repo.path, ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', '--end-of-options', ref], { allowed: [0, 1] });
        if (result.code === 1) return undefined;
        const object = result.stdout.toString('utf8').trim();
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(object)) throw new Error(t('git.tags.invalidObjectId'));
        return object;
    }

    private async tagCommit(repo: Repository, revision: unknown): Promise<string> {
        if (typeof revision !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw new Error(t('git.tags.targetNeedsSha'));
        const object = await this.text(repo.path, ['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', revision + '^{commit}']);
        if (object !== revision) throw new Error(t('git.tags.targetMustBeCommit'));
        return object;
    }

    private remoteStore(repo: Repository): RemoteStore {
        return new RemoteStore(repo.path, this.cache, async args => (await this.git(repo.path, args)).stdout);
    }

    async remotePage(id: string, query: RemoteQuery): Promise<RemotePage> {
        if (this.task()?.status === 'running') throw new Error(t('agent.taskRunningRemotes'));
        const repo = await this.repo(id, true);
        const key = sha(JSON.stringify([repo.path, repo.version, query]));
        let reading = this.remoteReads.get(key);
        if (!reading) {
            if (this.remoteReads.size >= 16) throw new Error(t('git.remotesTooManyQueries'));
            reading = this.remoteStore(repo).page(id, repo.version, query);
            this.remoteReads.set(key, reading);
        }
        try {
            const page = await reading;
            if (this.task()?.status === 'running') throw new Error(t('git.taskStartedRereadAgain'));
            return page;
        } finally { if (this.remoteReads.get(key) === reading) this.remoteReads.delete(key); }
    }

    async reflog(id: string, query: ReflogQuery): Promise<ReflogPage> {
        if (!query || query.kind !== 'reflog' || Object.keys(query).some(key => !['kind', 'ref', 'text', 'offset', 'limit', 'version'].includes(key))) throw new Error(t('git.reflog.invalidQuery'));
        const { ref = 'HEAD', text = '', offset = 0, limit = 20, version } = query;
        if (typeof ref !== 'string' || ref.length > 512 || typeof text !== 'string' || text.length > 512 || text.includes('\0') || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100 || (version !== undefined && (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)))) throw new Error(t('git.reflog.invalidParams'));
        if (this.task()?.status === 'running') throw new Error(t('agent.taskRunningReflog'));
        const repo = await this.repo(id, true);
        if (ref !== 'HEAD') {
            if (!ref.startsWith('refs/heads/') && !ref.startsWith('refs/remotes/')) throw new Error(t('git.reflog.refScope'));
            await this.git(repo.path, ['check-ref-format', ref]);
            if ((await this.git(repo.path, ['symbolic-ref', '--quiet', ref], { allowed: [0, 1] })).code === 0) throw new Error(t('git.reflog.symbolicRef'));
        }
        const key = sha(JSON.stringify([repo.path, ref]));
        let reading = this.reflogReads.get(key);
        if (!reading) {
            if (this.reflogReads.size >= 4) throw new Error(t('git.reflog.tooManyQueries'));
            reading = this.readReflog(repo, ref); this.reflogReads.set(key, reading);
        }
        let source: { raw: string; available: boolean };
        try { source = await reading; }
        finally { if (this.reflogReads.get(key) === reading) this.reflogReads.delete(key); }
        const fields = source.raw.split('\0');
        if (fields.pop() !== '' || fields.length % 5) throw new Error(t('git.reflog.incomplete'));
        if (fields.length > 1001 * 5) throw new Error(t('git.reflog.overLimit'));
        const needle = text.toLowerCase();
        const shorten = (value: string, limit: number) => value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
        const current = sha(JSON.stringify([repo.path, ref, source.available, sha(source.raw), needle]));
        if ((offset > 0 && !version) || (version !== undefined && version !== current)) throw new ReflogStateChangedError(t('git.reflog.changed'));
        const entries: ReflogEntry[] = [];
        for (let i = 0; i < Math.min(fields.length, 1000 * 5); i += 5) {
            const revision = fields[i]!, selector = fields[i + 1]!, actor = fields[i + 2]!, email = fields[i + 3]!, subject = fields[i + 4]!;
            if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) || !selector.startsWith(ref + '@{') || !selector.endsWith('}')) throw new Error(t('git.reflog.invalidEntry'));
            const date = selector.slice(ref.length + 2, -1);
            if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(date) || !Number.isFinite(Date.parse(date))) throw new Error(t('git.reflog.noEventDate'));
            if (![revision, selector, actor, email, subject].some(value => value.toLowerCase().includes(needle))) continue;
            entries.push({ index: i / 5, revision, selector, date, actor: shorten(actor, 256), email: shorten(email, 256), subject: shorten(subject, 1000), subjectTruncated: subject.length > 1000, identityTruncated: actor.length > 256 || email.length > 256 });
        }
        if (this.task()?.status === 'running') throw new Error(t('git.reflog.taskStarted'));
        const page: ReflogPage = { repo: id, repoVersion: repo.version, ref, version: current, entries: entries.slice(offset, offset + limit), total: entries.length, sampled: Math.min(fields.length / 5, 1000), truncated: fields.length / 5 > 1000, available: source.available, offset, limit, nextOffset: offset + limit < entries.length ? offset + limit : undefined, capturedAt: new Date().toISOString(), notice: t('git.reflog.notice') };
        if (Buffer.byteLength(JSON.stringify(page)) > 192 * 1024) throw new Error(t('git.reflog.pageTooLarge'));
        return page;
    }

    private async readReflog(repo: Repository, ref: string): Promise<{ raw: string; available: boolean }> {
        const exists = await this.git(repo.path, ['reflog', 'exists', ref], { allowed: [0, 1] });
        if (exists.code !== 0) return { raw: '', available: false };
        const result = await this.git(repo.path, ['--no-replace-objects', 'log', '--walk-reflogs', '--max-count=1001', '--no-abbrev', '--no-decorate', '--no-show-signature', '--no-notes', '--no-patch', '--date=iso-strict', '--format=tformat:%H%x00%gD%x00%gn%x00%ge%x00%gs', '-z', '--end-of-options', ref, '--']);
        return { raw: this.utf8(result.stdout), available: true };
    }

    private async branchAt(repo: Repository, request: OperationRequest): Promise<{ name: string; target: string }> {
        if (Object.keys(request).some(key => request[key as keyof OperationRequest] !== undefined && !['repo', 'version', 'action', 'branch', 'revision'].includes(key))) throw new Error(t('git.branches.createNoSwitchArgs'));
        const gitVersion = (await this.text(repo.path, ['--version'])).match(/^git version (\d+)\.(\d+)(?:\.|\s|$)/);
        if (!gitVersion || Number(gitVersion[1]) < 2 || (Number(gitVersion[1]) === 2 && Number(gitVersion[2]) < 54)) throw new Error(t('git.branches.needsGit254'));
        const name = await this.newBranchName(repo, request.branch), ref = 'refs/heads/' + name;
        if (repo.branch === name) throw new Error(t('git.branches.currentUnborn'));
        const worktrees = this.utf8((await this.git(repo.path, ['worktree', 'list', '--porcelain', '-z'])).stdout).split('\0');
        if (worktrees.includes('branch ' + ref)) throw new Error(t('git.branches.usedByWorktree'));
        const target = await this.revision(repo, request.revision || '', true);
        await this.text(repo.path, ['var', 'GIT_COMMITTER_IDENT']);
        return { name, target };
    }

    async details(id: string): Promise<RepoDetails> {
        const repo = await this.repo(id);
        const branches = await this.localBranches(repo);
        const remotes = (await this.text(repo.path, ['remote'])).split('\n').filter(Boolean);
        const remoteRefs = await this.text(repo.path, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/remotes/']);
        const remoteBranches: RemoteBranch[] = [];
        for (const line of remoteRefs.split('\n')) {
            const [ref = '', hash = '', symbolic] = line.split('\0');
            if (symbolic || !ref.startsWith('refs/remotes/') || !HASH.test(hash)) continue;
            const name = ref.slice('refs/remotes/'.length);
            const remote = [...remotes].sort((a, b) => b.length - a.length).find(r => name.startsWith(r + '/'));
            if (remote) remoteBranches.push({ ref, name, remote, branch: name.slice(remote.length + 1), sha: hash });
        }
        const tagRefs = await this.text(repo.path, ['for-each-ref', '--format=%(refname)', 'refs/tags/']);
        const tags = tagRefs.split('\n').filter(ref => ref.startsWith('refs/tags/')).map(ref => ({ ref, name: ref.slice(10) }));
        return { repo, branches, remotes, remoteBranches, stashes: await this.stashes(id), tags };
    }

    /**
     * 子模块等“Git 目录与工作区分离”的仓库（公共目录配置了 core.worktree）里，
     * for-each-ref 的 %(worktreepath) 对主工作区返回的是 Git 公共目录本身；换算回真实工作区，避免把当前分支误判为在其他工作目录使用。
     */
    private async mainWorktreeAlias(repo: Repository): Promise<{ gitDir: string; worktree: string } | undefined> {
        const common = await fs.realpath(path.resolve(repo.path, await this.text(repo.path, ['rev-parse', '--git-common-dir'])));
        const configured = await this.text(repo.path, ['config', '--file', path.join(common, 'config'), '--get', 'core.worktree'], [0, 1]);
        if (!configured) return undefined;
        const worktree = await fs.realpath(path.resolve(common, configured)).catch(() => path.resolve(common, configured));
        return { gitDir: common, worktree };
    }

    private async localBranches(repo: Repository): Promise<Branch[]> {
        const alias = await this.mainWorktreeAlias(repo);
        const worktreeOf = async (value: string | undefined): Promise<string | undefined> => {
            if (!value || !alias) return value || undefined;
            const real = await fs.realpath(value).catch(() => path.resolve(value));
            return real === alias.gitDir ? alias.worktree : value;
        };
        const raw = await this.git(repo.path, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(HEAD)%00%(upstream)%00%(worktreepath)%00%(symref)%00%(upstream:track,nobracket)%00', 'refs/heads/']);
        const config = (await this.branchConfiguration(repo)).split('\0').filter(Boolean).map(record => {
            const split = record.indexOf('\n');
            return { key: split < 0 ? record : record.slice(0, split), value: split < 0 ? undefined : record.slice(split + 1) };
        });
        // Worktree paths can contain newlines, so only the fixed NUL fields delimit records.
        const fields = raw.stdout.toString('utf8').split('\0'), branches: Branch[] = [];
        for (let i = 0; i + 6 < fields.length; i += 7) {
            const ref = (fields[i] || '').replace(/^\n/, ''), hash = fields[i + 1] || '', upstreamRef = fields[i + 3] || '';
            if (!ref.startsWith('refs/heads/') || !HASH.test(hash)) throw new Error(t('git.branches.cannotList'));
            if (fields[i + 5]) continue;
            const name = ref.slice(11), remotes = config.filter(entry => entry.key === `branch.${name}.remote`), merges = config.filter(entry => entry.key === `branch.${name}.merge`);
            const tracking: BranchTracking = { state: 'none', remote: remotes.length === 1 ? remotes[0]!.value : undefined, merge: merges.length === 1 ? merges[0]!.value : undefined };
            if (remotes.length || merges.length) {
                const track = fields[i + 6] || '';
                tracking.state = remotes.length !== 1 || merges.length !== 1 || !tracking.remote || !tracking.merge?.startsWith('refs/heads/') || !upstreamRef ? 'invalid' : track === 'gone' ? 'gone' : 'tracked';
                if (tracking.state === 'tracked') {
                    if (!/^(?:ahead \d+(?:, behind \d+)?|behind \d+)?$/.test(track)) tracking.state = 'invalid';
                    else { tracking.ahead = Number(/ahead (\d+)/.exec(track)?.[1] || 0); tracking.behind = Number(/behind (\d+)/.exec(track)?.[1] || 0); }
                }
            }
            branches.push({ name, sha: hash, current: fields[i + 2] === '*', upstream: upstreamRef.replace(/^refs\/(heads|remotes)\//, ''), upstreamRef: upstreamRef || undefined, worktree: await worktreeOf(fields[i + 4]), tracking });
        }
        return branches;
    }

    private async branchName(repo: Repository, name: string | undefined): Promise<string> {
        if (typeof name !== 'string' || !name || name === 'HEAD' || name.startsWith('-') || name.length > 200 || name.includes('\0')) throw new Error(t('git.branches.invalidName'));
        await this.git(repo.path, ['check-ref-format', `refs/heads/${name}`]);
        return name;
    }

    private async branchConfiguration(repo: Repository): Promise<string> {
        return (await this.git(repo.path, ['config', '--null', '--get-regexp', '^branch\\.'], { allowed: [0, 1] })).stdout.toString('utf8');
    }

    private async newBranchName(repo: Repository, name: string | undefined): Promise<string> {
        const valid = await this.branchName(repo, name);
        const symbolic = await this.git(repo.path, ['symbolic-ref', '--quiet', `refs/heads/${valid}`], { allowed: [0, 1] });
        if (symbolic.code === 0) throw new Error(t('git.branches.symbolicTarget'));
        const exists = await this.git(repo.path, ['show-ref', '--verify', '--quiet', `refs/heads/${valid}`], { allowed: [0, 1] });
        if (exists.code === 0) throw new Error(t('git.branches.exists'));
        const branches = await this.localBranches(repo);
        if (branches.some(branch => branch.name.startsWith(valid + '/') || valid.startsWith(branch.name + '/'))) throw new Error(t('git.branches.hierarchyConflict'));
        const config = await this.branchConfiguration(repo);
        if (config.split('\0').some(record => {
            const key = record.slice(0, record.indexOf('\n'));
            return key.slice(0, key.lastIndexOf('.')) === `branch.${valid}`;
        })) throw new Error(t('git.branches.configExists'));
        return valid;
    }

    private async branchManagement(repo: Repository, request: OperationRequest): Promise<{ source: Branch; state: string; upstreamSha?: string }> {
        const name = await this.branchName(repo, request.branch);
        const source = (await this.localBranches(repo)).find(branch => branch.name === name);
        if (!source || !HASH.test(request.revision || '') || source.sha !== request.revision) throw new Error(t('git.branches.sourceChanged'));
        if (source.current || source.worktree) throw new Error(t('git.branches.inUse', { path: source.worktree || repo.path }));
        const config = await this.branchConfiguration(repo);
        let upstreamSha: string | undefined;
        if (source.upstreamRef) {
            const upstream = await this.git(repo.path, ['rev-parse', '--verify', `${source.upstreamRef}^{commit}`], { allowed: [0, 128] });
            const hash = upstream.stdout.toString('utf8').trim();
            if (upstream.code === 0 && HASH.test(hash)) upstreamSha = hash;
        }
        if (request.action === 'renameBranch') {
            await this.newBranchName(repo, request.newBranch);
        } else if (request.action === 'deleteBranch') {
            if (!repo.branch || !repo.head) throw new Error(t('git.branches.switchToKeeper'));
            if ((await this.git(repo.path, ['merge-base', '--is-ancestor', source.sha, repo.head], { allowed: [0, 1] })).code !== 0) throw new Error(t('git.branches.notMergedCurrent'));
            const keys = config.split('\0').map(record => record.slice(0, record.indexOf('\n')));
            if (source.upstreamRef || keys.includes(`branch.${name}.merge`) || keys.includes(`branch.${name}.remote`)) {
                if (!source.upstreamRef) throw new Error(t('git.branches.upstreamUnparsable'));
                if (!upstreamSha) throw new Error(t('git.branches.upstreamMissing'));
                if ((await this.git(repo.path, ['merge-base', '--is-ancestor', source.sha, upstreamSha], { allowed: [0, 1] })).code !== 0) throw new Error(t('git.branches.notMergedUpstream'));
            }
        } else throw new Error(t('git.branches.unsupportedAction'));
        return { source, upstreamSha, state: sha(JSON.stringify({ source, config, upstreamSha })) };
    }

    private async upstreamConfiguration(repo: Repository, name: string): Promise<{ snapshot: string; remote?: string; merge?: string; entries: { key: string; value?: string }[] }> {
        const result = await this.git(repo.path, ['config', '--null', '--show-origin', '--show-scope', '--get-regexp', '^(branch\\.|remote\\.)'], { allowed: [0, 1] });
        const snapshot = this.utf8(result.stdout), fields = snapshot.split('\0');
        if (fields.pop() !== '' || fields.length % 3) throw new Error(t('git.upstream.cannotReadOrigin'));
        const configPath = path.resolve(repo.path, await this.text(repo.path, ['rev-parse', '--git-path', 'config']));
        if ((await fs.lstat(configPath)).isSymbolicLink()) throw new Error(t('git.upstream.configSymlink'));
        const directConfig = await fs.realpath(configPath), entries: { key: string; value?: string }[] = [];
        const remoteKey = `branch.${name}.remote`, mergeKey = `branch.${name}.merge`;
        for (let i = 0; i < fields.length; i += 3) {
            const scope = fields[i]!, origin = fields[i + 1]!, record = fields[i + 2]!, split = record.indexOf('\n');
            const key = split < 0 ? record : record.slice(0, split), value = split < 0 ? undefined : record.slice(split + 1);
            entries.push({ key, value });
            if (key === remoteKey || key === mergeKey) {
                if (scope !== 'local' || !origin.startsWith('file:') || await fs.realpath(path.resolve(repo.path, origin.slice(5))) !== directConfig) throw new Error(t('git.upstream.foreignScope'));
            }
        }
        const remotes = entries.filter(entry => entry.key === remoteKey), merges = entries.filter(entry => entry.key === mergeKey);
        if ((remotes.length || merges.length) && (remotes.length !== 1 || merges.length !== 1 || !remotes[0]!.value || !merges[0]!.value?.startsWith('refs/heads/'))) throw new Error(t('git.upstream.multiValued'));
        return { snapshot, entries, remote: remotes[0]?.value, merge: merges[0]?.value };
    }

    private async upstreamManagement(repo: Repository, request: OperationRequest): Promise<{ source: Branch; target?: RemoteBranch; previous: string; state: string }> {
        const name = await this.branchName(repo, request.branch), details = await this.details(repo.id);
        const source = details.branches.find(branch => branch.name === name);
        if (!source || !HASH.test(request.revision || '') || source.sha !== request.revision) throw new Error(t('git.upstream.localChanged'));
        if (source.worktree) {
            const real = (value: string) => fs.realpath(value).catch(() => path.resolve(value));
            if (await real(source.worktree) !== await real(repo.path)) throw new Error('该分支正在其他工作目录使用，请在对应工作目录管理上游：' + source.worktree);
        }
        const config = await this.upstreamConfiguration(repo, name);
        const previousSha = source.upstreamRef ? await this.text(repo.path, ['rev-parse', '--verify', `${source.upstreamRef}^{commit}`], [0, 128]) : '';
        let target: RemoteBranch | undefined;
        if (request.action === 'setUpstream') {
            target = details.remoteBranches.find(branch => branch.ref === request.remoteBranch);
            if (!target || !HASH.test(request.upstreamRevision || '') || target.sha !== request.upstreamRevision) throw new Error(t('git.upstream.trackingChanged'));
            const matches: string[] = [];
            for (const remote of details.remotes) {
                const fetch = config.entries.filter(entry => entry.key === `remote.${remote}.fetch`);
                const standard = `refs/heads/*:refs/remotes/${remote}/*`;
                if (fetch.length !== 1 || (fetch[0]!.value !== standard && fetch[0]!.value !== '+' + standard)) throw new Error(t('git.upstream.nonStandardFetch'));
                if (target.ref.startsWith(`refs/remotes/${remote}/`)) matches.push(remote);
            }
            if (matches.length !== 1 || matches[0] !== target.remote) throw new Error(t('git.upstream.ambiguousRemote'));
            if (config.remote === target.remote && config.merge === 'refs/heads/' + target.branch) throw new Error(t('git.upstream.alreadyTracking'));
        } else if (request.action === 'unsetUpstream') {
            if (!config.remote || !config.merge) throw new Error(t('git.upstream.notSet'));
        } else throw new Error(t('git.upstream.unsupportedAction'));
        return { source, target, previous: config.remote ? `${config.remote} · ${config.merge}${previousSha ? ' · ' + previousSha : t('git.upstream.localRefUnavailable')}` : t('panel.upstream.unset'), state: sha(JSON.stringify({ source, target, previousSha, config: config.snapshot })) };
    }

    async stashes(id: string): Promise<Stash[]> {
        const repo = await this.repo(id);
        const raw = await this.text(repo.path, ['stash', 'list', '--max-count=200', '--format=%H%x00%aI%x00%gs%x00']);
        const fields = raw.split('\0'), result: Stash[] = [];
        for (let i = 0; i + 2 < fields.length; i += 3) {
            const hash = (fields[i] || '').trim();
            if (!HASH.test(hash)) throw new Error(t('git.stash.cannotParse'));
            result.push({ ref: `stash@{${result.length}}`, sha: hash, date: fields[i + 1] || '', subject: fields[i + 2] || '' });
        }
        return result;
    }

    async stashFiles(id: string, revision: string): Promise<ChangedFile[]> {
        const repo = await this.repo(id), rev = await this.revision(repo, revision);
        if (!(await this.stashes(id)).some(s => s.sha === rev)) throw new Error(t('git.stash.changed'));
        const result: ChangedFile[] = [];
        for (const part of ['tracked', 'index'] as const) {
            const fields = (await this.git(repo.path, ['diff', '--raw', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', rev + '^1', part === 'index' ? rev + '^2' : rev, '--'])).stdout.toString('utf8').split('\0');
            for (let i = 0; i + 1 < fields.length; i += 2) {
                const meta = (fields[i] || '').split(' '), name = fields[i + 1];
                if (!name) continue;
                result.push({ path: name, index: meta[4] || 'M', worktree: ' ', conflict: false, submodule: meta[0] === ':160000' || meta[1] === '160000', stashPart: part });
            }
        }
        const untracked = await this.text(repo.path, ['rev-parse', '--verify', rev + '^3'], [0, 128]);
        if (!untracked) return result;
        const names = (await this.git(repo.path, ['ls-tree', '-r', '--name-only', '-z', untracked])).stdout.toString('utf8').split('\0').filter(Boolean);
        return [...result, ...names.map(name => ({ path: name, index: 'A', worktree: ' ', conflict: false, submodule: false, stashPart: 'untracked' as const }))];
    }

    async history(id: string, skip = 0): Promise<Commit[]> {
        const repo = await this.repo(id);
        if (!repo.head) return [];
        if (!Number.isInteger(skip) || skip < 0 || skip > 100000) throw new Error(t('git.history.invalidPage'));
        const raw = await this.text(repo.path, ['--no-replace-objects', 'log', '--topo-order', '--date=iso-strict', '--max-count=60', `--skip=${skip}`, '--format=%H%x00%h%x00%an%x00%aI%x00%s%x00%D%x00%P%x00', 'HEAD']);
        return this.parseCommits(raw);
    }

    private parseCommits(raw: string): Commit[] {
        const fields = raw.split('\0'), commits: Commit[] = [];
        for (let i = 0; i + 6 < fields.length; i += 7) commits.push({ sha: (fields[i] || '').trim(), short: fields[i + 1] || '', author: fields[i + 2] || '', date: fields[i + 3] || '', subject: fields[i + 4] || '', refs: fields[i + 5] || '', parents: (fields[i + 6] || '').split(' ').filter(Boolean) });
        return commits;
    }

    private async syncReferences(repo: Repository): Promise<{ values: SyncReferences; stamp: string }> {
        const config = (await this.git(repo.path, ['config', '--null', '--list'])).stdout;
        const ref = await this.text(repo.path, ['symbolic-ref', '--quiet', 'HEAD'], [0, 1]);
        const head = await this.text(repo.path, ['--no-replace-objects', 'rev-parse', '--verify', 'HEAD^{commit}'], [0, 128]);
        const values: SyncReferences = { state: 'unborn', branch: ref.startsWith('refs/heads/') ? ref.slice(11) : '', head, upstreamRef: '', upstreamHead: '' };
        if (head) {
            if (!HASH.test(head)) throw new Error(t('git.cannotReadHead'));
            if (!values.branch) values.state = 'detached';
            else {
                const branch = (await this.localBranches(repo)).find(value => value.name === values.branch);
                if (!branch || !branch.current || branch.sha !== head) throw new Error(t('git.sync.branchChanged'));
                values.remote = branch.tracking?.remote;
                values.upstreamRef = branch.upstreamRef || '';
                values.state = branch.tracking?.state === 'none' ? 'no-upstream' : branch.tracking?.state === 'gone' ? 'gone' : 'invalid';
                if (branch.tracking?.state === 'tracked' && /^refs\/(heads|remotes)\//.test(values.upstreamRef)) {
                    const raw = await this.text(repo.path, ['--no-replace-objects', 'for-each-ref', '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)', values.upstreamRef]);
                    const records = raw.split('\n').filter(Boolean).map(record => record.split('\0')).filter(fields => fields[0] === values.upstreamRef);
                    if (!records.length) values.state = 'gone';
                    else if (records.length === 1 && records[0]![2] === 'commit' && !records[0]![3] && HASH.test(records[0]![1]!)) {
                        values.state = 'ready'; values.upstreamHead = records[0]![1]!;
                    }
                }
            }
        }
        return { values, stamp: sha(JSON.stringify(values) + sha(config)) };
    }

    async syncPage(id: string, query: SyncQuery): Promise<SyncPage> {
        if (!query || query.kind !== 'sync' || (query.direction !== undefined && !['outgoing', 'incoming'].includes(query.direction))) throw new Error(t('git.sync.invalidDirection'));
        const direction = query.direction || 'outgoing', start = query.start === undefined ? 0 : query.start;
        if (!Number.isSafeInteger(start) || start < 0 || start % 60 !== 0 || (start > 0 && !query.snapshot)) throw new Error(t('git.sync.invalidStart'));
        if (query.snapshot !== undefined && (typeof query.snapshot !== 'string' || !query.snapshot)) throw new Error(t('git.sync.invalidSnapshot'));
        const repo = await this.repo(id, !query.snapshot), boundary = await this.inspectionBoundary(repo);
        let session: SyncSession, sourceStamp = '';
        if (query.snapshot) {
            const saved = this.syncSessions.get(query.snapshot);
            if (!saved || saved.root !== repo.path || saved.expires < Date.now()) throw new Error(t('git.sync.snapshotExpired'));
            if (saved.boundary !== boundary.boundary) throw new Error(t('git.sync.shallowChanged'));
            session = saved;
        } else {
            const source = await this.syncReferences(repo); sourceStamp = source.stamp;
            const metadata: SyncSession['metadata'] = { ...source.values, snapshot: randomUUID(), shallow: boundary.shallow, capturedAt: new Date().toISOString(), fetchedAt: this.fetchedAt[id], notice: '' };
            const notes = [t('git.sync.noteScope')];
            if (metadata.remote === '.') notes.push(t('git.sync.noteLocalUpstream'));
            else notes.push('服务器可能已有新提交；如需更新缓存，请先点击顶部“刷新”，再重新读取概览。');
            if (metadata.state === 'ready') {
                const counts = (await this.text(repo.path, ['--no-replace-objects', 'rev-list', '--left-right', '--count', metadata.head + '...' + metadata.upstreamHead, '--'])).split(/\s+/).map(Number);
                if (counts.length !== 2 || counts.some(value => !Number.isSafeInteger(value) || value < 0)) throw new Error(t('git.sync.cannotCount'));
                metadata.ahead = counts[0]!; metadata.behind = counts[1]!;
                if (metadata.head === metadata.upstreamHead) metadata.relation = 'equal';
                else if (boundary.shallow) metadata.relation = 'unknown';
                else {
                    const common = await this.git(repo.path, ['--no-replace-objects', 'merge-base', metadata.head, metadata.upstreamHead], { allowed: [0, 1] });
                    if (common.code === 1) metadata.relation = 'unrelated';
                    else {
                        if (!HASH.test(common.stdout.toString('utf8').trim())) throw new Error(t('git.sync.cannotParseBase'));
                        metadata.relation = metadata.ahead && metadata.behind ? 'diverged' : metadata.ahead ? 'ahead' : metadata.behind ? 'behind' : 'equal';
                    }
                }
                if (metadata.relation === 'diverged') notes.push(t('git.sync.diverged'));
                if (metadata.relation === 'unrelated') notes.push(t('git.sync.noCommonAncestor'));
            } else {
                const reasons = { unborn: t('git.sync.reasonUnborn'), detached: t('git.sync.reasonDetached'), 'no-upstream': t('git.sync.reasonNoUpstream'), gone: t('git.sync.reasonGone'), invalid: t('git.sync.reasonInvalid') };
                notes.push(reasons[metadata.state]);
            }
            if (boundary.shallow) notes.push(t('git.sync.shallowNote'));
            metadata.notice = notes.join('\n');
            session = { root: repo.path, expires: Date.now() + 30 * 60 * 1000, boundary: boundary.boundary, metadata };
        }
        const metadata = session.metadata, count = direction === 'outgoing' ? metadata.ahead : metadata.behind;
        if (start > (count || 0)) throw new Error(t('git.sync.startOutOfRange'));
        let commits: Commit[] = [], nextStart: number | undefined;
        if (metadata.state === 'ready') {
            const tip = direction === 'outgoing' ? metadata.head : metadata.upstreamHead, excluded = direction === 'outgoing' ? metadata.upstreamHead : metadata.head;
            const raw = this.utf8((await this.git(repo.path, ['--no-replace-objects', '-c', 'log.follow=false', 'log', '--topo-order', '--encoding=UTF-8', '--no-use-mailmap', '--no-patch', '--no-decorate', '--no-show-signature', '--no-notes', '--no-color', '--max-count=61', '--skip=' + start, '--format=%H%x00%h%x00%an%x00%aI%x00%s%x00%x00%P%x00', tip, '^' + excluded, '--'])).stdout);
            const fields = raw.split('\0');
            if (raw && (fields.length % 7 !== 1 || !/^\n?$/.test(fields[fields.length - 1]!))) throw new Error(t('git.sync.cannotParseList'));
            const all = this.parseCommits(raw);
            if (all.length > 61 || all.some(commit => !HASH.test(commit.sha) || commit.parents.some(parent => !HASH.test(parent)))) throw new Error(t('git.sync.invalidObject'));
            if (Math.min(61, count! - start) !== all.length) throw new Error(t('git.sync.countMismatch'));
            commits = all.slice(0, 60);
            if (all.length > 60) nextStart = start + commits.length;
        }
        if (!query.snapshot && (await this.syncReferences(repo)).stamp !== sourceStamp) throw new Error(t('git.sync.stateChanged'));
        if ((await this.inspectionBoundary(repo)).boundary !== session.boundary) throw new Error(t('git.sync.shallowChangedWhileReading'));
        if (!query.snapshot) {
            for (const [key, value] of this.syncSessions) if (value.expires < Date.now()) this.syncSessions.delete(key);
            while (this.syncSessions.size >= 32) this.syncSessions.delete(this.syncSessions.keys().next().value!);
            this.syncSessions.set(metadata.snapshot, session);
        }
        return { ...metadata, direction, start, nextStart, commits };
    }

    async historyPage(id: string, query: HistoryQuery): Promise<HistoryPage> {
        if (!query || !['current', 'all'].includes(query.scope)) throw new Error(t('git.history.invalidScope'));
        const repo = await this.repo(id, !query.cursor);
        let search: HistorySearch | undefined;
        if (query.search !== undefined) {
            if (!query.search || !['message', 'author'].includes(query.search.field) || typeof query.search.text !== 'string' || query.search.text.length > 500 || /[\0\r\n]/.test(query.search.text)) throw new Error(t('git.history.searchText'));
            const text = query.search.text.trim();
            if (text) search = { field: query.search.field, text };
        }
        if (query.path !== undefined && (typeof query.path !== 'string' || query.path.length > 4096)) throw new Error(t('git.history.pathRelative'));
        const historyPath = query.path || undefined;
        if (historyPath) this.safePath(repo, historyPath);
        const filters = JSON.stringify({ search, path: historyPath }), filtered = !!(search || historyPath);
        const shallowPath = await this.text(repo.path, ['rev-parse', '--git-path', 'shallow']);
        const shallow = await fs.readFile(path.resolve(repo.path, shallowPath), 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
        let session: HistorySession;
        if (query.cursor) {
            const saved = this.histories.get(query.cursor);
            if (!saved || saved.expires < Date.now() || saved.root !== repo.path || saved.scope !== query.scope || saved.filters !== filters) throw new Error(t('git.history.pagingExpired'));
            if (shallow !== saved.shallow) throw new Error(t('git.history.shallowChanged'));
            session = saved;
        } else {
            const raw = await this.text(repo.path, ['--no-replace-objects', 'for-each-ref', '--format=%(refname)%00%(objectname)%00%(*objectname)%00%(objecttype)%00%(*objecttype)', 'refs/heads/', 'refs/remotes/', 'refs/tags/']);
            const labels: Record<string, string[]> = {}, tips = new Set<string>();
            for (const record of raw.split('\n').filter(Boolean)) {
                const [name = '', object = '', peeled = '', type = '', peeledType = ''] = record.split('\0');
                let tip = type === 'commit' ? object : peeledType === 'commit' ? peeled : '';
                if (!tip && type === 'tag') {
                    const result = await this.git(repo.path, ['--no-replace-objects', 'rev-parse', '--verify', `${name}^{commit}`], { allowed: [0, 128] });
                    if (result.code === 0) tip = result.stdout.toString('utf8').trim();
                }
                if (!HASH.test(tip)) continue;
                const label = name.startsWith('refs/tags/') ? 'tag: ' + name.slice(10) : name.replace(/^refs\/(heads|remotes)\//, '');
                (labels[tip] ||= []).push(label); tips.add(tip);
            }
            if (repo.head) { (labels[repo.head] ||= []).unshift(repo.branch ? 'HEAD → ' + repo.branch : 'HEAD'); tips.add(repo.head); }
            session = { root: repo.path, scope: query.scope, tips: query.scope === 'current' ? (repo.head ? [repo.head] : []) : [...tips].sort(), labels, skip: 0, expires: Date.now() + 30 * 60 * 1000, shallow, filters, search, path: historyPath };
        }
        const metadata = { scope: query.scope, tipCount: session.tips.length, shallow: !!shallow, filtered, search: session.search ? { ...session.search } : undefined, path: session.path };
        if (!session.tips.length) return { commits: [], ...metadata };
        const args = ['--no-replace-objects', '-c', 'log.follow=false', 'log', '--topo-order', '--no-decorate', '--no-show-signature', '--no-notes', '--no-color', '--max-count=61', `--skip=${session.skip}`, '--format=%H%x00%h%x00%an%x00%aI%x00%s%x00%x00%P%x00'];
        if (session.search) args.push('--fixed-strings', '--regexp-ignore-case', `${session.search.field === 'author' ? '--author' : '--grep'}=${session.search.text}`);
        if (session.path) args.push('--full-history');
        args.push('--stdin', '--', ...(session.path ? [session.path] : []));
        const result = await this.git(repo.path, args, { input: session.tips.join('\n') + '\n' });
        const all = this.parseCommits(result.stdout.toString('utf8'));
        const boundaries = new Set(shallow.trim().split('\n'));
        const commits = all.slice(0, 60).map(commit => ({ ...commit, refs: (session.labels[commit.sha] || []).join(', '), boundary: boundaries.has(commit.sha) }));
        let cursor: string | undefined;
        if (all.length > 60) {
            cursor = randomUUID();
            for (const [key, value] of this.histories) if (value.expires < Date.now()) this.histories.delete(key);
            while (this.histories.size >= 32) this.histories.delete(this.histories.keys().next().value!);
            this.histories.set(cursor, { ...session, skip: session.skip + commits.length });
        }
        return { commits, cursor, ...metadata };
    }

    private async comparisonRevision(repo: Repository, value: string): Promise<string> {
        if (typeof value !== 'string' || !value || value.length > 1024 || /[\0\r\n]/.test(value)) throw new Error(t('git.compare.chooseRevision'));
        if (/^refs\/(heads|remotes|tags)\//.test(value)) await this.git(repo.path, ['check-ref-format', value]);
        else if (value !== 'HEAD' && !/^[a-fA-F0-9]{7,64}$/.test(value)) throw new Error(t('git.compare.baseFormat'));
        const ref = /^[a-fA-F0-9]{7,64}$/.test(value) ? value.toLowerCase() : value;
        const result = await this.git(repo.path, ['--no-replace-objects', 'rev-parse', '--verify', `${ref}^{commit}`], { allowed: [0, 128] });
        const revision = result.stdout.toString('utf8').trim();
        if (result.code !== 0 || !HASH.test(revision)) throw new Error(t('git.compare.ambiguousCommit', { value }));
        return revision;
    }

    private async treeChanges(repo: Repository, before: string, after: string): Promise<TreeChange[]> {
        const raw = await this.git(repo.path, ['--no-replace-objects', 'diff', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-relative', '--ignore-submodules=none', '-z', before, after, '--']);
        const fields = raw.stdout.toString('utf8').split('\0'), result: TreeChange[] = [];
        for (let i = 0; i + 1 < fields.length; i += 2) {
            const match = /^:(\d{6}) (\d{6}) ([a-f0-9]{40,64}) ([a-f0-9]{40,64}) ([A-Z])(?:\d+)?$/.exec(fields[i] || ''), name = fields[i + 1];
            if (!match || !name) throw new Error(t('git.compare.cannotParseDiff'));
            this.safePath(repo, name);
            result.push({ path: name, index: match[5]!, worktree: ' ', conflict: false, submodule: match[1] === '160000' || match[2] === '160000', beforeMode: match[1]!, afterMode: match[2]!, beforeObject: match[3]!, afterObject: match[4]! });
        }
        return result;
    }

    async compare(id: string, query: CompareQuery): Promise<Comparison> {
        if (!query || !['direct', 'merge-base'].includes(query.mode)) throw new Error(t('git.compare.chooseMode'));
        const repo = await this.repo(id);
        // Resolve user references once; all subsequent reads use these immutable object IDs.
        const base = await this.comparisonRevision(repo, query.base), target = query.base === query.target ? base : await this.comparisonRevision(repo, query.target);
        let effectiveBase = base;
        if (query.mode === 'merge-base') {
            const result = await this.git(repo.path, ['--no-replace-objects', 'merge-base', '--all', base, target], { allowed: [0, 1] });
            const ancestors = result.stdout.toString('utf8').trim().split('\n').filter(Boolean);
            if (result.code === 1 || !ancestors.length) throw new Error(t('git.compare.noMergeBase'));
            if (ancestors.length !== 1 || !HASH.test(ancestors[0]!)) throw new Error(t('git.compare.multipleMergeBases'));
            effectiveBase = ancestors[0]!;
        }
        const counts = (await this.text(repo.path, ['--no-replace-objects', 'rev-list', '--left-right', '--count', `${base}...${target}`])).split(/\s+/).map(Number);
        if (counts.length !== 2 || counts.some(count => !Number.isSafeInteger(count) || count < 0)) throw new Error(t('git.compare.cannotCountUnique'));
        const files = await this.treeChanges(repo, effectiveBase, target);
        const shallow = await this.text(repo.path, ['rev-parse', '--is-shallow-repository']);
        return { base, target, baseLabel: query.base, targetLabel: query.target, effectiveBase, mode: query.mode, files, leftOnly: counts[0]!, rightOnly: counts[1]!, shallow: shallow === 'true' };
    }

    private async comparisonDiff(repo: Repository, request: DiffRequest): Promise<FileDiff> {
        const base = await this.revision(repo, request.baseRevision || '', true), target = await this.revision(repo, request.revision || '', true);
        this.safePath(repo, request.path);
        const file = (await this.treeChanges(repo, base, target)).find(f => f.path === request.path);
        if (!file) throw new Error(t('git.compare.fileNotInDiff'));
        const side = async (revision: string, mode: string, object: string): Promise<FileContent> => {
            if (mode === '160000') return { notice: '子模块提交指针：' + object + '\n请进入该子模块查看对应提交的内容。' };
            if (mode === '000000') return { text: '' };
            const size = Number(await this.text(repo.path, ['--no-replace-objects', 'cat-file', '-s', object]));
            if (!Number.isSafeInteger(size) || size < 0) throw new Error(t('git.compare.cannotReadSize'));
            if (size > CONTENT_LIMIT) return { notice: t('git.compare.sideTooLarge', { size }) };
            const buffer = (await this.git(repo.path, ['--no-replace-objects', 'cat-file', 'blob', object])).stdout;
            const content = mode === '120000' ? { text: buffer.toString('utf8') } : await this.content(repo, request.path, buffer);
            if (content.lfs && content.notice) return { ...content, notice: `${content.notice.replace('选择“获取 LFS”后重试。', '请在对应分支或历史提交中获取 LFS 后重新对比。')}\n此端对应提交：${revision}；对比仅预览本地已有对象。` };
            return content;
        };
        const left = await side(base, file.beforeMode, file.beforeObject), right = await side(target, file.afterMode, file.afterObject);
        let summary = `${base.slice(0, 12)} → ${target.slice(0, 12)}`;
        if (file.beforeMode !== file.afterMode) summary += t('git.compare.modeChange', { beforeMode: file.beforeMode, afterMode: file.afterMode });
        if (file.beforeMode === '120000' || file.afterMode === '120000') summary += t('git.history.symlinkNote');
        return this.renderFileDiff(repo, request.path, left, right, summary);
    }

    private async revision(repo: Repository, revision: string, originalObjects = false): Promise<string> {
        if (!HASH.test(revision)) throw new Error(t('git.commit.needFullHash'));
        const resolved = await this.text(repo.path, [...(originalObjects ? ['--no-replace-objects'] : []), 'rev-parse', '--verify', `${revision}^{commit}`]);
        if (!HASH.test(resolved) || resolved !== revision) throw new Error(t('git.commit.notFound'));
        return resolved;
    }

    private utf8(buffer: Buffer): string {
        const value = buffer.toString('utf8');
        if (!Buffer.from(value, 'utf8').equals(buffer)) throw new Error(t('git.commit.notUtf8'));
        return value;
    }

    private async originalParents(repo: Repository, revision: string): Promise<string[]> {
        const raw = (await this.git(repo.path, ['--no-replace-objects', 'cat-file', 'commit', revision])).stdout;
        const separator = raw.indexOf('\n\n');
        if (separator < 0) throw new Error(t('git.commit.cannotParseHeader'));
        const parents = raw.subarray(0, separator).toString('utf8').split('\n').filter(line => line.startsWith('parent ')).map(line => line.slice(7));
        if (parents.some(parent => !HASH.test(parent))) throw new Error(t('git.commit.invalidParent'));
        return parents;
    }

    private async inspectionBoundary(repo: Repository): Promise<{ boundary: string; shallow: boolean }> {
        const shallowPath = await this.text(repo.path, ['rev-parse', '--git-path', 'shallow']);
        const graftPath = await this.text(repo.path, ['rev-parse', '--git-path', 'info/grafts']);
        const read = (name: string) => fs.readFile(path.resolve(repo.path, name)).catch(e => { if (e.code === 'ENOENT') return Buffer.alloc(0); throw e; });
        const shallow = await read(shallowPath), grafts = await read(graftPath);
        if (grafts.toString('utf8').trim()) throw new Error(t('git.commit.grafts'));
        return { boundary: sha(shallow), shallow: !!shallow.length };
    }

    async commitDetails(id: string, revision: string): Promise<CommitDetails> {
        const repo = await this.repo(id), rev = await this.revision(repo, revision, true);
        const { shallow } = await this.inspectionBoundary(repo);
        const result = await this.git(repo.path, ['--no-replace-objects', 'show', '-s', '--no-notes', '--no-show-signature', '--no-decorate', '--no-color', '--no-use-mailmap', '--encoding=UTF-8', '--format=format:%H%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%s%x00%B', rev, '--']);
        const fields = this.utf8(result.stdout).split('\0');
        if (fields.length !== 9 || fields[0] !== rev) throw new Error(t('git.commit.cannotParseDetails'));
        // Pretty-format parents can be shortened at a shallow boundary; preserve the object's recorded parents.
        const parents = await this.originalParents(repo, rev);
        return { sha: rev, author: { name: fields[1]!, email: fields[2]!, date: fields[3]! }, committer: { name: fields[4]!, email: fields[5]!, date: fields[6]! }, subject: fields[7]!, message: fields[8]!, parents, shallow };
    }

    async blame(id: string, query: BlameQuery): Promise<FileBlame> {
        if (!query || typeof query.path !== 'string' || query.path.length > 4096 || (query.boundary !== undefined && typeof query.boundary !== 'string')) throw new Error(t('git.blame.invalidQuery'));
        const start = query.start === undefined ? 1 : query.start;
        if (!Number.isSafeInteger(start) || start < 1 || start > 15000) throw new Error(t('git.blame.startRange'));
        const repo = await this.repo(id), revision = await this.revision(repo, query.revision, true);
        this.safePath(repo, query.path);
        const boundary = await this.inspectionBoundary(repo);
        if (query.boundary !== undefined && query.boundary !== boundary.boundary) throw new Error(t('git.blame.shallowChanged'));
        const result: FileBlame = { revision, path: query.path, start, totalLines: 0, lines: [], ...boundary };
        const notice = (message: string): FileBlame => ({ ...result, notice: message });
        const tree = await this.git(repo.path, ['--no-replace-objects', 'ls-tree', '--full-tree', '-z', revision, '--', query.path]);
        const entries = this.utf8(tree.stdout).split('\0').filter(Boolean);
        const entry = entries.length === 1 && /^(\d{6}) (blob|tree|commit) ([a-f0-9]{40,64})\t([\s\S]+)$/.exec(entries[0]!);
        if (!entry || entry[4] !== query.path) return notice(t('git.blame.notInCommit'));
        if (entry[1] === '160000') return notice(t('git.blame.submodule'));
        if (entry[1] === '120000') return notice(t('git.blame.symlink'));
        if (!['100644', '100755'].includes(entry[1]!) || entry[2] !== 'blob') return notice(t('git.blame.regularOnly'));
        const object = entry[3]!;
        const size = Number(await this.text(repo.path, ['--no-replace-objects', 'cat-file', '-s', object]));
        if (!Number.isSafeInteger(size) || size < 0) throw new Error(t('git.blame.cannotReadSize'));
        if (size > CONTENT_LIMIT) return notice(t('git.blame.tooLarge'));
        const buffer = (await this.git(repo.path, ['--no-replace-objects', 'cat-file', 'blob', object])).stdout;
        if (/^version https:\/\/git-lfs.github.com\/spec\/v1\r?\n/.test(buffer.toString('utf8'))) return notice(t('git.blame.lfs'));
        if (buffer.includes(0) || /\.(png|jpe?g|webp|gif)$/i.test(query.path)) return notice(t('git.blame.binary'));
        const content = buffer.toString('utf8');
        if (!Buffer.from(content, 'utf8').equals(buffer)) return notice(t('git.blame.notUtf8'));
        if (!buffer.length) return notice(t('git.blame.empty'));
        const contents = content.split('\n');
        if (contents[contents.length - 1] === '') contents.pop();
        result.totalLines = contents.length;
        if (result.totalLines > 15000) return notice(t('git.blame.tooManyLines'));
        if (start > result.totalLines) throw new Error(t('git.blame.startOutOfRange'));
        const end = Math.min(start + 199, result.totalLines);
        let raw: CommandResult;
        try {
            raw = await this.git(repo.path, ['--no-replace-objects', '-c', 'blame.blankBoundary=false', '-c', 'blame.showRoot=false', '-c', 'diff.indentHeuristic=false', 'blame', '--line-porcelain', '--encoding=UTF-8', '--no-textconv', '--no-ignore-revs-file', '-L', `${start},${end}`, revision, '--', query.path]);
        } catch (error) { throw new Error('Git 逐行追溯未完成：' + message(error)); }
        const lines = parseBlame(this.utf8(raw.stdout));
        if (lines.length !== end - start + 1 || lines.some((line, index) => line.line !== start + index || line.text !== contents[line.line - 1])) throw new Error(t('git.blame.contentMismatch'));
        // Blame always reads the working tree's mailmap. Fetch raw author metadata to keep this snapshot independent of it.
        const revisions = [...new Set(lines.map(line => line.sha))];
        const authors = await this.git(repo.path, ['--no-replace-objects', 'log', '--no-walk=unsorted', '--no-show-signature', '--no-notes', '--no-decorate', '--no-color', '--no-use-mailmap', '--encoding=UTF-8', '--format=%H%x00%an%x00%ae%x00%aI%x00%s%x00', '--stdin'], { input: revisions.join('\n') + '\n' });
        const fields = this.utf8(authors.stdout).split('\0'), people = new Map<string, { author: string; email: string; date: string; summary: string }>();
        for (let i = 0; i + 4 < fields.length; i += 5) {
            const hash = (fields[i] || '').replace(/^\n/, '');
            if (!HASH.test(hash) || !revisions.includes(hash)) throw new Error(t('git.blame.authorUnparsable'));
            people.set(hash, { author: fields[i + 1]!, email: fields[i + 2]!, date: fields[i + 3]!, summary: fields[i + 4]! });
        }
        result.lines = lines.map(line => {
            const person = people.get(line.sha);
            if (!person) throw new Error(t('git.blame.commitIncomplete'));
            this.safePath(repo, line.originalPath);
            return { ...line, ...person };
        });
        if ((await this.inspectionBoundary(repo)).boundary !== boundary.boundary) throw new Error(t('git.blame.shallowChangedWhileReading'));
        if (end < result.totalLines) result.nextStart = end + 1;
        return result;
    }

    async commitFiles(id: string, revision: string): Promise<ChangedFile[]> {
        const repo = await this.repo(id), rev = await this.revision(repo, revision, true);
        return (await this.commitChanges(repo, rev)).files;
    }

    private async commitChanges(repo: Repository, rev: string): Promise<{ parent: string; files: ChangedFile[] }> {
        const parent = await this.text(repo.path, ['--no-replace-objects', 'rev-parse', '--verify', rev + '^'], [0, 128]);
        if (!parent && (await this.originalParents(repo, rev)).length) throw new Error(t('git.blame.firstParentUnavailable'));
        const args = parent ? ['diff', '--name-status', '--no-renames', '-z', parent, rev] : ['diff-tree', '--root', '--no-commit-id', '--name-status', '--no-renames', '-z', '-r', rev];
        const fields = (await this.git(repo.path, ['--no-replace-objects', ...args])).stdout.toString('utf8').split('\0');
        const result: ChangedFile[] = [];
        for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i + 1]) result.push({ path: fields[i + 1]!, index: fields[i] || 'M', worktree: ' ', conflict: false, submodule: false });
        return { parent, files: result };
    }

    private safePath(repo: Repository, name: string): string {
        if (!name || name.includes('\0') || name.split(/[\\/]/).includes('.git') || path.isAbsolute(name)) throw new Error(t('git.invalidFilePath'));
        const absolute = path.resolve(repo.path, name);
        if (!inside(repo.path, absolute) || absolute === repo.path) throw new Error(t('git.fileOutsideRepo'));
        return absolute;
    }

    private async disk(repo: Repository, name: string): Promise<Buffer> {
        const absolute = this.safePath(repo, name);
        const parent = await fs.realpath(path.dirname(absolute)).catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
        if (!parent) return Buffer.alloc(0);
        if (!inside(repo.path, parent)) throw new Error(t('git.fileSymlinkOutside'));
        const stat = await fs.lstat(absolute).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
        if (!stat) return Buffer.alloc(0);
        if (stat.isSymbolicLink()) return Buffer.from(await fs.readlink(absolute));
        if (!stat.isFile()) return Buffer.from(t('git.placeholderDirectory'));
        if (stat.size > CONTENT_LIMIT) return Buffer.from(t('git.placeholderTooLarge', { size: stat.size }));
        return fs.readFile(absolute);
    }

    private async blob(repo: Repository, ref: string, name: string, originalObjects = false, presence?: { exists: boolean }): Promise<Buffer> {
        this.safePath(repo, name);
        const spec = `${ref}:${name}`;
        const options = originalObjects ? ['--no-replace-objects'] : [];
        const stat = await this.git(repo.path, [...options, 'cat-file', '-s', spec], { allowed: [0, 128] });
        if (presence) presence.exists = stat.code === 0;
        if (stat.code !== 0) return Buffer.alloc(0);
        if (Number(stat.stdout.toString()) > CONTENT_LIMIT) return Buffer.from(t('git.placeholderTooLargeShort'));
        return (await this.git(repo.path, [...options, 'show', spec])).stdout;
    }

    private async content(repo: Repository, name: string, buffer: Buffer, strictUtf8 = false, lfsEnvironment?: () => Promise<string>): Promise<FileContent> {
        let lfs = false;
        const pointer = /^version https:\/\/git-lfs.github.com\/spec\/v1\r?\noid sha256:([a-f0-9]{64})\r?\nsize (\d+)\s*$/.exec(buffer.toString('utf8'));
        if (pointer?.[1]) {
            lfs = true;
            if (Number(pointer[2]) > CONTENT_LIMIT) return { lfs, notice: t('git.lfsTooLarge') };
            const env = await (lfsEnvironment ? lfsEnvironment() : this.text(repo.path, ['lfs', 'env']));
            const dir = /^LocalMediaDir=(.+)$/m.exec(env)?.[1];
            if (!dir) throw new Error(t('git.lfsNoMediaDir'));
            const oid = pointer[1];
            const object = path.join(dir, oid.slice(0, 2), oid.slice(2, 4), oid);
            const stat = await fs.stat(object).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
            if (stat && stat.size > CONTENT_LIMIT) return { lfs, notice: t('git.lfsLocalTooLarge') };
            const actual = stat ? await fs.readFile(object) : null;
            if (!actual) return { lfs, notice: t('git.lfsNotDownloaded') };
            if (sha(actual) !== oid) throw new Error(t('git.lfsChecksumFailed'));
            buffer = actual;
        }
        const ext = path.extname(name).toLowerCase();
        const mime: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
        if (buffer.length && mime[ext]) return { lfs, image: `data:${mime[ext]};base64,${buffer.toString('base64')}` };
        if (buffer.includes(0)) return { lfs, notice: t('git.binaryFile', { size: buffer.length }) };
        const text = buffer.toString('utf8');
        if (strictUtf8 && !Buffer.from(text).equals(buffer)) return { lfs, notice: t('git.historyFileNotUtf8') };
        return { lfs, text };
    }

    private conflictContent(name: string, buffer: Buffer): FileContent {
        if (buffer.length > CONTENT_LIMIT) return { notice: t('git.conflict.tooLarge') };
        if (/^version https:\/\/git-lfs.github.com\/spec\/v1(?:\r?\n|$)/.test(buffer.toString('utf8'))) return { lfs: true, notice: t('git.conflict.lfsPointer') };
        const mime: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
        if (buffer.length && mime[path.extname(name).toLowerCase()]) return { image: `data:${mime[path.extname(name).toLowerCase()]};base64,${buffer.toString('base64')}` };
        if (buffer.includes(0)) return { notice: t('git.conflict.binary') };
        const text = buffer.toString('utf8');
        if (!Buffer.from(text, 'utf8').equals(buffer)) return { notice: t('git.conflict.notUtf8') };
        if (text.split('\n').length - (text.endsWith('\n') ? 1 : 0) > 15000) return { notice: t('git.conflict.tooManyLines') };
        return { text };
    }

    private async conflictIndex(repo: Repository, name: string): Promise<{ raw: string; entries: { path: string; mode: string; object: string; stage: number }[] }> {
        this.safePath(repo, name);
        const raw = this.utf8((await this.git(repo.path, ['ls-files', '--stage', '-z', '--', name])).stdout);
        const entries = raw.split('\0').filter(Boolean).map(record => {
            const match = /^(\d{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([0-3])\t([\s\S]+)$/.exec(record);
            if (!match) throw new Error(t('git.conflict.cannotParseIndex'));
            return { path: match[4]!, mode: match[1]!, object: match[2]!, stage: Number(match[3]) };
        });
        return { raw, entries };
    }

    private async conflictOperation(repo: Repository): Promise<string> {
        const gitDir = await this.text(repo.path, ['rev-parse', '--absolute-git-dir']), digest = createHash('sha256');
        let count = 0, bytes = 0;
        const read = async (relative: string): Promise<void> => {
            const file = path.join(gitDir, relative), stat = await fs.lstat(file).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
            digest.update(relative + '\0');
            if (!stat) { digest.update('missing\0'); return; }
            if (++count > 2000 || stat.isSymbolicLink()) throw new Error(t('git.conflict.stateUnsafe'));
            if (stat.isDirectory()) {
                digest.update('directory\0');
                for (const child of (await fs.readdir(file)).sort()) await read(path.join(relative, child));
            } else if (stat.isFile()) {
                bytes += stat.size;
                if (bytes > READ_LIMIT) throw new Error(t('git.conflict.stateOverLimit'));
                const data = await fs.readFile(file);
                digest.update(String(data.length) + '\0').update(data);
            } else throw new Error(t('git.conflict.stateSpecialFile'));
        };
        for (const name of ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE', 'AUTO_MERGE', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'ORIG_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply', 'sequencer']) await read(name);
        return digest.digest('hex');
    }

    private async conflictView(repo: Repository, name: string): Promise<ConflictView> {
        const absolute = this.safePath(repo, name), file = repo.files.find(value => value.path === name && value.conflict);
        if (!file) throw new Error(t('git.conflict.notInList'));
        const index = await this.conflictIndex(repo, name), entries = index.entries.filter(entry => entry.path === name && entry.stage !== 0);
        if (!entries.length || new Set(entries.map(entry => entry.stage)).size !== entries.length) throw new Error(t('git.conflict.noStages'));
        if (entries.every(entry => entry.mode === '160000')) return this.submoduleConflictView(repo, name, file, index, entries);
        const stages: ConflictStage[] = [];
        let blockedReason = index.entries.some(entry => entry.path !== name || entry.stage === 0) ? t('git.conflict.overlapping') : '';
        if (new Set(entries.map(entry => entry.mode)).size > 1) blockedReason ||= t('git.conflict.modesDiffer');
        for (const entry of entries) {
            if (entry.stage !== 1 && entry.stage !== 2 && entry.stage !== 3) throw new Error(t('git.conflict.invalidStage'));
            let content: FileContent;
            if (!['100644', '100755'].includes(entry.mode)) content = { notice: entry.mode === '160000' ? '子模块提交指针：' + entry.object : '特殊文件模式 ' + entry.mode + '，请使用专门的合并工具。' };
            else {
                const size = Number(await this.text(repo.path, ['--no-replace-objects', 'cat-file', '-s', entry.object]));
                if (!Number.isSafeInteger(size) || size < 0) throw new Error(t('git.conflict.cannotReadSize'));
                content = size > CONTENT_LIMIT ? { notice: t('git.conflict.previewTooLarge') } : this.conflictContent(name, (await this.git(repo.path, ['--no-replace-objects', 'cat-file', 'blob', entry.object])).stdout);
            }
            if (content.text === undefined) blockedReason ||= t('git.conflict.unsupportedContent');
            stages.push({ stage: entry.stage, mode: entry.mode, object: entry.object, content });
        }
        let parent = path.dirname(absolute), unsafeParent = false;
        while (true) {
            const real = await fs.realpath(parent).catch(e => { if (e.code === 'ENOENT') return undefined; throw e; });
            if (real !== undefined) { unsafeParent = real !== parent || !inside(repo.path, real); break; }
            const next = path.dirname(parent);
            if (next === parent) throw new Error(t('git.conflict.parentUnknown'));
            parent = next;
        }
        const stat = unsafeParent ? null : await fs.lstat(absolute).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
        let working: FileContent, workingHash: string;
        if (unsafeParent) { working = { notice: t('git.conflict.worktreeSymlink') }; workingHash = 'unsafe'; blockedReason ||= working.notice!; }
        else if (!stat) { working = { notice: t('git.conflict.worktreeMissing') }; workingHash = 'missing'; }
        else if (!stat.isFile() || stat.isSymbolicLink()) { working = { notice: t('git.conflict.worktreeSpecial') }; workingHash = `${stat.mode}:${stat.size}:${stat.mtimeMs}`; blockedReason ||= working.notice!; }
        else if (stat.size > CONTENT_LIMIT) { working = { notice: t('git.conflict.worktreeTooLarge') }; workingHash = `${stat.mode}:${stat.size}:${stat.mtimeMs}`; blockedReason ||= working.notice!; }
        else {
            const buffer = await fs.readFile(absolute); working = this.conflictContent(name, buffer); workingHash = sha(buffer) + ':' + stat.mode;
            if (working.text === undefined) blockedReason ||= t('git.conflict.worktreeNotText');
        }
        const attributes: string[] = [], markerSizes = new Set([7]);
        const attributeNames = ['filter', 'working-tree-encoding', 'ident', 'diff', 'merge', 'conflict-marker-size', 'text', 'eol', 'crlf'];
        for (const cached of [false, true]) {
            const raw = this.utf8((await this.git(repo.path, ['check-attr', ...(cached ? ['--cached'] : []), '-z', ...attributeNames, '--', name])).stdout);
            attributes.push(raw);
            const fields = raw.split('\0');
            if (fields.pop() !== '' || fields.length !== attributeNames.length * 3) throw new Error(t('git.conflict.cannotReadAttributes'));
            for (let i = 0; i < fields.length; i += 3) {
                if (fields[i] !== name) throw new Error(t('git.conflict.attributePathMismatch'));
                const attr = fields[i + 1]!, value = fields[i + 2]!;
                if (attr !== attributeNames[i / 3]) throw new Error(t('git.conflict.attributeOrderMismatch'));
                if (attr === 'conflict-marker-size') { const size = parseInt(value, 10); if (Number.isSafeInteger(size) && size > 0) markerSizes.add(size); }
                else if (['text', 'eol', 'crlf'].includes(attr)) continue;
                else if (attr === 'diff' ? !['unspecified', 'set'].includes(value) : attr === 'merge' ? !['unspecified', 'set', 'text'].includes(value) : !['unspecified', 'unset'].includes(value)) blockedReason ||= t('git.conflict.filtered');
            }
        }
        if (!['', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'].includes(repo.operation)) blockedReason ||= t('git.conflict.operationUnsupported');
        const sideChoices: (2 | 3)[] = !blockedReason && stat?.isFile() && stat.nlink === 1 && !/\.(?:prefab|scene|fire|meta)$/i.test(name)
            ? stages.flatMap(s => s.stage === 2 || s.stage === 3 ? [s.stage] : []) : [];
        if (working.text !== undefined && working.text.split('\n').some(line => {
            const match = /^(<{1,}|>{1,}|={1,}|\|{1,})(?:\s|$)/.exec(line);
            return !!match && [...markerSizes].some(size => match[1]!.length >= size);
        })) blockedReason ||= t('git.conflict.markersRemain');
        const operation = await this.conflictOperation(repo), config = (await this.git(repo.path, ['config', '--null', '--list'])).stdout;
        // 只有本轮保留的 Stash、当前 HEAD 及三个索引对象逐一吻合，才使用“更新版 / 本地改动”的称呼。
        // 普通合并、Rebase 或之后被其他工具修改过的冲突仍沿用中性的阶段名。
        let recovery: ConflictView['recovery'];
        const row = this.lastProjectUpdate?.repositories?.find(value => value.id === repo.id && value.stashOid && value.head === repo.head && value.branch === repo.branch);
        if (row?.stashOid && !repo.operation && /^[a-f0-9]{40,64}$/.test(row.stashOid)) {
            const retained = (await this.stashes(repo.id)).some(value => value.sha === row.stashOid);
            if (retained) {
                const refs = [row.stashOid + '^1', repo.head, row.stashOid];
                const entries = await Promise.all(refs.map(ref => this.text(repo.path, ['--no-replace-objects', 'ls-tree', '-z', ref, '--', name])));
                if (entries.every((raw, i) => {
                    const stage = stages.find(value => value.stage === i + 1);
                    return stage ? raw === `${stage.mode} blob ${stage.object}\t${name}\0` : raw === '';
                })) recovery = { stashOid: row.stashOid, head: repo.head };
            }
        }
        return { path: name, status: file.index + file.worktree, operation: repo.operation, stages, working, workingExists: !!stat || unsafeParent, sideChoices, recovery, blockedReason: blockedReason || undefined, resolution: blockedReason ? undefined : stat ? 'content' : 'delete', version: sha(JSON.stringify({ repo: repo.version, index: index.raw, workingHash, attributes, operation, config: sha(config) })) };
    }

    /**
     * 子模块指针冲突（各阶段都是 160000）。只提供不会丢掉任一侧的记录方式：stage 2 已包含 stage 3、stage 3 已包含 stage 2，
     * 或子模块当前检出同时包含两侧；“包含”在子模块仓库里用 merge-base --is-ancestor 判定，缺对象时视为无法确认。
     */
    private async submoduleConflictView(repo: Repository, name: string, file: { index: string; worktree: string },
        index: { raw: string; entries: { path: string; mode: string; object: string; stage: number }[] }, entries: { path: string; mode: string; object: string; stage: number }[]): Promise<ConflictView> {
        let blockedReason = index.entries.some(entry => entry.path !== name || entry.stage === 0) ? t('git.conflict.overlapping') : '';
        if (!['', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'].includes(repo.operation)) blockedReason ||= t('git.conflict.operationUnsupported');
        const stages: ConflictStage[] = entries.map(entry => {
            if (entry.stage !== 1 && entry.stage !== 2 && entry.stage !== 3) throw new Error(t('git.conflict.invalidStage'));
            return { stage: entry.stage, mode: entry.mode, object: entry.object, content: { notice: '子模块提交指针：' + entry.object } };
        });
        const ours = stages.find(stage => stage.stage === 2)?.object, theirs = stages.find(stage => stage.stage === 3)?.object;
        // 子模块目录必须是它自己的仓库根；未初始化的空目录里 rev-parse 会落到父仓库。
        const directory = this.safePath(repo, name);
        let checkout = '';
        const top = await this.git(directory, ['rev-parse', '--show-toplevel'], { allowed: [0, 128] }).catch(() => undefined);
        if (top?.code === 0 && path.resolve(this.utf8(top.stdout).trim()) === path.resolve(directory)) {
            const head = await this.git(directory, ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowed: [0, 1] });
            if (head.code === 0) checkout = this.utf8(head.stdout).trim();
        }
        let missing = false;
        // 先后关系必须取真实历史：不认 replace 引用，也不认子模块里残留的 info/grafts（GIT_GRAFT_FILE 指向空设备）。
        const realHistory = { env: { GIT_GRAFT_FILE: os.devNull } };
        const contains = async (descendant: string, ancestor: string): Promise<boolean> => {
            if (descendant === ancestor) return true;
            if (!checkout) { missing = true; return false; }
            const result = await this.git(directory, ['--no-replace-objects', 'merge-base', '--is-ancestor', ancestor, descendant], { allowed: [0, 1, 128], ...realHistory });
            if (result.code === 128) missing = true;
            return result.code === 0;
        };
        const base = stages.find(stage => stage.stage === 1)?.object;
        const shallow = checkout ? this.utf8((await this.git(directory, ['rev-parse', '--is-shallow-repository'], { allowed: [0, 128] })).stdout).trim() === 'true' : false;
        const choices: SubmoduleConflictChoice[] = [];
        if (!ours || !theirs) blockedReason ||= '子模块在一侧被删除或新增，请使用专门的 Git 工具决定保留或删除。';
        else if (!checkout) blockedReason ||= '子模块未初始化或无法读取当前检出；请先初始化子模块并获取（fetch）后重新读取。';
        else if (shallow) blockedReason ||= '子模块是浅克隆，无法确认提交之间的先后关系；请先补全历史（fetch --unshallow）后重新读取。';
        else if (!blockedReason && base && !(await contains(ours, base) && await contains(theirs, base)))
            // 一侧把指针回退或改到了不从共同基础出发的提交：取“包含另一侧”的提交会悄悄丢掉这次回退，必须由人决定。
            blockedReason = missing
                ? '子模块缺少冲突各阶段的提交对象，无法确认先后关系；请先获取（fetch）后重新读取。'
                : `有一侧把子模块指针回退或改到了不从共同基础（stage 1 ${base.slice(0, 10)}）出发的提交，自动记录会丢掉这次改动；请确认要保留哪个版本后用专门的 Git 工具处理。`;
        else if (!blockedReason) {
            if (await contains(ours, theirs)) choices.push({ commit: ours, source: 'stage2', label: 'stage 2（ours），已包含 stage 3' });
            if (ours !== theirs && await contains(theirs, ours)) choices.push({ commit: theirs, source: 'stage3', label: 'stage 3（theirs），已包含 stage 2' });
            if (checkout && checkout !== ours && checkout !== theirs && await contains(checkout, ours) && await contains(checkout, theirs))
                choices.push({ commit: checkout, source: 'checkout', label: '子模块当前检出，同时包含 stage 2 与 stage 3' });
            if (!choices.length) blockedReason = missing
                ? '子模块未初始化或缺少冲突两侧的提交对象，无法确认先后关系；请先初始化子模块并获取（fetch）后重新读取。'
                : `子模块两侧提交互不包含（stage 2 ${ours.slice(0, 10)}、stage 3 ${theirs.slice(0, 10)}）${checkout ? '，当前检出也没有同时包含两侧' : ''}；请先在子模块里合并两侧提交并检出合并结果，再重新读取。`;
        }
        const working: FileContent = { notice: checkout ? '子模块当前检出：' + checkout : '子模块未初始化或无法读取当前检出。' };
        const operation = await this.conflictOperation(repo);
        return { path: name, status: file.index + file.worktree, operation: repo.operation, stages, working, workingExists: !!checkout, sideChoices: [],
            submodule: { checkout: checkout || undefined, choices }, blockedReason: blockedReason || undefined, resolution: undefined,
            version: sha(JSON.stringify({ repo: repo.version, index: index.raw, checkout, operation, choices })) };
    }

    private async selectedResolution(repo: Repository, request: OperationRequest): Promise<ConflictView> {
        const selection = request.resolution;
        if (selection && selection.mode !== 'edited' && selection.text !== undefined) throw new Error('只有编辑合并结果时可以传入文本。');
        if (!selection || typeof selection.path !== 'string' || !/^[a-f0-9]{64}$/.test(selection.version) || !['content', 'delete', 'stage2', 'stage3', 'edited', 'submodule'].includes(selection.mode)) throw new Error(t('git.conflict.readFirst'));
        if ((selection.mode === 'submodule') !== (selection.commit !== undefined)) throw new Error('只有记录子模块指针时传入 commit。');
        if (request.paths && (request.paths.length !== 1 || request.paths[0] !== selection.path)) throw new Error(t('git.conflict.onePath'));
        const view = await this.conflictView(repo, selection.path);
        if (view.version !== selection.version) throw new Error('冲突快照已变化，请重新读取并预览。');
        if (selection.mode === 'submodule' || view.submodule) {
            if (selection.mode !== 'submodule' || !view.submodule) throw new Error('子模块指针冲突只能用记录子模块指针的方式解决。');
            if (view.blockedReason) throw new Error(view.blockedReason);
            if (!view.submodule.choices.some(choice => choice.commit === selection.commit)) throw new Error('所选提交不在可记录的子模块指针中，请重新读取冲突。');
            return view;
        }
        if (selection.mode === 'edited') {
            if (!view.sideChoices?.length || typeof selection.text !== 'string' || selection.text.length > 200000
                || selection.text.includes('\0') || Buffer.from(selection.text, 'utf8').toString('utf8') !== selection.text)
                throw new Error('仅支持不超过 200000 字符的普通 UTF-8 文本合并结果；此路径不可编辑或内容无效。');
            if (/^(?:<{3,}|>{3,}|={3,}|\|{3,})(?:\s|$)/m.test(selection.text)) throw new Error('合并结果仍包含疑似冲突标记，请处理后再预览。');
            return view;
        }
        if (selection.mode === 'stage2' || selection.mode === 'stage3') {
            if (!view.sideChoices?.includes(selection.mode === 'stage2' ? 2 : 3)) throw new Error('这个路径不能整文件采用该阶段，请手工处理后重新读取。');
            return view;
        }
        if (view.blockedReason || !view.resolution) throw new Error(view.blockedReason || t('git.conflict.cannotMarkHere'));
        if (view.version !== selection.version || view.resolution !== selection.mode) throw new Error(t('git.conflict.changed'));
        return view;
    }

    private async diffPair<T>(left: () => Promise<T>, right: () => Promise<T>): Promise<[T, T]> {
        const previous = this.diffPairTail;
        let release!: () => void;
        this.diffPairTail = new Promise<void>(resolve => { release = resolve; });
        await previous;
        try {
            // Drain both sides before releasing the next pair, including on failure.
            const [before, after] = await Promise.allSettled([Promise.resolve().then(left), Promise.resolve().then(right)]);
            if (before.status === 'rejected') throw before.reason;
            if (after.status === 'rejected') throw after.reason;
            return [before.value, after.value];
        } finally { release(); }
    }

    async diff(request: DiffRequest): Promise<FileDiff> {
        const repo = await this.repoForDiff(request.repo);
        if (request.area === 'index-compare') {
            if (!request.left) throw new Error(t('git.compare.indexNeedsSnapshot'));
            if (Object.keys(request).some(key => !['repo', 'path', 'area', 'left'].includes(key))) throw new Error(t('git.compare.indexExtraFields'));
            return this.indexComparison(repo, request.left, request.path);
        }
        if (request.area === 'worktree-compare') {
            if (!request.left) throw new Error(t('git.compare.worktreeNeedsSnapshot'));
            if (Object.keys(request).some(key => !['repo', 'path', 'area', 'left'].includes(key))) throw new Error(t('git.compare.worktreeExtraFields'));
            return this.worktreeComparison(repo, request.left, request.path);
        }
        if (request.area === 'file-compare') {
            if (!request.left || !request.right || request.path !== request.right.path || typeof request.force !== 'undefined' && typeof request.force !== 'boolean') throw new Error(t('git.compare.needSides'));
            if (Object.keys(request).some(key => !['repo', 'path', 'area', 'left', 'right', 'force'].includes(key))) throw new Error(t('git.compare.extraFields'));
            return this.fileComparison(repo, request.left, request.right, request.force);
        }
        if (request.area === 'tree') return this.treeFile(repo, request);
        if (request.area === 'conflict') {
            const conflict = await this.conflictView(repo, request.path);
            return { path: request.path, before: { notice: t('git.diff.conflictView') }, after: conflict.working, patch: '', conflict };
        }
        if (request.area === 'compare') return this.comparisonDiff(repo, request);
        if (!['worktree', 'index', 'commit', 'stash'].includes(request.area)) throw new Error(t('git.diff.unsupportedArea'));
        const beforeState = { exists: false };
        let before: Buffer, after: Buffer;
        if (request.area === 'stash') {
            const rev = await this.revision(repo, request.revision || '');
            const file = (await this.stashFiles(repo.id, rev)).find(f => f.path === request.path && f.stashPart === request.stashPart);
            if (!file) throw new Error(t('git.diff.notInStash'));
            if (file.submodule) return { path: request.path, before: { notice: t('git.diff.stashSubmodule') }, after: { notice: t('git.diff.stashSubmoduleHint') }, patch: '' };
            before = request.stashPart === 'untracked' ? Buffer.alloc(0) : await this.blob(repo, rev + '^1', request.path, false, beforeState);
            after = await this.blob(repo, request.stashPart === 'untracked' ? rev + '^3' : request.stashPart === 'index' ? rev + '^2' : rev, request.path);
        } else if (request.area === 'commit') {
            const rev = await this.revision(repo, request.revision || '', true);
            const { parent, files } = await this.commitChanges(repo, rev);
            if (!files.some(f => f.path === request.path)) throw new Error(t('git.diff.notInCommit'));
            [before, after] = await this.diffPair(
                () => parent ? this.blob(repo, parent, request.path, true, beforeState) : Promise.resolve(Buffer.alloc(0)),
                () => this.blob(repo, rev, request.path, true));
        } else {
            const file = repo.files.find(f => f.path === request.path);
            if (!file) throw new Error(t('git.diff.fileStateChanged'));
            if (file.submodule) return { path: request.path, before: { notice: t('git.diff.parentSubmodulePointer') }, after: { notice: t('git.diff.parentSubmoduleHint') }, patch: '' };
            if (file.conflict) return { path: request.path, before: { notice: t('git.diff.mergeConflict') }, after: await this.content(repo, request.path, await this.disk(repo, request.path)), patch: '' };
            before = request.area === 'index' ? (repo.head ? await this.blob(repo, 'HEAD', file.oldPath || file.path, false, beforeState) : Buffer.alloc(0)) : await this.blob(repo, '', file.path, false, beforeState);
            after = request.area === 'index' ? await this.blob(repo, '', file.path) : await this.disk(repo, file.path);
        }
        let environment: Promise<string> | undefined;
        const lfsEnvironment = () => environment ||= this.text(repo.path, ['lfs', 'env']);
        const readBefore = () => this.content(repo, request.path, before, false, lfsEnvironment);
        const readAfter = () => this.content(repo, request.path, after, false, lfsEnvironment);
        const [left, right] = request.area === 'commit' ? await this.diffPair(readBefore, readAfter) : [await readBefore(), await readAfter()];
        left.exists = beforeState.exists;
        const result = await this.renderFileDiff(repo, request.path, left, right);
        if (request.area === 'worktree' || request.area === 'index') {
            const partial = await this.linePatch(repo, request.path, request.area);
            return { ...result, partial: partial.parsed ? { version: partial.version, hunks: partial.parsed.hunks } : undefined, partialReason: partial.reason };
        }
        return result;
    }

    private async renderFileDiff(repo: Repository, name: string, left: FileContent, right: FileContent, summary?: string, beforeName = name): Promise<FileDiff> {
        let patch = '';
        if (left.text !== undefined && right.text !== undefined) {
            await fs.mkdir(this.cache, { recursive: true });
            const temp = await fs.mkdtemp(path.join(this.cache, 'diff-'));
            try {
                const a = path.join(temp, 'before'), b = path.join(temp, 'after');
                await fs.writeFile(a, left.text); await fs.writeFile(b, right.text);
                patch = (await this.git(temp, ['diff', '--no-index', '--no-prefix', '--no-relative', '--no-ext-diff', '--no-textconv', '--', 'before', 'after'], { allowed: [0, 1] })).stdout.toString('utf8');
                const label = (value: string) => /[\s"\\]/.test(value) ? JSON.stringify(value) : value;
                const beforeLabel = label('before/' + beforeName), afterLabel = label('after/' + name);
                // Only headers are synthetic; replacing strings in hunks would corrupt source text.
                let body = false;
                patch = patch.split('\n').map(line => {
                    if (line.startsWith('@@')) body = true;
                    if (body) return line;
                    if (line === 'diff --git before after') return `diff --git ${beforeLabel} ${afterLabel}`;
                    if (line === '--- before') return '--- ' + beforeLabel;
                    if (line === '+++ after') return '+++ ' + afterLabel;
                    return line;
                }).join('\n');
            } finally { await fs.rm(temp, { recursive: true, force: true }); }
        }
        return { path: name, before: left, after: right, patch, summary };
    }

    private async linePatch(repo: Repository, name: string, area: 'worktree' | 'index'): Promise<LinePatch> {
        const unavailable = (reason: string): LinePatch => ({ version: '', reason });
        const file = repo.files.find(f => f.path === name);
        if (!file || file.conflict || file.submodule || file.oldPath || ![' ', 'M'].includes(file.index) || ![' ', 'M'].includes(file.worktree) || (area === 'index' ? file.index : file.worktree) !== 'M') return unavailable(t('git.lines.trackedOnly'));
        const absolute = this.safePath(repo, name), parent = await fs.realpath(path.dirname(absolute));
        if (!inside(repo.path, parent) || parent !== path.dirname(absolute)) return unavailable(t('git.lines.symlink'));
        const stat = await fs.lstat(absolute).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
        if (!stat?.isFile() || stat.size > CONTENT_LIMIT) return unavailable(t('git.lines.sizeLimit'));
        const attributes: string[] = [];
        for (const cached of [false, true]) {
            const raw = (await this.git(repo.path, ['check-attr', ...(cached ? ['--cached'] : []), '-z', 'filter', 'working-tree-encoding', 'ident', 'diff', '--', name])).stdout.toString('utf8');
            attributes.push(raw);
            const fields = raw.split('\0');
            for (let i = 0; i + 2 < fields.length; i += 3) {
                const attr = fields[i + 1], value = fields[i + 2];
                if (attr === 'diff' ? value !== 'unspecified' && value !== 'set' : value !== 'unspecified' && value !== 'unset') return unavailable(t('git.lines.filtered'));
            }
        }
        const entry = (await this.git(repo.path, ['ls-files', '--stage', '-z', '--', name])).stdout.toString('utf8');
        if (!/^100(?:644|755) [a-f0-9]+ 0\t/.test(entry)) return unavailable(t('git.lines.specialEntry'));
        for (const ref of area === 'index' ? ['HEAD', ''] : ['']) {
            const size = Number(await this.text(repo.path, ['cat-file', '-s', `${ref}:${name}`]));
            if (size > CONTENT_LIMIT) return unavailable(t('git.lines.versionTooLarge'));
        }
        const before = await this.blob(repo, area === 'index' ? 'HEAD' : '', name);
        let after: Buffer | undefined;
        if(area==='index')after=await this.blob(repo,'',name);
        else {
            try { after=(await this.recovery.readDisk(repo.path,name,CONTENT_LIMIT)).bytes; }
            catch(error){ return unavailable('逐行读取停止：'+message(error)); }
        }
        if (!after) return unavailable(t('git.lines.fileVanished'));
        if ([before, after].some(b => b.includes(0) || !Buffer.from(b.toString('utf8'), 'utf8').equals(b) || b.toString('utf8').startsWith('version https://git-lfs.github.com/spec/v1'))) return unavailable(t('git.lines.binary'));
        const args = ['-c', 'diff.suppressBlankEmpty=false', 'diff', ...(area === 'index' ? ['--cached'] : []), '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', '--diff-algorithm=myers', '--no-indent-heuristic', '--unified=3', '--inter-hunk-context=0', '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= ', '--', name];
        const raw = (await this.git(repo.path, args)).stdout;
        if (!raw.length) return unavailable(t('git.lines.noTextDiff'));
        if (!Buffer.from(raw.toString('utf8')).equals(raw)) return unavailable(t('git.lines.diffNotUtf8'));
        try {
            const parsed = parsePatch(raw.toString('utf8'));
            return { parsed, version: sha(JSON.stringify([repo.path, repo.head, name, area, entry, attributes, sha(before), sha(after), sha(raw)])) };
        } catch (error) { return unavailable(message(error)); }
    }

    private async selectedPatch(repo: Repository, request: OperationRequest): Promise<string> {
        const selection = request.lines;
        if (!selection || typeof selection.path !== 'string' || typeof selection.version !== 'string') throw new Error(t('git.lines.selectionMissing'));
        const current = await this.linePatch(repo, selection.path, request.action === 'unstageLines' ? 'index' : 'worktree');
        if (!current.parsed) throw new Error(current.reason || t('git.lines.unsupported'));
        if (selection.version !== current.version) throw new Error(t('git.lines.diffChanged'));
        return selectPatch(current.parsed, selection.ids, request.action === 'unstageLines');
    }

    private async discardLinePolicy(repo: Repository, name: string): Promise<string> {
        const policy = await this.recoveryPolicy(repo,[name]), eol: string[] = [];
        for (const cached of [false,true]) {
            const value = this.utf8((await this.git(repo.path,['check-attr',...(cached?['--cached']:[]),'--stdin','-z','eol'],{input:name+'\0'})).stdout);
            const fields = value.split('\0');
            if (fields.length !== 4 || fields[0] !== name || fields[1] !== 'eol' || fields[3] !== '' || !['unspecified','unset','lf'].includes(fields[2]!)) throw new Error(t('git.lines.discardLfOnly'));
            eol.push(value);
        }
        return sha(JSON.stringify([policy,eol]));
    }

    private async discardLineState(repo: Repository, request: OperationRequest) {
        if (Object.entries(request).some(([key,value]) => value !== undefined && !['repo','version','action','lines'].includes(key))) throw new Error(t('git.lines.discardLinesOnly'));
        const selection = request.lines;
        if (!selection || typeof selection !== 'object' || Array.isArray(selection) || Object.keys(selection).some(key => !['path','version','ids'].includes(key)) || typeof selection.path !== 'string' || typeof selection.version !== 'string') throw new Error(t('git.lines.selectUnstaged'));
        const name = selection.path;
        await this.recovery.filename(repo.path, name);
        if (['.gitattributes','.gitmodules','.lfsconfig'].includes(path.posix.basename(name).toLowerCase())) throw new Error(t('git.lines.discardConfigFiles'));
        if (await this.text(repo.path,['rev-parse','--shared-index-path'])) throw new Error(t('git.lines.splitIndex'));
        const flags = (await this.git(repo.path,['ls-files','-v','-z','--',name])).stdout;
        if (this.utf8(flags) !== 'H '+name+'\0') throw new Error(t('git.lines.specialIndexPaths'));
        const policy = await this.discardLinePolicy(repo,name);
        const disk = await this.recovery.readDisk(repo.path,name,CONTENT_LIMIT);
        if (!disk.bytes || disk.bytes.includes(0) || disk.bytes.includes(13) || !Buffer.from(disk.bytes.toString('utf8')).equals(disk.bytes)) throw new Error(t('git.lines.discardLfFilesOnly'));
        if(process.platform!=='win32' && ![0o644,0o755].includes(disk.stamp.mode))throw new Error(t('git.lines.discardModes'));
        const current = await this.linePatch(repo,name,'worktree');
        if (!current.parsed) throw new Error(current.reason || t('git.lines.discardUnsupported'));
        if (selection.version !== current.version) throw new FileStateChangedError(t('git.lines.diffChanged'));
        const patch = selectPatch(current.parsed,selection.ids,true);
        if (Buffer.byteLength(JSON.stringify(patch)) > 128*1024) throw new Error(t('git.lines.discardPatchTooLarge'));
        const parsed = parsePatch(patch);
        if (parsed.hunks.some(hunk => hunk.lines.some(line => line.text.includes('\r')))) throw new Error(t('git.lines.discardCr'));
        const expected = Buffer.from(applyPatchText(disk.bytes.toString('utf8'),parsed));
        if (expected.length > CONTENT_LIMIT) throw new Error(t('git.lines.discardResultTooLarge'));
        if (expected.equals(disk.bytes)) throw new Error(t('git.lines.nothingToDiscard'));
        const indexHash = sha(await this.mergeFile(repo,'index',READ_LIMIT));
        if (JSON.stringify((await this.recovery.readDisk(repo.path,name,CONTENT_LIMIT)).stamp) !== JSON.stringify(disk.stamp)) throw new FileStateChangedError(t('git.lines.diskChanged'));
        return { name, patch, expected, stamp: disk.stamp, indexHash, policy,
            version: sha(JSON.stringify([repo.version,name,current.version,patch,disk.stamp,indexHash,policy,sha(expected)])) };
    }

    private async fingerprints(repo: Repository, paths: string[], action?: Action): Promise<string> {
        const local = this.localIndexAction(action);
        const hash = createHash('sha256').update(local ? this.indexVersions.get(repo) || repo.version : repo.version);
        if (local) {
            const related = new Set(paths);
            for (const name of paths) {
                related.add(name.endsWith('.meta') ? name.slice(0, -5) : name + '.meta');
                let dir = path.posix.dirname(name); while (dir !== '.') { related.add(dir + '.meta'); dir = path.posix.dirname(dir); }
            }
            hash.update(JSON.stringify(repo.files.filter(file => file.conflict || related.has(file.path) || !!file.oldPath && related.has(file.oldPath))));
        }
        // syncPush lists every incoming file for display only: repo.version already binds their status, and hashing
        // hundreds of incoming textures three times per run would add nothing.
        const contentPaths = new Set(action === 'syncPush' ? [] : paths);
        if (local && (action === 'stage' || action === 'commitSelected')) {
            // Attribute edits can change Git's clean filters without changing selected source bytes.
            for (const name of paths) {
                let dir = path.posix.dirname(name);
                while (true) {
                    contentPaths.add(dir === '.' ? '.gitattributes' : dir + '/.gitattributes');
                    if (dir === '.') break;
                    dir = path.posix.dirname(dir);
                }
            }
        }
        for (const name of contentPaths) {
            hash.update(name);
            const absolute = this.safePath(repo, name);
            if (local && repo.files.some(file => file.path === name && file.submodule)) {
                hash.update(await this.text(absolute, ['rev-parse', '--verify', 'HEAD']));
            }
            // ENOTDIR: a file now sits where a planned path's parent directory will be (file → directory changes).
            const stat = await fs.lstat(absolute).catch(e => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; });
            if (!stat) { hash.update('deleted'); continue; }
            if (stat.isSymbolicLink()) { hash.update(await fs.readlink(absolute)); continue; }
            if (stat.isFile()) {
                const parent = await fs.realpath(path.dirname(absolute));
                if (!inside(repo.path, parent)) throw new Error(t('git.filePointsOutside'));
                for await (const chunk of createReadStream(absolute)) hash.update(chunk);
            } else hash.update(String(stat.mtimeMs));
        }
        return hash.digest('hex');
    }

    private async planFingerprint(repo: Repository, paths: string[], request: OperationRequest): Promise<string> {
        return this.fingerprints(repo, paths, request.action);
    }
    private planScope(repo: Repository, request: OperationRequest): string {
        return this.scopeVersion(repo, request.action);
    }

    private scopeVersion(repo: Repository, action?: Action): string {
        if (this.localIndexAction(action)) return this.indexVersions.get(repo) || repo.version;
        return sha(this.repositories.filter(r => inside(repo.path, r.path)).map(r => r.id + r.version + r.error + r.initialized).join('\n'));
    }

    private requiresEditorForCommit(repo: Repository): boolean {
        return repo.files.filter(STAGED).some(file => file.submodule || !editorFreePath(file.path) || !!file.oldPath && !editorFreePath(file.oldPath));
    }
    // For a commit bound to a task: the files an unsaved tab in Creator has to be one of to matter, project-relative.
    private editorScope(repo: Repository, paths: string[], request: OperationRequest): string[] | undefined {
        if (!request.taskPaths) return undefined;
        const prefix = repo.id === '.' ? '' : repo.id + '/';
        return [...new Set([...paths.map(name => prefix + name), ...request.taskPaths])];
    }
    // Paths relative to the Git Desk root (the project update reports them that way) as project-relative paths.
    /** The panel's one-click choice for a repository the conflict pre-check stopped, checked before it reaches the runner. */
    private conflictChoice(value: unknown): ProjectConflictChoice {
        const input = value as Record<string, unknown>, hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['repo', 'side', 'files', 'head', 'upstream'].includes(key))
            || typeof input.repo !== 'string' || !input.repo || input.repo.length > 4096 || (input.side !== 'mine' && input.side !== 'remote')
            || !Array.isArray(input.files) || !input.files.length || input.files.length > 200
            || input.files.some(name => typeof name !== 'string' || !name || name.length > 4096 || name.includes('\0'))
            || typeof input.head !== 'string' || !hash.test(input.head) || typeof input.upstream !== 'string' || !hash.test(input.upstream)) throw new Error('无效的冲突处理选择，请重新读取项目更新。');
        return { id: input.repo, side: input.side, files: [...input.files as string[]], head: input.head, upstream: input.upstream };
    }

    private rootPaths(names: string[]): string[] {
        return [...new Set(names)].map(name => path.relative(this.project, path.join(this.root, name)).split(path.sep).join('/'));
    }
    // 拉取、切换分支、同步会改写的工程相对路径（from → to 的差异）：编辑器检查只看这些文件有没有未保存的场景或正在编辑的 Prefab。
    // 读不出或路径太多时返回 undefined，调用方退回“保存全部场景并退出 Prefab 编辑”的整体检查。
    private projectPaths(repo: Repository, names: string[]): string[] {
        const prefix = path.relative(this.project, repo.path).split(path.sep).join('/');
        return [...new Set(names)].map(name => prefix ? prefix + '/' + name : name);
    }
    private async worktreeTouched(repo: Repository, from: string | undefined, to: string): Promise<string[] | undefined> {
        if (!from || from === to) return from ? [] : undefined;
        try {
            const result = await this.git(repo.path, ['--no-replace-objects', 'diff', '--name-only', '--no-renames', '-z', from, to, '--'], { allowed: [0] });
            const names = this.utf8(result.stdout).split('\0').filter(Boolean);
            if (names.length > 20000) return undefined;
            const prefix = path.relative(this.project, repo.path).split(path.sep).join('/');
            return names.map(name => prefix ? prefix + '/' + name : name);
        } catch { return undefined; }
    }
    // The child repository a path of this repository really lives in, with the path as that repository sees it.
    private childOwner(repo: Repository, name: string): { id: string; path: string } | undefined {
        const full = repo.id === '.' ? name : repo.id + '/' + name;
        const id = this.repositories.map(item => item.id).filter(item => item !== '.' && item !== repo.id && full.startsWith(item + '/')).sort((a, b) => b.length - a.length)[0];
        return id ? { id, path: full.slice(id.length + 1) } : undefined;
    }

    // A merge only needs the paths it touches to be clean: Git itself refuses to overwrite local edits, so
    // unrelated unstaged files (and their .meta pairs) stay as they are. Staged changes still block, because
    // a non-fast-forward merge cannot run with an index that differs from HEAD.
    // giving: untracked files the caller sets aside itself (see Replay.clearable); they are not edits in the move's way.
    private assertMergeable(repo: Repository, touched: string[], allowPointerChanges = false, keepFiles = true, giving?: Set<string>): string[] {
        const set = new Set(touched);
        const pair = (name: string) => name.endsWith('.meta') ? name.slice(0, -5) : name + '.meta';
        const overlaps = (name: string) => set.has(name) || set.has(pair(name)) || touched.some(item => item.startsWith(name + '/') || name.startsWith(item + '/'));
        const kept: string[] = [], blocked: string[] = [];
        for (const r of this.repositories.filter(r => inside(repo.path, r.path))) {
            if (r.error || r.operation) throw new Error(`${r.name}：${r.error || '存在未完成 Git 操作 ' + r.operation}`);
            // The merge runs without submodule recursion: a child's own edits and an unstaged moved checkout ( M) only
            // matter when the merge changes that gitlink. This project routinely carries such pointer drift.
            if (r.id !== repo.id) { if (r.files.length && overlaps(path.relative(repo.path, r.path).split(path.sep).join('/'))) throw new Error(`${r.name} 有本地改动，且合并会改动它的子模块指针；请先在子模块内提交或自行整理。`); continue; }
            for (const f of r.files) {
                if (f.conflict) throw new Error(t('git.merge.conflictFile', { name: r.name, path: f.path }));
                if (giving?.has(f.path) && f.index === '?' && f.worktree === '?') continue;
                if (f.submodule) {
                    if (!STAGED(f) && f.worktree === 'M' && (allowPointerChanges || !overlaps(f.path))) { kept.push(f.path); continue; }
                    throw new Error(STAGED(f) || f.worktree !== 'M' ? `${r.name} 有子模块指针改动 ${f.path}（已暂存、删除或类型变化），请先提交或自行整理。` : `${r.name} 的子模块 ${f.path} 指针与 HEAD 不同，而合并也会改动它；请先提交或还原该指针，或明确允许 includePointers。`);
                }
                if (STAGED(f)) throw new Error(`${r.name} 有已暂存改动（${f.path}）；请先提交或取消暂存。`);
                if (!keepFiles) throw new Error(`${r.name} 有本地改动（${f.path}），请先提交或自行整理；插件不会自动 stash 或丢弃。无关的子模块指针差异不受此限制。`);
                if (overlaps(f.path)) blocked.push(f.path); else kept.push(f.path);
            }
        }
        if (blocked.length) throw new Error(`${repo.name} 的本地改动与本次操作要改的文件重叠：${blocked.slice(0, 10).join('、')}${blocked.length > 10 ? t('git.andMore', { count: blocked.length }) : ''}；请先提交或自行整理，插件不会自动 stash 或丢弃。`);
        return kept;
    }
    private async changedPaths(repo: Repository, target: string): Promise<{ paths: string[]; added: string[]; removed: string[] }> {
        if (!repo.head) return { paths: [], added: [], removed: [] };
        const rows = this.utf8((await this.git(repo.path, ['--no-replace-objects', 'diff', '--name-status', '--no-renames', '-z', repo.head, target, '--'])).stdout).split('\0');
        const paths: string[] = [], added: string[] = [], removed: string[] = [];
        for (let i = 0; i + 1 < rows.length; i += 2) { const status = rows[i]!, name = rows[i + 1]!; if (!name) continue; paths.push(name); if (status === 'A') added.push(name); if (status === 'D') removed.push(name); }
        return { paths, added, removed };
    }
    // Pull, branch switches, merges and stash restores leave unrelated work alone; only what the move itself changes must be clean.
    // allowPointerChanges matches merge/commitSelected includePointers: only an unstaged checkout drift on a gitlink the
    // move also changes is let through (the move updates the pointer, not the submodule worktree); everything else still refuses.
    // clearing: the caller (a fast-forward pull) sets clearable untracked files aside itself, so only the rest refuses.
    private async assertMoveSafe(repo: Repository, target: string, keepFiles: boolean, allowPointerChanges = false, clearing = false): Promise<{ path: string; same: boolean }[]> {
        const change = await this.changedPaths(repo, target);
        // Files only give way to a real fast-forward: the target must be a strict descendant of HEAD. Otherwise the
        // "added" paths are just a diff (the local branch may be ahead and have deleted them) and nothing would arrive.
        if (clearing) {
            const tip = await this.text(repo.path, ['rev-parse', '--verify', '--quiet', target + '^{commit}'], [0, 1, 128]);
            clearing = !!repo.head && !!tip && tip !== repo.head && (await this.git(repo.path, ['--no-replace-objects', 'merge-base', '--is-ancestor', repo.head, tip], { allowed: [0, 1, 128] })).code === 0;
        }
        const clear = clearing ? await this.replayEngine(repo).clearable(change.added, change.removed, target) : { blocked: await this.replayEngine(repo).occupied(change.added, change.removed), aside: [] as { path: string; same: boolean }[] };
        // Untracked copies the pull sets aside itself are not local edits standing in its way.
        const giving = new Set(clear.aside.map(item => item.path));
        try { this.assertMergeable(repo, change.paths, allowPointerChanges, keepFiles, giving); }
        catch (error) {
            if (!keepFiles) throw error;
            const overlaps = repo.files.filter(f => change.paths.includes(f.path) && !(giving.has(f.path) && f.index === '?'));
            if (!overlaps.length) throw error;
            const notes = [];
            for (const file of overlaps.slice(0, 16)) {
                if (file.submodule) { notes.push('子模块指针：' + file.path); continue; }
                const row = await this.text(repo.path, ['ls-tree', '-z', target, '--', file.path]);
                const entry = /^(100644|100755) blob ([a-f0-9]+)\t/.exec(row);
                const local = this.safePath(repo, file.path);
                const stat = await fs.lstat(local).catch(() => undefined);
                const same = entry && stat && stat.isFile() && stat.size <= 16 * 1024 * 1024 && await fs.realpath(local) === local && (((stat.mode & 0o111) !== 0) === (entry[1] === '100755')) &&
                    await this.text(repo.path, ['hash-object', '--no-filters', '--', file.path]) === entry[2];
                notes.push((same ? '工作文件内容和模式与来件相同：' : '需要核对：') + file.path);
            }
            throw new Error(message(error) + '\n' + notes.join('\n') + (overlaps.length > 16 ? '\n其余重叠项请逐项核对。' : ''));
        }
        const occupied = clear.blocked;
        if (occupied.length) throw new Error(`要写入的文件在本地已有${clearing ? '内容不同的' : ''}同名未跟踪或忽略文件：${occupied.slice(0, 10).join('、')}${occupied.length > 10 ? t('git.andOthers') : ''}；请先移走或备份。`);
        return clear.aside;
    }
    private selectedSubmodules(repo: Repository, request: OperationRequest): { children: Repository[]; named: string[] } {
        const children = this.repositories.filter(r => r.id !== repo.id && inside(repo.path, r.path));
        if (!children.length) throw new Error(t('git.submodules.none'));
        if (request.paths === undefined) return { children, named: [] };
        if (!Array.isArray(request.paths) || !request.paths.length || request.paths.length > 50) throw new Error(t('git.submodules.pathCount'));
        const rel = (r: Repository) => path.relative(repo.path, r.path).split(path.sep).join('/');
        const chosen = request.paths.map(name => { const found = children.find(r => rel(r) === name); if (!found) throw new Error('不是当前仓库的子模块：' + name); return found; });
        // Nested modules inside a chosen one come along: submodule update --recursive descends into it.
        return { children: children.filter(r => chosen.some(c => inside(c.path, r.path))), named: chosen.map(rel) };
    }
    // Named submodule sync only needs those modules clean and pushed; other edits in the parent are untouched.
    private assertSubmodulesSyncable(repo: Repository, selected: { children: Repository[]; named: string[] }): void {
        if (!selected.named.length) {
            if (repo.error || repo.operation) throw new Error(`${repo.name}：${repo.error || '存在未完成 Git 操作 ' + repo.operation}`);
            for (const f of repo.files) if (f.submodule && STAGED(f)) throw new Error(t('git.submodules.parentStagedPointer', { path: f.path }));
            for (const r of selected.children) {
                if (r.error || r.operation) throw new Error(`${r.name}：${r.error || '存在未完成 Git 操作 ' + r.operation}`);
                if (r.files.some(f => !f.submodule || STAGED(f) || f.worktree !== 'M')) throw new Error(t('git.submodules.localChanges', { name: r.name }));
                if (r.ahead) throw new Error(t('git.submodules.unpushed', { name: r.name }));
            }
            return;
        }
        if (repo.error || repo.operation) throw new Error(`${repo.name}：${repo.error || '存在未完成 Git 操作 ' + repo.operation}`);
        for (const r of selected.children) {
            if (r.error || r.operation) throw new Error(`${r.name}：${r.error || '存在未完成 Git 操作 ' + r.operation}`);
            if (r.files.length) throw new Error(t('git.submodules.localChanges', { name: r.name }));
            if (r.ahead) throw new Error(t('git.submodules.unpushed', { name: r.name }));
        }
        for (const f of repo.files) if (f.submodule && selected.named.includes(f.path) && STAGED(f)) throw new Error(t('git.submodules.parentStagedPointer', { path: f.path }));
    }
    private assertClean(repo: Repository, allowPointerChanges = false): void {
        for (const r of this.repositories.filter(r => inside(repo.path, r.path))) {
            if (r.error || r.operation) throw new Error(`${r.name}：${r.error || '存在未完成 Git 操作 ' + r.operation}`);
            if (r.files.some(f => !allowPointerChanges || !f.submodule || STAGED(f) || f.worktree !== 'M')) throw new Error(t('git.submodules.localChangesNoStash', { name: r.name }));
            if (allowPointerChanges && r.ahead) throw new Error(t('git.submodules.unpushed', { name: r.name }));
        }
    }

    private async selectedStashPaths(repo: Repository, request: OperationRequest): Promise<string[]> {
        await this.assertStashable(repo, true);
        if (!Array.isArray(request.paths) || !request.paths.length || request.paths.length > 5000) throw new Error(t('git.stash.selectFiles'));
        const files = new Map(repo.files.map(file => [file.path, file]));
        const included = new Set<string>(), queued = new Set(request.paths), pending = [...queued];
        for (const name of pending) if (typeof name !== 'string' || !files.has(name)) throw new Error(t('git.stash.selectionChanged'));
        for (let i = 0; i < pending.length; i++) {
            const name = pending[i]!;
            if (included.has(name)) continue;
            if (name === '.gitmodules') throw new Error(t('git.stash.noGitmodules'));
            const file = files.get(name);
            if (file?.submodule || file?.conflict) throw new Error(t('git.stash.noPointersOrConflicts'));
            if (file?.index === '?' && request.includeUntracked !== true) throw new Error(t('git.stash.needUntracked'));
            this.treePath(repo, name);
            included.add(name);
            if (file) {
                const related = [file.oldPath, name.endsWith('.meta') ? name.slice(0, -5) : name + '.meta'];
                if (file.oldPath) related.push(file.oldPath.endsWith('.meta') ? file.oldPath.slice(0, -5) : file.oldPath + '.meta');
                for (const pathName of [name, file.oldPath]) {
                    if (!pathName) continue;
                    let directory = path.posix.dirname(pathName);
                    while (directory !== '.') { related.push(directory + '.meta'); directory = path.posix.dirname(directory); }
                }
                for (const sibling of related) {
                    if (sibling && (files.has(sibling) || sibling === file.oldPath) && !queued.has(sibling)) {
                        queued.add(sibling); pending.push(sibling);
                        if (queued.size > 5000) throw new Error(t('git.stash.scopeTooLarge'));
                    }
                }
            }
            if (included.size > 5000) throw new Error(t('git.stash.scopeTooLarge'));
        }
        for (const file of repo.files) if (STAGED(file) && !included.has(file.path)) throw new Error('选择范围外仍有已暂存改动，请先纳入选择或取消暂存：' + file.path);
        // A file pathspec can also match descendants if that path became a directory.
        for (const file of repo.files) {
            const segments = file.path.split('/');
            let ancestor = '';
            for (const part of segments.slice(0, -1)) {
                ancestor = ancestor ? ancestor + '/' + part : part;
                if (included.has(ancestor)) throw new Error('选择范围包含目录替换，请用其他 Git 工具处理：' + file.path);
            }
        }
        for (const name of included) {
            const absolute = this.safePath(repo, name);
            const stat = await fs.lstat(absolute).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
            if (stat && !stat.isFile() && !stat.isSymbolicLink()) throw new Error('选择性 Stash 只处理文件和链接，不处理目录或嵌套仓库：' + name);
            const parent = await fs.realpath(path.dirname(absolute)).catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
            if (parent && !inside(repo.path, parent)) throw new Error('所选文件通过目录链接越出仓库：' + name);
        }
        const links = await this.stashLinks(repo);
        const clash = [...included].find(name => links.some(link => name === link || name.startsWith(link + '/')));
        if (clash) throw new Error('所选范围与子模块路径重叠，Stash 不保存子模块：' + clash);
        return [...included].sort();
    }

    private async stashLinks(repo: Repository): Promise<string[]> {
        return (await this.git(repo.path, ['ls-tree', '-r', '-z', 'HEAD'])).stdout.toString('utf8').split('\0').filter(entry => entry.startsWith('160000 ')).map(entry => entry.slice(entry.indexOf('\t') + 1));
    }

    // Saving selected files runs `stash push -- <paths>` with submodule.recurse=false, which never touches submodule pointers
    // or checkouts, so pointer differences elsewhere (a child moved by "同步子模块", say) only block a whole-worktree stash.
    private async assertStashable(repo: Repository, selected = false): Promise<void> {
        if (!repo.head) throw new Error(t('git.stash.needCommit'));
        if (repo.operation || repo.files.some(f => f.conflict)) throw new Error(t('git.handleConflictsFirst'));
        if (selected) return;
        if (repo.files.some(f => f.submodule)) throw new Error('Stash 不保存子模块内部改动或提交指针，请先分别处理子模块；只保存所选文件时不受此限制。');
        const previousLinks = await this.stashLinks(repo);
        if (repo.files.some(file => previousLinks.some(name => file.path === name || file.path.startsWith(name + '/')))) throw new Error(t('git.stash.noRemovedPointers'));
        for (const child of this.repositories.filter(r => r.id !== repo.id && inside(repo.path, r.path))) {
            if (child.error || child.operation || child.files.length) throw new Error(t('git.stash.submoduleIssue', { name: child.name }));
        }
    }

    private async assertStashRestorePaths(repo: Repository, files: ChangedFile[]): Promise<void> {
        if (files.some(f => f.submodule)) throw new Error(t('git.stash.containsPointers'));
        const links = await this.links(repo.path);
        const tracked = new Set((await this.git(repo.path, ['ls-files', '-z'])).stdout.toString('utf8').split('\0').filter(Boolean));
        for (const file of files) {
            if ([...links.keys()].some(name => file.path === name || file.path.startsWith(name + '/'))) throw new Error('Stash 文件与当前子模块路径重叠：' + file.path);
            const absolute = this.safePath(repo, file.path);
            const exists = await fs.lstat(absolute).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; });
            if (exists && (file.stashPart === 'untracked' || !tracked.has(file.path))) throw new Error('Stash 目标与现有未跟踪或忽略文件重名，请先处理：' + file.path);
            let parent = path.dirname(absolute);
            while (parent !== repo.path) {
                const stat = await fs.lstat(parent).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
                if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('Stash 目标路径经过符号链接或非目录：' + file.path);
                if (stat && await fs.lstat(path.join(parent, '.git')).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; })) throw new Error('Stash 目标路径进入嵌套仓库：' + file.path);
                parent = path.dirname(parent);
            }
        }
    }

    private async pushTarget(repo: Repository, requested?: string): Promise<{ remote: string; target: string }> {
        if (!repo.branch || !repo.head) throw new Error(t('git.needLocalBranch'));
        const remotes = (await this.text(repo.path, ['remote'])).split('\n').filter(Boolean);
        const configured = await this.text(repo.path, ['config', '--get', `branch.${repo.branch}.remote`], [0, 1]);
        const merge = await this.text(repo.path, ['config', '--get', `branch.${repo.branch}.merge`], [0, 1]);
        const remote = configured || requested || (remotes.length === 1 ? remotes[0] : '');
        if (!remote || remote.startsWith('-') || !remotes.includes(remote)) throw new Error(t('git.chooseRemote'));
        const target = configured && merge.startsWith('refs/heads/') ? merge : `refs/heads/${repo.branch}`;
        return { remote, target };
    }

    // ls-remote of the single upstream head; null when the remote no longer has that branch.
    private async remoteHead(repo: Repository, remote: string, target: string): Promise<string | null> {
        const lines = (await this.text(repo.path, ['ls-remote', '--heads', '--', remote, target])).split('\n').filter(Boolean);
        let found: string | null = null;
        for (const line of lines) {
            const match = /^([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/.exec(line);
            if (!match?.[1]) throw new Error(t('git.remoteProbe.invalidResponse'));
            if (match[2] === target) found = match[1];
        }
        return found;
    }
    private static readonly SYNC_MANUAL = '请核对重叠内容、解决冲突后继续线性同步；不会自动改用 merge、只推送不更新本地或隔离交付。';
    // 同步受阻时只能处理阻止项，不再推荐留下本地分叉的交付出口。
    private static readonly SYNC_WORKTREE_HINT = '\n请先处理阻止同步的本地状态，再重新预览；本地基线未更新前不会推送。';
    private remoteProbes = 0;
    // A syncPush preview probes and fetches outside any task; remote checks and unload must still see it as busy.
    remoteProbing(): boolean { return this.remoteProbes > 0; }
    private async probing<T>(work: () => Promise<T>): Promise<T> {
        this.remoteProbes++; this.host.remoteProbe?.(true);
        try { return await work(); } finally { this.remoteProbes--; this.host.remoteProbe?.(false); }
    }
    // Incoming paths are relative to the pushed repository; Creator's rule is about project paths, so a submodule
    // mounted under assets/ counts as Creator assets too.
    private editorAssetPaths(repo: Repository, names: string[]): string[] {
        const prefix = path.relative(this.project, repo.path).split(path.sep).join('/');
        return names.filter(name => EDITOR_ASSET(prefix ? prefix + '/' + name : name));
    }
    private editorAssets(repo: Repository, names: string[]): boolean {
        return this.editorAssetPaths(repo, names).length > 0;
    }
    // 远端新提交（base..upstream）改到的文件，只用于判断与本地提交的路径重叠。
    private async remoteChangedFiles(repo: Repository, base: string, upstream: string): Promise<string[]> {
        return this.utf8((await this.git(repo.path, ['--no-replace-objects', 'diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', base, upstream])).stdout).split('\0').filter(Boolean);
    }
    // 临时 Stash 能否干净恢复：逐个预演 reset --keep 之后的 stash apply --index。分支移动不改的路径恢复必然干净；
    // 移动要改的路径只接受“只有未暂存修改的脚本或文本文件”（.meta、场景、Prefab 等资源一律算可能冲突），用 merge-file 以 HEAD 为基、磁盘为本地、移动后的内容为对方做三方预演。
    // 暂存过、被删除、LFS、二进制、过大、读不出的一律算可能冲突。只读：临时文件放在缓存目录，用完删除，不写对象库。
    private async stashRestoreRisks(repo: Repository, stash: string[], incoming: string[], upstream: string, mergedPaths: string[], replayTrees?: { tree: string }[]): Promise<string[]> {
        if (stash.length > 200) return stash;
        const moving = new Set(incoming), merged = new Set(mergedPaths), risky: string[] = [];
        const targets = stash.filter(name => moving.has(name));
        if (!targets.length) return [];
        const lfs = new Set<string>();
        const attributes = this.utf8((await this.git(repo.path, ['check-attr', '-z', '--stdin', 'filter'], { input: targets.join('\0') + '\0' })).stdout).split('\0');
        for (let i = 0; i + 2 < attributes.length; i += 3) if (attributes[i + 2] === 'lfs') lfs.add(attributes[i]!);
        await fs.mkdir(this.cache, { recursive: true });
        const dir = await fs.mkdtemp(path.join(this.cache, 'stash-preview-'));
        try {
            for (const [index, name] of targets.entries()) {
                const file = repo.files.find(item => item.path === name);
                // 以本次合并结果为准的路径取重放后的树，其余取远端：本地提交不改它，移动后的内容就是远端版本。
                const after = merged.has(name) && replayTrees?.length ? replayTrees[replayTrees.length - 1]!.tree : upstream;
                // .meta 和编辑器序列化的资源（场景、Prefab 等）不按普通文本合并：文本预演通过也可能得到 _id、fileId、uuid 不一致的资源，交给人核对。
                if (!file || STAGED(file) || file.worktree !== 'M' || file.submodule || lfs.has(name) || /\.meta$/i.test(name) || !editorFreePath(name)) { risky.push(name); continue; }
                try {
                    const read = async (revision: string) => {
                        const result = await this.git(repo.path, ['--no-replace-objects', 'cat-file', 'blob', `${revision}:${name}`], { allowed: [0, 128] });
                        return result.code === 0 ? result.stdout : null;
                    };
                    const [base, other] = [await read('HEAD'), await read(after)];
                    const disk = await fs.readFile(this.safePath(repo, name));
                    if (!base || !other || [base, other, disk].some(bytes => bytes.length > CONTENT_LIMIT || bytes.includes(0))) { risky.push(name); continue; }
                    const files = ['current', 'base', 'other'].map(part => path.join(dir, `${index}-${part}`));
                    await Promise.all([fs.writeFile(files[0]!, disk), fs.writeFile(files[1]!, base), fs.writeFile(files[2]!, other)]);
                    const result = await this.git(repo.path, ['merge-file', '-p', '-q', files[0]!, files[1]!, files[2]!], { allowed: Array.from({ length: 256 }, (_, code) => code) });
                    if (result.code !== 0) risky.push(name);
                } catch { risky.push(name); }
            }
        } finally { await fs.rm(dir, { recursive: true, force: true }); }
        return risky;
    }
    private replayEngine(repo: Repository): Replay {
        return new Replay(repo.path, (cwd, args, options) => this.git(cwd, args, options), value => this.log(value));
    }
    private async syncPushPrepare(repo: Repository, request: OperationRequest, remote: string, target: string): Promise<{ state: SyncPushPlan; incoming: string[]; title: string; description: string; warnings: string[]; fetched: boolean; review: SyncPushReview }> {
        if (!repo.upstream) throw new Error('当前分支没有上游；首次推送请使用普通推送并设置上游。');
        const trackingRef = await this.text(repo.path, ['rev-parse', '--symbolic-full-name', '@{upstream}']);
        const branchName = target.slice('refs/heads/'.length);
        if (trackingRef !== `refs/remotes/${remote}/${branchName}`) throw new Error(`上游 ${trackingRef} 不是推送目标 ${remote}/${branchName} 的远端跟踪引用；请在“管理分支”中检查上游配置。`);
        const known = await this.text(repo.path, ['rev-parse', '--verify', trackingRef]);
        const ancestor = async (a: string, b: string) => (await this.git(repo.path, ['--no-replace-objects', 'merge-base', '--is-ancestor', a, b], { allowed: [0, 1] })).code === 0;
        // Only fetch when the cheap probe shows the remote moved. The fetch lands in a private ref first, so a refused
        // preview leaves the tracking ref (and the reflog checked below) as it was; FETCH_HEAD is left to pull.
        const { advertised, fetched } = await this.probing(async () => {
            const advertised = await this.remoteHead(repo, remote, target);
            if (!advertised) throw new Error(`远端已没有分支 ${branchName}，本地的 ${remote}/${branchName} 只是过期的远端跟踪引用；请先点击“获取”清理已删除的远端分支，再点击“推送”重新建立上游。`);
            if (advertised === known) return { advertised, fetched: false };
            const scratch = `refs/git-desk/sync-fetch/${randomUUID()}`;
            try {
                await this.git(repo.path, ['fetch', '--no-tags', '--no-prune-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', '--', remote, `+${target}:${scratch}`], { timeout: 180000 });
                const tip = await this.text(repo.path, ['rev-parse', '--verify', scratch]);
                if (tip !== advertised) throw new Error('获取期间远端分支再次变化，请稍后重新预览。');
                if (!await ancestor(known, tip)) throw new Error(`远端分支历史已被改写（${known.slice(0, 10)} 不在新的远端提交 ${tip.slice(0, 10)} 之前，可能被强制推送）。${GitDesk.SYNC_MANUAL}`);
                const moved = await this.git(repo.path, ['update-ref', '-m', 'Git Desk: fetch for sync push', trackingRef, tip, known], { allowed: [0, 1, 128] });
                // A concurrent automatic fetch that already moved the tracking ref to the same tip is not a conflict.
                if (moved.code !== 0 && await this.text(repo.path, ['rev-parse', '--verify', '--quiet', trackingRef], [0, 1, 128]) !== tip) throw new Error('获取期间远端跟踪引用被其他操作更新，请重新预览。');
            } finally { await this.git(repo.path, ['update-ref', '-d', scratch], { allowed: [0, 1, 128] }); }
            this.fetchedAt[repo.id] = new Date().toISOString();
            return { advertised, fetched: true };
        });
        const upstream = advertised, head = repo.head, branchLabel = `${repo.branch} → ${remote}/${branchName}`;
        if (head === upstream) throw new Error('已是最新：当前分支与远端提交相同，无需同步或推送。');
        const pushOnly = await ancestor(upstream, head);
        const base = pushOnly ? upstream : await this.text(repo.path, ['--no-replace-objects', 'merge-base', head, upstream], [0, 1]);
        if (!base) throw new Error('本地分支与远端分支没有共同历史。' + GitDesk.SYNC_MANUAL);
        // One rev-list gives the commit count and the rewritten-history check.
        const rows = (await this.text(repo.path, ['--no-replace-objects', 'rev-list', `${upstream}..${head}`])).split('\n').filter(Boolean);
        const engine = this.replayEngine(repo);
        const dropped = await engine.droppedRemoteCommits(trackingRef, known, base, head, rows);
        if (dropped.length) throw new Error(`待推送的提交中有 ${dropped.length} 个曾在远端分支 ${remote}/${branchName} 上、现已不在（${dropped.slice(0, 5).map(commit => commit.slice(0, 10)).join('、')}${dropped.length > 5 ? t('git.andOthers') : ''}），远端历史可能被强制推送改写；为避免把已删除的提交重新推送上去，${GitDesk.SYNC_MANUAL}`);
        const subjects = async (range: string, limit: number) => (await this.text(repo.path, ['--no-replace-objects', 'log', `--max-count=${limit}`, '--format=%h %s（%an）', range])).split('\n').filter(Boolean);
        // 提交者不是当前身份的提交：没有引用日志时证明不了它们来自本机，这是要停下来问人的情形之一。
        const committers = async (shas: string[]) => {
            const me = /<([^>]*)>/.exec(this.utf8((await this.git(repo.path, ['var', 'GIT_COMMITTER_IDENT'], { allowed: [0, 128] })).stdout))?.[1];
            if (me === undefined || !shas.length) return { unknown: me === undefined && shas.length > 0, strangers: [] as string[] };
            const stamped = this.utf8((await this.git(repo.path, ['--no-replace-objects', 'log', '--no-walk=unsorted', '--stdin', '--format=%H%x00%ce'], { input: shas.join('\n') + '\n' })).stdout).split('\n').filter(Boolean).map(row => row.split('\0'));
            return { unknown: false, strangers: stamped.filter(([, email]) => email !== me).map(([value, email]) => `${value!.slice(0, 7)} ${email}`) };
        };
        if (pushOnly) {
            const list = await subjects(`${upstream}..${head}`, 50);
            const state: SyncPushPlan = { mode: 'push', trackingRef, head, upstream, base: upstream, commits: [], equivalent: [], merges: [], localPaths: [], added: [], removed: [], incomingLinks: [], editorAssets: false, stash: [] };
            // 远端没有新提交：就是一次快进推送（与 push 的多提交快进一致），多个本人提交照常自动继续，只有提交者不是本人时停下。
            const own = await committers(rows);
            const review: SyncPushReview = { pendingCommits: rows.length, autoProceed: !own.unknown && !own.strangers.length, stopReasons: [
                ...(own.strangers.length ? [`${own.strangers.length} 个待推提交的提交者不是当前身份（${own.strangers.slice(0, 5).join('、')}${own.strangers.length > 5 ? t('git.andOthers') : ''}）；需要用户确认它们应该推送。`] : []),
                ...(own.unknown ? ['读不到当前提交者身份，无法确认待推提交是自己的；需要用户确认。'] : []),
            ] };
            return { state, incoming: [], fetched, review, title: t('panel.icons.push.name'), warnings: [`远端没有本地缺少的提交，将直接推送 ${rows.length} 个提交。`],
                description: `${repo.name}\n${branchLabel}\n本地 HEAD：${head}\n远端最新：${upstream}\n\n待推送提交（新→旧）：\n${list.join('\n')}${rows.length > list.length ? `\n…另有 ${rows.length - list.length} 个` : ''}` };
        }
        const plan = await engine.analyze({ head, upstream, files: await engine.withoutMovedCheckouts(repo.files), includePointers: request.includePointers === true, manual: GitDesk.SYNC_MANUAL, worktreeHint: GitDesk.SYNC_WORKTREE_HINT, signing: 'sign',
            pointers: links => `本地未推送提交包含子模块指针变化（${links.slice(0, 10).join('、')}）。确认要把这些指针一起推送时，在面板提示里点“允许推送子模块指针并重新预览”（MCP 传 includePointers: true）；否则${GitDesk.SYNC_MANUAL}` });
        const { commits, equivalent, merges, localPaths, localLinks, incoming, added, removed, incomingLinks, stash, replayTrees, mergedPaths, sign } = plan;
        const received = await subjects(`${base}..${upstream}`, 50);
        const incomingCount = Number(await this.text(repo.path, ['rev-list', '--count', `${base}..${upstream}`]));
        const editorAssets = this.editorAssets(repo, [...incoming, ...stash]);
        const state: SyncPushPlan = { mode: 'replay', trackingRef, head, upstream, base, commits, equivalent, merges, localPaths, added, removed, incomingLinks, editorAssets, stash, replayTrees, mergedPaths, ...(sign ? { sign } : {}) };
        const line = (commit: { sha: string; subject: string; author: string }) => `${commit.sha.slice(0, 7)} ${commit.subject}（${commit.author}）`;
        const warnings = [
            commits.length ? `将把 ${commits.length} 个本地提交依次接到远端最新提交 ${upstream.slice(0, 10)} 之后再推送，不产生合并提交。` : `本地未推送的提交都已在远端（内容等价），将把分支移到远端最新提交 ${upstream.slice(0, 10)}，没有新提交需要推送。`,
            ...(equivalent.length ? [`跳过 ${equivalent.length} 个经补丁和树条目核对已在远端的本地提交：它们的改动已在远端，不重放。`] : []),
            ...(merges.length ? [`丢弃 ${merges.length} 个本地合并提交：已核对重新合并两侧父提交的结果与它们完全一致，没有自身改动。`] : []),
            ...(commits.length ? ['重放后的提交 SHA 会改变；提交说明、作者和作者时间保持不变，提交者为当前身份。'] : []),
            ...(sign ? [`仓库开启了提交签名（commit.gpgsign=true）：重放的 ${commits.length} 个提交会用你配置的签名密钥重新签名，执行时可能要输入密钥口令；签名失败时本地分支、暂存区和工作区都不改动。`] : []),
            `执行前会创建备份引用 refs/git-desk/backup/${repo.branch}-<时间>-<随机后缀> 指向原 HEAD ${head.slice(0, 10)}；推送成功后每个分支只保留最近 ${SYNC_BACKUPS} 个备份。`,
            `使用 reset --keep 移动分支，只更新远端改动的 ${incoming.length} 个文件；与之无关的本地改动保持不动。不会强制推送，推送被拒绝时不自动重试。`,
            ...(stash.length ? [`远端改动的文件在本地有未提交改动：移动分支前把 ${stash.length} 个文件（含关联 .meta 与全部已暂存改动）临时保存到 Stash（“Git Desk 临时保存（同步前）${repo.branch} <时间>”），移动后按原暂存状态恢复并删除这条临时 Stash；恢复有冲突时保留冲突现场和这条 Stash、不推送、不自动重试。临时保存并恢复的文件：${stash.slice(0, 20).join('、')}${stash.length > 20 ? t('git.andMore', { count: stash.length }) : ''}。`] : []),
        ];
        // Reflog-less clones cannot prove where a commit came from; someone else's committer stamp is the remaining hint.
        let strangerCount = 0, committerUnknown = false;
        if (commits.length) {
            const own = await committers(commits.map(commit => commit.sha));
            committerUnknown = own.unknown;
            const strangers = own.strangers;
            strangerCount = strangers.length;
            if (strangers.length) warnings.push(`其中 ${strangers.length} 个提交的提交者不是当前身份（${strangers.slice(0, 5).join('、')}${strangers.length > 5 ? t('git.andOthers') : ''}）；请确认它们是你尚未推送的提交，而不是远端已删除的旧提交。`);
            const holders = (await this.text(repo.path, ['--no-replace-objects', 'for-each-ref', ...commits.map(commit => `--contains=${commit.sha}`), '--format=%(refname)%00%(refname:short)%00%(worktreepath)', 'refs/heads/', 'refs/tags/'])).split('\n').filter(Boolean)
                .map(row => row.split('\0')).filter(([ref]) => ref !== `refs/heads/${repo.branch}`).map(([, name, tree]) => tree ? `${name}（工作区 ${tree}）` : name!);
            if (holders.length) warnings.push(`以下分支或标签仍包含将被重放的旧提交：${holders.slice(0, 10).join('、')}${holders.length > 10 ? t('git.andMore', { count: holders.length }) : ''}；同步后它们与远端会出现内容相同但 SHA 不同的提交，之后请把它们变基到新提交上，不要直接合并或推送。`);
        }
        if (localLinks.length) warnings.push(`已允许重放本地提交中的子模块指针变化（${localLinks.slice(0, 10).join('、')}）；只推送父仓库指针，不推送子模块、不更新子模块工作目录。`);
        if (incomingLinks.length) warnings.push(`远端更新包含子模块指针变化（${incomingLinks.slice(0, 10).join('、')}）：父仓库指针会随分支移动，但子模块工作目录不会切换，之后父仓库可能显示指针被修改；完成后请使用“同步子模块”，不要把旧指针重新提交。`);
        if (editorAssets) warnings.push('远端更新包含 Creator 资源；执行前需要保存全部场景并退出 Prefab 编辑，移动分支期间暂停资源导入，完成后刷新资源库并重新加载场景。');
        const newest = (items: { sha: string; subject: string; author: string }[]) => [...items].reverse().map(line).join('\n');
        if (mergedPaths?.length) warnings.push(`三方文本重放已预演：${mergedPaths.join('、')}；结果树 ${replayTrees![replayTrees!.length - 1]!.tree}，只生成单父提交。`);
        // 沿用推送授权自动继续的条件：多个本人提交、预演通过的三方文本重放、能干净恢复的临时 Stash、与本地无关的远端 Creator 资源都可以；
        // 只在提交者不是本人、有子模块指针变化、Creator 资源两边都改（含三方重放到资源或 .meta）、
        // 路径重叠又没有经过三方文本预演（资源与 .meta 视为一体、忽略大小写），或临时 Stash 恢复可能冲突时停下来问人。
        // 只按路径判断，不依赖 check-attr --source（Git 2.40+）。
        const key = (name: string) => name.replace(/\.meta$/i, '').toLowerCase();
        const remoteTouched = new Set((await this.remoteChangedFiles(repo, base, upstream)).map(key));
        const verified = new Set((mergedPaths ?? []).map(name => name.toLowerCase()));
        const overlapping = localPaths.filter(name => remoteTouched.has(key(name)) && !verified.has(name.toLowerCase()));
        // 资源冲突：两边都改、且是 .meta 或编辑器序列化的资源（场景、Prefab 等，脚本和文本除外）。
        const assetConflicts = [...new Set([...overlapping, ...(mergedPaths ?? [])])].filter(name => /\.meta$/i.test(name) || !editorFreePath(name));
        const stashRisks = stash.length ? await this.stashRestoreRisks(repo, stash, incoming, upstream, mergedPaths ?? [], replayTrees) : [];
        const list = (names: string[]) => `${names.slice(0, 10).join('、')}${names.length > 10 ? t('git.andMore', { count: names.length }) : ''}`;
        const stopReasons = [
            ...(strangerCount ? [`${strangerCount} 个待重放提交的提交者不是当前身份；需要用户确认它们是自己的未推送提交。`] : []),
            ...(committerUnknown ? ['读不到当前提交者身份，无法确认待重放提交是自己的未推送提交；需要用户确认。'] : []),
            ...(localLinks.length ? [`本地提交包含子模块指针变化（${list(localLinks)}，includePointers）；需要用户确认。`] : []),
            ...(incomingLinks.length ? [`远端更新包含子模块指针变化（${list(incomingLinks)}）；需要用户确认。`] : []),
            ...(assetConflicts.length ? [`本地和远端都改了 Creator 资源（${list(assetConflicts)}）；需要用户核对资源内容。`] : []),
            ...(overlapping.length ? [`本地提交与远端新改动涉及相同文件且没有经过三方文本预演（${list(overlapping)}）；需要用户核对重叠内容。`] : []),
            ...(stashRisks.length ? [`临时保存的本地改动恢复时可能冲突（${list(stashRisks)}）；需要用户确认。`] : []),
        ];
        if (stash.length && !stashRisks.length) warnings.push(`已逐个预演临时 Stash 的恢复：${stash.length} 个文件都能干净恢复。`);
        const review: SyncPushReview = { pendingCommits: rows.length, autoProceed: !stopReasons.length, stopReasons };
        return { state, incoming, fetched, review, title: '同步后推送当前分支', warnings,
            description: `${repo.name}\n${branchLabel}\n本地 HEAD：${head}\n远端最新：${upstream}\n共同基点：${base}\n\n将重放的本地提交（新→旧）：\n${commits.length ? newest(commits) : '（无）'}`
                + (equivalent.length ? `\n\n已在远端、将跳过的等价提交（新→旧，共 ${equivalent.length} 个）：\n${newest(equivalent)}` : '')
                + (merges.length ? `\n\n将丢弃的本地合并提交（无自身改动）：\n${newest(merges)}` : '')
                + `\n\n远端新提交（新→旧，共 ${incomingCount} 个）：\n${received.join('\n')}${incomingCount > received.length ? `\n…另有 ${incomingCount - received.length} 个` : ''}`
                + (stash.length ? `\n\n移动分支前临时保存、之后恢复的本地改动（${stash.length} 个）：\n${stash.slice(0, 50).join('\n')}${stash.length > 50 ? `\n…另有 ${stash.length - 50} 个` : ''}` : '')
                + `\n\n工作区将收到 ${incoming.length} 个文件的更新（见文件列表）。` };
    }

    private async syncPushRun(repo: Repository, plan: StoredPlan): Promise<void> {
        const state = plan.syncPush!, remote = plan.remote!, target = plan.target!;
        const pushArgs = ['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=check', '--', remote, `HEAD:${target}`];
        this.log('检查远端分支是否仍是预览时的提交…\n');
        const advertised = await this.remoteHead(repo, remote, target);
        if (advertised !== state.upstream) throw new Error(`远端分支在预览后又有更新（${(advertised || '已删除').slice(0, 10)}），未做任何改动；请重新预览“推送”。`);
        if (await this.text(repo.path, ['rev-parse', '--verify', state.trackingRef]) !== state.upstream) throw new Error('预览后远端跟踪引用发生变化，请重新预览。');
        if (state.mode === 'push') {
            this.log('远端没有本地缺少的提交，直接推送。\n');
            await this.git(repo.path, pushArgs, { timeout: 180000, log: true });
            await this.verifySyncedPush(repo, remote, target, state.head);
            return;
        }
        if (state.commits.length && await this.replayEngine(repo).signingRequired() !== (state.sign === true)) throw new Error('预览后提交签名设置（commit.gpgsign）变了，未做任何改动；请重新预览“推送”。');
        const touched = this.projectPaths(repo, [...plan.public.paths, ...state.stash]);
        if (state.editorAssets) await this.host.checkEditor(true, touched);
        const engine = this.replayEngine(repo);
        if (state.equivalent.length) this.log(`跳过 ${state.equivalent.length} 个已在远端的等价提交：${state.equivalent.map(commit => commit.sha.slice(0, 10)).join('、')}\n`);
        if (state.merges.length) this.log(`丢弃 ${state.merges.length} 个无自身改动的本地合并提交：${state.merges.map(commit => commit.sha.slice(0, 10)).join('、')}\n`);
        const { tip } = await engine.replay(state);
        // Same editor protection as pull, only around the step that touches files: pause imports, then refresh and soft-reload scenes.
        if (state.editorAssets) {
            try { await this.host.checkEditor(true, touched); await this.host.beforeWorktreeChange(touched); }
            catch (error) { throw new Error(message(error) + '\n本地分支、暂存区和工作区均未改动；处理完成后重新预览“推送”。'); }
        }
        let moveError: unknown, refreshFailed = false, backup = '';
        try {
            ({ backup } = await engine.move({ stash: state.stash, branch: repo.branch, head: state.head, tip, added: state.added, removed: state.removed, incoming: plan.public.paths,
                reason: 'Git Desk: backup before sync push', again: '重新预览“推送”',
                recheck: async () => {
                    const latest = await this.scopedRepo(repo.id);
                    if (latest.head !== state.head || latest.branch !== repo.branch || await this.fingerprints(latest, plan.public.paths, 'syncPush') !== plan.fingerprint) throw new Error('重放期间仓库发生变化，未移动分支；请重新预览。');
                    return engine.withoutMovedCheckouts(latest.files);
                } }));
        } catch (error) { moveError = error; }
        if (state.editorAssets) {
            try { const note = await this.host.afterWorktreeChange(touched); if (!moveError) this.log('已刷新 Creator 资源库并重新加载场景。\n'); if (note) this.log(note + '\n'); }
            catch (error) { refreshFailed = true; this.log('Creator 资源刷新失败：' + message(error) + '\n'); }
        }
        if (moveError) throw moveError instanceof StashRestoreStop ? new Error(moveError.message + '\n未推送：解决冲突并核对改动后再点“推送”（远端没有新提交时直接推送）。') : moveError;
        this.log(state.commits.length ? '推送到远端…\n' : '仅同步本地基线，无新提交需要推送。\n');
        try { if (state.commits.length) await this.git(repo.path, pushArgs, { timeout: 180000, log: true }); }
        catch (error) { throw new Error(`推送未成功完成（远端可能更新，网络超时也可能已送达）：${message(error)}\n本地分支已同步，原提交备份在 ${backup}；先核对真实远端，不自动重试。`); }
        await this.verifySyncedPush(repo, remote, target, tip);
        this.log('同步推送完成，本次未新增合并提交。\n');
        await engine.pruneBackups(repo.branch);
        if (state.incomingLinks.length) this.log(`远端更新了子模块指针（${state.incomingLinks.slice(0, 10).join('、')}），子模块工作目录未切换；请使用“同步子模块”。\n`);
        if (refreshFailed) throw new Error('推送已完成，但 Creator 资源刷新失败；请在 Creator 中手动刷新资源，不要重复推送。');
    }

    private async verifySyncedPush(repo: Repository, remote: string, target: string, expected: string): Promise<void> {
        try {
            const actual = await this.remoteHead(repo, remote, target);
            const latest = await this.repo(repo.id, true);
            if (latest.error || latest.branch !== repo.branch || latest.upstream !== repo.upstream || latest.head !== expected || actual !== expected || latest.ahead !== 0 || latest.behind !== 0
                || latest.operation || latest.files.some(file => file.conflict)) throw new Error(`本地 ${latest.head.slice(0, 10)}，远端 ${(actual || t('panel.unavailable')).slice(0, 10)}，领先 ${latest.ahead}、落后 ${latest.behind}`);
            this.log(`已核对本地与远端 ${remote}/${target.slice('refs/heads/'.length)} 均为 ${expected}，领先 0、落后 0；同步推送完成。\n`);
        } catch (error) {
            throw new Error(`同步或推送已执行，但最终核对未通过：${message(error)}。请先读取真实远端和本地状态，不要重复推送或改用 merge。`);
        }
    }

    async commitDraft(id: string, query: DraftQuery): Promise<CommitDraft> {
        if (!query || query.kind !== 'draft' || !['read', 'save'].includes(query.action)) throw new Error(t('git.invalidDraftRequest'));
        const repo = await this.repo(id);
        return query.action === 'read' ? this.drafts.read(repo.path) : this.drafts.save(repo.path, query.message, query.version);
    }

    private async mergeContext(repo: Repository): Promise<{ view: MergeState; staged: Buffer; paths: string[] }> {
        const view: MergeState = { repo: repo.id, repoVersion: repo.version, version: '', active: repo.operation === 'MERGE_HEAD', canFinish: false,
            head: repo.head, branch: repo.branch, conflicts: repo.files.filter(file => file.conflict).length, staged: null, pointers: false, message: '' };
        const empty = (reason: string) => ({ view: { ...view, reason, version: sha(JSON.stringify(view)) }, staged: Buffer.alloc(0), paths: [] });
        if (!view.active) return empty(t('git.merge.noPlainMerge'));
        const gitDir = await this.text(repo.path, ['rev-parse', '--absolute-git-dir']);
        for (const name of ['CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_LOG', 'MERGE_AUTOSTASH', 'SQUASH_MSG']) {
            if (await fs.lstat(path.join(gitDir, name)).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) return empty('存在不受支持的 Git 状态：' + name + '；请使用专门的 Git 工具。');
        }
        const metadata: Record<string, Buffer | null> = {};
        for (const name of ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE']) {
            const file = path.join(gitDir, name), stat = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
            if (!stat) { metadata[name] = null; continue; }
            if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 65536) throw new Error('合并状态文件类型异常或超过 64 KiB：' + name);
            const data = await fs.readFile(file), after = await fs.lstat(file);
            if (data.length > 65536 || after.ino !== stat.ino || after.dev !== stat.dev || after.mtimeMs !== stat.mtimeMs || after.size !== stat.size) throw new MergeStateChangedError(t('git.merge.stateFilesChanged'));
            metadata[name] = data;
        }
        const mergeHead = metadata.MERGE_HEAD && /^([a-f0-9]{40}|[a-f0-9]{64})\n?$/.exec(this.utf8(metadata.MERGE_HEAD));
        if (!mergeHead || mergeHead[1] === repo.head) return empty(t('git.merge.twoParentsOnly'));
        if (await this.text(repo.path, ['--no-replace-objects', 'cat-file', '-t', mergeHead[1]!]) !== 'commit') return empty(t('git.merge.mergeHeadNotCommit'));
        view.mergeHead = await this.revision(repo, mergeHead[1]!, true);
        if (!repo.branch || !repo.head) return empty(t('git.merge.namedBranch'));
        await this.revision(repo, repo.head, true);
        const mode = metadata.MERGE_MODE ? this.utf8(metadata.MERGE_MODE) : '';
        if (mode && mode !== 'no-ff') return empty(t('git.merge.unsupportedMode'));
        if (await this.text(repo.path, ['rev-parse', '--is-shallow-repository']) === 'true') return empty(t('git.merge.shallow'));
        if (!mode) {
            const options = { allowed: [0, 1] };
            const left = await this.git(repo.path, ['--no-replace-objects', 'merge-base', '--is-ancestor', repo.head, view.mergeHead], options);
            const right = await this.git(repo.path, ['--no-replace-objects', 'merge-base', '--is-ancestor', view.mergeHead, repo.head], options);
            if (!left.code || !right.code) return empty(t('git.merge.ancestorNoFf'));
        }
        const encoding = await this.text(repo.path, ['config', '--get', 'i18n.commitEncoding'], [0, 1]);
        if (encoding && !/^utf-?8$/i.test(encoding)) return empty(t('git.merge.utf8Only'));
        const message = metadata.MERGE_MSG ? this.utf8(metadata.MERGE_MSG) : '';
        if (message.includes('\0')) throw new Error(t('git.merge.templateNul'));
        if (message.length <= 5000) view.message = message;
        else view.messageNotice = t('git.merge.defaultTooLong');
        const config = (await this.git(repo.path, ['config', '--null', '--list'])).stdout;
        const operation = await this.conflictOperation(repo);
        const unmerged = (await this.git(repo.path, ['ls-files', '--unmerged', '-z'])).stdout;
        if (unmerged.length || view.conflicts) return empty(t('git.merge.unresolved'));
        const staged = (await this.git(repo.path, ['--no-replace-objects', 'diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '-z', repo.head, '--'])).stdout;
        const records = this.utf8(staged).split('\0'), paths: string[] = [];
        if (records.pop() !== '' || records.length % 2 !== 0) throw new Error(t('git.merge.cannotReadStaged'));
        if (records.length / 2 > 5000) return empty(t('git.merge.stagedTooLarge'));
        for (let i = 0; i < records.length; i += 2) {
            const match = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) [AMDTUXB]$/.exec(records[i]!);
            if (!match || !records[i + 1]) throw new Error(t('git.merge.cannotParseStaged'));
            this.safePath(repo, records[i + 1]!); paths.push(records[i + 1]!);
            if (match[1] === '160000' || match[2] === '160000') view.pointers = true;
        }
        view.staged = paths.length; view.canFinish = true;
        view.version = sha(JSON.stringify({ repo: repo.version, metadata: Object.entries(metadata).map(([key, value]) => [key, value && sha(value)]), config: sha(config), operation, staged: sha(staged) }));
        return { view, staged, paths };
    }

    private async mergeFile(repo: Repository, name: string, limit = 65536): Promise<Buffer> {
        const directory=await this.text(repo.path,['rev-parse','--absolute-git-dir']);
        const filename=path.join(directory,name),file=await fs.open(filename,constants.O_RDONLY | constants.O_NOFOLLOW);
        try{
            const before=await file.stat();
            if(!before.isFile() || before.nlink!==1 || before.size>limit)throw new Error('Git 合并文件类型或大小异常：'+name);
            const bytes=Buffer.alloc(before.size+1);let length=0;
            while(length<bytes.length){const r=await file.read(bytes,length,bytes.length-length,length);if(!r.bytesRead)break;length+=r.bytesRead;}
            const after=await file.stat();
            if(length!==before.size || after.size!==before.size || after.mtimeMs!==before.mtimeMs || after.ctimeMs!==before.ctimeMs)throw new MergeStateChangedError('Git 合并文件读取期间变化：'+name);
            return bytes.subarray(0,length);
        }finally{await file.close();}
    }

    private async mergeJournal(repo: Repository): Promise<{ draft: CommitDraft; session?: MergeSession }> {
        const draft=await this.mergeSessions.read(repo.path);
        if(!draft.message)return {draft};
        const value: MergeSession=JSON.parse(draft.message);
        if(!value || Object.keys(value).filter(key=>key!=='native').sort().join(',')!=='base,branch,head,index,nonce,paths,phase,policy,schema,target' || (value.native!==undefined && value.native!==true) || value.schema!==1 || !['prepared','active'].includes(value.phase) || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.nonce) || typeof value.branch!=='string' || !value.branch || value.branch.length>200 || [value.head,value.target,value.base].some(v=>typeof v!=='string'||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v)) || [value.index,value.policy,value.paths].some(v=>typeof v!=='string'||!/^[a-f0-9]{64}$/.test(v)))throw new Error(t('git.merge.sessionCorrupt'));
        return {draft,session:value};
    }

    private async mergeGuard(repo: Repository): Promise<void> {
        if(!repo.branch || !repo.head)throw new Error(t('git.merge.needLocalBranch'));
        if(await this.text(repo.path,['rev-parse','--is-shallow-repository'])==='true')throw new Error(t('git.merge.noShallow'));
        const directory=await this.text(repo.path,['rev-parse','--absolute-git-dir']);
        for(const name of ['MERGE_AUTOSTASH','CHERRY_PICK_HEAD','REVERT_HEAD','REBASE_HEAD','rebase-merge','rebase-apply','sequencer','BISECT_LOG','SQUASH_MSG']){
            if(await fs.lstat(path.join(directory,name)).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;}))throw new Error('存在不支持的 Git 状态：'+name);
        }
        for(const key of ['core.sparseCheckout','index.sparse'])if(await this.text(repo.path,['config','--type=bool','--get',key],[0,1])==='true')throw new Error(t('git.merge.noSparse'));
        if(await this.text(repo.path,['rev-parse','--shared-index-path']))throw new Error(t('git.merge.noSplitIndex'));
        const options=await this.text(repo.path,['config','--get-all','branch.'+repo.branch+'.mergeOptions'],[0,1]);
        if(options)throw new Error(t('git.merge.mergeOptions'));
        if(await this.text(repo.path,['config','--get-regexp','^merge\\..*\\.driver$'],[0,1]))throw new Error(t('git.merge.noCustomDriver'));
        const fallback=await this.text(repo.path,['config','--get','merge.default'],[0,1]);
        if(fallback && !['text','binary'].includes(fallback))throw new Error(t('git.merge.noDefaultDriver'));
        for(const child of this.repositories.filter(r=>r.id!==repo.id && inside(repo.path,r.path)))if(child.error || child.operation || child.files.length)throw new Error('子模块状态未就绪：'+child.id);
    }

    private async mergePaths(repo: Repository, head: string, target: string, base: string): Promise<string[]> {
        const paths=new Set<string>();
        for(const tip of [head,target]){
            const bytes=(await this.git(repo.path,['--no-replace-objects','diff','--name-only','--no-renames','--no-ext-diff','--no-textconv','--no-relative','--ignore-submodules=none','-z',base,tip,'--'])).stdout;
            if(bytes.length && bytes[bytes.length-1]!==0)throw new Error(t('git.merge.scopeIncomplete'));
            for(const name of this.utf8(bytes).split('\0').filter(Boolean))paths.add(name);
        }
        const result=[...paths].sort();
        if(!result.length || result.length>RECOVERY_PATHS || result.reduce((n,p)=>n+Buffer.byteLength(p),0)>96*1024)throw new Error(t('git.merge.fileCount'));
        return result;
    }

    private async mergePolicy(repo: Repository, paths: string[]): Promise<string> {
        const policy=await this.recoveryPolicy(repo,paths);
        const raw=(await this.git(repo.path,['check-attr','--stdin','-z','merge'],{input:paths.join('\0')+'\0'})).stdout;
        const fields=this.utf8(raw).split('\0');
        if(fields.pop()!=='' || fields.length!==paths.length*3)throw new Error(t('git.merge.attributesIncomplete'));
        const seen=new Set<string>();
        for(let i=0;i<fields.length;i+=3){
            if(!paths.includes(fields[i]!) || seen.has(fields[i]!) || fields[i+1]!=='merge' || !['unspecified','set','unset','text','binary'].includes(fields[i+2]!))throw new Error(t('git.merge.unsupportedAttributes'));
            seen.add(fields[i]!);
        }
        return sha(JSON.stringify([policy,sha(raw)]));
    }

    private async rebasePaths(repo: Repository, from: string, to: string): Promise<string[]> {
        const raw = this.utf8((await this.git(repo.path, ['--no-replace-objects', 'diff-tree', '-r', '--raw', '--no-commit-id', '--no-renames', '--ignore-submodules=none', '-z', from, to, '--'])).stdout);
        const fields = raw ? raw.slice(0, -1).split('\0') : [];
        if (fields.length % 2) throw new Error('无法完整读取 Rebase 路径。');
        const names: string[] = [];
        for (let i = 0; i < fields.length; i += 2) {
            const name = fields[i + 1]!;
            if (!/^:(?:000000|100644|100755) (?:000000|100644|100755) [a-f0-9]+ [a-f0-9]+ [ADM]$/.test(fields[i]!) || /(?:^|\/)(?:\.gitattributes|\.gitmodules|\.lfsconfig)$/i.test(name) || /[\r\n\ufffd]/.test(name))
                throw new Error('Rebase 仅处理普通文件，不支持子模块、链接、文件属性或特殊路径：' + name);
            this.safePath(repo, name);
            names.push(name);
        }
        return names;
    }

    private rebaseOverlap(a: string, b: string): boolean {
        a = a.normalize('NFC').toLowerCase(); b = b.normalize('NFC').toLowerCase();
        return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
    }

    private async rebasePolicy(repo: Repository, session: RebaseSession, verifyTree?: string): Promise<string> {
        const { paths } = session;
        const config = await this.text(repo.path, ['config', '--null', '--list']);
        if (/(?:^|\0)merge\.(?:default|(?:binary|text)\.driver)\n/i.test(config)) throw new Error('仓库设置了自定义默认或内建同名合并驱动。');
        if (/\b(?:core\.sparsecheckout|index\.sparse)\ntrue\0/i.test(config) || await this.text(repo.path, ['rev-parse', '--is-shallow-repository']) !== 'false') throw new Error('Rebase 不支持浅克隆或稀疏检出。');
        const flagged = this.utf8((await this.git(repo.path, ['ls-files', '-v', '-z'])).stdout).split('\0').find(line => /^[Sa-z] /.test(line));
        if (flagged) throw new Error('索引含有跳过检出或假定未变标记，不能安全 Rebase：' + flagged.slice(2));
        const ignored = this.utf8((await this.git(repo.path, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard'])).stdout).split('\0').filter(Boolean);
        if (ignored.some(name => paths.some(p => this.rebaseOverlap(p, name)))) throw new Error('Rebase 范围与忽略的本地文件重叠，未执行。');
        const attributes = this.utf8((await this.git(repo.path, ['check-attr', '-z', 'filter', 'merge', '--', ...paths])).stdout).split('\0');
        const lfsPaths = new Set<string>();
        const lfsDrivers = new Set<string>();
        for (let i = 0; i + 2 < attributes.length; i += 3) {
            const attr = attributes[i + 1], value = attributes[i + 2];
            if (value === 'lfs') {
                (attr === 'filter' ? lfsPaths : lfsDrivers).add(attributes[i]!);
                continue;
            }
            if (!(attr === 'filter' ? ['unspecified', 'unset'] : ['unspecified', 'unset', 'set', 'text', 'binary']).includes(value!)) throw new Error('Rebase 范围使用自定义过滤器或合并驱动：' + attributes[i]);
        }
        if ([...lfsDrivers].some(name => !lfsPaths.has(name))) throw new Error('Rebase 不接受未配对的 LFS 合并驱动。');
        const lfs = lfsPaths.size ? await this.rebaseUpstreamLfs(repo, session, [...lfsPaths], verifyTree) : [];
        return rebaseHash([config, attributes, ignored, lfs]);
    }

    /** 只接收未参与本地重放的上游 LFS 普通文件，不让 LFS 进入冲突处理。 */
    private async rebaseUpstreamLfs(repo: Repository, session: RebaseSession, paths: string[], verifyTree?: string) {
        let previous = session.base;
        for (const commit of session.commits) {
            const localPaths = await this.rebasePaths(repo, previous, commit);
            for (const name of paths) if (localPaths.some(local => this.rebaseOverlap(local, name)))
                throw new Error('Rebase 暂不重放本地修改的 LFS 文件：' + name);
            previous = commit;
        }
        const config = async (key: string) => this.text(repo.path, ['config', '--get', key], [0, 1]);
        const command = String.raw`(?:git-lfs|"/[a-zA-Z0-9_./ -]+/git-lfs"|/[a-zA-Z0-9_./-]+/git-lfs)`;
        for (const [key, args] of [['process', 'filter-process'], ['smudge', 'smudge -- %f'], ['clean', 'clean -- %f']]) {
            const value = await config('filter.lfs.' + key);
            if (value && !new RegExp(`^${command} ${args}$`).test(value))
                throw new Error('Rebase 不执行非标准 Git LFS 过滤命令：filter.lfs.' + key);
        }
        const media = await this.recoveryLfs(repo);
        let total = 0;
        const objects: string[] = [];
        for (const tree of [session.base, session.target]) for (const name of paths) {
            const blob = `${tree}:${name}`;
            const bytes = Number(await this.text(repo.path, ['--no-replace-objects', 'cat-file', '-s', blob], [0, 128]));
            if (bytes <= 0 || bytes >= 1024) throw new Error('Rebase 仅支持上游修改已有的标准 LFS 指针：' + name);
            const pointer = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize (0|[1-9][0-9]{0,15})\n$/.exec(
                this.utf8((await this.git(repo.path, ['--no-replace-objects', 'cat-file', 'blob', blob])).stdout));
            const size = Number(pointer?.[2]), oid = pointer?.[1];
            if (!oid || !Number.isSafeInteger(size) || size > RECOVERY_FILE_BYTES || (total += size) > RECOVERY_TOTAL_BYTES)
                throw new Error('Rebase 的 LFS 指针无效或超过本地校验上限：' + name);
            const object = path.join(media, oid.slice(0, 2), oid.slice(2, 4), oid);
            const stat = await fs.lstat(object).catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
            if (!stat?.isFile() || stat.size !== size || sha(await fs.readFile(object)) !== oid)
                throw new Error(`缺少或无法核对 ${name} 的本地 LFS 对象 ${oid.slice(0, 12)}；请先获取 LFS 对象，不自动下载。`);
            if (tree === verifyTree) {
                const absolute = this.safePath(repo, name);
                const disk = await fs.lstat(absolute);
                if (!disk.isFile() || disk.size !== size || sha(await fs.readFile(absolute)) !== oid)
                    throw new Error('Rebase 后的 LFS 工作文件与预期对象不符：' + name);
            }
            objects.push(tree, name, oid);
        }
        return objects;
    }

    private async rebaseRef(repo: Repository, ref: string): Promise<string> {
        return this.text(repo.path, ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', ref], [0, 1]);
    }

    private async beginRebaseState(repo: Repository, revision?: string) {
        if (repo.operation || !repo.branch || !repo.head || !revision || !HASH.test(revision)) throw new Error('需要干净的有名分支和固定的完整上游 SHA。');
        this.assertClean(repo);
        const gitVersion = /git version (\d+)\.(\d+)/.exec(await this.text(repo.path, ['--version']));
        if (process.platform === 'win32' || !gitVersion || +gitVersion[1]! < 2 || +gitVersion[1]! === 2 && +gitVersion[2]! < 45) throw new Error('分步 Rebase 需要能管理子进程组的 POSIX 环境及 Git 2.45+。');
        const branch = 'refs/heads/' + repo.branch, upstream = await this.text(repo.path, ['rev-parse', '--symbolic-full-name', '@{upstream}'], [0, 128]);
        if (!upstream.startsWith('refs/remotes/') || await this.rebaseRef(repo, upstream) !== revision || await this.rebaseRef(repo, revision + '^{commit}') !== revision) throw new Error('目标必须等于当前远端跟踪分支的完整 SHA；请先核对 Fetch。');
        const base = await this.text(repo.path, ['--no-replace-objects', 'merge-base', '--all', repo.head, revision], [0, 1]);
        if (!HASH.test(base) || base === revision || base === repo.head) throw new Error('只为存在唯一共同起点的分叉分支发起 Rebase；仅落后请用快进拉取。');
        const fork = await this.text(repo.path, ['--no-replace-objects', 'merge-base', '--fork-point', upstream, repo.head], [0, 1]);
        if (fork && fork !== base) throw new Error('上游跟踪引用可能改写过历史，不能用这个流程重放。');
        const rows = (await this.text(repo.path, ['--no-replace-objects', 'rev-list', '--reverse', '--parents', '--max-count=21', `${base}..${repo.head}`])).split('\n');
        let previous = base;
        const commits = rows.map(row => {
            const [commit, parent, extra] = row.split(' ');
            if (!commit || !HASH.test(commit) || parent !== previous || extra) throw new Error('本地历史含非线性提交，不能自动重放。');
            previous = commit; return commit;
        });
        if (!commits.length || commits.length > 20 || previous !== repo.head) throw new Error('一次最多重放 20 个本地提交。');
        const paths = new Set(await this.rebasePaths(repo, base, revision));
        previous = base;
        for (const commit of commits) {
            if (await this.text(repo.path, ['--no-replace-objects', 'for-each-ref', '--count=1', '--contains=' + commit, '--format=%(refname)', 'refs/remotes', 'refs/tags'])) throw new Error('提交已存在于本机跟踪的远端或标签，不能重写：' + commit);
            for (const name of await this.rebasePaths(repo, previous, commit)) paths.add(name);
            previous = commit;
        }
        if (!paths.size || paths.size > 100) throw new Error('Rebase 需要 1～100 个受影响路径，未执行。');
        const journal = await this.rebaseSessions.read(repo.path);
        const session: RebaseSession = { schema: 1, branch, head: repo.head, target: revision, base, upstream, backup: '', commits, paths: [...paths].sort() };
        if (JSON.stringify(session).length > 4500) throw new Error('Rebase 的会话记录超过安全上限。');
        const policy = await this.rebasePolicy(repo, session);
        const operation = await this.conflictOperation(repo);
        return { session, journal, policy, operation, version: rebaseHash([session, journal.version, policy, operation]) };
    }

    private async rebaseIdentity(repo: Repository, session: RebaseSession): Promise<string> {
        const gitDir = await this.text(repo.path, ['rev-parse', '--absolute-git-dir']);
        const directory = path.join(gitDir, 'rebase-merge'), stamp = await fs.lstat(directory);
        if (!stamp.isDirectory() || stamp.isSymbolicLink() || repo.branch || repo.operation !== 'rebase-merge') throw new Error('不是已启动的独立 Rebase 会话。');
        for (const [name, expected] of [['head-name', session.branch], ['onto', session.target], ['orig-head', session.head]]) {
            const file = path.join(directory, name!), stat = await fs.lstat(file);
            if (!stat.isFile() || stat.size > 1024 || (await fs.readFile(file, 'utf8')).trim() !== expected) throw new Error('Rebase 起点、分支或目标不匹配。');
        }
        for (const [ref, oid] of [[session.branch, session.head], [session.backup, session.head], [session.upstream, session.target]]) {
            if (await this.rebaseRef(repo, ref!) !== oid) throw new Error('Rebase 分支、备份或跟踪上游已移动：' + ref);
        }
        return `${stamp.dev}:${stamp.ino}:${stamp.birthtimeMs}`;
    }

    private async checkRebaseSequence(repo: Repository, session: RebaseSession): Promise<void> {
        const gitDir = await this.text(repo.path, ['rev-parse', '--absolute-git-dir']);
        const read = async (name: string) => {
            const file = path.join(gitDir, 'rebase-merge', name), stat = await fs.lstat(file);
            if (!stat.isFile() || stat.size > 128 * 1024) throw new Error('Rebase 序列无法完整安全读取。');
            return (await fs.readFile(file, 'utf8')).split('\n').filter(line => line.trim() && !line.startsWith('#'));
        };
        const lines = [...await read('done'), ...await read('git-rebase-todo')];
        let commit = 0, checked = true;
        for (const line of lines) {
            if (line === 'exec ' + REBASE_CHECK && commit) {
                // A failed check is rescheduled, so the same check can appear in done and todo.
                checked = true; continue;
            }
            const pick = /^pick ([a-f0-9]{4,64})(?: |$)/.exec(line);
            if (!checked || !pick || !session.commits[commit]?.startsWith(pick[1]!)) throw new Error('Rebase 指令并非原先确认的重放和校验序列，未执行。');
            checked = false; commit++;
        }
        if (!checked || commit !== session.commits.length) throw new Error('Rebase 指令已丢失或被改动，未执行。');
    }

    private async activeRebase(repo: Repository) {
        const journal = await this.rebaseSessions.read(repo.path);
        const session = (journal.message ? JSON.parse(journal.message) : null) as RebaseSession | null;
        if (!session || session.schema !== 1 || !session.identity || session.identity !== await this.rebaseIdentity(repo, session)) throw new Error('不是 Git Desk 已确认启动的 Rebase；不替外部操作继续或终止。');
        await this.checkRebaseSequence(repo, session);
        const stoppedCommit = await this.rebaseRef(repo, 'REBASE_HEAD');
        const step = stoppedCommit ? session.commits.indexOf(stoppedCommit) : -1;
        if (stoppedCommit && step < 0) throw new Error('当前重放提交不在已确认列表中。');
        const paths = step < 0 ? [] : await this.rebasePaths(repo, step ? session.commits[step - 1]! : session.base, stoppedCommit);
        const outside = repo.files.filter(f => !paths.includes(f.path) || f.oldPath || f.submodule || f.index === '?');
        if (outside.length) throw new Error('存在当前提交范围外的磁盘或暂存改动，继续和终止均不执行：' + outside.map(f => f.path).join('、'));
        const policy = await this.rebasePolicy(repo, session, session.target);
        const conflicts = repo.files.filter(f => f.conflict).map(f => f.path), staged = repo.files.filter(f => !f.conflict && STAGED(f)).map(f => f.path), unstaged = repo.files.filter(f => !f.conflict && UNSTAGED(f)).map(f => f.path);
        const version = rebaseHash([journal.version, policy, await this.conflictOperation(repo), await this.fingerprints(repo, session.paths)]);
        const continueReason = conflicts.length ? '还有未解决的冲突。' : unstaged.length ? '工作文件有未暂存改动。' : stoppedCommit && !staged.length ? '当前提交未留下暂存差异；不会跳过或丢弃提交。' : undefined;
        return { journal, session, stoppedCommit, conflicts, staged, unstaged, version, continueReason };
    }

    async rebaseStatus(id: string): Promise<RebaseStatus> {
        const repo = await this.repo(id, true);
        const result: RebaseStatus = { operation: repo.operation, head: repo.head, owned: false };
        if (!['rebase-merge', 'rebase-apply'].includes(repo.operation)) return result;
        try {
            const { session, version, stoppedCommit, conflicts, staged, unstaged, continueReason } = await this.activeRebase(repo);
            return { ...result, owned: true, version, branch: session.branch, originalHead: session.head, upstream: session.upstream, target: session.target, backup: session.backup, stoppedCommit, conflicts, staged, unstaged, canContinue: !continueReason, continueReason, canAbort: true };
        } catch (error) { return { ...result, reason: message(error) }; }
    }

    private async rebaseBinary(repo: Repository, name: string, conflicts: string[]) {
        if (!conflicts.includes(name)) throw new Error('请选择当前提交中仍有冲突的二进制路径。');
        const absolute = this.safePath(repo, name), index = await this.conflictIndex(repo, name);
        if (index.entries.length < 2 || index.entries.some(e => e.path !== name || !e.stage || e.mode !== '100644')) throw new Error('只接受普通非可执行二进制文件，不处理删除或特殊索引项。');
        const attrs = this.utf8((await this.git(repo.path, ['check-attr', '-z', 'filter', 'working-tree-encoding', 'ident', 'text', '--', name])).stdout).split('\0');
        if (attrs.some((value, i) => i % 3 === 2 && !(attrs[i - 1] === 'text' ? ['auto', 'unspecified', 'unset'] : ['unset', 'unspecified']).includes(value))) throw new Error('二进制文件使用内容转换或过滤器。');
        const file = await fs.lstat(absolute);
        if (!file.isFile() || file.nlink !== 1 || file.mode & 0o111 || file.size > CONTENT_LIMIT || await fs.realpath(absolute) !== absolute) throw new Error('只接受不超过 5 MiB 的普通二进制磁盘文件。');
        const buffer = await fs.readFile(absolute);
        if (!buffer.includes(0)) throw new Error('文件不是二进制内容；文本请走冲突标记解决流程。');
        const oid = this.utf8((await this.git(repo.path, ['hash-object', '--stdin', '--path=' + name], { input: buffer })).stdout).trim();
        if (index.entries.some(e => e.object === oid)) throw new Error('磁盘二进制内容仍等于原冲突一侧；这里只接受审阅过的独立生成结果。');
        return { digest: sha(buffer), size: buffer.length, oid };
    }

    private async reportRebase(repo: Repository, session: RebaseSession, result: CommandResult): Promise<void> {
        if (repo.operation === 'rebase-merge') {
            const state = await this.activeRebase(repo);
            if (result.code === 0 || result.code === 128 || !state.conflicts.length && !state.continueReason && !/execution failed/i.test(result.stderr))
                throw new Error('Git 在 Rebase 中异常停止，请检查会话和日志，不自动重试。');
            this.log(`Rebase 已暂停，尚未完成或推送。${state.continueReason || '校验步骤未通过。'}\n请读取 rebaseStatus，解决并审阅后另行继续。\n`);
            return;
        }
        if (result.code !== 0) throw new Error(result.stderr.trim() || 'Rebase 未完成，请检查现场，不要自动重试。');
        const rewritten = (await this.text(repo.path, ['--no-replace-objects', 'rev-list', '--reverse', '--parents', `${session.target}..${repo.head}`])).split('\n');
        let parent = session.target;
        if (repo.operation || 'refs/heads/' + repo.branch !== session.branch || repo.files.length || await this.rebaseRef(repo, session.upstream) !== session.target || rewritten.length !== session.commits.length || !rewritten.every(line => {
            const [oid, previous, extra] = line.split(' ');
            if (!oid || !HASH.test(oid) || previous !== parent || extra) return false;
            parent = oid; return true;
        }) || parent !== repo.head) throw new Error('Rebase 的分支、提交链、上游或磁盘未能核验；请检查现场，备份仍保留。');
        await this.rebasePolicy(repo, session, session.target);
        this.log(`已完成本地 Rebase，按序重放 ${session.commits.length} 个提交：${session.head} → ${repo.head}；未推送。\n`);
    }

    private async beginMergeState(repo: Repository, request: OperationRequest) {
        if(Object.entries(request).some(([k,v])=>v!==undefined && !['repo','version','action','revision'].includes(k)))throw new Error(t('git.merge.beginArgs'));
        await this.mergeGuard(repo);
        const version=await this.text(repo.path,['--version']),match=/^git version ([0-9]+)\.([0-9]+)/.exec(version);
        if(!match || Number(match[1])<2 || (Number(match[1])===2 && Number(match[2])<34))throw new Error(t('git.merge.needGit234'));
        const target=await this.revision(repo,request.revision || '',true);
        if(!(await this.git(repo.path,['--no-replace-objects','merge-base','--is-ancestor',target,repo.head],{allowed:[0,1]})).code)throw new Error(t('git.merge.alreadyContained'));
        const bases=(await this.text(repo.path,['--no-replace-objects','merge-base','--all',repo.head,target],[0,1])).split('\n').filter(Boolean);
        if(bases.length!==1)throw new Error(t('git.merge.uniqueBase'));
        const base=bases[0]!,paths=await this.mergePaths(repo,repo.head,target,base),objects=new Map<string,number>();
        this.assertMergeable(repo,paths,false,false);
        const headPaths=new Set<string>(),headObjects=new Map<string,{oid:string;mode:string}>();
        for(const tip of [repo.head,target,base]){
            const raw=(await this.git(repo.path,['--no-replace-objects','ls-tree','-z',tip,'--',...paths])).stdout;
            if(raw.length && raw[raw.length-1]!==0)throw new Error(t('git.merge.sourceTreeIncomplete'));
            for(const row of this.utf8(raw).split('\0').filter(Boolean)){
                const entry=/^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/.exec(row);
                if(!entry || !paths.includes(entry[3]!))throw new Error(t('git.merge.unsupportedEntries'));
                objects.set(entry[2]!,0);if(tip===repo.head){headPaths.add(entry[3]!);headObjects.set(entry[3]!,{oid:entry[2]!,mode:entry[1]!});}
            }
        }
        for(const name of paths){
            if(['.gitattributes','.gitmodules','.lfsconfig'].includes(path.posix.basename(name).toLowerCase()))throw new Error('首批不合并属性、子模块或 LFS 配置变化：'+name);
            await this.recovery.filename(repo.path,name);
            const disk=await this.recovery.readDisk(repo.path,name);
            if(!headPaths.has(name) && disk.stamp.exists)throw new Error('合并会覆盖未跟踪 / 忽略文件：'+name);
        }
        const flags=(await this.git(repo.path,['ls-files','-v','-z'])).stdout;
        if(flags.length && (flags[flags.length-1]!==0 || this.utf8(flags).split('\0').filter(Boolean).some(row=>!row.startsWith('H '))))throw new Error(t('git.merge.specialFlags'));
        const ids=[...objects.keys()],raw=(await this.git(repo.path,['--no-replace-objects','cat-file','--batch-check=%(objectname) %(objecttype) %(objectsize)'],{input:ids.join('\n')+'\n'})).stdout.toString('utf8');
        const rows=raw.split('\n');if(rows.pop()!=='' || rows.length!==ids.length)throw new Error(t('git.merge.objectMetadataIncomplete'));
        let bytes=0;
        rows.forEach((row,i)=>{const entry=/^([a-f0-9]+) blob ([0-9]+)$/.exec(row),size=Number(entry?.[2]);if(!entry || entry[1]!==ids[i] || !Number.isSafeInteger(size) || size>CONTENT_LIMIT)throw new Error(t('git.merge.sourceTooLarge'));bytes+=size;});
        if(bytes>30*1024*1024)throw new Error(t('git.merge.sourcesTooLarge'));
        const policy=await this.mergePolicy(repo,paths),index=(await this.git(repo.path,['ls-files','--stage','-z'])).stdout,journal=await this.mergeJournal(repo);
        for(const [name,expected] of headObjects){
            const disk=await this.recovery.readDisk(repo.path,name);
            if(!disk.bytes)throw new Error('干净起点的文件缺失：'+name);
            const oid=(await this.git(repo.path,['hash-object','--stdin','--path='+name],{input:disk.bytes})).stdout.toString('utf8').trim();
            if(oid!==expected.oid || (process.platform!=='win32' && !!(disk.stamp.mode & 0o111)!==(expected.mode==='100755')))throw new Error('磁盘内容 / 可执行位与 HEAD 不一致，不能记录干净起点：'+name);
        }
        const session: MergeSession={schema:1,phase:'prepared',nonce:randomUUID(),head:repo.head,target,base,branch:repo.branch,index:sha(index),policy,paths:sha(JSON.stringify(paths))};
        return {paths,session,journal,version:sha(JSON.stringify([repo.version,session.head,target,base,session.index,policy,session.paths,journal.draft.version,await this.conflictOperation(repo)]))};
    }

    private async abortMergeState(repo: Repository) {
        const journal=await this.mergeJournal(repo),session=journal.session;
        if (session?.native) {
            if (session.phase !== 'active' || repo.operation !== 'MERGE_HEAD' || repo.head !== session.head || repo.branch !== session.branch
                || this.utf8(await this.mergeFile(repo, 'MERGE_HEAD')).trim() !== session.target
                || this.utf8(await this.mergeFile(repo, 'ORIG_HEAD')).trim() !== session.head) throw new MergeStateChangedError(t('git.merge.startChanged'));
            const paths = [...new Set(repo.files.flatMap(file => file.oldPath ? [file.path, file.oldPath] : [file.path]))];
            return { session, journal, paths, version: sha(JSON.stringify([repo.version, journal.draft.version, await this.fingerprints(repo, paths), await this.conflictOperation(repo)])) };
        }
        await this.mergeGuard(repo);
        if(!session || session.phase!=='active')throw new Error(t('git.merge.noSession'));
        if(repo.operation!=='MERGE_HEAD' || repo.head!==session.head || repo.branch!==session.branch)throw new MergeStateChangedError(t('git.merge.headMismatch'));
        const mergeHead=this.utf8(await this.mergeFile(repo,'MERGE_HEAD')).trim(),original=this.utf8(await this.mergeFile(repo,'ORIG_HEAD')).trim(),mode=this.utf8(await this.mergeFile(repo,'MERGE_MODE')).trim();
        if(mergeHead!==session.target || original!==session.head || mode!=='no-ff')throw new MergeStateChangedError(t('git.merge.targetChanged'));
        const baseline=await this.mergePaths(repo,session.head,session.target,session.base);
        if(sha(JSON.stringify(baseline))!==session.paths)throw new MergeStateChangedError(t('git.merge.baseMismatch'));
        const flags=(await this.git(repo.path,['ls-files','-v','-z'])).stdout;
        if(flags.length && (flags[flags.length-1]!==0 || this.utf8(flags).split('\0').filter(Boolean).some(row=>!row.startsWith('H ')&&!row.startsWith('M '))))throw new Error(t('git.merge.specialFlagsAfter'));
        const names=new Set(baseline);
        for(const file of repo.files){
            if(file.submodule && !STAGED(file) && file.worktree==='M' && !baseline.includes(file.path))continue;
            if(file.index==='?' || file.submodule)throw new Error(t('git.merge.untrackedOrSubmodule'));
            names.add(file.path);if(file.oldPath)names.add(file.oldPath);
        }
        const paths=[...names].sort();
        if(paths.length>RECOVERY_PATHS)throw new Error(t('git.merge.tooManyFiles'));
        const stamps=await this.recovery.stamps(repo.path,paths),policy=await this.mergePolicy(repo,paths);
        if(await this.mergePolicy(repo,baseline)!==session.policy)throw new MergeStateChangedError(t('git.merge.attributesChanged'));
        const index=await this.mergeFile(repo,'index',READ_LIMIT),rows=(await this.git(repo.path,['ls-files','--stage','-z','--',...paths])).stdout;
        if(rows.length && rows[rows.length-1]!==0)throw new Error(t('git.merge.stagedObjectsIncomplete'));
        const objects=new Map<string,number>();
        for(const row of this.utf8(rows).split('\0').filter(Boolean)){
            const entry=/^100(?:644|755) ([a-f0-9]{40}|[a-f0-9]{64}) [0-3]\t([\s\S]+)$/.exec(row);
            if(!entry || !names.has(entry[2]!))throw new Error(t('git.merge.unsupportedIndexType'));objects.set(entry[1]!,0);
        }
        if(objects.size>150)throw new Error(t('git.merge.tooManyStagedObjects'));
        return {session,journal,paths,version:sha(JSON.stringify([repo.version,journal.draft.version,sha(index),sha(rows),policy,stamps,await this.conflictOperation(repo)]))};
    }

    async mergeState(id: string): Promise<MergeState> {
        if(this.task()?.status==='running')throw new Error(t('agent.taskRunningMerge'));
        const repo=await this.repo(id,true),key=repo.path+'\0'+repo.version;
        let pending=this.mergeReads.get(key);
        if(!pending){
            if(this.mergeReads.size>=4)throw new Error(t('git.merge.tooManyQueries'));
            pending=(async()=>{
                const context=await this.mergeContext(repo),view: MergeState={...context.view,canAbort:false,abortReason:t('git.merge.noMerge')};
                if(view.active){
                    try{const abort=await this.abortMergeState(repo);view.canAbort=true;view.abortReason=t('git.merge.abortWarning');view.abortVersion=abort.version;}
                    catch(error){view.abortReason=message(error);}
                }
                return view;
            })();
            this.mergeReads.set(key,pending);
        }
        try{
            const view=await pending;
            if(this.task()?.status==='running')throw new Error(t('git.compare.taskStartedReread'));
            return {...view};
        }finally{if(this.mergeReads.get(key)===pending)this.mergeReads.delete(key);}
    }

    private async selectedMerge(repo: Repository, request: OperationRequest) {
        const checked = await this.mergeContext(repo);
        if (!checked.view.canFinish) throw new Error(checked.view.reason || t('git.merge.cannotComplete'));
        if (request.mergeVersion !== checked.view.version) throw new MergeStateChangedError(t('git.merge.stateChanged'));
        if (request.paths !== undefined) throw new Error(t('git.merge.noPaths'));
        if (checked.view.pointers && request.includePointers !== true) throw new Error(t('git.merge.stagedPointers'));
        if (typeof request.message !== 'string' || !request.message.trim() || request.message.length > 5000 || request.message.includes('\0') || Buffer.from(request.message, 'utf8').toString('utf8') !== request.message) throw new Error(t('git.merge.messageInvalid'));
        return checked;
    }

    private async amendState(repo: Repository, request: OperationRequest): Promise<{ commit: CommitDetails; state: string; staged: Buffer; pointers: boolean; paths: string[] }> {
        if (!repo.head || !repo.branch || request.revision !== repo.head || !HASH.test(request.revision)) throw new Error(t('git.amend.latestOnly'));
        if (repo.operation || repo.files.some(file => file.conflict)) throw new Error(t('git.amend.finishOperation'));
        const gitDir = await this.text(repo.path, ['rev-parse', '--absolute-git-dir']);
        if (await fs.lstat(path.join(gitDir, 'sequencer')).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) throw new Error(t('git.amend.sequencer'));
        if (typeof request.message !== 'string' || !request.message.trim() || request.message.length > 5000 || request.message.includes('\0')) throw new Error(t('git.amend.messageInvalid'));
        if (Buffer.from(request.message, 'utf8').toString('utf8') !== request.message) throw new Error(t('git.amend.messageNotUtf8'));
        const encoding = await this.text(repo.path, ['config', '--get', 'i18n.commitEncoding'], [0, 1]);
        if (encoding && !/^utf-?8$/i.test(encoding)) throw new Error(t('git.amend.utf8Only'));
        const object = this.utf8((await this.git(repo.path, ['--no-replace-objects', 'cat-file', 'commit', repo.head])).stdout);
        const headerEnd = object.indexOf('\n\n');
        if (headerEnd < 0 || object.slice(0, headerEnd).split('\n').some(line => line.startsWith('encoding ') && !/^encoding utf-?8$/i.test(line))) throw new Error(t('git.amend.originalNotUtf8'));
        const commit = await this.commitDetails(repo.id, repo.head);
        if (commit.shallow) throw new Error(t('git.amend.shallow'));
        if (commit.parents.length > 1) throw new Error(t('git.amend.plainOnly'));
        const published = await this.text(repo.path, ['--no-replace-objects', 'for-each-ref', '--contains=' + repo.head, '--format=%(refname)', 'refs/remotes/']);
        if (published) throw new Error('本地远端缓存已包含此提交，不能在这里修订已共享历史：\n' + published);
        const config = (await this.git(repo.path, ['config', '--null', '--list'])).stdout;
        const refs = (await this.git(repo.path, ['--no-replace-objects', 'for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/remotes/'])).stdout;
        const staged = (await this.git(repo.path, ['--no-replace-objects', 'diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '-z', repo.head, '--'])).stdout;
        const records = this.utf8(staged).split('\0'), paths: string[] = [];
        if (records.pop() !== '' || records.length % 2 !== 0) throw new Error(t('git.amend.cannotReadStaged'));
        let pointers = false;
        for (let i = 0; i < records.length; i += 2) {
            const match = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) [AMDTUXB]$/.exec(records[i]!);
            if (!match || !records[i + 1]) throw new Error(t('git.amend.cannotParseStaged'));
            if (match[1] === '160000' || match[2] === '160000') pointers = true;
            this.safePath(repo, records[i + 1]!); paths.push(records[i + 1]!);
        }
        if (pointers && request.includePointers !== true) throw new Error(t('git.amend.stagedPointers'));
        if (!staged.length && commit.message === request.message) throw new Error(t('git.amend.nothingChanged'));
        const operation = await this.conflictOperation(repo);
        return { commit, staged, pointers, paths, state: sha(JSON.stringify({ head: repo.head, branch: repo.branch, config: sha(config), refs: sha(refs), staged: sha(staged), operation })) };
    }

    // lfs: whole-file recovery passes a set to accept filter=lfs (filled with those paths); other callers keep refusing LFS.
    private async recoveryPolicy(repo: Repository, paths: string[], lfs?: Set<string>): Promise<string> {
        const names=new Set(paths),metadata=[await this.text(repo.path,['config','--null','--list','--show-origin'])],lfsHits=new Map<string,number>();
        for(const cached of [false,true]){
            const output=(await this.git(repo.path,['check-attr',...(cached?['--cached']:[]),'--stdin','-z','filter','working-tree-encoding','ident'],{input:paths.join('\0')+'\0'})).stdout;
            if(!output.length || output[output.length-1]!==0 || !Buffer.from(output.toString('utf8'),'utf8').equals(output))throw new Error(t('git.restore.attributesIncomplete'));
            const parts=output.toString('utf8').slice(0,-1).split('\0');
            if(parts.length!==paths.length*9)throw new Error(t('git.restore.cannotReadAttributes'));
            const seen=new Set<string>();
            for(let i=0;i<parts.length;i+=3){
                const name=parts[i]!,attribute=parts[i+1]!,value=parts[i+2]!,key=name+'\0'+attribute;
                if(!names.has(name)||!['filter','working-tree-encoding','ident'].includes(attribute)||seen.has(key))throw new Error(t('git.restore.attributesInvalid'));
                if(attribute==='filter' && value==='lfs'){if(!lfs)throw new Error('此操作不处理 LFS 文件（整文件丢弃 / 恢复支持 LFS）：'+name);lfsHits.set(name,(lfsHits.get(name)||0)+1);}
                else if(!['unspecified','unset'].includes(value))throw new Error('暂不恢复自定义过滤器、ident 或编码转换文件：'+name);
                seen.add(key);
            }
            metadata.push(parts.join('\0'));
        }
        for(const [name,count] of lfsHits){if(count!==2)throw new Error('工作区与暂存区的 .gitattributes 对 LFS 的设置不一致，请先统一：'+name);lfs!.add(name);}
        return sha(JSON.stringify(metadata));
    }

    private async stashRecoverySource(repo: Repository, request: OperationRequest): Promise<{ target: string; version: string; listVersion: string }> {
        if (typeof request.stashRef !== 'string' || !/^stash@\{(?:0|[1-9][0-9]{0,2})\}$/.test(request.stashRef) || !['tracked','index','untracked'].includes(request.stashPart || '')) throw new Error(t('git.restore.chooseStash'));
        const revision = await this.revision(repo, request.revision || '', true), stashes = await this.stashes(repo.id);
        if (!stashes.some(stash => stash.ref === request.stashRef && stash.sha === revision)) throw new StashStateChangedError(t('git.restore.stashMismatch'));
        const parents = async (oid: string) => {
            const fields = (await this.text(repo.path, ['--no-replace-objects','rev-list','--parents','-n','1',oid])).split(' ');
            if (fields[0] !== oid || fields.some(field => !HASH.test(field))) throw new Error(t('git.restore.stashAncestry'));
            return fields.slice(1);
        };
        const chain = await parents(revision);
        if (chain.length !== 2 && chain.length !== 3) throw new Error(t('git.restore.stashShape'));
        const indexParents = await parents(chain[1]!);
        if (indexParents.length !== 1 || indexParents[0] !== chain[0]) throw new Error(t('git.restore.stashIndexBase'));
        if (chain[2] && (await parents(chain[2])).length) throw new Error(t('git.restore.stashUntrackedShape'));
        if (request.stashPart === 'untracked' && !chain[2]) throw new Error(t('git.restore.noUntracked'));
        const target = request.stashPart === 'tracked' ? revision : request.stashPart === 'index' ? chain[1]! : chain[2]!;
        const listVersion = sha(JSON.stringify(stashes));
        return { target, listVersion, version: sha(JSON.stringify([listVersion,request.stashRef,revision,request.stashPart,target])) };
    }

    // Whole-file recovery of filter=lfs paths: only the git-lfs filter, only canonical pointers whose object is already local,
    // so git restore smudges real content without network and a pointer is never left in the worktree.
    private async recoveryLfs(repo: Repository): Promise<string> {
        const version=await this.git(repo.path,['lfs','version'],{allowed:[0,1,128,129]}).catch(()=>undefined);
        if(!version || version.code!==0 || !/^git-lfs\//.test(this.utf8(version.stdout)))throw new Error('所选文件使用 Git LFS，但本机没有可用的 git-lfs；请安装 Git LFS 并执行 git lfs install 后重试。');
        const config=async(key:string)=>this.utf8((await this.git(repo.path,['config','--get',key],{allowed:[0,1]})).stdout).trim();
        const [process_,smudge,clean]=[await config('filter.lfs.process'),await config('filter.lfs.smudge'),await config('filter.lfs.clean')];
        // git prefers filter.lfs.process when set; --skip (git lfs install --skip-smudge) and a non-lfs process would write pointers or delete the file.
        const lfsCommand=(value:string)=>/^(\S*[\\/])?["']?([^"']*[\\/])?git-lfs(\.exe)?["']?\s/.test(value+' ') && !/(^|\s)--skip(\s|$)/.test(value);
        if(!(process_?lfsCommand(process_):lfsCommand(smudge) && lfsCommand(clean)))throw new Error('所选文件使用 Git LFS，但 filter.lfs.* 未配置为 git-lfs（或启用了 --skip 跳过下载）；请先执行 git lfs install。');
        const env=this.utf8((await this.git(repo.path,['lfs','env'],{env:{GIT_LFS_SKIP_SMUDGE:'0'}})).stdout),dir=/^LocalMediaDir=(.+)$/m.exec(env)?.[1];
        if(!dir)throw new Error(t('git.lfsNoMediaDir'));
        // smudge writes the pointer for paths outside lfs.fetchinclude / fetchexclude (git config or .lfsconfig).
        if(/^Fetch(Include|Exclude)=\S/m.test(env))throw new Error('仓库设置了 lfs.fetchinclude / lfs.fetchexclude，git-lfs 会对部分文件写出指针；请先移除该设置后再恢复 LFS 文件。');
        return dir;
    }

    private async recoverySelection(repo: Repository, request: OperationRequest): Promise<{ paths: string[]; target?: string; version: string; stashVersion?: string; bytes: number; policy: string; objects: { path: string; oid: string; mode: string; lfs?: { oid: string; size: number } }[] }> {
        const stash = request.action === 'restoreStashFiles', historical = request.action === 'restoreFiles' || stash;
        const allowed = ['repo','version','action', 'paths', ...(historical ? ['revision'] : []), ...(stash ? ['stashRef','stashPart'] : [])];
        if (Object.entries(request).some(([key,value]) => value !== undefined && !allowed.includes(key))) throw new Error(t('git.restore.formOnly'));
        let paths: string[], target: string | undefined, stashVersion: string | undefined, sourceVersion = '';
        {
            if (!Array.isArray(request.paths) || !request.paths.length || request.paths.length > RECOVERY_PATHS || request.paths.some(n=>typeof n!=='string')) throw new Error(t('git.restore.fileCount'));
            if (stash) { const source = await this.stashRecoverySource(repo,request); target=source.target; sourceVersion=source.version; stashVersion=source.listVersion; }
            else if (historical) target = await this.revision(repo,request.revision || '',true);
            const expanded = new Set(request.paths), candidates = new Set<string>();
            for (const name of request.paths) {
                await this.recovery.filename(repo.path,name);
                candidates.add(name.endsWith('.meta') ? name.slice(0,-5) : name+'.meta');
                let parent = path.posix.dirname(name);
                while (parent !== '.') {
                    candidates.add(parent+'.meta');
                    if(candidates.size>200)throw new Error(t('git.restore.tooManyCandidates'));
                    parent=path.posix.dirname(parent);
                }
            }
            if(candidates.size>200)throw new Error(t('git.restore.tooManyCandidates'));
            if(historical && candidates.size){
                const raw=(await this.git(repo.path,['--no-replace-objects','ls-tree','-z',target!,'--',...candidates])).stdout;
                if(raw.length && (raw[raw.length-1]!==0 || !Buffer.from(raw.toString('utf8'),'utf8').equals(raw)))throw new Error(t('git.restore.relatedIncomplete'));
                for(const row of raw.toString('utf8').split('\0').filter(Boolean)){
                    const match=/^([0-9]{6}) (?:blob|tree|commit) [a-f0-9]+\t([\s\S]+)$/.exec(row);
                    if(!match || !candidates.has(match[2]!))throw new Error(t('git.restore.relatedInvalid'));
                    if(match[1]!=='040000')expanded.add(match[2]!);
                }
            }else for(const file of repo.files)if(candidates.has(file.path) && UNSTAGED(file))expanded.add(file.path);
            paths = [...expanded].sort();
        }
        if (paths.length > RECOVERY_PATHS || paths.reduce((n,p)=>n+Buffer.byteLength(p,'utf8'),0)>96*1024) throw new Error(t('git.restore.relatedTooMany'));
        const names=new Set(paths),metadata: string[] = [],objects: {path:string;oid:string;mode:string;lfs?:{oid:string;size:number}}[] = [],lfsPaths=new Set<string>();
        const zeroFields=(raw: Buffer):string[]=>{
            if(raw.length && (raw[raw.length-1]!==0 || !Buffer.from(raw.toString('utf8'),'utf8').equals(raw)))throw new Error(t('git.restore.metadataIncomplete'));
            return raw.length?raw.toString('utf8').slice(0,-1).split('\0'):[];
        };
        const indexRows=zeroFields((await this.git(repo.path,['ls-files','--stage','-z','--',...paths])).stdout),indexed=new Map<string,{mode:string;oid:string}>();
        for(const row of indexRows){
            const entry=/^(100644|100755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t([\s\S]+)$/.exec(row);
            if(!entry || !names.has(entry[3]!) || indexed.has(entry[3]!))throw new Error(t('git.restore.specialEntry'));
            indexed.set(entry[3]!,{mode:entry[1]!,oid:entry[2]!});
        }
        metadata.push(...indexRows);
        const flagRows=zeroFields((await this.git(repo.path,['ls-files','-v','-z','--',...paths])).stdout),seenFlags=new Set<string>();
        for(const row of flagRows){
            const name=row.slice(2);
            if(!row.startsWith('H ') || !indexed.has(name) || seenFlags.has(name))throw new Error(t('git.restore.specialPaths'));
            seenFlags.add(name);
        }
        if(seenFlags.size!==indexed.size)throw new Error(t('git.restore.flagsMismatch'));
        metadata.push(...flagRows);
        const policy=await this.recoveryPolicy(repo,paths,lfsPaths);metadata.push(policy);
        const sources=new Map(indexed);
        if(historical){
            sources.clear();
            const rows=zeroFields((await this.git(repo.path,['--no-replace-objects','ls-tree','-z',target!,'--',...paths])).stdout);
            for(const row of rows){
                const entry=/^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/.exec(row);
                if(!entry || !names.has(entry[3]!) || sources.has(entry[3]!))throw new Error(t('git.restore.sourceNotRegular'));
                sources.set(entry[3]!,{mode:entry[1]!,oid:entry[2]!});
            }
            metadata.push(...rows);
        }
        for (const name of paths) {
            await this.recovery.filename(repo.path,name);
            if(['.gitattributes','.gitmodules'].includes(path.posix.basename(name).toLowerCase()))throw new Error('此批不恢复属性或子模块配置文件：'+name);
            const changed=repo.files.find(f=>f.path===name);
            if(changed?.conflict || changed?.submodule || changed?.oldPath || (changed && /[RCTU]/.test(changed.index+changed.worktree)))throw new Error('暂不恢复冲突、重命名、类型变化或子模块：'+name);
            if(!historical && (!changed || !['M','D'].includes(changed.worktree)))throw new Error('丢弃只处理所选未暂存的已跟踪修改 / 删除：'+name);
            if(!indexed.has(name) && (await this.recovery.readDisk(repo.path,name)).stamp.exists)throw new Error('当前路径不受索引管理，不能覆盖已有文件：'+name);
            {const source=sources.get(name);if(!source)throw new Error('恢复来源没有同路径普通文件：'+name);objects.push({path:name,...source});}
        }
        if(objects.length){
            const raw=(await this.git(repo.path,['--no-replace-objects','cat-file','--batch-check=%(objectname) %(objecttype) %(objectsize)'],{input:objects.map(o=>o.oid).join('\n')+'\n'})).stdout.toString('utf8');
            const rows=raw.split('\n');if(rows.pop()!=='' || rows.length!==objects.length)throw new Error(t('git.restore.sourceSizeIncomplete'));
            let total=0,media:string|undefined;
            for(let i=0;i<rows.length;i++){
                const entry=/^([a-f0-9]{40}|[a-f0-9]{64}) blob ([0-9]+)$/.exec(rows[i]!);let size=Number(entry?.[2]);const object=objects[i]!;
                if(!entry || entry[1]!==object.oid || !Number.isSafeInteger(size) || size>RECOVERY_FILE_BYTES)throw new Error(t('git.restore.sourceInvalid'));
                if(lfsPaths.has(object.path)){
                    media??=await this.recoveryLfs(repo);
                    const pointer=size<1024?/^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize (0|[1-9][0-9]{0,15})\n$/.exec(this.utf8((await this.git(repo.path,['--no-replace-objects','cat-file','blob',object.oid])).stdout)):null;
                    if(!pointer)throw new Error('来源不是标准 LFS 指针（可能在启用 LFS 前提交），不按 LFS 恢复：'+object.path);
                    size=Number(pointer[2]);
                    if(!Number.isSafeInteger(size) || size>RECOVERY_FILE_BYTES)throw new Error('LFS 来源文件超过 10 MiB：'+object.path);
                    const stat=await fs.stat(path.join(media,pointer[1]!.slice(0,2),pointer[1]!.slice(2,4),pointer[1]!)).catch(e=>{if(e.code==='ENOENT')return undefined;throw e;});
                    if(!stat?.isFile() || stat.size!==size)throw new Error(`本地没有 ${object.path} 的 LFS 对象 ${pointer[1]!.slice(0,12)}；请先用 Git Desk 的“获取 LFS”（lfsFetch）下载后再恢复，未写入任何文件。`);
                    if(sha(await fs.readFile(path.join(media,pointer[1]!.slice(0,2),pointer[1]!.slice(2,4),pointer[1]!)))!==pointer[1])throw new Error(`本地 LFS 对象 ${pointer[1]!.slice(0,12)} 内容损坏（${object.path}）；请删除该对象后用“获取 LFS”（lfsFetch）重新下载，未写入任何文件。`);
                    object.lfs={oid:pointer[1]!,size};
                }
                total+=size;
            }
            if(total>RECOVERY_TOTAL_BYTES)throw new Error(t('git.restore.sourceTooLarge'));
        }
        const stamps=await this.recovery.stamps(repo.path,paths);
        return { paths,target,stashVersion,objects,policy,bytes:stamps.reduce((n,s)=>n+s.size,0),version:sha(JSON.stringify([paths,target,metadata,stamps,sourceVersion])) };
    }

    private async previewCommitTree(repo: Repository, paths?: string[]): Promise<string> {
        await fs.mkdir(this.cache, { recursive: true });
        const dir = await fs.mkdtemp(path.join(this.cache, 'commit-preview-')), indexFile = path.join(dir, 'index');
        try {
            if (paths) {
                await this.git(repo.path, repo.head ? ['read-tree', repo.head] : ['read-tree', '--empty'], { indexFile });
                await this.git(repo.path, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { indexFile, input: paths.join('\0') + '\0' });
            } else {
                // write-tree 会更新索引的 cache-tree；预览只写临时副本，兼容链接工作树。
                const actual = await this.text(repo.path, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
                await fs.copyFile(actual, indexFile);
            }
            return (await this.git(repo.path, ['write-tree'], { indexFile })).stdout.toString('utf8').trim();
        } finally { await fs.rm(dir, { recursive: true, force: true }); }
    }

    private async nativeMergeState(repo: Repository, request: OperationRequest) {
        if (Object.entries(request).some(([key, value]) => value !== undefined && !['repo','version','action','revision','message','includePointers'].includes(key))) throw new Error(t('git.merge.normalArgs'));
        if (!repo.head || !repo.branch || repo.operation) throw new Error(t('git.merge.cleanLocalBranch'));
        if (!repo.head || !repo.branch) throw new Error(t('git.merge.localBranch'));
        const target = await this.revision(repo, request.revision || '', true);
        const raw = await this.git(repo.path, ['--no-replace-objects','diff','--name-only','--no-renames','-z',repo.head,target,'--']);
        const paths = this.utf8(raw.stdout).split('\0').filter(Boolean);
        if (paths.length > 5000) throw new Error(t('git.merge.previewTooLarge'));
        const pointers = (await this.git(repo.path, ['diff','--raw','--no-abbrev','--no-renames',repo.head,target,'--'])).stdout.toString('utf8');
        if (/^:(?:160000 |[0-7]+ 160000 )/m.test(pointers) && !request.includePointers) throw new Error(t('git.merge.includePointers'));
        const kept = this.assertMergeable(repo, paths, request.includePointers === true);
        const index = (await this.git(repo.path, ['ls-files','--stage','-z'])).stdout;
        const policy = sha((await this.git(repo.path, ['config','--null','--list'])).stdout);
        const journal = await this.mergeJournal(repo);
        const session: MergeSession = { native: true, schema: 1, phase: 'prepared', nonce: randomUUID(), head: repo.head, target, base: repo.head, branch: repo.branch, index: sha(index), policy, paths: sha(JSON.stringify(paths)) };
        return { paths, kept, session, journal, version: sha(JSON.stringify([repo.version, target, policy, session.index, session.paths, journal.draft.version])) };
    }

    // Cherry-pick into the worktree only: merge-tree previews the pick against the commit's parent before anything is
    // written, so conflicts refuse the plan with no partial writes. The result stays unstaged and uncommitted; the normal
    // task / commitSelected flow commits it. Gitlink changes cannot land in a worktree without touching the submodule,
    // so includePointers only lets them be skipped.
    private async cherryPickState(repo: Repository, request: OperationRequest) {
        if (Object.entries(request).some(([key, value]) => value !== undefined && !['repo','version','action','revision','mainline','includePointers'].includes(key))) throw new Error('挑拣提交只接受完整提交 revision、合并提交的 mainline 与 includePointers。');
        if (!repo.head || !repo.branch || repo.operation) throw new Error('请在无未完成操作的本地分支中挑拣提交。');
        const target = await this.revision(repo, request.revision || '', true), parents = await this.originalParents(repo, target), mainline = request.mainline;
        if (!parents.length) throw new Error('根提交没有父提交，不能挑拣。');
        if (mainline !== undefined && (parents.length < 2 || !Number.isInteger(mainline) || mainline < 1 || mainline > parents.length)) throw new Error(parents.length < 2 ? '普通提交不接受 mainline。' : `mainline 必须是 1–${parents.length} 的整数。`);
        if (parents.length > 1 && mainline === undefined) throw new Error('目标是合并提交，请指定 mainline（以第几个父提交为基准，通常为 1）。');
        const parent = parents[(mainline || 1) - 1]!;
        if ((await this.git(repo.path, ['--no-replace-objects','merge-base','--is-ancestor',target,repo.head], { allowed: [0,1] })).code === 0) throw new Error('该提交已包含在当前分支中，无需挑拣。');
        if (parents.length === 1 && /^- /m.test(await this.text(repo.path, ['--no-replace-objects','cherry',repo.head,target,parent]))) throw new Error('当前分支已有与该提交等价的改动（patch-id 相同），无需挑拣。');
        const dry = await this.git(repo.path, ['--no-replace-objects','merge-tree','--write-tree','--name-only','--no-messages','-z','--merge-base=' + parent, repo.head, target], { allowed: [0,1], timeout: 180000 });
        const fields = this.utf8(dry.stdout).split('\0'), tree = fields[0]!;
        if (dry.code) { const conflicts = [...new Set(fields.slice(1).filter(Boolean))]; throw new Error(`挑拣会产生冲突，未写入任何文件：${conflicts.slice(0, 10).join('、')}${conflicts.length > 10 ? t('git.andMore', { count: conflicts.length }) : ''}；请改用合并流程或先自行整理。`); }
        if (!HASH.test(tree)) throw new Error('无法读取挑拣预演结果。');
        const headTree = await this.text(repo.path, ['--no-replace-objects','rev-parse','--verify',repo.head + '^{tree}']);
        if (tree === headTree) throw new Error('挑拣结果与当前 HEAD 相同（改动已存在），无需挑拣。');
        const raw = this.utf8((await this.git(repo.path, ['--no-replace-objects','diff-tree','-r','-z','--raw','--no-abbrev','--no-renames',headTree,tree])).stdout).split('\0');
        const entries: { path: string; status: string; mode: string; object: string; pointer: boolean }[] = [];
        for (let i = 0; i + 1 < raw.length; i += 2) {
            const meta = raw[i]!.replace(/^:/, '').split(' '), name = raw[i + 1]!;
            if (!name || meta.length < 5) continue;
            entries.push({ path: name, status: meta[4]!, mode: meta[1]!, object: meta[3]!, pointer: meta[0] === '160000' || meta[1] === '160000' });
        }
        if (entries.length > 5000) throw new Error('挑拣结果超过 5000 个路径，请使用原生 Git。');
        const pointers = entries.filter(e => e.pointer).map(e => e.path), files = entries.filter(e => !e.pointer), paths = files.map(e => e.path);
        if (pointers.length && request.includePointers !== true) throw new Error(`挑拣含子模块指针变化：${pointers.slice(0, 10).join('、')}；工作区方式无法写入指针，明确允许 includePointers 后这些指针会被跳过。`);
        if (!paths.length) throw new Error('挑拣结果只有子模块指针变化，没有可写入工作区的文件。');
        const kept = this.assertMergeable(repo, entries.map(e => e.path), request.includePointers === true);
        // assertMergeable compares exact paths; macOS/Windows checkouts also collide on case-only differences.
        const fold = (name: string) => name.normalize('NFC').toLowerCase();
        // A case-only rename (D foo, A Foo) cannot be written to a case-insensitive worktree as two separate paths: the
        // pick would land, then the deleted spelling still resolves to the new file and the index reset hides the change.
        const spellings = new Map<string, string>(), clashes: string[] = [];
        for (const e of entries) { const key = fold(e.path), seen = spellings.get(key); if (seen !== undefined && seen !== e.path) clashes.push(`${seen} ↔ ${e.path}`); else spellings.set(key, e.path); }
        if (clashes.length) throw new Error(`挑拣含仅大小写不同的路径变化：${clashes.slice(0, 10).join('、')}；不区分大小写的工作区无法只写入不暂存，请用原生 Git 处理。`);
        const folded = new Set(paths.flatMap(name => [name, name.endsWith('.meta') ? name.slice(0, -5) : name + '.meta']).map(fold));
        const blocked = repo.files.filter(f => !f.submodule && (folded.has(fold(f.path)) || !!f.oldPath && folded.has(fold(f.oldPath)))).map(f => f.path);
        if (blocked.length) throw new Error(`${repo.name} 的本地改动与本次挑拣要改的文件重叠（含大小写或 .meta 配对）：${blocked.slice(0, 10).join('、')}；请先提交或自行整理，插件不会自动 stash 或丢弃。`);
        const occupied = await this.replayEngine(repo).occupied(files.filter(e => e.status === 'A').map(e => e.path), files.filter(e => e.status === 'D').map(e => e.path));
        if (occupied.length) throw new Error(`要写入的文件在本地已有同名未跟踪或忽略文件：${occupied.slice(0, 10).join('、')}${occupied.length > 10 ? t('git.andOthers') : ''}；请先移走或备份。`);
        return { target, parent, parents, tree, files, paths, pointers, kept, version: sha(JSON.stringify([repo.version, target, mainline || 0, tree, entries, request.includePointers === true])) };
    }
    // Compares each written path with the dry-run tree, through the same clean filters Git uses for status.
    private async cherryPickMismatch(repo: Repository, files: { path: string; status: string; mode: string; object: string }[]): Promise<string[]> {
        const wrong: string[] = [], regular: typeof files = [];
        for (const file of files) {
            const stat = await fs.lstat(this.safePath(repo, file.path)).catch(e => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; });
            // A deleted file may become the parent directory of paths this pick adds (file → directory).
            if (file.status === 'D') { if (stat && !(stat.isDirectory() && files.some(other => other.status !== 'D' && other.path.startsWith(file.path + '/')))) wrong.push(file.path); continue; }
            if (!stat) { wrong.push(file.path); continue; }
            if (file.mode === '120000') { if (!stat.isSymbolicLink() || await fs.readlink(this.safePath(repo, file.path)) !== this.utf8((await this.git(repo.path, ['cat-file', 'blob', file.object])).stdout)) wrong.push(file.path); continue; }
            if (!stat.isFile()) { wrong.push(file.path); continue; }
            regular.push(file);
        }
        if (regular.length) {
            const hashes = this.utf8((await this.git(repo.path, ['hash-object', '--stdin-paths'], { input: regular.map(f => f.path).join('\n') + '\n', timeout: 180000 })).stdout).trim().split('\n');
            regular.forEach((file, i) => { if (hashes[i] !== file.object) wrong.push(file.path); });
        }
        return wrong;
    }

    async prepare(request: OperationRequest): Promise<Plan> {
        const metrics: OperationMetrics = { elapsedMs: 0, gitCalls: 0, gitMs: 0, networkGitMs: 0 }, started = Date.now();
        return this.metricsContext.run(metrics, async () => {
            const holder: { session?: ProjectUpdateSession } = {};
            let plan: Plan;
            try { plan = await this.prepareImpl(request, holder); }
            catch (error) { holder.session?.stop(); throw error; }
            if (holder.session) this.keepUpdateSession(plan.token, holder.session);
            metrics.elapsedMs = Date.now() - started;
            return { ...plan, metrics: { ...metrics } };
        });
    }

    // 整体更新预览留下的进程：只留最新一份；按计划执行时接着用，见 openProjectUpdateSession。
    private updateSession?: { token: string; session: ProjectUpdateSession };
    private keepUpdateSession(token: string, session: ProjectUpdateSession): void {
        this.updateSession?.session.stop();
        this.updateSession = { token, session };
    }
    private takeUpdateSession(token: string): ProjectUpdateSession | undefined {
        const kept = this.updateSession;
        if (!kept) return undefined;
        this.updateSession = undefined;
        if (kept.token === token) return kept.session;
        kept.session.stop();
        return undefined;
    }

    private async prepareImpl(request: OperationRequest, holder: { session?: ProjectUpdateSession } = {}): Promise<Plan> {
        this.host.assertAvailable?.();
        if (this.taskState?.status === 'running') throw new Error(t('git.taskAlreadyRunning'));
        if (!ACTIONS.has(request.action)) throw new Error(t('git.unsupportedOperation'));
        if (request.keepWorktree === true) throw new Error('推送必须先更新当前本地分支，已停用 keepWorktree；请先解决同步阻止项再推送。');
        if (request.reopenPrefab !== undefined && request.action !== 'pull') throw new Error('reopenPrefab 只用于快进拉取（pull）。');
        const repo = await this.operationRepo(request.repo, request.action);
        if (request.version !== repo.version) throw new FileStateChangedError(t('git.repoStateChanged'));
        if (repo.operation && !['fetch', 'fetchAll', 'lfsFetch', 'resolveConflict', 'finishMerge', 'abortMerge', 'continueRebase', 'abortRebase', 'stageRebaseBinary'].includes(request.action)) throw new Error('请先完成现有 Git 操作：' + repo.operation);
        if (repo.files.some(f => f.conflict) && !['stage', 'unstage', 'fetch', 'fetchAll', 'lfsFetch', 'resolveConflict', 'abortMerge', 'continueRebase', 'abortRebase', 'stageRebaseBinary'].includes(request.action)) throw new Error(t('git.resolveConflictsFirst'));
        const paths: string[] = [], warnings: string[] = [], generalWarnings: string[] = [], warningKeys: Record<string, string> = {};
        // key：说明的稳定编号，已阅按编号记，改措辞不再重新显示；含义变了就换编号。
        const guidance = (text: string, key?: string) => { warnings.push(text); generalWarnings.push(text); if (key) warningKeys[text] = key; };
        let expectedTree: string | undefined;
        let directIndexAction: Plan['directIndexAction'];
        let title = '', description = '', remote: string | undefined, target: string | undefined, stashVersion: string | undefined, branchState: string | undefined, amendState: string | undefined, patch: string | undefined, tagPayload: string | undefined, mergeState: string | undefined, recoveryState: string | undefined;
        let projectUpdate: ProjectUpdatePreview | undefined;
        let syncPush: SyncPushPlan | undefined;
        let syncPushReview: SyncPushReview | undefined;
        let pushCommits: PushCommit[] | undefined, pushBase: string | undefined;
        let descriptionSummary: string | undefined, repositories: string[] | undefined, repeatConfirmationKey: string | undefined;
        let forkTool: ForkToolPreview | undefined;
        let reopenPrefab: { uuid: string; name: string } | undefined, alwaysConfirm = false;
        if (request.action === 'forkResetPreferred' || request.action === 'forkSmartGit' || request.action === 'forkResetDev') {
            if (Object.entries(request).some(([key, value]) => value !== undefined && !['repo', 'version', 'action', 'branch', 'remote'].includes(key))) throw new Error(t('git.fork.argsOnly'));
            await this.host.checkEditor(true);
            forkTool = await previewForkTool(this.root, this.cache, request.action, { branch: request.branch || '', remote: request.remote },
                (cwd, args, allowed) => this.git(cwd, args, { allowed, timeout: 180000 }));
            title = forkToolNames[request.action];
            descriptionSummary = '范围：当前 Creator 项目主仓库及已初始化子模块。\n目标分支：' + forkTool.branch;
            repositories = forkTool.targets.map(entry => entry.id + ' → ' + entry.branch + ' · ' + entry.revision + (entry.remote ? ' · ' + entry.remote : t('panel.sync.remoteLocal')));
            description = descriptionSummary + '\n' + repositories.join('\n');
            paths.push(...forkTool.targets.flatMap(entry => [...entry.affected, ...entry.clean].map(name => (entry.id === '.' ? '' : entry.id + '/') + name)));
            for (const entry of forkTool.skipped) warnings.push('本次跳过：' + entry.id + ' · ' + entry.detail);
            if (request.action !== 'forkSmartGit') warnings.push('将覆盖目标本地分支的独有提交、暂存区和已跟踪文件修改' + (request.action === 'forkResetDev' ? '，并清理列出的未跟踪文件' : '') + '。写入前先把原 HEAD、被覆盖的本地分支、暂存区和磁盘内容' + (request.action === 'forkResetDev' ? '（含要清理的未跟踪文件）' : '') + '存成 refs/git-desk/backup/fork-<时间>/<仓库>/ 下的引用，不用 Stash、不动工作区；每个仓库保留最近 5 次。恢复：git checkout <引用> -- <路径>。');
            if (request.action === 'forkResetDev') warnings.push(t('git.fork.cleanWarning'));
            guidance(t('git.fork.nativeNote'));
            guidance(t('git.fork.fixedTargetNote'));
            guidance(t('git.fork.independentNote'));
        } else if (request.action === 'updateAll') {
            if (Object.entries(request).some(([key, value]) => value !== undefined && !['repo', 'version', 'action', 'conflictChoice'].includes(key))) throw new Error(t('git.update.argsOnly'));
            const choice = request.conflictChoice === undefined ? undefined : this.conflictChoice(request.conflictChoice);
            holder.session = await openProjectUpdateSession(this.root, this.cache);
            const preview = holder.session.preview;
            if (choice && !preview.entries.some(entry => entry.id === choice.id && entry.state)) throw new Error(`仓库 ${choice.id} 当前不可读取，不能按选择更新；请重新读取项目更新。`);
            // The preview does not fetch: the estimate comes from remote refs already on disk. Only open scenes and
            // prefabs it may rewrite stop the plan; execution checks the exact list again after fetching.
            const editor = await this.updateEditorCheck(preview.touched ? this.rootPaths(preview.touched) : undefined);
            if (editor.note) warnings.push(editor.note);
            reopenPrefab = editor.prefab;
            // 确认一次后折叠进操作说明（编号固定，不随 Prefab 名变化）；gitdesk.updateConfirm=always 时每次都弹框。
            if (reopenPrefab) guidance(`这次会改到正在编辑的 Prefab，它没有未保存改动：执行时先关闭 Prefab「${reopenPrefab.name}」，更新并刷新资源后重新打开，按节点路径恢复选中。关闭后若发现底层场景有未保存改动，则停止、不写入任何仓库。`, 'updateAll.reopenPrefab');
            // gitdesk.updatePreviewFetch=true：预览已获取远端并做了冲突预检，会冲突的仓库在确认前就列出来（每次都显示）。
            for (const [id, files] of Object.entries(preview.conflicts || {})) {
                const shown = files.slice(0, 10).join('、') + (files.length > 10 ? t('git.andMore', { count: files.length }) : '');
                warnings.push(`仓库 ${id} 这次不会更新：这些文件的本地未提交改动和远端改到同一处：${shown}。确认后其他仓库照常更新；结果里可以对它选“保留我的”或“用远端的”，也可以先提交或 Stash 这些改动再更新。`);
            }
            alwaysConfirm = (await this.text(this.root, ['config', '--get', 'gitdesk.updateConfirm'], [0, 1])).trim().toLowerCase() === 'always';
            projectUpdate = { ...preview, ...(choice ? { resolve: [choice] } : {}) }; delete projectUpdate.touched; delete projectUpdate.fetched; delete projectUpdate.conflicts;
            if (choice) {
                const shown = choice.files.slice(0, 10).join('、') + (choice.files.length > 10 ? t('git.andMore', { count: choice.files.length }) : '');
                warnings.push(choice.side === 'remote'
                    ? `仓库 ${choice.id} 用远端的：${shown} 改成这次更新的版本，你在这些文件上的本地改动（含已暂存和未跟踪内容）会从工作区移走。移走前先整体保存到一条 Stash（“Git Desk 冲突备份（用远端的）…”），更新后保留不删，需要时可从 Stash 列表恢复。`
                    : `仓库 ${choice.id} 保留我的：${shown} 保持你本地的内容，远端对这些文件的改动只进新提交、不进工作区，更新后这些文件会显示为本地修改（原来的暂存状态不保留）。原改动也先保存到一条 Stash（“Git Desk 冲突备份（保留我的）…”），更新后保留不删。`);
                warnings.push('这个选择只针对上次列出的冲突文件，以及当时的提交和远端版本：执行时如果冲突文件、本地提交或远端有变化，此仓库仍不更新，并重新列出冲突，不会按旧选择处理。其他仓库照常更新。');
            }
            title = t('panel.update.allTitle');
            descriptionSummary = t('git.update.summary');
            repositories = projectUpdate.entries.map(entry => entry.id + ' · ' + (entry.branch || t('git.update.detachedUnavailable')) + (entry.detail ? ' · ' + entry.detail : ''));
            // 未初始化、读不到的仓库不再每次进确认框：仓库列表里写着，执行结果里各占一行（未初始化 / 未完成）。
            for (const entry of projectUpdate.entries) {
                // Same text every run, so it is shown once, folded under 操作说明 after it is confirmed.
                if (!entry.detail && !entry.branch) guidance('仓库 ' + entry.id + ' 处于游离 HEAD：更新时附着到 .gitmodules 为它指定的分支；没指定时用优先分支（git config gitdesk.preferredBranch，未设置为 dev）；都不存在时选远端最新提交所在分支，无法唯一确定时只报告失败。', 'updateAll.detached:' + entry.id);
            }
            description = '更新当前 Creator 项目主仓库及已初始化子模块，不受当前所选子仓库限制。\n' + projectUpdate.entries.map(entry => entry.id + ' · ' + (entry.branch || t('git.update.detachedUnavailable')) + (entry.detail ? ' · ' + entry.detail : '')).join('\n');
            if (preview.fetched) guidance('预览已获取远端并预判了本地改动冲突（git config gitdesk.updatePreviewFetch）；确认后仍会再获取、再核对一次，目标变化时以执行时为准。各仓库独立执行，失败不会自动合并、重试或撤回已完成仓库。', 'updateAll.network.fetched');
            else guidance('确认后才联网获取并检查最新目标。预览尚未获取远端，不代表已确定最终提交；各仓库独立执行，失败不会自动合并、重试或撤回已完成仓库。', 'updateAll.network');
            guidance('本地分支与上游分叉时：经补丁与树条目或最终内容核对已在上游的本地提交跳过；无自身改动的本地合并提交丢弃；其余本地独有提交在不重叠、或普通文本三方预演无冲突时按原顺序重放到上游最新提交之后（保留说明与作者，SHA 改变），核对结果后用备份引用 refs/git-desk/backup/<分支>-<时间>-<随机后缀> 保留原 HEAD，再用 reset --keep 移动分支，不推送。上游要更新的文件在本地有未提交改动时，移动前临时保存到 Stash（“Git Desk 临时保存（同步前）<分支> <时间>”，含关联 .meta 与已暂存改动），移动后按原暂存状态恢复并删除；恢复冲突时保留冲突现场和这条 Stash，不自动重试。重叠或无法证明安全时只停止该仓库，列出重叠的提交与文件，其他仓库继续。', 'updateAll.diverged');
            guidance('沿用 Fork 脚本：已附着仓库更新当前分支的上游，不会切换已附着仓库的分支；游离 HEAD 依次按 .gitmodules 指定分支、优先分支（gitdesk.preferredBranch，默认 dev）、最新提交所在分支选择并附着，无法唯一确定时报告失败。不更新未初始化子模块。', 'updateAll.branches');
            guidance('为保留与更新重叠的本地编辑，必要时临时 Stash（含相关已暂存和未跟踪路径），完成后恢复暂存状态并清理本次临时记录。写入前先在副本上模拟恢复：会和更新冲突的仓库不更新，列出冲突文件，其他仓库照常；没能预判到的恢复冲突仍保留 Stash 和现场，禁止盲目重试；不创建独立文件备份。', 'updateAll.stash');
            guidance('可能改变主仓库与子模块的版本对应关系；不会自动提交或推送指针。沿用 Git hooks / 过滤器。这次会改到的场景和 Prefab 需先保存并退出编辑（预览按本地已有的远端记录预估，执行时获取后再按确切文件检查一次），避免其他工具同时改动项目。', 'updateAll.editor');
        } else if (request.action === 'merge') {
            await this.host.checkEditor(true);
            const state = await this.nativeMergeState(repo, request);
            paths.push(...state.paths); target = state.session.target; mergeState = state.version;
            title = t('git.merge.title');
            description = t('git.merge.preview', { name: repo.name, branch: repo.branch, head: repo.head, target });
            warnings.push(t('git.merge.nativeNote'));
            if (request.includePointers) warnings.push(t('git.merge.pointersAllowed'));
            if (state.kept.length) warnings.push(t('git.merge.keptChanges', { count: state.kept.length, paths: state.kept.slice(0, 10).join('、'), more: state.kept.length > 10 ? ' 等' : '' }));
        } else if (request.action === 'cherryPick') {
            await this.host.checkEditor(true);
            const state = await this.cherryPickState(repo, request), info = await this.commitDetails(repo.id, state.target);
            paths.push(...state.paths); target = state.target; mergeState = state.version;
            const count = (status: string) => state.files.filter(f => f.status === status).length;
            title = '挑拣提交到工作区';
            description = `${repo.name} · ${repo.branch}\n当前提交：${repo.head}\n挑拣提交：${state.target}\n说明：${info.subject.slice(0, 200)}\n作者：${info.author.name} <${info.author.email}> · ${info.author.date}${state.parents.length > 1 ? `\n合并提交，以第 ${request.mainline} 个父提交为基准：${state.parent}` : ''}\n写入 ${state.paths.length} 个文件（新增 ${count('A')}、修改 ${state.paths.length - count('A') - count('D')}、删除 ${count('D')}）`;
            guidance('只写入工作区，不暂存、不提交；之后请用 git_desk_task_start 登记这些文件，再用 commitSelected 提交。新增文件会显示为未跟踪。');
            guidance('已用 merge-tree 预演确认无冲突；执行 cherry-pick --no-commit 后把这些路径的索引恢复到 HEAD 并清除挑拣状态。不自动 stash、获取、推送或更新子模块；失败时保留现场，不自动重试或回滚。');
            if (state.pointers.length) warnings.push(`跳过 ${state.pointers.length} 个子模块指针变化（不会写入）：${state.pointers.slice(0, 10).join('、')}；如需请在子模块内自行检出后再提交指针。`);
            const special = state.paths.filter(name => /(?:^|\/)\.(?:gitattributes|gitmodules|lfsconfig)$/i.test(name));
            if (special.length) warnings.push(`包含 Git 配置文件：${special.join('、')}；写入后可能改变过滤器、子模块或 LFS 行为，请核对。`);
            if (state.paths.some(name => name.startsWith('assets/') || name.endsWith('.meta'))) warnings.push('涉及 Creator 资源：写入期间暂停资源监听，完成后刷新资源数据库；请先保存场景并退出 Prefab 模式。');
            if (state.kept.length) warnings.push(`保留 ${state.kept.length} 个与挑拣内容不重叠的本地改动：${state.kept.slice(0, 10).join('、')}${state.kept.length > 10 ? t('git.andOthers') : ''}。`);
        } else if (isRebaseAction(request.action)) {
            const start = request.action === 'beginRebase';
            if (start ? request.rebaseVersion !== undefined || request.paths !== undefined : request.revision !== undefined || !/^[a-f0-9]{64}$/.test(request.rebaseVersion || '')) throw new Error('请使用对应 Rebase 入口的参数和最新版本。');
            await this.host.checkEditor(true);
            if (start) {
                const state = await this.beginRebaseState(repo, request.revision);
                const { session } = state;
                paths.push(...session.paths); target = session.target; mergeState = state.version;
                title = '开始分步 Rebase（本地）';
                description = `${session.branch}\n原 HEAD：${session.head}\n固定上游：${session.upstream} → ${target}\n将按原顺序重放：\n${session.commits.join('\n')}`;
                guidance('原提交 SHA 会变化；写入前保留原 HEAD 的备份引用。不自动推送、跳过提交或解决冲突。');
            } else {
                const state = await this.activeRebase(repo);
                if (state.version !== request.rebaseVersion) throw new Error('Rebase 状态已改变，请重新读取。');
                const { session } = state;
                target = session.target;
                const binary = request.action === 'stageRebaseBinary';
                if (binary ? request.paths?.length !== 1 : request.paths !== undefined) throw new Error('仅标记二进制时传一个路径；继续和终止必须核对整个索引及工作区。');
                if (binary) {
                    const name = request.paths![0]!, result = await this.rebaseBinary(repo, name, state.conflicts);
                    paths.push(name); mergeState = rebaseHash([state.version, result]);
                    title = '暂存独立生成的二进制冲突结果';
                    description = `${name}\n${result.size} 字节\nSHA-256：${result.digest}\nGit blob：${result.oid}`;
                    guidance('只暂存当前磁盘文件并解除该路径的冲突；不生成、覆盖或选择任意一侧，不继续 Rebase。请先验证产物与源文件相符。');
                } else {
                    const abort = request.action === 'abortRebase';
                    if (!abort && state.continueReason) throw new Error(state.continueReason);
                    paths.push(...session.paths); mergeState = state.version;
                    title = abort ? '终止 Git Desk Rebase（丢弃本次决议）' : '继续 Git Desk Rebase（核对整个索引）';
                    description = `${session.branch}\n当前 HEAD：${repo.head}\n当前重放：${state.stoppedCommit || '校验步骤'}\n原 HEAD：${session.head}\n上游：${target}\n备份：${session.backup}\n暂存：${state.staged.join('、') || t('panel.none')}`;
                    if (abort) guidance('将丢弃本次重放的结果及以下当前路径的修改（含已解决的内容），恢复原分支和 HEAD：' + (repo.files.map(f => f.path).join('、') || '无额外工作区修改'));
                    else guidance('提交当前已暂存的决议，继续重放剩余提交；再次冲突或校验失败时停住。不推送。');
                }
            }
        } else if(request.action==='beginMerge'  || request.action==='abortMerge'){
            await this.host.checkEditor(true);
            if(request.action==='beginMerge'){
                const state=await this.beginMergeState(repo,request);paths.push(...state.paths);target=state.session.target;mergeState=state.version;
                title=t('git.merge.beginTitle');
                description=t('git.merge.beginPreview', { name: repo.name, branch: repo.branch, head: repo.head, target, base: state.session.base });
                guidance('要求主仓库干净（与合并无关的子模块指针差异和子模块内部改动不影响）；不会自动 stash、获取远端或推送。使用 ort、no-ff、no-commit，即使可快进也保留普通合并的待确认阶段，不自动生成提交。');
                guidance(t('git.merge.beginRenameNote'));
                guidance(t('git.merge.beginConflictNote'));
            }else{
                if(Object.entries(request).some(([k,v])=>v!==undefined && !['repo','version','action','mergeVersion'].includes(k)))throw new Error(t('git.merge.abortArgs'));
                const state=await this.abortMergeState(repo);
                if(request.mergeVersion!==state.version)throw new MergeStateChangedError(t('git.merge.abortSnapshotChanged'));
                paths.push(...state.paths);target=state.session.target;mergeState=state.version;
                title=t('git.merge.abortTitle');
                description=t('git.merge.abortPreview', { name: repo.name, branch: state.session.branch, head: state.session.head, target });
                guidance(t('git.merge.abortScopeNote'));
            }
            warnings.push(t('git.merge.abortNoBackupNote'));
            guidance(t('git.merge.abortSaveNote'));
        } else if (request.action==='discardLines') {
            await this.host.checkEditor(true);
            const state=await this.discardLineState(repo,request);paths.push(state.name);patch=state.patch;recoveryState=state.version;
            title=t('git.lines.discardTitle');
            description=repo.name+' · '+state.name+'\n选中 '+request.lines!.ids.length+' 个变更行；下方是将应用到磁盘的撤销补丁。\n只撤销这些未暂存行，不创建备份；整个索引和未选中内容保留。';
            guidance(t('git.lines.discardBaseNote'));
            guidance(t('git.lines.discardScopeNote'));
            guidance(t('git.lines.discardSaveNote'));
            guidance(t('git.lines.discardApplyNote'));
            await this.git(repo.path,[...DISCARD_LINE_APPLY,'--check','-'],{input:patch});
        } else if (['discardFiles','restoreFiles','restoreStashFiles'].includes(request.action)) {
            await this.host.checkEditor(true);
            const selected=await this.recoverySelection(repo,request); paths.push(...selected.paths);target=selected.target;recoveryState=selected.version;
            title=request.action==='discardFiles'?t('git.restore.discardTitle'):request.action==='restoreStashFiles'?t('git.restore.stashTitle'):t('panel.icons.file-menu-restore.name');
            if(request.action==='restoreStashFiles'){
                stashVersion=selected.stashVersion;
                warnings.push('固定 Stash：'+request.stashRef+' · '+request.revision+'；快照部分：'+(request.stashPart==='tracked'?t('git.restore.partTracked'):request.stashPart==='index'?t('git.restore.partIndex'):t('panel.files.stashUntracked'))+'。只取该快照的完整文件，不执行 stash apply / pop，不恢复原暂存状态，保留整个 Stash。');
                guidance(t('git.restore.stashPartNote'));
            }
            description=t('git.restore.preview', { name: repo.name, source: target || '当前暂存区（不是 HEAD）' });
            warnings.push(t('git.restore.overwriteNote'));
            guidance(t('git.restore.scopeNote'));
            guidance(t('git.restore.hooksNote'));
            if(selected.objects.some(o=>o.lfs))guidance('LFS 文件：'+selected.objects.filter(o=>o.lfs).map(o=>o.path).join('、')+'。由 git-lfs 从本地对象写出实际内容（不联网），写后按 LFS 对象 sha256 与大小核对，不会留下指针文件。');
            guidance('操作期间避免其他工具修改文件、索引、配置或目录；支持 Git LFS（对象须已在本地），不支持其他过滤器、符号链接、硬链接、子模块、稀疏条目、未跟踪文件清理与 Git 操作中恢复。');
        } else if (['addRemote', 'setRemoteUrl', 'setRemotePushUrl', 'resetRemotePushUrl'].includes(request.action)) {
            description = repo.name + '\n' + await this.remoteStore(repo).preview(request);
            title = request.action === 'addRemote' ? t('git.remotes.addTitle') : request.action === 'resetRemotePushUrl' ? t('git.remotes.resetPushTitle') : request.action === 'setRemotePushUrl' ? t('panel.icons.remote-set-push.name') : t('panel.icons.remote-set-fetch.name');
            guidance(t('git.remotes.configNote'));
            guidance(t('git.remotes.sameRepoNote'));
            guidance(t('git.remotes.lockNote'));
        } else if (request.action === 'createTag' || request.action === 'deleteTag') {
            const ref = await this.tagRef(repo, request.tag), existing = await this.tagObject(repo, ref);
            if (request.action === 'createTag') {
                if (existing) throw new Error(t('git.tags.exists'));
                target = await this.tagCommit(repo, request.revision);
                if (request.tagKind !== 'lightweight' && request.tagKind !== 'annotated') throw new Error(t('git.tags.chooseKind'));
                if (request.tagKind === 'annotated') {
                    if (typeof request.message !== 'string' || !request.message.trim() || request.message.length > 5000 || request.message.includes('\0')) throw new Error(t('git.tags.messageInvalid'));
                    const ident = await this.text(repo.path, ['var', 'GIT_COMMITTER_IDENT']);
                    if (!/^[^\n\r\0]+ <[^\n\r\0<>]+> \d+ [+-]\d{4}$/.test(ident)) throw new Error(t('git.tags.noIdent'));
                    tagPayload = `object ${target}\ntype commit\ntag ${request.tag}\ntagger ${ident}\n\n${request.message}`;
                    description = t('git.tags.annotatedPreview', { name: repo.name, tag: request.tag, ref, target, ident, message: request.message });
                } else {
                    if (request.message) throw new Error(t('git.tags.lightweightNoMessage'));
                    description = t('git.tags.lightweightPreview', { name: repo.name, tag: request.tag, ref, target });
                }
                title = t('panel.icons.tag-create.name');
                guidance(t('git.tags.createNote'));
                guidance(t('git.tags.unsignedNote'));
            } else {
                if (!existing || request.tagObject !== existing) throw new Error(t('git.tags.tagChanged'));
                target = existing;
                const type = await this.text(repo.path, ['--no-replace-objects', 'cat-file', '-t', existing]);
                const commit = await this.git(repo.path, ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', '--end-of-options', existing + '^{commit}'], { allowed: [0, 1] });
                title = t('panel.icons.tag-delete.name');
                description = t('git.tags.deletePreview', { name: repo.name, tag: request.tag, ref, existing, type, commit: commit.code ? '不指向可解析的提交' : commit.stdout.toString('utf8').trim() });
                guidance(t('git.tags.deleteNote'));
                warnings.push(t('git.tags.lastRefNote'));
            }
            guidance(t('git.tags.atomicNote'));
            guidance(t('git.tags.hooksNote'));
        } else if (request.action === 'resolveConflict') {
            await this.host.checkEditor(['stage2', 'stage3', 'edited'].includes(request.resolution?.mode || ''));
            const view = await this.selectedResolution(repo, request);
            paths.push(view.path);
            const side = request.resolution!.mode;
            if (side === 'submodule') {
                const choice = view.submodule!.choices.find(value => value.commit === request.resolution!.commit)!;
                title = '记录子模块指针并标记冲突已解决';
                description = `${repo.name}\n子模块：${view.path}\n记录为：${choice.commit}（${choice.label}）\n`
                    + view.stages.map(stage => `stage ${stage.stage}：${stage.object}`).join('\n')
                    + `\n子模块当前检出：${view.submodule!.checkout || t('panel.repos.uninitialized')}\nGit 操作：${view.operation || '无进行中的 Git 操作'}`;
                guidance('只把这一条子模块指针写入索引并移除它的冲突阶段；不移动子模块检出，不提交、不推送，也不继续、完成或终止当前 Git 操作。');
                guidance('所选提交已包含冲突两侧的子模块提交，记录后两侧的子模块改动都保留。');
                if (choice.commit !== view.submodule!.checkout) warnings.push('子模块当前检出不是要记录的提交；记录后父仓库会显示该子模块指针有差异，需要时用“同步子模块”检出记录版本。');
            } else if (side === 'stage2' || side === 'stage3' || side === 'edited') {
                const stage = side === 'edited' ? undefined : view.stages.find(s => s.stage === (side === 'stage2' ? 2 : 3))!;
                const sourceLabel = !stage ? '在 Git Desk 中编辑的合并结果' : view.recovery ? stage.stage === 2 ? '更新后的版本' : '更新前的本地改动' : `冲突阶段 ${stage.stage}`;
                title = `采用${sourceLabel}的整份文件`;
                description = `${repo.name}\n路径：${view.path}\n来源：${sourceLabel}${stage ? ' · ' + stage.object : ''}\nGit 操作：${view.operation || '无进行中的 Git 操作'}`;
                const limit = 16000;
                const source = stage ? stage.content.text! : request.resolution!.text!, current = view.working.text!;
                patch = '当前工作文件：\n' + current.slice(0, limit) + '\n采用后：\n' + source.slice(0, limit);
                if (current.length > limit || source.length > limit) warnings.push('内容预览有截断，请在三方视图核对完整内容。');
                warnings.push('将覆盖工作文件（含手工编辑），先保存原文备份，路径写入操作日志。保留冲突索引；核对后另行标记已解决。');
            } else {
                title = view.resolution === 'delete' ? t('git.conflict.markDeletedTitle') : t('git.conflict.markResolvedTitle');
                description = t('git.conflict.resolvePreview', { name: repo.name, path: view.path, status: view.status, operation: view.operation || '无已识别操作（例如 Stash 恢复冲突）', result: view.resolution === 'delete' ? '工作文件已不存在，移除该路径的索引记录' : '暂存当前磁盘内容，移除该路径的冲突阶段', version: view.version });
                guidance(t('git.conflict.reviewNote'));
                guidance(t('git.conflict.indexOnlyNote'));
                guidance(t('git.conflict.othersNote'));
                if (view.resolution === 'content') warnings.push(t('git.conflict.eolNote'));
            }
        } else if (request.action === 'stageLines' || request.action === 'unstageLines') {
            patch = await this.selectedPatch(repo, request);
            paths.push(request.lines!.path);
            title = request.action === 'stageLines' ? t('panel.lines.stage') : t('panel.lines.unstage');
            description = t('git.lines.stagePreview', { name: repo.name, path: request.lines!.path, idsCount: request.lines!.ids.length });
            guidance(t('git.lines.indexOnlyNote'));
            guidance(t('git.lines.noRelatedNote'));
            await this.git(repo.path, ['-c', 'apply.ignoreWhitespace=no', 'apply', '--cached', '--check', '--whitespace=nowarn', '-p1', '-'], { input: patch });
        } else if (request.action === 'stage' || request.action === 'unstage' || request.action === 'commitSelected') {
            if (!request.paths?.length || request.paths.length > 5000) throw new Error(t('git.stage.fileCount'));
            const selected = new Set(request.paths);
            let ordinary = !repo.operation && !repo.files.some(file => file.conflict);
            for (const name of request.paths) {
                const file = repo.files.find(f => f.path === name);
                // Git lists a submodule as one entry, so a file inside it is never among this repository's files.
                const owner = file ? undefined : this.childOwner(repo, name);
                if (owner) throw new Error(`${name} 在子模块 ${owner.id} 里，这个仓库看不到它的改动；用 repo:"${owner.id}" 的任务操作，路径写 ${owner.path}。`);
                if (!file) throw new Error('文件状态变化：' + name);
                if (file.submodule || file.oldPath || ![' ', 'M', 'A', 'D', '?'].includes(file.index) || ![' ', 'M', 'A', 'D', '?'].includes(file.worktree)) ordinary = false;
                if (!file.submodule) {
                    const embedded = await fs.lstat(path.join(this.safePath(repo, name), '.git')).then(() => true, e => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false; throw e; });
                    if (embedded) throw new Error('检测到未登记的嵌套仓库，请先按子模块管理：' + name);
                }
                if (file.submodule && !request.includePointers) throw new Error(t('git.stage.pointerNeedsAllow'));
                if (request.action === 'commitSelected' ? !UNSTAGED(file) && !STAGED(file) : request.action === 'stage' ? !UNSTAGED(file) : !STAGED(file)) throw new Error('所选文件不在当前操作区域：' + name);
                paths.push(name);
                if (file.oldPath) paths.push(file.oldPath);
                if (!file.submodule && request.action !== 'unstage') {
                    const candidates = [name.endsWith('.meta') ? name.slice(0, -5) : name + '.meta'];
                    if (file.oldPath) candidates.push(file.oldPath + '.meta');
                    let dir = path.posix.dirname(name);
                    while (dir !== '.') { candidates.push(dir + '.meta'); dir = path.posix.dirname(dir); }
                    for (const sibling of candidates) if (repo.files.some(f => f.path === sibling && UNSTAGED(f))) paths.push(sibling);
                }
            }
            title = request.action === 'stage' ? t('git.stage.stageTitle') : t('panel.html.unstage');
            if (paths.some(name => repo.files.some(file => file.path === name && file.conflict))) throw new Error(t('git.stage.conflictInScope'));
            description = `${repo.name} · ${repo.branch || t('git.stage.noBranch')}`;
            if (paths.some(name => !selected.has(name))) warnings.push(t('git.stage.relatedWarning'));
            if (paths.some(name => repo.files.some(file => file.path === name && file.submodule))) warnings.push(t('git.stage.pointerWarning'));
            if (request.action === 'stage') {
                const partial = repo.files.filter(file => paths.includes(file.path) && STAGED(file) && UNSTAGED(file));
                if (partial.length) warnings.push('已有部分暂存，整文件暂存会纳入剩余修改；要保留拆分请选择差异块：' + partial.map(file => file.path).join('、'));
            }
            if (request.action === 'commitSelected') {
                if (!request.message?.trim() || request.message.length > 5000) throw new Error(t('git.commit.messageRequired'));
                // 暂存区里另有未选中的文件不再拒绝：提交在临时索引里按 HEAD 加所选路径生成，那些文件不进提交、照原样留在暂存区。
                const outside = repo.files.filter(file => STAGED(file) && !paths.includes(file.path) && !(file.oldPath && paths.includes(file.oldPath)));
                if (outside.length) warnings.push(`暂存区另有 ${outside.length} 个未选中的已暂存文件，不进这次提交，提交后仍保持暂存：${outside.slice(0, 10).map(file => file.path).join('、')}${outside.length > 10 ? t('git.andOthers') : ''}。`);
                if (this.requiresEditorForCommit({ ...repo, files: repo.files.filter(file => paths.includes(file.path)).map(file => ({ ...file, index: 'M' })) })) { const note = await this.host.checkEditor(false, this.editorScope(repo, paths, request)); if (note) warnings.push(note); }
                expectedTree = await this.previewCommitTree(repo, [...new Set(paths)]);
                title = t('git.commit.stageAndCommitTitle'); description = `${repo.name} · ${repo.branch}\n${request.message.trim()}`;
                warnings.push('提交所选文件的完整已保存内容（含列出的关联资源），不会保留所选文件的部分暂存状态；不推送。提交在临时索引里生成，提交前失败时暂存区不变；提交后所选文件的暂存条目对齐到新提交。');
            } else if (ordinary && !warnings.length) directIndexAction = request.action;
        } else if (request.action === 'finishMerge') {
            await this.host.checkEditor(true);
            const checked = await this.selectedMerge(repo, request); mergeState = checked.view.version;
            paths.push(...checked.paths); target = checked.view.mergeHead;
            title = t('git.merge.completeTitle');
            description = t('git.merge.completePreview', { name: repo.name, branch: repo.branch, head: repo.head, target, pathsCount: paths.length, message: request.message });
            warnings.push(t('git.merge.wholeIndexNote'));
            guidance(t('git.merge.completeScopeNote'));
            if (checked.view.pointers) warnings.push(t('git.merge.pointersIncluded'));
            guidance(t('git.merge.hooksNote'));
        } else if (request.action === 'amendCommit') {
            const checked = await this.amendState(repo, request); amendState = checked.state;
            paths.push(...checked.paths);
            // With nothing new in the index only the message changes, and then nothing in the editor matters.
            if (paths.length) { const note = await this.host.checkEditor(false, this.editorScope(repo, paths, request)); if (note) warnings.push(note); }
            title = t('git.amend.title');
            description = t('git.amend.preview', { name: repo.name, branch: repo.branch, sha: checked.commit.sha, name2: checked.commit.author.name, email: checked.commit.author.email, message: checked.commit.message, message2: request.message });
            warnings.push(t('git.amend.rewriteNote'));
            warnings.push(paths.length ? t('git.amend.stagedChanges') : t('git.amend.messageOnly'));
            if (checked.pointers) warnings.push(t('git.amend.pointersIncluded'));
            guidance(t('git.amend.publishedNote'));
            guidance(t('git.amend.hooksNote'));
        } else if (request.action === 'commit') {
            if (!request.message?.trim() || request.message.length > 5000) throw new Error(t('git.commit.messageLength'));
            paths.push(...repo.files.filter(STAGED).flatMap(f => f.oldPath ? [f.oldPath, f.path] : [f.path]));
            if (this.requiresEditorForCommit(repo)) { const note = await this.host.checkEditor(false, this.editorScope(repo, paths, request)); if (note) warnings.push(note); }
            if (!paths.length) throw new Error(t('git.commit.indexEmpty'));
            title = t('panel.html.commit'); description = `${repo.name} · ${repo.branch || t('panel.detachedHead')}\n\n${request.message.trim()}`;
            warnings.push(t('git.commit.wholeIndexNote'));
        } else if (request.action === 'fetch' || request.action === 'fetchAll') {
            title = request.action === 'fetchAll' ? t('git.fetch.allTitle') : t('git.fetch.title');
            description = t('git.fetch.description');
        } else if (request.action === 'push' || request.action === 'pull') {
            ({ remote, target } = await this.pushTarget(repo, request.remote));
            if (request.action === 'pull') {
                // reopenPrefab：没有草稿的 Prefab 编辑不再要求先退出，执行时由 Git Desk 关闭、拉取后重新打开；有草稿仍拒绝。
                const prefab = request.reopenPrefab === true ? await this.prefabForReopen() : null;
                if (prefab) guidance(`执行时先关闭没有未保存改动的 Prefab「${prefab.name}」，拉取并刷新资源后重新打开它，按节点路径恢复选中（重新打开后节点 uuid 会变）。关闭后若发现底层场景有未保存改动则停止、不拉取（场景有草稿时不自动切回 Prefab，需在 Creator 里先保存或处理）；重新打开失败只记入任务日志，不撤回拉取。`);
                else {
                    // 只有拉取会改到的文件在 Creator 里未保存或正在 Prefab 编辑时才拒绝；无关的草稿照常保留，计划里点名。
                    const upstreamHead = repo.upstream ? await this.text(repo.path, ['rev-parse', '--verify', '--quiet', '@{upstream}'], [0, 1, 128]) : '';
                    const note = await this.host.checkEditor(true, upstreamHead ? await this.worktreeTouched(repo, repo.head, upstreamHead) : undefined);
                    if (note) warnings.push(note);
                }
                if (repo.upstream) {
                    const aside = await this.assertMoveSafe(repo, repo.upstream, true, request.includePointers === true, true);
                    const kept = aside.filter(item => !item.same).length;
                    if (aside.length) warnings.push(`远端新增的 ${aside.length} 个文件在本地已有未跟踪副本：${aside.length - kept} 个字节相同，直接采用远端版本${kept ? `；${kept} 个不同（.meta 的 uuid 等），本地原件备份到 Git 目录的 git-desk/set-aside 后采用远端提交的版本` : ''}。`);
                }
                if (!repo.upstream) throw new Error(t('git.pull.noUpstream'));
                title = t('git.pull.title');
                description = `${repo.name}\n${remote}/${target.replace('refs/heads/', '')} → ${repo.branch}`;
                guidance(t('git.pull.ffOnlyNote'));
                if (request.includePointers === true) warnings.push('已允许来件改动本地检出不同的子模块指针：只更新父仓库记录的指针，不切换子模块工作目录；已暂存的指针和子模块内部改动仍会拒绝。');
            } else if (repo.upstream || request.revision !== undefined) {
                if (!repo.upstream || !request.revision || request.revision !== repo.head) throw new Error('推送需要已配置的上游和当前 HEAD 的完整 revision；请刷新并核对提交。');
                if (request.remote && request.remote !== remote) throw new Error('所选远端与当前上游不同，请核对目标。');
                const pushUrl = await this.text(repo.path, ['remote', 'get-url', '--push', '--all', remote]);
                if (!pushUrl || pushUrl.includes('\n')) throw new Error('推送需要唯一的推送地址。');
                const upstream = await this.probing(() => this.remoteHead(repo, pushUrl, target!));
                if (upstream === repo.head) throw new Error('远端已经包含当前 HEAD，无需推送。');
                // 远端 tip 是 HEAD 的祖先就是快进推送：一次推送它之后的全部本地提交，计划逐个列出；租约钉住这个 tip。
                const fastForward = !!upstream && (await this.git(repo.path, ['--no-replace-objects', 'merge-base', '--is-ancestor', upstream, repo.head], { allowed: [0, 1, 128] })).code === 0;
                if (!fastForward) {
                    // 远端有本地没有的提交（远端已前进）时单独标出，代理桥据此附上同步后推送预览。
                    if (upstream) throw new PushRemoteMovedError(`远端分支已有本地没有的新提交（远端最新 ${upstream.slice(0, 10)}），当前 HEAD 不是它的后代，不能直接推送；需要先同步再推送（syncPush）。`, upstream);
                    throw new Error('远端已没有这个分支；请先“获取”清理已删除的远端分支，再按首次发布推送。');
                }
                if (await this.text(repo.path, ['rev-parse', '--verify', '@{upstream}']) !== upstream) throw new Error('上游缓存与实际远端不同，请先获取并核对历史。');
                const tracking = await this.text(repo.path, ['rev-parse', '--symbolic-full-name', '@{upstream}']);
                const rows = (await this.text(repo.path, ['--no-replace-objects', 'rev-list', '--reverse', '--parents', `${upstream}..${repo.head}`])).split('\n').filter(Boolean).map(line => line.split(' '));
                if (rows.length > PUSH_COMMIT_LIMIT) throw new Error(`待推送 ${rows.length} 个提交，超过一次推送的上限 ${PUSH_COMMIT_LIMIT}；请先核对分支历史，分批推送或按首次发布处理。`);
                const shas = rows.map(row => row[0]!);
                if (shas.some(value => !HASH.test(value)) || shas[shas.length - 1] !== repo.head) throw new Error('无法完整列出待推送的提交，请刷新后重新预览。');
                const dropped = await this.replayEngine(repo).droppedRemoteCommits(tracking, upstream!, upstream!, repo.head, shas);
                if (dropped.length) throw new Error(`待推送的提交中有 ${dropped.length} 个曾在远端、现已被移除（${dropped.slice(0, 5).map(value => value.slice(0, 10)).join('、')}），远端历史可能被改写；请核对后再处理，不会重新推送它们。`);
                const info = this.utf8((await this.git(repo.path, ['--no-replace-objects', 'log', '--no-walk=unsorted', '--stdin', '--format=%H%x00%s%x00%an'], { input: shas.join('\n') + '\n' })).stdout).split('\n').filter(Boolean).map(line => line.split('\0'));
                pushCommits = rows.map(([sha, ...parents]) => { const found = info.find(item => item[0] === sha); return { sha: sha!, subject: (found?.[1] ?? '').slice(0, 200), author: found?.[2] ?? '', ...(parents.length > 1 ? { merge: true } : {}) }; });
                pushBase = upstream!;
                title = pushCommits.length === 1 ? '只推本次提交' : `快进推送 ${pushCommits.length} 个本地提交`;
                description = `${repo.name} · ${repo.branch} → ${remote}/${target.replace('refs/heads/', '')}\n远端：${upstream}\n待推提交（旧→新，共 ${pushCommits.length} 个）：\n${pushCommits.map(commit => `${commit.sha.slice(0, 10)} ${commit.subject}（${commit.author}）${commit.merge ? ' [合并提交]' : ''}`).join('\n')}`;
                if (pushCommits.length > 1) warnings.push(`将一次推送 ${pushCommits.length} 个本地提交（完整清单见说明和 pushCommits）；只快进，租约钉住远端 ${upstream!.slice(0, 10)}，远端在此期间变化则推送被拒、不覆盖。`);
                if (pushCommits.some(commit => commit.merge)) warnings.push('待推提交里有合并提交，请核对其合入内容。');
            } else {
                const pushUrl = await this.text(repo.path, ['remote', 'get-url', '--push', '--all', remote]);
                if (!pushUrl || pushUrl.includes('\n') || await this.probing(() => this.remoteHead(repo, pushUrl, target!))) throw new Error('首次发布要求唯一推送地址和不存在的远端分支；已有分支请先设置上游。');
                title = '首次发布分支'; description = `${repo.name}\n${repo.branch} → ${remote}/${target.replace('refs/heads/', '')}`;
                warnings.push('首次发布会发送此分支的可达历史，并设置上游。');
                guidance(t('git.push.scopeNote'));
            }
        } else if (request.action === 'syncPush') {
            ({ remote, target } = await this.pushTarget(repo, request.remote));
            const prepared = await this.syncPushPrepare(repo, request, remote, target);
            syncPush = prepared.state; title = prepared.title; description = prepared.description; syncPushReview = prepared.review;
            paths.push(...prepared.incoming); warnings.push(...prepared.warnings);
            description += prepared.fetched ? '\n\n已获取该远端分支的最新提交（仅更新远端跟踪引用）。' : '\n\n远端跟踪引用已是最新，未执行获取。';
            if (prepared.state.editorAssets) {
                let note: string | void;
                try { note = await this.host.checkEditor(true, this.projectPaths(repo, [...prepared.incoming, ...prepared.state.stash])); }
                catch (error) { throw new Error(message(error) + GitDesk.SYNC_WORKTREE_HINT); }
                if (note) warnings.push(note);
            }
            guidance('先同步当前本地分支再推送，最终核对领先／落后为 0；不强推，不自动合并或改用隔离交付。');
        } else if (request.action === 'setUpstream' || request.action === 'unsetUpstream') {
            const checked = await this.upstreamManagement(repo, request);
            branchState = checked.state;
            title = request.action === 'setUpstream' ? t('git.upstream.setTitle') : t('git.upstream.unsetTitle');
            description = t('git.upstream.preview', { name: repo.name, name2: checked.source.name, sha: checked.source.sha, previous: checked.previous, next: checked.target ? `${checked.target.name} · ${checked.target.sha}\n完整引用：${checked.target.ref}` : '未设置' });
            guidance(t('git.upstream.configOnlyNote'));
            guidance(t('git.upstream.cacheNote'));
            guidance(t('git.upstream.laterNote'));
        } else if (request.action === 'renameBranch' || request.action === 'deleteBranch') {
            const checked = await this.branchManagement(repo, request);
            branchState = checked.state; target = checked.source.sha;
            title = request.action === 'renameBranch' ? t('git.branches.renameTitle') : t('git.branches.deleteTitle');
            description = t('git.branches.preview', { name: repo.name, name2: checked.source.name, sha: checked.source.sha });
            if (request.action === 'renameBranch') {
                description += t('git.branches.renamePreview', { newBranch: request.newBranch, upstream: checked.source.upstream || '未设置' });
                guidance(t('git.branches.renameNote'));
            } else {
                description += t('git.branches.deletePreview', { branch: repo.branch, head: repo.head, upstream: checked.source.upstream || '未设置', upstreamSha: checked.upstreamSha ? ' · ' + checked.upstreamSha : '' });
                guidance(t('git.branches.mergedNote'));
                warnings.push(t('git.branches.deleteNote'));
            }
            guidance(t('git.branches.noSwitchNote'));
            guidance(t('git.branches.dependentsNote'));
        } else if (request.action === 'createBranchAt') {
            const checked = await this.branchAt(repo, request); target = checked.target;
            title = t('git.branches.createKeepTitle');
            description = `${repo.name}\n新分支：${checked.name}\n完整引用：refs/heads/${checked.name}\n固定提交：${target}\n当前分支：${repo.branch || t('panel.detachedHead')}\n当前 HEAD：${repo.head || t('panel.noCommitsYet')}`;
            guidance(t('git.branches.createKeepNote'));
            guidance(t('git.branches.hooksNote'));
            guidance(t('git.branches.gitVersionNote'));
        } else if (request.action === 'switch' || request.action === 'createBranch' || request.action === 'checkoutRemote') {
            await this.branchName(repo, request.branch);
            const details = await this.details(repo.id);
            if (request.action === 'switch') {
                const source = details.branches.find(branch => branch.name === request.branch);
                if (!source) throw new Error(t('git.branches.chooseExisting'));
                if (source.worktree && !source.current) throw new Error('该分支正在其他工作目录中使用：' + source.worktree);
                target = source.sha;
            } else await this.newBranchName(repo, request.branch);
            title = request.action === 'switch' ? t('panel.icons.switch.name') : t('panel.input.createBranchTitle');
            description = `${repo.name}\n${repo.branch || t('panel.detachedHead')} → ${request.branch}`;
            if (request.action === 'createBranch') {
                target = request.revision !== undefined ? await this.revision(repo, request.revision) : repo.head || undefined;
                description += t('git.switch.startPoint', { start: target || '当前尚无提交' });
                guidance(t('git.switch.createNote'));
            } else if (request.action === 'checkoutRemote') {
                const source = details.remoteBranches.find(b => b.ref === request.remoteBranch);
                if (!source || source.sha !== request.revision) throw new Error(t('git.switch.trackingChanged'));
                remote = source.remote; target = source.sha;
                title = t('git.switch.fromRemoteTitle');
                description += `\n起点：${source.name} · ${source.sha.slice(0, 12)}\n上游：${source.name}`;
                guidance(t('git.switch.cacheNote'));
            }
            await this.assertMoveSafe(repo, target || repo.head || 'HEAD', false);
            // 目标提交确定后再查编辑器：只拦会被切换改到的文件。
            const note = await this.host.checkEditor(true, target ? await this.worktreeTouched(repo, repo.head, target) : undefined);
            if (note) warnings.push(note);
            guidance(t('git.switch.refreshNote'));
        } else if (request.action === 'stashSelected') {
            await this.host.checkEditor(true);
            paths.push(...await this.selectedStashPaths(repo, request));
            if (request.message && (request.message.length > 5000 || request.message.includes('\0'))) throw new Error(t('git.stash.messageInvalid'));
            stashVersion = sha(JSON.stringify(await this.stashes(repo.id))); target = repo.head;
            title = t('git.stash.saveSelectedTitle');
            description = t('git.stash.saveSelectedPreview', { name: repo.name, branch: repo.branch || '游离 HEAD', head: repo.head, selected: new Set(request.paths).size, total: paths.length, message: request.message?.trim() || 'Git Desk 所选文件', untracked: request.includeUntracked === true ? '是' : '否' });
            guidance(t('git.stash.wholeFileNote'));
            guidance(t('git.stash.outsideNote'));
            guidance(t('git.stash.checkNote'));
            guidance(t('git.stash.failureNote'));
        } else if (request.action === 'stashPush') {
            await this.host.checkEditor(true); await this.assertStashable(repo);
            if (request.message && (request.message.length > 5000 || request.message.includes('\0'))) throw new Error(t('git.stash.messageInvalid'));
            for (const file of repo.files.filter(f => f.index !== '?' || request.includeUntracked === true)) {
                const embedded = await fs.lstat(path.join(this.safePath(repo, file.path), '.git')).then(() => true, e => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false; throw e; });
                if (embedded) throw new Error('不能通过 Stash 保存未登记的嵌套仓库：' + file.path);
                paths.push(file.path);
                if (file.oldPath) paths.push(file.oldPath);
            }
            if (!paths.length) throw new Error(t('git.stash.nothingToSave'));
            title = t('git.stash.saveTitle');
            description = t('git.stash.savePreview', { name: repo.name, branch: repo.branch || '游离 HEAD', message: request.message?.trim() || 'Git Desk 暂存工作', untracked: request.includeUntracked === true ? '是' : '否' });
            guidance(t('git.stash.trackedNote'));
            warnings.push(request.includeUntracked === true ? t('git.stash.untrackedNote') : t('git.stash.untrackedKeptNote'));
        } else if (request.action === 'stashApply' || request.action === 'stashDrop') {
            const stashes = await this.stashes(repo.id);
            const stash = stashes.find(s => s.ref === request.stashRef && s.sha === request.revision);
            if (!stash) throw new Error(t('git.stash.selectedChanged'));
            target = stash.sha; stashVersion = sha(JSON.stringify(stashes));
            const files = await this.stashFiles(repo.id, stash.sha);
            paths.push(...files.map(f => f.path));
            description = `${repo.name}\n${stash.ref} · ${stash.sha.slice(0, 12)}\n${stash.subject}`;
            if (request.action === 'stashApply') {
                await this.host.checkEditor(true); this.assertMergeable(repo, files.map(f => f.path));
                await this.assertStashRestorePaths(repo, files);
                if (!repo.head) throw new Error(t('git.stash.noCommits'));
                title = t('git.stash.applyTitle');
                description += t('git.stash.restoreIndex', { answer: request.restoreIndex === true ? '是' : '否' });
                guidance('与 Stash 文件无关的本地改动和子模块指针差异保留不动，重叠时拒绝。恢复到当前分支，成功后保留 Stash，核对完成后再单独删除。');
                guidance(t('git.stash.applyConflictNote'));
            } else {
                title = t('git.stash.dropTitle');
                warnings.push(t('git.stash.dropNote'));
            }
        } else if (request.action === 'syncSubmodules') {
            await this.host.checkEditor(true);
            const selected = this.selectedSubmodules(repo, request); this.assertSubmodulesSyncable(repo, selected);
            for (const r of selected.children) {
                if (r.initialized && r.head && r.head !== r.expected) {
                    const local = await this.text(r.path, ['rev-list', '--max-count=1', r.head, '--not', '--remotes']);
                    if (local) throw new Error(t('git.submodules.noRemoteRef', { name: r.name }));
                }
            }
            paths.push(...selected.named);
            title = selected.named.length ? t('git.submodules.syncSelectedTitle') : t('git.submodules.syncTitle');
            description = selected.children.map(r => `${r.id}: ${(r.head || t('panel.repos.uninitialized')).slice(0, 10)} → ${r.expected?.slice(0, 10)}`).join('\n');
            if (selected.named.length) guidance(t('git.submodules.selectedNote'));
            guidance(t('git.submodules.syncNote'));
        } else if (request.action === 'lfsFetch') {
            const remotes = (await this.details(repo.id)).remotes;
            remote = request.remote || (remotes.length === 1 ? remotes[0] : undefined);
            if (!remote || remote.startsWith('-') || !remotes.includes(remote)) throw new Error(t('git.lfs.chooseRemote'));
            target = request.revision ? await this.revision(repo, request.revision) : repo.head;
            if (!target) throw new Error(t('git.lfs.noCommits'));
            title = t('panel.icons.lfs.name'); description = t('git.lfs.preview', { name: repo.name, remote, target: target.slice(0, 12) });
        }
        if (request.action === 'commit' || request.action === 'commitSelected') {
            expectedTree ??= await this.previewCommitTree(repo);
            const base = repo.head || await this.text(repo.path, ['hash-object', '-t', 'tree', '--stdin']);
            const limit = 64 * 1024;
            const result = await this.git(repo.path, ['--no-replace-objects', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', base, expectedTree, '--'], { previewBytes: limit + 1 });
            patch = result.stdout.subarray(0, limit).toString('utf8');
            if (result.stdout.length > limit) patch += '\n…差异超过 64 KiB；请逐文件查看完整差异。';
            const partial = repo.files.filter(file => paths.includes(file.path) && STAGED(file) && UNSTAGED(file)).map(file => file.path);
            if (partial.length) warnings.push((request.action === 'commit' ? '以下文件同时有未暂存修改，本次只提交暂存部分：' : '以下文件同时含已暂存与未暂存修改，整文件提交将纳入两部分：') + partial.join('、'));
        }
        let destination: string | undefined;
        if (remote) {
            destination = await this.text(repo.path, ['remote', 'get-url', ...(request.action === 'push' || request.action === 'syncPush' ? ['--push', '--all'] : []), remote]);
            description += '\n远端地址：' + redact(destination);
        }
        const unique = [...new Set(paths)];
        // git config gitdesk.updateConfirm always: no one-time confirmation, every project update shows the dialog.
        if (projectUpdate && !projectUpdate.resolve && !alwaysConfirm) {
            // The button always covers the current project and all initialized submodules. Its one-time
            // confirmation is independent of the live repository list, branches and Git configuration.
            // A conflict choice moves local edits into a Stash entry: it is confirmed every time.
            repeatConfirmationKey = sha(JSON.stringify(['updateAll-project', this.root, PROJECT_UPDATE_RULES_VERSION]));
        }
        const plan: Plan = { token: randomUUID(), title, description, paths: unique, warnings, generalWarnings, descriptionSummary, repositories, repeatConfirmationKey, expiresAt: Date.now() + PLAN_TTL_MS, patch , ...(Object.keys(warningKeys).length ? { warningKeys } : {}) };
        if (directIndexAction) plan.directIndexAction = directIndexAction;
        if (syncPushReview) plan.syncPushReview = syncPushReview;
        if (pushCommits) plan.pushCommits = pushCommits;
        const fingerprint = await this.planFingerprint(repo, forkTool ? [] : unique, request);
        for (const [key, value] of this.plans) if (value.public.expiresAt <= Date.now()) this.plans.delete(key);
        const stored: StoredPlan = { pushBase, syncPush, expectedTree, forkTool, projectUpdate, ...(reopenPrefab ? { reopenPrefab } : {}), public: { ...plan, paths: [...plan.paths], warnings: [...plan.warnings], generalWarnings: [...generalWarnings], ...(plan.warningKeys ? { warningKeys: { ...plan.warningKeys } } : {}), repositories: repositories ? [...repositories] : undefined }, request: { ...request, paths: request.paths ? [...request.paths] : undefined, lines: request.lines ? { ...request.lines, ids: [...request.lines.ids] } : undefined, resolution: request.resolution ? { ...request.resolution } : undefined }, root: repo.path, fingerprint, scope: this.planScope(repo, request), remote, target, destination, stashVersion, branchState, amendState, tagPayload, mergeState, recoveryState, bytes: 0 };
        stored.bytes = Buffer.byteLength(JSON.stringify(stored));
        if (stored.bytes > 2 * 1024 * 1024) throw new Error(t('git.previewTooLarge'));
        let retained = [...this.plans.values()].reduce((sum, value) => sum + value.bytes, 0);
        while (this.plans.size >= 32 || retained + stored.bytes > 8 * 1024 * 1024) {
            const oldest = this.plans.keys().next().value!;
            retained -= this.plans.get(oldest)!.bytes; this.plans.delete(oldest);
        }
        this.plans.set(plan.token, stored);
        return plan;
    }

    async taskScopeState(id: string, requiredPaths?: string[]): Promise<TaskState> {
        if (this.taskState?.status === 'running') throw new Error(t('git.scope.taskRunning'));
        const repo = await this.scopedRepo(id);
        if (!repo.initialized || repo.error || repo.files.length > 5000) throw new Error(t('git.scope.unreadable'));
        const required = (file: ChangedFile) => !requiredPaths || requiredPaths.includes(file.path) || !!file.oldPath && requiredPaths.includes(file.oldPath) || STAGED(file);
        if (repo.files.filter(required).length > 500) throw new Error(t('git.scope.tooManyFiles'));
        const index = await this.text(repo.path, ['ls-files', '--stage', '-z']);
        const entries = index.split('\0').filter(Boolean);
        const byPath = new Map<string, string[]>();
        for (const row of entries) {
            const name = row.slice(row.indexOf('\t') + 1);
            const rows = byPath.get(name) || []; rows.push(row); byPath.set(name, rows);
        }
        const fileMode = await this.text(repo.path, ['config', '--bool', 'core.fileMode'], [0, 1]);
        const files: TaskFile[] = []; let total = 0;
        for (const listed of repo.files) {
            // 未登记的嵌套仓库被 git status 列成「目录/」：去掉末尾斜杠，按它的 HEAD 记快照，
            // 不让这个目录挡住同一仓库里其他文件的任务；其余未登记目录仍按下文拒绝。
            const embedded = listed.index === '?' && listed.path.endsWith('/');
            const file = embedded ? { ...listed, path: listed.path.slice(0, -1) } : listed;
            const name = taskPath(file.path), absolute = this.safePath(repo, name);
            const hash = createHash('sha256').update(JSON.stringify(file));
            const working = createHash('sha256');
            const stage = byPath.get(name)?.find(row => row.slice(0, row.indexOf('\t')).split(' ')[2] === '0')?.split('\t')[0]?.split(' ');
            const indexMode = stage?.[0], indexObject = stage?.[1];
            let workingObject: string | undefined, workingMode: string | undefined;
            for (const row of [...(byPath.get(name) || []), ...(file.oldPath ? byPath.get(file.oldPath) || [] : [])]) hash.update(row);
            let stat;
            try { stat = await fs.lstat(absolute); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
            if (!stat) { hash.update('missing'); working.update('missing'); }
            else if (stat.isSymbolicLink()) {
                const bytes = await fs.readlink(absolute, { encoding: 'buffer' }); hash.update(bytes); working.update('symlink').update(bytes);
                workingObject = createHash(repo.head.length === 64 ? 'sha256' : 'sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex'); workingMode = '120000';
            }
            else if (stat.isFile()) {
                if (!inside(repo.path, await fs.realpath(path.dirname(absolute)))) throw new Error(t('git.scope.outsideRepo'));
                total += stat.size;
                if (stat.size > 16 * 1024 * 1024 || total > 128 * 1024 * 1024) {
                    if (required(file)) throw new Error(t('git.scope.snapshotTooLarge'));
                    total -= stat.size;
                    hash.update(JSON.stringify([stat.size, stat.mtimeMs, stat.mode]));
                    files.push({ ...file, fingerprint: hash.digest('hex'), indexObject, indexMode });
                    continue;
                }
                let read = 0;
                const object = createHash(repo.head.length === 64 ? 'sha256' : 'sha1').update('blob ' + stat.size + '\0');
                working.update('file').update(String(stat.mode));
                for await (const chunk of createReadStream(absolute)) { read += chunk.length; if (read > stat.size) throw new Error(t('git.scope.fileChanged')); hash.update(chunk); working.update(chunk); object.update(chunk); }
                const after = await fs.lstat(absolute);
                if (read !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ino !== stat.ino || after.mode !== stat.mode) throw new Error(t('git.scope.fileChanged'));
                hash.update(String(stat.mode));
                workingObject = object.digest('hex'); workingMode = fileMode === 'false' ? (indexMode || '100644') : stat.mode & 0o111 ? '100755' : '100644';
            } else if (file.submodule) { workingObject = await this.text(absolute, ['rev-parse', 'HEAD']); workingMode = '160000'; hash.update(workingObject); working.update(workingObject); }
            else if (embedded && stat.isDirectory()) {
                const head = await this.text(absolute, ['rev-parse', '--verify', 'HEAD'], [0, 128]);
                const marker = 'embedded-repository:' + (head || 'unborn'); hash.update(marker); working.update(marker);
                if (head) { workingObject = head; workingMode = '160000'; }
            }
            else throw new Error('任务清单不支持未登记目录或特殊文件：' + name);
            files.push({ ...file, fingerprint: hash.digest('hex'), workingFingerprint: working.digest('hex'), workingObject, workingMode, indexObject, indexMode });
        }
        if ((await this.scopedRepo(id)).version !== repo.version) throw new Error(t('git.scope.stateChanged'));
        return { repo: id, head: repo.head, branch: repo.branch, version: repo.version, operation: repo.operation, files };
    }
    private taskScopes(): TaskScopeStore {
        return new TaskScopeStore(this.cache, path.resolve(this.project), this.settingsCache, async (id, from, to, paths) => {
            if (!HASH.test(from) || !HASH.test(to)) return false;
            const repo = this.repositories.find(item => item.id === id && item.initialized && !item.error) ?? await this.scopedRepo(id);
            const ancestor = await this.git(repo.path, ['--no-replace-objects', 'merge-base', '--is-ancestor', from, to], { allowed: [0, 1, 128] });
            if (ancestor.code !== 0) return false;
            return (await this.git(repo.path, ['--no-replace-objects', 'diff', '--quiet', '--no-ext-diff', '--no-textconv', from, to, '--', ...relatedTaskPaths(paths)], { allowed: [0, 1, 128] })).code === 0;
        });
    }
    async scopePolicy() { return this.taskScopes().reviewPolicy(); }
    async scopeStart(repo: string, title: string, paths: string[], options: { implicit?: boolean } = {}) {
        paths.forEach(taskPath);
        const state = await this.taskScopeState(repo, paths);
        return { ...await this.taskScopes().start(state, title, paths, options), ...this.submoduleNote(repo, paths) };
    }
    async scopeExtend(repo: string, id: string, paths: string[]) {
        const store = this.taskScopes();
        paths.forEach(taskPath);
        const state = await this.taskScopeState(repo, [...await store.paths(id), ...paths]);
        return { ...await store.extend(state, id, paths), ...this.submoduleNote(repo, paths) };
    }
    // A task of the outer repository may name files of a submodule: the editor tools then accept them, and applying a
    // prefab instance needs exactly that. Git in the outer repository never sees those files, so committing them takes
    // a task of the submodule, best started before the first edit.
    private submoduleNote(repo: string, paths: string[]): { warning?: string } {
        const current = this.repositories.find(item => item.id === repo);
        const inside = current ? paths.map(name => ({ name, owner: this.childOwner(current, name) })).filter(item => item.owner) : [];
        if (!inside.length) return {};
        const first = inside[0]!;
        return { warning: `${inside.length} 个路径在子模块里（如 ${first.name} 属于 ${first.owner!.id}）：这个任务只让编辑器工具能改它们，Git 在这个仓库里看不到这些文件。要提交它们，现在就另建 repo:"${first.owner!.id}" 的任务，路径写相对子模块的（如 ${first.owner!.path}），基线才是改动之前的状态。` };
    }
    async scopeList(repo: string) { const current = await this.scopedRepo(repo); return this.taskScopes().list(repo, current); }
    // git_desk_task_rebase：HEAD 换了（换分支、rebase、重放）之后核对能否把任务锚点迁到当前 HEAD。
    // 只读 Git，不碰工作区和暂存区；能迁移时只改任务记录里的延续锚点并记下新旧锚点，原始基线和分类不重写。
    async scopeRebase(repo: string, id: string) {
        const store = this.taskScopes(), info = await store.rebaseInfo(id);
        if (info.repo !== repo) throw new Error(`这个任务属于仓库 ${info.repo}，不是 ${repo}；调用时 repo 要和任务一致。`);
        const state = await this.taskScopeState(repo, info.paths);
        const from = info.anchor, to: TaskAnchor = { head: state.head, branch: state.branch };
        const base = { id, repo, from, to, baselinePreserved: true, worktreeTouched: false };
        const refuse = (refusals: TaskRebaseRefusal[], extra: Record<string, unknown> = {}) => ({ ...base, rebased: false, canContinue: false, ...extra,
            refusals: refusals.slice(0, REBASE_REFUSAL_LIMIT), refusalsTotal: refusals.length, ...(refusals.length > REBASE_REFUSAL_LIMIT ? { refusalsTruncated: true } : {}),
            note: '没有迁移，任务记录、工作区和暂存区都没改。按 refusals 逐条处理后可以再调用；处理不了就新建任务（新任务里现有改动会归为任务前的改动，需人工审核）。' });
        if (state.operation) return refuse([{ code: 'OPERATION_IN_PROGRESS', message: '请先完成现有 Git 操作：' + state.operation }]);
        if (!state.branch) return refuse([{ code: 'DETACHED_HEAD', message: '当前不在有名分支上（分离 HEAD），不迁移任务基线；先切到要继续工作的分支。' }]);
        if (await store.continuable(id, state)) {
            if (from.branch === state.branch) return { ...base, rebased: false, canContinue: true, note: '任务可以直接延续，不需要迁移；任务记录没改。' };
            // 只在锚点提交上换了分支：提交历史没变，直接把锚点记到新分支。
            const entry = await store.rebase(state, id, from, 'branch');
            return { ...base, rebased: true, canContinue: true, kind: entry.kind, at: entry.at, note: `锚点提交没变，只把任务锚点从分支 ${from.branch || '（分离 HEAD）'} 记到 ${state.branch}；原始基线、分类、审核和提交记录都保留，工作区和暂存区没动。` };
        }
        const analysis = await this.rebaseAnalysis(repo, from, state, info.related, info.commits);
        if (analysis.refusals.length) return refuse(analysis.refusals, { sources: analysis.sources, upstreamRefs: analysis.upstreamRefs });
        // 核对期间 HEAD、分支或任务相关文件变了，结论就不再适用：重新读一次，变了就不写。
        const again = await this.taskScopeState(repo, info.paths), related = new Set(relatedTaskPaths(info.related));
        const fingerprints = (value: TaskState) => JSON.stringify(value.files.filter(file => related.has(file.path) || !!file.oldPath && related.has(file.oldPath)).map(file => [file.path, file.oldPath, file.fingerprint]).sort());
        if (again.head !== state.head || again.branch !== state.branch || again.operation !== state.operation || fingerprints(again) !== fingerprints(state)) throw new Error('核对期间 HEAD、分支或任务文件发生变化，没有迁移，任务记录没改；请重新调用 git_desk_task_rebase。');
        const entry = await store.rebase(again, id, from, 'history', analysis.sources);
        return { ...base, rebased: true, canContinue: true, kind: entry.kind, at: entry.at, sources: analysis.sources, upstreamRefs: analysis.upstreamRefs,
            note: `已把任务锚点从 ${from.head.slice(0, 12)}（${from.branch || '分离 HEAD'}）迁到 ${state.head.slice(0, 12)}（${state.branch}）；原始基线、文件分类、审核和提交记录都保留，工作区和暂存区没动。` };
    }
    // 迁移条件：旧锚点到当前 HEAD 之间改到任务相关路径的提交，只能来自上游、本任务记录过的提交（patch-id 相同），
    // 或是旧锚点历史里已有提交的重放（patch-id 相同）；不改任务路径的提交按现有快进规则视为无关。
    // 工作区条件：任务相关路径在旧锚点和当前 HEAD 的版本不同、而现在又有未提交改动时，换分支或重放（含 autostash）可能改过
    // 这个文件，无法确认工作区没被动过，原分类也保不住，所以拒绝；两边版本相同的路径 Git 不会改它的工作区内容。
    private async rebaseAnalysis(id: string, from: TaskAnchor, state: TaskState, taskPaths: string[], recorded: string[]): Promise<{ refusals: TaskRebaseRefusal[]; sources: TaskRebaseSources; upstreamRefs: string[] }> {
        const repo = this.repositories.find(item => item.id === id && item.initialized && !item.error) ?? await this.scopedRepo(id);
        const refusals: TaskRebaseRefusal[] = [], sources: TaskRebaseSources = { upstream: 0, task: 0, replayed: 0, unrelated: 0, merges: 0 };
        const anchor = from.head, head = state.head;
        const run = (args: string[], options: { allowed?: number[]; input?: string | Buffer } = {}) => this.git(repo.path, ['--no-replace-objects', ...args], { timeout: 120000, ...options });
        const lines = async (args: string[]) => this.utf8((await run(args)).stdout).split('\n').filter(Boolean);
        const names = async (args: string[]) => this.utf8((await run(args)).stdout).split('\0').filter(Boolean);
        const short = (commit: string) => commit.slice(0, 12);
        if (!HASH.test(anchor) || !HASH.test(head) || (await run(['cat-file', '-e', anchor + '^{commit}'], { allowed: [0, 1, 128] })).code !== 0)
            return { refusals: [{ code: 'ANCHOR_MISSING', commit: anchor, message: `旧锚点提交 ${short(anchor)} 已经读不到（可能被清理），无法核对。` }], sources, upstreamRefs: [] };
        const count = Number((await lines(['rev-list', '--count', `${anchor}...${head}`]))[0] || 0);
        if (count > REBASE_COMMIT_LIMIT) return { refusals: [{ code: 'TOO_MANY_COMMITS', message: `旧锚点和当前 HEAD 之间相差 ${count} 个提交，超过 ${REBASE_COMMIT_LIMIT}；不自动迁移。` }], sources, upstreamRefs: [] };
        const related = relatedTaskPaths(taskPaths);
        // 上游：当前分支和旧锚点分支各自跟踪的远端分支。只认 refs/remotes/，拿本地分支当上游的不算。
        const wanted = new Set([state.branch, from.branch].filter(Boolean).map(name => 'refs/heads/' + name)), upstreamRefs: string[] = [], upstreamHeads: string[] = [];
        for (const row of await lines(['for-each-ref', '--format=%(refname)%00%(upstream)', 'refs/heads/'])) {
            const [ref, upstream] = row.split('\0');
            if (!ref || !wanted.has(ref) || !upstream?.startsWith('refs/remotes/') || upstreamRefs.includes(upstream)) continue;
            const resolved = await run(['rev-parse', '--verify', '--quiet', upstream + '^{commit}'], { allowed: [0, 1, 128] });
            const value = this.utf8(resolved.stdout).trim();
            if (resolved.code === 0 && HASH.test(value)) { upstreamRefs.push(upstream); upstreamHeads.push(value); }
        }
        const exclude = upstreamHeads.map(value => '^' + value);
        const added = await lines(['rev-list', `${anchor}..${head}`]);
        const local = await lines(['rev-list', `${anchor}..${head}`, ...exclude]);
        const mergesAdded = await lines(['rev-list', '--merges', `${anchor}..${head}`, ...exclude]);
        const mergesDropped = await lines(['rev-list', '--merges', `${head}..${anchor}`]);
        // patch-id 相同的两边提交互相抵消（rebase、重放、cherry-pick 后的同一改动），剩下的才是真正新增或丢掉的改动。
        const unmatchedAdded = new Set(await lines(['rev-list', '--no-merges', '--right-only', '--cherry-pick', `${anchor}...${head}`]));
        const unmatchedDropped = new Set(await lines(['rev-list', '--no-merges', '--left-only', '--cherry-pick', `${anchor}...${head}`]));
        const touchingAdded = await lines(['rev-list', '--full-history', '--no-merges', `${anchor}..${head}`, ...exclude, '--', ...related]);
        const touchingDropped = await lines(['rev-list', '--full-history', '--no-merges', `${head}..${anchor}`, '--', ...related]);
        sources.upstream = added.length - local.length; sources.merges = mergesAdded.length;
        sources.unrelated = local.length - mergesAdded.length - touchingAdded.length;
        if (mergesAdded.length + mergesDropped.length > REBASE_MERGE_LIMIT) refusals.push({ code: 'TOO_MANY_COMMITS', message: `两边相差的合并提交超过 ${REBASE_MERGE_LIMIT} 个；不自动迁移。` });
        const touched = (commit: string) => names(['diff-tree', '--no-commit-id', '-r', '-z', '--name-only', '--no-renames', '--root', commit, '--', ...related]);
        const patchId = async (commit: string): Promise<string | undefined> => {
            try {
                const patch = (await run(['diff-tree', '-p', '-r', '--root', '--no-commit-id', '--full-index', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames', commit])).stdout;
                return patch.length ? this.utf8((await run(['patch-id', '--stable'], { input: patch })).stdout).trim().split(' ')[0] || undefined : undefined;
            } catch { return undefined; }
        };
        let taskPatchIds: Set<string> | undefined;
        for (const commit of touchingAdded) {
            if (!unmatchedAdded.has(commit)) { sources.replayed++; continue; }
            if (!taskPatchIds) {
                taskPatchIds = new Set();
                for (const value of recorded) if (HASH.test(value)) { const found = await patchId(value); if (found) taskPatchIds.add(found); }
            }
            const own = await patchId(commit);
            if (own && taskPatchIds.has(own)) { sources.task++; continue; }
            for (const name of await touched(commit)) refusals.push({ code: 'FOREIGN_COMMIT', path: name, commit, message: `提交 ${short(commit)} 改到这个任务文件，它不在上游，也不是本任务记录过的提交或旧锚点里已有提交的重放（patch-id 不同）。` });
        }
        for (const commit of touchingDropped) {
            if (!unmatchedDropped.has(commit)) continue;
            for (const name of await touched(commit)) refusals.push({ code: 'DROPPED_COMMIT', path: name, commit, message: `旧锚点里的提交 ${short(commit)} 改过这个任务文件，当前 HEAD 里没有它或等价提交（可能被 reset、丢弃或改写）。` });
        }
        // 合并提交没有 patch-id：任务文件的内容必须和某个父提交一致（来自那一侧的提交已在上面逐个核对），合并时另改的不放行。
        if (mergesAdded.length + mergesDropped.length <= REBASE_MERGE_LIMIT) for (const [commit, dropped] of [...mergesAdded.map(item => [item, false] as const), ...mergesDropped.map(item => [item, true] as const)]) {
            const parents = (await lines(['rev-list', '--parents', '-n', '1', commit]))[0]?.split(' ').slice(1) || [];
            let resolved: Set<string> | undefined;
            for (const parent of parents) {
                const differs = new Set(await names(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', parent, commit, '--', ...related]));
                resolved = resolved ? new Set([...resolved].filter(name => differs.has(name))) : differs;
            }
            for (const name of resolved || []) refusals.push(dropped
                ? { code: 'DROPPED_COMMIT', path: name, commit, message: `旧锚点里的合并提交 ${short(commit)} 在合并时改过这个任务文件，当前 HEAD 里已没有这个合并。` }
                : { code: 'MERGE_RESOLUTION', path: name, commit, message: `合并提交 ${short(commit)} 里这个任务文件和每个父提交都不同（合并时另外改过），不能认定来自上游或本任务。` });
        }
        const differ = new Set(await names(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', anchor, head, '--', ...related]));
        const relatedSet = new Set(related);
        for (const file of state.files) {
            const both = [file.path, ...(file.oldPath ? [file.oldPath] : [])];
            if (!both.some(name => relatedSet.has(name))) continue;
            if (file.conflict) refusals.push({ code: 'CONFLICT', path: file.path, message: '任务文件有未解决的冲突。' });
            else if (both.some(name => differ.has(name))) refusals.push({ code: 'WORKTREE_UNCERTAIN', path: file.path, message: '这个任务文件在旧锚点和当前 HEAD 的版本不同，现在又有未提交改动：无法确认换分支或重放时没有改动工作区，原分类也保不住。先核对内容，提交或另行处理后再调用。' });
        }
        const seen = new Set<string>();
        return { refusals: refusals.filter(item => { const key = [item.code, item.path, item.commit].join('\0'); if (seen.has(key)) return false; seen.add(key); return true; }), sources, upstreamRefs };
    }
    // Editor tools compare project-relative paths, also for a task that lives in a submodule.
    async scopeTaskPaths(id: string): Promise<{ paths: string[]; canContinue: boolean; repo: string } | null> {
        // Runs before every editor write, so it only reads what the check needs instead of a full status scan.
        const task = await this.taskScopes().lookup(id, async name => {
            const known = this.repositories.find(item => item.id === name && item.initialized && !item.error);
            if (!known) return this.scopedRepo(name);
            const ref = await this.text(known.path, ['symbolic-ref', '--quiet', 'HEAD'], [0, 1]);
            return { branch: ref.startsWith('refs/heads/') ? ref.slice(11) : '', head: await this.text(known.path, ['rev-parse', '--verify', 'HEAD'], [0, 128]) };
        });
        return task && { paths: task.repo === '.' ? task.paths : task.paths.map(name => task.repo + '/' + name), canContinue: task.canContinue, repo: task.repo };
    }
    // 编辑器写工具的目标不在任务范围内时自动扩展：names 是工程相对路径，按任务所属仓库换成仓库相对路径再走 scopeExtend
    // （同样的延续检查和上限）。返回实际新加进任务的工程相对路径；任务不存在时返回 null。
    async scopeTaskExtendProject(id: string, names: string[]): Promise<string[] | null> {
        const task = await this.taskScopes().lookup(id, async name => {
            const known = this.repositories.find(item => item.id === name && item.initialized && !item.error);
            if (!known) return this.scopedRepo(name);
            const ref = await this.text(known.path, ['symbolic-ref', '--quiet', 'HEAD'], [0, 1]);
            return { branch: ref.startsWith('refs/heads/') ? ref.slice(11) : '', head: await this.text(known.path, ['rev-parse', '--verify', 'HEAD'], [0, 128]) };
        });
        if (!task) return null;
        const prefix = task.repo === '.' ? '' : task.repo + '/';
        // 子模块任务只能收子模块里的路径；外层仓库任务可以写子模块里的路径（只供编辑器工具使用，见 submoduleNote）。
        const outside = prefix ? names.filter(name => !name.startsWith(prefix)) : [];
        if (outside.length) throw new Error(`任务属于子模块 ${task.repo}，不能自动加入它以外的路径：${outside.join('、')}；请用对应仓库的任务。`);
        const relative = names.map(name => name.slice(prefix.length)).filter(name => !task.paths.includes(name));
        if (!relative.length) return [];
        const extended = await this.scopeExtend(task.repo, id, relative) as { added?: string[] };
        return (extended.added ?? []).map(name => prefix + name);
    }
    async scopeReview(repo: string, id: string, paths?: string[], includePointers = false, amendRevision?: string) {
        const store = this.taskScopes();
        const state = await this.taskScopeState(repo, [...await store.paths(id), ...(paths || [])]);
        if (amendRevision !== undefined) {
            if (!HASH.test(amendRevision) || !state.branch || state.head !== amendRevision) throw new Error('修订检查需要当前有名分支 HEAD 的完整 SHA，请重新读取目标提交。');
            // Message-only amend still checks the whole index, including an empty one.
            paths = state.files.filter(STAGED).flatMap(file => file.oldPath ? [file.path, file.oldPath] : [file.path]);
        }
        return store.review(state, id, paths, includePointers);
    }
    // warn 审核策略的警告附带的差异摘录：HEAD → 磁盘（含已暂存和未暂存的全部改动），超过 limit 个字符截断。只读。
    async reviewDiff(id: string, name: string, limit: number): Promise<{ text: string; truncated: boolean }> {
        const repo = await this.scopedRepo(id);
        this.safePath(repo, name);
        const base = repo.head || await this.text(repo.path, ['hash-object', '-t', 'tree', '--stdin']);
        const result = await this.git(repo.path, ['--no-replace-objects', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', base, '--', name], { previewBytes: limit * 4 + 1 });
        let text = result.stdout.toString('utf8');
        if (!text && repo.files.some(file => file.path === name && file.index === '?')) text = '（未跟踪的新文件，整份内容都会纳入）';
        return text.length > limit ? { text: text.slice(0, limit), truncated: true } : { text, truncated: false };
    }
    async scopeApprove(repo: string, id: string, paths: string[], reviewId: string, expectedState: string) {
        const state = await this.taskScopeState(repo, [...await this.taskScopes().paths(id), ...paths]);
        if ((await this.taskScopes().review(state, id, paths)).snapshotVersion !== expectedState) throw new Error(t('git.scope.reviewChanged'));
        await this.taskScopes().approve(state, id, paths, reviewId);
    }
    async agentReferencePage(id: string, kind: 'branches' | 'remoteBranches' | 'stashes', query: { offset: number; limit: number; text?: string; version?: string }) {
        const repo = await this.repo(id, true);
        const values = kind === 'branches' ? await this.localBranches(repo) : kind === 'stashes' ? await this.stashes(id) : (await this.details(id)).remoteBranches;
        const filtered = values.filter(item => !query.text || JSON.stringify(item).toLowerCase().includes(query.text.toLowerCase()));
        const version = sha(JSON.stringify([id, kind, query.text || '', values]));
        if ((query.offset > 0 && !query.version) || query.version && query.version !== version) throw new FileStateChangedError(t('git.refsChanged'));
        return { repo: id, repoVersion: repo.version, version, entries: filtered.slice(query.offset, query.offset + query.limit), total: filtered.length, offset: query.offset, nextOffset: query.offset + query.limit < filtered.length ? query.offset + query.limit : undefined, remoteCacheOnly: true };
    }
    async agentDiffPage(id: string, query: { path: string; area: 'worktree' | 'index' | 'commit' | 'stash' | 'conflict'; revision?: string; stashPart?: ChangedFile['stashPart']; view: 'summary' | 'patch' | 'before' | 'after' | 'lines'; offset: number; limit: number; version?: string }) {
        await this.repo(id, true);
        const diff = await this.diff({ repo: id, path: query.path, area: query.area, revision: query.revision, stashPart: query.stashPart });
        // Historical comparisons may contain a fresh temporary filename in their headers.
        // Stable virtual headers keep versioned fragments bound to content rather than temp paths.
        let body = false;
        const patch = diff.patch.split('\n').map(line => {
            if (line.startsWith('@@')) body = true;
            if (!body && line.startsWith('diff --git ')) return 'diff --git ' + JSON.stringify('a/' + query.path) + ' ' + JSON.stringify('b/' + query.path);
            if (!body && line.startsWith('--- ')) return '--- ' + (diff.before.exists ? JSON.stringify('a/' + query.path) : '/dev/null');
            if (!body && line.startsWith('+++ ')) return '+++ ' + (diff.after.exists ? JSON.stringify('b/' + query.path) : '/dev/null');
            return line;
        }).join('\n');
        const key = (c: FileContent) => [c.exists, c.lfs, sha(c.text ?? c.image ?? c.notice ?? '')];
        const version = sha(JSON.stringify([id, query.path, query.area, query.revision, key(diff.before), key(diff.after), sha(patch), diff.partial?.version, diff.conflict?.version]));
        if ((query.offset > 0 && !query.version) || query.version && query.version !== version) throw new FileStateChangedError(t('git.diffChanged'));
        const metadata = (c: FileContent) => ({ exists: c.exists, kind: c.image ? 'image' : c.notice ? 'notice' : 'text', characters: c.text?.length || 0, notice: c.notice, lfs: c.lfs });
        const common = { repo: id, path: query.path, area: query.area, version, before: metadata(diff.before), after: metadata(diff.after), partialVersion: diff.partial?.version, partialReason: diff.partialReason, conflict: diff.conflict ? { path: diff.conflict.path, version: diff.conflict.version, status: diff.conflict.status, operation: diff.conflict.operation, sideChoices: diff.conflict.sideChoices, resolution: diff.conflict.resolution, blockedReason: diff.conflict.blockedReason, submodule: diff.conflict.submodule } : undefined, summary: diff.summary, patchNotice: diff.patchNotice, offset: query.offset, unit: query.view === 'lines' ? 'lines' : 'UTF-16 characters' };
        if (query.view === 'lines') {
            const lines = diff.partial?.hunks.flatMap(hunk => hunk.lines.map(line => ({ ...line, hunk: hunk.header, text: line.text.slice(0, 1600), truncated: line.text.length > 1600 }))) || [];
            const limit = Math.min(200, query.limit);
            return { ...common, total: lines.length, lines: lines.slice(query.offset, query.offset + limit), nextOffset: query.offset + limit < lines.length ? query.offset + limit : undefined };
        }
        const text = query.view === 'patch' ? patch : query.view === 'before' ? diff.before.text || '' : query.view === 'after' ? diff.after.text || '' : '';
        return { ...common, total: text.length, text: text.slice(query.offset, query.offset + query.limit), nextOffset: query.offset + query.limit < text.length ? query.offset + query.limit : undefined };
    }

    async workspaceCommand(directory: string, args: string[]) {
        return this.git(directory, args, { timeout: 180000 });
    }
    async workspaceIdentity(directory: string) {
        const actual = await fs.realpath(directory);
        if (await this.text(actual, ['rev-parse', '--is-inside-work-tree']) !== 'true') throw new Error(t('git.nonBareOnly'));
        const root = await fs.realpath(await this.text(actual, ['rev-parse', '--show-toplevel']));
        const common = await fs.realpath(path.resolve(actual, await this.text(actual, ['rev-parse', '--git-common-dir'])));
        const gitDir = await fs.realpath(await this.text(actual, ['rev-parse', '--absolute-git-dir']));
        const head = await this.text(actual, ['rev-parse', 'HEAD']);
        const branch = (await this.git(actual, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowed: [0, 1] })).stdout.toString('utf8').trim();
        return { root, common, gitDir, head, branch };
    }

    supportedActions(): Action[] { return [...ACTIONS]; }
    // 只供无头模式（headless.ts）使用：每次调用是一个独立进程，预览后把这份记录存盘，执行时原样放回，再走同一个 execute。
    heldPlan(token: string): StoredPlan | undefined { return this.plans.get(token); }
    restorePlan(token: string, stored: StoredPlan): void {
        if (stored.public.token !== token) throw new PlanRefusedError('PLAN_UNKNOWN', '预览记录与令牌不符，请重新预览。');
        this.plans.set(token, stored);
    }

    private async remoteProbeRepo(id: string): Promise<Repository> {
        const repo = this.repositories.find(value => value.id === id) || await this.repo(id, true);
        if (!repo.initialized || repo.error) throw new Error(repo.error || t('main.repoUnreadable'));
        if (await fs.realpath(await this.text(this.project, ['rev-parse', '--show-toplevel'])) !== this.root) throw new Error(t('git.projectChanged'));
        let current = repo;
        while (true) {
            if (!inside(this.root, current.path) || await fs.realpath(current.path) !== current.path) throw new Error(t('git.externalSymlink'));
            await fs.lstat(path.join(current.path, '.git'));
            if (current.path !== this.root && await fs.realpath(await this.text(current.path, ['rev-parse', '--show-toplevel'])) !== current.path) throw new Error(t('git.submoduleNotInitialized'));
            const partial = await this.git(current.path, ['config', '--get', 'extensions.partialClone'], { allowed: [0, 1] });
            const promisors = await this.text(current.path, ['config', '--type=bool', '--get-regexp', '^remote\\..*\\.promisor$'], [0, 1]);
            if (partial.code === 0 || /\s+true$/m.test(promisors)) throw new Error(t('git.partialClone'));
            if (current.parent === undefined) break;
            const parent = this.repositories.find(value => value.id === current.parent);
            if (!parent || !(await this.links(parent.path)).has(path.relative(parent.path, current.path).split(path.sep).join('/'))) throw new Error(t('git.submoduleOwnerChanged'));
            current = parent;
        }
        return repo;
    }

    async remoteChanged(id: string): Promise<boolean> {
        if (this.taskState?.status === 'running') throw new Error(t('git.remoteProbe.taskRunning'));
        if (this.remoteProbes) throw new Error('推送预览正在检查远端，请稍后再检查。');
        const repo = await this.remoteProbeRepo(id);
        const remotes = (await this.text(repo.path, ['remote'])).split('\n').filter(Boolean);
        const advertised = new Map<string, string>();
        const urls = new Map<string, string>();
        for (const remote of remotes) {
            await this.git(repo.path, ['check-ref-format', 'refs/remotes/' + remote + '/probe']);
            urls.set(remote, await this.text(repo.path, ['remote', 'get-url', '--all', remote]));
            const heads = await this.text(repo.path, ['ls-remote', '--heads', '--', remote]);
            for (const line of heads.split('\n').filter(Boolean)) {
                const match = /^(?:([a-f0-9]{40}|[a-f0-9]{64}))\trefs\/heads\/(.+)$/.exec(line);
                if (!match?.[1] || !match[2]) throw new Error(t('git.remoteProbe.invalidResponse'));
                advertised.set('refs/remotes/' + remote + '/' + match[2], match[1]);
            }
        }
        // Another Git client may have fetched during the network request; compare against fresh local refs.
        const local = new Map<string, string>();
        for (const remote of remotes) {
            if (await this.text(repo.path, ['remote', 'get-url', '--all', remote]) !== urls.get(remote)) throw new Error(t('git.remoteProbe.configChanged'));
            const prefix = 'refs/remotes/' + remote + '/';
            const refs = await this.text(repo.path, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)', prefix]);
            for (const line of refs.split('\n').filter(Boolean)) {
                const [ref, object, symbolic] = line.split('\t');
                if (ref?.startsWith(prefix) && object && !symbolic) local.set(ref, object);
            }
        }
        if ((await this.text(repo.path, ['remote'])).split('\n').filter(Boolean).join('\n') !== remotes.join('\n')) throw new Error(t('git.remoteProbe.listChanged'));
        return advertised.size !== local.size || [...advertised].some(([ref, object]) => local.get(ref) !== object);
    }

    private async fetchRemoteRefs(repo: Repository, selected?: string): Promise<void> {
        const remotes = (await this.text(repo.path, ['remote'])).split('\n').filter(Boolean);
        if (selected && !remotes.includes(selected)) throw new Error(t('git.remoteProbe.notFound'));
        if (!remotes.length) throw new Error(t('git.remoteProbe.none'));
        for (const remote of selected ? [selected] : remotes) {
            await this.git(repo.path, ['check-ref-format', 'refs/remotes/' + remote + '/probe']);
            // Explicit destination/refmap isolates this fetch from mirror/local-branch refspecs.
            await this.git(repo.path, ['fetch', '--no-tags', '--no-prune-tags', '--prune', '--no-recurse-submodules', '--refmap=', '--', remote, '+refs/heads/*:refs/remotes/' + remote + '/*'], { timeout: 180000, log: true });
        }
        this.fetchedAt[repo.id] = new Date().toISOString();
    }

    // Shown as the last task after a reload that cut a Git operation short, so the panel and git_desk_task_status say so.
    reportInterrupted(text: string): void {
        if (this.taskState) return;
        const now = new Date().toISOString();
        this.taskState = { id: randomUUID(), title: '上次重载时 Git 操作可能被中断', status: 'failed', log: text + '\n', startedAt: now, finishedAt: now };
    }
    task(): Task | null { return this.taskState ? { ...this.taskState, repositories: this.taskState.repositories?.map(row => ({ ...row })) } : null; }
    // 按执行任务 ID 查当前任务或最近结束的任务；都没有时返回 null。
    recentTask(id: string): Task | null {
        if (this.taskState?.id === id) return this.task();
        const found = this.recentTasks.find(item => item.id === id);
        // 扩展重载后内存是空的；旧模块跑完的任务从磁盘记录里找。
        return found ? { ...found, repositories: found.repositories?.map(row => ({ ...row })) } : this.recentStore.find(id);
    }
    // 按执行时用的预览令牌找已结束的任务（只认磁盘记录里的令牌摘要），供重载后的 git_desk_task_status {token} 使用。
    recentTaskByToken(token: string): Task | null { return this.recentStore.findByToken(token); }
    // Text of one file at a revision (`HEAD:path`) or in the index (`:path`); null when it is not there.
    // An LFS pointer is resolved from the local object store without any network access.
    async fileAt(repoId: string, spec: string, limit = 16 * 1024 * 1024): Promise<string | null> {
        const repo = await this.repo(repoId);
        if (!/^[A-Za-z0-9_./~^@{}:\u4e00-\u9fff-]{1,4200}$/.test(spec) || spec.startsWith('-')) throw new Error(t('git.read.invalidRevisionPath'));
        const result = await this.git(repo.path, ['--no-replace-objects', 'cat-file', 'blob', spec], { allowed: [0, 128] });
        if (result.code !== 0) return null;
        if (result.stdout.length > limit) throw new Error(t('git.read.tooLarge'));
        const pointer = result.stdout.length < 1024 && /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/.test(this.utf8(result.stdout)) ? /^oid sha256:([0-9a-f]{64})$/m.exec(this.utf8(result.stdout)) : null;
        if (!pointer) return this.utf8(result.stdout);
        const oid = pointer[1]!, common = path.resolve(repo.path, await this.text(repo.path, ['rev-parse', '--git-common-dir']));
        const object = path.join(common, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
        let bytes: Buffer;
        try { bytes = await fs.readFile(object); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; throw new Error(t('git.read.lfsMissing', { spec, oid: oid.slice(0, 12) })); }
        if (bytes.length > limit) throw new Error(t('git.read.tooLarge'));
        return this.utf8(bytes);
    }
    // Language keys touched by a change: usages, fallback coverage, placeholders, first commit and a CSV draft.
    async languageKeys(repoId: string, options: LanguageKeyOptions = {}): Promise<LanguageKeyAudit> {
        const repo = await this.repo(repoId);
        return auditLanguageKeys(repo.path, async (args, allowed) => this.utf8((await this.git(repo.path, args, { allowed: allowed ?? [0] })).stdout), options);
    }
    // Asset/.meta consistency of what would be committed (index) or of the files on disk (worktree).
    async metaCheck(repoId: string, options: MetaCheckOptions = {}): Promise<MetaCheckResult> {
        const repo = await this.repo(repoId, true);
        return checkMeta(repo.path, repo.files, async (args, allowed) => this.utf8((await this.git(repo.path, args, { allowed: allowed ?? [0] })).stdout), options);
    }

    /**
     * immediate：预览后没有经过确认框就执行（面板对已确认过的常规整体更新）。只有这时整体更新沿用预览留下的进程、
     * 省掉开头那一轮状态复核；经过确认框的执行可能隔了很久，照旧由新进程先整体复核、有变化就在获取前停下。
     */
    execute(token: string, scopeTaskId?: string, immediate = false): Task {
        if (this.taskState?.status === 'running') { this.host.assertAvailable?.(); throw new Error(t('git.taskRunning')); }
        // 先写忙标记再核对无头锁（assertAvailable）：与无头模式“先拿锁再看标记”配对；没开始执行就撤掉标记。
        const marker = this.host.gitBusyMarker, busy = marker ? markBusySync(marker) : undefined;
        try { return this.executeMarked(token, scopeTaskId, () => { if (marker) clearBusySync(marker, busy); }, immediate); }
        catch (error) { if (marker) clearBusySync(marker, busy); throw error; }
    }
    private readonly planSessions = new WeakMap<StoredPlan, ProjectUpdateSession>();
    private executeMarked(token: string, scopeTaskId: string | undefined, finished: () => void, immediate = false): Task {
        this.host.assertAvailable?.();
        const plan = this.plans.get(token);
        this.plans.delete(token);
        const session = this.takeUpdateSession(token);
        if (session && plan && immediate) this.planSessions.set(plan, session); else session?.stop();
        if (!plan) throw new PlanRefusedError('PLAN_UNKNOWN', '操作预览不存在、已执行、过期后已清理或已被更新的预览挤出，请重新预览。');
        if (plan.public.expiresAt <= Date.now()) throw new PlanRefusedError('PLAN_EXPIRED', `操作预览已过期（有效期 ${PLAN_TTL_MS / 60000} 分钟），请重新预览。`, plan.public.expiresAt);
        this.taskState = { id: randomUUID(), title: plan.public.title, status: 'running', log: '', startedAt: new Date().toISOString(), ...(plan.projectUpdate ? { kind: 'updateAll' as const } : {}), ...(['fetch', 'fetchAll'].includes(plan.request.action) ? { remoteOnly: true } : {}), ...(EDITOR_FREE_ACTIONS.has(plan.request.action) || plan.syncPush?.mode === 'push' ? { editorFree: true } : {}) };
        if (plan.projectUpdate) this.taskState.repositories = plan.projectUpdate.entries.map(entry => ({ id: entry.id, status: 'queued', phase: t('misc.update.phase.waiting'), phaseId: 'waiting', detail: entry.detail, branch: entry.branch }));
        if (plan.forkTool) this.taskState.repositories = [...plan.forkTool.targets.map(entry => ({ id: entry.id, status: 'queued' as const, phase: t('misc.fork.phaseWaiting'), detail: '', branch: entry.branch })), ...plan.forkTool.skipped.map(entry => ({ id: entry.id, status: 'skipped' as const, phase: t('misc.fork.phaseSkipped'), detail: entry.detail }))];
        const metrics: OperationMetrics = { elapsedMs: 0, gitCalls: 0, gitMs: 0, networkGitMs: 0 }, started = Date.now();
        void this.metricsContext.run(metrics, () => this.runReopening(plan, scopeTaskId)).then(() => {
            if (this.taskState) this.taskState.status = 'success';
            this.log(t('git.log.done'));
        }, error => {
            if (this.taskState) {
                this.taskState.status = 'failed';
                if (error instanceof ProjectUpdateStateChangedError) this.taskState.recovery = 'repreview';
                for (const row of this.taskState.repositories || []) {
                    if (row.status === 'queued') { row.status = 'skipped'; row.phase = t('misc.update.phase.notRun'); row.phaseId = 'notRun'; row.detail = t('git.update.notStarted'); }
                    else if (row.status === 'running') { row.status = 'failed'; row.phase = t('misc.update.phase.stopped'); row.phaseId = 'stopped'; row.detail = redact(message(error)).slice(0, 1000); }
                }
            }
            this.log('\n操作停止：' + message(error) + '\n已完成的操作不会自动撤回。请刷新检查状态后再处理。\n');
        }).finally(() => {
            // Git 已经结束：先撤忙标记，后面的结果整理出错也不会留下标记。
            finished();
            if (this.taskState) {
                this.taskState.finishedAt = new Date().toISOString(); this.taskState.metrics = { ...metrics, elapsedMs: Date.now() - started };
                const finished = { ...this.taskState, log: this.taskState.log.slice(-RECENT_TASK_LOG), repositories: this.taskState.repositories?.map(row => ({ ...row })) };
                this.recentTasks = [finished, ...this.recentTasks.filter(item => item.id !== finished.id)].slice(0, RECENT_TASK_LIMIT);
                if (!this.recentStore.save(finished, token)) this.log('\n任务结果未能写入本机记录，重载插件后可能查不到；本次 Git 执行结果不受影响。\n');
            }
            if (this.taskState?.repositories) {
                if (!this.updateResults.save(this.taskState)) this.log(t('git.log.resultNotSaved'));
                this.lastProjectUpdate = { ...this.taskState, repositories: this.taskState.repositories.map(row => ({ ...row })) };
            }
            this.lastScan = 0;
        });
        return { ...this.taskState };
    }

    /**
     * 整体更新的编辑器检查。拦下它的只是一个没有草稿的 Prefab 编辑时不再要求先手动退出：返回这个 Prefab，执行时代为关闭、
     * 更新后重开（同 pull 的 reopenPrefab）。有草稿、多个 Prefab、当前标签不是它，或宿主不能代为关闭时，照旧抛出原来的拒绝。
     */
    private async updateEditorCheck(touched: string[] | undefined): Promise<{ note?: string; prefab?: { uuid: string; name: string } }> {
        try { return { note: (await this.host.checkEditor(true, touched)) || undefined }; }
        catch (error) {
            if (!(error instanceof EditorPreparationRequiredError) || !this.host.prefabForReopen || !this.host.parkPrefab || !this.host.reopenPrefab) throw error;
            const prefab = await this.host.prefabForReopen().catch(() => null);
            if (!prefab) throw error;
            return { prefab };
        }
    }

    private async prefabForReopen(): Promise<{ uuid: string; name: string } | null> {
        if (!this.host.prefabForReopen || !this.host.parkPrefab || !this.host.reopenPrefab) throw new Error('当前环境不能代为关闭和重新打开 Prefab（reopenPrefab 只在 Creator 主工程可用）。');
        return this.host.prefabForReopen();
    }
    // pull + reopenPrefab：Prefab 关闭之后，无论拉取成功、失败还是在编辑器准备阶段停下，都重新打开并恢复选中。
    // 重新打开失败只记日志，不把已完成的拉取报成失败。
    private async runReopening(plan: StoredPlan, scopeTaskId?: string): Promise<void> {
        const parking: { parked?: ParkedPrefab | null } = {};
        let failed = false, failure: unknown;
        try { await this.run(plan, scopeTaskId, parking); } catch (error) { failed = true; failure = error; }
        if (parking.parked) {
            try { this.log((await this.host.reopenPrefab!(parking.parked)) + '。\n'); }
            catch (error) { this.log('重新打开 Prefab 失败：' + message(error) + '；请在 Creator 里手动打开 ' + (parking.parked.url || parking.parked.name) + '。\n'); }
        }
        if (failed) throw failure;
    }

    private async run(plan: StoredPlan, scopeTaskId?: string, parking?: { parked?: ParkedPrefab | null }): Promise<void> {
        const request = plan.request, repo = await this.operationRepo(request.repo, request.action);
        // Project updates validate every repository's semantic state in the runner before fetch.
        // Raw index cache refreshes must not invalidate an otherwise unchanged update preview.
        // A fetch only moves remote-tracking refs, so a file saved in Creator since its preview is no reason to stop it.
        const remoteOnly = request.action === 'fetch' || request.action === 'fetchAll';
        if (repo.path !== plan.root || (!plan.projectUpdate && !remoteOnly && (await this.planFingerprint(repo, plan.forkTool ? [] : plan.public.paths, request) !== plan.fingerprint || this.planScope(repo, request) !== plan.scope))) throw new Error(t('git.repoChangedAfterPreview'));
        if (plan.remote) {
            const destination = await this.text(repo.path, ['remote', 'get-url', ...(request.action === 'push' || request.action === 'syncPush' ? ['--push', '--all'] : []), plan.remote]);
            if (destination !== plan.destination) throw new Error(t('git.remoteUrlChanged'));
        }
        if (plan.stashVersion && sha(JSON.stringify(await this.stashes(repo.id))) !== plan.stashVersion) throw new StashStateChangedError(t('git.stash.listChanged'));
        if (request.action === 'checkoutRemote') {
            const source = (await this.details(repo.id)).remoteBranches.find(b => b.ref === request.remoteBranch);
            if (!source || source.sha !== plan.target) throw new Error(t('git.trackingChangedAfterPreview'));
        }
        this.log(`${plan.public.title}\n${plan.public.description}\n`);
        const cmd = (args: string[], input?: string) => this.git(repo.path, args, { input, timeout: 180000, log: true });
        const writingConflictSide = request.action === 'resolveConflict' && ['stage2', 'stage3', 'edited'].includes(request.resolution?.mode || '');
        const worktree = WORKTREE_ACTIONS.has(request.action) || writingConflictSide;
        let pullTarget: string | undefined;
        if (request.action === 'pull') {
            await cmd(['fetch', '--no-tags', '--no-recurse-submodules', '--', plan.remote!, plan.target!]);
            this.fetchedAt[repo.id] = new Date().toISOString();
            const refreshed = await this.repo(repo.id, true);
            if (refreshed.version !== repo.version) throw new Error(t('git.fetchStateChanged'));
            pullTarget = await this.text(repo.path, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
        }
        if (parking && request.action === 'pull' && request.reopenPrefab === true) {
            if (!this.host.parkPrefab || !this.host.reopenPrefab) throw new Error('当前环境不能代为关闭和重新打开 Prefab（reopenPrefab 只在 Creator 主工程可用），未拉取。');
            parking.parked = await this.host.parkPrefab();
            if (parking.parked) this.log(`已关闭 Prefab「${parking.parked.name}」（无未保存改动），拉取后重新打开。\n`);
        }
        // 拉取和切换分支只核对会被改写的文件（拉取按刚获取的 FETCH_HEAD 重新算）；其他改工作区的操作仍要求保存全部场景并退出 Prefab 编辑。
        let touched: string[] | undefined;
        if (pullTarget) touched = await this.worktreeTouched(repo, repo.head, pullTarget);
        else if (['switch', 'createBranch', 'checkoutRemote'].includes(request.action)) touched = plan.target ? await this.worktreeTouched(repo, repo.head, plan.target) : undefined;
        // 整体更新获取并规划完所有仓库后，才知道确切会改到哪些文件：检查和暂停资源导入挪到写入前的交接里（见 updateAll）。
        const deferred = request.action === 'updateAll';
        let paused = worktree && !deferred;
        if ((worktree && !deferred) || request.action === 'finishMerge') await this.host.checkEditor(true, touched);
        else if ((request.action === 'commit' || request.action === 'commitSelected') && this.requiresEditorForCommit(request.action === 'commitSelected' ? { ...repo, files: repo.files.filter(file => plan.public.paths.includes(file.path)).map(file => ({ ...file, index: 'M' })) } : repo) || request.action === 'amendCommit' && plan.public.paths.length) await this.host.checkEditor(false, this.editorScope(repo, plan.public.paths, request));
        if (worktree) {
            if (request.action === 'stashPush' || request.action === 'stashSelected') await this.assertStashable(repo, request.action === 'stashSelected');
            else if (request.action === 'syncSubmodules') this.assertSubmodulesSyncable(repo, this.selectedSubmodules(repo, request));
            // merge and cherryPick re-run their own overlap checks inside nativeMergeState / cherryPickState.
            else if (['switch','createBranch','checkoutRemote'].includes(request.action)) await this.assertMoveSafe(repo, plan.target || repo.head || 'HEAD', false);
            else if (!writingConflictSide && !isRebaseAction(request.action) && !['forkResetPreferred','forkSmartGit','forkResetDev','updateAll','discardLines','discardFiles','restoreFiles','restoreStashFiles','abortMerge','merge','beginMerge','pull','stashApply','cherryPick'].includes(request.action)) this.assertClean(repo);
            if (request.action === 'stashApply') { const files = await this.stashFiles(repo.id, plan.target!); this.assertMergeable(repo, files.map(f => f.path)); await this.assertStashRestorePaths(repo, files); }
            if (!deferred) await this.host.beforeWorktreeChange(touched);
        }
        let operationError: unknown;
        // Files the operation changed, when known exactly (project update): Creator refreshes only those folders.
        let written: string[] | undefined;
        try {
            if (worktree) {
                const latest = await this.repo(repo.id, true);
                if (latest.path !== plan.root || (!plan.projectUpdate && (await this.fingerprints(latest, plan.forkTool ? [] : plan.public.paths, request.action) !== plan.fingerprint || this.scopeVersion(latest, request.action) !== plan.scope))) throw new Error(t('git.editorPreparationChanged'));
                if (request.action === 'stashApply') await this.assertStashRestorePaths(latest, await this.stashFiles(latest.id, plan.target!));
            }
            switch (request.action) {
                case 'merge': {
                    const latest = await this.repo(repo.id, true), state = await this.nativeMergeState(latest, request);
                    if (state.version !== plan.mergeState) throw new MergeStateChangedError(t('git.merge.previewChanged'));
                    const prepared = await this.mergeSessions.save(repo.path, JSON.stringify(state.session), state.journal.draft.version);
                    const result = await this.git(repo.path, ['--no-replace-objects','-c','submodule.recurse=false','merge','--ff','--no-autostash','--no-overwrite-ignore','--no-edit',...(request.message ? ['-m',request.message] : []), state.session.target], { allowed: [0,1], timeout: 180000, log: true });
                    const after = await this.repo(repo.id, true);
                    if (after.branch !== state.session.branch) throw new Error(t('git.merge.branchChanged'));
                    if (after.operation === 'MERGE_HEAD' && after.head === state.session.head && this.utf8(await this.mergeFile(after, 'MERGE_HEAD')).trim() === state.session.target) {
                        await this.mergeSessions.save(repo.path, JSON.stringify({ ...state.session, phase: 'active' }), prepared.version);
                        if (result.code && !after.files.some(file => file.conflict)) throw new Error(t('git.merge.commitNotCreated'));
                        this.log(t('git.log.mergePending'));
                    } else {
                        if (result.code || after.operation || (await this.git(repo.path, ['merge-base','--is-ancestor',state.session.target,after.head], { allowed: [0,1] })).code) throw new Error(t('git.merge.unexpectedResult'));
                        this.log(t('git.log.mergeDone', { head: state.session.head, head2: after.head }));
                    }
                    break;
                }
                case 'cherryPick': {
                    const latest = await this.repo(repo.id, true), state = await this.cherryPickState(latest, request);
                    if (state.version !== plan.mergeState || latest.head !== repo.head || latest.branch !== repo.branch) throw new MergeStateChangedError('挑拣预览已变化，请重新预览。');
                    const report = async () => { const now = await this.repo(repo.id, true); return `HEAD ${now.head}，分支 ${now.branch || '游离'}，操作状态 ${now.operation || t('panel.none')}，已暂存 ${now.files.filter(STAGED).map(f => f.path).slice(0, 10).join('、') || t('panel.none')}`; };
                    const result = await this.git(repo.path, ['--no-replace-objects', '-c', 'submodule.recurse=false', 'cherry-pick', '--no-commit', ...(request.mainline ? ['-m', String(request.mainline)] : []), state.target], { allowed: [0, 1], timeout: 180000, log: true });
                    if (result.code) throw new Error('Git 挑拣未成功，磁盘可能已部分写入：' + await report() + '。不自动重试或回滚，请检查现场。');
                    try {
                        await this.git(repo.path, ['cherry-pick', '--quit'], { log: true });
                        await this.git(repo.path, ['-c', 'submodule.recurse=false', 'reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: [...state.paths, ...state.pointers].join('\0') + '\0', allowed: [0, 1], log: true });
                        const staged = await this.git(repo.path, ['diff', '--cached', '--quiet', '--ignore-submodules=none', 'HEAD', '--'], { allowed: [0, 1] });
                        const after = await this.repo(repo.id, true);
                        if (after.head !== latest.head || after.branch !== latest.branch || after.operation || staged.code) throw new Error('HEAD、分支、操作状态或暂存区与预期不符。');
                        const wrong = await this.cherryPickMismatch(after, state.files);
                        if (wrong.length) throw new Error(`以下文件与预演结果不符：${wrong.slice(0, 10).join('、')}${wrong.length > 10 ? t('git.andMore', { count: wrong.length }) : ''}。`);
                    } catch (error) { throw new Error(message(error) + '\n挑拣内容已写入工作区：' + await report() + '。不自动重试或回滚，请检查后手工整理。'); }
                    this.log(`已把 ${state.target} 的 ${state.paths.length} 个文件写入工作区，未暂存、未提交。\n`);
                    break;
                }
                case 'beginRebase':
                case 'continueRebase':
                case 'abortRebase':
                case 'stageRebaseBinary': {
                    const latest = await this.repo(repo.id, true);
                    if (request.action === 'stageRebaseBinary') await this.host.checkEditor(true);
                    const rebase = (args: string[], allowed = [0]) => this.git(repo.path, [...rebaseConfig, 'rebase', ...args], { log: true, timeout: 180000, allowed, env: rebaseEnv });
                    if (request.action === 'beginRebase') {
                        const start = await this.beginRebaseState(latest, request.revision);
                        if (start.version !== plan.mergeState) throw new Error('Rebase 起点、上游或配置已变化。');
                        const { session } = start;
                        session.backup = 'refs/git-desk/backup/rebase-' + randomUUID();
                        const saved = await this.rebaseSessions.save(repo.path, JSON.stringify(session), start.journal.version);
                        await cmd(['update-ref', '--no-deref', '--create-reflog', '-m', 'Git Desk: backup before rebase', session.backup, session.head, '0'.repeat(session.head.length)]);
                        this.log(`已保留原提交：${session.backup} → ${session.head}\n`);
                        const checked = await this.repo(repo.id, true), again = await this.beginRebaseState(checked, request.revision);
                        if (checked.version !== latest.version || again.journal.version !== saved.version || again.policy !== start.policy || again.operation !== start.operation || rebaseHash(again.session) !== rebaseHash({ ...session, backup: '' })) throw new Error('备份期间仓库已改变，未启动 Rebase。');
                        const result = await rebase(['--merge', '--no-fork-point', '--no-autostash', '--no-rebase-merges', '--no-update-refs', '--no-autosquash', '--reapply-cherry-picks', '--keep-empty', '--empty=stop', '--reschedule-failed-exec', '--exec', REBASE_CHECK, '--onto', session.target, session.base], [0, 1, 128]);
                        const current = await this.repo(repo.id, true);
                        if (current.operation === 'rebase-merge') {
                            session.identity = await this.rebaseIdentity(current, session);
                            await this.rebaseSessions.save(repo.path, JSON.stringify(session), saved.version);
                        }
                        await this.reportRebase(current, session, result);
                    } else {
                        const state = await this.activeRebase(latest);
                        if (request.rebaseVersion !== state.version) throw new Error('Rebase 状态已改变，请重新读取。');
                        const { session } = state;
                        if (request.action === 'stageRebaseBinary') {
                            const name = request.paths![0]!, result = await this.rebaseBinary(latest, name, state.conflicts);
                            if (rebaseHash([state.version, result]) !== plan.mergeState) throw new Error('已审阅的二进制结果发生变化。');
                            await cmd(['-c', 'add.ignoreErrors=false', '-c', 'add.ignore-errors=false', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], name + '\0');
                            const after = await this.conflictIndex(latest, name);
                            if (after.entries.length !== 1 || after.entries[0]?.stage !== 0 || after.entries[0]?.object !== result.oid) throw new Error('暂存结果与预览不符，请检查索引；不重试或覆盖。');
                            this.log(`已暂存二进制决议 ${name} (${result.digest})；未继续 Rebase。\n`);
                            break;
                        }
                        if (state.version !== plan.mergeState) throw new Error('索引、Git 序列或磁盘已变化。');
                        if (request.action === 'abortRebase') {
                            await rebase(['--abort']);
                            const current = await this.repo(repo.id, true);
                            if (current.operation || 'refs/heads/' + current.branch !== session.branch || current.head !== session.head || current.files.length) throw new Error('终止结果未能核验，请检查现场。');
                            await this.rebasePolicy(current, session, session.base);
                            this.log(`已终止 Rebase 并恢复 ${current.head}；保留原提交备份，未推送。\n`);
                        } else {
                            if (state.continueReason) throw new Error(state.continueReason);
                            if (state.staged.length) {
                                const meta = await this.metaCheck(latest.id, { scope: 'index' });
                                if (meta.blockers.length || meta.truncated) throw new Error('暂存区资源与 .meta 校验未通过，请先修正。');
                                // Native sequencer can omit pre-commit; check the exact resolution before replay.
                                await cmd(['hook', 'run', '--ignore-missing', 'pre-commit']);
                                const checked = await this.activeRebase(await this.repo(repo.id, true));
                                if (checked.version !== state.version) throw new Error('校验后 Rebase 快照已变化，未继续。');
                            }
                            const result = await rebase(['--continue'], [0, 1, 128]);
                            await this.reportRebase(await this.repo(repo.id, true), session, result);
                        }
                    }
                    break;
                }
                case 'beginMerge': {
                    const latest=await this.repo(repo.id,true),state=await this.beginMergeState(latest,request);
                    if(state.version!==plan.mergeState || JSON.stringify(state.paths)!==JSON.stringify(plan.public.paths))throw new MergeStateChangedError(t('git.merge.beginChanged'));
                    const prepared=await this.mergeSessions.save(repo.path,JSON.stringify(state.session),state.journal.draft.version);
                    const checked=await this.repo(repo.id,true),again=await this.beginMergeState(checked,request);
                    if(checked.version!==latest.version || (await this.mergeJournal(checked)).draft.version!==prepared.version || again.session.policy!==state.session.policy || again.session.paths!==state.session.paths)throw new MergeStateChangedError(t('git.merge.recordChanged'));
                    const result=await this.git(repo.path,['--no-replace-objects','-c','submodule.recurse=false','-c','merge.renormalize=false','-c','merge.directoryRenames=false','-c','rerere.enabled=false','-c','rerere.autoupdate=false','merge','--no-ff','--no-commit','--no-autostash','--no-overwrite-ignore','--no-edit','--no-rerere-autoupdate','--no-stat','--strategy=ort','-Xno-renames',state.session.target],{allowed:[0,1],timeout:180000,log:true});
                    const after=await this.repo(repo.id,true);
                    if(after.head!==state.session.head || after.branch!==state.session.branch || after.operation!=='MERGE_HEAD' || this.utf8(await this.mergeFile(after,'MERGE_HEAD')).trim()!==state.session.target || this.utf8(await this.mergeFile(after,'ORIG_HEAD')).trim()!==state.session.head)throw new Error(t('git.merge.noPendingMerge'));
                    await this.mergeSessions.save(repo.path,JSON.stringify({...state.session,phase:'active'}),prepared.version);
                    this.log(t('git.log.mergeStarted', { next: after.files.some(f=>f.conflict)?'存在冲突，请解决后标记，或读取状态预览终止。':'请检查整个暂存结果，再预览完成合并。', code: result.code }));
                    break;
                }
                case 'abortMerge': {
                    const latest=await this.repo(repo.id,true),state=await this.abortMergeState(latest);
                    if(state.version!==request.mergeVersion || state.version!==plan.mergeState || JSON.stringify(state.paths)!==JSON.stringify(plan.public.paths))throw new MergeStateChangedError(t('git.merge.abortScopeChanged'));
                    await (async()=>{
                        const current=await this.repo(repo.id,true),again=await this.abortMergeState(current);
                        if(again.version!==state.version)throw new MergeStateChangedError(t('git.merge.abortStateChanged'));
                        // The confirmed abort discards both index-only resolutions and disk edits; merge --abort alone refuses that combination.
                        const drift=(file:ChangedFile)=>file.submodule && !STAGED(file) && file.worktree==='M' && !state.paths.includes(file.path);
                        const resolvedEdits=current.files.filter(file=>!file.conflict && UNSTAGED(file) && file.index!=='D' && !drift(file)).map(file=>file.path);
                        if(!state.session.native && resolvedEdits.length)await cmd(['-c','submodule.recurse=false','restore','--worktree','--',...resolvedEdits]);
                        await cmd(['--no-replace-objects','-c','submodule.recurse=false','-c','merge.autostash=false','merge','--abort']);
                        const after=await this.repo(repo.id,true),index=(await this.git(repo.path,['ls-files','--stage','-z'])).stdout;
                        if(after.head!==state.session.head || after.branch!==state.session.branch || after.operation || (!state.session.native && after.files.some(file=>!drift(file))) || sha(index)!==state.session.index)throw new Error(t('git.merge.abortUnexpected'));
                        this.log(t('git.log.mergeAborted'));
                    })();
                    break;
                }
                case 'discardLines': {
                    const latest=await this.repo(repo.id,true),state=await this.discardLineState(latest,request);
                    if(state.version!==plan.recoveryState || state.patch!==plan.public.patch || JSON.stringify([state.name])!==JSON.stringify(plan.public.paths))throw new FileStateChangedError(t('git.lines.discardScopeChanged'));
                    await (async()=>{
                        const checked=await this.repo(repo.id,true),again=await this.discardLineState(checked,request);
                        if(checked.version!==latest.version || again.version!==state.version)throw new FileStateChangedError(t('git.lines.discardStateChanged'));
                        await this.git(repo.path,[...DISCARD_LINE_APPLY,'--check','-'],{input:state.patch});
                        if(JSON.stringify((await this.recovery.readDisk(repo.path,state.name,CONTENT_LIMIT)).stamp)!==JSON.stringify(state.stamp) || sha(await this.mergeFile(repo,'index',READ_LIMIT))!==state.indexHash)throw new FileStateChangedError(t('git.lines.discardBeforeApply'));
                        await cmd([...DISCARD_LINE_APPLY,'-'],state.patch);
                        const disk=await this.recovery.readDisk(repo.path,state.name,CONTENT_LIMIT),after=await this.repo(repo.id,true);
                        if(!disk.bytes?.equals(state.expected) || disk.stamp.mode!==state.stamp.mode || after.head!==latest.head || after.branch!==latest.branch || sha(await this.mergeFile(repo,'index',READ_LIMIT))!==state.indexHash || await this.discardLinePolicy(repo,state.name)!==state.policy)throw new Error(t('git.lines.discardUnexpected'));
                        this.log(t('git.log.linesDiscarded'));
                    })();
                    break;
                }
                case 'discardFiles':
                case 'restoreFiles':
                case 'restoreStashFiles': {
                    const latest=await this.repo(repo.id,true),selected=await this.recoverySelection(latest,request);
                    if(selected.version!==plan.recoveryState || JSON.stringify(selected.paths)!==JSON.stringify(plan.public.paths))throw new Error(t('git.restore.stateChanged'));
                    const beforeHead=latest.head, beforeBranch=latest.branch;
                    const indexBytes=(await this.git(repo.path,['ls-files','--stage','-z'])).stdout;
                    await (async()=>{
                        const checked=await this.repo(repo.id,true),again=await this.recoverySelection(checked,request);
                        if(again.version!==selected.version || checked.version!==latest.version)throw new Error(t('git.restore.sourceChanged'));
                        // LFS paths: git's own smudge writes the real content from the local object store (checked in recoverySelection).
                        await this.git(repo.path,['--no-replace-objects','-c','submodule.recurse=false',...(selected.objects.some(o=>o.lfs)?['-c','filter.lfs.required=true']:[]),'restore','--worktree','--no-recurse-submodules','--overlay',...(selected.target?['--source='+selected.target]:[]),'--pathspec-from-file=-','--pathspec-file-nul'],{input:selected.paths.join('\0')+'\0',timeout:180000,log:true,...(selected.objects.some(o=>o.lfs)?{env:{GIT_LFS_SKIP_SMUDGE:'0'}}:{})});
                        if(await this.recoveryPolicy(repo,selected.paths,new Set())!==selected.policy)throw new Error(t('git.restore.attributesChanged'));
                        for(const object of selected.objects){
                            const disk=await this.recovery.readDisk(repo.path,object.path);
                            if(!disk.bytes)throw new Error('恢复后文件缺失：'+object.path);
                            // hash-object --path runs the clean filter, so an LFS file is compared as its pointer; the sha256 check rejects a written pointer.
                            const oid=(await this.git(repo.path,['hash-object','--stdin','--path='+object.path],{input:disk.bytes})).stdout.toString('utf8').trim();
                            if(object.lfs && (disk.stamp.size!==object.lfs.size || sha(disk.bytes)!==object.lfs.oid))throw new Error('恢复后不是 LFS 实际内容（可能写出了指针或被 lfs.fetchexclude 跳过），请核对：'+object.path);
                            if(oid!==object.oid || (process.platform!=='win32' && !!(disk.stamp.mode & 0o111)!==(object.mode==='100755')))throw new Error('恢复后内容或可执行位不等于固定来源，可能受 hooks 或并发编辑影响：'+object.path);
                        }
                        const after=await this.repo(repo.id,true),afterIndex=(await this.git(repo.path,['ls-files','--stage','-z'])).stdout;
                        if(after.head!==beforeHead||after.branch!==beforeBranch||!afterIndex.equals(indexBytes))throw new Error(t('git.restore.headChanged'));
                        if(request.action==='restoreStashFiles' && sha(JSON.stringify(await this.stashes(repo.id)))!==plan.stashVersion)throw new StashStateChangedError(t('git.restore.stashChanged'));
                    })();
                    break;
                }
                case 'addRemote':
                case 'setRemoteUrl':
                case 'setRemotePushUrl':
                case 'resetRemotePushUrl':
                    await this.remoteStore(repo).execute(request);
                    break;
                case 'resolveConflict': {
                    await this.host.checkEditor();
                    const latest = await this.repo(repo.id, true);
                    if (await this.fingerprints(latest, plan.public.paths) !== plan.fingerprint || this.scopeVersion(latest) !== plan.scope) throw new Error(t('git.conflict.editorCheckChanged'));
                    const view = await this.selectedResolution(latest, request);
                    const mode = request.resolution!.mode;
                    if (mode === 'submodule') {
                        const commit = request.resolution!.commit!;
                        try {
                            await cmd(['update-index', '--cacheinfo', `160000,${commit},${view.path}`]);
                            const after = await this.conflictIndex(latest, view.path);
                            if (after.entries.length !== 1 || after.entries[0]!.stage !== 0 || after.entries[0]!.mode !== '160000' || after.entries[0]!.object !== commit || after.entries[0]!.path !== view.path)
                                throw new Error('子模块指针的索引结果与确认的提交不一致。');
                        } catch (error) { throw new Error(message(error) + '\n索引可能已部分更新，请刷新核对；不会自动重试或回滚。'); }
                        this.log(`已把子模块 ${view.path} 的指针记录为 ${commit} 并移除冲突记录；未移动子模块检出。\n`);
                        this.log(t('git.log.conflictNext'));
                        break;
                    }
                    if (mode === 'stage2' || mode === 'stage3' || mode === 'edited') {
                        const stage = mode === 'edited' ? undefined : view.stages.find(s => s.stage === (mode === 'stage2' ? 2 : 3))!;
                        const root = dataPaths.conflictBackups(resolveDataRoot().root);
                        await fs.mkdir(root, { recursive: true, mode: 0o700 });
                        const backup = path.join(await fs.mkdtemp(path.join(root, 'resolution-')), path.basename(view.path));
                        await fs.writeFile(backup, view.working.text!, { flag: 'wx', mode: 0o600 });
                        this.log('原工作文件备份：' + backup + '\n');
                        await this.selectedResolution(latest, request);
                        const index = await this.conflictIndex(latest, view.path);
                        if (stage) await cmd(['checkout-index', '--force', `--stage=${stage.stage}`, '-z', '--stdin'], view.path + '\0');
                        else {
                            const filename = this.safePath(latest, view.path), handle = await fs.open(filename, constants.O_RDWR | (constants.O_NOFOLLOW || 0));
                            try {
                                const stat = await handle.stat();
                                const disk = await fs.lstat(filename);
                                if (!stat.isFile() || stat.nlink !== 1 || disk.isSymbolicLink() || stat.ino !== disk.ino || stat.dev !== disk.dev || (await handle.readFile()).toString('utf8') !== view.working.text)
                                    throw new Error('写入前工作文件变化，未保存合并结果。');
                                const bytes = Buffer.from(request.resolution!.text!, 'utf8');
                                for (let offset = 0; offset < bytes.length;) {
                                    const result = await handle.write(bytes, offset, bytes.length - offset, offset);
                                    if (!result.bytesWritten) throw new Error('合并结果写入中断；原文备份已保留。');
                                    offset += result.bytesWritten;
                                }
                                await handle.truncate(bytes.length);
                            } finally { await handle.close(); }
                        }
                        const correct = stage ? await this.text(latest.path, ['hash-object', '--', view.path]) === stage.object
                            : await fs.readFile(this.safePath(latest, view.path), 'utf8') === request.resolution!.text;
                        if (!correct || (await this.conflictIndex(latest, view.path)).raw !== index.raw) throw new Error('工作文件或冲突索引与预期不符；已保留备份，请核对现场。');
                        this.log('工作文件已保存所选结果，请重新读取并核对，再标记已解决。\n');
                        break;
                    }
                    const before = await this.fingerprints(latest, [view.path]);
                    try {
                        await cmd(view.resolution === 'delete'
                            ? ['rm', '--cached', '--pathspec-from-file=-', '--pathspec-file-nul']
                            : ['-c', 'add.ignoreErrors=false', '-c', 'add.ignore-errors=false', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], view.path + '\0');
                        const after = await this.conflictIndex(latest, view.path);
                        if (view.resolution === 'delete' ? after.entries.length !== 0 : after.entries.length !== 1 || after.entries[0]!.path !== view.path || after.entries[0]!.stage !== 0) throw new Error(t('git.conflict.indexMismatch'));
                        if (await this.fingerprints(latest, [view.path]) !== before) throw new Error(t('git.conflict.fileChangedWhileMarking'));
                        this.log(view.resolution === 'delete' ? t('git.log.conflictDeleted') : t('git.log.conflictStaged'));
                        this.log(t('git.log.conflictNext'));
                    } catch (error) { throw new Error(message(error) + '\n索引可能已部分更新，请刷新核对；不会自动重试或回滚。'); }
                    break;
                }
                case 'stageLines':
                case 'unstageLines': {
                    const patch = await this.selectedPatch(repo, request);
                    if (patch !== plan.public.patch) throw new Error(t('git.lines.patchChanged'));
                    const args = ['-c', 'apply.ignoreWhitespace=no', 'apply', '--cached', '--whitespace=nowarn', '-p1'];
                    await this.git(repo.path, [...args, '--check', '-'], { input: patch });
                    const latest = await this.repo(repo.id, true);
                    if (await this.fingerprints(latest, plan.public.paths) !== plan.fingerprint || this.scopeVersion(latest) !== plan.scope) throw new Error(t('git.lines.repoChanged'));
                    await cmd([...args, '-'], patch);
                    break;
                }
                case 'stage': await cmd(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], plan.public.paths.join('\0') + '\0'); break;
                case 'unstage':
                    if (repo.head) await cmd(['reset', '-q', 'HEAD', '--pathspec-from-file=-', '--pathspec-file-nul'], plan.public.paths.join('\0') + '\0');
                    else await cmd(['rm', '--cached', '-r', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], plan.public.paths.join('\0') + '\0');
                    break;
                case 'amendCommit': {
                    const latest = await this.repo(repo.id, true);
                    if (latest.path !== plan.root || await this.fingerprints(latest, plan.public.paths) !== plan.fingerprint || this.scopeVersion(latest) !== plan.scope) throw new Error(t('git.amend.editorCheckChanged'));
                    const checked = await this.amendState(latest, request);
                    if (checked.state !== plan.amendState) throw new Error(t('git.amend.stateChanged'));
                    const disk = await this.fingerprints(latest, plan.public.paths);
                    try {
                        await cmd(['--no-replace-objects', 'commit', '--amend', '--allow-empty', '--no-edit', '--cleanup=verbatim', '--file=-'], request.message!);
                        const next = await this.text(latest.path, ['--no-replace-objects', 'rev-parse', '--verify', 'HEAD']);
                        const branch = await this.text(latest.path, ['symbolic-ref', '--quiet', 'HEAD'], [0, 1]);
                        if (branch !== 'refs/heads/' + latest.branch || !HASH.test(next)) throw new Error(t('git.amend.headMismatch'));
                        const actual = await this.commitDetails(latest.id, next);
                        if (JSON.stringify(actual.parents) !== JSON.stringify(checked.commit.parents) || JSON.stringify(actual.author) !== JSON.stringify(checked.commit.author) || actual.message !== request.message) throw new Error(t('git.amend.metadataMismatch'));
                        const delta = (await this.git(latest.path, ['--no-replace-objects', 'diff-tree', '--no-commit-id', '-r', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '-z', latest.head, next, '--'])).stdout;
                        if (!delta.equals(checked.staged)) throw new Error(t('git.amend.treeMismatch'));
                        const index = await this.git(latest.path, ['--no-replace-objects', 'diff', '--cached', '--quiet', '--ignore-submodules=none', next, '--'], { allowed: [0, 1] });
                        const current = await this.repo(latest.id, true);
                        if (current.head !== next || current.branch !== latest.branch || current.operation || index.code !== 0 || await this.fingerprints(latest, plan.public.paths) !== disk) throw new Error('修订期间 HEAD、分支、操作状态、暂存区或所列工作文件再次发生变化。');
                        if (scopeTaskId) await this.taskScopes().recordCommit(scopeTaskId, latest.id, latest.head, next, latest.branch, plan.public.paths, 'amend');
                        this.log(t('git.log.amended', { head: latest.head, next }));
                    } catch (error) { throw new Error(message(error) + '\n修订可能已产生提交或 hooks 改动，请刷新核对；不会自动重试或回滚。'); }
                    break;
                }
                case 'finishMerge': {
                    const latest = await this.repo(repo.id, true);
                    const checked = await this.selectedMerge(latest, request);
                    if (latest.path !== plan.root || checked.view.version !== plan.mergeState || await this.fingerprints(latest, plan.public.paths) !== plan.fingerprint || this.scopeVersion(latest) !== plan.scope) throw new MergeStateChangedError(t('git.merge.editorCheckChanged'));
                    const disk = await this.fingerprints(latest, plan.public.paths);
                    try {
                        await cmd(['--no-replace-objects', 'commit', '--no-edit', '--cleanup=verbatim', '--file=-'], request.message!);
                        const next = await this.text(latest.path, ['--no-replace-objects', 'rev-parse', '--verify', 'HEAD']);
                        this.log(t('git.log.mergeCommitHead', { next }));
                        const actual = await this.commitDetails(latest.id, next);
                        if (JSON.stringify(actual.parents) !== JSON.stringify([latest.head, plan.target]) || actual.message !== request.message || await this.text(latest.path, ['symbolic-ref', '--quiet', 'HEAD'], [0, 1]) !== 'refs/heads/' + latest.branch) throw new Error(t('git.merge.commitMetadataMismatch'));
                        const delta = (await this.git(latest.path, ['--no-replace-objects', 'diff-tree', '--no-commit-id', '-r', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '-z', latest.head, next, '--'])).stdout;
                        const index = await this.git(latest.path, ['--no-replace-objects', 'diff', '--cached', '--quiet', '--ignore-submodules=none', next, '--'], { allowed: [0, 1] });
                        const current = await this.repo(latest.id, true);
                        if (!delta.equals(checked.staged) || index.code !== 0 || current.operation || await this.fingerprints(latest, plan.public.paths) !== disk) throw new Error(t('git.merge.commitTreeMismatch'));
                        this.log(t('git.log.mergeCompleted', { head: latest.head, target: plan.target, next }));
                    } catch (error) { throw new Error(message(error) + '\n合并提交或 hooks 改动可能已经发生，请刷新检查；不会自动重试、回滚或清除 MERGE 状态。'); }
                    break;
                }
                case 'commitSelected': {
                    if (!plan.expectedTree) throw new Error(t('git.commit.treeMissing'));
                    const current = await this.operationRepo(repo.id, request.action);
                    if (await this.fingerprints(current, plan.public.paths, request.action) !== plan.fingerprint || this.scopeVersion(current, request.action) !== plan.scope) throw new Error(t('git.commit.contentChanged'));
                    // 在临时索引里按 HEAD 加所选路径生成提交（git commit 用这份索引，钩子照常运行），真实暂存区里其他已暂存的文件不进提交、原样保留；
                    // 提交后只把所选路径的真实索引条目对齐到新 HEAD。
                    await fs.mkdir(this.cache, { recursive: true });
                    const dir = await fs.mkdtemp(path.join(this.cache, 'commit-selected-')), indexFile = path.join(dir, 'index');
                    const list = plan.public.paths.join('\0') + '\0';
                    try {
                        await this.git(repo.path, repo.head ? ['read-tree', repo.head] : ['read-tree', '--empty'], { indexFile });
                        await this.git(repo.path, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { indexFile, input: list, timeout: 180000, log: true });
                        if ((await this.git(repo.path, ['write-tree'], { indexFile })).stdout.toString('utf8').trim() !== plan.expectedTree) throw new Error('预览后的提交内容改变，未提交。');
                        await this.git(repo.path, ['commit', '--file=-'], { indexFile, input: request.message!.trim() + '\n', timeout: 180000, log: true });
                    } finally { await fs.rm(dir, { recursive: true, force: true }); }
                    const after = await this.operationRepo(repo.id, request.action), parents = await this.originalParents(repo, after.head);
                    if (after.branch !== repo.branch || after.head === repo.head || parents.length !== (repo.head ? 1 : 0) || repo.head && parents[0] !== repo.head || await this.text(repo.path, ['rev-parse', after.head + '^{tree}']) !== plan.expectedTree) throw new Error(t('git.commit.resultMismatch'));
                    try {
                        // reset 只改所选路径的索引条目（对齐到刚生成的 HEAD），不碰工作区和其他暂存条目；退出码 1 只表示仍有未暂存修改。
                        await this.git(repo.path, ['-c', 'submodule.recurse=false', 'reset', '-q', after.head, '--pathspec-from-file=-', '--pathspec-file-nul'], { input: list, allowed: [0, 1], log: true });
                    } catch (error) { throw new Error(`提交已生成（${after.head}），但所选文件的暂存区没能对齐到新提交：${message(error)}。不要重试提交；刷新后核对暂存区。`); }
                    if (scopeTaskId) await this.taskScopes().recordCommit(scopeTaskId, repo.id, repo.head, after.head, after.branch, plan.public.paths);
                    break;
                }
                case 'commit': {
                    const latest = await this.operationRepo(repo.id, request.action);
                    if (await this.fingerprints(latest, plan.public.paths, request.action) !== plan.fingerprint || this.scopeVersion(latest, request.action) !== plan.scope) throw new Error(t('git.commit.editorCheckChanged'));
                    const indexTree = await this.text(repo.path, ['write-tree']);
                    if (indexTree !== plan.expectedTree) throw new Error('暂存区与已审阅的差异不同，请重新预览。');
                    await cmd(['commit', '--file=-'], request.message!.trim() + '\n');
                    const current = await this.operationRepo(repo.id, request.action);
                    const parents = await this.originalParents(repo, current.head);
                    const tree = await this.text(repo.path, ['--no-replace-objects', 'rev-parse', current.head + '^{tree}']);
                    if (current.head === repo.head || current.branch !== repo.branch || parents.length !== (repo.head ? 1 : 0) || repo.head && parents[0] !== repo.head || tree !== indexTree) throw new Error(t('git.commit.indexResultMismatch'));
                    if (scopeTaskId) await this.taskScopes().recordCommit(scopeTaskId, repo.id, repo.head, current.head, current.branch, plan.public.paths);
                    break;
                }
                case 'fetch': await this.fetchRemoteRefs(repo, request.remote); break;
                case 'forkResetPreferred': case 'forkSmartGit': case 'forkResetDev': {
                    if (!plan.forkTool) throw new Error(t('git.fork.snapshotMissing'));
                    await executeForkTool(plan.forkTool, this.cache, value => this.log(value),
                        (cwd, args, allowed, options) => this.git(cwd, args, { allowed, timeout: 180000, log: true, indexFile: options?.indexFile }), row => {
                            const index = this.taskState?.repositories?.findIndex(value => value.id === row.id) ?? -1;
                            if (index >= 0 && this.taskState?.repositories) this.taskState.repositories[index] = { ...row, detail: redact(row.detail) };
                            this.log('[' + row.phase + '] ' + row.id + ': ' + row.detail + '\n');
                        });
                    break;
                }
                case 'updateAll': {
                    if (!plan.projectUpdate) throw new Error(t('git.update.snapshotMissing'));
                    const writes: ProjectUpdateWrites = { complete: false, files: [] }, session = this.planSessions.get(plan);
                    try {
                        await executeProjectUpdate(plan.projectUpdate, this.cache, row => {
                            const index = this.taskState?.repositories?.findIndex(value => value.id === row.id) ?? -1;
                            if (index >= 0 && this.taskState?.repositories) this.taskState.repositories[index] = { ...row, detail: redact(row.detail), ...(row.report ? { report: redact(row.report) } : {}) };
                            this.log('[' + row.phase + '] ' + row.id + ': ' + row.detail + '\n');
                        }, value => this.log(value), (cwd, args, options) => this.git(cwd, args, options), writes, async paths => {
                            touched = paths && this.rootPaths(paths);
                            if (touched && !touched.length) { this.log('这次更新不会改写任何文件，不暂停 Creator 资源导入。\n'); return; }
                            let note: string | void;
                            try { note = await this.host.checkEditor(true, touched); }
                            catch (error) {
                                // 只关闭预览时告知过的那个 Prefab；换了 Prefab、出现草稿或宿主不能代办时，照旧停下、不写入。
                                if (!(error instanceof EditorPreparationRequiredError) || !plan.reopenPrefab || !parking || !this.host.prefabForReopen || !this.host.parkPrefab) throw error;
                                const open = await this.host.prefabForReopen();
                                if (open?.uuid !== plan.reopenPrefab.uuid) throw error;
                                parking.parked = await this.host.parkPrefab();
                                if (!parking.parked) throw error;
                                this.log(`已关闭 Prefab「${parking.parked.name}」（无未保存改动），更新后重新打开。\n`);
                                note = await this.host.checkEditor(true, touched);
                            }
                            if (note) this.log(note + '\n');
                            await this.host.beforeWorktreeChange(touched);
                            paused = true;
                        }, session);
                    } finally {
                        if (writes.complete) {
                            written = writes.files;
                            this.log(written.length ? `本次更新改动 ${written.length} 个文件，只刷新相关资源目录。\n` : '所有仓库都没有文件变化，跳过资源刷新与场景重新加载。\n');
                        }
                    }
                    break;
                }
                case 'fetchAll': {
                    const errors: string[] = [];
                    for (const r of this.repositories.filter(r => r.initialized && !r.error)) {
                        this.log(t('git.log.fetchingRemote', { id: r.id }));
                        try { await this.fetchRemoteRefs(r); }
                        catch (error) { errors.push(`${r.id}: ${message(error)}`); this.log(errors[errors.length - 1]! + '\n'); }
                    }
                    if (errors.length) throw new Error(errors.join('\n'));
                    break;
                }
                case 'createTag': {
                    const ref = await this.tagRef(repo, request.tag);
                    if (await this.tagObject(repo, ref)) throw new Error(t('git.tags.existsAfterPreview'));
                    await this.tagCommit(repo, plan.target);
                    let object = plan.target!;
                    if (plan.tagPayload) {
                        object = (await this.git(repo.path, ['--no-replace-objects', 'mktag'], { input: plan.tagPayload })).stdout.toString('utf8').trim();
                        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(object)) throw new Error(t('git.tags.invalidCreatedObject'));
                    }
                    try {
                        await cmd(['update-ref', '--no-deref', '-m', 'Git Desk: create local tag', ref, object, '0'.repeat(object.length)]);
                        if (await this.tagObject(repo, ref) !== object) throw new Error(t('git.tags.createReadBack'));
                    } catch (error) { throw new Error(message(error) + '\n标签引用可能已创建；附注对象也可能已写入。请刷新检查，不会自动重试或删除对象。'); }
                    this.log(t('git.log.tagCreated', { ref, object }));
                    break;
                }
                case 'deleteTag': {
                    const ref = await this.tagRef(repo, request.tag);
                    if (await this.tagObject(repo, ref) !== plan.target) throw new Error(t('git.tags.changedAfterPreview'));
                    try {
                        await cmd(['update-ref', '--no-deref', '-d', ref, plan.target!]);
                        if (await this.tagObject(repo, ref)) throw new Error(t('git.tags.stillExists'));
                    } catch (error) { throw new Error(message(error) + '\n删除结果需要刷新核对，不会自动重试或回滚。'); }
                    this.log(t('git.log.tagDeleted', { ref, target: plan.target }));
                    break;
                }
                case 'push':
                    if (request.revision) {
                        const base = plan.pushBase;
                        if (!base || !HASH.test(base) || repo.head !== request.revision) throw new Error('待推提交已变化，请重新预览。');
                        if ((await this.git(repo.path, ['--no-replace-objects', 'merge-base', '--is-ancestor', base, request.revision], { allowed: [0, 1, 128] })).code !== 0) throw new Error('预览时的远端 tip 已不是 HEAD 的祖先，请重新预览。');
                        // 精确租约只允许从预览时核对过的远端 tip 快进，即使远端在传输期间移动也不能覆盖。
                        await cmd(['--no-replace-objects', 'push', '--porcelain', '--no-follow-tags', '--recurse-submodules=check',
                            `--force-with-lease=${plan.target}:${base}`, '--', plan.remote!, `${request.revision}:${plan.target}`]);
                        if (await this.remoteHead(repo, plan.destination!, plan.target!) !== request.revision) throw new Error('推送已发送，但远端回读不一致；请核对远端，不要重试。');
                        break;
                    }
                    await cmd(['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=check', '--set-upstream',
                        `--force-with-lease=${plan.target}:`, '--', plan.remote!, `HEAD:${plan.target}`]); break;
                case 'syncPush': await this.syncPushRun(repo, plan); break;
                case 'pull': {
                    const target = pullTarget;
                    if (!target) throw new Error('未取得快进目标，未修改工作区。');
                    const fresh = await this.repo(repo.id, true);
                    const aside = await this.assertMoveSafe(fresh, target, true, request.includePointers === true, true);
                    try {
                        await this.replayEngine(fresh).withCleared(aside, fresh.head, target, () => cmd(['-c', 'submodule.recurse=false', 'merge', '--ff-only', '--no-edit', '--no-autostash', target]));
                    } catch (error) {
                        if (!(error instanceof FastForwardInterruptedError)) throw error;
                        let outcome = '无法核对快进结果，请手动刷新仓库；不要直接重试。';
                        try {
                            const current = await this.repo(repo.id, true);
                            const changedPaths = new Set(this.projectPaths(current, current.files.flatMap(file => file.oldPath ? [file.path, file.oldPath] : [file.path])));
                            const indexLock = await this.text(repo.path, ['rev-parse', '--git-path', 'index.lock']);
                            const hasIndexLock = await fs.lstat(path.resolve(repo.path, indexLock)).then(() => true, error => {
                                if (error.code === 'ENOENT') return false;
                                throw error;
                            });
                            const checkoutVerified = !hasIndexLock && touched !== undefined && touched.every(name => !changedPaths.has(name));
                            if (!current.error && current.head === target && current.branch === repo.branch && !current.operation && checkoutVerified) {
                                outcome = `快进已完成（HEAD ${target.slice(0, 10)}，本次更新路径无未提交差异），但命令收尾异常，钩子结果未确认；无需再拉取。`;
                            } else if (current.initialized) {
                                outcome = `当前 HEAD ${current.head.slice(0, 10) || t('panel.unknown')}；快进或工作区状态未能完整确认，请检查仓库，不要直接重试。`;
                            }
                        } catch (checkError) {
                            this.log('回读仓库失败：' + message(checkError) + '\n');
                        }
                        throw new Error(message(error) + '\n' + outcome);
                    }
                    break;
                }
                case 'switch': {
                    const source = (await this.localBranches(repo)).find(branch => branch.name === request.branch);
                    if (!source || source.sha !== plan.target) throw new Error(t('git.branches.targetChanged'));
                    await cmd(['-c', 'submodule.recurse=false', 'switch', '--no-guess', '--no-overwrite-ignore', request.branch!]);
                    break;
                }
                case 'createBranchAt': {
                    const checked = await this.branchAt(repo, request);
                    if (checked.target !== plan.target) throw new Error(t('git.branches.newTargetMismatch'));
                    const ref = 'refs/heads/' + checked.name;
                    try {
                        await cmd(['update-ref', '--no-deref', '--create-reflog', '-m', 'Git Desk: create branch at pinned commit', ref, checked.target, '0'.repeat(checked.target.length)]);
                        const symbolic = await this.git(repo.path, ['symbolic-ref', '--quiet', ref], { allowed: [0, 1] });
                        const actual = await this.text(repo.path, ['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', ref]);
                        if (symbolic.code === 0 || actual !== checked.target) throw new Error(t('git.branches.createReadBack'));
                        this.log(t('git.log.branchCreated', { ref, actual }));
                        const latest = await this.repo(repo.id, true);
                        if (latest.head !== repo.head || latest.branch !== repo.branch || latest.version !== repo.version || this.scopeVersion(latest) !== plan.scope) throw new Error(t('git.branches.stateChangedDuring'));
                    } catch (error) { throw new Error(message(error) + '\n分支引用可能已创建，hooks 也可能产生改动。请刷新核对，不会自动删除分支、重试或回滚。'); }
                    break;
                }
                case 'createBranch':
                    await this.newBranchName(repo, request.branch);
                    if (plan.target) await this.revision(repo, plan.target);
                    await cmd(['-c', 'submodule.recurse=false', 'switch', '--no-track', '--no-overwrite-ignore', '-c', request.branch!, ...(plan.target ? [plan.target + '^{commit}'] : [])]);
                    if (plan.target && await this.text(repo.path, ['rev-parse', '--verify', 'HEAD']) !== plan.target) throw new Error(t('git.branches.startMismatch'));
                    break;
                case 'renameBranch':
                case 'deleteBranch': {
                    const checked = await this.branchManagement(repo, request);
                    if (checked.state !== plan.branchState) throw new Error(t('git.branches.changedAfterPreview'));
                    await cmd(request.action === 'renameBranch' ? ['branch', '-m', '--', request.branch!, request.newBranch!] : ['branch', '-d', '--', request.branch!]);
                    break;
                }
                case 'setUpstream':
                case 'unsetUpstream': {
                    const checked = await this.upstreamManagement(repo, request);
                    if (checked.state !== plan.branchState) throw new Error(t('git.upstream.changedAfterPreview'));
                    try {
                        await cmd(request.action === 'setUpstream'
                            ? ['-c', 'branch.autoSetupRebase=never', 'branch', `--set-upstream-to=${checked.target!.ref}`, '--', checked.source.name]
                            : ['branch', '--unset-upstream', '--', checked.source.name]);
                        // Git writes the two keys separately; even a successful exit is followed by a read-back.
                        const config = await this.upstreamConfiguration(repo, checked.source.name);
                        if (checked.target ? config.remote !== checked.target.remote || config.merge !== 'refs/heads/' + checked.target.branch : config.remote !== undefined || config.merge !== undefined) throw new Error(t('git.upstream.readBack'));
                        const latest = await this.repo(repo.id, true), branches = await this.localBranches(latest);
                        const branch = branches.find(value => value.name === checked.source.name);
                        if (latest.head !== repo.head || latest.branch !== repo.branch || branch?.sha !== checked.source.sha) throw new Error(t('git.upstream.headChanged'));
                        if (checked.target && branch.upstreamRef !== checked.target.ref) throw new Error(t('git.upstream.refMismatch'));
                        if (!checked.target && branch.tracking?.state !== 'none') throw new Error(t('git.upstream.stillConfigured'));
                    } catch (error) { throw new Error(message(error) + '\n上游配置可能已部分修改，请刷新核对；不会自动重试或回滚。'); }
                    break;
                }
                case 'checkoutRemote': {
                    await this.newBranchName(repo, request.branch);
                    const currentTarget = await this.text(repo.path, ['rev-parse', '--verify', request.remoteBranch!]);
                    if (currentTarget !== plan.target) throw new Error(t('git.trackingChangedPreviewAgain'));
                    await cmd(['-c', 'submodule.recurse=false', 'switch', '--no-guess', '--no-overwrite-ignore', '--track', '-c', request.branch!, request.remoteBranch!]);
                    break;
                }
                case 'stashSelected': {
                    const latest = await this.repo(repo.id, true), paths = await this.selectedStashPaths(latest, request);
                    if (JSON.stringify(paths) !== JSON.stringify(plan.public.paths) || await this.fingerprints(latest, paths) !== plan.fingerprint || this.scopeVersion(latest) !== plan.scope) throw new Error(t('git.stash.scopeChangedBeforeRun'));
                    const indexed = new Set((await this.git(repo.path, ['ls-files', '-z'])).stdout.toString('utf8').split('\0').filter(Boolean));
                    const removed: string[] = [];
                    for (const name of paths) {
                        if (!indexed.has(name) && !await fs.lstat(this.safePath(repo, name)).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; })) removed.push(name);
                    }
                    const pathspecs = paths.filter(name => !removed.includes(name));
                    const before = await this.stashes(repo.id);
                    if (sha(JSON.stringify(before)) !== plan.stashVersion) throw new Error(t('git.stash.listChangedBeforeRun'));
                    try {
                        // Stash always saves the full index (all staged paths were checked above), but rejects deleted index paths as pathspecs.
                        // Explicit literal magic protects user filenames without leaking literal mode into Git's internal cleanup commands.
                        await cmd(['--no-literal-pathspecs', '-c', 'submodule.recurse=false', 'stash', 'push', '--no-keep-index',
                            ...(pathspecs.length ? (request.includeUntracked === true ? ['--include-untracked'] : []) : ['--staged']),
                            '--message', request.message?.trim() || t('git.stash.selectedMessage'),
                            ...(pathspecs.length ? ['--pathspec-from-file=-', '--pathspec-file-nul'] : [])],
                            pathspecs.length ? pathspecs.map(name => ':(top,literal)' + name).join('\0') + '\0' : undefined);
                        const after = await this.stashes(repo.id), saved = after[0];
                        if (!saved || saved.sha === before[0]?.sha || after.length !== Math.min(before.length + 1, 200) || after.slice(1).some((item, i) => item.sha !== before[i]?.sha)) throw new Error(t('git.stash.chainMismatch'));
                        this.log(t('git.log.stashRead', { ref: saved.ref, sha: saved.sha }));
                        if ((await this.originalParents(repo, saved.sha))[0] !== plan.target) throw new Error(t('git.stash.baseMismatch'));
                        const allowed = new Set(paths), savedFiles = await this.stashFiles(repo.id, saved.sha);
                        if (!savedFiles.length || savedFiles.some(file => !allowed.has(file.path) || (file.oldPath && !allowed.has(file.oldPath)))) throw new Error(t('git.stash.filesMismatch'));
                        if (removed.length && pathspecs.length) {
                            const current = await this.repo(repo.id, true);
                            if (current.head !== plan.target || current.branch !== latest.branch || current.operation) throw new Error(t('git.stash.stateChangedAfterSave'));
                            const remainingIndex = new Set((await this.git(repo.path, ['ls-files', '-z'])).stdout.toString('utf8').split('\0').filter(Boolean));
                            for (const name of removed) {
                                await this.recovery.filename(repo.path, name, true);
                                if (remainingIndex.has(name) || await fs.lstat(this.safePath(repo, name)).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; })) throw new Error('保存后旧路径被重新写入，保留现场：' + name);
                                if (!savedFiles.some(file => file.path === name || file.oldPath === name)) throw new Error('Stash 缺少旧路径，未恢复：' + name);
                            }
                            await cmd(['-c', 'submodule.recurse=false', 'restore', '--source='+plan.target, '--staged', '--worktree', '--', ...removed]);
                        }
                        const current = await this.repo(repo.id, true);
                        if (current.head !== plan.target || current.files.some(file => allowed.has(file.path) || (file.oldPath && allowed.has(file.oldPath)))) throw new Error(t('git.stash.stateMismatchAfterSave'));
                        this.log(t('git.log.stashSaved', { ref: saved.ref }));
                    } catch (error) { throw new Error(message(error) + '\n选择性 Stash 可能已保存并移走部分改动；请检查新记录与当前文件，不会自动重试、删除记录或回滚。'); }
                    break;
                }
                case 'stashPush': {
                    // Whole-repository stash has no user pathspecs; literal mode breaks Git's untracked cleanup for newline names.
                    await cmd(['--no-literal-pathspecs', '-c', 'submodule.recurse=false', 'stash', 'push', '--no-keep-index', ...(request.includeUntracked === true ? ['--include-untracked'] : []), '--message', request.message?.trim() || t('git.stash.defaultMessage')]);
                    const remaining = await this.repo(repo.id, true);
                    if (remaining.files.some(file => file.index !== '?' || request.includeUntracked === true)) throw new Error(t('git.stash.changesRemain'));
                    break;
                }
                case 'stashApply':
                    try { await cmd(['-c', 'submodule.recurse=false', '-c', 'stash.index=false', 'stash', 'apply', ...(request.restoreIndex === true ? ['--index'] : []), plan.target!]); }
                    catch (error) { throw new Error(message(error) + '\nStash 原记录仍保留。检查冲突与已恢复内容后再处理，不要直接重复恢复。'); }
                    break;
                case 'stashDrop': {
                    if (sha(JSON.stringify(await this.stashes(repo.id))) !== plan.stashVersion) throw new Error(t('git.stash.listChangedDrop'));
                    await cmd(['stash', 'drop', request.stashRef!]);
                    break;
                }
                case 'syncSubmodules': await cmd(['submodule', 'update', '--init', '--recursive', '--checkout', ...(request.paths?.length ? ['--', ...request.paths] : [])]); break;
                case 'lfsFetch': {
                    const parent = await this.text(repo.path, ['rev-parse', '--verify', plan.target! + '^'], [0, 128]);
                    await cmd(['lfs', 'fetch', plan.remote!, plan.target!, ...(parent ? [parent] : [])]);
                    break;
                }
            }
        } catch (error) { operationError = error; }
        if (paused) {
            try { const note = await this.host.afterWorktreeChange(touched, written); if (note) this.log(note + '\n'); }
            catch (error) { this.log('资源恢复失败：' + message(error) + '\n'); if (!operationError) operationError = new Error(t('git.assetRefreshFailed')); }
        }
        if (operationError) throw operationError;
    }

    async fileTarget(id: string, name: string): Promise<string> {
        return this.safePath(await this.repo(id), name);
    }

    /** Current changed files of one repository that the panel may move to the system trash; refuses submodules and conflicts. */
    async trashPaths(id: string, names: readonly string[]): Promise<{ root: string; files: { file: string; absolute: string }[] }> {
        const repo = await this.repo(id, true), files: { file: string; absolute: string }[] = [];
        for (const name of names) {
            const file = repo.files.find(f => f.path === name);
            if (!file) throw new Error(`${name} 已不在变更列表中，请刷新后重试。`);
            if (file.submodule) throw new Error(`${name} 是子模块，不能在这里删除。`);
            if (file.conflict) throw new Error(`${name} 有未解决的冲突，请先在冲突视图处理。`);
            files.push({ file: name, absolute: this.safePath(repo, name) });
        }
        return { root: repo.path, files };
    }

    async reveal(id: string, name: string): Promise<string> {
        const repo = await this.repo(id);
        if (!repo.files.some(f => f.path === name)) throw new Error(t('git.revealChangedOnly'));
        return this.safePath(repo, name);
    }
}
