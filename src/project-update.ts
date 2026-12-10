import { t } from './i18n';
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { gitEnvironment } from './git-env';
import { promises as fs } from 'fs';
import path from 'path';
import { RepositoryUpdate } from './types';
import { killTree } from './process-tree';
import { findPython } from './python-command';
import { DivergenceStop, GitAt, Replay, spawnGit, StashRestoreStop, StatusFile } from './replay';

export interface ProjectUpdatePreview {
    root: string;
    entries: { id: string; state: string; branch: string; detail: string; checks?: Record<string, string> }[];
    scripts: string;
    /**
     * Preview only: project-relative paths the update would probably rewrite, from remote refs already on disk (the
     * preview does not fetch). Absent when unknown. Execution reports the exact list again through its ready callback.
     */
    touched?: string[];
    /**
     * Preview only, with git config gitdesk.updatePreviewFetch true: the preview fetched remote-tracking refs and ran the
     * conflict pre-check. conflicts lists, per repository id, the files it would stop that repository on.
     */
    fetched?: boolean;
    conflicts?: Record<string, string[]>;
    /** Execution only: the one-click choices for repositories the conflict pre-check stopped (see OperationRequest.conflictChoice). */
    resolve?: ProjectConflictChoice[];
}
export interface ProjectConflictChoice { id: string; side: 'mine' | 'remote'; files: string[]; head: string; upstream: string; }
export class ProjectUpdateStateChangedError extends Error {}
/**
 * Bump only when what a confirmed project update may do changes (fast-forward, divergence replay, stash rules, scope).
 * Script edits that keep that behaviour (wording, speed) do not ask the user to confirm again.
 */
export const PROJECT_UPDATE_RULES_VERSION = 3;
const runner = path.resolve(__dirname, '../scripts/project-update.py');
const source = path.resolve(__dirname, '../scripts/update_all_current_branches.py');
async function scriptVersion(): Promise<string> {
    const hash = createHash('sha256');
    for (const filename of [runner, source]) hash.update(await fs.readFile(filename));
    return hash.digest('hex');
}

/** A diverged attached branch the Python runner left untouched for Git Desk to classify and replay. */
export interface DivergedRepository { id: string; path: string; branch: string; head: string; upstream: string; trackingRef: string; previous: string; remote: string; remoteBranch: string; }
interface Invocation { result?: ProjectUpdatePreview; diverged: DivergedRepository[]; failure: string; }
const HASH = /^[a-f0-9]{40,64}$/;
/** What a finished repository row says about the files it wrote: moved from → to, or provably left alone. */
interface Settled { previous?: string; head?: string; untouched: boolean; }
/**
 * Files an executed project update changed, as absolute paths, for a targeted Creator
 * asset refresh. complete is false whenever any repository may have written files the list does not name (a failed
 * stash restore, an interrupted replay, a protocol error); the caller then refreshes everything as before.
 */
export interface ProjectUpdateWrites { complete: boolean; files: string[]; }
/**
 * Called once after fetching and planning, before the first file is written, with the root-relative paths this run can
 * rewrite (undefined when unknown). Throwing stops the run with nothing written; the error is what the run rejects with.
 */
export type ProjectUpdateReady = (touched: string[] | undefined) => Promise<void>;
const TOUCHED_LIMIT = 5000;
const CONFLICT_FILES = 200;
function conflictInfo(value: unknown): RepositoryUpdate['conflicts'] {
    if (value === undefined) return undefined;
    const info = value as Record<string, unknown>;
    if (!info || typeof info !== 'object' || !Array.isArray(info.files) || !info.files.length || info.files.length > CONFLICT_FILES
        || info.files.some(name => typeof name !== 'string' || !name || name.length > 4096 || name.includes('\0'))
        || typeof info.head !== 'string' || !HASH.test(info.head) || typeof info.upstream !== 'string' || !HASH.test(info.upstream)) throw new Error('无效冲突文件清单。');
    return { files: [...info.files as string[]], head: info.head, upstream: info.upstream };
}
function touchedList(value: unknown): string[] {
    if (!Array.isArray(value) || value.length > TOUCHED_LIMIT || value.some(name => typeof name !== 'string' || !name || name.length > 4096 || name.includes('\0'))) throw new Error('无效的待改动文件清单。');
    return value as string[];
}

