import { t } from './i18n';
import { promises as fs } from 'fs';
import path from 'path';

/**
 * Creator's packer-driver caches a failed module resolution per importer. When a worktree change (pull, switch,
 * submodule sync, project update) adds a script that an unchanged script already imports, refreshing or reimporting
 * the asset database leaves the importer on its cached "module not found" result; only a new modification time on the
 * importer makes Creator resolve it again. These helpers find such importers so the host can touch and refresh them.
 */

/** Project-relative script path (forward slashes) → modification time in ms. */
export type ScriptSnapshot = Map<string, number>;

const SCRIPT = /\.(ts|js|mjs|cjs)$/i;
const EXTENSIONS = ['.ts', '.js', '.mjs', '.cjs'];
const SNAPSHOT_LIMIT = 50000;
export const TOUCH_LIMIT = 200;
const READ_LIMIT = 2 * 1024 * 1024;

/** Lists script files under assets/ (submodule checkouts included). Returns undefined if the tree is too large to track. */
export async function snapshotScripts(root: string): Promise<ScriptSnapshot | undefined> {
    const result: ScriptSnapshot = new Map();
    const pending = ['assets'];
    while (pending.length) {
        const relative = pending.pop()!;
        let entries: import('fs').Dirent[];
        try { entries = await fs.readdir(path.join(root, relative), { withFileTypes: true }); }
        catch { continue; }
        for (const entry of entries) {
            if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
            const name = relative + '/' + entry.name;
            if (entry.isDirectory()) pending.push(name);
            else if (entry.isFile() && SCRIPT.test(entry.name) && !entry.name.endsWith('.d.ts')) {
                try { result.set(name, (await fs.stat(path.join(root, name))).mtimeMs); } catch { /* removed meanwhile */ }
                if (result.size > SNAPSHOT_LIMIT) return undefined;
            }
        }
    }
    return result;
}

/** Module specifiers in static imports, re-exports and dynamic imports; comments are not stripped (a false match only adds a touch). */
export function importSpecifiers(source: string): string[] {
    const found = new Set<string>();
    const patterns = [/\b(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"\n]+)['"]/g, /\bimport\s*['"]([^'"\n]+)['"]/g, /\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g];
    for (const pattern of patterns) for (const match of source.matchAll(pattern)) found.add(match[1]!);
    return [...found];
}

/** Resolves a relative or db://assets/ specifier to the candidate project-relative script paths. */
export function candidates(importer: string, specifier: string): string[] {
    let base: string;
    if (specifier.startsWith('db://assets/')) base = 'assets/' + specifier.slice('db://assets/'.length);
    else if (specifier.startsWith('./') || specifier.startsWith('../')) base = path.posix.normalize(path.posix.join(path.posix.dirname(importer), specifier));
    else return [];
    if (base.startsWith('../')) return [];
    const stem = base.replace(/\.(ts|js|mjs|cjs)$/i, '');
    return [base, ...EXTENSIONS.map(ext => stem + ext), ...EXTENSIONS.map(ext => stem + '/index' + ext)];
}

export interface StaleImporters { added: string[]; importers: string[]; }

/** Scripts that existed and kept their mtime across the change, but import a script that the change added. */
export async function staleImporters(root: string, before: ScriptSnapshot, after: ScriptSnapshot): Promise<StaleImporters> {
    const added = [...after.keys()].filter(name => !before.has(name)).sort();
    if (!added.length) return { added, importers: [] };
    const fresh = new Set(added), importers: string[] = [];
    for (const [name, mtime] of after) {
        if (fresh.has(name) || before.get(name) !== mtime) continue;
        let text: string;
        try {
            const file = path.join(root, name);
            if ((await fs.stat(file)).size > READ_LIMIT) continue;
            text = await fs.readFile(file, 'utf8');
        } catch { continue; }
        if (importSpecifiers(text).some(specifier => candidates(name, specifier).some(candidate => fresh.has(candidate)))) importers.push(name);
    }
    return { added, importers: importers.sort() };
}

/** Sets the importers' mtime to now so the next asset refresh recompiles them. Returns the ones touched. */
export async function touchImporters(root: string, importers: string[], now = new Date()): Promise<string[]> {
    const touched: string[] = [];
    for (const name of importers.slice(0, TOUCH_LIMIT)) {
        try { await fs.utimes(path.join(root, name), now, now); touched.push(name); } catch { /* removed or locked: reported as not touched */ }
    }
    return touched;
}

/** One log line for the operation result; empty when nothing needed attention. */
export function staleImportReport(result: StaleImporters, touched: string[], refreshed: boolean): string {
    if (!result.importers.length) return '';
    const shown = (names: string[]) => names.slice(0, 10).join('、') + (names.length > 10 ? t('git.andMore', { count: names.length }) : '');
    const missed = result.importers.filter(name => !touched.includes(name));
    const lines = [`本次新增脚本 ${shown(result.added)} 被内容未变的脚本引用：${shown(result.importers)}。`];
    if (touched.length) lines.push(refreshed
        ? `已更新 ${touched.length} 个引用方的修改时间并刷新资源库，让 Creator 重新解析这些导入。`
        : `已更新 ${touched.length} 个引用方的修改时间；Creator 资源库刷新未完成，请在资源管理器刷新 assets。`);
    if (missed.length) lines.push(`未能自动处理：${shown(missed)}；若仍报找不到模块，请修改并保存这些文件（或更新修改时间）后刷新资源库。`);
    return lines.join('\n');
}
