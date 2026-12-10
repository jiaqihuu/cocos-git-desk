import { t } from './i18n';
import { promises as fs } from 'fs';
import fsSync from 'fs';
import { gitEnvironment } from './git-env';
import net from 'net';
import os from 'os';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { execFile } from 'child_process';
import { GitDesk, StoredPlan, editorFreePath } from './git';
import { AgentBridge, AgentOptions, AgentReply, HeldAgentPlan, HUMAN_CONFIRM_ACTIONS } from './agent';
import { mcpQuery, reads } from './mcp-bridge';
import { creatorGitBusyPath, CREATOR_GIT_STALE_MS, headlessGitLockPath, HEADLESS_GIT_STALE_MS, lockHeldSync, TaskStoreLockedError, withTaskLock } from './task-lock';
import { Action, ChangedFile, Host, OperationRequest, Plan, PlanRefusedError, PushRemoteMovedError, Repository, Task } from './types';

// 无头模式：Creator 里的 Git Desk 连不上（没有连接文件或端口不通）时，MCP 适配器用本机 node 运行这个文件，
// 在 Creator 之外提供只读查询、任务基线、提交检查，以及只涉及脚本、文本或配置文件的暂存、提交、修订和快进拉取。
// 用的是同一份 GitDesk、AgentBridge、任务记录（TaskScopeStore）和 .meta 检查：预览、摘要、任务范围复核和提交检查
// 都走 Creator 那边同一段代码。任务记录与 Creator 共用 <工程>/extensions/cocos-git-desk/.cache/agent-tasks，写入经跨进程锁。
//
// 离线写入开放 stage、stageLines、unstage、commit、commitSelected、amendCommit（未推送的 HEAD）和只改脚本/文本的快进 pull。
// push 要人在 Creator 的确认框里点“确认执行”（HUMAN_CONFIRM_ACTIONS），命令行入口没有界面，所以离线不做推送：预览时就答
// HUMAN_CONFIRMATION_REQUIRED，不先核对待推提交。只有同进程调用方传入 confirmHuman（有自己的确认界面）时才开放钉住 HEAD 的快进 push。
// 计划里的每个路径（推送时为每个待推提交改动的路径，拉取时为远端带来的路径）都必须是工程内、不在 Creator 自己写的目录
// （library、temp、local、build、settings、profiles）下、不是子模块指针、按 Git 属性不是 LFS 或二进制、内容里没有 NUL 字节的文件；
// 在 assets 下时只能是脚本、文本及它们的 .meta 和文件夹的 .meta（与提交时是否核对编辑器同一条规则 editorFreePath），
// 在 assets 外时按扩展名是脚本/文本/配置。场景、Prefab、图片等 Creator 资源一律拒绝（HEADLESS_ACTION_UNSUPPORTED /
// HEADLESS_PATHS_REFUSED），要等 Creator 在线：无头模式看不到编辑器里未保存的场景和 Prefab，而脚本和文本不会有编辑器草稿。
//
// 每次调用是一个独立进程，所以预览存盘（.cache/headless-plans/<token>.json），执行时放回 GitDesk 和 AgentBridge 再走同一个 execute；
// 预览和执行整段持有 .cache/headless-git.lock（无头进程之间互斥；Creator 看到它被活着的进程持有时拒绝发起 Git 操作）。
// 执行一直等到 Git 任务结束才返回；任务进度另记在 .cache/headless-jobs/<jobId>.json，git_desk_task_status 离线时从这里读。
// 用法：echo '{"project":"/abs/project","name":"git_desk_task_list","arguments":{}}' | node dist/headless.js
// 标准输出是一条 JSON 回复，与 Creator 的回复同一结构，另带 mode:"headless"。

export const HEADLESS_TOOLS = ['git_desk_query', 'git_desk_task_start', 'git_desk_task_extend', 'git_desk_task_changes', 'git_desk_task_list', 'git_desk_commit_check', 'git_desk_task_rebase', 'git_desk_prepare', 'git_desk_execute', 'git_desk_task_status'] as const;
export const OFFLINE_WRITE_ACTIONS = ['stage', 'stageLines', 'unstage', 'commit', 'commitSelected', 'amendCommit', 'pull'] as const;
const OFFLINE_ACTIONS: ReadonlySet<string> = new Set<string>(OFFLINE_WRITE_ACTIONS);
// 调用方带确认界面（confirmHuman）时多开放的离线动作。
const CONFIRMED_OFFLINE_ACTIONS: ReadonlySet<string> = new Set<string>([...OFFLINE_WRITE_ACTIONS, 'push']);
const PUSH_NEEDS_HUMAN = '推送需在 Creator 里由人确认：无头模式（Creator 不在线）没有确认界面，离线不预览也不执行推送。请求没有执行，什么都没改。';
const PUSH_NEEDS_HUMAN_STEP = '把这一步交给用户：请用户打开 Creator，在 Git Desk 面板里自己推送，或在 Creator 在线时重新预览，执行时由人在弹出的确认框里点“确认执行”。不要改用裸 Git。';
const HEADLESS_OPS = new Set<string>([...reads, 'scopeStart', 'scopeList', 'scopeExtend', 'scopeChanges', 'commitCheck', 'scopeRebase', 'prepare', 'execute', 'task']);
// 任务和写入相关的回复补一句：没有检查编辑器里未保存的内容（基线一直按磁盘内容记录，Creator 在线时也一样）。
const EDITOR_UNKNOWN_OPS = new Set(['scopeStart', 'scopeExtend', 'scopeChanges', 'commitCheck', 'scopeRebase', 'prepare', 'execute']);
const REQUEST_LIMIT = 1024 * 1024;
// 等另一个无头 Git 操作结束的时长；超过就答 BUSY，什么都没做。30 秒够一次普通提交或推送结束，适配器的无头超时是 120 秒。
const GIT_LOCK_WAIT_MS = 30000;
// 离线推送一次最多核对这么多个提交。
const OFFLINE_PUSH_COMMITS = 200;
const PLAN_KEEP = 32, JOB_KEEP = 16;
// 过期的预览记录再留这么久，执行时才答得出 PLAN_EXPIRED 而不是 PLAN_UNKNOWN（与 AgentBridge 一致）。
const EXPIRED_PLAN_KEEP_MS = 30 * 60 * 1000;
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