function foreseenConflicts(value: unknown, ids: Set<string>): Record<string, string[]> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('无效冲突预判。');
    const result: Record<string, string[]> = {};
    for (const [id, files] of Object.entries(value as Record<string, unknown>)) {
        if (!ids.has(id) || !Array.isArray(files) || !files.length || files.length > CONFLICT_FILES || files.some(name => typeof name !== 'string' || !name || name.length > 4096 || name.includes('\0'))) throw new Error('无效冲突预判。');
        result[id] = [...files as string[]];
    }
    return result;
}

interface Handlers { progress?: (row: RepositoryUpdate) => void; log?: (text: string) => void; settle?: (id: string, settled: Settled) => void; ready?: ProjectUpdateReady; }
/**
 * One runner process. preview: reads and reports the preview, then ends. execute: gets the snapshot and updates. session:
 * previews, then waits; run() hands it the snapshot and it updates without reading every repository's state again,
 * stop() ends it with nothing written.
 */
interface Runner { previewed: Promise<ProjectUpdatePreview>; run(snapshot: ProjectUpdatePreview, handlers: Handlers): Promise<Invocation>; stop(): void; readonly open: boolean; }
async function launch(root: string, cache: string, mode: 'preview' | 'execute' | 'session'): Promise<Runner> {
    const temporary = path.join(cache, 'project-update');
    await fs.mkdir(temporary, { recursive: true });
    const environment = gitEnvironment();
    for (const key of Object.keys(environment)) if (key.startsWith('PYTHON')) delete environment[key];
    const python = await findPython();
    // -I ignores PYTHONIOENCODING, so the pipes would fall back to the locale code page (GBK on Chinese Windows) while
    // this side decodes UTF-8; -X utf8 still applies under -I and makes stdin, stdout and stderr UTF-8.
    const child = spawn(python.command, [...python.args, '-I', '-X', 'utf8', '-B', runner, '--repo', root, ...(mode === 'execute' ? ['--execute'] : mode === 'session' ? ['--session'] : [])], {
        cwd: path.dirname(runner), shell: false, windowsHide: true,
        env: { ...environment, PATH: process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].join(path.delimiter) : process.env.PATH,
            GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_LITERAL_PATHSPECS: '1', GIT_DESK_TEMP: temporary,
            GIT_DESK_GIT: process.env.COCOS_GIT_DESK_GIT || 'git', PYTHONIOENCODING: 'utf-8', LC_ALL: 'C' },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buffer = '', failure = '', stateChanged = false, stderr = '', result: ProjectUpdatePreview | undefined, readied = false, readyError: unknown;
    let executing = false, closed = false, handlers: Handlers = {}, startError: Error | undefined;
    let known = new Set<string>();
    // Ends a runner that broke the protocol: SIGTERM lets it kill its Git processes first; one that still has not
    // exited after a grace period is killed outright, so the update can always settle.
    const abort = () => {
        killTree(child);
        setTimeout(() => { if (!closed) killTree(child, 'SIGKILL'); }, 5000).unref?.();
    };
    const terminal = new Set<string>(), diverged: DivergedRepository[] = [];
    let resolvePreview!: (value: ProjectUpdatePreview) => void, rejectPreview!: (error: Error) => void, previewSettled = false;
    const previewed = new Promise<ProjectUpdatePreview>((resolve, reject) => { resolvePreview = resolve; rejectPreview = reject; });
    // Nobody may await previewed (execute mode); a rejection there is reported through run() instead.
    previewed.catch(() => undefined);
    const settlePreview = (value: ProjectUpdatePreview | Error) => {
        if (previewSettled) return;
        previewSettled = true;
        if (value instanceof Error) rejectPreview(value); else resolvePreview(value);
    };
    let finish: ((code: number | null) => void) | undefined;
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (value: string) => {
        buffer += value;
        if (buffer.length > 1024 * 1024) { failure = t('misc.update.outputOverLimit'); abort(); return; }
        let end: number;
        while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
            try {
                const event = JSON.parse(line);
                if (event.kind === 'error') { failure = String(event.detail).slice(0, 8000); stateChanged = event.code === 'PROJECT_UPDATE_STATE_CHANGED'; }
                else if (event.kind === 'preview' && mode !== 'execute' && !executing && !result) {
                    if (event.root !== root || !Array.isArray(event.entries) || !event.entries.length || event.entries.length > 200) throw new Error(t('misc.update.invalidScope'));
                    const ids = new Set<string>();
                    for (const entry of event.entries) {
                        if (typeof entry.id !== 'string' || ids.has(entry.id) || typeof entry.state !== 'string' || (entry.state && !/^[a-f0-9]{64}$/.test(entry.state)) || typeof entry.branch !== 'string' || typeof entry.detail !== 'string') throw new Error(t('misc.update.invalidSnapshot'));
                        if (entry.checks !== undefined && (!entry.checks || typeof entry.checks !== 'object' || Array.isArray(entry.checks) || Object.keys(entry.checks).length > 16 || Object.entries(entry.checks).some(([name, value]) => name.length > 80 || typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)))) throw new Error(t('misc.update.invalidChecks'));
                        entry.detail = entry.detail.slice(0, 1000);
                        ids.add(entry.id);
                    }
                    result = { root, entries: event.entries, scripts: '', ...(event.touched !== undefined ? { touched: touchedList(event.touched) } : {}),
                        ...(event.fetched === true ? { fetched: true, conflicts: foreseenConflicts(event.conflicts, ids) } : {}) };
                    // A session stays up for the snapshot; the preview is ready now, not when the process ends.
                    if (mode === 'session') settlePreview(result);
                } else if (event.kind === 'ready' && executing) {
                    if (readied || typeof event.complete !== 'boolean') throw new Error('无效项目更新交接。');
                    readied = true;
                    const touched = event.complete ? touchedList(event.touched) : undefined;
                    // Python waits for one line: go writes, stop leaves every repository as it is.
                    const ready = handlers.ready;
                    if (!ready) child.stdin.end('go\n');
                    else ready(touched).then(() => child.stdin.end('go\n'), error => { readyError = error; child.stdin.end('stop\n'); });
                } else if (event.kind === 'progress' && executing) {
                    if (!known.has(event.id) || !['running', 'success', 'failed', 'skipped'].includes(event.status) || typeof event.phase !== 'string' || typeof event.detail !== 'string') throw new Error(t('misc.update.invalidProgress'));
                    if (event.status !== 'running') {
                        terminal.add(event.id);
                        handlers.settle?.(event.id, { previous: typeof event.previous === 'string' && HASH.test(event.previous) ? event.previous : undefined,
                            head: typeof event.head === 'string' && HASH.test(event.head) ? event.head : undefined, untouched: event.untouched === true });
                    }
                    const conflicts = event.status === 'failed' ? conflictInfo(event.conflicts) : undefined;
                    handlers.progress?.({ id: event.id, status: event.status, phase: event.phase.slice(0, 100), detail: event.detail.slice(0, 1000), branch: typeof event.branch === 'string' ? event.branch.slice(0, 200) : undefined, head: typeof event.head === 'string' ? event.head : undefined, ...(typeof event.stashOid === 'string' && HASH.test(event.stashOid) ? { stashOid: event.stashOid } : {}), ...(conflicts ? { conflicts } : {}) });
                } else if (event.kind === 'diverged' && executing) {
                    if (!known.has(event.id) || terminal.has(event.id) || typeof event.branch !== 'string' || !event.branch || !HASH.test(event.head) || !HASH.test(event.upstream)
                        || typeof event.trackingRef !== 'string' || !event.trackingRef.startsWith('refs/remotes/') || !(event.previous === '' || HASH.test(event.previous))
                        || typeof event.remote !== 'string' || typeof event.remoteBranch !== 'string') throw new Error('无效分叉仓库交接。');
                    terminal.add(event.id);
                    diverged.push({ id: event.id, path: event.id === '.' ? root : path.join(root, event.id), branch: event.branch, head: event.head, upstream: event.upstream, trackingRef: event.trackingRef, previous: event.previous, remote: event.remote, remoteBranch: event.remoteBranch });
                    handlers.progress?.({ id: event.id, status: 'running', phase: '已分叉，等待去重同步', detail: `${event.branch} ↔ ${event.remote}/${event.remoteBranch}`.slice(0, 1000), branch: event.branch.slice(0, 200) });
                } else throw new Error(t('misc.update.unknownEvent'));
            } catch (error) { failure = error instanceof Error ? error.message : String(error); abort(); }
        }
    });
    child.stderr.on('data', (value: string) => { stderr = (stderr + value).slice(-8000); handlers.log?.(value); });
    child.stdin.on('error', error => { failure ||= '无法传递项目更新快照：' + error.message; });
    child.on('error', error => {
        startError ||= new Error('无法启动项目更新，需要 Python 3.9+：' + error.message);
        // A process that never started may not report close.
        if (child.pid === undefined) { closed = true; settlePreview(startError); finish?.(null); }
    });
    // The snapshot line leaves stdin open for the go/stop answer; a runner that ends early must not keep it open.
    child.on('exit', () => { if (!child.stdin.writableEnded) child.stdin.destroy(); });
    child.on('close', code => {
        closed = true;
        if (startError) { settlePreview(startError); finish?.(code); return; }
        if (!executing) {
            // A session that was stopped (or never got its snapshot) ends with exit code 0 after its preview.
            if (failure || code !== 0 || buffer.trim() || !result) settlePreview(stateChanged ? new ProjectUpdateStateChangedError(failure) : new Error(failure || t('misc.update.incomplete', { code, stderr })));
            else settlePreview(result);
        }
        finish?.(code);
    });
    if (mode === 'preview') child.stdin.end('');
    const run = (snapshot: ProjectUpdatePreview, given: Handlers) => new Promise<Invocation>((resolve, reject) => {
        if (executing || (mode === 'session' && !previewSettled) || closed) { reject(new Error('项目更新进程已结束，请重新预览。')); return; }
        executing = true; handlers = given; known = new Set(snapshot.entries.map(entry => entry.id));
        let done = false;
        finish = code => {
            if (done) return;
            done = true;
            if (startError) { reject(startError); return; }
            if (readyError) { reject(readyError); return; }
            if (terminal.size !== known.size) failure ||= t('misc.update.endedEarly');
            // Exit code 2 only means some repositories failed; diverged ones are still handled by the caller.
            if (failure || (code !== 0 && code !== 2) || buffer.trim()) reject(stateChanged ? new ProjectUpdateStateChangedError(failure) : new Error(failure || t('misc.update.incomplete', { code, stderr })));
            else resolve({ result, diverged, failure: code === 2 ? t('misc.update.incomplete', { code, stderr }) : '' });
        };
        child.stdin.write(JSON.stringify(snapshot) + '\n');
    });
    return {
        previewed, run,
        stop: () => { if (!executing && !closed && !child.stdin.writableEnded) child.stdin.end('stop\n'); },
        get open() { return !executing && !closed && previewSettled && !failure && !child.stdin.writableEnded; },
    };
}
async function invoke(root: string, cache: string, preview?: ProjectUpdatePreview, progress?: (row: RepositoryUpdate) => void, log?: (text: string) => void, settle?: (id: string, settled: Settled) => void, ready?: ProjectUpdateReady): Promise<Invocation> {
    const started = await launch(root, cache, preview ? 'execute' : 'preview');
    if (!preview) return { result: await started.previewed, diverged: [], failure: '' };
    return started.run(preview, { progress, log, settle, ready });
}
export async function previewProjectUpdate(root: string, cache: string): Promise<ProjectUpdatePreview> {
    const scripts = await scriptVersion(), { result } = await invoke(root, cache);
    if (!result || scripts !== await scriptVersion()) throw new Error(t('misc.update.scriptsChangedDuringPreview'));
    return { ...result, scripts };
}
/**
 * A preview whose runner stays up for a short while. Executed in that window (an update the user confirmed once runs right
 * after its preview), the runner goes on from the state it just read instead of a new process reading every repository again.
 * Unused, it ends by itself after idleMs with nothing written; executeProjectUpdate falls back to a new process then.
 */
