import { t } from './i18n';
import { promises as fs } from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { ProjectUpdatePreview, previewProjectUpdate } from './project-update';
import type { RepositoryUpdate } from './types';

export type ForkToolAction = 'forkResetPreferred' | 'forkSmartGit' | 'forkResetDev';
export type ProjectGit = (cwd: string, args: string[], allowed?: number[], options?: { indexFile?: string }) => Promise<{ stdout: Buffer }>;
interface Target {
    id: string; path: string; branch: string; head: string; revision: string; state: string;
    local: boolean; remote?: string; clean: string[]; affected: string[];
}
export interface ForkToolPreview {
    action: ForkToolAction; root: string; branch: string; remote?: string;
    scope: ProjectUpdatePreview; targets: Target[]; skipped: { id: string; detail: string }[];
}
export const forkToolNames: Record<ForkToolAction, string> = {
    forkResetPreferred: t('panel.html.fork-reset-preferred'),
    forkSmartGit: t('panel.html.fork-smart-git'),
    forkResetDev: t('panel.html.fork-reset-dev'),
};
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const text = async (git: ProjectGit, cwd: string, args: string[], allowed?: number[], options?: { indexFile?: string }) => (await git(cwd, args, allowed, options)).stdout.toString('utf8').trim();
const list = (value: Buffer) => { const decoded = value.toString('utf8'); if (!Buffer.from(decoded, 'utf8').equals(value)) throw new Error(t('misc.fork.pathNotUtf8')); return decoded.split('\0').filter(Boolean); };
const overlaps = (a: string, b: string) => { a = a.replace(/\/$/, ''); b = b.replace(/\/$/, ''); return a === b || a.startsWith(b + '/') || b.startsWith(a + '/'); };

async function state(git: ProjectGit, cwd: string): Promise<string> {
    const digest = createHash('sha256');
    for (const args of [
        ['rev-parse', 'HEAD'], ['symbolic-ref', '--quiet', '--short', 'HEAD'],
        ['ls-files', '--stage', '-z'], ['ls-files', '-v', '-z'],
        ['config', '--null', '--list', '--show-origin'], ['worktree', 'list', '--porcelain', '-z'],
        ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/stash'],
        ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'],
        ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
    ]) { const value = (await git(cwd, args, [0, 1])).stdout; digest.update(String(value.length)); digest.update(value); }
    return digest.digest('hex');
}

