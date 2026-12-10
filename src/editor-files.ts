import { t } from './i18n';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export type EditorFileAction = 'describe' | 'reveal' | 'open';
export interface EditorFileResult {
    file: string;
    asset: string;
    uuid?: string;
    url?: string;
    canReveal: boolean;
    canOpen: boolean;
    reason?: string;
    revealRequested?: boolean;
    openRequested?: boolean;
}
export type EditorRequest = <T = unknown>(channel: string, message: string, ...args: unknown[]) => Promise<T>;

interface LocalAsset {
    asset: string;
    directory: boolean;
    identity: string;
}
interface AssetInfo {
    uuid: string;
    url: string;
    file: string;
    isDirectory: boolean;
    imported: boolean;
    invalid: boolean;
}

function inside(root: string, file: string): boolean {
    const relative = path.relative(root, file);
    return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

/** macOS、Windows 的文件系统默认不区分大小写，realpath 可能返回与传入路径大小写不同的同一目录。 */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
    return platform === 'win32' || platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

interface FileManagerShell {
    showItemInFolder(file: string): void;
    openPath(folder: string): Promise<string>;
}

/** Reveals the saved checkout item, not the Creator resource or a historical blob. */
export async function openContainingFolder(project: string, file: string, shell: FileManagerShell): Promise<void> {
    const root = path.resolve(project), target = path.resolve(file);
    if (!path.isAbsolute(file) || !inside(root, target)) throw new Error('文件不在当前项目内。');
    const realRoot = await fs.realpath(root);
    const folder = path.join(realRoot, path.relative(root, path.dirname(target)));
    // Check the on-disk parent first so neither reveal nor the deleted-file fallback follows a symlink redirect.
    const actual = await fs.realpath(folder).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error('当前工作区中不存在该文件所在的文件夹。');
        throw error;
    });
    if (!samePath(actual, folder) || !(await fs.stat(actual)).isDirectory()) throw new Error('所在文件夹不是项目内的实际目录。');
    const item = path.join(actual, path.basename(target));
    const stat = await fs.lstat(item).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    if (stat) {
        if (!stat.isFile() && !stat.isDirectory()) throw new Error('当前工作区中的路径不是普通文件或目录。');
        shell.showItemInFolder(item);
        return;
    }
    // Deleted or historical paths have nothing to select in the current checkout.
    const error = await shell.openPath(actual);
    if (error) throw new Error('系统未能打开文件夹：' + error);
}

const OUTSIDE_ASSETS = t('creator.tools.assetsOnly');
async function localAsset(project: string, file: string): Promise<LocalAsset> {
    if (typeof project !== 'string' || typeof file !== 'string' || !path.isAbsolute(project) || !path.isAbsolute(file) || project.includes('\0') || file.includes('\0')) {
        throw new Error(t('creator.tools.invalidFilePath'));
    }
    const projectRoot = await fs.realpath(project), lexicalAssets = path.join(path.resolve(project), 'assets');
    const projectAssets = path.join(projectRoot, 'assets');
    const root = await fs.realpath(projectAssets);
    if (root !== projectAssets || !(await fs.stat(root)).isDirectory()) throw new Error(t('creator.tools.assetsDirInvalid'));
    const resolvedFile = path.resolve(file);
    if (!inside(lexicalAssets, resolvedFile) && !inside(projectAssets, resolvedFile)) throw new Error(OUTSIDE_ASSETS);
    const realFile = await fs.realpath(resolvedFile), fileStat = await fs.stat(realFile);
    if (!inside(root, realFile) || (!fileStat.isFile() && !fileStat.isDirectory())) throw new Error(t('creator.tools.notAssetFile'));
    const mapped = resolvedFile.endsWith('.meta') ? resolvedFile.slice(0, -5) : resolvedFile;
    let asset: string;
    try { asset = await fs.realpath(mapped); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && mapped !== resolvedFile) throw new Error(t('creator.tools.metaAssetGone'));
        throw error;
    }
    const stat = await fs.stat(asset);
    if (!inside(root, asset) || (!stat.isFile() && !stat.isDirectory())) throw new Error(t('creator.tools.metaAssetNotFile'));
    return { asset, directory: stat.isDirectory(), identity: [realFile, fileStat.dev, fileStat.ino, asset, stat.dev, stat.ino].join('\0') };
}

function assetInfo(value: unknown): value is AssetInfo {
    if (!value || typeof value !== 'object') return false;
    const item = value as Record<string, unknown>;
    return typeof item.uuid === 'string' && !!item.uuid && !item.uuid.includes('\0')
        && typeof item.url === 'string' && item.url.startsWith('db://assets/') && !item.url.includes('\0')
        && typeof item.file === 'string' && path.isAbsolute(item.file) && !item.file.includes('\0')
        && typeof item.isDirectory === 'boolean' && typeof item.imported === 'boolean' && typeof item.invalid === 'boolean';
}

