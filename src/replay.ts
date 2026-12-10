import { t } from './i18n';
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { gitEnvironment } from './git-env';
import { promises as fs } from 'fs';
import path from 'path';
import { dataPaths, resolveDataRoot } from './data-dir';
import { killTree } from './process-tree';

// Shared by syncPush (git.ts) and the project update (project-update.ts): classify a diverged branch's local commits,
// replay the truly local ones onto the upstream tip from their raw tree entries in a throwaway index, and move the
// branch with a backup ref and reset --keep. Nothing here pushes.

export interface GitResult { code: number; stdout: Buffer; stderr: string; }
export interface GitOptions { allowed?: number[]; input?: string | Buffer; timeout?: number; log?: boolean; indexFile?: string; env?: Record<string, string>; }
export type GitAt = (cwd: string, args: string[], options?: GitOptions) => Promise<GitResult>;
export interface RawChange { path: string; modes: [string, string]; object: string; status: string; }
export interface StatusFile { path: string; oldPath?: string; index: string; worktree: string; submodule?: boolean; }
export interface ReplayCommit { sha: string; parent: string; subject: string; author: string; date: string; }
export interface ReplayTree { sha: string; tree: string; }
export interface DivergencePlan {
    head: string; upstream: string; base: string;
    /** Truly local commits (cherry '+'), replay order (oldest first). */
    commits: ReplayCommit[];
    /** Local commits proven delivered by exact entries or an identical final tree on their changed paths; dropped. */
    equivalent: ReplayCommit[];
    /** Local merge commits, checked to carry no content of their own; dropped. */
    merges: ReplayCommit[];
    localPaths: string[]; localLinks: string[];
    /** Paths reset --keep will change: old HEAD → final replay tree (or upstream when nothing replays). */
    incoming: string[]; added: string[]; removed: string[]; incomingLinks: string[];
    /** Uncommitted paths the move sets aside in a temporary stash and restores afterwards (see stashScope). */
    stash: string[];
    /** 仓库开启了 commit.gpgsign 且调用方选择用本人密钥重新签名（signing: 'sign'）：重放的提交用 commit-tree -S 生成。 */
    sign?: boolean;
    /** 三方预演的结果树，执行时只创建单父提交，不能再用原文件整份覆盖。 */
    replayTrees?: ReplayTree[];
    mergedPaths?: string[];
}
export interface AnalyzeOptions {
    head: string; upstream: string; files: StatusFile[]; includePointers: boolean;
    /** Appended to every refusal: how to continue by hand. */
    manual: string;
    /** Refusal text for local gitlink changes when includePointers is false. */
    pointers: (paths: string[]) => string;
    /** Appended to working-tree refusals (dirty incoming paths, occupied paths, incoming size limit). */
    worktreeHint?: string;
    /** commit.gpgsign=true 时：'refuse'（默认）拒绝重放；'sign' 用本人配置的签名密钥重新签名重放的提交。 */
    signing?: 'refuse' | 'sign';
}
export interface MoveOptions {
    branch: string; head: string; tip: string; added: string[]; removed: string[]; incoming: string[];
    reason: string; again: string;
    /** Re-reads the repository right before the move; throws when anything changed, else returns current status. */
    recheck: () => Promise<StatusFile[]>;
    /** DivergencePlan.stash: stashed after the re-check, re-applied with its index after the move. */
    stash?: string[];
}
export interface MoveResult { backup: string; restored: number; }

/** The branch moved, but re-applying the temporary stash failed or conflicted; the stash is kept. */
export class StashRestoreStop extends Error {
    constructor(message: string, readonly backup: string, readonly tip: string, readonly stashOid?: string) { super(message); }
}

const HASH = /^[a-f0-9]{40,64}$/;
export const SYNC_BACKUPS = 5;

/** A refusal that carries a per-commit report for the caller to show. */
export class DivergenceStop extends Error {
    constructor(message: string, readonly report: string, readonly contentConflict = false) { super(message); }
}

class ReplayContentConflict extends Error {}

function message(e: unknown): string { return e instanceof Error ? e.message : String(e); }
const SCRIPT_FILE = /\.(py|pyw|js|mjs|cjs|ts|sh|command|cmd|bat|ps1)$/i;
/** Conflict markers left in a script make it fail with a bare syntax error when run; name those files explicitly. */
export function scriptConflictHint(conflicts: string[]): string {
    const scripts = conflicts.filter(name => SCRIPT_FILE.test(name));
    return scripts.length ? `其中脚本 ${scripts.slice(0, 8).join('、')}${scripts.length > 8 ? t('git.andOthers') : ''} 留有冲突标记（<<<<<<< / >>>>>>>），解决前运行会报语法错误（例如启动命令只显示 invalid syntax）。` : '';
}
const list = (names: string[], limit = 20) => names.slice(0, limit).join('、') + (names.length > limit ? t('git.andMore', { count: names.length }) : '');

// Same environment as GitDesk.git for callers without one (the project update runs outside a GitDesk task).
export const spawnGit: GitAt = (cwd, args, options = {}) => new Promise((resolve, reject) => {
    const environment = gitEnvironment();
    const child = spawn(process.env.COCOS_GIT_DESK_GIT || 'git', ['--no-pager', '--literal-pathspecs', '-c', 'color.ui=false', '-c', 'core.quotepath=false', ...args], {
        cwd, shell: false, windowsHide: true,
        env: { ...environment, PATH: process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].join(path.delimiter) : process.env.PATH,
            GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C', ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}), ...options.env },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = []; let stderr = '', size = 0, failure = '';
    const timer = setTimeout(() => { failure = t('git.timeout'); killTree(child, 'SIGKILL'); }, options.timeout || 30000);
    child.stdout.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 8 * 1024 * 1024) { failure = '输出超过 8 MiB。'; killTree(child, 'SIGKILL'); } else chunks.push(chunk); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-50000); });
    child.on('error', e => { clearTimeout(timer); reject(new Error('无法运行 Git：' + message(e))); });
    child.stdin.on('error', e => { if ((e as NodeJS.ErrnoException).code !== 'EPIPE') failure ||= message(e); });
    child.on('close', code => {
        clearTimeout(timer);
        const result = { code: code ?? -1, stdout: Buffer.concat(chunks), stderr };
        if (failure) reject(new Error(failure));
        else if (!(options.allowed || [0]).includes(result.code)) reject(new Error(stderr.trim() || t('git.exitCode', { command: args[0], code: result.code })));
        else resolve(result);
    });
    child.stdin.end(options.input);
});

// Creator projects are checked out on macOS/Windows, where README.txt and Readme.txt are one file; Creator treats X and
// X.meta (a folder and its folder.meta) as one asset. A folder only clashes with files under it when its .meta is deleted.
const fold = (name: string) => name.normalize('NFC').toLowerCase();
/** A path as a literal pathspec: no glob or magic interpretation. */
const literal = (name: string) => ':(literal)' + name;
const parents = (name: string) => name.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'));
const pair = (name: string) => name.endsWith('.meta') ? name.slice(0, -5) : name + '.meta';
const removedFolders = (names: string[]) => new Set(names.filter(name => name.endsWith('.meta')).map(name => fold(name.slice(0, -5))));

/** Remote paths that clash with the local changes: same path (case-insensitive), asset/.meta pairs, file vs directory. */
export function overlappingPaths(local: RawChange[], remote: string[], remoteRemoved: Set<string>): string[] {
    const localPaths = [...new Set(local.map(change => change.path))];
    const localFiles = new Set(localPaths.map(fold)), localPairs = new Set(localPaths.map(name => fold(pair(name)))), localDirs = new Map<string, Set<string>>();
    for (const name of localPaths) for (const dir of parents(name)) localDirs.set(fold(dir), (localDirs.get(fold(dir)) || new Set<string>()).add(dir));
    const localRemovedFolders = removedFolders(local.filter(change => change.modes[1] === '000000').map(change => change.path));
    return remote.filter(name => localFiles.has(fold(name)) || localPairs.has(fold(name)) || localDirs.has(fold(name))
        || parents(name).some(dir => localFiles.has(fold(dir)) || localRemovedFolders.has(fold(dir)) || !!localDirs.get(fold(dir)) && !localDirs.get(fold(dir))!.has(dir))
        || name.endsWith('.meta') && remoteRemoved.has(name) && localDirs.has(fold(name.slice(0, -5))));
}

/** Uncommitted files on the incoming paths or their .meta pairs. */
export function dirtyIncoming(files: StatusFile[], incoming: string[], removed: string[]): string[] {
    const incomingFiles = new Set(incoming.map(fold)), incomingPairs = new Set(incoming.map(name => fold(pair(name)))), incomingDirs = new Set(incoming.flatMap(parents).map(fold));
    const incomingRemovedFolders = removedFolders(removed);
    const touched = (name: string) => incomingFiles.has(fold(name)) || incomingPairs.has(fold(name)) || incomingDirs.has(fold(name)) || parents(name).some(dir => incomingFiles.has(fold(dir)) || incomingRemovedFolders.has(fold(dir)));
    return files.filter(file => touched(file.path) || !!file.oldPath && touched(file.oldPath)).map(file => file.path);
}

/** Uncommitted edits the move sets aside in a temporary stash: the dirty incoming files with their changed asset/.meta,
 *  folder .meta and rename partners, plus every staged path (stash apply --index needs the whole index in the stash).
 *  Gitlinks, .gitmodules, conflicts and intent-to-add entries (stash refuses them) come back as blocked. */