export interface ProjectUpdateSession { preview: ProjectUpdatePreview; stop(): void; readonly open: boolean; /** @internal */ runner: Runner; }
export const SESSION_IDLE_MS = 15_000;
export async function openProjectUpdateSession(root: string, cache: string, idleMs = SESSION_IDLE_MS): Promise<ProjectUpdateSession> {
    const scripts = await scriptVersion(), runner = await launch(root, cache, 'session');
    let result: ProjectUpdatePreview;
    try { result = await runner.previewed; }
    catch (error) { runner.stop(); throw error; }
    if (scripts !== await scriptVersion()) { runner.stop(); throw new Error(t('misc.update.scriptsChangedDuringPreview')); }
    const timer = setTimeout(() => runner.stop(), idleMs);
    timer.unref?.();
    return {
        preview: { ...result, scripts }, runner,
        stop() { clearTimeout(timer); runner.stop(); },
        get open() { return runner.open; },
    };
}
export async function executeProjectUpdate(preview: ProjectUpdatePreview, cache: string, progress: (row: RepositoryUpdate) => void, log: (text: string) => void, git: GitAt = spawnGit, writes?: ProjectUpdateWrites, ready?: ProjectUpdateReady, session?: ProjectUpdateSession): Promise<void> {
    if (writes) { writes.complete = false; writes.files = []; }
    if (preview.scripts !== await scriptVersion()) { session?.stop(); throw new Error(t('misc.update.scriptsChanged')); }
    const moved: { id: string; from: string; to: string }[] = [];
    let known = true;
    const settle = (id: string, row: Settled) => {
        if (row.previous && row.head) { if (row.previous !== row.head) moved.push({ id, from: row.previous, to: row.head }); }
        else if (!row.untouched) known = false;
    };
    // The estimate stays with the plan; the runner only compares the snapshot.
    const snapshot: ProjectUpdatePreview = { ...preview }; delete snapshot.touched; delete snapshot.fetched; delete snapshot.conflicts;
    // Only the session that made this very preview may go on from it; anything else starts a runner that reads everything again.
    const reuse = session && session.open && session.preview.root === preview.root && JSON.stringify(session.preview.entries) === JSON.stringify(preview.entries);
    if (session && !reuse) session.stop();
    if (reuse) log('沿用预览时读取的仓库状态继续更新（写入每个仓库前仍会再核对一次）。\n');
    const { diverged, failure } = reuse ? await session.runner.run(snapshot, { progress, log, settle, ready }) : await invoke(preview.root, cache, snapshot, progress, log, settle, ready);
    let failed = false;
    // After every fast-forward finished, so no Python step runs in a parent while a child moves. Children first: a parent
    // whose local commits move a gitlink checks that pointer against the child's final HEAD.
    const depth = (id: string) => id === '.' ? 0 : id.split('/').length;
    for (const repo of [...diverged].sort((a, b) => depth(b.id) - depth(a.id))) {
        progress({ id: repo.id, status: 'running', phase: '去重同步', detail: `${repo.branch} ↔ ${repo.remote}/${repo.remoteBranch}`, branch: repo.branch });
        const row = await syncDiverged(repo, git, log);
        failed ||= row.status === 'failed';
        // A failed replay may have stopped after moving files; only a finished one names exactly what moved.
        if (row.status === 'success' && row.head && HASH.test(row.head)) { if (row.head !== repo.head) moved.push({ id: repo.id, from: repo.head, to: row.head }); }
        else known = false;
        progress(row);
    }
    if (writes && known) {
        try { writes.files = await changedFiles(preview.root, moved, git); writes.complete = true; }
        catch (error) { log(`无法列出本次更新改动的文件，将整体刷新资源：${error instanceof Error ? error.message : String(error)}\n`); }
    }
    if (failure || failed) throw new Error(failure || '项目更新未全部完成：有仓库与上游分叉且无法自动同步。');
}

