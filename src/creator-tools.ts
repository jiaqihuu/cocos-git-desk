import { t } from './i18n';
import { execFile } from 'child_process';
import os from 'os';
import path from 'path';
import { createReadStream, promises as fs } from 'fs';
import { createHash } from 'crypto';
import { assetUuid, locateRuntimeAsset } from './runtime-inspector-assets';
import { readEditorState } from './editor-preparation';
import { switchesScene } from './editor-files';
import { validateToolArgs } from './preview-debug';
import { traceAsset, traceRuntimeSources } from './asset-trace';
import type { LogQuery } from './extension-log';
import { SceneTools, ensureTaskScope, sceneToolNames, withScopeNotes, gitDeskModuleRevision as sceneRevision } from './scene-tools';
import type { LoadedRevisions } from './environment-diagnostics';
import { resolveDataRoot } from './data-dir';
import { ConflictBeforeWrite, RejectedBeforeWrite, beforeWrite } from './tool-errors';
import { SCOPE_REVIEW_TTL_MS, SCOPE_REVIEW_PATCH_BYTES, TASK_REVIEW_CHECKS } from './types';
import { parseSerialized, diffSerialized, collectReferences, decompressUuid, compressUuid, gitDeskModuleRevision as prefabRevision } from './prefab-diff';
export { compressUuid };

export interface TypecheckResult { command: string; exitCode: number | null; output: string; elapsedMs: number; timedOut: boolean; }
export interface CreatorHost {
    project: string;
    runtimeInfo?(revisions: LoadedRevisions): Record<string, unknown>;
    request<T = unknown>(channel: string, message: string, ...args: unknown[]): Promise<T>;
    selectAsset(uuid: string): void;
    // Throws while a Git operation runs: editor navigation and asset-db refreshes must not race it.
    assertIdle(): void;
    gitRunning(): boolean;
    profile(pkg: string, key: string, scope: string): Promise<unknown>;
    hasPanel(name: string): Promise<boolean>;
    openDebugPreview(): Promise<string>;
    typecheck?(): Promise<TypecheckResult>;
    log(query: LogQuery): unknown;
    // Paths recorded for a Git Desk task (project-relative, POSIX); null when the task is unknown.
    taskPaths(taskId: string): Promise<string[] | null>;
    // 目标不在任务范围内时把它们（工程相对路径）加进任务，返回实际新加入的路径。
    extendTask?(taskId: string, paths: string[]): Promise<string[]>;
    // PNG of the editor window, or of one panel (by panel name) when the host can locate it.
    capture?(options: { panel?: string }): Promise<CaptureResult>;
    // Asks Creator to reload an extension package; the reload happens after the reply is sent.
    reloadExtension?(name: string): Promise<{ name: string; scheduled: boolean; delayMs: number }>;
    // Asset/.meta consistency of the staged (index) or on-disk (worktree) changes, from Git Desk.
    metaCheck?(options: { scope: 'index' | 'worktree'; paths?: string[] }): Promise<unknown>;
    // Text of a project file on disk ('worktree'), in the index ('index') or at a Git revision; null when absent.
    fileAt?(name: string, revision: string): Promise<string | null>;
    // Language-key audit from Git Desk (usages, fallback json coverage, history, CSV draft).
    languageKeys?(options: Record<string, unknown>): Promise<unknown>;
    // 主工程当前生效的任务审核策略（agent-settings.json 的 reviewPolicy / 旧 requireHumanReview、来源与设置项）；只读，读不到时抛错。
    reviewPolicy?(): Promise<{ mode: 'warn' | 'tiered' | 'strict'; required: boolean; source: string; setting: string; settingsFile?: string }>;
}
export interface CaptureResult { png: Buffer; title: string; bounds: { x: number; y: number; width: number; height: number }; scale: number; }
const writeLimit = 8 * 1024 * 1024, importLimit = 16 * 1024 * 1024;
export const IMPORT_ROOTS_ENV = 'GIT_DESK_IMPORT_ROOTS';
// creator_asset_import 只从这些目录拿文件：常见的下载／导出位置、系统临时目录和 Git Desk 自己的调试输出目录。
// 不放开整个主目录，免得 ~/.ssh、浏览器资料、凭据文件被“导入”进工程再随提交带出去；其他位置用环境变量追加。
export function importSourceRoots(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
    const roots = [path.join(resolveDataRoot({ env, home }).root, 'debug'), os.tmpdir(),
        ...['Downloads', 'Desktop', 'Documents', 'Pictures'].map(name => path.join(home, name))];
    for (const item of (env[IMPORT_ROOTS_ENV] ?? '').split(path.delimiter)) if (item.trim() && path.isAbsolute(item.trim())) roots.push(item.trim());
    return roots;
}
async function allowedImportSource(real: string, roots: string[]): Promise<boolean> {
    for (const root of roots) {
        const base = await fs.realpath(root).catch(() => null);
        if (!base) continue;
        const relative = path.relative(base, real);
        if (relative && !relative.startsWith('..') && !path.isAbsolute(relative) && !relative.split(path.sep).some(part => part.startsWith('.'))) return true;
    }
    return false;
}
// Read-only Creator messages reachable through creator_message, by channel (Creator 3.8 names).
export const messageAllowlist: Record<string, string[]> = {
    'asset-db': ['query-ready', 'query-uuid', 'query-path', 'query-url', 'query-asset-info', 'query-asset-meta', 'query-assets', 'query-asset-users', 'query-asset-dependencies', 'query-asset-mtime'],
    scene: ['query-is-ready', 'query-dirty', 'query-current-scene', 'multi-scene-query', 'query-node', 'query-node-tree', 'query-nodes-by-asset-uuid', 'query-nodes-miss-assets', 'query-component', 'query-components', 'query-classes', 'query-component-has-script'],
    preview: ['query-preview-url'],
    project: ['query-config'],
    engine: ['query-info', 'query-engine-info'],
    assets: ['twinkle'],
};
// A failure of these tools cannot have changed anything.
const readTools = new Set(['creator_environment_diagnose', 'creator_asset_trace', 'creator_asset_query', 'creator_editor_state', 'creator_script_diagnostics', 'creator_extension_log', 'creator_asset_users', 'creator_project_log', 'creator_meta_check', 'creator_prefab_diff', 'creator_language_keys']);
// Same content whatever the key order, for comparing metadata from different sources.
const stable = (value: unknown): string | undefined => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item);
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
// Creator stores some references in the 22-character compressed form; both spellings are searched.
// compressUuid lives in prefab-diff.ts; creator_asset_users searches both Creator forms.
interface ToolSchema { name: string; inputSchema: { properties: Record<string, any>; required?: string[] }; }
interface AssetInfo { uuid: string; url: string; file?: string; type?: string; name?: string; invalid?: boolean; isDirectory?: boolean; importer?: string; }
const infoFields = ['uuid', 'url', 'file', 'type', 'name', 'invalid', 'isDirectory', 'importer'];
const diagnosticLine = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/;