type AgentSuccess = Extract<AgentReply, { ok: true }>;
type AgentFailure = Extract<AgentReply, { ok: false }>;
export type HeadlessReply = ({ ok: true; data: AgentSuccess['data'] & { editorState?: 'unknown'; editorNote?: string } } | AgentFailure) & { mode: 'headless' };
export interface HeadlessRequest { project: unknown; name: unknown; arguments?: unknown; }

function failure(op: string, code: string, error: string, extra: Record<string, unknown> = {}): HeadlessReply {
    return { ok: false, protocol: 1, op, code, error, refreshRequired: false, mayHaveSideEffects: false, ...extra, mode: 'headless' };
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

// 和 Creator 一致的缓存位置：Creator 用的是扩展目录下的 .cache（dist/../.cache）。
const extensionFolder = path.basename(path.resolve(__dirname, '../..')) === 'packages' ? 'packages' : 'extensions';
export function headlessCache(project: string): string { return path.join(project, extensionFolder, 'cocos-git-desk', '.cache'); }
const planDirectory = (cache: string) => path.join(cache, 'headless-plans');
const jobDirectory = (cache: string) => path.join(cache, 'headless-jobs');

// ---- 离线写入的路径规则 ----

// Creator 自己写的目录：离线一律不碰。assets 另按 editorFreePath 判断。
const CREATOR_DIRS = new Set(['library', 'temp', 'local', 'build', 'settings', 'profiles']);
const TEXT_EXTENSIONS = new Set(['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'json5', 'md', 'markdown', 'txt', 'py', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd',
    'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'css', 'scss', 'less', 'html', 'htm', 'xml', 'proto', 'csv', 'tsv']);
const TEXT_NAMES = new Set(['.gitignore', '.editorconfig', '.npmrc', '.nvmrc', '.npmignore', '.prettierrc', '.prettierignore', '.eslintrc', '.eslintignore', 'license', 'makefile', 'dockerfile']);

// 工程相对路径能否离线写入：能就返回 null，否则返回原因。大小写不敏感（macOS 默认文件系统）。
export function offlinePathRefusal(projectRelative: string): string | null {
    const name = projectRelative.replace(/\\/g, '/');
    const parts = name.split('/'), lower = parts.map(part => part.toLowerCase());
    if (!name || name.startsWith('/') || lower.some(part => part === '..' || part === '.' || part === '')) return '路径不在工程内或格式不明确';
    if (CREATOR_DIRS.has(lower[0] ?? '')) return `在 Creator 管理的目录 ${parts[0]}/ 下`;
    // assets 下的脚本、文本和它们的 .meta（含文件夹 .meta）没有编辑器草稿，离线可以写；其余是场景、Prefab、图片等 Creator 资源。
    if (lower.includes('assets')) return editorFreePath(name) ? null : '在 assets 目录下，且不是脚本、文本或它们的 .meta（场景、Prefab、图片等 Creator 资源）';
    const base = lower[lower.length - 1] ?? '';
    if (base.endsWith('.meta')) return '是 .meta 文件';
    if (base === '.gitmodules' || base === '.gitattributes') return '是子模块或 Git 属性配置';
    const dot = base.lastIndexOf('.');
    if (dot > 0 ? !TEXT_EXTENSIONS.has(base.slice(dot + 1)) : !TEXT_NAMES.has(base)) return '按扩展名不是脚本、文本或配置文件';
    return null;
}

interface Refusal { path: string; reason: string; }

function git(cwd: string, args: string[], input?: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = execFile('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...gitEnvironment(), GIT_TERMINAL_PROMPT: '0' } },
            (error, stdout) => error ? reject(error) : resolve(stdout));
        if (input !== undefined) child.stdin?.end(input); else child.stdin?.end();
    });
}

// 按 Git 属性是 LFS 或二进制（filter=lfs、-diff、-text、-merge）的路径。
async function attributeRefusals(root: string, paths: string[]): Promise<Refusal[]> {
    if (!paths.length) return [];
    const fields = (await git(root, ['check-attr', '-z', '--stdin', 'filter', 'diff', 'text', 'merge'], paths.join('\0') + '\0')).split('\0');
    const refusals = new Map<string, string>();
    for (let i = 0; i + 2 < fields.length; i += 3) {
        const [name, attribute, value] = [fields[i] ?? '', fields[i + 1] ?? '', fields[i + 2] ?? ''];
        if (attribute === 'filter' && value === 'lfs') refusals.set(name, '按 Git 属性走 LFS');
        else if (attribute !== 'filter' && value === 'unset' && !refusals.has(name)) refusals.set(name, '按 Git 属性是二进制（-' + attribute + '）');
    }
    return [...refusals].map(([name, reason]) => ({ path: name, reason }));
}

// 计划里的路径（相对仓库）逐条按离线规则核对；worktree=true 时再读磁盘内容前 8000 字节找 NUL。
async function pathRefusals(project: string, repo: Repository, paths: string[], worktree: boolean): Promise<Refusal[]> {
    const prefix = path.relative(project, repo.path).split(path.sep).join('/');
    if (prefix.startsWith('..') || path.isAbsolute(prefix)) return [{ path: repo.path, reason: '仓库不在工程目录内' }];
    const refusals: Refusal[] = [];
    for (const name of [...new Set(paths)]) {
        const reason = offlinePathRefusal(prefix ? prefix + '/' + name : name);
        const file: ChangedFile | undefined = repo.files.find(item => item.path === name || item.oldPath === name);
        if (reason) refusals.push({ path: name, reason });
        else if (file?.submodule) refusals.push({ path: name, reason: '是子模块提交指针' });
    }
    const remaining = [...new Set(paths)].filter(name => !refusals.some(item => item.path === name));
    refusals.push(...await attributeRefusals(repo.path, remaining));
    if (worktree) for (const name of remaining) {
        if (refusals.some(item => item.path === name)) continue;
        let handle: fs.FileHandle | undefined;
        try {
            const target = path.join(repo.path, name);
            const stat = await fs.lstat(target);
            if (!stat.isFile()) { refusals.push({ path: name, reason: '不是普通文件' }); continue; }
            handle = await fs.open(target, 'r');
            const buffer = Buffer.alloc(8000), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            if (buffer.subarray(0, bytesRead).includes(0)) refusals.push({ path: name, reason: '内容含二进制字节' });
        } catch (error) {
            // 删除的文件不在磁盘上：暂存或提交的是删除，没有内容要看。
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') refusals.push({ path: name, reason: '读不出内容：' + message(error) });
        } finally { await handle?.close(); }
    }
    return refusals;
}

// 两个提交之间（to 省略时为 from 与暂存区之间）改动的每个路径都按同一规则核对，子模块指针和二进制改动拒绝。
async function rangeRefusals(project: string, repo: Repository, from: string, to?: string): Promise<Refusal[]> {
    const range = to === undefined ? ['diff', '--cached', '-z', '--no-renames', '--no-ext-diff', '--no-textconv'] : ['diff-tree', '-r', '-z', '--no-commit-id', '--no-renames'];
    const ends = to === undefined ? [from] : [from, to];
    const raw = (await git(repo.path, [...range, '--raw', ...ends, '--'])).split('\0');
    const paths: string[] = [], refusals: Refusal[] = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
        const [meta, name] = [raw[i] ?? '', raw[i + 1] ?? ''];
        if (!meta.startsWith(':')) break;
        paths.push(name);
        const [oldMode, newMode] = meta.slice(1).split(' ');
        if (oldMode === '160000' || newMode === '160000') refusals.push({ path: name, reason: '是子模块提交指针' });
    }
    const numstat = (await git(repo.path, [...range, '--numstat', ...ends, '--'])).split('\0');
    for (const line of numstat) { const [added, , name] = line.split('\t'); if (added === '-' && name) refusals.push({ path: name, reason: '是二进制改动' }); }
    const checked = await pathRefusals(project, { ...repo, files: [] }, paths.filter(name => !refusals.some(item => item.path === name)), false);
    return [...refusals, ...checked];
}
// 单个提交：只接受单父提交，再核对它改动的路径。
async function commitRefusals(project: string, repo: Repository, revision: string): Promise<Refusal[]> {
    const parents = (await git(repo.path, ['rev-list', '--parents', '-n', '1', revision, '--'])).trim().split(' ');
    const parent = parents[1] ?? '';
    if (parents.length !== 2 || !SHA.test(parent)) return [{ path: revision, reason: '离线只推单父提交（合并提交和根提交要 Creator 在线）' }];
    return rangeRefusals(project, repo, parent, revision);
}
// 快进推送：上游之后的每个本地提交都逐个核对（最多 OFFLINE_PUSH_COMMITS 个）。
async function pushRefusals(project: string, repo: Repository, revision: string): Promise<Refusal[]> {
    const commits = (await git(repo.path, ['rev-list', '--reverse', `@{upstream}..${revision}`, '--'])).split('\n').filter(Boolean);
    if (commits.length > OFFLINE_PUSH_COMMITS) return [{ path: revision, reason: `待推送 ${commits.length} 个提交，离线一次最多核对 ${OFFLINE_PUSH_COMMITS} 个` }];
    const refusals: Refusal[] = [];
    for (const commit of commits) for (const item of await commitRefusals(project, repo, commit)) refusals.push({ path: item.path === commit ? commit : `${commit.slice(0, 10)}:${item.path}`, reason: item.reason });
    return refusals;
}