export function stashScope(files: StatusFile[], incoming: string[], removed: string[]): { dirty: string[]; paths: string[]; blocked: string[] } {
    const dirty = dirtyIncoming(files, incoming, removed);
    if (!dirty.length) return { dirty, paths: [], blocked: [] };
    const byPath = new Map(files.map(file => [file.path, file])), included = new Set<string>();
    const pending = [...dirty, ...files.filter(file => !' ?'.includes(file.index)).map(file => file.path)];
    for (let i = 0; i < pending.length; i++) {
        const name = pending[i]!, file = byPath.get(name);
        if (included.has(name)) continue;
        included.add(name);
        const related = [pair(name), ...parents(name).map(dir => dir + '.meta')];
        if (file?.oldPath) related.push(file.oldPath, pair(file.oldPath), ...parents(file.oldPath).map(dir => dir + '.meta'));
        for (const other of related) if (byPath.has(other) || other === file?.oldPath) pending.push(other);
    }
    const unmerged = (file: StatusFile) => file.index === 'U' || file.worktree === 'U' || ['AA', 'DD'].includes(file.index + file.worktree);
    const blocked = [...included].filter(name => { const file = byPath.get(name); return name === '.gitmodules' || !!file && (!!file.submodule || unmerged(file)); });
    for (const file of files) if (file.index === ' ' && file.worktree === 'A' && !blocked.includes(file.path)) blocked.push(file.path);
    return { dirty, paths: [...included].sort(), blocked };
}

