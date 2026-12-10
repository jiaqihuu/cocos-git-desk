import { promises as fs } from 'fs';
import path from 'path';

/** Above this many separate folders a single refresh of db://assets is cheaper and simpler. */
export const REFRESH_FOLDER_LIMIT = 40;

/**
 * asset-db URLs to refresh after Git wrote `files` (project-relative). Each changed file is refreshed through its
 * folder, which also covers added and deleted files and their .meta; a folder that no longer exists is replaced by
 * its nearest existing parent. Nested folders collapse into the outer one. Files outside assets/ are not imported by
 * asset-db and need no refresh. An empty list means nothing under assets/ changed.
 */
export async function refreshTargets(project: string, files: string[], limit = REFRESH_FOLDER_LIMIT): Promise<string[]> {
    const assets = path.resolve(project, 'assets');
    const inside = (target: string) => { const relative = path.relative(assets, target); return !relative.startsWith('..') && !path.isAbsolute(relative); };
    const folders = new Set<string>();
    for (const file of files) {
        const target = path.resolve(project, file);
        if (target === assets || !inside(target)) continue;
        let folder = path.dirname(target);
        while (folder !== assets && !(await fs.stat(folder).then(stat => stat.isDirectory(), () => false))) folder = path.dirname(folder);
        folders.add(folder);
    }
    if (folders.has(assets)) return ['db://assets'];
    const kept: string[] = [];
    for (const folder of [...folders].sort((a, b) => a.length - b.length)) {
        if (!kept.some(outer => { const relative = path.relative(outer, folder); return !relative.startsWith('..') && !path.isAbsolute(relative); })) kept.push(folder);
    }
    if (kept.length > limit) return ['db://assets'];
    return kept.map(folder => 'db://assets/' + path.relative(assets, folder).split(path.sep).join('/'));
}