async function offlineRefusals(project: string, repo: Repository, action: string, paths: string[], revision?: string): Promise<Refusal[]> {
    try {
        if (action === 'push') return revision ? await pushRefusals(project, repo, revision) : [{ path: '(push)', reason: '离线只推钉住当前 HEAD 的快进推送' }];
        // 快进拉取：预览按远端跟踪引用核对远端带来的路径，执行时再按刚获取的 FETCH_HEAD 核对一次（见 headlessHost）。
        if (action === 'pull') return repo.head ? await rangeRefusals(project, repo, repo.head, '@{upstream}') : [{ path: '(pull)', reason: '仓库还没有提交' }];
        // 提交和修订用整个暂存区：核对暂存区相对 HEAD 的全部改动，再按路径核对一遍。
        if (action === 'commit' || action === 'amendCommit') return [...await rangeRefusals(project, repo, repo.head || 'HEAD'), ...await pathRefusals(project, repo, paths, false)];
        return await pathRefusals(project, repo, paths, action !== 'unstage');
    } catch (error) {
        // 核对不了就不放行。
        return [{ path: revision ?? '(paths)', reason: '无法核对：' + message(error).slice(0, 300) }];
    }
}

function pathsRefused(op: string, refusals: Refusal[]): HeadlessReply {
    const shown = refusals.slice(0, 50);
    return failure(op, 'HEADLESS_PATHS_REFUSED', `Creator 不在线时只能处理脚本、文本和配置文件（assets 下含它们的 .meta）；这些路径要 Creator 在线：${shown.map(item => item.path + '（' + item.reason + '）').join('；')}${refusals.length > shown.length ? t('git.andMore', { count: refusals.length }) : ''}。请求没有执行，什么都没改。`,
        { refusedPaths: shown, editorState: 'unknown', retry: false, nextStep: '这一步要 Creator 在线（无头模式看不到编辑器里未保存的场景和 Prefab）；请用户打开 Creator 后用 git_desk_prepare / git_desk_execute 重新预览，不要改用裸 Git' });
}

// ---- 宿主与服务 ----