// Editor-side basics the AI needs around Git and runtime debugging, hosted in the same MCP so
// the workflow does not depend on a second editor MCP being online. Reads use the asset-db and
// scene queries the extension already relies on; writes are narrow and never save or discard edits.
export class CreatorTools {
    private scene: SceneTools;
    constructor(private host: CreatorHost, private schemas: ToolSchema[]) { this.scene = new SceneTools(host, schemas, { hash: url => this.fileHash(url), mtime: url => this.fileMtime(url), exists: url => this.fileExists(url), read: url => this.fileText(url) }); }
    // Creator's broadcasts for saves and closes, including what a person does.
    assetChanged(uuid: string): Promise<void> { return this.scene.assetChanged(uuid); }
    sceneClosed(): Promise<void> { return this.scene.sceneClosed(); }
    async call(name: string, input: unknown): Promise<unknown> {
        if (sceneToolNames.has(name)) return this.scene.call(name, input);
        const args = validateToolArgs(this.schemas.find(tool => tool.name === name), input);
        return readTools.has(name) ? beforeWrite(() => this.dispatch(name, args)) : withScopeNotes(() => this.dispatch(name, args));
    }
    private async dispatch(name: string, args: Record<string, unknown>): Promise<unknown> {
        switch (name) {
            case 'creator_environment_diagnose': {
                let editor: unknown;
                try { editor = { available: true, state: await this.editorState() }; }
                catch (error) { editor = { available: false, reason: error instanceof Error ? error.message : String(error) }; }
                return { schemaVersion: 1, observedAt: new Date().toISOString(), project: this.host.project, editor,
                    runtime: this.host.runtimeInfo?.({ 'scene-tools': sceneRevision, 'prefab-diff': prefabRevision }) ?? null,
                    taskReview: await this.taskReview(),
                    coverage: '只读现场信息；不打开预览、不启用观察器、不刷新资源、不运行检查或业务请求。' };
            }
            case 'creator_asset_trace': return traceAsset(this.host.project, args, value => this.assetLocation(value), value => this.assetUsers(value));
            case 'creator_asset_query': return this.assetQuery(args);
            case 'creator_asset_open': return this.assetOpen(args);
            case 'creator_asset_reveal': return this.assetReveal(args);
            case 'creator_assets_refresh': return this.refresh(args);
            case 'creator_editor_state': return this.editorState();
            case 'creator_script_diagnostics': return this.diagnostics(args);
            case 'creator_preview': return this.preview(args);
            case 'creator_extension_log': return this.host.log(args as LogQuery);
            case 'creator_asset_write': return this.assetWrite(args);
            case 'creator_asset_delete': return this.assetDelete(args);
            case 'creator_asset_move': return this.relocateAsset(args, 'move');
            case 'creator_asset_copy': return this.relocateAsset(args, 'copy');
            case 'creator_asset_mkdir': return this.assetMkdir(args);
            case 'creator_asset_import': return this.assetImport(args);
            case 'creator_asset_meta': return this.assetMeta(args);
            case 'creator_asset_users': return this.assetUsers(args);
            case 'creator_project_log': return this.projectLog(args);
            case 'creator_screenshot': return this.screenshot(args);
            case 'creator_reload_extension': return this.reload(args);
            case 'creator_message': return this.message(args);
            case 'creator_meta_check': return this.metaCheck(args);
            case 'creator_prefab_diff': return this.prefabDiff(args);
            case 'creator_language_keys': return this.languageKeys(args);
            default: throw new RejectedBeforeWrite('未知工具：' + name);
        }
    }
    // 只展示已加载扩展实际使用的审核策略、审核申请有效期和两处检查的口径，不改变任何判断。
    private async taskReview(): Promise<Record<string, unknown>> {
        let policy: unknown;
        if (!this.host.reviewPolicy) policy = { available: false, reason: '宿主未提供审核策略读取' };
        else {
            try { policy = { available: true, ...await this.host.reviewPolicy() }; }
            catch (error) { policy = { available: false, reason: error instanceof Error ? error.message : String(error) }; }
        }
        return { policy, scopeReviewTtlMs: SCOPE_REVIEW_TTL_MS, scopeReviewPatchBytes: SCOPE_REVIEW_PATCH_BYTES, checks: TASK_REVIEW_CHECKS,
            coverage: '主工程上下文的策略；隔离 worktree 上下文以 git_desk_query capabilities 带 context 返回的 taskScopes.reviewPolicy 为准。' };
    }
    async runtimeSources(value: unknown, limit: number): Promise<Record<string, unknown>> {
        return traceRuntimeSources(value, args => this.assetLocation(args), limit);
    }
    private async assetLocation(args: Record<string, unknown>): Promise<Record<string, unknown>> {
        const info = await this.info(await this.resolveUuid(args));
        return { uuid: info.uuid, url: info.url, file: info.file ?? null, type: info.type ?? null, importer: info.importer ?? null, invalid: info.invalid === true };
    }
    // uuid, db:// url or a file path all resolve through asset-db; names go through a bounded glob search.
    private async resolveUuid(args: Record<string, unknown>): Promise<string> {
        if (typeof args.uuid === 'string') return assetUuid(args.uuid);
        const locator = typeof args.url === 'string' ? args.url : typeof args.path === 'string' ? args.path : '';
        if (!locator) throw new Error(t('creator.tools.needLocator'));
        if (locator.startsWith('db://') === false && !path.isAbsolute(locator) && locator.includes('..')) throw new Error(t('creator.tools.noDotDot'));
        const target = locator.startsWith('db://') || path.isAbsolute(locator) ? locator : path.join(this.host.project, locator);
        const uuid = await this.host.request<unknown>('asset-db', 'query-uuid', target);
        if (typeof uuid !== 'string' || !uuid) throw new Error('资源库中没有这个资源：' + locator);
        return assetUuid(uuid);
    }
    private async info(uuid: string): Promise<AssetInfo> {
        const info = await this.host.request<AssetInfo | null>('asset-db', 'query-asset-info', uuid, infoFields);
        if (!info || typeof info.uuid !== 'string' || typeof info.url !== 'string') throw new Error('资源库中没有这个资源：' + uuid);
        return info;
    }
    private async assetQuery(args: Record<string, unknown>): Promise<unknown> {
        if (typeof args.name === 'string') {
            const limit = typeof args.limit === 'number' ? args.limit : 50;
            const options: Record<string, unknown> = { pattern: 'db://assets/**/*' + args.name + '*' };
            if (typeof args.type === 'string') options.ccType = args.type;
            const list = await this.host.request<AssetInfo[] | null>('asset-db', 'query-assets', options);
            const assets = (Array.isArray(list) ? list : []).filter(item => item && typeof item.uuid === 'string' && typeof item.url === 'string');
            return { query: options, total: assets.length, truncated: assets.length > limit,
                assets: assets.slice(0, limit).map(item => ({ uuid: item.uuid, url: item.url, type: item.type ?? null, name: item.name ?? path.basename(item.url) })) };
        }
        const uuid = await this.resolveUuid(args);
        const info = await this.info(uuid);
        return { uuid: info.uuid, url: info.url, file: info.file ?? null, type: info.type ?? null, name: info.name ?? path.basename(info.url), importer: info.importer ?? null, invalid: info.invalid === true, isDirectory: info.isDirectory === true,
            sha256: info.isDirectory ? null : await this.fileHash(info.url) };
    }
    private async assetOpen(args: Record<string, unknown>): Promise<unknown> {
        const info = await beforeWrite(async () => {
            this.host.assertIdle();
            const info = await this.info(await this.resolveUuid(args));
            if (info.invalid) throw new Error('资源已失效，无法打开：' + info.url);
            if (info.isDirectory) throw new Error('目录不能打开，请用 creator_asset_reveal 定位：' + info.url);
            if (switchesScene(info.url)) await this.scene.assertSwitchable(info.uuid);
            return info;
        });
        const kind = /\.(ts|js)$/i.test(info.url) ? 'script' : /\.prefab$/i.test(info.url) ? 'prefab' : /\.scene$/i.test(info.url) ? 'scene' : 'asset';
        // A scene or prefab that is already the open one is left as it is: opening it again could reload it under its edits.
        if ((kind === 'scene' || kind === 'prefab') && await this.host.request<unknown>('scene', 'query-current-scene').catch(() => null) === info.uuid) {
            this.scene.opened(info.uuid);
            return { uuid: info.uuid, url: info.url, kind, alreadyOpen: true, message: '它已经打开着，没有重新加载' };
        }
        // Scripts open in the external editor, scenes and prefabs in the scene editor.
        const sceneAsset = kind === 'scene' || kind === 'prefab';
        const prior = sceneAsset ? await this.fileHash(info.url) : null;
        await this.host.request('asset-db', 'open-asset', info.uuid);
        if (sceneAsset && await this.host.request<unknown>('scene', 'query-current-scene').catch(() => null) === info.uuid) {
            this.scene.opened(info.uuid);
            await this.scene.recordCleanOpen(info.uuid, info.url, prior);
        }
        return { uuid: info.uuid, url: info.url, kind, message: kind === 'script' ? t('creator.tools.openedScript') : kind === 'asset' ? t('creator.tools.openedAsset') : '已请求在场景编辑器打开' + (kind === 'prefab' ? '；Prefab 重新打开后节点 uuid 会变，要重新读取节点树' : '') };
    }
    private async assetReveal(args: Record<string, unknown>): Promise<unknown> {
        const uuid = await beforeWrite(() => { this.host.assertIdle(); return this.resolveUuid(args); });
        const message = await locateRuntimeAsset(uuid, 'reveal', (channel, msg, ...rest) => this.host.request(channel, msg, ...rest), id => this.host.selectAsset(id));
        return { uuid, message };
    }
    // db://assets/... <-> assets/... (POSIX, project-relative); absolute paths must lie inside the project.
    private relative(url: string): string {
        let rel = url;
        if (url.startsWith('db://')) rel = url.slice('db://'.length);
        else if (path.isAbsolute(url)) { rel = path.relative(this.host.project, url).split(path.sep).join('/'); if (rel.startsWith('..')) throw new Error('路径不在项目内：' + url); }
        rel = rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        const parts = rel.split('/');
        if (parts.some(part => part === '' || part === '.' || part === '..') || (parts[0] !== 'assets' && parts[0] !== 'internal')) throw new Error('只支持 assets 或 internal 下的路径：' + url);
        return rel;
    }
    private dbUrl(url: string): string { return 'db://' + this.relative(url); }
    private async fileHash(url: string): Promise<string | null> {
        try {
            const file = path.join(this.host.project, this.relative(url));
            if (!(await fs.stat(file)).isFile()) return null;
            const hash = createHash('sha256');
            for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
            return hash.digest('hex');
        } catch { return null; }
    }
    private async fileMtime(url: string): Promise<number | null> {
        try { return (await fs.stat(path.join(this.host.project, this.relative(url)))).mtimeMs; } catch { return null; }
    }
    private async fileExists(url: string): Promise<boolean> {
        try { await fs.lstat(path.join(this.host.project, this.relative(url))); return true; } catch { return false; }
    }
    private async fileText(url: string): Promise<string | null> {
        try { return await fs.readFile(path.join(this.host.project, this.relative(url)), 'utf8'); } catch { return null; }
    }
    // taskId 可选：给了而目标不在范围内时自动扩展任务（回复里 taskScopeExtended 说明），磁盘哈希与草稿检查不受影响。
    private async requireScope(taskId: unknown, ...rels: string[]): Promise<void> { await ensureTaskScope(this.host, taskId, rels); }
    private async assertUnchanged(url: string, expected: unknown): Promise<void> {
        const current = await this.fileHash(url);
        if (current === null) throw new ConflictBeforeWrite('磁盘上读不到 ' + url + '；未写入');
        if (current !== expected) throw new ConflictBeforeWrite('文件已被其他改动修改；重新读取内容，核对后再操作');
    }
    // A scene or prefab open in Creator: unsaved edits there would overwrite this change on the next save,
    // or be lost when Creator reloads the file.
    private async assertNoDraft(uuid: string, url: string, refuseOpen = false): Promise<void> {
        if (!/\.(scene|prefab)$/i.test(url)) return;
        const { dirty, scenes } = await readEditorState((channel, message, ...args) => this.host.request(channel, message, ...args));
        const current = await this.host.request<unknown>('scene', 'query-current-scene');
        const tab = scenes.find(item => item.uuid === uuid);
        if (tab?.dirty || (current === uuid && dirty)) throw new ConflictBeforeWrite(url + ' 在 Creator 里有未保存改动；先保存，或由用户决定是否放弃');
        // A prefab can be closed; a scene cannot, only replaced by opening another one.
        if (refuseOpen && (tab || current === uuid)) throw new ConflictBeforeWrite(url + ' 正在 Creator 里打开，改文件后打开的内容会过期；' + (/\.scene$/i.test(url)
            ? '场景关不掉：只改内容直接用 creator_node_*、creator_property_set；一定要整文件操作，先用 creator_scene_open 打开另一个场景，工程里没有别的场景时由用户决定'
            : '先用 creator_scene_close 关闭后再操作'));
        // Prefab mode can hide a dirty underlying scene from both queries in Creator 3.8.8.
        if (/\.scene$/i.test(url) && scenes.some(item => item.type === 'prefab')) throw new ConflictBeforeWrite('Creator 正在编辑 Prefab，无法确认底层场景是否有未保存改动；先退出 Prefab 编辑再操作 ' + url);
    }
    private async isLfsPointer(file: string): Promise<boolean> {
        const marker = 'version https://git-lfs.github.com/spec/';
        const handle = await fs.open(file, 'r');
        try {
            const buffer = Buffer.alloc(marker.length);
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            return buffer.toString('utf8', 0, bytesRead) === marker;
        } finally { await handle.close(); }
    }
    // The asset database and the disk can disagree: an unimported file or a leftover .meta also occupies the name.
    private async assertTargetFree(rel: string): Promise<void> {
        if (await this.host.request<unknown>('asset-db', 'query-uuid', 'db://' + rel)) throw new Error('目标已存在，不会覆盖：db://' + rel);
        for (const name of [rel, rel + '.meta']) if (await this.fileExists(name)) throw new Error('目标已存在，不会覆盖：' + name + ' 已在磁盘上（可能还没导入资源库，或是留下的 .meta）；先核对');
    }
    private async requireFolder(rel: string): Promise<void> {
        const folder = path.posix.dirname(rel), directory = path.join(this.host.project, folder);
        if (!(await fs.stat(directory).catch(() => null))?.isDirectory()) throw new Error('目标目录不存在：' + folder + '；先用 creator_asset_mkdir 创建');
        const [root, real] = await Promise.all([fs.realpath(this.host.project), fs.realpath(directory)]);
        if (real !== root && !real.startsWith(root + path.sep)) throw new Error('目标目录在项目外：' + folder);
        if (folder !== 'assets' && !await this.host.request<unknown>('asset-db', 'query-uuid', 'db://' + folder)) throw new Error('目标目录不在资源库里，或者大小写不对：' + folder + '；先刷新或用 creator_asset_mkdir 创建');
    }
    // Serialized scenes and prefabs must parse and may only reference assets that exist; nothing is written otherwise.
    private async validateSerialized(rel: string, content: string): Promise<{ references: number }> {
        if (!/\.(prefab|scene)$/i.test(rel)) return { references: 0 };
        let data: unknown;
        try { data = JSON.parse(content); } catch (error) { throw new Error('内容不是合法 JSON：' + (error instanceof Error ? error.message : String(error))); }
        if (!Array.isArray(data) || !data.length || typeof (data[0] as { __type__?: unknown })?.__type__ !== 'string') throw new Error(t('creator.tools.notSerialized'));
        const refs = new Set<string>();
        for (const match of content.matchAll(/"__uuid__"\s*:\s*"([^"]+)"/g)) refs.add(match[1]!);
        if (refs.size > 500) throw new Error(t('creator.tools.tooManyReferences'));
        const missing: string[] = [];
        for (const ref of refs) {
            let id: string;
            try { id = assetUuid(ref); } catch { missing.push(ref); continue; }
            const info = await this.host.request<AssetInfo | null>('asset-db', 'query-asset-info', id.split('@')[0]!, ['uuid', 'url']);
            if (!info || typeof info.uuid !== 'string') missing.push(ref);
        }
        if (missing.length) throw new Error('引用的资源不存在（' + missing.length + ' 个）：' + missing.slice(0, 10).join('、'));
        return { references: refs.size };
    }
    private async assetWrite(args: Record<string, unknown>): Promise<unknown> {
        const plan = await beforeWrite(async () => {
            this.host.assertIdle();
            const url = this.dbUrl(String(args.url)), rel = this.relative(url), creating = args.create === true;
            if (/\.meta$/i.test(rel)) throw new Error(t('creator.tools.metaUseMetaTool'));
            const content = String(args.content ?? '');
            if (Buffer.byteLength(content) > writeLimit) throw new Error(t('creator.tools.contentTooLarge'));
            await this.requireScope(args.taskId, rel, ...(creating ? [rel + '.meta'] : []));
            const existing = await this.host.request<unknown>('asset-db', 'query-uuid', url);
            const exists = typeof existing === 'string' && !!existing;
            if (exists && creating) throw new Error('资源已存在，不能创建：' + url);
            if (!exists && !creating) throw new Error('资源不存在；要新建请传 create:true：' + url);
            if (exists && typeof args.expectedSha256 !== 'string') throw new Error(t('creator.tools.expectedShaRequired'));
            if (!exists) { await this.assertTargetFree(rel); await this.requireFolder(rel); }
            const validation = await this.validateSerialized(rel, content);
            // Checked last, as close to the write as possible.
            this.host.assertIdle();
            if (exists) { await this.assertUnchanged(url, args.expectedSha256); await this.assertNoDraft(existing as string, url, true); }
            return { url, content, exists, validation };
        });
        const { url, content, exists, validation } = plan;
        const result = await this.host.request<unknown>('asset-db', exists ? 'save-asset' : 'create-asset', url, content);
        const info = await this.host.request<AssetInfo | null>('asset-db', 'query-asset-info', url, infoFields);
        const written = await this.fileHash(url), wanted = sha256(content);
        if (result === null || written === null || (exists && written === args.expectedSha256 && written !== wanted) || (!exists && !info?.uuid)) throw new Error('Creator 没有写入 ' + url + '，结果未知；请到 Creator 核对，不要重试');
        return { url, uuid: info?.uuid ?? null, created: !exists, bytes: Buffer.byteLength(content), sha256: written, references: validation.references, invalid: info?.invalid === true, ...(written !== wanted ? { rewrittenOnImport: true } : {}),
            note: t('creator.tools.reimportedNote') };
    }
    private async assetDelete(args: Record<string, unknown>): Promise<unknown> {
        const info = await beforeWrite(async () => {
            this.host.assertIdle();
            const url = this.dbUrl(String(args.url)), rel = this.relative(url);
            await this.requireScope(args.taskId, rel, rel + '.meta');
            const info = await this.info(await this.resolveUuid({ url }));
            if (info.isDirectory) throw new Error('目录不能用此工具删除：' + info.url);
            await this.assertUnchanged(info.url, args.expectedSha256);
            await this.assertNoDraft(info.uuid, info.url, true);
            return info;
        });
        const result = await this.host.request<unknown>('asset-db', 'delete-asset', info.url);
        const left = result === null || !!await this.host.request<unknown>('asset-db', 'query-uuid', info.url) || await this.fileExists(info.url) || await this.fileExists(info.url + '.meta');
        if (left) throw new Error('Creator 没有删干净 ' + info.url + '，结果未知；请到 Creator 核对，不要重试');
        return { url: info.url, uuid: info.uuid, deleted: true, note: t('creator.tools.deletedNote') };
    }
    // One file at a time and never over an existing asset. Creator carries the .meta along: a move keeps the
    // uuid, so serialized references stay valid; a copy gets a new one.
    private async relocateAsset(args: Record<string, unknown>, mode: 'move' | 'copy'): Promise<unknown> {
        const plan = await beforeWrite(async () => {
            this.host.assertIdle();
            const sourceUrl = this.dbUrl(String(args.source)), target = this.dbUrl(String(args.target));
            const sourceRel = this.relative(sourceUrl), targetRel = this.relative(target);
            for (const rel of [sourceRel, targetRel]) if (!rel.startsWith('assets/') || /\.meta$/i.test(rel)) throw new Error('只支持 assets 下的资源，.meta 由资源库随资源一起处理：' + rel);
            if (path.posix.extname(sourceRel).toLowerCase() !== path.posix.extname(targetRel).toLowerCase()) throw new Error('目标扩展名要和源一致：' + target);
            if (sourceRel !== targetRel && sourceRel.toLowerCase() === targetRel.toLowerCase()) throw new Error('只改大小写在这个文件系统上 Git 看不到，不能用此工具；要走 git mv：' + target);
            await this.requireScope(args.taskId, ...(mode === 'move' ? [sourceRel, sourceRel + '.meta'] : []), targetRel, targetRel + '.meta');
            const info = await this.info(await this.resolveUuid({ url: sourceUrl }));
            if (info.isDirectory) throw new Error('目录不能用此工具移动或复制：' + info.url);
            await this.assertTargetFree(targetRel);
            await this.requireFolder(targetRel);
            await this.assertNoDraft(info.uuid, info.url, mode === 'move');
            if (mode === 'copy' && await this.isLfsPointer(path.join(this.host.project, sourceRel))) throw new Error('源文件还是 Git LFS 指针，复制出来不能用；先拉取 LFS 对象：' + info.url);
            return { source: info.url, target, uuid: info.uuid };
        });
        await this.host.request('asset-db', mode === 'move' ? 'move-asset' : 'copy-asset', plan.source, plan.target, { overwrite: false, rename: false });
        const placed = await this.host.request<AssetInfo | null>('asset-db', 'query-asset-info', plan.target, infoFields);
        const uuid = placed?.uuid;
        const moved = mode !== 'move' || (uuid === plan.uuid && !await this.host.request<unknown>('asset-db', 'query-uuid', plan.source) && !await this.fileExists(plan.source) && !await this.fileExists(plan.source + '.meta'));
        const copied = mode !== 'copy' || (!!uuid && uuid !== plan.uuid);
        if (typeof uuid !== 'string' || !uuid || !moved || !copied || !await this.metaHolds(plan.target, uuid)) throw new Error('Creator 的' + (mode === 'move' ? '移动' : '复制') + '结果和预期不符：目标 uuid=' + String(uuid) + '；请到 Creator 核对，不要重试');
        return { source: plan.source, target: plan.target, uuid, [mode === 'move' ? 'moved' : 'copied']: true, invalid: placed?.invalid === true, sha256: await this.fileHash(plan.target),
            note: (mode === 'move' ? '序列化引用按 uuid 不受影响；脚本里写死的路径（如 resources.load）不会自动修正。' : '') + '.meta 已由资源库处理，提交前用 git_desk_task_changes 核对' };
    }
    private async metaHolds(url: string, uuid: string): Promise<boolean> {
        try { return JSON.parse(await fs.readFile(path.join(this.host.project, this.relative(url + '.meta')), 'utf8')).uuid === uuid; } catch { return false; }
    }
    private async assetMkdir(args: Record<string, unknown>): Promise<unknown> {
        const url = await beforeWrite(async () => {
            this.host.assertIdle();
            const url = this.dbUrl(String(args.url)), rel = this.relative(url);
            if (!rel.startsWith('assets/') || /\.meta$/i.test(rel)) throw new Error('只支持 assets 下的目录：' + rel);
            await this.requireScope(args.taskId, rel + '.meta');
            await this.assertTargetFree(rel);
            await this.requireFolder(rel);
            return url;
        });
        await this.host.request('asset-db', 'create-asset', url, null);
        const uuid = await this.host.request<unknown>('asset-db', 'query-uuid', url);
        const folder = await fs.stat(path.join(this.host.project, this.relative(url))).catch(() => null);
        if (typeof uuid !== 'string' || !uuid || !folder?.isDirectory()) throw new Error('Creator 没有创建目录 ' + url + '；请到 Creator 核对，不要重试');
        return { url, uuid, created: true, note: '目录的 .meta 已由资源库生成，提交前用 git_desk_task_changes 核对' };
    }
    // Brings one outside file into the project through the asset database, for example an exported design slice.
    private async assetImport(args: Record<string, unknown>): Promise<unknown> {
        const plan = await beforeWrite(async () => {
            this.host.assertIdle();
            const source = String(args.source), target = this.dbUrl(String(args.target)), rel = this.relative(target);
            if (!path.isAbsolute(source)) throw new Error('source 要是绝对路径：' + source);
            const stat = await fs.lstat(source).catch(() => null);
            if (!stat?.isFile()) throw new Error('source 不是普通文件：' + source);
            if (stat.size > importLimit) throw new Error('source 超过 16 MB，任务快照放不下：' + source);
            if (!rel.startsWith('assets/') || /\.meta$/i.test(rel)) throw new Error('只支持导入到 assets 下：' + rel);
            if (/\.(prefab|scene)$/i.test(rel)) throw new Error('场景和 Prefab 不能导入，用 creator_asset_write，它会校验内容和引用');
            if (path.extname(source).toLowerCase() !== path.posix.extname(rel).toLowerCase()) throw new Error('目标扩展名要和源一致：' + target);
            const [root, real] = await Promise.all([fs.realpath(this.host.project), fs.realpath(source)]);
            if (real.startsWith(root + path.sep)) throw new Error('source 已在项目内，用 creator_asset_copy：' + source);
            if (!await allowedImportSource(real, importSourceRoots())) throw new Error('source 不在允许导入的目录里（下载、桌面、文稿、图片、系统临时目录、Git Desk 调试输出，且不含隐藏目录）；'
                + '先把文件拷到其中一处，或由本人在环境变量 ' + IMPORT_ROOTS_ENV + ' 里加目录：' + source);
            if (await fs.lstat(source + '.meta').catch(() => null)) throw new Error('source 旁边有 .meta，导入可能带入已被占用的 uuid；只拷文件本身再导入：' + source);
            if (await this.isLfsPointer(source)) throw new Error('source 还是 Git LFS 指针，导入后不能用：' + source);
            await this.requireScope(args.taskId, rel, rel + '.meta');
            await this.assertTargetFree(rel);
            await this.requireFolder(rel);
            return { source, target, sha: sha256(await fs.readFile(source)) };
        });
        await this.host.request('asset-db', 'import-asset', plan.source, plan.target, { overwrite: false, rename: false });
        const placed = await this.host.request<AssetInfo | null>('asset-db', 'query-asset-info', plan.target, infoFields);
        const written = await this.fileHash(plan.target);
        if (typeof placed?.uuid !== 'string' || !placed.uuid || written !== plan.sha || !await this.metaHolds(plan.target, placed.uuid)) throw new Error('Creator 的导入结果和预期不符：' + plan.target + '；请到 Creator 核对，不要重试');
        return { source: plan.source, target: plan.target, uuid: placed.uuid, invalid: placed.invalid === true, sha256: written, note: '.meta 已由资源库生成，提交前用 git_desk_task_changes 核对' };
    }
    private async assetMeta(args: Record<string, unknown>): Promise<unknown> {
        const { url, rel, uuid } = await beforeWrite(async () => {
            const url = this.dbUrl(String(args.url));
            return { url, rel: this.relative(url), uuid: await this.resolveUuid({ url }) };
        });
        const snapshot = async () => {
            const meta = await this.host.request<Record<string, unknown> | null>('asset-db', 'query-asset-meta', uuid);
            const bytes = await fs.readFile(path.join(this.host.project, rel + '.meta'));
            const disk = JSON.parse(bytes.toString('utf8'));
            if (!disk || typeof disk !== 'object' || Array.isArray(disk) || !disk.uuid) throw new Error('磁盘上的 .meta 格式无效');
            // Creator adds display-only keys to some query results. Persisted fields, including subMetas, must match.
            const comparable = meta && { ...meta };
            if (comparable) for (const key of ['name', 'displayName', 'id']) if (!(key in disk)) delete comparable[key];
            const diskSha256 = sha256(bytes);
            const stale = stable(disk) !== stable(comparable);
            return { url, uuid, meta, sha256: stale ? null : diskSha256, ...(stale ? {
                stale: true, diskSha256, note: '资源库和磁盘 .meta 不一致，先刷新该资源并重新读取；本次读取不能用于保存',
            } : {}) };
        };
        if (args.meta === undefined) return beforeWrite(snapshot);
        await beforeWrite(async () => {
            this.host.assertIdle();
            await this.requireScope(args.taskId, rel + '.meta');
            if (!args.meta || typeof args.meta !== 'object' || Array.isArray(args.meta)) throw new Error(t('creator.tools.metaMustBeObject'));
            if (typeof args.expectedSha256 !== 'string') throw new Error('保存 .meta 必须提供 expectedSha256（不带 meta 读取时返回当前值）');
            await this.assertNoDraft(uuid, url);
            const current = await snapshot();
            if (current.stale) throw new ConflictBeforeWrite('资源库和磁盘 .meta 不一致；未写入。先刷新该资源并重新读取');
            if (current.sha256 !== args.expectedSha256) throw new ConflictBeforeWrite('磁盘上的 .meta 已被其他改动修改；请重新读取，未写入');
        });
        const result = await this.host.request<unknown>('asset-db', 'save-asset-meta', uuid, JSON.stringify(args.meta, null, 2));
        if (result === null) throw new Error('Creator 没有保存 ' + url + ' 的 .meta，结果未知；请到 Creator 核对，不要重试');
        const saved = await snapshot();
        const wanted = (args.meta as Record<string, unknown>).userData;
        const different = wanted !== undefined && stable(wanted) !== stable(saved.meta?.userData);
        return { ...saved, saved: true, ...(different ? { warning: '保存后读回的 userData 和传入的不完全一致；请核对' } : {}) };
    }
    // Who references an asset: Creator's query first, else a bounded text scan of scenes and prefabs.
    private async assetUsers(args: Record<string, unknown>): Promise<unknown> {
        const uuid = await this.resolveUuid(args);
        const limit = typeof args.limit === 'number' ? args.limit : 100;
        const plain = uuid.split('@')[0]!;
        try {
            const users = await this.host.request<unknown>('asset-db', 'query-asset-users', plain, 'all');
            if (Array.isArray(users)) return { uuid, source: 'asset-db', total: users.length, users: users.slice(0, limit) };
        } catch { /* fall through to the scan */ }
        const needles = [plain, compressUuid(plain), compressUuid(plain, true)];
        const users: Array<{ url: string; count: number }> = [];
        let scanned = 0;
        const root = path.join(this.host.project, 'assets');
        const walk = async (directory: string): Promise<void> => {
            for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
                if (scanned >= 5000 || users.length >= limit) return;
                const full = path.join(directory, entry.name);
                if (entry.isDirectory()) { await walk(full); continue; }
                if (!/\.(prefab|scene|anim|mtl|fire)$/i.test(entry.name)) continue;
                scanned++;
                const stat = await fs.stat(full); if (stat.size > 16 * 1024 * 1024) continue;
                const text = await fs.readFile(full, 'utf8');
                const count = needles.reduce((sum, needle) => sum + text.split(needle).length - 1, 0);
                if (count) users.push({ url: 'db://' + path.relative(this.host.project, full).split(path.sep).join('/'), count });
            }
        };
        await walk(root);
        return { uuid, source: 'scan', scanned, truncated: scanned >= 5000 || users.length >= limit, total: users.length, users };
    }
    private async projectLog(args: Record<string, unknown>): Promise<unknown> {
        const file = path.join(this.host.project, 'temp', 'logs', 'project.log');
        let stat; try { stat = await fs.stat(file); } catch { throw new Error('没有找到 Creator 项目日志：' + file); }
        const window = 4 * 1024 * 1024, start = Math.max(0, stat.size - window);
        const handle = await fs.open(file, 'r');
        let text: string;
        try { const buffer = Buffer.alloc(stat.size - start); await handle.read(buffer, 0, buffer.length, start); text = buffer.toString('utf8'); } finally { await handle.close(); }
        const lines = text.split(/\r?\n/); if (start > 0) lines.shift(); if (lines.length && lines[lines.length - 1] === '') lines.pop();
        const limit = typeof args.limit === 'number' ? args.limit : 50;
        const query = typeof args.query === 'string' ? args.query : '';
        let matcher: (line: string) => boolean = () => true;
        if (query) {
            if (args.regex === true) { let re: RegExp; try { re = new RegExp(query, 'i'); } catch (error) { throw new Error('正则无效：' + (error instanceof Error ? error.message : String(error))); } matcher = line => re.test(line); }
            else { const needle = query.toLowerCase(); matcher = line => line.toLowerCase().includes(needle); }
        }
        const matches: Array<{ line: number; text: string }> = [];
        const offset = start > 0 ? -1 : 0;
        lines.forEach((line, index) => { if (matcher(line)) matches.push({ line: index + 1 + offset, text: line.slice(0, 1000) }); });
        return { file, bytes: stat.size, modifiedAt: stat.mtime.toISOString(), windowBytes: Math.min(window, stat.size), matching: matches.length, truncated: matches.length > limit, entries: matches.slice(-limit),
            note: start > 0 ? t('creator.tools.logTailNote') : '' };
    }
    private async refresh(args: Record<string, unknown>): Promise<unknown> {
        const url = await beforeWrite(async () => {
            this.host.assertIdle();
            const url = typeof args.url === 'string' ? this.dbUrl(args.url) : 'db://assets';
            if (args.reimport !== true) return url;
            // A re-import can rewrite the .meta and make Creator reload the file, so it is held to the rules of a write.
            const rel = url.slice('db://'.length);
            if (typeof args.url !== 'string' || !rel.startsWith('assets/')) throw new Error('重导入要指定 db://assets 下的单个资源');
            await this.requireScope(args.taskId, rel + '.meta');
            const info = await this.info(await this.resolveUuid({ url }));
            if (info.isDirectory) throw new Error('重导入只支持单个资源，不支持目录：' + info.url);
            await this.assertNoDraft(info.uuid, info.url);
            if (await this.isLfsPointer(path.join(this.host.project, rel))) throw new Error('文件还是 Git LFS 指针，先拉取 LFS 对象：' + info.url);
            return url;
        });
        await this.scene.refreshing(url);
        await this.host.request('asset-db', args.reimport === true ? 'reimport-asset' : 'refresh-asset', url);
        const ready = await this.host.request<unknown>('asset-db', 'query-ready');
        if (ready === true) this.scene.refreshed(url);
        const drafts = await this.host.request<Array<{ name?: string; uuid?: string; dirty?: boolean }>>('scene', 'multi-scene-query').then(tabs => Array.isArray(tabs) ? tabs.filter(tab => tab.dirty).map(tab => tab.name || tab.uuid) : []).catch(() => []);
        return { refreshed: url, reimported: args.reimport === true, ready: ready === true, ...(drafts.length ? { warning: '这些标签有未保存改动，文件若有变化请先核对：' + drafts.join('、') } : {}) };
    }
    private async editorState(): Promise<unknown> {
        const state = await readEditorState((channel, message, ...args) => this.host.request(channel, message, ...args));
        const current = await this.host.request<unknown>('scene', 'query-current-scene');
        const ready = await this.host.request<unknown>('asset-db', 'query-ready');
        let currentUrl: string | null = null;
        if (typeof current === 'string' && current) { try { currentUrl = (await this.info(assetUuid(current))).url; } catch { currentUrl = null; } }
        return { project: this.host.project, dirty: state.dirty, prefabMode: state.scenes.some(scene => scene.type === 'prefab'),
            current: typeof current === 'string' ? current : null, currentUrl, scenes: state.scenes, assetDbReady: ready === true, gitRunning: this.host.gitRunning(),
            note: t('creator.tools.editorStateNote') };
    }
    private async diagnostics(args: Record<string, unknown>): Promise<unknown> {
        const limit = typeof args.limit === 'number' ? args.limit : 50;
        const result = await (this.host.typecheck ?? (() => runTsc(this.host.project)))();
        const diagnostics: Array<{ file: string; line: number; column: number; severity: string; code: string; message: string }> = [];
        for (const line of result.output.split(/\r?\n/)) {
            const match = diagnosticLine.exec(line.trim());
            if (match) diagnostics.push({ file: match[1]!, line: Number(match[2]), column: Number(match[3]), severity: match[4]!, code: match[5]!, message: match[6]!.slice(0, 500) });
        }
        const errors = diagnostics.filter(item => item.severity === 'error');
        // Killed by the time limit or a signal: the counts cover only what tsc printed before it stopped.
        // A non-zero exit with no diagnostic line (env's 127 when node is missing, a crashed entry) is not a check that ran.
        const abnormal = !result.timedOut && result.exitCode !== null && result.exitCode !== 0 && diagnostics.length === 0;
        const completed = !result.timedOut && result.exitCode !== null && !abnormal;
        return { command: result.command, exitCode: result.exitCode, timedOut: result.timedOut, completed, elapsedMs: result.elapsedMs, errorCount: errors.length, diagnosticCount: diagnostics.length,
            truncated: diagnostics.length > limit, diagnostics: diagnostics.slice(0, limit),
            unparsed: result.exitCode !== 0 && diagnostics.length === 0 ? result.output.slice(0, 2000) : '',
            note: completed ? t('creator.tools.diagnosticsNote')
                : abnormal ? 'tsc 以退出码 ' + result.exitCode + ' 异常结束且没有解析到任何带文件行列的诊断，类型检查没有完成，errorCount 不可信，不能当作无错误；原始输出见 unparsed。请确认 node 在 Creator 进程的 PATH 中、项目依赖完整，或在终端运行 npx tsc -p tsconfig.json --noEmit'
                : '类型检查没有跑完（' + (result.timedOut ? '超过时限被终止' : '进程被中断') + '），errorCount 不完整，不能当作无错误；请在终端运行 npx tsc -p tsconfig.json --noEmit' };
    }
    private async preview(args: Record<string, unknown>): Promise<unknown> {
        const action = typeof args.action === 'string' ? args.action : 'status';
        if (action === 'open') { this.host.assertIdle(); return { opened: true, message: await this.host.openDebugPreview(), ...(await this.previewStatus()) }; }
        return this.previewStatus();
    }
    private async previewStatus(): Promise<Record<string, unknown>> {
        let mode: string | null = null, modeError = '';
        try { const value = await this.host.profile('preview', 'preview.current.platform', 'local'); mode = typeof value === 'string' && value ? value : 'browser'; }
        catch (error) { modeError = error instanceof Error ? error.message : String(error); }
        let url: string | null = null, urlError = '';
        try { const value = await this.host.request<unknown>('preview', 'query-preview-url'); url = typeof value === 'string' && value ? value : null; }
        catch (error) { urlError = error instanceof Error ? error.message : String(error); }
        return { mode, modeError, url, urlError, debugPreviewOpen: await this.host.hasPanel('cocos-git-desk.debug-preview'),
            note: t('creator.tools.previewNote') };
    }
    // Screenshots go under the extension's own .cache (ignored by Git), never into temp/ or assets/.
    private async screenshot(args: Record<string, unknown>): Promise<unknown> {
        if (!this.host.capture) throw new RejectedBeforeWrite(t('creator.tools.screenshotUnsupported'));
        const panel = typeof args.panel === 'string' ? args.panel : undefined;
        const name = typeof args.fileName === 'string' ? args.fileName : (panel ? 'panel-' + panel.replace(/[^\w.-]+/g, '_') : 'editor') + '-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png';
        if (!/^[\w.-]+\.png$/i.test(name) || name.startsWith('.')) throw new RejectedBeforeWrite(t('creator.tools.pngFileName'));
        const shot = await this.host.capture({ panel });
        const directory = path.join(this.host.project, 'extensions', 'cocos-git-desk', '.cache', 'captures');
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        const file = path.join(directory, name);
        await fs.writeFile(file, shot.png, { mode: 0o600 });
        return { file, bytes: shot.png.length, title: shot.title, bounds: shot.bounds, scale: shot.scale, panel: panel ?? null,
            note: t('creator.tools.screenshotNote') };
    }
    // The general read channel into Creator: only query-style messages that cannot change the project.
    // Writes keep going through the dedicated tools, which carry task scope and validation.
    private async message(args: Record<string, unknown>): Promise<unknown> {
        const channel = String(args.channel), message = String(args.message);
        const list = await beforeWrite(() => {
            const allowed = messageAllowlist[channel];
            if (!allowed) throw new Error('不支持的频道：' + channel + '；可用：' + Object.keys(messageAllowlist).join('、'));
            // Opening and refreshing change what the editor holds, and their own tools carry the checks that needs.
            const own = channel === 'asset-db' ? ({ 'open-asset': 'creator_asset_open 或 creator_scene_open', 'refresh-asset': 'creator_assets_refresh' } as Record<string, string>)[message] : undefined;
            if (own) throw new Error(message + ' 不是只读查询，请用 ' + own);
            if (!allowed.includes(message)) throw new Error('频道 ' + channel + ' 不允许的消息：' + message + '；可用：' + allowed.join('、') + '。写类操作请用 creator_asset_write / creator_node_* / creator_property_set');
            const list = Array.isArray(args.args) ? args.args : [];
            if (list.length > 8) throw new Error(t('creator.tools.argsLimit'));
            return list;
        });
        const started = Date.now();
        const result = await beforeWrite(() => this.host.request<unknown>(channel, message, ...list));
        const text = JSON.stringify(result ?? null);
        const limit = 64 * 1024;
        if (text.length <= limit) return { channel, message, elapsedMs: Date.now() - started, result: result ?? null, truncated: false };
        return { channel, message, elapsedMs: Date.now() - started, result: null, resultText: text.slice(0, limit) + '…', truncated: true, bytes: text.length, note: t('creator.tools.resultTruncated') };
    }
    private projectRelative(value: string): string {
        if (value.startsWith('db://')) return value.slice('db://'.length);
        const relativeName = path.isAbsolute(value) ? path.relative(this.host.project, value) : value;
        return relativeName.split(path.sep).join('/').replace(/^\.\//, '');
    }
    // Node, component and property level difference of a prefab or scene between two versions, with
    // references resolved to node paths and asset urls so a review does not have to read raw JSON.
    private async prefabDiff(args: Record<string, unknown>): Promise<unknown> {
        if (!this.host.fileAt) throw new Error(t('creator.tools.fileVersionUnsupported'));
        const name = this.projectRelative(String(args.path));
        if (name.startsWith('../') || name === '..' || !/\.(prefab|scene)$/i.test(name)) throw new Error('只支持项目内的 .prefab 与 .scene：' + name);
        const revision = (value: unknown, fallback: string) => { if (value === undefined) return fallback; const text = String(value); if (!/^[A-Za-z0-9_./~^@{}:-]{1,64}$/.test(text) || text.startsWith('-')) throw new Error('无效的版本：' + text); return text; };
        const left = revision(args.left, 'HEAD'), right = revision(args.right, 'worktree');
        const limit = typeof args.limit === 'number' ? args.limit : 200;
        const [before, after] = await Promise.all([this.host.fileAt(name, left), this.host.fileAt(name, right)]);
        if (before === null && after === null) throw new Error('两个版本都没有这个文件：' + name);
        const leftObjects = before === null ? [] : parseSerialized(before), rightObjects = after === null ? [] : parseSerialized(after);
        const references = collectReferences([leftObjects, rightObjects]);
        const assetLabels = new Map<string, string>(), typeLabels = new Map<string, string>();
        const lookup = async (uuid: string) => { try { return await this.host.request<AssetInfo | null>('asset-db', 'query-asset-info', uuid, ['url', 'name']); } catch { return null; } };
        for (const uuid of references.uuids.slice(0, 80)) { const info = await lookup(uuid); if (info?.url) assetLabels.set(uuid, info.url.replace(/^db:\/\/assets\//, '')); }
        for (const type of references.types.slice(0, 80)) { const uuid = decompressUuid(type); const info = uuid ? await lookup(uuid) : null; if (info?.name) typeLabels.set(type, info.name.replace(/\.(ts|js)$/i, '')); }
        const diff = diffSerialized(leftObjects, rightObjects, { limit, labelAsset: uuid => assetLabels.get(uuid), labelType: type => typeLabels.get(type) });
        return { path: name, leftRevision: left, rightRevision: right, leftMissing: before === null, rightMissing: after === null, ...diff,
            note: t('creator.tools.prefabDiffNote') };
    }
    private async languageKeys(args: Record<string, unknown>): Promise<unknown> {
        if (!this.host.languageKeys) throw new Error(t('creator.tools.languageKeysUnsupported'));
        const keys = Array.isArray(args.keys) ? args.keys.map(String) : undefined;
        const paths = Array.isArray(args.paths) ? args.paths.map(item => this.projectRelative(String(item))) : undefined;
        const since = typeof args.since === 'string' ? args.since : undefined;
        if (since !== undefined && (!/^[A-Za-z0-9_./~^@{}-]{1,64}$/.test(since) || since.startsWith('-'))) throw new Error('无效的版本：' + since);
        const csv = args.csv === 'all' ? 'all' : args.csv === 'missing' || args.csv === true;
        return this.host.languageKeys({ ...(keys?.length ? { keys } : {}), ...(paths?.length ? { paths } : {}), ...(since ? { since } : {}), history: args.history !== false, csv, ...(typeof args.limit === 'number' ? { limit: args.limit } : {}) });
    }
    private async metaCheck(args: Record<string, unknown>): Promise<unknown> {
        if (!this.host.metaCheck) throw new Error(t('creator.tools.metaCheckUnsupported'));
        const scope = args.scope === 'index' ? 'index' : 'worktree';
        const paths = Array.isArray(args.paths) ? args.paths.map(item => this.projectRelative(String(item))) : undefined;
        if (paths?.some(item => item.startsWith('../') || item === '..')) throw new Error(t('creator.tools.pathsInProject'));
        return this.host.metaCheck({ scope, ...(paths?.length ? { paths } : {}) });
    }
    private async reload(args: Record<string, unknown>): Promise<unknown> {
        if (!this.host.reloadExtension) throw new Error(t('creator.tools.reloadUnsupported'));
        this.host.assertIdle();
        const name = typeof args.name === 'string' ? args.name : 'cocos-git-desk';
        const result = await this.host.reloadExtension(name);
        return { ...result, note: name === 'cocos-git-desk' ? t('creator.tools.reloadSelfNote') : '已安排重载 ' + name };
    }

}

// The project's own no-emit check: root tsconfig with the TypeScript the repository installs.
// The time limit stays below the 120 s the MCP adapter and the bridge wait for a reply, so a slow check still reports.
export async function runTsc(project: string, timeoutMs = 110000, platform: string = process.platform): Promise<TypecheckResult> {
    const binary = path.join(project, 'node_modules', '.bin', 'tsc');
    try { await fs.access(binary); } catch { throw new Error(t('creator.tools.tscMissing')); }
    const args = ['-p', 'tsconfig.json', '--noEmit', '--pretty', 'false'];
    // On Windows the extensionless .bin/tsc is a shell script and cannot be started directly, and newer Node refuses
    // to start tsc.cmd without a shell; run the compiler's own entry with node from PATH, as tsc.cmd itself does.
    let file = binary, argv = args;
    if (platform === 'win32') {
        const entry = path.join(project, 'node_modules', 'typescript', 'bin', 'tsc');
        try { await fs.access(entry); } catch { throw new Error('项目没有安装 TypeScript（缺少 node_modules/typescript/bin/tsc），请先在项目根目录安装依赖'); }
        file = 'node'; argv = [entry, ...args];
    }
    const started = Date.now();
    return new Promise((resolve, reject) => {
        execFile(file, argv, { cwd: project, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, FORCE_COLOR: '0' } }, (error, stdout, stderr) => {
            const code = error ? (error as { code?: unknown }).code : 0;
            // A string code (ENOENT, EACCES, EINVAL, output limit) means tsc never ran to an exit: that is not a clean check.
            if (typeof code === 'string') {
                reject(new Error(code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'tsc 输出超过 32 MiB 被终止，类型检查没有完成；请在终端运行 npx tsc -p tsconfig.json --noEmit 查看'
                    : '类型检查没有运行：无法启动 tsc（' + code + '：' + (error as Error).message.slice(0, 300) + '）。请确认 node 在 Creator 进程的 PATH 中、项目根目录已安装依赖，或在终端运行 npx tsc -p tsconfig.json --noEmit'));
                return;
            }
            const killed = !!error && (error as NodeJS.ErrnoException & { killed?: boolean }).killed === true;
            resolve({ command: 'tsc ' + args.join(' '), exitCode: typeof code === 'number' ? code : null,
                output: String(stdout) + (stderr ? '\n' + String(stderr) : ''), elapsedMs: Date.now() - started, timedOut: killed });
        });
    });
}