// Only a scene or a prefab takes the place of what is open in the scene editor. A script, an image or any other asset
// opens elsewhere and leaves it alone, so unsaved edits are no reason to hold those back.
export const switchesScene = (url: string): boolean => /\.(scene|fire|prefab)$/i.test(url);
async function openBlocker(request: EditorRequest, url: string): Promise<string | undefined> {
    if (!switchesScene(url)) return undefined;
    try {
        const dirty = await request('scene', 'query-dirty');
        if (typeof dirty !== 'boolean') return t('creator.tools.sceneStateUnknown');
        if (dirty) return t('creator.tools.sceneUnsaved');
        const scenes = await request('scene', 'multi-scene-query');
        if (!Array.isArray(scenes)) return t('creator.tools.tabsStateUnknown');
        if (scenes.some(scene => !scene || typeof scene !== 'object' || typeof scene.dirty !== 'boolean' || scene.dirty)) {
            return t('creator.tools.tabsUnsaved');
        }
        // Prefab mode can hide a dirty underlying scene from both queries in Creator 3.8.8. Another prefab leaves that
        // scene loaded as it is; another scene would take its place.
        if (/\.(?:scene|fire)$/i.test(url) && scenes.some(scene => scene.type !== 'scene')) return t('creator.tools.exitPrefabFirst');
        return undefined;
    } catch (error) { return '读取编辑器保存状态失败，暂不能打开资源：' + errorText(error); }
}

export async function editorFile(project: string, file: string, action: EditorFileAction, request: EditorRequest): Promise<EditorFileResult> {
    if (!['describe', 'reveal', 'open'].includes(action)) throw new Error(t('creator.tools.unsupportedFileAction'));
    if (typeof file !== 'string') throw new Error(t('creator.tools.invalidFilePath'));
    const result: EditorFileResult = { file, asset: file.endsWith('.meta') ? file.slice(0, -5) : file, canReveal: false, canOpen: false };
    let local: LocalAsset;
    try { local = await localAsset(project, file); result.asset = local.asset; }
    catch (error) {
        // A file outside assets/ (scripts, tests, docs) is ordinary: say what the menu cannot do there, not that something failed.
        result.reason = errorText(error) === OUTSIDE_ASSETS ? '不在 Creator 项目的 assets 里，不能在 Creator 中打开或定位；可用“在文件夹中打开”。' : '无法定位当前工作区资源：' + errorText(error);
        return result;
    }
    let info: unknown;
    try {
        info = await request('asset-db', 'query-asset-info', local.asset, ['uuid', 'url', 'file', 'isDirectory', 'imported', 'invalid']);
    } catch (error) { result.reason = '读取 Creator 资源库失败：' + errorText(error); return result; }
    if (info === null) { result.reason = t('creator.tools.notInAssetDb'); return result; }
    if (!assetInfo(info)) { result.reason = t('creator.tools.assetInfoIncomplete'); return result; }
    try {
        const infoLocal = await localAsset(project, info.file);
        if (await fs.realpath(info.file) !== local.asset || infoLocal.asset !== local.asset || infoLocal.directory !== local.directory || info.isDirectory !== local.directory) {
            result.reason = t('creator.tools.assetDbMismatch'); return result;
        }
    } catch (error) { result.reason = 'Creator 资源库文件已失效：' + errorText(error); return result; }
    result.uuid = info.uuid; result.url = info.url; result.canReveal = true;
    if (local.directory) result.reason = t('creator.tools.folderRevealOnly');
    else if (!info.imported || info.invalid) result.reason = t('creator.tools.notImported');
    else result.reason = await openBlocker(request, info.url);
    result.canOpen = !result.reason;
    if (action === 'describe' || (action === 'open' && !result.canOpen)) return result;
    try {
        const current = await localAsset(project, file);
        if (current.identity !== local.identity) {
            return { ...result, canReveal: false, canOpen: false, reason: t('creator.tools.fileReplaced') };
        }
        if (action === 'reveal') {
            const response = await request('assets', 'twinkle', info.uuid);
            if (response !== undefined) return { ...result, reason: t('creator.tools.revealUnconfirmed') };
            result.revealRequested = true;
        } else {
            // open-asset delegates scene, prefab and script handling to Creator's registered importers. Creator 3.8.8
            // answers it with a value rather than undefined, so only a rejection counts as failure.
            await request('asset-db', 'open-asset', info.uuid);
            result.openRequested = true;
        }
    } catch (error) { result.reason = (action === 'reveal' ? t('creator.tools.actionReveal') : t('creator.tools.actionOpen')) + '请求未确认完成，请检查编辑器；不会自动重试：' + errorText(error); }
    return result;
}