// 无头模式看不到编辑器。路径在调用 GitDesk 之前已逐条核对过（只有脚本、文本和它们的 .meta），这些文件不会有编辑器草稿，
// 所以提交类的编辑器检查直接放行；改工作区只给快进拉取：执行时按刚获取的 FETCH_HEAD 再核对一次远端带来的路径，其余一律拒绝。
// assertAvailable 只在持有无头 Git 锁时放行。
interface HeadlessState { writing: boolean; pull?: { project: string; repo: Repository }; }
function headlessHost(state: HeadlessState): Host {
    const refuse = (): never => { throw new Error('无头模式看不到 Creator：这一步要检查编辑器里未保存的场景或 Prefab，或要改工作区，需要 Creator 在线。没有执行。'); };
    return {
        assertAvailable() { if (!state.writing) throw new Error('无头模式只在持有无头 Git 锁时执行暂存、提交和推送；请在 Creator 在线时执行。'); },
        async checkEditor(worktreeChange, relevant) {
            if (!worktreeChange) return;
            if (!state.pull || !relevant) refuse();
            const refused = relevant!.filter(name => offlinePathRefusal(name));
            if (refused.length) throw new Error(`快进拉取会改到 Creator 资源（${refused.slice(0, 10).join('、')}），要 Creator 在线；没有拉取。`);
        },
        async beforeWorktreeChange() {
            if (!state.pull) refuse();
            const { project, repo } = state.pull!;
            const refused: Refusal[] = repo.head ? await rangeRefusals(project, repo, repo.head, 'FETCH_HEAD').catch(error => [{ path: 'FETCH_HEAD', reason: '无法核对：' + message(error) }]) : [{ path: '(pull)', reason: '仓库还没有提交' }];
            if (refused.length) throw new Error(`远端带来的改动不全是脚本或文本（${refused.slice(0, 10).map(item => item.path + '（' + item.reason + '）').join('；')}），要 Creator 在线；没有拉取。`);
        },
        // Creator 下次启动时自己会刷新资源库，无头模式没有要恢复的编辑器状态。
        async afterWorktreeChange() {},
    };
}

interface JobRecord { schema: 1; jobId: string; token: string; repo: string; pid: number; host: string; startedAt: string; finishedAt?: string; task: Task; }

function writeJsonSync(file: string, value: unknown): void {
    fsSync.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.' + randomUUID() + '.tmp';
    fsSync.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    fsSync.renameSync(temp, file);
}

// 同一个 GitDesk，只是动作限定为离线可写的几种，并在执行前作废磁盘上的预览、记下任务进度。
class HeadlessGitDesk extends GitDesk {
    // 构造后由 runHeadless 设置；父类构造期间还没有值时按命令行入口的离线动作算。
    allowed?: ReadonlySet<string>;
    lastPlan?: Plan;
    remoteMoved?: PushRemoteMovedError;
    planFile?: string;
    job?: JobRecord;
    supportedActions(): Action[] { const allowed = this.allowed ?? OFFLINE_ACTIONS; return super.supportedActions().filter(action => allowed.has(action)); }
    async prepare(request: OperationRequest): Promise<Plan> {
        if (!(this.allowed ?? OFFLINE_ACTIONS).has(request.action)) throw new Error('无头模式不支持这个动作。');
        try { this.lastPlan = await super.prepare(request); }
        catch (error) { if (error instanceof PushRemoteMovedError) this.remoteMoved = error; throw error; }
        return this.lastPlan;
    }
    execute(token: string, scopeTaskId?: string, immediate = false): Task {
        // 先作废磁盘上的预览再开始：进程中途退出也不会让同一个预览再执行一次。
        if (this.planFile) {
            try { fsSync.rmSync(this.planFile, { force: true }); }
            catch (error) { throw new PlanRefusedError('PLAN_UNKNOWN', '无法作废磁盘上的预览记录（' + message(error) + '），没有执行；请核对 .cache/headless-plans 后重新预览。'); }
        }
        const task = super.execute(token, scopeTaskId, immediate);
        this.job = { schema: 1, jobId: task.id, token, repo: this.heldRepo ?? '.', pid: process.pid, host: os.hostname(), startedAt: task.startedAt, task };
        try { writeJsonSync(path.join(jobDirectory(this.cache), task.id + '.json'), this.job); } catch { /* 进度记录失败不影响执行；结束时再写一次 */ }
        return task;
    }
    heldRepo?: string;
}

// ---- 预览记录 ----

interface PlanRecord { schema: 1; token: string; project: string; createdAt: string; digest: string; plan: Plan; agent: HeldAgentPlan; stored: StoredPlan; }

async function prunePlans(directory: string): Promise<void> {
    let names: string[];
    try { names = (await fs.readdir(directory)).filter(name => name.endsWith('.json')); } catch { return; }
    const records = await Promise.all(names.map(async name => {
        const file = path.join(directory, name);
        try { const stat = await fs.stat(file); const record = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<PlanRecord>; return { file, mtime: stat.mtimeMs, expires: Number(record.agent?.expires) || 0 }; }
        catch { return { file, mtime: 0, expires: 0 }; }
    }));
    const live = records.filter(item => item.expires + EXPIRED_PLAN_KEEP_MS > Date.now()).sort((a, b) => b.mtime - a.mtime);
    const keep = new Set(live.slice(0, PLAN_KEEP - 1).map(item => item.file));
    await Promise.all(records.filter(item => !keep.has(item.file)).map(item => fs.rm(item.file, { force: true })));
}

async function readPlan(directory: string, token: string, project: string): Promise<PlanRecord | null> {
    let record: PlanRecord;
    try { record = JSON.parse(await fs.readFile(path.join(directory, token + '.json'), 'utf8')) as PlanRecord; }
    catch { return null; }
    const digest = createHash('sha256').update(JSON.stringify(record.plan)).digest('hex');
    const valid = record && record.schema === 1 && record.token === token && record.project === project && typeof record.digest === 'string' && record.digest === digest
        && record.agent?.digest === digest && record.plan?.token === token && record.stored?.public?.token === token && CONFIRMED_OFFLINE_ACTIONS.has(record.stored.request?.action)
        && JSON.stringify(record.stored.public.paths) === JSON.stringify(record.plan.paths) && record.stored.request.repo === record.agent.repo;
    return valid ? record : null;
}

// ---- 离线的 git_desk_task_status ----