async function checkRepository(git: ProjectGit, cwd: string, branch: string): Promise<void> {
    if (await text(git, cwd, ['rev-parse', '--is-inside-work-tree']) !== 'true') throw new Error(t('misc.fork.bareUnsupported'));
    if ((await git(cwd, ['ls-files', '-u', '-z'])).stdout.length) throw new Error(t('misc.fork.unresolvedConflicts'));
    for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_LOG', 'info/grafts']) {
        const location = await text(git, cwd, ['rev-parse', '--git-path', marker]);
        try { await fs.lstat(path.resolve(cwd, location)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
        throw new Error('仓库有进行中的 Git 操作：' + marker);
    }
    if ((await git(cwd, ['for-each-ref', '--format=%(refname)', 'refs/replace'])).stdout.length) throw new Error(t('misc.fork.replaceRefs'));
    const flags = list((await git(cwd, ['ls-files', '-v', '-z'])).stdout);
    if (flags.some(row => /^[a-zS] /u.test(row))) throw new Error(t('misc.fork.sparseFlags'));
    const sparse = await text(git, cwd, ['config', '--bool', 'core.sparseCheckout'], [0, 1]);
    if (sparse === 'true') throw new Error(t('misc.fork.sparseUnsupported'));
    const common = await fs.realpath(path.resolve(cwd, await text(git, cwd, ['rev-parse', '--git-common-dir'])));
    const gitDir = await fs.realpath(await text(git, cwd, ['rev-parse', '--absolute-git-dir']));
    const records = list((await git(cwd, ['worktree', 'list', '--porcelain', '-z'])).stdout);
    let location = '';
    for (const record of records) {
        if (record.startsWith('worktree ')) location = record.slice(9);
        if (record === 'branch refs/heads/' + branch && path.resolve(location) !== cwd && !(path.resolve(location) === common && gitDir === common)) throw new Error(t('misc.fork.branchInOtherWorktree'));
    }
}

async function checkPaths(git: ProjectGit, target: Target, action: ForkToolAction): Promise<void> {
    const currentLayout = (await git(target.path, ['show', 'HEAD:.gitmodules'], [0, 128])).stdout;
    const nextLayout = (await git(target.path, ['show', target.revision + ':.gitmodules'], [0, 128])).stdout;
    if (hash(currentLayout) !== hash(nextLayout)) throw new Error(t('misc.fork.gitmodulesChanged'));
    const gitlinkPaths = async (revision: string) => list((await git(target.path, ['ls-tree', '-r', '-z', revision])).stdout)
        .filter(row => row.startsWith('160000 ')).map(row => row.slice(row.indexOf('\t') + 1));
    if (JSON.stringify(await gitlinkPaths('HEAD')) !== JSON.stringify(await gitlinkPaths(target.revision))) throw new Error(t('misc.fork.submoduleLayoutChanged'));
    const tree = list((await git(target.path, ['ls-tree', '-r', '--name-only', '-z', target.revision])).stdout);
    const untracked = list((await git(target.path, ['ls-files', '--others', '--exclude-standard', '--directory', '-z'])).stdout);
    const ignored = list((await git(target.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])).stdout);
    const protectedPaths = [...ignored];
    async function hasNestedRepository(folder: string): Promise<boolean> {
        let visited = 0;
        async function visit(directory: string): Promise<boolean> {
            if (++visited > 10000) throw new Error(t('misc.fork.untrackedTooLarge'));
            const entries = await fs.readdir(directory, { withFileTypes: true });
            if (entries.some(entry => entry.name === '.git')) return true;
            for (const entry of entries) if (entry.isDirectory() && await visit(path.join(directory, entry.name))) return true;
            return false;
        }
        return visit(folder);
    }
    for (const name of untracked) {
        if (action !== 'forkResetDev') { protectedPaths.push(name); continue; }
        if (name.endsWith('/')) {
            const folder = path.resolve(target.path, name);
            const root = await text(git, folder, ['rev-parse', '--show-toplevel'], [0, 128]);
            if ((root && path.resolve(root) === folder) || (tree.some(file => overlaps(name, file)) && await hasNestedRepository(folder))) protectedPaths.push(name);
        }
    }
    if (protectedPaths.some(name => tree.some(file => overlaps(name, file)))) throw new Error(t('misc.fork.wouldOverwrite'));
    // reset --hard can remove an untracked directory that blocks a tracked file.
    const checkedParents = new Set<string>();
    for (const file of tree) {
        let parent = path.dirname(path.resolve(target.path, file));
        while (parent !== target.path) {
            if (checkedParents.has(parent)) break; checkedParents.add(parent);
            try { if ((await fs.lstat(parent)).isSymbolicLink()) throw new Error('目标路径经过符号链接，已停止：' + file); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            const next = path.dirname(parent); if (next === parent) throw new Error(t('misc.fork.pathOutsideRepo')); parent = next;
        }
    }
    const changes: string[] = [];
    for (const args of [
        ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', 'HEAD', target.revision],
        ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', 'HEAD'],
        ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', 'HEAD'],
    ]) changes.push(...list((await git(target.path, args)).stdout));
    target.affected = [...new Set(changes)];
    target.clean = action === 'forkResetDev' ? untracked.filter(name => !protectedPaths.includes(name)) : [];
}

export async function previewForkTool(root: string, cache: string, action: ForkToolAction, options: { branch: string; remote?: string }, git: ProjectGit): Promise<ForkToolPreview> {
    if (!options.branch || options.branch.startsWith('-') || options.branch.length > 250) throw new Error(t('misc.fork.chooseBranch'));
    await git(root, ['check-ref-format', '--branch', options.branch]);
    if (options.remote && (options.remote.startsWith('-') || /[\s\0]/u.test(options.remote))) throw new Error(t('misc.fork.invalidRemote'));
    const scope = await previewProjectUpdate(root, cache), targets: Target[] = [], skipped: ForkToolPreview['skipped'] = [];
    for (const entry of scope.entries) {
        if (entry.detail || !entry.state) { skipped.push({ id: entry.id, detail: entry.detail || t('misc.fork.repoUnreadable') }); continue; }
        const cwd = path.resolve(root, entry.id);
        if (path.relative(root, cwd).split(path.sep).includes('..') || await fs.realpath(cwd) !== cwd) throw new Error(t('misc.fork.invalidSubmodulePath'));
        try { await checkRepository(git, cwd, options.branch); }
        catch (error) { throw new Error(entry.id + '：' + (error instanceof Error ? error.message : String(error))); }
        if (action === 'forkSmartGit' && list((await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'])).stdout).some(row => !row.startsWith('?? '))) throw new Error(entry.id + ' 有本地改动，请先提交或保存到 Stash。');
        const localRef = 'refs/heads/' + options.branch;
        const localTip = await text(git, cwd, ['rev-parse', '--verify', '--quiet', localRef + '^{commit}'], [0, 1]);
        let remote: string | undefined, revision = localTip;
        if (action !== 'forkSmartGit' || !localTip) {
            const remotes = (await text(git, cwd, ['remote'])).split('\n').filter(Boolean);
            remote = options.remote || (remotes.length === 1 ? remotes[0] : undefined);
            if (!remote || !remotes.includes(remote)) throw new Error(entry.id + ' 请明确选择该仓库存在的远端。');
            revision = await text(git, cwd, ['rev-parse', '--verify', '--quiet', 'refs/remotes/' + remote + '/' + options.branch + '^{commit}'], [0, 1]);
            if (!revision) throw new Error(entry.id + ' 缺少目标远端分支缓存；先获取后重新预览。');
        }
        const target: Target = { id: entry.id, path: cwd, branch: options.branch, head: await text(git, cwd, ['rev-parse', 'HEAD']), revision, remote, local: !!localTip, state: await state(git, cwd), clean: [], affected: [] };
        await checkPaths(git, target, action); targets.push(target);
    }
    if (!targets.length) throw new Error(t('misc.fork.noRepositories'));
    if (JSON.stringify(scope) !== JSON.stringify(await previewProjectUpdate(root, cache))) throw new Error(t('misc.fork.projectChangedWhileReading'));
    return { action, root, branch: options.branch, remote: options.remote, scope, targets, skipped };
}

// 强制同步（forkResetPreferred / forkResetDev）会覆盖本地分支的独有提交、暂存区、已跟踪改动，forkResetDev 还清理未跟踪文件。
// 写入前把它们都存成 refs/git-desk/backup/fork-<时间>-<随机>/<仓库>/ 下的引用，不动工作区和真实暂存区：
// head＝原 HEAD；branch＝被覆盖的本地目标分支（与 HEAD 不同时）；worktree＝以原 HEAD 为父的提交，树是当时磁盘上的已跟踪文件
// （含未暂存和已暂存的改动），forkResetDev 另含要清理的未跟踪文件（不含忽略文件）。恢复：git checkout <引用> -- <路径>。
export const FORK_BACKUP_PREFIX = 'refs/git-desk/backup/fork-';
const FORK_BACKUP_KEEP = 5;
export function forkBackupStamp(now = new Date()): string { return now.toISOString().replace(/\D/g, '').slice(0, 14) + '-' + randomUUID().slice(0, 6); }
async function backupTarget(git: ProjectGit, cache: string, target: Target, action: ForkToolAction, stamp: string): Promise<string[]> {
    let base = FORK_BACKUP_PREFIX + stamp + '/' + (target.id === '.' ? 'root' : target.id);
    // 子模块路径不能直接做引用名时（少见的字符），改用路径摘要。
    try { await git(target.path, ['check-ref-format', base + '/head']); } catch { base = FORK_BACKUP_PREFIX + stamp + '/repo-' + hash(target.id).slice(0, 12); }
    const refs: string[] = [];
    const keep = async (name: string, oid: string) => { await git(target.path, ['update-ref', '-m', 'Git Desk 强制同步前备份', base + '/' + name, oid, '']); refs.push(base + '/' + name); };
    const snapshot = async (tree: string, what: string) => text(git, target.path, ['-c', 'user.name=Git Desk', '-c', 'user.email=git-desk@localhost', 'commit-tree', '--no-gpg-sign',
        '-p', head, '-m', 'Git Desk 强制同步前备份：' + target.id + ' 的' + what, tree]);
    const head = await text(git, target.path, ['rev-parse', '--verify', 'HEAD^{commit}']);
    const headTree = await text(git, target.path, ['rev-parse', '--verify', 'HEAD^{tree}']);
    await keep('head', head);
    const branchTip = await text(git, target.path, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + target.branch + '^{commit}'], [0, 1]);
    if (branchTip && branchTip !== head) await keep('branch', branchTip);
    // 暂存区（执行前已确认没有未解决冲突）。
    const indexTree = await text(git, target.path, ['write-tree']);
    if (indexTree !== headTree) await keep('index', await snapshot(indexTree, t('panel.fileCompare.targetIndex')));
    // 磁盘内容：用临时索引，真实暂存区和工作区都不动。
    await fs.mkdir(cache, { recursive: true });
    const indexFile = path.join(cache, 'fork-backup-' + randomUUID() + '.index');
    try {
        // 从真实暂存区的副本开始，已暂存的新文件也在里面；再收进磁盘上的已跟踪改动。
        try { await fs.copyFile(path.resolve(target.path, await text(git, target.path, ['rev-parse', '--git-path', 'index'])), indexFile); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await git(target.path, ['read-tree', 'HEAD'], undefined, { indexFile }); }
        await git(target.path, ['--literal-pathspecs', '-c', 'core.safecrlf=false', 'add', '-u', '--', '.'], undefined, { indexFile });
        // forkResetDev 要清理的未跟踪文件（预览列出的，已排除忽略文件和受保护路径）一起存进去。
        const untracked = action === 'forkResetDev' ? target.clean : [];
        for (let i = 0; i < untracked.length; i += 200) {
            await git(target.path, ['--literal-pathspecs', '-c', 'core.safecrlf=false', 'add', '--', ...untracked.slice(i, i + 200)], undefined, { indexFile });
        }
        const tree = await text(git, target.path, ['write-tree'], undefined, { indexFile });
        if (tree !== headTree) await keep('worktree', await snapshot(tree, action === 'forkResetDev' ? '工作区（已跟踪文件和要清理的未跟踪文件）' : '工作区（已跟踪文件）'));
    } finally { await fs.rm(indexFile, { force: true }); await fs.rm(indexFile + '.lock', { force: true }); }
    return refs;
}
// 每个仓库只留最近 FORK_BACKUP_KEEP 次强制同步的备份。
async function pruneForkBackups(git: ProjectGit, cwd: string): Promise<void> {
    const refs = (await text(git, cwd, ['for-each-ref', '--format=%(refname)', 'refs/git-desk/backup/'])).split('\n').filter(ref => ref.startsWith(FORK_BACKUP_PREFIX));
    const stamps = [...new Set(refs.map(ref => ref.slice(FORK_BACKUP_PREFIX.length).split('/')[0]!))].filter(stamp => /^\d{14}-[0-9a-f]{6}$/.test(stamp)).sort().reverse();
    for (const stamp of stamps.slice(FORK_BACKUP_KEEP)) for (const ref of refs.filter(ref => ref.startsWith(FORK_BACKUP_PREFIX + stamp + '/'))) await git(cwd, ['update-ref', '-d', ref]);
}

export async function executeForkTool(preview: ForkToolPreview, cache: string, log: (text: string) => void, git: ProjectGit, progress: (row: RepositoryUpdate) => void): Promise<void> {
    if (JSON.stringify(preview.scope) !== JSON.stringify(await previewProjectUpdate(preview.root, cache))) throw new Error(t('misc.fork.stateChanged'));
    const assertContentUnchanged = async (target: Target) => {
        const expected = preview.scope.entries.find(entry => entry.id === target.id)?.state;
        const current = await previewProjectUpdate(target.path, cache);
        if (!expected || current.entries[0]?.state !== expected) throw new Error(target.id + ' 文件内容已变化，请重新预览。');
    };
    for (const target of preview.targets) {
        await assertContentUnchanged(target);
        await checkRepository(git, target.path, target.branch);
        if (await state(git, target.path) !== target.state) throw new Error(target.id + ' 的本地状态或 worktree 占用已变化。');
        await checkPaths(git, target, preview.action);
        if (target.remote) {
            log('获取并核对：' + target.id + ' · ' + target.remote + '/' + target.branch + '\n');
            await git(target.path, ['fetch', '--no-tags', '--recurse-submodules=no', '--', target.remote, 'refs/heads/' + target.branch + ':refs/remotes/' + target.remote + '/' + target.branch]);
            const actual = await text(git, target.path, ['rev-parse', '--verify', 'refs/remotes/' + target.remote + '/' + target.branch + '^{commit}']);
            if (actual !== target.revision) throw new Error(target.id + ' 远端目标已变化；尚未改工作文件，请重新预览。');
        }
    }
    const stamp = forkBackupStamp();
    for (const target of preview.targets) {
        try {
            await assertContentUnchanged(target);
            await checkRepository(git, target.path, target.branch);
            if (await state(git, target.path) !== target.state) throw new Error(t('misc.fork.localChanged'));
            await checkPaths(git, target, preview.action);
            if (preview.action !== 'forkSmartGit') {
                progress({ id: target.id, status: 'running', phase: '备份', branch: target.branch, detail: '' });
                const refs = await backupTarget(git, cache, target, preview.action, stamp);
                log('已备份 ' + target.id + '：' + refs.join('、') + '（恢复：git checkout <引用> -- <路径>）\n');
            }
            progress({ id: target.id, status: 'running', phase: t('misc.fork.phaseRunning'), branch: target.branch, detail: '' });
            const prefix = ['-c', 'submodule.recurse=false'];
            if (preview.action === 'forkSmartGit') {
                await git(target.path, [...prefix, 'checkout', '--no-overwrite-ignore', ...(target.local ? [target.branch] : ['--no-track', '-b', target.branch, target.revision])]);
            } else {
                if (preview.action === 'forkResetDev') await git(target.path, [...prefix, 'clean', '-fd']);
                await git(target.path, [...prefix, 'checkout', '--force', '--no-overwrite-ignore', '-B', target.branch, target.revision]);
                await git(target.path, [...prefix, 'reset', '--hard', target.revision]);
            }
            const head = await text(git, target.path, ['rev-parse', 'HEAD']);
            const branch = await text(git, target.path, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
            if (head !== target.revision || branch !== target.branch) throw new Error(t('misc.fork.writeMismatch'));
            if (preview.action !== 'forkSmartGit') {
                try { await pruneForkBackups(git, target.path); } catch (error) { log('清理旧备份失败（不影响本次结果）：' + (error instanceof Error ? error.message : String(error)) + '\n'); }
            }
            progress({ id: target.id, status: 'success', phase: t('panel.update.titleDone'), branch, head, detail: forkToolNames[preview.action] + (preview.action === 'forkSmartGit' ? '' : '；备份在 ' + FORK_BACKUP_PREFIX + stamp + '/') });
        } catch (error) {
            progress({ id: target.id, status: 'failed', phase: t('panel.status.unfinished'), branch: target.branch, detail: error instanceof Error ? error.message : String(error) });
            throw error;
        }
    }
}