/**
 * Absolute paths each moved repository's checkout changed between its old and new HEAD. Gitlink
 * entries are left out: a parent moving a submodule pointer does not switch the submodule's own checkout.
 */
async function changedFiles(root: string, moved: { id: string; from: string; to: string }[], git: GitAt): Promise<string[]> {
    const files = new Set<string>();
    for (const repo of moved) {
        const dir = repo.id === '.' ? root : path.join(root, repo.id);
        const result = await git(dir,
            ['--no-replace-objects', 'diff', '--no-renames', '--no-ext-diff', '--ignore-submodules=all', '--name-only', '-z', repo.from, repo.to], { timeout: 180000 });
        for (const name of result.stdout.toString('utf8').split('\0')) if (name) files.add(path.join(dir, name));
    }
    return [...files];
}

const FORK_MANUAL = '请核对两侧内容、解决冲突后继续线性同步；此仓库未改动，不自动生成 merge 或绕过本地同步。';

/**
 * 重放前核对本地提交记录的子模块指针：指向的提交必须还在子模块当前分支或其上游上。子模块自己的本地提交在同一次更新里
 * 被重放（换了 SHA）或因与上游等价被跳过时，父仓库的指针会指向一个只剩备份引用的旧提交；照样重放并报成功，要到推送
 * 被拒才发现。未初始化的子模块无从核对，也不会在这次更新里被改写，放行。
 */