function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
async function readJobs(cache: string): Promise<JobRecord[]> {
    let names: string[];
    try { names = (await fs.readdir(jobDirectory(cache))).filter(name => name.endsWith('.json')); } catch { return []; }
    const jobs = await Promise.all(names.map(async name => { try { return JSON.parse(await fs.readFile(path.join(jobDirectory(cache), name), 'utf8')) as JobRecord; } catch { return null; } }));
    return jobs.filter((job): job is JobRecord => !!job && job.schema === 1 && typeof job.jobId === 'string' && !!job.task).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
async function pruneJobs(cache: string): Promise<void> {
    const jobs = await readJobs(cache);
    await Promise.all(jobs.slice(JOB_KEEP).map(job => fs.rm(path.join(jobDirectory(cache), job.jobId + '.json'), { force: true })));
}
async function jobStatus(project: string, cache: string, query: Record<string, unknown>): Promise<HeadlessReply> {
    const text = (value: unknown) => typeof value === 'string' && value.length <= 128 ? value : undefined;
    const jobId = text(query.jobId) ?? text(query.taskId), token = text(query.token);
    if (query.jobId !== undefined && query.taskId !== undefined && query.jobId !== query.taskId) return failure('task', 'INVALID_REQUEST', 'jobId 与旧名 taskId 指向不同任务；只传 jobId。');
    const limit = Math.min(8000, Math.max(0, Number.isInteger(query.logLimit) ? Number(query.logLimit) : 4000));
    // 离线的任务状态最多等 100 秒（Creator 在线时是 300 秒）：适配器给无头进程的时间只有 120 秒。
    const waitMs = Math.min(100000, Math.max(0, Number.isInteger(query.waitMs) ? Number(query.waitMs) : 5000));
    const started = Date.now();
    const find = async () => (await readJobs(cache)).find(job => (jobId === undefined || job.jobId === jobId) && (token === undefined || job.token === token));
    let job = await find();
    if (!job) return failure('task', 'TASK_NOT_FOUND', '无头模式没有这个执行任务的记录（只记最近 ' + JOB_KEEP + ' 个；Creator 在线时执行的任务要在 Creator 里查）。请读取 git_desk_query status 核对，勿自动重试写操作。', { refreshRequired: true });
    const running = (item: JobRecord) => item.task.status === 'running' && (item.host !== os.hostname() || alive(item.pid));
    while (running(job) && Date.now() - started < waitMs) { await new Promise(resolve => setTimeout(resolve, 200)); job = await find() ?? job; }
    const interrupted = job.task.status === 'running' && !running(job);
    const task = job.task;
    const result = { ...task, jobId: task.id, log: limit ? task.log.slice(-limit) : '', logTruncated: task.log.length > limit, status: interrupted ? 'interrupted' : task.status,
        requiresPolling: running(job), completed: !running(job), waitedMs: Date.now() - started, token: job.token, repo: job.repo,
        ...(interrupted ? { note: '执行它的无头进程已经结束（可能被适配器超时停止），没有留下结果：Git 操作可能做了一部分。先用 git_desk_query 的 status（force:true）核对暂存区、HEAD 和远端，不要自动重试写操作。', mayHaveSideEffects: true } : {}),
        ...(running(job) ? { note: '任务仍在另一个无头进程里执行；再调用 git_desk_task_status 带 jobId 和 waitMs 继续等待，不要循环轮询' } : {}) };
    return { ok: true, data: { protocol: 1, op: 'task', result, context: { id: 'creator', root: project, isolated: false } }, mode: 'headless' };
}

// 连接文件里的端口能连上就说明 Creator 在线：写入要走 Creator，无头模式不代办（手动运行 headless.js 时也一样）。
async function creatorReachable(cache: string): Promise<boolean> {
    let port: unknown;
    try { port = (JSON.parse(await fs.readFile(path.join(cache, 'agent-connection.json'), 'utf8')) as { port?: unknown }).port; } catch { return false; }
    if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0 || port > 65535) return false;
    return new Promise(resolve => {
        const socket = net.connect({ host: '127.0.0.1', port });
        const done = (value: boolean) => { socket.destroy(); resolve(value); };
        socket.setTimeout(500, () => done(false)); socket.once('connect', () => done(true)); socket.once('error', () => done(false));
    });
}

// ---- 入口 ----

