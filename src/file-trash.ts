import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** At most this many changed files go to the trash in one confirmation. */
export const TRASH_LIMIT = 200;
const LISTED = 12;

export interface TrashTarget {
    /** Repository-relative path as the change list shows it. */
    file: string;
    absolute: string;
    directory: boolean;
    /** The asset's .meta, moved together with it so Creator does not keep an orphan. */
    meta?: boolean;
}
export interface TrashResult {
    cancelled: boolean;
    trashed: string[];
    failed: { file: string; reason: string }[];
    note?: string;
}
export interface TrashShell {
    trashItem?(file: string): Promise<void>;
    moveItemToTrash?(file: string): boolean;
}

function inside(root: string, file: string): boolean {
    const relative = path.relative(root, file);
    return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
const missing = (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; };

/**
 * Checks each changed file before anything is moved: it must still be on disk inside the repository (a symlinked parent
 * may not lead out of it) and be a file, a directory or a symlink. An asset under the project's assets/ takes its .meta
 * along unless that .meta is already in the list.
 */
export async function trashTargets(project: string, root: string, files: readonly { file: string; absolute: string }[]): Promise<TrashTarget[]> {
    if (!files.length) throw new Error('没有选择要删除的文件。');
    if (files.length > TRASH_LIMIT) throw new Error(`一次最多删除 ${TRASH_LIMIT} 个文件，请分批操作。`);
    const realRoot = await fs.realpath(root), assets = await fs.realpath(path.join(path.resolve(project), 'assets')).catch(() => '');
    const targets: TrashTarget[] = [], seen = new Set<string>();
    for (const { file, absolute } of files) {
        if (!path.isAbsolute(absolute) || !inside(path.resolve(root), path.resolve(absolute))) throw new Error(`${file} 不在当前仓库内。`);
        const parent = await fs.realpath(path.dirname(absolute)).catch(missing);
        if (!parent) throw new Error(`${file} 在磁盘上已不存在，请刷新后再看。`);
        if (parent !== realRoot && !inside(realRoot, parent)) throw new Error(`${file} 通过符号链接指向仓库之外，没有删除。`);
        const item = path.join(parent, path.basename(absolute));
        const stat = await fs.lstat(item).catch(missing);
        if (!stat) throw new Error(`${file} 在磁盘上已不存在，请刷新后再看。`);
        if (!stat.isFile() && !stat.isDirectory() && !stat.isSymbolicLink()) throw new Error(`${file} 不是普通文件或文件夹，没有删除。`);
        if (seen.has(item)) continue;
        seen.add(item);
        targets.push({ file, absolute: item, directory: stat.isDirectory() });
    }
    for (const target of [...targets]) {
        if (!assets || target.file.endsWith('.meta') || !inside(assets, target.absolute)) continue;
        const meta = target.absolute + '.meta';
        if (seen.has(meta) || !(await fs.lstat(meta).then(stat => stat.isFile(), () => false))) continue;
        seen.add(meta);
        targets.push({ file: target.file.replace(/\/+$/, '') + '.meta', absolute: meta, directory: false, meta: true });
    }
    return targets;
}

export function trashQuestion(targets: readonly TrashTarget[]): string {
    const main = targets.filter(target => !target.meta);
    return main.length === 1 ? `把 ${main[0]!.file} 移到回收站？` : `把这 ${main.length} 项移到回收站？`;
}

/** Dialog body: every path (up to a limit), the .meta files that go along, and how each kind can be brought back. */
export function trashDetail(targets: readonly TrashTarget[]): string {
    const main = targets.filter(target => !target.meta), metas = targets.filter(target => target.meta);
    const lines = main.slice(0, LISTED).map(target => target.file + (target.directory ? '（文件夹）' : ''));
    if (main.length > LISTED) lines.push(`…共 ${main.length} 项`);
    if (metas.length) lines.push('', `同时移走对应的 .meta：${metas.length === 1 ? metas[0]!.file : metas.length + ' 个'}`);
    lines.push('', '会移到系统回收站，可从回收站还原。', '已跟踪的文件之后在变更列表里显示为“删除”，提交前仍可用“丢弃未暂存”恢复；未跟踪的文件只能从回收站找回。');
    return lines.join('\n');
}

/**
 * Moves each target to the system trash, never deleting outright: when the trash refuses an item it stays on disk and
 * is reported. Items already moved stay moved.
 */
export async function trashFiles(targets: readonly TrashTarget[], shell: TrashShell): Promise<TrashResult> {
    const result: TrashResult = { cancelled: false, trashed: [], failed: [] };
    for (const target of targets) {
        try {
            if (typeof shell.trashItem === 'function') await shell.trashItem(target.absolute);
            else if (typeof shell.moveItemToTrash === 'function') { if (!shell.moveItemToTrash(target.absolute)) throw new Error('系统回收站拒绝了这一项'); }
            else throw new Error('当前 Creator 不支持移到回收站');
            result.trashed.push(target.absolute);
        } catch (error) {
            result.failed.push({ file: target.file, reason: error instanceof Error ? error.message : String(error) });
        }
    }
    return result;
}

/** One line for the panel after the move; empty when everything went to the trash. */
export function trashFailureText(result: TrashResult): string {
    if (!result.failed.length) return '';
    const first = result.failed[0]!;
    const more = result.failed.length > 1 ? `等 ${result.failed.length} 项` : '';
    return `${first.file}${more} 没能移到回收站（${first.reason}），文件仍在原处，没有删除。可用“在文件夹中打开”手动删除。`;
}