async function pointersStillOnBranch(repo: DivergedRepository, links: string[], git: GitAt, log: (text: string) => void): Promise<void> {
    const parent = new Replay(repo.path, git, log);
    for (const link of links) {
        const entry = /^160000 commit ([0-9a-f]{40,64})\t/.exec(await parent.text(['--no-replace-objects', 'ls-tree', '--full-tree', repo.head, '--', link]));
        if (!entry) continue; // 本地提交删掉了这个子模块，或把它换成了文件
        const dir = path.join(repo.path, link), child = new Replay(dir, git, log);
        const top = await child.text(['rev-parse', '--show-toplevel'], [0, 128]);
        if (!top || await fs.realpath(top).catch(() => top) !== await fs.realpath(dir).catch(() => dir)) continue;
        const pointer = entry[1]!;
        const within = async (revision: string) => (await child.run(['--no-replace-objects', 'merge-base', '--is-ancestor', pointer, revision], { allowed: [0, 1, 128], timeout: 180000 })).code === 0;
        if (await within('HEAD') || await within('@{upstream}')) continue;
        throw new Error(`本地提交把子模块 ${link} 的指针记到 ${pointer.slice(0, 10)}，但这个提交已不在子模块当前分支或其上游上（多半是子模块的本地提交在这次更新里被重放或跳过，换了提交号）。请在子模块处理好之后，把父仓库的指针重新提交到子模块现在的提交，再更新。此仓库未改动。`);
    }
}