// confirmHuman 只能由同进程的调用方传入（测试）。命令行入口不传：无头模式没有界面，推送等动作一律要人到 Creator 里确认，
// 离线写入只有 OFFLINE_WRITE_ACTIONS；传了 confirmHuman 才多开放快进 push（执行前照样经它确认）。
export async function runHeadless(request: HeadlessRequest, options: Pick<AgentOptions, 'confirmHuman'> = {}): Promise<HeadlessReply> {
    const name = typeof request.name === 'string' ? request.name : '';
    if (typeof request.project !== 'string' || !path.isAbsolute(request.project) || request.project.includes('\0')) return failure('unknown', 'INVALID_REQUEST', 'project 必须是工程的绝对路径。');
    if (!(HEADLESS_TOOLS as readonly string[]).includes(name)) {
        return failure('unknown', 'CREATOR_UNAVAILABLE', `${name || '这个工具'} 需要 Creator 在线，无头模式不提供；请求没有执行，什么都没改。离线可用：${HEADLESS_TOOLS.join('、')}（prepare/execute 只限脚本、文本和配置文件的 ${OFFLINE_WRITE_ACTIONS.join('、')}）。`, { offlineTools: [...HEADLESS_TOOLS] });
    }
    const allowed = options.confirmHuman ? CONFIRMED_OFFLINE_ACTIONS : OFFLINE_ACTIONS, offlineActions = [...allowed];
    const pushNeedsHuman = (op: string) => failure(op, 'HUMAN_CONFIRMATION_REQUIRED', PUSH_NEEDS_HUMAN,
        { action: 'push', humanOnly: true, offlineActions, editorState: 'unknown', retry: false, nextStep: PUSH_NEEDS_HUMAN_STEP });
    let call: ReturnType<typeof mcpQuery>;
    try { call = mcpQuery(name, request.arguments ?? {}); }
    catch (error) { return failure('unknown', 'INVALID_REQUEST', message(error)); }
    const query = call.query as Record<string, unknown>;
    const op = String(query.op);
    // mcpQuery 已按工具限定 op；这里再核对一次，防止以后工具映射变化时把别的写操作带进无头模式。
    if (!HEADLESS_OPS.has(op)) return failure(op, 'CREATOR_UNAVAILABLE', `操作 ${op} 需要 Creator 在线；请求没有执行，什么都没改。`, { offlineTools: [...HEADLESS_TOOLS] });
    // 隔离上下文的登记、服务和互斥都在 Creator 进程里，无头模式只服务 Creator 工程本身。
    if (call.context !== undefined && call.context !== 'creator') return failure(op, 'CAPABILITY_MISSING', '无头模式只支持 Creator 工程本身（context 省略或为 creator）；隔离上下文要 Creator 在线。请求没有执行，什么都没改。', { missing: 'headless:context' });

    const project = path.resolve(request.project);
    try {
        if (!(await fs.stat(project)).isDirectory()) return failure(op, 'INVALID_REQUEST', '工程路径不是目录：' + project);
        await fs.access(path.join(project, extensionFolder, 'cocos-git-desk', 'package.json'));
    } catch {
        return failure(op, 'INVALID_REQUEST', '工程下没有 extensions/cocos-git-desk，不是装了 Git Desk 的 Creator 工程：' + project);
    }
    const cache = headlessCache(project);
    await fs.mkdir(cache, { recursive: true });
    if ((await fs.lstat(cache)).isSymbolicLink()) return failure(op, 'INVALID_REQUEST', 'Git Desk 缓存目录不能是符号链接：' + cache);
    if (op === 'task') return jobStatus(project, cache, query);

    const writing = op === 'prepare' || op === 'execute';
    if (writing && await creatorReachable(cache)) return failure(op, 'CREATOR_ONLINE', 'Creator 里的 Git Desk 在线：暂存、提交和推送要走 Creator，无头模式不代办。请求没有执行，什么都没改。', { retry: true, nextStep: '直接重新调用（适配器会连到 Creator）；仍然走到无头模式时核对 .cache/agent-connection.json' });
    if (op === 'prepare') {
        if (!query.operation || typeof query.operation !== 'object' || Array.isArray(query.operation)) return failure(op, 'INVALID_REQUEST', 'operation 必须是对象。请求没有执行，什么都没改。');
        const operation = query.operation as Record<string, unknown>, action = String(operation.action);
        // 推送要人确认而这里没有界面：直接说清楚，不先核对待推提交再在执行时拒绝。
        if (action === 'push' && !allowed.has(action)) return pushNeedsHuman(op);
        if (!allowed.has(action)) return failure(op, 'HEADLESS_ACTION_UNSUPPORTED', `Creator 不在线时只能预览 ${offlineActions.join('、')}；${action} 要 Creator 在线。请求没有执行，什么都没改。`, { offlineActions, editorState: 'unknown', retry: false, nextStep: '请用户打开 Creator 后再预览，不要改用裸 Git' });
        if (operation.includePointers === true) return pathsRefused(op, [{ path: '(includePointers)', reason: '子模块提交指针' }]);
        if (action === 'push' && (typeof operation.revision !== 'string' || !SHA.test(operation.revision))) return failure(op, 'HEADLESS_ACTION_UNSUPPORTED', 'Creator 不在线时只做钉住当前 HEAD 的快进推送（revision 为当前 HEAD 的完整 SHA，已有上游）；首次发布和同步后推送要 Creator 在线。请求没有执行，什么都没改。', { offlineActions, editorState: 'unknown', retry: false });
        if (action === 'pull' && operation.reopenPrefab === true) return failure(op, 'HEADLESS_ACTION_UNSUPPORTED', 'reopenPrefab 要 Creator 在线；离线的快进拉取只改脚本和文本，不需要它。请求没有执行，什么都没改。', { offlineActions, editorState: 'unknown', retry: false });
    }
    if (op === 'execute' && (typeof query.token !== 'string' || !TOKEN.test(query.token))) return failure(op, 'PLAN_UNKNOWN', '无头模式没有这个预览令牌。没有执行任何操作，请重新预览。', { refreshRequired: true });

    const state: HeadlessState = { writing: false };
    const service = new HeadlessGitDesk(project, cache, headlessHost(state));
    service.allowed = allowed;
    const agent = new AgentBridge(service, async () => { throw new Error('无头模式没有编辑器，不提供资源导航。'); }, options.confirmHuman ? { confirmHuman: options.confirmHuman } : {});
    const decorate = (reply: AgentReply): HeadlessReply => {
        if (!reply.ok) return { ...reply, mode: 'headless' };
        const data: Extract<HeadlessReply, { ok: true }>['data'] = { ...reply.data, context: { id: 'creator', root: project, isolated: false } };
        if (EDITOR_UNKNOWN_OPS.has(op)) {
            data.editorState = 'unknown';
            data.editorNote = writing ? 'Creator 未连接：没有检查编辑器里未保存的场景或 Prefab；离线写入只放行脚本、文本和配置文件（assets 下含它们的 .meta），场景、Prefab 和其他资源要 Creator 在线。'
                : 'Creator 未连接：没有检查编辑器里未保存的场景或 Prefab；任务基线按磁盘内容记录。';
        }
        return { ok: true, data, mode: 'headless' };
    };
    if (!writing) {
        const reply = await agent.handle(call.repo, call.query);
        if (reply.ok && op === 'capabilities' && reply.data.result && typeof reply.data.result === 'object') {
            reply.data.result = { ...reply.data.result as Record<string, unknown>, entry: 'node dist/headless.js（Creator 不在线时由 git-desk-mcp.py 启动）', headless: {
                tools: [...HEADLESS_TOOLS], ops: [...HEADLESS_OPS],
                offline: 'git_desk_scope_review、上下文与 worktree 工具及全部 creator_*、runtime_inspector_*、browser_debug_* 都要 Creator 在线',
                writes: { actions: offlineActions, push: allowed.has('push')
                        ? 'revision 钉住当前 HEAD、已有上游的快进推送，执行前经调用方的确认界面由人确认；上游之后的每个提交（最多 ' + OFFLINE_PUSH_COMMITS + ' 个，只接受单父提交）逐个核对；首次发布、同步后推送要 Creator 在线'
                        : '离线不做：推送需在 Creator 里由人确认（HUMAN_CONFIRM_ACTIONS），无头模式没有确认界面，预览就返回 HUMAN_CONFIRMATION_REQUIRED；请用户在 Creator 里推送',
                    pull: '只快进；预览按远端跟踪引用、执行时按刚获取的 FETCH_HEAD 核对远端带来的每个路径，有资源、指针或二进制就拒绝；不支持 reopenPrefab',
                    amendCommit: '只修订未推送的 HEAD（任何远端跟踪引用包含它就拒绝），暂存区相对 HEAD 的改动按同一路径规则核对',
                    paths: '计划里的每个路径（含关联 .meta 和重命名前路径；提交和修订为整个暂存区相对 HEAD 的改动；推送为每个待推提交改动的路径；拉取为远端带来的路径）都必须在工程内、不在 library/temp/local/build/settings/profiles 下、不是子模块指针、Git 属性不是 LFS 或二进制、内容不含 NUL 字节；在 assets 下时只能是脚本、文本及它们的 .meta 和文件夹 .meta，在 assets 外时按扩展名是脚本/文本/配置且不是 .gitmodules/.gitattributes；否则 HEADLESS_PATHS_REFUSED',
                    oneStep: 'git_desk_prepare 带 execute:true 时（stage、commitSelected' + (allowed.has('push') ? '、快进 push' : '') + '）预览后在同一把锁里直接执行',
                    planStore: '.cache/headless-plans/<token>.json，执行前作废；Creator 在线时做的预览不能离线执行，反之亦然',
                    execute: '一直等到 Git 任务结束才返回；进度记在 .cache/headless-jobs，离线的 git_desk_task_status 从这里读（进程被中止时 status=interrupted）',
                    lock: '.cache/headless-git.lock：预览和执行整段持有，无头进程之间互斥（等锁最多 ' + GIT_LOCK_WAIT_MS / 1000 + ' 秒）；Creator 看到它被持有时拒绝发起 Git 操作。拿到锁后再查一次 Creator 端口和 .cache/creator-git.busy（Creator 执行 Git 任务期间写着），任一成立就答 CREATOR_ONLINE 或 BUSY' },
                editorState: 'unknown', contexts: 'creator only',
                taskStore: '与 Creator 共用 .cache/agent-tasks；写入经跨进程锁 .cache/agent-tasks.lock',
            } };
        }
        return decorate(reply);
    }

    try {
        return await withTaskLock(cache, async () => {
            // 等锁期间 Creator 可能已上线，或 Creator 的 Git 任务正在跑（端口还没开、卸载时端口已先关）：拿到锁后再核对一次。
            if (await creatorReachable(cache)) return failure(op, 'CREATOR_ONLINE', 'Creator 里的 Git Desk 在线：暂存、提交和推送要走 Creator，无头模式不代办。请求没有执行，什么都没改。', { retry: true, nextStep: '直接重新调用（适配器会连到 Creator）；仍然走到无头模式时核对 .cache/agent-connection.json' });
            const creatorJob = lockHeldSync(creatorGitBusyPath(cache), CREATOR_GIT_STALE_MS);
            if (creatorJob) return failure(op, 'BUSY', `Creator 里的 Git Desk 正在执行 Git 任务（pid ${creatorJob.pid ?? '?'}，自 ${creatorJob.acquiredAt ?? '?'}），无头模式不插进去；请求没有执行，什么都没改。`, { retry: true, nextStep: '等 Creator 的任务结束后再调用；Creator 在线时适配器会直接连到它' });
            state.writing = true;
            const repoOf = async (id: string) => (await service.snapshot(true)).repositories.find(item => item.id === id);
            // 执行（含 prepare 带 execute:true 的一步完成）：放回 GitDesk 和 AgentBridge 的预览走同一段 execute，再一直等到 Git 任务结束。
            const executeHeld = async (token: string, file: string, repoId: string, execQuery: Record<string, unknown>): Promise<HeadlessReply> => {
                service.planFile = file; service.heldRepo = repoId;
                const reply = await agent.handle(call.repo, execQuery);
                // AgentBridge 不再持有就是被用掉了（已执行或任务范围已变）；摘要不符、仓库不符、过期时照 Creator 的做法保留。
                if (!agent.heldPlan(token)) await fs.rm(file, { force: true });
                if (!service.job) return decorate(reply);
                // 执行一直等到 Git 任务结束：进程退出会中断 Git。
                const since = Date.now();
                while (service.task()?.status === 'running') await new Promise(resolve => setTimeout(resolve, 100));
                await new Promise(resolve => setImmediate(resolve));
                const final = service.task()?.id === service.job.jobId ? service.task()! : service.recentTask(service.job.jobId) ?? service.job.task;
                service.job = { ...service.job, finishedAt: final.finishedAt ?? new Date().toISOString(), task: { ...final, log: final.log.slice(-16000) } };
                try { writeJsonSync(path.join(jobDirectory(cache), service.job.jobId + '.json'), service.job); await pruneJobs(cache); } catch { /* 结果照常返回 */ }
                if (!reply.ok) return decorate(reply);
                const view = await agent.handle(call.repo, { kind: 'agent', protocol: 1, op: 'task', jobId: service.job.jobId, waitMs: 0 });
                const result = view.ok && view.data.result && typeof view.data.result === 'object'
                    ? { ...reply.data.result as Record<string, unknown>, ...view.data.result as Record<string, unknown>, completed: true, requiresPolling: false, waitedMs: (Number((reply.data.result as { waitedMs?: unknown }).waitedMs) || 0) + Date.now() - since, note: undefined }
                    : reply.data.result;
                return decorate({ ...reply, data: { ...reply.data, op: 'execute', result } });
            };
            if (op === 'prepare') {
                const operation = query.operation as Record<string, unknown>, action = String(operation.action);
                const repo = await repoOf(call.repo);
                if (action === 'pull' && repo) state.pull = { project, repo };
                if (repo?.initialized && !repo.error) {
                    const named = action === 'stageLines' && operation.lines && typeof operation.lines === 'object' ? [String((operation.lines as Record<string, unknown>).path)] : Array.isArray(operation.paths) ? operation.paths.filter((item): item is string => typeof item === 'string') : [];
                    const refused = await offlineRefusals(project, repo, action, named, typeof operation.revision === 'string' ? operation.revision : undefined);
                    if (refused.length) return pathsRefused(op, refused);
                }
                // 一步完成在这里拆开：先照常预览、核对、存盘，再在同一把锁里执行。
                const { execute: executeNow, wait, waitMs, ...prepareQuery } = query;
                const reply = await agent.handle(call.repo, prepareQuery);
                if (!reply.ok) {
                    if (service.remoteMoved) return failure(op, 'PUSH_REMOTE_MOVED', service.remoteMoved.message + ' 同步后推送要 Creator 在线，无头模式不提供；没有推送任何提交。', { remoteTip: service.remoteMoved.remoteTip, editorState: 'unknown', retry: false, nextStep: '把情况告诉用户；同步后推送等 Creator 在线时再做，不要改用裸 Git' });
                    return decorate(reply);
                }
                const plan = service.lastPlan, stored = plan && service.heldPlan(plan.token), held = plan && agent.heldPlan(plan.token);
                const digest = (reply.data.result as { digest?: unknown } | undefined)?.digest;
                if (!plan || !stored || !held || held.digest !== digest || createHash('sha256').update(JSON.stringify(plan)).digest('hex') !== digest) {
                    return failure(op, 'HEADLESS_FAILED', '无头模式没能取回刚生成的预览；没有执行任何操作，也没有保存预览。请重新预览。');
                }
                // 计划会扩展出关联 .meta、重命名前路径：按计划里的完整路径再核对一次。
                const current = await repoOf(call.repo);
                const refused = current ? await offlineRefusals(project, current, stored.request.action, plan.paths, stored.request.revision) : [{ path: call.repo, reason: '仓库不可用' }];
                if (refused.length) return pathsRefused(op, refused);
                const directory = planDirectory(cache), file = path.join(directory, plan.token + '.json');
                await fs.mkdir(directory, { recursive: true, mode: 0o700 });
                await prunePlans(directory);
                const record: PlanRecord = { schema: 1, token: plan.token, project, createdAt: new Date().toISOString(), digest, plan, agent: held, stored };
                writeJsonSync(file, record);
                const result = { ...reply.data.result as Record<string, unknown>, headless: { planStored: true, executeOffline: true, note: '离线预览只能离线执行；Creator 恢复在线后请重新预览' } };
                if (executeNow !== true) return decorate({ ...reply, data: { ...reply.data, result } });
                const executed = await executeHeld(plan.token, file, call.repo, { kind: 'agent', protocol: 1, op: 'execute', token: plan.token, digest, ...(wait !== undefined ? { wait } : {}), ...(waitMs !== undefined ? { waitMs } : {}) });
                if (!executed.ok) return { ...executed, prepared: { token: plan.token, digest }, mode: 'headless' };
                return decorate({ ...reply, data: { ...reply.data, result: { ...result, requiresReview: false, executed: true, execution: executed.data.result } } });
            }

            // execute：取回预览，放回 GitDesk 和 AgentBridge，再走同一段 execute（摘要、过期、任务范围复核都在那里）。
            const token = query.token as string, directory = planDirectory(cache), file = path.join(directory, token + '.json');
            const record = await readPlan(directory, token, project);
            if (!record) {
                await fs.rm(file, { force: true });
                return failure(op, 'PLAN_UNKNOWN', '无头模式没有这个预览令牌（可能已经执行过、过期太久被清理，或是 Creator 在线时做的预览）。没有执行任何操作，请重新预览。', { refreshRequired: true });
            }
            // 旧版本离线做的推送预览：这里没有确认界面，作废令牌、直接说清楚，不再核对待推提交。
            if (!allowed.has(record.stored.request.action)) {
                await fs.rm(file, { force: true });
                return record.stored.request.action === 'push' ? pushNeedsHuman(op) : failure(op, 'PLAN_UNKNOWN', '无头模式不执行这个动作的预览。没有执行任何操作，请在 Creator 在线时重新预览。', { refreshRequired: true });
            }
            const repo = await repoOf(record.agent.repo);
            if (record.stored.request.action === 'pull' && repo) state.pull = { project, repo };
            if (repo?.initialized && !repo.error) {
                const refused = await offlineRefusals(project, repo, record.stored.request.action, record.stored.public.paths, record.stored.request.revision);
                if (refused.length) { await fs.rm(file, { force: true }); return pathsRefused(op, refused); }
            }
            service.restorePlan(token, record.stored);
            // 旧记录没有 confirm：按预览请求补上，推送等动作在无头模式照样要人确认（这里没有界面，执行会被拒绝）。
            const action = record.stored.request.action;
            agent.restorePlan(token, record.agent.confirm || !HUMAN_CONFIRM_ACTIONS.has(action) ? record.agent
                : { ...record.agent, confirm: { repo: record.agent.repo, action, title: record.stored.public.title, description: record.stored.public.description, paths: record.stored.public.paths.slice(0, 20), warnings: record.stored.public.warnings } });
            return executeHeld(token, file, record.agent.repo, call.query as Record<string, unknown>);
        }, { file: headlessGitLockPath(cache), waitMs: GIT_LOCK_WAIT_MS, staleMs: HEADLESS_GIT_STALE_MS });
    } catch (error) {
        if (error instanceof TaskStoreLockedError) return failure(op, 'BUSY', `另一个无头 Git 操作正在执行（pid ${error.holder?.pid ?? '?'}），等待 ${GIT_LOCK_WAIT_MS / 1000} 秒仍未结束；这次什么都没做。稍后再调用；执行中的任务用 git_desk_task_status 查看。`, { retry: true });
        throw error;
    }
}

async function readInput(): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        size += buffer.length;
        if (size > REQUEST_LIMIT) throw new Error('请求超过 1 MiB。');
        chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
    let reply: unknown;
    let name = '';
    try {
        const request = JSON.parse(await readInput()) as HeadlessRequest;
        if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error(t('agent.requestMustBeJsonObject'));
        name = typeof request.name === 'string' ? request.name : '';
        reply = await runHeadless(request);
    } catch (error) {
        // 走到这里时可能已经写了一部分：任务记录（task_start / task_extend / task_rebase），或 Git（execute）。按结果未知处理。
        const writes = ['git_desk_task_start', 'git_desk_task_extend', 'git_desk_task_rebase', 'git_desk_execute', 'git_desk_prepare'].includes(name);
        reply = { ok: false, protocol: 1, op: 'unknown', code: 'HEADLESS_FAILED', error: message(error).slice(0, 8000), refreshRequired: true, mayHaveSideEffects: writes, mode: 'headless' };
    }
    process.stdout.write(JSON.stringify(reply) + '\n', () => process.exit(0));
}

if (require.main === module) void main();