/** Issue numbers like "#3774" or "# 3774" in a subject. */
export function issueNumbers(subject: string): string[] {
    return [...new Set([...subject.matchAll(/#\s?(\d{2,})/g)].map(match => match[1]!))];
}

export class Replay {
    constructor(readonly cwd: string, private readonly runAt: GitAt, private readonly log: (text: string) => void) {}

    run(args: string[], options: GitOptions = {}): Promise<GitResult> { return this.runAt(this.cwd, args, options); }
    utf8(buffer: Buffer): string {
        const value = buffer.toString('utf8');
        if (!Buffer.from(value, 'utf8').equals(buffer)) throw new Error(t('git.commit.notUtf8'));
        return value;
    }
    async text(args: string[], allowed?: number[]): Promise<string> { return (await this.run(args, { allowed, timeout: 180000 })).stdout.toString('utf8').trimEnd(); }

    // `diff-tree -r --raw` entries with full object IDs; with --stdin they are grouped under each commit header.
    async rawDiff(args: string[], input?: string): Promise<{ commit: string; changes: RawChange[] }[]> {
        const tokens = this.utf8((await this.run(['--no-replace-objects', 'diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', '--ignore-submodules=none', ...args], { input, timeout: 180000 })).stdout).split('\0');
        const groups: { commit: string; changes: RawChange[] }[] = [];
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i]!;
            if (token.startsWith(':')) {
                const [before, after, , object, status] = token.slice(1).split(' ');
                if (!groups.length) groups.push({ commit: '', changes: [] });
                groups[groups.length - 1]!.changes.push({ path: tokens[++i]!, modes: [before!, after!], object: object!, status: status! });
            } else if (token) groups.push({ commit: token, changes: [] });
        }
        return groups;
    }
    // Raw commit objects from one cat-file --batch call.
    async commitObjects(shas: string[]): Promise<Map<string, Buffer>> {
        const out = (await this.run(['--no-replace-objects', 'cat-file', '--batch'], { input: shas.join('\n') + '\n', timeout: 180000 })).stdout, objects = new Map<string, Buffer>();
        for (let at = 0; at < out.length;) {
            const end = out.indexOf(0x0a, at), [sha, type, size] = this.utf8(out.subarray(at, end)).split(' ');
            if (end < 0 || !sha || type !== 'commit') throw new Error('无法读取提交：' + (sha || '').slice(0, 10));
            objects.set(sha, out.subarray(end + 1, end + 1 + Number(size)));
            at = end + 1 + Number(size) + 1;
        }
        return objects;
    }
    // Commits that an earlier value of the tracking ref contained were published once. If the remote no longer has them it
    // was rewritten, and replaying them would resurrect history someone removed; this holds however the ref was fetched.
    async droppedRemoteCommits(trackingRef: string, known: string, base: string, head: string, listed: string[]): Promise<string[]> {
        const reflog = await this.run(['--no-replace-objects', 'reflog', 'show', '--format=%H', trackingRef], { allowed: [0, 128] });
        const values = [...new Set([known, ...this.utf8(reflog.stdout).split('\n').filter(value => HASH.test(value))])];
        // Expired reflog entries can point at pruned objects, which rev-list would reject.
        const types = this.utf8((await this.run(['--no-replace-objects', 'cat-file', '--batch-check=%(objectname) %(objecttype)'], { input: values.join('\n') + '\n' })).stdout).split('\n');
        const previous = types.filter(line => line.endsWith(' commit')).map(line => line.slice(0, line.indexOf(' ')));
        const kept = new Set(this.utf8((await this.run(['--no-replace-objects', 'rev-list', '--stdin'], { input: [head, '^' + base, ...previous.map(value => '^' + value)].join('\n') + '\n', timeout: 180000 })).stdout).split('\n').filter(Boolean));
        return listed.filter(commit => !kept.has(commit));
    }
    // Paths the move adds must be free on disk: reset --keep treats ignored files as expendable and would replace them.
    // A tracked path the move deletes (file turning into a directory, case-only rename on macOS/Windows) is removed by
    // reset --keep before the new entries are written, so it does not occupy anything.
    async occupied(added: string[], removed: string[]): Promise<string[]> {
        const directories = new Set<string>(), occupied: string[] = [], gone = new Set(removed.map(fold));
        for (const name of added) {
            const parts = name.split('/');
            for (let i = 1; i <= parts.length; i++) {
                const prefix = parts.slice(0, i).join('/');
                if (i < parts.length && directories.has(prefix)) continue;
                // reset --keep leaves a removed submodule's checkout on disk, so files below it still occupy upstream's new paths.
                if (gone.has(fold(prefix)) && !this.utf8((await this.run(['ls-tree', '-z', 'HEAD', '--', prefix])).stdout).startsWith('160000 ')) break;
                const stat = await fs.lstat(path.join(this.cwd, prefix)).catch(e => e.code === 'ENOENT' ? null : 'unknown' as const);
                if (!stat) break;
                if (i === parts.length || stat === 'unknown' || !stat.isDirectory()) { occupied.push(name); break; }
                directories.add(prefix);
            }
        }
        return occupied;
    }
    /**
     * Splits occupied paths into the ones the move may clear by itself and the ones that still block it.
     * Git never compares an untracked file with the blob it is about to write: the same name is enough to refuse. Cocos
     * projects hit that constantly: Creator generates a .meta locally and a teammate commits theirs. Clearable are only
     * untracked regular files (exact on-disk name, not in the index) where upstream adds a regular file and either the
     * bytes are identical, or the file is a .meta (the committed one is the team's; the local copy is kept as a backup).
     */
    async clearable(added: string[], removed: string[], tip: string): Promise<{ blocked: string[]; aside: { path: string; same: boolean }[] }> {
        const occupied = await this.occupied(added, removed), blocked: string[] = [], aside: { path: string; same: boolean }[] = [];
        if (!occupied.length) return { blocked, aside };
        // Paths go on argv in chunks: thousands of generated files would exceed the command-line limit (32767 chars on Windows).
        const chunks: string[][] = [];
        for (let i = 0; i < occupied.length; i += 100) chunks.push(occupied.slice(i, i + 100));
        const tracked = new Set<string>(), incoming = new Map<string, string[]>();
        for (const chunk of chunks) {
            for (const name of this.utf8((await this.run(['ls-files', '-z', '--', ...chunk.map(literal)], { timeout: 180000 })).stdout).split('\0').filter(Boolean)) tracked.add(name);
            for (const row of this.utf8((await this.run(['--no-replace-objects', 'ls-tree', '-r', '-z', '--full-tree', tip, '--', ...chunk], { timeout: 180000 })).stdout).split('\0').filter(Boolean)) incoming.set(row.slice(row.indexOf('\t') + 1), row.slice(0, row.indexOf('\t')).split(' '));
        }
        const listings = new Map<string, Set<string>>(), plain = new Map<string, boolean>();
        const listed = async (dir: string) => listings.get(dir) || listings.set(dir, new Set(await fs.readdir(dir).catch(() => []))).get(dir)!;
        // Every folder on the way must be a real directory of this repository, spelled exactly as upstream spells it:
        // through a symlink, a case-variant folder or another repository's checkout (a submodule upstream inlined) the
        // "untracked" file may be someone else's tracked file.
        const ownFolder = async (relative: string): Promise<boolean> => {
            if (!relative || relative === '.') return true;
            if (plain.has(relative)) return plain.get(relative)!;
            const full = path.join(this.cwd, relative), stat = await fs.lstat(full).catch(() => null);
            const ok = await ownFolder(path.posix.dirname(relative)) && !!stat && stat.isDirectory() && !stat.isSymbolicLink()
                && (await listed(path.dirname(full))).has(path.basename(full)) && !(await listed(full)).has('.git');
            plain.set(relative, ok);
            return ok;
        };
        const candidates: string[] = [];
        for (const name of occupied) {
            const entry = incoming.get(name), file = path.join(this.cwd, name);
            const stat = await fs.lstat(file).catch(() => null);
            if (tracked.has(name) || /[\n\r"]/.test(name) || !entry || entry[1] !== 'blob' || !/^100(644|755)$/.test(entry[0]!) || !stat?.isFile()
                || !await ownFolder(path.posix.dirname(name)) || !(await listed(path.dirname(file))).has(path.basename(file))) blocked.push(name);
            else candidates.push(name);
        }
        if (candidates.length) {
            // "Same" means the bytes on disk are literally the blob: a clean filter or line-ending conversion can make a
            // different file hash to the same object, and the copy is deleted after the move.
            const hash = async (flags: string[]) => this.utf8((await this.run(['hash-object', ...flags, '--stdin-paths'], { input: candidates.join('\n') + '\n', timeout: 180000 })).stdout).split('\n').filter(Boolean);
            const raw = await hash(['--no-filters']), filtered = await hash([]);
            if (raw.length !== candidates.length || filtered.length !== candidates.length) return { blocked: occupied, aside: [] };
            candidates.forEach((name, i) => {
                const blob = incoming.get(name)![2];
                if (raw[i] === blob) aside.push({ path: name, same: true });
                else if (filtered[i] === blob || name.endsWith('.meta')) aside.push({ path: name, same: false });
                else blocked.push(name);
            });
        }
        return { blocked, aside };
    }
    /**
     * Runs a step that moves HEAD from head to tip (a fast-forward) with the clearable files out of its way: settled when
     * HEAD reached tip, put back when it stayed on head, left in the backup folder (and said so) when neither is certain.
     */
    async withCleared<T>(aside: { path: string; same: boolean }[], head: string, tip: string, step: () => Promise<T>): Promise<T> {
        if (!aside.length) return step();
        const cleared = await this.setAside(aside);
        let result: T;
        try { result = await step(); }
        catch (error) {
            const now = await this.text(['rev-parse', '--verify', 'HEAD']).catch(() => '');
            let note = '';
            if (now === head) {
                const left = await this.restoreAside(cleared.folder, cleared.moved);
                if (left.length) note = `\n${left.length} 个为远端新增文件让路的本地文件没能放回原处，仍在 ${cleared.folder}：${list(left)}`;
                else await fs.rm(cleared.folder, { recursive: true, force: true }).catch(() => undefined);
            } else if (now === tip) await this.settleAside(cleared.folder, aside).catch(() => undefined);
            else note = `\n无法确认分支位置：为远端新增文件让路的 ${cleared.moved.length} 个本地文件原样保留在 ${cleared.folder}：${list(cleared.moved)}`;
            // Keep the error's class: callers tell an interrupted fast-forward from a refused one.
            if (note && error instanceof Error) error.message += note;
            throw error;
        }
        // A step can succeed without moving HEAD ("Already up to date" when the local branch is ahead): the same three
        // states as on failure, never an assumed arrival.
        const now = await this.text(['rev-parse', '--verify', 'HEAD']).catch(() => '');
        if (now === tip) await this.settleAside(cleared.folder, aside);
        else if (now === head) {
            const left = await this.restoreAside(cleared.folder, cleared.moved);
            if (left.length) this.log(`分支没有移动；${left.length} 个为远端新增文件让路的本地文件没能放回原处，仍在 ${cleared.folder}：${list(left)}\n`);
            else await fs.rm(cleared.folder, { recursive: true, force: true }).catch(() => undefined);
        } else this.log(`无法确认分支位置：为远端新增文件让路的 ${cleared.moved.length} 个本地文件原样保留在 ${cleared.folder}：${list(cleared.moved)}\n`);
        return result;
    }
    /** Moves clearable files into the Git directory right before the reset; returns the folder and what went there. */
    private async setAside(aside: { path: string; same: boolean }[]): Promise<{ folder: string; moved: string[] }> {
        const base = await this.text(['rev-parse', '--git-path', 'git-desk/set-aside']);
        const folder = path.join(path.isAbsolute(base) ? base : path.join(this.cwd, base), `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${randomUUID().slice(0, 6)}`), moved: string[] = [];
        try {
            for (const item of aside) {
                const target = path.join(folder, item.path);
                await fs.mkdir(path.dirname(target), { recursive: true });
                await fs.rename(path.join(this.cwd, item.path), target);
                moved.push(item.path);
            }
        } catch (error) {
            const left = await this.restoreAside(folder, moved);
            if (!left.length) await fs.rm(folder, { recursive: true, force: true }).catch(() => undefined);
            throw new Error(`没能把占用远端新增路径的本地文件移到备份目录（${message(error)}），未移动分支；` + (left.length ? `${left.length} 个文件没能放回原处，仍在 ${folder}：${list(left)}` : '已放回原处。'));
        }
        return { folder, moved };
    }
    /** Puts set-aside files back when the branch did not move; never overwrites something that appeared meanwhile. */
    private async restoreAside(folder: string, moved: string[]): Promise<string[]> {
        const left: string[] = [];
        for (const name of moved) {
            const file = path.join(this.cwd, name);
            try { if (await fs.lstat(file).catch(() => null)) left.push(name); else { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.rename(path.join(folder, name), file); } }
            catch { left.push(name); }
        }
        return left;
    }
    // A child checkout sitting on another commit ( M on a gitlink whose directory is still there) is not an edit: reset --keep
    // only rewrites the parent's pointer and leaves the child's worktree alone. A gitlink turned into a file or deleted is.
    async withoutMovedCheckouts(files: StatusFile[]): Promise<StatusFile[]> {
        const moved = await Promise.all(files.map(async file => file.submodule === true && file.index === ' ' && file.worktree === 'M' && !!(await fs.lstat(path.join(this.cwd, file.path)).catch(() => null))?.isDirectory()));
        return files.filter((_, i) => !moved[i]);
    }
    /** Porcelain status of the worktree, with gitlinks marked. */
    async status(): Promise<{ raw: string; files: StatusFile[] }> {
        const links = new Set(this.utf8((await this.run(['ls-files', '--stage', '-z'], { timeout: 180000 })).stdout).split('\0').filter(row => row.startsWith('160000 ')).map(row => row.slice(row.indexOf('\t') + 1)));
        const raw = this.utf8((await this.run(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], { timeout: 180000 })).stdout);
        const fields = raw.split('\0'), files: StatusFile[] = [];
        for (let i = 0; i < fields.length; i++) {
            const field = fields[i];
            if (!field) continue;
            const file: StatusFile = { path: field.slice(3), index: field[0] || ' ', worktree: field[1] || ' ', submodule: links.has(field.slice(3)) };
            if ('RC'.includes(file.index) || 'RC'.includes(file.worktree)) file.oldPath = fields[++i];
            files.push(file);
        }
        return { raw, files };
    }

    // Local commits are classified by patch-id against the upstream side: '=' is already upstream and dropped, '+' is
    // replayed. Merge commits are dropped only when re-merging their parents gives exactly their tree. The replay itself
    // lays each '+' commit's raw entries over the upstream tip, so it is only offered when no '+' path clashes with a path
    // upstream changed since the merge base or a path the move would change, when every '+' commit's parent holds, on each
    // path it touches, the entry the replay has there (the upstream tip's, or the previous '+' commit's on that path), when
    // no whitespace-only '=' commit touches a path upstream changed and reverted, and when every '+' path still has, in the
    // old HEAD, the content its last '+' commit wrote (no dropped commit changed it afterwards).
    async analyze(options: AnalyzeOptions): Promise<DivergencePlan> {
        const { head, upstream, manual } = options;
        const base = await this.text(['--no-replace-objects', 'merge-base', head, upstream], [0, 1]);
        if (!base) throw new Error('本地分支与远端分支没有共同历史。' + manual);
        const rows = (await this.text(['--no-replace-objects', 'rev-list', '--right-only', '--cherry-mark', '--topo-order', '--reverse', '--parents', `${upstream}...${head}`])).split('\n').filter(Boolean);
        if (rows.length > 200) throw new Error(`本地未推送提交有 ${rows.length} 个（上限 200）。${manual}`);
        const plan: DivergencePlan = { head, upstream, base, commits: [], equivalent: [], merges: [], localPaths: [], localLinks: [], incoming: [], added: [], removed: [], incomingLinks: [], stash: [] };
        // One log call: encoding (non-UTF-8 is refused), author, date and subject.
        const info = new Map(rows.length ? this.utf8((await this.run(['--no-replace-objects', 'log', '--no-walk=unsorted', '--stdin', '--date=short', '--format=%H%x00%e%x00%an%x00%ad%x00%s'], { input: rows.map(row => row.slice(1).split(' ')[0]).join('\n') + '\n', timeout: 180000 })).stdout)
            .split('\n').filter(Boolean).map(line => line.split('\0')).map(([sha, encoding, author, date, subject]) => [sha!, { encoding: encoding || '', author: author || '', date: date || '', subject: subject || '' }]) : []);
        // patch-id ignores whitespace and hunk position, so '=' alone does not prove the content is upstream. A '=' commit
        // is dropped only when an upstream-side commit wrote exactly the same entries (paths, new modes and object IDs);
        // otherwise it is treated as truly local and goes through the overlap checks below.
        const marked = rows.filter(row => row[0] === '=' && row.slice(1).split(' ').length === 2).map(row => row.slice(1).split(' ')[0]!);
        const signature = (changes: RawChange[]) => changes.map(change => `${change.path}\0${change.modes[1]}\0${change.modes[1] === '000000' ? '' : change.object}`).sort().join('\0\0');
        const exact = new Set<string>(), partnerEntries = new Map<string, Set<string>>();
        if (marked.length) {
            const partners = (await this.text(['--no-replace-objects', 'rev-list', '--left-only', '--cherry-mark', '--no-merges', `${upstream}...${head}`])).split('\n').filter(row => row[0] === '=').map(row => row.slice(1));
            const upstreamGroups = partners.length ? await this.rawDiff(['--stdin'], partners.join('\n') + '\n') : [];
            const known = new Set(upstreamGroups.map(group => signature(group.changes)));
            for (const group of upstreamGroups) for (const change of group.changes) (partnerEntries.get(change.path) || partnerEntries.set(change.path, new Set()).get(change.path)!).add(change.modes[1] === '000000' ? '' : `${change.modes[1]} ${change.object}`);
            for (const group of await this.rawDiff(['--stdin'], marked.join('\n') + '\n')) if (known.has(signature(group.changes))) exact.add(group.commit);
        }
        const mismatched = new Set<string>();
        const parentsOf = new Map<string, string[]>();
        for (const row of rows) {
            const [sha, ...parentList] = row.slice(1).split(' ');
            const meta = info.get(sha!);
            if (!sha || !meta) throw new Error('无法读取本地提交信息。');
            const commit: ReplayCommit = { sha, parent: parentList[0] || '', subject: meta.subject, author: meta.author, date: meta.date };
            parentsOf.set(sha, parentList);
            if (parentList.length > 1) plan.merges.push(commit);
            else if (row[0] === '=' && exact.has(sha)) plan.equivalent.push(commit);
            else {
                if (row[0] === '=') mismatched.add(sha);
                if (meta.encoding && !/^utf-?8$/i.test(meta.encoding)) throw new Error(`本地提交 ${sha.slice(0, 10)} 使用非 UTF-8 提交信息编码，不能安全重放。${manual}`);
                plan.commits.push(commit);
            }
        }
        if (mismatched.size) this.log(`${mismatched.size} 个提交与远端提交补丁相同（忽略空白/位置），但写出的文件内容不同，按本地独有提交处理：${[...mismatched].map(sha => sha.slice(0, 10)).join('、')}\n`);
        const label = (commit: ReplayCommit) => `${commit.sha.slice(0, 10)} ${commit.subject}（${commit.author}，${commit.date}）${mismatched.has(commit.sha) ? '［补丁与远端提交等价但内容不同（空白、缩进或位置），未跳过］' : ''}`;
        if (plan.merges.length) {
            const own: string[] = []; let unsupported = false;
            for (const merge of plan.merges) {
                const mergeParents = parentsOf.get(merge.sha)!;
                if (mergeParents.length !== 2) { own.push(label(merge) + `：有 ${mergeParents.length} 个父提交`); continue; }
                const remerged = await this.run(['--no-replace-objects', 'merge-tree', '--write-tree', '--no-messages', mergeParents[0]!, mergeParents[1]!], { allowed: [0, 1, 128, 129], timeout: 180000 });
                if (remerged.code === 0) {
                    const tree = this.utf8(remerged.stdout).split('\n')[0]!.trim();
                    if (tree !== await this.text(['--no-replace-objects', 'rev-parse', '--verify', merge.sha + '^{tree}'])) own.push(label(merge));
                } else if (remerged.code === 1) own.push(label(merge) + '：合并时解决过冲突');
                else if (/unrelated histories/i.test(remerged.stderr)) own.push(label(merge) + '：合并了没有共同历史的分支');
                else unsupported = true;
            }
            if (own.length) throw new DivergenceStop(`本地未推送提交中的合并提交含有自身改动（与重新合并两侧父提交的结果不同），不能安全丢弃：${list(own, 5)}。${manual}`, own.join('\n'));
            if (unsupported && plan.commits.length) throw new Error(`当前 Git 无法核对本地合并提交是否含自身改动（需要 Git 2.38+ 的 merge-tree --write-tree），本地还有独有提交时不自动处理。${manual}`);
        }
        // 多笔本地提交可能已经在远端合成一笔；必须比较最终树条目，不能凭标题去重。
        if (plan.commits.length) {
            const names = [...new Set((await this.rawDiff(['--stdin'], plan.commits.map(commit => commit.sha).join('\n') + '\n')).flatMap(group => group.changes.map(change => change.path)))];
            if (names.length) {
                // Compare literal entries, independent of diff drivers, whitespace or ignoreSubmodules configuration.
                const readEntries = (revision: string) => this.run(['--no-replace-objects', 'ls-tree', '-r', '-z', '--full-tree', revision, '--', ...names], { timeout: 180000 });
                const [mine, theirs] = await Promise.all([readEntries(head), readEntries(upstream)]);
                if (mine.stdout.equals(theirs.stdout)) {
                    plan.equivalent.push(...plan.commits);
                    plan.commits = [];
                }
            }
        }
        const localGroups = plan.commits.length ? await this.rawDiff(['--stdin'], plan.commits.map(commit => commit.sha).join('\n') + '\n') : [];
        const changesOf = new Map(localGroups.map(group => [group.commit, group.changes]));
        const local = plan.commits.flatMap(commit => changesOf.get(commit.sha) || []);
        plan.localLinks = [...new Set(local.filter(change => change.modes.includes('160000')).map(change => change.path))];
        if (plan.localLinks.length && !options.includePointers) throw new Error(options.pointers(plan.localLinks));
        plan.localPaths = [...new Set(local.map(change => change.path))].sort();
        const sinceBase = (await this.rawDiff([base, upstream])).flatMap(group => group.changes);
        const localSet = new Set(plan.localPaths);
        const moving = (await this.rawDiff([head, upstream])).flatMap(group => group.changes).filter(change => !localSet.has(change.path));
        plan.incoming = moving.map(change => change.path).sort();
        plan.added = moving.filter(change => change.status === 'A').map(change => change.path).sort();
        plan.removed = moving.filter(change => change.status === 'D').map(change => change.path).sort();
        plan.incomingLinks = moving.filter(change => change.modes.includes('160000')).map(change => change.path);
        const hint = options.worktreeHint || '';
        if (plan.incoming.length > 5000) throw new Error(`远端更新涉及 ${plan.incoming.length} 个文件（上限 5000）。${manual}${hint}`);
        if (plan.commits.length) {
            const remote = [...new Set([...sinceBase.map(change => change.path), ...plan.incoming])].sort();
            const remoteRemoved = new Set([...sinceBase, ...moving].filter(change => change.status === 'D').map(change => change.path));
            // The replay writes whole entries over the upstream tip, so every '+' commit must find, in its parent, exactly
            // the entry the replay will have at that point: the upstream tip's entry before the first '+' commit on a path,
            // then the entry the previous '+' commit on that path wrote. The net base→upstream diff misses upstream history
            // that changed a path and reverted it while a dropped local commit (equivalent, or brought in by a dropped merge)
            // kept the change, before or between '+' commits: replaying over it would undo the revert.
            const entriesAt = async (tree: string, names: string[]) => !tree || !names.length ? new Map<string, string>() : new Map(this.utf8((await this.run(['--no-replace-objects', 'ls-tree', '-r', '-z', '--full-tree', tree, '--', ...names], { timeout: 180000 })).stdout).split('\0').filter(Boolean)
                .map(row => { const [mode, , object] = row.slice(0, row.indexOf('\t')).split(' '); return [row.slice(row.indexOf('\t') + 1), `${mode} ${object}`] as const; }));
            const tipBefore = await entriesAt(upstream, plan.localPaths), stale = new Map<string, string[]>(), expected = new Map(plan.localPaths.map(name => [name, tipBefore.get(name) || '']));
            for (const commit of plan.commits) {
                const changes = changesOf.get(commit.sha) || [], names = [...new Set(changes.map(change => change.path))];
                if (!names.length) continue;
                const before = await entriesAt(commit.parent, names), differ = names.filter(name => (before.get(name) || '') !== expected.get(name));
                if (differ.length) stale.set(commit.sha, differ);
                for (const change of changes) expected.set(change.path, change.modes[1] === '000000' ? '' : `${change.modes[1]} ${change.object}`);
            }
            // A '=' commit kept because its entries differ from its upstream partner (whitespace only, say) is replayed. When
            // the partner's paths no longer differ from the merge base, upstream changed them and changed them back (a revert):
            // the replay would bring the reverted change back, which a rebase would drop as already upstream.
            const changedSinceBase = new Set(sinceBase.map(change => fold(change.path))), reverted = new Map<string, string[]>();
            for (const sha of mismatched) {
                const names = [...new Set((changesOf.get(sha) || []).map(change => change.path))].filter(name => partnerEntries.has(name) && !changedSinceBase.has(fold(name)));
                if (names.length) reverted.set(sha, names);
            }
            for (const [sha, names] of reverted) stale.set(sha, [...new Set([...(stale.get(sha) || []), ...names])]);
            const staleAll = [...stale.values()].flat();
            // A path every '+' commit found exactly as the replay will have it (the upstream tip's entry first) applies like a
            // rebase without conflict, even though upstream touched it: typically upstream already holds a skipped equivalent
            // commit's version of the file. Asset/.meta pairs, case variants and directories still count as overlaps.
            const settled = new Set(plan.localPaths.filter(name => !staleAll.includes(name)));
            const unsettled = remote.filter(name => !settled.has(name));
            const clashOf = (commit: ReplayCommit) => [...new Set([...overlappingPaths(changesOf.get(commit.sha) || [], unsettled, remoteRemoved), ...(stale.get(commit.sha) || [])])];
            const all = [...new Set([...overlappingPaths(local, unsettled, remoteRemoved), ...staleAll])].sort();
            if (all.length) {
                const upstreamLog = (await this.text(['--no-replace-objects', 'log', '--max-count=500', '--date=short', '--format=%H%x00%s%x00%an%x00%ad', `${head}..${upstream}`])).split('\n').filter(Boolean).map(line => line.split('\0'));
                const report: string[] = [];
                for (const commit of plan.commits) {
                    const clash = clashOf(commit), changed = stale.get(commit.sha) || [];
                    if (!clash.length) continue;
                    report.push(`- ${label(commit)}`, `  与远端改动重叠：${list(clash, 10)}`);
                    const undone = reverted.get(commit.sha) || [], before = changed.filter(name => !undone.includes(name));
                    if (before.length) report.push(`  重放前的内容与远端最新或前一个重放提交写出的内容不同（远端曾改动后又撤回，或被跳过的提交改过）：${list(before, 10)}`);
                    if (undone.length) report.push(`  远端等价提交改过这些文件、之后又被撤回或改回，重放会带回已撤回的改动：${list(undone, 10)}`);
                    const numbers = issueNumbers(commit.subject);
                    const same = upstreamLog.filter(([, subject]) => subject === commit.subject || numbers.some(number => issueNumbers(subject || '').includes(number)));
                    for (const [sha, subject, author, date] of same.slice(0, 3)) report.push(`  提示：远端 ${sha!.slice(0, 10)}「${subject}」（${author}，${date}）${subject === commit.subject ? '说明相同' : '是同一问题单 #' + numbers.find(number => issueNumbers(subject || '').includes(number))}，本地提交可能已被远端版本取代。`);
                }
                const skipped = plan.equivalent.length ? `已识别 ${plan.equivalent.length} 个与远端等价的提交（可跳过）；` : '';
                const stop = (reason: string, contentConflict = false): never => { throw new DivergenceStop(`本地提交与远端新提交修改了相同文件：${list(all, 10)}（路径不区分大小写比较，资源与其 .meta 视为同一资源）。${reason}。${manual}\n${skipped}以下本地独有提交与远端改动重叠：\n${report.join('\n')}`, report.join('\n'), contentConflict); };
                // 已撤回或已跳过的提交不能借三方合并重新带回；资源配对、大小写和目录冲突仍阻止。
                if (reverted.size || all.some(name => !localSet.has(name) || !sinceBase.some(change => change.path === name))
                    || all.some(name => partnerEntries.has(name))) stop('无法证明重放不会带回已撤回的内容');
                try { plan.replayTrees = await this.previewThreeWay(plan); }
                catch (error) { stop(message(error), error instanceof ReplayContentConflict); }
                plan.mergedPaths = all;
            }
            // The replay writes each path's last '+' content; a dropped merge or equivalent commit that changed it afterwards would be lost.
            const last = new Map<string, string>();
            for (const commit of plan.commits) for (const change of changesOf.get(commit.sha) || []) last.set(change.path, change.modes[1] === '000000' ? '' : `${change.modes[1]} ${change.object}`);
            const current = new Map(this.utf8((await this.run(['--no-replace-objects', 'ls-tree', '-r', '-z', '--full-tree', head, '--', ...plan.localPaths], { timeout: 180000 })).stdout).split('\0').filter(Boolean)
                .map(row => { const [mode, , object] = row.slice(0, row.indexOf('\t')).split(' '); return [row.slice(row.indexOf('\t') + 1), `${mode} ${object}`] as const; }));
            const later = plan.localPaths.filter(name => (current.get(name) || '') !== last.get(name));
            if (later.length) throw new DivergenceStop(`本地独有提交之后，合并提交或已在远端的等价提交又修改了这些文件：${list(later, 10)}；只重放独有提交会丢失这些改动。${manual}`, later.join('\n'));
        }
        if (plan.replayTrees?.length) {
            const moving = (await this.rawDiff([head, plan.replayTrees[plan.replayTrees.length - 1]!.tree])).flatMap(group => group.changes);
            plan.incoming = moving.map(change => change.path).sort();
            plan.added = moving.filter(change => change.status === 'A').map(change => change.path).sort();
            plan.removed = moving.filter(change => change.status === 'D').map(change => change.path).sort();
            plan.incomingLinks = moving.filter(change => change.modes.includes('160000')).map(change => change.path);
            if (plan.incoming.length > 5000) throw new Error(`远端更新涉及 ${plan.incoming.length} 个文件（上限 5000）。${manual}`);
        }
        // Net guard for everything dropped: each path the local side changed since the merge base and no replayed commit
        // writes must, in the old HEAD, hold either the upstream tip's entry or an entry an upstream-side equivalent commit
        // wrote (upstream changed it again afterwards). Anything else would vanish with the move.
        const netLocal = (await this.rawDiff([base, head])).flatMap(group => group.changes).filter(change => !localSet.has(change.path));
        if (netLocal.length) {
            const names = netLocal.map(change => change.path);
            const tipEntries = new Map(this.utf8((await this.run(['--no-replace-objects', 'ls-tree', '-r', '-z', '--full-tree', upstream, '--', ...names], { timeout: 180000 })).stdout).split('\0').filter(Boolean)
                .map(row => { const [mode, , object] = row.slice(0, row.indexOf('\t')).split(' '); return [row.slice(row.indexOf('\t') + 1), `${mode} ${object}`] as const; }));
            const lost = netLocal.filter(change => {
                const mine = change.modes[1] === '000000' ? '' : `${change.modes[1]} ${change.object}`;
                return mine !== (tipEntries.get(change.path) || '') && !partnerEntries.get(change.path)?.has(mine);
            }).map(change => change.path);
            if (lost.length) throw new DivergenceStop(`跳过等价提交或合并提交后，这些文件的本地内容在远端找不到：${list(lost, 10)}；自动处理会丢失这些改动。${manual}`, lost.join('\n'));
        }
        // Uncommitted edits on incoming paths are set aside in a temporary stash around the move (see move()).
        // Untracked files the move clears by itself (identical copies, local .meta) must not go into the stash: re-applying
        // them over the files upstream just added would conflict.
        const clear = await this.clearable(plan.added, plan.removed, upstream), cleared = new Set(clear.aside.map(item => item.path));
        const scope = stashScope(options.files.filter(file => !(file.index === '?' && cleared.has(file.path))), plan.incoming, plan.removed);
        if (scope.blocked.length) throw new Error(`远端更新的文件（含资源的 .meta 配对）在工作区或暂存区有未提交改动：${list(scope.dirty)}；需要临时保存这些改动，但 ${list(scope.blocked)} 是子模块路径、.gitmodules、未解决的冲突或 git add -N 记录，Stash 不能安全保存。请先提交、暂存到 Stash 或自行整理后再操作。${hint}`);
        plan.stash = scope.paths;
        const occupied = clear.blocked;
        if (occupied.length) throw new Error(`远端新增的文件在本地磁盘上已有内容不同的同名文件或目录（可能被 .gitignore 忽略，或仅大小写不同）：${list(occupied)}；请先移走或备份后再操作，插件不会覆盖它们。${hint}`);
        if (plan.commits.length && await this.signingRequired()) {
            if (options.signing !== 'sign') throw new Error(`已配置 commit.gpgsign=true；重放提交无法重新签名。${manual}`);
            plan.sign = true;
        }
        return plan;
    }

    private async previewThreeWay(plan: DivergencePlan): Promise<ReplayTree[]> {
        const policies = [...await this.rawDiff([plan.base, plan.head]), ...await this.rawDiff([plan.base, plan.upstream])];
        if (policies.some(group => group.changes.some(change => path.posix.basename(change.path) === '.gitattributes'))) throw new Error('两侧修改了合并属性配置，需先核对配置');
        const objects = await this.commitObjects(plan.commits.map(commit => commit.sha));
        const steps: ReplayTree[] = [];
        let tip = plan.upstream;
        for (const commit of plan.commits) {
            const changes = (await this.rawDiff([commit.parent, commit.sha])).flatMap(group => group.changes);
            const names = changes.map(change => change.path);
            if (!names.length) { steps.push({ sha: commit.sha, tree: await this.text(['rev-parse', tip + '^{tree}']) }); continue; }
            const entries = async (revision: string): Promise<Map<string, { mode: string; object: string }>> => {
                const raw = await this.run(['--no-replace-objects', 'ls-tree', '-r', '-z', '--full-tree', revision, '--', ...names]);
                return new Map(this.utf8(raw.stdout).split('\0').filter(Boolean).map(row => {
                    const [mode, , object] = row.slice(0, row.indexOf('\t')).split(' ');
                    return [row.slice(row.indexOf('\t') + 1), { mode: mode!, object: object! }];
                }));
            };
            const [base, current, mine] = await Promise.all([entries(commit.parent), entries(tip), entries(commit.sha)]);
            const same = (a: { mode: string; object: string } | undefined, b: { mode: string; object: string } | undefined) => a?.mode === b?.mode && a?.object === b?.object;
            const shared = names.filter(name => !same(base.get(name), current.get(name)) && !same(current.get(name), mine.get(name)));
            for (const name of shared) {
                if (/\.(?:prefab|scene|fire|meta)$/i.test(name)) throw new Error(`资源 ${name} 不自动进行文本合并`);
                for (const table of [base, current, mine]) {
                    const entry = table.get(name);
                    if (!entry || entry.mode !== '100644' && entry.mode !== '100755') throw new Error(`路径 ${name} 存在删除、重命名或类型变化，需处理后继续线性同步`);
                    const size = Number(await this.text(['cat-file', '-s', entry.object]));
                    if (!Number.isSafeInteger(size) || size > 1024 * 1024) throw new Error(`文件 ${name} 超过三方文本合并的 1 MiB 上限`);
                    const blob = (await this.run(['cat-file', 'blob', entry.object])).stdout;
                    if (blob.includes(0) || blob.subarray(0, 100).toString('utf8').startsWith('version https://git-lfs.github.com/spec/v1')
                        || !Buffer.from(blob.toString('utf8'), 'utf8').equals(blob)) throw new Error(`文件 ${name} 为二进制、LFS 或非 UTF-8 内容，需人工核对`);
                }
            }
            if (shared.length) for (const revision of [commit.parent, tip, commit.sha]) {
                const attributes = this.utf8((await this.run(['check-attr', `--source=${revision}`, '-z', '--stdin', 'merge'], { input: shared.join('\0') + '\0' })).stdout).split('\0');
                if (attributes.length !== shared.length * 3 + 1) throw new Error('无法完整核对文件的合并驱动');
                for (let i = 2; i < attributes.length - 1; i += 3) if (!['unspecified', 'set', 'text'].includes(attributes[i]!)) throw new Error(`文件 ${attributes[i - 2]} 配置了自定义或非文本合并驱动，不自动重放`);
            }
            // 只借用三方算法计算树；正式结果由 commit-tree -p 一个父提交生成。
            const result = await this.run(['--no-replace-objects', '-c', 'merge.renames=false', '-c', 'merge.renormalize=false', '-c', 'merge.default=text', 'merge-tree', '--write-tree', '--no-messages', `--merge-base=${commit.parent}`, tip, commit.sha], { allowed: [0, 1, 128, 129], timeout: 180000 });
            if (result.code === 1) throw new ReplayContentConflict(`提交 ${commit.sha.slice(0, 10)} 普通文本三方预演发现内容冲突，本地分支未改动`);
            if (result.code !== 0) throw new Error(`提交 ${commit.sha.slice(0, 10)} 三方预演未通过（内容冲突或 Git 不支持，需 Git 2.43+），本地分支未改动`);
            const tree = this.utf8(result.stdout).split('\n')[0]!.trim();
            if (!HASH.test(tree) || await this.text(['cat-file', '-t', tree]) !== 'tree') throw new Error('三方预演未返回有效结果树');
            const changed = (await this.rawDiff([tip, tree])).flatMap(group => group.changes.map(change => change.path));
            if (changed.some(name => !names.includes(name))) throw new Error('三方预演修改了当前提交范围之外的文件');
            const raw = objects.get(commit.sha), author = raw && /^author (.*) <([^>]*)> (\d+ [+-]\d{4})$/m.exec(this.utf8(raw.subarray(0, raw.indexOf('\n\n'))));
            if (!raw || !author) throw new Error('无法读取原提交作者');
            tip = this.utf8((await this.run(['--no-replace-objects', 'commit-tree', '--no-gpg-sign', tree, '-p', tip], {
                input: raw.subarray(raw.indexOf('\n\n') + 2), env: { GIT_AUTHOR_NAME: author[1]!, GIT_AUTHOR_EMAIL: author[2]!, GIT_AUTHOR_DATE: author[3]! },
            })).stdout).trim();
            steps.push({ sha: commit.sha, tree });
        }
        return steps;
    }

    // Each commit uses either raw tree entries or a preflighted three-way result, read into a throwaway index.
    // No patches or apply; non-overlapping binary assets have no blob-read limit. The worktree and real index stay untouched.
    async signingRequired(): Promise<boolean> { return await this.text(['config', '--bool', '--get', 'commit.gpgsign'], [0, 1]) === 'true'; }

    async replay(plan: Pick<DivergencePlan, 'head' | 'upstream' | 'commits' | 'localPaths' | 'replayTrees' | 'sign'>): Promise<{ tip: string; replayed: [string, string][] }> {
        if (!plan.commits.length) return { tip: plan.upstream, replayed: [] };
        const temporaryRoot = dataPaths.replayTemp(resolveDataRoot().root);
        await fs.mkdir(temporaryRoot, { recursive: true });
        const temp = await fs.mkdtemp(path.join(temporaryRoot, 'sync-'));
        let tip = plan.upstream;
        const replayed: [string, string][] = [];
        try {
            const indexFile = path.join(temp, 'index');
            const plumbing = (args: string[], options: { input?: string | Buffer; env?: Record<string, string> } = {}) => this.run(['--no-replace-objects', ...args], { ...options, indexFile, timeout: 180000 });
            const field = (raw: Buffer, name: string) => new RegExp(`^${name} (.*) <([^>]*)> (\\d+ [+-]\\d{4})$`, 'm').exec(this.utf8(raw.subarray(0, raw.indexOf('\n\n'))));
            const zero = '0'.repeat(plan.head.length), shas = plan.commits.map(commit => commit.sha);
            const objects = await this.commitObjects(shas);
            const changes = new Map((await this.rawDiff(['--stdin'], shas.join('\n') + '\n')).map(group => [group.commit, group.changes]));
            await plumbing(['read-tree', tip]);
            for (const [i, commit] of plan.commits.entries()) {
                const raw = objects.get(commit.sha), author = raw && field(raw, 'author');
                if (!raw || !author) throw new Error('无法读取提交作者：' + commit.sha);
                // Removals first, so a path that turns from file to directory (or back) never meets its old entry.
                const preview = plan.replayTrees?.[i];
                if (plan.replayTrees && (!preview || preview.sha !== commit.sha)) throw new Error('三方重放计划与提交顺序不符。');
                const entries = preview ? [] : changes.get(commit.sha) || [];
                if (preview) await plumbing(['read-tree', preview.tree]);
                const removed = entries.filter(change => change.modes[1] === '000000').map(change => `0 ${zero}\t${change.path}\0`);
                const written = entries.filter(change => change.modes[1] !== '000000').map(change => `${change.modes[1]} ${change.object}\t${change.path}\0`);
                if (removed.length) await plumbing(['update-index', '-z', '--index-info'], { input: removed.join('') });
                if (written.length) await plumbing(['update-index', '-z', '--index-info'], { input: written.join('') });
                const tree = this.utf8((await plumbing(['write-tree'])).stdout).trim();
                const body = raw.subarray(raw.indexOf('\n\n') + 2);
                let created;
                try { created = await plumbing(['commit-tree', plan.sign ? '-S' : '--no-gpg-sign', tree, '-p', tip], { input: body, env: { GIT_AUTHOR_NAME: author[1]!, GIT_AUTHOR_EMAIL: author[2]!, GIT_AUTHOR_DATE: author[3]! } }); }
                catch (error) {
                    if (!plan.sign) throw error;
                    throw new Error(`用你配置的签名密钥重新签名提交 ${commit.sha.slice(0, 10)} 失败：${message(error)}\n请先确认签名密钥可用（例如在终端里 git commit -S 能成功），或在终端／Fork 里用 git pull --rebase 同步（会按你的签名设置重新签名），再回来推送。`);
                }
                tip = this.utf8(created.stdout).trim();
                replayed.push([commit.sha, tip]);
                this.log(`重放 ${i + 1}/${plan.commits.length}：${commit.sha.slice(0, 10)} → ${tip.slice(0, 10)} ${this.utf8(body).split('\n')[0]}\n`);
            }
            // Verify against the preflighted tree, or independently overlay the final local entries onto upstream.
            await plumbing(['read-tree', plan.replayTrees?.[plan.replayTrees.length - 1]?.tree || plan.upstream]);
            const entries = !plan.localPaths.length ? [] : this.utf8((await plumbing(['ls-tree', '-r', '-z', '--full-tree', plan.head, '--', ...plan.localPaths])).stdout).split('\0').filter(Boolean);
            const present = new Map(entries.map(entry => [entry.slice(entry.indexOf('\t') + 1), entry.slice(0, entry.indexOf('\t')).split(' ')]));
            const removed = plan.replayTrees ? [] : plan.localPaths.filter(name => !present.has(name)).map(name => `0 ${zero}\t${name}\0`);
            const added = plan.replayTrees ? [] : [...present].map(([name, [mode, , object]]) => `${mode} ${object}\t${name}\0`);
            if (removed.length) await plumbing(['update-index', '-z', '--index-info'], { input: removed.join('') });
            if (added.length) await plumbing(['update-index', '-z', '--index-info'], { input: added.join('') });
            const expected = this.utf8((await plumbing(['write-tree'])).stdout).trim();
            const actual = await this.text(['--no-replace-objects', 'rev-parse', '--verify', tip + '^{tree}']);
            if (expected !== actual) throw new Error('重放结果与“远端最新 + 本地改动”不一致，已停止；本地分支未改动。');
            this.log(plan.replayTrees ? '已核对重放结果与三方预演结果树一致，全部为单父提交。\n' : '已核对重放结果：本地改动的文件与原 HEAD 一致，其余文件与远端最新一致。\n');
        } catch (error) {
            throw new Error(message(error) + '\n重放只写入了新的 Git 对象；本地分支、暂存区和工作区均未改动。');
        } finally { await fs.rm(temp, { recursive: true, force: true }); }
        return { tip, replayed };
    }

    // Same stash semantics as the Python fast-forward: the planned paths (dirty incoming files, related .meta, every staged
    // path) go into one stash with their index, literal pathspecs, no submodule recursion. Paths absent from both index and
    // disk (staged deletions, rename sources) are not valid stash pathspecs: the stash still records them through the
    // whole index, and they are restored from HEAD afterwards so `apply --index` finds them. Returns the stash object ID.
    async stashAside(paths: string[], files: StatusFile[], label: string): Promise<string> {
        const scope = new Set(paths), again = '未移动分支；请重新预览。';
        const outside = files.filter(file => !' ?'.includes(file.index) && !scope.has(file.path) || file.index === ' ' && file.worktree === 'A').map(file => file.path);
        if (outside.length) throw new Error(`预览后暂存区有新的改动（${list(outside)}），临时保存范围已不完整，${again}`);
        const indexed = new Set(this.utf8((await this.run(['ls-files', '-z'], { timeout: 180000 })).stdout).split('\0').filter(Boolean));
        const gone: string[] = [];
        for (const name of paths) if (!indexed.has(name) && !await fs.lstat(path.join(this.cwd, name)).then(() => true, () => false)) gone.push(name);
        const specs = paths.filter(name => !gone.includes(name)), untracked = files.some(file => file.index === '?' && scope.has(file.path));
        const before = await this.text(['rev-parse', '--verify', '--quiet', 'refs/stash'], [0, 1]), prior = (await this.status()).raw;
        // A half-done push can leave index entries the stash never recorded, so "same as before" is checked, not assumed.
        const back = async (saved: string) => {
            const note = await this.putBack(saved, label);
            return /临时 Stash \S+ 已保留/.test(note) || (await this.status()).raw === prior ? note
                : '\n已恢复临时保存的本地改动内容并删除临时 Stash，但暂存状态与操作前不完全一致，请用 git status 核对后重新暂存。';
        };
        let pushed = '';
        try {
            await this.run(['--no-literal-pathspecs', '-c', 'submodule.recurse=false', 'stash', 'push', '--no-keep-index', '--message', label,
                ...(specs.length ? [...(untracked ? ['--include-untracked'] : []), '--pathspec-from-file=-', '--pathspec-file-nul'] : ['--staged'])],
                { input: specs.length ? specs.map(name => ':(top,literal)' + name + '\0').join('') : undefined, timeout: 180000, log: true });
        } catch (error) { pushed = message(error); }
        const saved = await this.text(['rev-parse', '--verify', '--quiet', 'refs/stash'], [0, 1]);
        if (!saved || saved === before) throw new Error(`无法为远端更新的文件创建临时 Stash${pushed ? '（' + pushed + '）' : ''}；${again}`);
        // git stores the stash before it cleans the paths: a failure after that leaves a stash and a half-cleaned worktree.
        if (pushed) throw new Error(`临时保存本地改动未完成（${pushed}），未移动分支。` + await back(saved));
        this.log(`已把 ${paths.length} 个本地改动文件临时保存到 Stash ${saved.slice(0, 10)}（${label}）：${list(paths)}\n`);
        try {
            if (gone.length) await this.run(['-c', 'submodule.recurse=false', 'restore', '--source=HEAD', '--staged', '--worktree', '--', ...gone], { timeout: 180000 });
            const left = (await this.status()).files.filter(file => scope.has(file.path) || !!file.oldPath && scope.has(file.oldPath)).map(file => file.path);
            if (left.length) throw new Error(`临时保存后这些文件仍有改动：${list(left)}`);
        } catch (error) {
            throw new Error(`临时保存本地改动未完成（${message(error)}），未移动分支。` + await back(saved));
        }
        return saved;
    }

    /** Re-applies a temporary stash with its index and drops it only after a clean apply. */
    async unstash(saved: string): Promise<{ ok: boolean; conflicts: string[]; error: string }> {
        let error = '';
        try { await this.run(['-c', 'submodule.recurse=false', 'stash', 'apply', '--index', saved], { timeout: 180000, log: true }); }
        catch (e) { error = message(e); }
        const conflicts = [...new Set(this.utf8((await this.run(['ls-files', '--unmerged', '-z'])).stdout).split('\0').filter(Boolean).map(row => row.slice(row.indexOf('\t') + 1)))];
        if (error || conflicts.length) return { ok: false, conflicts, error };
        try {
            // Drop by object ID: stash@{n} shifts when another stash is pushed meanwhile, so a wrongly dropped entry is put back.
            const ref = this.utf8((await this.run(['stash', 'list', '--format=%gd%x00%H'])).stdout).split('\n').map(row => row.split('\0')).find(([, oid]) => oid === saved)?.[0];
            if (!ref) throw new Error('stash 列表中找不到它');
            const dropped = /\(([a-f0-9]{40,64})\)/.exec(this.utf8((await this.run(['stash', 'drop', ref])).stdout))?.[1];
            if (dropped && dropped !== saved) {
                await this.run(['stash', 'store', '--message', await this.text(['log', '-1', '--format=%s', dropped]), dropped]);
                throw new Error(`删除时 stash 列表发生变化，误删的 ${dropped.slice(0, 10)} 已放回`);
            }
        } catch (e) { this.log(`本地改动已恢复，但临时 Stash ${saved} 未能自动删除（${message(e)}）；核对 git status 与 git stash list 后可手动删除。\n`); }
        return { ok: true, conflicts: [], error: '' };
    }

    // Before the branch moved: the worktree must end exactly as it was, so a failed apply keeps the stash.
    private async putBack(saved: string, label: string): Promise<string> {
        const result = await this.unstash(saved);
        if (result.ok) return '\n已恢复临时保存的本地改动并删除临时 Stash，工作区与操作前一致。';
        return `\n恢复临时保存的本地改动失败（${result.conflicts.length ? '冲突：' + list(result.conflicts) : result.error}）；临时 Stash ${saved} 已保留（“${label}”），你的原始改动都在其中，请用 git stash list 核对后手动恢复，不要删除。`;
    }

    // Moves the branch onto the new tip; returns the backup ref. Nothing moves unless every re-check passes.
    async move(options: MoveOptions): Promise<MoveResult> {
        const files = await options.recheck();
        const clear = await this.clearable(options.added, options.removed, options.tip);
        if (clear.blocked.length) throw new Error(`远端新增的文件在本地磁盘上已有内容不同的同名文件或目录：${list(clear.blocked)}；未移动分支，请移走或备份后${options.again}。`);
        const aside = options.stash || [], now = new Date(), pad = (n: number) => String(n).padStart(2, '0');
        const label = `Git Desk 临时保存（同步前）${options.branch} ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
        const saved = aside.length ? await this.stashAside(aside, files, label) : '';
        let cleared = { folder: '', moved: [] as string[] };
        try {
            if (clear.aside.length) cleared = await this.setAside(clear.aside);
            const result = await this.moveSaved(options, files, saved, label, aside.length);
            await this.settleAside(cleared.folder, clear.aside);
            return result;
        }
        catch (error) {
            // The branch stayed where it was: the files this move set aside go back first, then the stashed edits.
            let text = message(error);
            if (cleared.moved.length) {
                // Three states, never guessed: back on the old commit the files return; on the new tip the copies are
                // settled; anywhere else (or unreadable) nothing is deleted and the message says where the files are.
                const now = await this.text(['rev-parse', '--verify', 'HEAD']).catch(() => '');
                if (now === options.head) {
                    const left = await this.restoreAside(cleared.folder, cleared.moved);
                    if (left.length) text += `\n${left.length} 个为远端新增文件让路的本地文件没能放回原处，仍在 ${cleared.folder}：${list(left)}`;
                    else await fs.rm(cleared.folder, { recursive: true, force: true }).catch(() => undefined);
                } else if (now === options.tip) await this.settleAside(cleared.folder, clear.aside).catch(() => undefined);
                else text += `\n无法确认分支位置：为远端新增文件让路的 ${cleared.moved.length} 个本地文件原样保留在 ${cleared.folder}：${list(cleared.moved)}`;
            }
            if (error instanceof StashRestoreStop) throw error;
            if (!saved || /临时 Stash \S+ 已保留/.test(text)) { if (text === message(error)) throw error; throw new Error(text); }
            throw new Error(text + await this.putBack(saved, label));
        }
    }
    /** After the branch moved: identical copies are redundant and removed; differing .meta backups stay and are reported. */
    private async settleAside(folder: string, aside: { path: string; same: boolean }[]): Promise<void> {
        if (!folder || !aside.length) return;
        const kept = aside.filter(item => !item.same).map(item => item.path), same = aside.length - kept.length;
        for (const item of aside) if (item.same) await fs.rm(path.join(folder, item.path), { force: true }).catch(() => undefined);
        if (!kept.length) await fs.rm(folder, { recursive: true, force: true }).catch(() => undefined);
        if (same) this.log(`远端新增的 ${same} 个文件在本地已有内容相同的未跟踪副本，已直接采用远端版本。\n`);
        if (kept.length) this.log(`远端新增的 ${kept.length} 个文件在本地已有字节不同的未跟踪副本（.meta 通常只是 uuid 不同；其余是换行或过滤器转换后才相同）：已采用远端提交的版本，本地原文件备份在 ${folder}：${list(kept)}\n`);
    }

    private async moveSaved(options: MoveOptions, files: StatusFile[], saved: string, label: string, count: number): Promise<MoveResult> {
        // reset --keep unstages unrelated staged edits and drops intent-to-add marks; their paths are identical in old HEAD
        // and the new tip, so restore them afterwards.
        const staged = new Set(this.utf8((await this.run(['diff', '--cached', '--no-renames', '--name-only', '-z', '--ignore-submodules=none', 'HEAD'])).stdout).split('\0').filter(Boolean));
        const stagedRows = staged.size ? this.utf8((await this.run(['ls-files', '--stage', '-z'])).stdout).split('\0').filter(row => row && staged.has(row.slice(row.indexOf('\t') + 1))) : [];
        const stagedRemovals = [...staged].filter(name => !stagedRows.some(row => row.slice(row.indexOf('\t') + 1) === name));
        const intentToAdd = files.filter(file => file.index === ' ' && file.worktree === 'A').map(file => file.path);
        // A random suffix keeps two runs in the same second from colliding on the create-only update-ref.
        const backup = `refs/git-desk/backup/${options.branch}-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${randomUUID().slice(0, 6)}`;
        await this.run(['check-ref-format', backup]);
        await this.run(['update-ref', '--create-reflog', '-m', options.reason, backup, options.head, '0'.repeat(options.head.length)]);
        this.log(`已创建备份引用 ${backup} → ${options.head.slice(0, 10)}\n`);
        let reset: GitResult | undefined, failure = '';
        try { reset = await this.run(['-c', 'submodule.recurse=false', 'reset', '--keep', options.tip], { allowed: [0, 1, 128], timeout: 180000, log: true }); }
        catch (error) { failure = message(error); }
        const moved = await this.text(['rev-parse', '--verify', 'HEAD']);
        if (reset?.code !== 0 || moved !== options.tip) {
            const reason = `移动分支失败（reset --keep）：${failure || reset?.stderr.trim() || '结果不符'}\n`;
            if (moved !== options.head) throw new Error(reason + `请检查当前 HEAD ${moved.slice(0, 10)}；原提交备份在 ${backup}。` + (saved ? `本地改动的临时 Stash ${saved} 已保留（“${label}”），未自动恢复。` : ''));
            // "not uptodate" / "would be overwritten": git checked the worktree first and wrote nothing.
            throw new Error(reason + await this.undo(options, backup, /not uptodate|would be overwritten/i.test(failure + (reset?.stderr || ''))));
        }
        this.log(`本地分支 ${options.branch} 已移动到 ${options.tip.slice(0, 10)}（原 HEAD 备份在 ${backup}）。\n`);
        if (staged.size || intentToAdd.length) {
            try {
                if (stagedRemovals.length) await this.run(['update-index', '-z', '--index-info'], { input: stagedRemovals.map(name => `0 ${'0'.repeat(options.tip.length)}\t${name}\0`).join('') });
                if (stagedRows.length) await this.run(['update-index', '-z', '--index-info'], { input: stagedRows.map(row => row + '\0').join('') });
                if (intentToAdd.length) await this.run(['add', '--intent-to-add', '--force', '--', ...intentToAdd]);
                this.log(`已恢复 ${staged.size + intentToAdd.length} 个与本次同步无关的暂存区记录。\n`);
            } catch (error) { throw new StashRestoreStop(`恢复原暂存状态失败，未推送：${message(error)}。原提交备份 ${backup}${saved ? `，临时 Stash ${saved} 已保留` : ''}；请核对后继续。`, backup, options.tip, saved || undefined); }
        }
        if (saved) {
            const result = await this.unstash(saved);
            if (!result.ok) throw new StashRestoreStop(`本地分支 ${options.branch} 已移动到 ${options.tip.slice(0, 10)}（原 HEAD 备份在 ${backup}），但恢复临时保存的本地改动时`
                + (result.conflicts.length ? `有冲突：${list(result.conflicts)}；冲突标记和未合并状态保留在工作区，请解决后核对暂存区。${scriptConflictHint(result.conflicts)}` : `失败（${result.error}），未写入这些改动。`)
                + `临时 Stash ${saved} 已保留（stash list 中的“${label}”），你的原始改动完整保存在其中，确认恢复完整前不要删除；不会自动重试。`, backup, options.tip, saved || undefined);
            this.log(`已临时保存并恢复 ${count} 个本地改动文件，临时 Stash 已删除。\n`);
        }
        return { backup, restored: count };
    }

    // reset --keep writes files before it moves the index and HEAD, so a failure (LFS download, a locked file, a timeout)
    // can leave upstream content on disk under an unmoved HEAD. A save landing between the re-check and the reset makes
    // git refuse before writing anything, so only content that matches the tip's entry (or a tracked file the reset
    // removed) counts as reset output; anything else is the user's and stays put. Only a verified clean result drops the backup.
    async undo(options: MoveOptions, backup: string, refused: boolean): Promise<string> {
        const incoming = new Set(options.incoming), added = options.added, addedSet = new Set(added), tip = options.tip;
        const stat = (name: string) => fs.lstat(path.join(this.cwd, name)).catch(() => null);
        const residue = async () => {
            const tracked = this.utf8((await this.run(['diff', '--no-renames', '--name-only', '-z', 'HEAD'], { timeout: 180000 })).stdout).split('\0').filter(name => incoming.has(name) && !addedSet.has(name));
            const created: string[] = [];
            for (const name of added) if (await stat(name)) created.push(name);
            return { tracked, created };
        };
        let left = await residue();
        const foreign = new Set<string>(), restore: string[] = [], remove: string[] = [];
        if (refused) for (const name of [...left.tracked, ...left.created]) foreign.add(name);
        else if (left.tracked.length || left.created.length) {
            const candidates = [...left.tracked, ...left.created];
            const entries = new Map(this.utf8((await this.run(['--no-replace-objects', 'ls-tree', '-r', '-z', '--full-tree', tip, '--', ...candidates])).stdout).split('\0').filter(Boolean)
                .map(row => [row.slice(row.indexOf('\t') + 1), row.slice(0, row.indexOf('\t')).split(' ')] as const));
            const files: string[] = [], hashes = new Map<string, string>();
            for (const name of candidates) {
                const entry = entries.get(name), disk = await stat(name);
                if (!disk) { if (!addedSet.has(name)) restore.push(name); continue; }
                if (!entry) { foreign.add(name); continue; }
                if (disk.isSymbolicLink() && entry[0] === '120000') hashes.set(name, this.utf8((await this.run(['hash-object', '--stdin'], { input: await fs.readlink(path.join(this.cwd, name)) })).stdout).trim());
                else if (disk.isFile() && entry[0]!.startsWith('100') && !name.includes('\n')) files.push(name);
                else foreign.add(name);
            }
            if (files.length) this.utf8((await this.run(['hash-object', '--stdin-paths'], { input: files.join('\n') + '\n', timeout: 180000 })).stdout).trim().split('\n').forEach((oid, i) => hashes.set(files[i]!, oid));
            for (const [name, oid] of hashes) {
                if (oid !== entries.get(name)![2]) foreign.add(name);
                else (addedSet.has(name) ? remove : restore).push(name);
            }
            if (restore.length || remove.length) {
                this.log(`reset 中途失败，工作区有 ${restore.length + remove.length} 个与远端版本一致的文件，按原 HEAD 恢复…\n`);
                try {
                    if (restore.length) await this.run(['-c', 'submodule.recurse=false', 'checkout', 'HEAD', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: restore.map(name => name + '\0').join(''), timeout: 180000, log: true });
                    for (const name of remove) await fs.rm(path.join(this.cwd, name), { force: true });
                } catch (error) { this.log('恢复失败：' + message(error) + '\n'); }
                left = await residue();
            }
        }
        const rest = [...left.tracked, ...left.created], own = rest.filter(name => !foreign.has(name)), theirs = rest.filter(name => foreign.has(name));
        if (!rest.length) {
            await this.run(['update-ref', '-d', backup, options.head], { allowed: [0, 1, 128] });
            return (restore.length || remove.length ? '已把 reset 写出的远端文件恢复为原 HEAD 版本并删除其新增文件；' : '') + '已核对本地分支未移动、远端改动的路径与原 HEAD 一致，已移除备份引用。';
        }
        const lines = [`本地分支和暂存区未移动，但远端改动的路径上仍有与原 HEAD 不同的内容，不能视为原样；备份引用 ${backup} 已保留。`];
        if (theirs.length) lines.push(`操作期间出现的本地改动或新文件（不是 reset 写出的，插件未动它们）：${list(theirs)}。请保留或自行整理后${options.again}。`);
        if (own.length) lines.push(`reset 写出的远端内容未能恢复：${list(own)}。请用 git restore --source=HEAD --worktree -- <路径> 恢复已跟踪文件、删除远端新增的文件后再${options.again}，不要把这些内容提交。`);
        return lines.join('\n');
    }

    // Keeps the newest backups of this branch; older ones only pin superseded commits. Never fails the caller.
    async pruneBackups(branch: string): Promise<void> {
        try {
            const pattern = new RegExp(`^refs/git-desk/backup/${branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d{14}(?:-[0-9a-f]+)?$`);
            const refs = (await this.text(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/git-desk/backup/'])).split('\n').filter(Boolean)
                .map(line => line.split(' ')).filter(([ref]) => pattern.test(ref!)).sort(([a], [b]) => a! < b! ? 1 : a! > b! ? -1 : 0);
            for (const [ref, object] of refs.slice(SYNC_BACKUPS)) await this.run(['update-ref', '-d', ref!, object!]);
            if (refs.length > SYNC_BACKUPS) this.log(`已删除 ${refs.length - SYNC_BACKUPS} 个较旧的备份引用，保留最近 ${SYNC_BACKUPS} 个。\n`);
        } catch (error) { this.log('清理旧备份引用失败（不影响结果）：' + message(error) + '\n'); }
    }
}