/** Drops local commits already upstream and replays the truly local ones onto the upstream tip; never pushes. */
export async function syncDiverged(repo: DivergedRepository, git: GitAt, log: (text: string) => void): Promise<RepositoryUpdate> {
    const engine = new Replay(repo.path, git, log), upstreamLabel = `${repo.remote}/${repo.remoteBranch}`;
    const header = `本地 ${repo.branch} 与 ${upstreamLabel} 已分叉`;
    try {
        log(`\n[去重同步] ${repo.id}: ${repo.branch} ↔ ${upstreamLabel}\n`);
        const head = await engine.text(['rev-parse', '--verify', 'HEAD']), branch = await engine.text(['symbolic-ref', '--quiet', 'HEAD'], [0, 1]);
        if (head !== repo.head || branch !== `refs/heads/${repo.branch}`) throw new Error('检查后 HEAD 或分支已变化，未处理；请重新预览。');
        if (await engine.text(['rev-parse', '--verify', '--quiet', repo.trackingRef], [0, 1]) !== repo.upstream) throw new Error('检查后远端跟踪引用已变化，未处理；请重新预览。');
        const listed = (await engine.text(['--no-replace-objects', 'rev-list', `${repo.upstream}..${repo.head}`])).split('\n').filter(Boolean);
        const base = await engine.text(['--no-replace-objects', 'merge-base', repo.head, repo.upstream], [0, 1]);
        if (!base) throw new Error('本地分支与远端分支没有共同历史。' + FORK_MANUAL);
        const dropped = await engine.droppedRemoteCommits(repo.trackingRef, repo.previous || repo.upstream, base, repo.head, listed);
        if (dropped.length) throw new Error(`本地有 ${dropped.length} 个提交曾在 ${upstreamLabel} 上、现已不在（${dropped.slice(0, 5).map(commit => commit.slice(0, 10)).join('、')}），远端历史可能被强制推送改写；不自动处理。${FORK_MANUAL}`);
        const before = await engine.status();
        // A child checkout the update just moved shows up as a modified gitlink ( M on a still-existing directory); reset --keep
        // does not touch submodule worktrees. A gitlink turned into a file or symlink ( T) or deleted ( D) is the user's change.
        const own = (files: StatusFile[]) => engine.withoutMovedCheckouts(files);
        // 本地未推送提交里的子模块指针和普通文件一样重放：重放只移动父仓库记录的指针，不推送、不切换子模块检出；
        // 上游也改了同一个指针时，下面的重叠检查照常拦下。一刀切拒绝指针提交只会让“更新 core 指针”这类常见提交卡住。
        const plan = await engine.analyze({ head: repo.head, upstream: repo.upstream, files: await own(before.files), includePointers: true, manual: FORK_MANUAL,
            pointers: links => `本地独有提交包含子模块指针变化（${links.slice(0, 10).join('、')}）。${FORK_MANUAL}` });
        if (plan.commits.length) await pointersStillOnBranch(repo, plan.localLinks, git, log);
        if (plan.equivalent.length) log(`跳过 ${plan.equivalent.length} 个与上游等价的提交：${plan.equivalent.map(commit => commit.sha.slice(0, 10) + ' ' + commit.subject).join('；')}\n`);
        if (plan.merges.length) log(`丢弃 ${plan.merges.length} 个无自身改动的本地合并提交：${plan.merges.map(commit => commit.sha.slice(0, 10)).join('、')}\n`);
        const { tip, replayed } = await engine.replay(plan);
        if (plan.stash.length) log(`上游要更新的文件在本地有未提交改动，移动前临时保存 ${plan.stash.length} 个文件（含关联 .meta 与已暂存改动），移动后恢复：${plan.stash.slice(0, 20).join('、')}${plan.stash.length > 20 ? t('git.andOthers') : ''}\n`);
        const { backup, restored } = await engine.move({ stash: plan.stash, branch: repo.branch, head: repo.head, tip, added: plan.added, removed: plan.removed, incoming: plan.incoming,
            reason: 'Git Desk: backup before project update', again: '重新预览“快进更新全部仓库”',
            recheck: async () => {
                const latest = await engine.status();
                if (await engine.text(['rev-parse', '--verify', 'HEAD']) !== repo.head || await engine.text(['symbolic-ref', '--quiet', 'HEAD'], [0, 1]) !== `refs/heads/${repo.branch}` || latest.raw !== before.raw) throw new Error('同步期间仓库发生变化，未移动分支；请重新预览。');
                return latest.files;
            } });
        await engine.pruneBackups(repo.branch);
        const lines = [
            `已跳过 ${plan.equivalent.length} 个与上游等价的提交`,
            ...(plan.merges.length ? [`丢弃 ${plan.merges.length} 个无自身改动的合并提交`] : []),
            replayed.length ? `重放 ${replayed.length} 个本地提交（${replayed.map(([from, to]) => from.slice(0, 10) + '→' + to.slice(0, 10)).join('，')}）` : '本地没有独有提交，已移到上游最新提交',
            ...(restored ? [`已临时保存并恢复 ${restored} 个本地改动文件`] : []),
            `备份 ${backup}；未推送`,
        ];
        const report = [
            `${header}；去重后已同步到 ${upstreamLabel} ${repo.upstream.slice(0, 10)}，未推送。`,
            `原 HEAD ${repo.head.slice(0, 10)} 备份在 ${backup}。`,
            ...(restored ? [`上游要更新的文件在本地有未提交改动：已临时保存并恢复 ${restored} 个本地改动文件（${plan.stash.slice(0, 20).join('、')}${plan.stash.length > 20 ? t('git.andOthers') : ''}），临时 Stash 已删除。`] : []),
            ...(plan.equivalent.length ? ['已在上游、跳过的等价提交：', ...plan.equivalent.map(commit => `- ${commit.sha.slice(0, 10)} ${commit.subject}（${commit.author}，${commit.date}）`)] : []),
            ...(plan.merges.length ? ['丢弃的合并提交（无自身改动）：', ...plan.merges.map(commit => `- ${commit.sha.slice(0, 10)} ${commit.subject}`)] : []),
            ...(replayed.length ? ['重放的本地提交（旧 → 新）：', ...replayed.map(([from, to], i) => `- ${from.slice(0, 10)} → ${to.slice(0, 10)} ${plan.commits[i]!.subject}（${plan.commits[i]!.author}，${plan.commits[i]!.date}）`)] : []),
            ...(replayed.length && plan.localLinks.length ? [`重放的本地提交包含子模块指针（${plan.localLinks.slice(0, 10).join('、')}）：只移动父仓库记录的指针，子模块检出未切换、未推送。`] : []),
            ...(plan.incomingLinks.length ? [`上游更新了子模块指针（${plan.incomingLinks.slice(0, 10).join('、')}），子模块工作目录未切换；请使用“同步子模块”。`] : []),
        ].join('\n');
        log(report + '\n');
        return { id: repo.id, status: 'success', phase: '已去重同步', detail: lines.join('；').slice(0, 1000), branch: repo.branch, head: tip, report: report.slice(0, 8000) };
    } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if (error instanceof StashRestoreStop) {
            // The branch moved; only re-applying the user's edits failed. The stash keeps them; Fork is not the fix here.
            const report = `${header}；已同步到 ${upstreamLabel} ${repo.upstream.slice(0, 10)}，未推送，但本地改动未能完整恢复：\n${text}\n运行 git status 查看冲突文件，解决并核对暂存区后，再删除这条临时 Stash。`;
            log(report + '\n');
            return { id: repo.id, status: 'failed', phase: '已同步，恢复本地改动冲突', detail: `${header}：${text}`.slice(0, 1000), branch: repo.branch, head: error.tip, stashOid: error.stashOid, report: report.slice(0, 8000) };
        }
        // Errors from moving the branch come after the backup ref and maybe after reset wrote files, or keep a temporary
        // stash: never say "unchanged" then.
        const moving = text.startsWith('移动分支失败') || /临时 Stash \S+ 已保留|暂存状态与操作前不完全一致/.test(text);
        const report = `${header}，未自动同步：\n${text}${moving ? '\n仓库可能已有改动：请按上文核对工作区和备份引用，再在 Fork 中处理。' : text.includes('Fork') ? '' : '\n' + FORK_MANUAL}`;
        log(report + '\n');
        const detail = `${header}：${moving ? text.replace(/\n+/g, '；') : text.split('\n')[0]}`;
        return { id: repo.id, status: 'failed', phase: '已分叉，未自动同步', detail: detail.slice(0, 1000), branch: repo.branch, ...(error instanceof DivergenceStop && error.contentConflict ? { mergeAlternative: { head: repo.head, upstream: repo.upstream, trackingRef: repo.trackingRef } } : {}), ...(error instanceof DivergenceStop || text.includes('\n') ? { report: report.slice(0, 8000) } : {}) };
    }
}
