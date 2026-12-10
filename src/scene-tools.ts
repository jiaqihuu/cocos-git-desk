import { t } from './i18n';
import { AsyncLocalStorage } from 'async_hooks';
import { assetUuid } from './runtime-inspector-assets';
import { validateToolArgs } from './preview-debug';
import { ConflictBeforeWrite, RejectedBeforeWrite, beforeWrite } from './tool-errors';
import { clearedReferences, parseSerialized } from './prefab-diff';
export declare const gitDeskModuleRevision: string | undefined;

export interface SceneHost {
    request<T = unknown>(channel: string, message: string, ...args: unknown[]): Promise<T>;
    assertIdle(): void;
    taskPaths(taskId: string): Promise<string[] | null>;
    // 把工程相对路径加进任务（git_desk_task_extend 的同一段代码），返回实际新加入的路径；没有时目标不在范围就拒绝。
    extendTask?(taskId: string, paths: string[]): Promise<string[]>;
}
// 一次工具调用里自动加进任务的路径；调用结束时写进回复的 taskScopeExtended，让调用方知道任务范围变了。
const scopeNotes = new AsyncLocalStorage<{ taskId?: string; added: string[] }>();
export async function withScopeNotes(work: () => Promise<unknown>): Promise<unknown> {
    const note: { taskId?: string; added: string[] } = { added: [] };
    const result = await scopeNotes.run(note, work);
    if (!note.added.length || !result || typeof result !== 'object' || Array.isArray(result)) return result;
    return { ...result as Record<string, unknown>, taskScopeExtended: { taskId: note.taskId, added: note.added,
        note: '目标原本不在任务范围内，已自动加入任务（原始基线保留；新加入的文件按加入时的状态记录）。提交时这些文件会随任务一起检查。' } };
}
// 编辑器写工具的范围核对：没给 taskId 就不核对；给了而目标不在范围内时自动扩展任务并记下来。
// 任务不存在、已失效（分支或相关提交变了）照旧拒绝；磁盘哈希和草稿检查在各工具里另做，不受影响。
export async function ensureTaskScope(host: SceneHost, taskId: unknown, rels: string[]): Promise<void> {
    if (taskId === undefined) return;
    if (typeof taskId !== 'string' || !taskId) throw new Error('taskId 必须是非空字符串；不需要任务时省略它');
    const paths = await host.taskPaths(taskId);
    if (!paths) throw new Error('任务不存在或已归档：' + taskId);
    const missing = [...new Set(rels.filter(rel => !paths.includes(rel)))];
    if (!missing.length) return;
    if (!host.extendTask) throw new Error('目标不在任务范围内：' + missing.join('、') + '；先用 git_desk_task_extend 扩展任务范围（子模块任务要传 repo，路径相对子模块）');
    const added = await host.extendTask(taskId, missing);
    const store = scopeNotes.getStore();
    if (store) { store.taskId = taskId; for (const name of added) if (!store.added.includes(name)) store.added.push(name); }
}
// What the tools need to know about the files behind asset urls; null when the file is not there.
export interface SceneDisk {
    hash(url: string): Promise<string | null>;
    mtime(url: string): Promise<number | null>;
    exists(url: string): Promise<boolean>;
    read(url: string): Promise<string | null>;
}
interface ToolSchema { name: string; inputSchema: { properties: Record<string, any>; required?: string[] }; }
interface TreeNode { uuid?: string; name?: string; active?: boolean; type?: string; readonly?: boolean; locked?: boolean; components?: unknown; prefab?: { assetUuid?: string; uuid?: string; state?: number; isNested?: boolean; isAddedChild?: boolean } | null; children?: TreeNode[]; [key: string]: unknown; }
interface Baseline { sha: string; startedDirty: boolean; url: string; }
interface OpenScene { uuid: string; url: string; rel: string; taskId?: string; candidate?: Baseline; dirty?: boolean | null; }
interface Located { node: TreeNode; parent: TreeNode | null; index: number; }
export const sceneToolNames = new Set(['creator_scene_tree', 'creator_node_inspect', 'creator_node_create', 'creator_node_remove', 'creator_node_move', 'creator_node_duplicate', 'creator_component_add', 'creator_component_remove', 'creator_property_set', 'creator_scene_save', 'creator_scene_open', 'creator_scene_close', 'creator_prefab_instantiate', 'creator_prefab_create', 'creator_prefab_instance']);
const textLimit = 500, arrayLimit = 50, treeBytes = 200 * 1024;
// Creator wraps an edited prefab as <name>-scene / should_hide_in_hierarchy / <prefab root>.
const prefabHolder = 'should_hide_in_hierarchy';
const unsavedNote = t('creator.tools.unsavedInMemory');
const notDirtyWarning = 'Creator 没有把这次改动标记为待保存，creator_scene_save 不会写入它；请到 Creator 核对';
// These components keep generated children that query-node-tree hides, so tree positions do not match the real child array.
const hiddenChildComponents = ['cc.RichText', 'sp.Skeleton', 'dragonBones.ArmatureDisplay', 'cc.Terrain'];
const componentUuid = (component: Record<string, any>) => String(component?.value?.uuid?.value ?? component?.value?.uuid ?? '');
const prefabAsset = (node: TreeNode) => node.prefab && typeof node.prefab === 'object' ? String(node.prefab.assetUuid || node.prefab.uuid || '') : '';
// Creator's node dump wraps every property as {value, type, ...}.
const isDump = (value: unknown): value is { value: unknown } => !!value && typeof value === 'object' && !Array.isArray(value) && 'value' in value && ('type' in value || 'default' in value || 'readonly' in value);
function unwrapDump(value: unknown, depth = 0): unknown {
    if (isDump(value)) return unwrapDump(value.value, depth);
    if (depth > 12 || !value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(item => unwrapDump(item, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unwrapDump(item, depth + 1)]));
}
// The plain value a creator_property_set path points at. Not every settable path is in the dump (eulerAngles is not),
// so a path that is not found says nothing about whether it can be set.
function valueAt(dump: unknown, path: string): { found: boolean; value?: unknown } {
    let at: unknown = dump;
    for (const key of path.split('.')) {
        while (isDump(at)) at = at.value;
        if (!at || typeof at !== 'object' || !(key in at)) return { found: false };
        at = (at as Record<string, unknown>)[key];
    }
    return { found: true, value: unwrapDump(at) };
}
// An unset reference reads back as {uuid: ''}.
const blank = (value: unknown) => value === undefined || value === null || (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 && 'uuid' in value && !(value as { uuid?: unknown }).uuid);
// exact: the same keys on both sides, for deciding that a write would change nothing. Otherwise only what was asked for
// is compared, since Creator may hold more than was sent.
function sameValue(wanted: unknown, actual: unknown, tolerance: number, exact: boolean): boolean {
    if (blank(wanted) && blank(actual)) return true;
    if (typeof wanted === 'number' && typeof actual === 'number') return Math.abs(wanted - actual) <= tolerance * Math.max(1, Math.abs(wanted), Math.abs(actual));
    if (!wanted || !actual || typeof wanted !== 'object' || typeof actual !== 'object') return wanted === actual;
    if (Array.isArray(wanted) !== Array.isArray(actual)) return false;
    const keys = Object.keys(wanted);
    if (exact && keys.length !== Object.keys(actual).length) return false;
    return keys.every(key => key in actual && sameValue((wanted as Record<string, unknown>)[key], (actual as Record<string, unknown>)[key], tolerance, exact));
}
const shown = (value: unknown) => { const text = JSON.stringify(value) ?? 'undefined'; return text.length > 200 ? text.slice(0, 200) + '…' : text; };

// Editor-side scene and prefab editing through Creator's scene messages, as the 3.8.8 editor itself
// does it. Every write takes a Git Desk task: the scene or prefab currently open must be inside that
// task, an undo step is taken first, and nothing is saved unless creator_scene_save is called.
export class SceneTools {
    // The file behind each open scene as it was when its current editing session started.
    private baselines = new Map<string, Baseline>();
    // File versions known to match what the editor holds, or already reported once as possibly stale.
    private settled = new Map<string, string>();
    // A refresh can update the asset database while a dirty tab still holds the old file.
    // Only a clean open/edit or a confirmed save establishes a hash for taking over a manual draft.
    private cleanFiles = new Map<string, { url: string; sha: string }>();
    private reported = new Map<string, { sha: string; url: string }>();
    // Tabs holding unsaved edits on top of a file older than the one on disk. Only a person can choose a side, so a
    // refresh does not release these: they go when the tab is clean again or closed.
    private behind = new Map<string, string>();
    private openedUuid: string | undefined;
    private lastEdited = new Map<string, { uuid: string; url: string }>();
    constructor(private host: SceneHost, private schemas: ToolSchema[], private disk?: SceneDisk) {}
    async call(name: string, input: unknown): Promise<unknown> {
        const args = validateToolArgs(this.schemas.find(tool => tool.name === name), input);
        return withScopeNotes(() => this.dispatch(name, args));
    }
    private async dispatch(name: string, args: Record<string, unknown>): Promise<unknown> {
        switch (name) {
            case 'creator_scene_tree': return beforeWrite(() => this.tree(args));
            case 'creator_node_inspect': return beforeWrite(() => this.inspect(args));
            case 'creator_node_create': return this.createNode(args);
            case 'creator_node_remove': return this.removeNode(args);
            case 'creator_node_move': return this.moveNode(args);
            case 'creator_node_duplicate': return this.duplicateNode(args);
            case 'creator_component_add': return this.addComponent(args);
            case 'creator_component_remove': return this.removeComponent(args);
            case 'creator_property_set': return this.setProperty(args);
            case 'creator_scene_save': return this.save(args);
            case 'creator_scene_open': return this.open(args);
            case 'creator_scene_close': return this.close(args);
            case 'creator_prefab_instantiate': return this.instantiate(args);
            case 'creator_prefab_create': return this.createPrefab(args);
            case 'creator_prefab_instance': return this.prefabInstance(args);
            default: throw new RejectedBeforeWrite('未知工具：' + name);
        }
    }
    // Creator announces no save of its own. A person's save shows up as the file of the open scene changing while it holds
    // no unsaved edits. A change with edits pending, like a pull, keeps the baseline so that saving still refuses.
    async assetChanged(uuid: string): Promise<void> {
        const baseline = this.baselines.get(uuid);
        const known = this.cleanFiles.get(uuid);
        if (known && this.disk && await this.disk.hash(known.url) !== known.sha && this.cleanFiles.get(uuid) === known) this.cleanFiles.delete(uuid);
        if (!baseline || await this.host.request<unknown>('scene', 'query-current-scene') !== uuid) return;
        if ((await this.dirty()) !== false) return;
        // The notice for an earlier save can arrive after the next edit took its baseline from that same file.
        if (this.disk && await this.disk.hash(baseline.url) === baseline.sha) return;
        this.baselines.delete(uuid);
    }
    // Creator lists only the current scene or prefab. A prefab that is not listed is closed. A scene that is not listed may
    // still be loaded under an open prefab, so what is remembered of it goes only when another scene has taken its place.
    async sceneClosed(): Promise<void> {
        const tabs = await this.host.request<Array<{ uuid?: string; type?: string }>>('scene', 'multi-scene-query');
        if (!Array.isArray(tabs)) return;
        const replaced = tabs.some(tab => tab.type === 'scene');
        const gone = (uuid: string, url: string | undefined) => !tabs.some(tab => tab.uuid === uuid) && (replaced || !url || !/\.scene$/i.test(url));
        for (const [uuid, baseline] of this.baselines) if (gone(uuid, baseline.url)) this.baselines.delete(uuid);
        for (const [uuid, url] of this.behind) if (gone(uuid, url)) this.behind.delete(uuid);
        for (const [uuid, known] of this.cleanFiles) if (gone(uuid, known.url)) this.cleanFiles.delete(uuid);
    }
    // After a refresh the asset record no longer shows that a file is newer than what a tab with unsaved edits holds,
    // so that is noted before the refresh goes out.
    async refreshing(url: string): Promise<void> {
        if (!this.disk) return;
        try {
            const scene = await this.current(), target = url.replace(/\/+$/, '');
            if (scene.url !== target && !scene.url.startsWith(target + '/')) return;
            if (this.baselines.has(scene.uuid) || (await this.dirty()) === false) return;
            if (await this.newerOnDisk(scene.uuid, scene.url)) this.behind.set(scene.uuid, scene.url);
        } catch { /* nothing open, or its state cannot be read: nothing to note */ }
    }
    // 刷新一个资源不能解除其他场景的过期保护，目录范围按完整路径段匹配。
    refreshed(url: string): void {
        const target = url.replace(/\/+$/, '');
        for (const [uuid, reported] of this.reported) {
            if (reported.url !== target && !reported.url.startsWith(target + '/')) continue;
            this.settled.set(uuid, reported.sha);
            this.reported.delete(uuid);
        }
    }
    // A tab the tools themselves opened was not switched behind the task's back.
    opened(uuid: string): void { this.openedUuid = uuid; }
    async recordCleanOpen(uuid: string, url: string, prior: string | null): Promise<void> {
        this.cleanFiles.delete(uuid);
        if (!prior || !this.disk || (await this.dirty()) !== false) return;
        const gap = await this.ahead(uuid, url).catch(() => null);
        if (gap === null || Math.abs(gap) > 1 || await this.disk.hash(url) !== prior) return;
        if (await this.host.request<unknown>('scene', 'query-current-scene') === uuid) this.cleanFiles.set(uuid, { url, sha: prior });
    }
    // The open scene or prefab, as an asset url; writes are only allowed when it lies inside the task.
    private async current(): Promise<OpenScene> {
        const uuid = await this.host.request<unknown>('scene', 'query-current-scene');
        if (typeof uuid !== 'string' || !uuid) throw new Error(t('creator.tools.noOpenScene'));
        const info = await this.host.request<{ url?: string } | null>('asset-db', 'query-asset-info', uuid, ['uuid', 'url']);
        if (!info || typeof info.url !== 'string' || !info.url.startsWith('db://')) throw new Error('无法确定当前场景对应的资源：' + uuid);
        return { uuid, url: info.url, rel: info.url.slice('db://'.length) };
    }
    private expectScene(scene: OpenScene, expected: unknown): void {
        if (typeof expected === 'string' && expected !== scene.uuid && expected !== scene.url && expected !== scene.rel) throw new ConflictBeforeWrite('当前打开的是 ' + scene.url + '，不是 expectedScene（' + expected + '）；未写入');
    }
    // unlessClean: a save with nothing to write needs neither the task's scope nor the tab it last edited.
    private async guard(args: Record<string, unknown>, unlessClean = false): Promise<OpenScene> {
        return beforeWrite(async () => {
            this.host.assertIdle();
            const taskId = args.taskId;
            if (taskId !== undefined && (typeof taskId !== 'string' || !taskId)) throw new Error('taskId 必须是非空字符串；不需要任务时省略它');
            const scene = await this.current();
            this.expectScene(scene, args.expectedScene);
            // 没有任务时也按“无任务”这一组记下上次改的标签，切标签的保护照常生效。
            scene.taskId = typeof taskId === 'string' ? taskId : '';
            if (unlessClean && (scene.dirty = await this.dirty()) === false) return scene;
            const last = this.lastEdited.get(scene.taskId);
            if (args.expectedScene === undefined && last && last.uuid !== scene.uuid && this.openedUuid !== scene.uuid) throw new ConflictBeforeWrite((scene.taskId ? '这个任务' : '（未带任务的编辑）') + '上次改的是 ' + last.url + '，现在打开的是 ' + scene.url + '，可能有人切了标签；用 creator_scene_open 切回去，或确实要改当前这个就传 expectedScene');
            // 当前场景不在任务范围内时自动加入任务（回复里 taskScopeExtended 说明）；切标签的情况已由上面的检查拦下。
            await ensureTaskScope(this.host, taskId, [scene.rel]);
            return scene;
        });
    }
    // Every edit starts here. The file as it is when an editing session starts is compared again at save: if it changed
    // on disk since (a pull, another tool), saving would silently overwrite that.
    private async editing(args: Record<string, unknown>): Promise<OpenScene> {
        const scene = await this.guard(args);
        return beforeWrite(async () => {
            const dirty = scene.dirty = await this.dirty();
            if (!this.disk) return scene;
            if (dirty === false) this.behind.delete(scene.uuid);
            if (dirty !== false && this.baselines.has(scene.uuid)) return scene;
            const sha = await this.disk.hash(scene.url);
            if (sha === null) throw new ConflictBeforeWrite('磁盘上找不到 ' + scene.url + '，可能已被删除；先用 creator_assets_refresh 刷新并确认，未写入');
            if (dirty === false) {
                await this.assertNotStale(scene.uuid, scene.url, sha);
                this.cleanFiles.set(scene.uuid, { url: scene.url, sha });
            } else await this.assertNotBehind(scene, sha);
            scene.candidate = { sha, startedDirty: dirty !== false, url: scene.url };
            return scene;
        });
    }
    // How far the file is ahead of Creator's record of it; null when either side cannot be read.
    private async ahead(uuid: string, url: string): Promise<number | null> {
        const info = await this.host.request<{ mtime?: unknown } | null>('asset-db', 'query-asset-info', uuid, ['uuid', 'mtime']);
        const known = info?.mtime, actual = await this.disk!.mtime(url);
        return typeof known === 'number' && actual !== null ? actual - known : null;
    }
    private async newerOnDisk(uuid: string, url: string): Promise<boolean> { return (await this.ahead(uuid, url) ?? 0) > 2000; }
    // A pull while Creator is in the background leaves the open tab holding the old file, and saving it would put the old
    // file back. A record in the asset database older than the file is the sign. A refresh always lets editing continue,
    // so a wrong reading of that record can never block it for good.
    private async assertNotStale(uuid: string, url: string, sha: string): Promise<void> {
        if (!this.disk) return;
        const prior = this.settled.get(uuid);
        if (prior === sha) return;
        // Creator's record matches the file exactly once it has saved or imported it. When another version of this file
        // was the one known to match, any gap means the file was replaced outside, also with an older or barely newer date.
        const gap = await this.ahead(uuid, url);
        if (gap === null || (prior === undefined ? gap <= 2000 : Math.abs(gap) <= 1)) { this.settled.set(uuid, sha); return; }
        this.reported.set(uuid, { sha, url });
        throw new ConflictBeforeWrite('磁盘上的 ' + url + (gap > 0 ? ' 比 Creator 记录的新' : ' 比 Creator 记录的旧，像是被换成了别的版本') + '，打开的内容可能和它不一致（比如刚在别处拉取过）；未写入。先用 creator_assets_refresh 刷新这个文件，再重新读取节点树');
    }
    // The same sign on a tab that already holds unsaved edits nobody recorded the start of: the tab is an older version
    // plus those edits, and saving it puts that over the newer file. A refresh cannot settle this.
    private async assertNotBehind(scene: OpenScene, sha?: string | null): Promise<void> {
        if (!this.disk) return;
        if (this.behind.has(scene.uuid) || await this.newerOnDisk(scene.uuid, scene.url)) {
            this.behind.set(scene.uuid, scene.url);
            throw new ConflictBeforeWrite('磁盘上的 ' + scene.url + ' 比 Creator 记录的新，打开的内容还带着未保存改动；现在保存会用旧内容盖掉磁盘上的新内容，未写入，刷新也解除不了。请由用户决定在 Creator 里保留哪一边');
        }
        const known = this.cleanFiles.get(scene.uuid);
        if (!known || known.sha !== (sha ?? await this.disk.hash(scene.url))) throw new ConflictBeforeWrite('无法确认 ' + scene.url + ' 的未保存改动基于当前磁盘版本（可能在扩展重载前就已开始编辑）。未写入；请在 Creator 核对并保存或放弃草稿，再继续编辑');
    }
    private remember(scene: OpenScene): void {
        if (scene.candidate) this.baselines.set(scene.uuid, scene.candidate);
        if (scene.taskId !== undefined) this.lastEdited.set(scene.taskId, { uuid: scene.uuid, url: scene.url });
    }
    private beginRecording(uuids: unknown[], options?: Record<string, unknown>): Promise<unknown> {
        return beforeWrite(async () => {
            const recording = await this.host.request<unknown>('scene', 'begin-recording', uuids, ...(options ? [options] : []));
            if (!recording) throw new Error('Creator 未开始改动录制；未执行写入');
            return recording;
        });
    }
    private async finishRecording(message: 'end-recording' | 'cancel-recording', recording: unknown): Promise<{ refused: boolean; failed?: string }> {
        try { return { refused: await this.host.request<unknown>('scene', message, recording) === false }; }
        catch (error) { return { refused: false, failed: error instanceof Error ? error.message : String(error) }; }
    }
    private static noteRecording(error: unknown, failed: string | undefined): void {
        if (failed && error instanceof Error) error.message += '（录制没有正常结束，撤销可能不对：' + failed + '）';
    }
    // Edits follow Creator's inspector: record around the change so it reaches the undo queue and the dirty flag, then
    // confirm the result from the scene itself. A change that never reached the dirty flag would be dropped by the next
    // save, so that counts as a failure. A change that reports nothing happened withdraws its recording. Unlike the
    // inspector's single messages these read the tree in between, so the recording is ended here and not by the next frame.
    private async structural<T>(scene: OpenScene, uuids: unknown[], change: () => Promise<T>, confirm: (result: T) => Promise<Record<string, unknown>>): Promise<unknown> {
        const recording = await this.beginRecording(uuids, { auto: false });
        let result: T;
        try { result = await change(); }
        catch (error) {
            const rejected = error instanceof RejectedBeforeWrite;
            if (!rejected) this.remember(scene);
            // 写入异常也要结束录制，保留可能已经发生的改动供检查和撤销。
            SceneTools.noteRecording(error, (await this.finishRecording(rejected ? 'cancel-recording' : 'end-recording', recording)).failed);
            // Creator can leave a change in place where it reports none: the scene turning unsaved here is the sign.
            if (rejected && scene.dirty === false && await this.dirty() === true) {
                this.remember(scene);
                throw new Error(error.message.replace('，什么都没变', '') + '；但场景被标成了有未保存改动，实际可能有变化，请到 Creator 核对，不要重试');
            }
            throw error;
        }
        this.remember(scene);
        const finish = await this.finishRecording('end-recording', recording);
        if (finish.failed) throw new Error('改动已生效，但录制没有正常结束（' + finish.failed + '），撤销可能不对；请到 Creator 核对，不要重试');
        const outcome = await confirm(result);
        const dirty = await this.dirty();
        if (dirty !== true) throw new Error('Creator 没有把这次改动标记为待保存（dirty=' + dirty + '），保存时可能丢失；请到 Creator 核对，不要重试');
        return { ...outcome, scene: scene.url, dirty, ...(finish.refused ? { warning: 'Creator 没有确认这次录制，撤销可能不是一步' } : {}), note: unsavedNote };
    }
    private async dirty(): Promise<boolean | null> { try { const value = await this.host.request<unknown>('scene', 'query-dirty'); return typeof value === 'boolean' ? value : null; } catch { return null; } }
    private async roots(): Promise<TreeNode[]> {
        const root = await this.host.request<TreeNode | TreeNode[] | null>('scene', 'query-node-tree');
        if (!root) throw new Error(t('creator.tools.noSceneTree'));
        return Array.isArray(root) ? root : [root];
    }
    private find(nodes: TreeNode[], uuid: unknown, parent: TreeNode | null = null): Located | null {
        for (let index = 0; index < nodes.length; index++) {
            const node = nodes[index]!;
            if (node.uuid === uuid) return { node, parent, index };
            const found = this.find(Array.isArray(node.children) ? node.children : [], uuid, node);
            if (found) return found;
        }
        return null;
    }
    private isPrefabWrapper(node: TreeNode, scene: OpenScene): boolean {
        return node.name === prefabHolder || (node.type === 'cc.Scene' && /\.prefab$/i.test(scene.url));
    }
    // The scene root, and in prefab mode the prefab root and its hidden holder, have no position of their own.
    private movable(roots: TreeNode[], uuid: unknown, scene: OpenScene, action: string): Located & { parent: TreeNode } {
        const found = this.find(roots, uuid);
        if (!found) throw new Error('节点不存在：' + String(uuid));
        const { parent } = found;
        if (!parent || this.isPrefabWrapper(found.node, scene) || this.isPrefabWrapper(parent, scene)) throw new Error('场景根节点和 Prefab 根节点不能' + action + '：' + String(found.node.name ?? uuid));
        if (found.node.readonly === true) throw new Error('节点是只读的，不能' + action + '：' + String(found.node.name ?? uuid));
        return { ...found, parent };
    }
    private targetParent(roots: TreeNode[], uuid: unknown, scene: OpenScene): TreeNode {
        const node = this.find(roots, uuid)?.node;
        if (!node) throw new Error('目标父节点不存在：' + String(uuid));
        if (this.isPrefabWrapper(node, scene)) throw new Error('不能放到 Prefab 根节点之外');
        if (node.readonly === true) throw new Error('目标父节点是只读的：' + String(node.name ?? uuid));
        return node;
    }
    private async createNode(args: Record<string, unknown>): Promise<unknown> {
        const scene = await this.editing(args);
        await beforeWrite(async () => this.targetParent(await this.roots(), args.parent, scene));
        return this.structural(scene, [args.parent], async () => this.createdUuid(await this.host.request<unknown>('scene', 'create-node', { parent: args.parent, name: args.name })), async uuid => {
            await this.confirmParent(uuid, args.parent);
            return { created: uuid, parent: args.parent, name: args.name };
        });
    }
    private createdUuid(created: unknown): string {
        const uuid = Array.isArray(created) ? created[0] : created;
        if (typeof uuid !== 'string' || !uuid) throw new RejectedBeforeWrite('Creator 没有创建新节点，什么都没变；检查父节点和参数');
        return uuid;
    }
    private async confirmParent(uuid: string, parent: unknown): Promise<TreeNode> {
        const found = this.find(await this.roots(), uuid);
        if (found?.parent?.uuid !== parent) throw new Error('新节点 ' + uuid + ' 不在指定的父节点下（现在是 ' + String(found?.parent?.uuid ?? t('panel.unknown')) + '）；请到 Creator 核对，不要重试');
        return found!.node;
    }
    private async removeNode(args: Record<string, unknown>): Promise<unknown> {
        const scene = await this.editing(args);
        const parent = await beforeWrite(async () => this.movable(await this.roots(), args.uuid, scene, t('panel.html.working-status.option4')).parent);
        return this.structural(scene, [parent.uuid, args.uuid], async () => {
            await this.host.request('scene', 'remove-node', { uuid: args.uuid });
            if (this.find(await this.roots(), args.uuid)) throw new RejectedBeforeWrite('Creator 没有删除这个节点（Prefab 实例内部的节点可能被过滤），节点还在，什么都没变');
        }, async () => ({ removed: args.uuid, parent: parent.uuid }));
    }
    private async moveNode(args: Record<string, unknown>): Promise<unknown> {
        const scene = await this.editing(args);
        const plan = await beforeWrite(async () => {
            if (args.parent === undefined && args.siblingIndex === undefined) throw new Error('parent 和 siblingIndex 至少提供一个');
            const roots = await this.roots();
            const found = this.movable(roots, args.uuid, scene, '移动');
            const to = args.parent === undefined ? found.parent : this.targetParent(roots, args.parent, scene);
            const reparent = to.uuid !== found.parent.uuid;
            if (reparent && typeof args.keepWorldTransform !== 'boolean') throw new Error('改父节点必须明确 keepWorldTransform：true 保持世界坐标，false 保持本地坐标');
            if (reparent && this.find([found.node], to.uuid)) throw new Error('不能把节点移到自己或自己的子节点下');
            const count = Array.isArray(to.children) ? to.children.length : 0, last = reparent ? count : count - 1;
            const index = typeof args.siblingIndex === 'number' ? args.siblingIndex : reparent ? last : found.index;
            if (index > last) throw new Error('siblingIndex 超出范围，目标位置最大为 ' + last);
            const reorder = reparent ? index !== last : index !== found.index;
            const hidden = reorder ? hiddenChildComponents.find(type => JSON.stringify(to.components ?? '').includes(type)) : undefined;
            if (hidden) throw new Error('目标父节点带 ' + hidden + '，它有隐藏的子节点，节点树里的位置和实际顺序对不上，不能调序');
            return { from: found.parent.uuid, fromIndex: found.index, to: to.uuid, reparent, reorder, index };
        });
        const previous = { parent: plan.from, siblingIndex: plan.fromIndex };
        if (!plan.reparent && !plan.reorder) return { moved: false, node: args.uuid, parent: plan.to, siblingIndex: plan.index, previous, scene: scene.url, note: '节点已在目标位置，未改动' };
        return this.structural(scene, [...new Set([args.uuid, plan.from, plan.to])], async () => {
            if (plan.reparent) await this.host.request('scene', 'set-parent', { parent: plan.to, uuids: [args.uuid], keepWorldTransform: args.keepWorldTransform });
            const at = this.find(await this.roots(), args.uuid);
            if (at && at.parent?.uuid === plan.from && plan.reparent) throw new RejectedBeforeWrite('Creator 没有移动这个节点（Prefab 实例内部的节点可能被过滤），节点还在原处，什么都没变');
            if (!at || at.parent?.uuid !== plan.to) throw new Error('移动后节点不在目标父节点下（现在是 ' + String(at?.parent?.uuid ?? t('panel.unknown')) + '）；请到 Creator 核对，不要重试');
            if (at.index === plan.index) return;
            if (await this.host.request<unknown>('scene', 'move-array-element', { uuid: plan.to, path: 'children', target: at.index, offset: plan.index - at.index }) !== false) return;
            if (!plan.reparent) throw new RejectedBeforeWrite('Creator 拒绝调整节点顺序（Prefab 实例内部的节点可能不允许调序），什么都没变');
            throw new Error('节点已移到 ' + plan.to + '，但 Creator 拒绝调整顺序，现在的位置是 ' + at.index + '；原来在 ' + plan.from + ' 的第 ' + plan.fromIndex + ' 位，不要重试，到 Creator 核对');
        }, async () => {
            const at = this.find(await this.roots(), args.uuid);
            if (!at || at.parent?.uuid !== plan.to || at.index !== plan.index) throw new Error('移动后的位置和预期不符（父节点 ' + String(at?.parent?.uuid ?? t('panel.unknown')) + '，位置 ' + String(at?.index ?? t('panel.unknown')) + '）；请到 Creator 核对，不要重试');
            return { moved: true, node: args.uuid, parent: plan.to, siblingIndex: at.index, previous };
        });
    }
    private async duplicateNode(args: Record<string, unknown>): Promise<unknown> {
        const scene = await this.editing(args);
        const parent = await beforeWrite(async () => this.movable(await this.roots(), args.uuid, scene, '复制').parent);
        return this.structural(scene, [parent.uuid, args.uuid], async () => {
            const created = await this.host.request<unknown>('scene', 'duplicate-node', [args.uuid]);
            const uuid = Array.isArray(created) ? created[0] : created;
            if (typeof uuid !== 'string' || !uuid) throw new RejectedBeforeWrite('Creator 没有复制这个节点（Prefab 实例内部的节点可能被过滤），什么都没变');
            return uuid;
        }, async uuid => {
            const copy = this.find(await this.roots(), uuid);
            if (!copy?.parent) throw new Error('新节点 ' + uuid + ' 不在节点树里；请到 Creator 核对，不要重试');
            const subtree = await this.tree({ uuid, limit: 100 }) as { nodes: unknown[]; truncated: boolean };
            return { created: uuid, source: args.uuid, parent: copy.parent.uuid, siblingIndex: copy.index, nodes: subtree.nodes, truncated: subtree.truncated };
        });
    }
    private async components(uuid: unknown, scene?: OpenScene): Promise<Array<Record<string, any>>> {
        const dump = await this.host.request<Record<string, any> | null>('scene', 'query-node', uuid);
        if (!dump) throw new Error('节点不存在：' + String(uuid));
        if (scene) this.assertInFile(dump, scene);
        return Array.isArray(dump.__comps__) ? dump.__comps__ : [];
    }
    // The two rows Creator puts above the root of a prefab being edited are not in the prefab file, so nothing set on
    // them is ever saved.
    private assertInFile(dump: Record<string, any> | null, scene: OpenScene): void {
        if (!dump || !/\.prefab$/i.test(scene.url)) return;
        if (dump.__type__ === 'cc.Scene' || unwrapDump(dump.name) === prefabHolder) throw new Error('这个节点是 Prefab 编辑模式的外壳，不在 Prefab 文件里，改它不会被保存；要改的是它下面的 Prefab 根节点');
    }
    private async addComponent(args: Record<string, unknown>): Promise<unknown> {
        const scene = await this.editing(args);
        const before = await beforeWrite(async () => new Set((await this.components(args.uuid, scene)).map(componentUuid)));
        return this.structural(scene, [args.uuid], async () => {
            let failure: unknown, refused = false;
            try { await this.host.request('scene', 'create-component', { uuid: args.uuid, component: args.component }); }
            catch (error) { failure = error; refused = true; }
            const after = await this.components(args.uuid), added = after.filter(component => !before.has(componentUuid(component)));
            if (refused && added.length) throw failure;
            if (!added.length) throw new RejectedBeforeWrite('Creator 没有添加组件 ' + String(args.component) + '（节点已有同类或互斥组件、类名不存在、脚本还没编译，或 Prefab 实例内部不允许），什么都没变' + (failure instanceof Error ? '：' + failure.message : '') + '；现有组件：' + after.map(component => String(component?.type ?? '')).join('、'));
            return added;
        }, async added => ({ node: args.uuid, component: args.component, added: added.map(component => ({ type: String(component?.type ?? ''), uuid: componentUuid(component) })) }));
    }
    // Creator's inspector removes a component as an array element of __comps__; the remove-component message
    // is documented three different ways and left the component in place with the arguments used before.
    private async removeComponent(args: Record<string, unknown>): Promise<unknown> {
        const scene = await this.editing(args);
        const index = await beforeWrite(async () => {
            const list = await this.components(args.uuid, scene);
            const found = list.findIndex(component => componentUuid(component) === args.component);
            if (found < 0) throw new Error('节点上没有组件 ' + String(args.component) + '；component 要传 creator_node_inspect 返回的组件 uuid，现有：' + list.map(component => String(component?.type ?? '') + ' ' + componentUuid(component)).join('、'));
            return found;
        });
        return this.structural(scene, [args.uuid], async () => {
            // What Creator answers is not what tells: the component being gone or still there is.
            await this.host.request<unknown>('scene', 'remove-array-element', { uuid: args.uuid, path: '__comps__', index });
            if ((await this.components(args.uuid)).some(component => componentUuid(component) === args.component)) throw new RejectedBeforeWrite('Creator 没有移除这个组件（可能被其他组件依赖），组件还在，什么都没变');
        }, async () => ({ node: args.uuid, component: args.component, removed: true }));
    }
    private async setProperty(args: Record<string, unknown>): Promise<unknown> {
        if (/^(parent|children)(\.|$)/.test(String(args.path))) throw new RejectedBeforeWrite('改父节点或调序请用 creator_node_move，不要用 creator_property_set');
        if (Array.isArray(args.value)) throw new RejectedBeforeWrite('数组属性不能整体设置，要逐个元素设置：path 后面加 .<序号>');
        const scene = await this.editing(args);
        const path = String(args.path), node = async () => { try { return await this.host.request<Record<string, any> | null>('scene', 'query-node', args.uuid); } catch { return null; } };
        const before = await beforeWrite(async () => { const dump = await node(); this.assertInFile(dump, scene); return { text: dump ? JSON.stringify(dump) : null, at: valueAt(dump, path) }; });
        // Ending a recording marks the scene unsaved even when nothing changed, so a value that is already there is not written.
        if (before.at.found && sameValue(args.value, before.at.value, 1e-9, true)) return { node: args.uuid, path: args.path, changed: false, scene: scene.url, dirty: scene.dirty ?? null, note: '这个属性已经是这个值，未改动' };
        // 3.8 的属性修改必须结束录制，才会进入撤销队列并更新待保存状态。
        const recording = await this.beginRecording([args.uuid]);
        let result: unknown;
        try { result = await this.host.request<unknown>('scene', 'set-property', { uuid: args.uuid, path: args.path, dump: { value: args.value, type: args.type } }); }
        catch (error) {
            this.remember(scene);
            SceneTools.noteRecording(error, (await this.finishRecording('end-recording', recording)).failed);
            throw error;
        }
        if (result === false) {
            const refused = new RejectedBeforeWrite('Creator 拒绝了这次属性修改，什么都没变；节点 uuid 可能已过期');
            SceneTools.noteRecording(refused, (await this.finishRecording('cancel-recording', recording)).failed);
            throw refused;
        }
        this.remember(scene);
        const finish = await this.finishRecording('end-recording', recording);
        if (finish.failed) throw new Error('属性已修改，但录制没有正常结束（' + finish.failed + '），撤销可能不对；请到 Creator 核对，不要重试');
        const dirty = await this.dirty();
        // Creator answers success for a path the target does not have, so the value read back is what tells.
        const dump = await node(), after = valueAt(dump, path);
        let changed: boolean | undefined, problem = '';
        if (after.found && sameValue(args.value, after.value, 1e-4, false)) changed = true;
        else if (after.found && before.at.found && sameValue(before.at.value, after.value, 1e-9, true)) { changed = false; problem = 'Creator 回答成功，但这个属性没有变，仍是 ' + shown(after.value) + '；值或 type 可能不对'; }
        else if (after.found) { changed = true; problem = '读回的值和请求的不一样，现在是 ' + shown(after.value) + '；Creator 可能调整了它'; }
        else if (dump && before.text !== null && JSON.stringify(dump) === before.text) { changed = false; problem = 'Creator 回答成功，但节点上没有任何变化：目标可能没有 ' + path + ' 这个属性；用 creator_node_inspect 核对属性名和组件序号'; }
        const warnings = [problem, dirty === false && changed !== false ? notDirtyWarning : ''].filter(Boolean);
        return { node: args.uuid, path: args.path, result: result ?? null, ...(changed === undefined ? {} : { changed }), scene: scene.url, dirty, ...(warnings.length ? { warning: warnings.join('；') } : {}), ...(changed !== false && dirty !== false ? { note: unsavedNote } : {}) };
    }
    private async tree(args: Record<string, unknown>): Promise<unknown> {
        const depthLimit = typeof args.depth === 'number' ? args.depth : 30, limit = typeof args.limit === 'number' ? args.limit : 500;
        const root = await this.host.request<TreeNode | TreeNode[] | null>('scene', 'query-node-tree', ...(typeof args.uuid === 'string' ? [args.uuid] : []));
        if (!root) throw new Error(t('creator.tools.noSceneTree'));
        const nodes: Array<Record<string, unknown>> = [];
        let truncated = false, bytes = 0;
        const visit = (node: TreeNode, path: string, depth: number) => {
            // Replies are limited to 256 KB, so a long list stops early and says so.
            if (nodes.length >= limit || bytes > treeBytes) { truncated = true; return; }
            const name = String(node.name ?? ''), full = path ? path + '/' + name : name;
            const children = Array.isArray(node.children) ? node.children : [];
            // In a scene a non-empty asset uuid marks an instance. In prefab mode every node has one, the prefab being edited;
            // prefabState tells them apart: Creator's own prefab row treats 2 and 3 as instance roots.
            const asset = prefabAsset(node), info = node.prefab && typeof node.prefab === 'object' ? node.prefab : null;
            nodes.push({ uuid: String(node.uuid ?? ''), name, path: full, depth, active: node.active !== false, type: String(node.type ?? ''), prefab: !!asset, ...(asset ? { prefabAsset: asset } : {}), childCount: children.length,
                ...(info?.state ? { prefabState: info.state } : {}), ...(info?.isNested ? { isNested: true } : {}), ...(info?.isAddedChild ? { isAddedChild: true } : {}), ...(node.readonly === true ? { readonly: true } : {}) });
            bytes += JSON.stringify(nodes[nodes.length - 1]).length;
            if (depth >= depthLimit) { if (children.length) truncated = true; return; }
            for (const child of children) visit(child, full, depth + 1);
        };
        for (const node of Array.isArray(root) ? root : [root]) visit(node, '', 0);
        return { scene: await this.current().catch(() => null), total: nodes.length, truncated, nodes };
    }
    // Creator answers with property dumps ({value, type, ...}); the tool returns plain values plus the
    // paths needed for creator_property_set.
    private async inspect(args: Record<string, unknown>): Promise<unknown> {
        const dump = await this.host.request<Record<string, any> | null>('scene', 'query-node', args.uuid);
        if (!dump) throw new Error('节点不存在：' + String(args.uuid));
        const plain = (value: unknown, depth = 0): unknown => {
            if (value && typeof value === 'object' && !Array.isArray(value)) {
                const record = value as Record<string, unknown>;
                if ('value' in record && ('type' in record || 'default' in record || 'readonly' in record)) return plain(record.value, depth);
                if (depth >= 3) return t('creator.tools.objectPlaceholder');
                const out: Record<string, unknown> = {};
                for (const [key, item] of Object.entries(record).slice(0, 80)) out[key] = plain(item, depth + 1);
                return out;
            }
            if (Array.isArray(value)) return value.slice(0, arrayLimit).map(item => plain(item, depth + 1));
            if (typeof value === 'string') return value.length > textLimit ? value.slice(0, textLimit) + '…' : value;
            return value;
        };
        const components = (Array.isArray(dump.__comps__) ? dump.__comps__ : []).map((component: Record<string, any>, index: number) => {
            const value = component?.value && typeof component.value === 'object' ? component.value : {};
            const properties: Record<string, unknown> = {};
            for (const [key, item] of Object.entries(value).slice(0, 120)) properties[key] = plain(item);
            return { index, type: String(component?.type ?? ''), uuid: componentUuid(component), enabled: value?.enabled?.value ?? null, pathPrefix: '__comps__.' + index + '.', properties };
        });
        const node: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(dump)) if (key !== '__comps__' && key !== 'children' && key !== 'parent' && key !== '__prefab__') node[key] = plain(item);
        return { uuid: String(args.uuid), node, prefab: dump.__prefab__ ? plain(dump.__prefab__) : null, components,
            note: t('creator.tools.propertyPathNote') };
    }
    private async instantiate(args: Record<string, unknown>): Promise<unknown> {
        const scene = await this.editing(args);
        const prefab = await beforeWrite(async () => {
            const roots = await this.roots();
            this.targetParent(roots, args.parent, scene);
            const id = typeof args.prefab === 'string' && args.prefab.startsWith('db://') ? await this.host.request<unknown>('asset-db', 'query-uuid', args.prefab) : args.prefab;
            if (typeof id !== 'string' || !id) throw new Error('找不到 Prefab：' + String(args.prefab));
            const uuid = assetUuid(id);
            const info = await this.host.request<{ url?: string } | null>('asset-db', 'query-asset-info', uuid, ['uuid', 'url']);
            if (!info || typeof info.url !== 'string' || !/\.prefab$/i.test(info.url)) throw new Error('目标不是 Prefab 资源：' + String(args.prefab));
            await this.assertCanvasParent(roots, args.parent, scene, info.url);
            return { uuid, url: info.url };
        });
        // Without the type Creator unpacks the prefab into plain nodes with no link to it.
        const payload: Record<string, unknown> = { parent: args.parent, assetUuid: prefab.uuid, type: 'cc.Prefab' };
        if (typeof args.name === 'string') payload.name = args.name;
        return this.structural(scene, [args.parent], async () => this.createdUuid(await this.host.request<unknown>('scene', 'create-node', payload)), async uuid => {
            const node = await this.confirmParent(uuid, args.parent);
            if (prefabAsset(node) !== prefab.uuid) throw new Error('新节点 ' + uuid + ' 不是 ' + prefab.url + ' 的实例；请到 Creator 核对，不要重试');
            return { created: uuid, prefab: prefab.url, parent: args.parent };
        });
    }
    // In a scene Creator puts a UI prefab under a Canvas whatever the parent says: one it finds nearby, or a new one it makes
    // under the parent. Its undo can then miss the node, and taking the node back leaves an undo step that returns it, so
    // such a call is refused before anything happens. A prefab being edited has no such rule.
    private async assertCanvasParent(roots: TreeNode[], parent: unknown, scene: OpenScene, url: string): Promise<void> {
        if (!/\.scene$/i.test(scene.url) || !await this.isUiPrefab(url)) return;
        const isCanvas = (node: TreeNode) => JSON.stringify(node.components ?? '').includes('cc.Canvas');
        for (let at = this.find(roots, parent); at; at = at.parent ? this.find(roots, at.parent.uuid) : null) if (isCanvas(at.node)) return;
        const first = (nodes: TreeNode[]): TreeNode | undefined => { for (const node of nodes) { const found = isCanvas(node) ? node : first(Array.isArray(node.children) ? node.children : []); if (found) return found; } return undefined; };
        const canvas = first(roots);
        throw new Error('这是 UI Prefab，场景里要放在 Canvas 下，否则 Creator 不会按指定的父节点放它；' + (canvas ? '把 parent 换成 Canvas ' + String(canvas.name ?? '') + '（' + String(canvas.uuid) + '）或它下面的节点' : '场景里还没有 Canvas，先建一个'));
    }
    private async isUiPrefab(url: string): Promise<boolean> {
        const text = await this.disk?.read(url);
        if (!text) return false;
        try {
            const items = JSON.parse(text), root = items[items[0].data.__id__];
            const types = root._components.map((ref: { __id__: number }) => items[ref.__id__]?.__type__);
            return types.includes('cc.UITransform') && !types.includes('cc.Canvas');
        } catch { return false; }
    }
    private async inScope(taskId: unknown, ...rels: string[]): Promise<void> { await ensureTaskScope(this.host, taskId, rels); }
    // Turns a node into a new prefab asset; the node becomes its instance. Creator records its own undo step,
    // and undoing it does not remove the file it wrote.
    private async createPrefab(args: Record<string, unknown>): Promise<unknown> {
        const scene = await this.editing(args);
        const url = String(args.target);
        const place = await beforeWrite(async () => {
            const rel = url.startsWith('db://') ? url.slice('db://'.length) : '';
            if (!/^assets\/.+\.prefab$/i.test(rel) || rel.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('target 要是 db://assets 下的 .prefab：' + url);
            await this.inScope(args.taskId, rel, rel + '.meta');
            const taken = await this.host.request<unknown>('asset-db', 'query-uuid', url) || await this.disk?.exists(url) || await this.disk?.exists(url + '.meta');
            if (taken) throw new Error('目标已存在，不会覆盖：' + url);
            const folder = url.slice(0, url.lastIndexOf('/'));
            if (folder !== 'db://assets' && !await this.host.request<unknown>('asset-db', 'query-uuid', folder)) throw new Error('目标目录不存在：' + folder + '；先用 creator_asset_mkdir 创建');
            const found = this.movable(await this.roots(), args.uuid, scene, '做成 Prefab');
            return { parent: found.parent.uuid, index: found.index };
        });
        try { await this.host.request<unknown>('scene', 'create-prefab', args.uuid, url); }
        finally { this.remember(scene); }
        const uuid = await this.host.request<unknown>('asset-db', 'query-uuid', url);
        if (typeof uuid !== 'string' || !uuid) throw new Error('Creator 没有生成 ' + url + '；请到 Creator 核对，不要重试');
        // Creator may swap the node for a new instance node, so the old uuid is not assumed to survive.
        const roots = await this.roots();
        const node = this.find(roots, args.uuid)?.node ?? this.find(roots, place.parent)?.node.children?.[place.index];
        if (!node || prefabAsset(node) !== uuid) throw new Error('资源 ' + url + ' 已写盘，但节点没有变成它的实例；请到 Creator 核对，不要重试');
        const dirty = await this.dirty();
        return { created: url, uuid, node: node.uuid, name: node.name, scene: scene.url, dirty, ...(dirty === false ? { warning: notDirtyWarning } : {}), note: '资源文件已写入磁盘，撤销不会删除它；节点改名成了 Prefab 的文件名，它和子节点的 uuid 可能已变化，请重新读取节点树。当前场景的改动还要用 creator_scene_save 保存；外面的组件如果引用了这棵子树里的节点或组件，保存时 Creator 可能把这些引用清空，保存结果会列出来' };
    }
    // The three instance actions of the inspector's prefab row. Apply and revert act on the instance root, so its state
    // decides and any node of the instance can be passed: Creator marks only the root as applicable, and does so whether
    // or not anything was overridden. Unlink takes the root itself, so a child never unlinks more than was named.
    private async prefabInstance(args: Record<string, unknown>): Promise<unknown> {
        const scene = await this.editing(args);
        const action = String(args.action);
        const plan = await beforeWrite(async () => {
            const read = async (uuid: unknown) => (await this.host.request<Record<string, any> | null>('scene', 'query-node', uuid))?.__prefab__;
            const own = await read(args.uuid);
            if (!own?.prefabStateInfo || typeof own.rootUuid !== 'string' || !own.rootUuid) throw new Error('节点不属于 Prefab 实例：' + String(args.uuid));
            const root = own.rootUuid === args.uuid ? own : await read(own.rootUuid);
            const isInstance = (value: Record<string, any> | undefined) => value?.prefabStateInfo?.state === 2 || value?.prefabStateInfo?.state === 3;
            if (!isInstance(root)) throw new Error('节点不在 Prefab 实例里，它是当前 Prefab 自己的节点：' + String(args.uuid));
            if (action === 'unlink' && !isInstance(own)) throw new Error('这个节点不能解除 Prefab 关联，要传实例根节点：' + own.rootUuid);
            const prefab = action === 'unlink' ? own : root!, info = prefab.prefabStateInfo;
            if (action === 'apply' && info.isApplicable !== true) throw new Error('Creator 不允许把这个实例写回 Prefab（实例根 ' + own.rootUuid + '）；到 Creator 的属性检查器核对');
            if (action === 'revert' && info.isRevertable !== true) throw new Error('Creator 不允许还原这个实例（实例根 ' + own.rootUuid + '）；到 Creator 的属性检查器核对');
            const asset = await this.host.request<{ url?: string } | null>('asset-db', 'query-asset-info', prefab.uuid, ['uuid', 'url']);
            if (action !== 'unlink' && (!asset || typeof asset.url !== 'string')) throw new Error('实例对应的 Prefab 资源已不存在：' + String(prefab.uuid));
            let before: string | null = null;
            if (action === 'apply') {
                // Apply writes the other asset straight to disk, so that asset has to be in the task and free of unsaved edits.
                const url = String(asset!.url), rel = url.slice('db://'.length);
                await this.inScope(args.taskId, rel, rel + '.meta');
                const tabs = await this.host.request<Array<{ uuid?: string; dirty?: boolean }>>('scene', 'multi-scene-query');
                if (!Array.isArray(tabs)) throw new Error('无法确认已打开标签的保存状态');
                if (tabs.some(tab => tab.uuid === prefab.uuid && tab.dirty)) throw new ConflictBeforeWrite(url + ' 在 Creator 里有未保存改动；先保存或放弃后再写回');
                before = await this.disk?.hash(url) ?? null;
                if (before) await this.assertNotStale(prefab.uuid, url, before);
            }
            return { root: own.rootUuid as string, asset: prefab.uuid as string, url: asset?.url ?? null, before };
        });
        // These go through the inspector's messages as they are: Creator handles their undo itself.
        let result: unknown;
        try {
            result = action === 'apply' ? await this.host.request<unknown>('scene', 'apply-prefab', plan.root)
                : action === 'revert' ? await this.host.request<unknown>('scene', 'restore-prefab', plan.root, plan.asset)
                : await this.host.request<unknown>('scene', 'unlink-prefab', plan.root, false);
        } catch (error) { this.remember(scene); throw error; }
        // A false answer does not prove that nothing happened, so the edit is remembered either way.
        this.remember(scene);
        // apply-prefab answers false even when it wrote the asset, so for apply the file tells.
        if (result === false && (action !== 'apply' || plan.before === null)) throw new Error('Creator 拒绝了这个操作：' + action + '；请到 Creator 核对，不要重试');
        if (action === 'unlink') {
            const state = (await this.host.request<Record<string, any> | null>('scene', 'query-node', plan.root))?.__prefab__?.prefabStateInfo?.state;
            if (state === 2 || state === 3) throw new Error('Creator 没有解除这个实例的关联；请到 Creator 核对，不要重试');
        }
        // A revert can rebuild the instance with new node uuids, so the old ones are no longer valid.
        const after = this.find(await this.roots(), plan.root), dirty = await this.dirty();
        const unchanged = action === 'apply' && plan.before !== null && plan.url !== null && await this.disk?.hash(plan.url) === plan.before;
        return { action, root: plan.root, rootStillExists: !!after, prefab: plan.url, scene: scene.url, dirty, ...(action === 'apply' && plan.before !== null ? { applied: !unchanged } : {}),
            ...(unchanged ? { warning: plan.url + ' 的内容没有变化，可能没有需要写回的改动；请到 Creator 核对' } : action === 'unlink' && dirty === false ? { warning: notDirtyWarning } : {}),
            note: action === 'apply' ? (unchanged ? '没有内容写进 ' + plan.url : '写回 ' + plan.url + ' 影响所有引用它的地方；提交前用 creator_prefab_diff 核对') : action === 'revert' ? '节点 uuid 可能已变化，请重新读取节点树' + (dirty === false ? '' : '；' + unsavedNote) : unsavedNote };
    }
    private async otherDrafts(scene: OpenScene): Promise<Record<string, unknown>> {
        try {
            const tabs = await this.host.request<Array<{ uuid?: string; name?: string; dirty?: boolean }>>('scene', 'multi-scene-query');
            const others = Array.isArray(tabs) ? tabs.filter(tab => tab.dirty && tab.uuid !== scene.uuid).map(tab => tab.name || tab.uuid) : [];
            return others.length ? { otherUnsaved: others } : {};
        } catch { return {}; }
    }
    private async checkSavedReferences(before: string | null, url: string, unchanged: boolean) {
        if (unchanged) return { status: 'unchanged' } as const;
        if (before === null) return { status: 'skipped', reason: '保存前的文件未能读取' } as const;
        try {
            const after = await this.disk?.read(url);
            if (after == null) return { status: 'skipped', reason: '保存后的文件未能读取' } as const;
            const diff = clearedReferences(parseSerialized(before), parseSerialized(after));
            return { status: 'compared', ...diff } as const;
        } catch (error) {
            return { status: 'skipped', reason: '无法比较保存前后的序列化内容：' + (error instanceof Error ? error.message : String(error)) } as const;
        }
    }
    private async save(args: Record<string, unknown>): Promise<unknown> {
        const scene = await this.guard(args, true);
        const baseline = this.baselines.get(scene.uuid), last = scene.taskId !== undefined ? this.lastEdited.get(scene.taskId) : undefined;
        // What the task last edited stays remembered while another tab is the one open.
        const forget = () => {
            this.baselines.delete(scene.uuid);
            if (scene.taskId !== undefined && (!last || last.uuid === scene.uuid)) this.lastEdited.delete(scene.taskId);
        };
        if (scene.dirty === false) {
            forget();
            this.behind.delete(scene.uuid);
            // Edits made here are gone from memory if the file is unchanged; someone saved or replaced the file otherwise.
            const warning = baseline && this.disk ? (await this.disk.hash(scene.url) === baseline.sha ? '这次编辑的改动已不在内存，也不在文件里（可能被撤销、丢弃或重新加载）；请重新读取节点树' : '文件在这次编辑后被保存或替换过；用 creator_prefab_diff 核对改动是否已在文件里') : '';
            const elsewhere = last && last.uuid !== scene.uuid ? '；这个任务上次改的是 ' + last.url + '，现在打开的不是它，用 creator_prefab_diff 核对它的改动是否已在文件里' : '';
            return { saved: false, referenceCheck: { status: 'notSaved' }, scene: scene.url, ...(warning ? { warning } : {}), ...await this.otherDrafts(scene), note: t('creator.tools.nothingToSave') + elsewhere };
        }
        let text: string | null = null;
        try { text = this.disk ? await this.disk.read(scene.url) : null; } catch { text = null; }
        const before = this.disk ? await this.disk.hash(scene.url) : null;
        if (!baseline) await beforeWrite(() => this.assertNotBehind(scene, before));
        if (baseline && this.disk && before !== baseline.sha) throw new ConflictBeforeWrite('磁盘上的 ' + scene.url + ' 在这次编辑期间被改动（可能是拉取、其他工具，或者有人在 Creator 里保存过），保存会覆盖它；未保存。请先核对差异，由用户决定保留哪一边；如果是自己在 Creator 里保存的，到 Creator 再按一次保存即可');
        await this.host.request('scene', 'save-scene');
        const dirty = await this.dirty();
        const written = this.disk ? await this.disk.hash(scene.url) : null;
        if (dirty === true) {
            if (baseline && written && written !== baseline.sha) { this.baselines.set(scene.uuid, { ...baseline, sha: written }); throw new Error('文件已写入，但 Creator 仍标记有未保存改动；请到 Creator 核对'); }
            throw new Error(t('creator.tools.saveIncomplete'));
        }
        if (dirty !== false) throw new Error('已请求保存，但读不到 Creator 的保存状态，结果未知；请到 Creator 核对');
        forget();
        if (this.disk && written === null) throw new Error('Creator 已标记保存完成，但磁盘上读不到 ' + scene.url + '；请到 Creator 核对');
        if (written) {
            this.settled.set(scene.uuid, written);
            this.cleanFiles.set(scene.uuid, { url: scene.url, sha: written });
        }
        const same = written !== null && written === before;
        const check = await this.checkSavedReferences(text, scene.url, same);
        const cleared = check.status === 'compared' ? check : undefined;
        const referenceCheck = cleared ? {
            status: cleared.status, scope: 'samePathComponentNodeReferences', total: cleared.total,
            truncated: cleared.total > cleared.items.length, comparedComponents: cleared.comparedComponents, unmatchedComponents: cleared.unmatchedComponents,
        } : check;
        const warnings = [
            !this.disk ? '' : !baseline ? '已核对磁盘版本，并一起保存此标签中已有的手工改动' : baseline.startedDirty ? '开始编辑前这个场景已有未保存改动，已一起写入文件' : '',
            check.status === 'skipped' ? '引用未检查：' + check.reason : '',
            cleared?.unmatchedComponents ? '有 ' + cleared.unmatchedComponents + ' 个保存前的组件未纳入引用比较，请结合 Prefab 差异核对' : '',
            cleared?.total ? '保存后有 ' + cleared.total + ' 个原来指向节点或组件的引用变成了空：' + cleared.items.map(item => item.node + ' 的 ' + item.component + '.' + item.property + '（原来是 ' + item.was + '）').join('、') + (cleared.total > cleared.items.length ? t('git.andOthers') : '') + '。把被引用的子树做成 Prefab、或删掉被引用的节点都会这样；用 creator_prefab_diff 核对，不是有意的就由用户决定怎么补' : '',
        ].filter(Boolean);
        // Creator marks a scene unsaved for edits that change nothing, so a save that leaves the file as it was is normal; it is only said.
        return { saved: true, scene: scene.url, referenceCheck, ...(same ? { unchanged: true } : {}), ...(warnings.length ? { warning: warnings.join('；') } : {}), ...(cleared?.total ? { clearedReferences: cleared.items } : {}), ...await this.otherDrafts(scene),
            note: same ? '已保存，文件内容和保存前一样，没有新的改动写进 ' + scene.url : '已保存到 ' + scene.url + '；提交前用 git_desk_task_changes 核对关联 .meta' };
    }
    // Switching away from unsaved edits stops on a prompt for the person, and the call would hang on it.
    async assertSwitchable(target: string): Promise<void> {
        if (await this.host.request<unknown>('scene', 'query-current-scene') === target) return;
        if ((await this.dirty()) !== false) throw new ConflictBeforeWrite('当前的场景或 Prefab 有未保存改动（或读不到保存状态），切走时 Creator 会弹窗等人处理，未切换；先用 creator_scene_save 保存，或由用户决定');
    }
    private async open(args: Record<string, unknown>): Promise<unknown> {
        const target = await beforeWrite(async () => {
            this.host.assertIdle();
            const id = typeof args.url === 'string' ? await this.host.request<unknown>('asset-db', 'query-uuid', args.url) : args.uuid;
            if (typeof id !== 'string' || !id) throw new Error('找不到资源：' + String(args.url ?? args.uuid));
            const uuid = assetUuid(id);
            const info = await this.host.request<{ url?: string } | null>('asset-db', 'query-asset-info', uuid, ['uuid', 'url']);
            if (!info || typeof info.url !== 'string' || !/\.(scene|prefab)$/i.test(info.url)) throw new Error('只能打开场景或 Prefab：' + String(args.url ?? args.uuid));
            await this.assertSwitchable(uuid);
            return { uuid, url: info.url };
        });
        const already = await this.host.request<unknown>('scene', 'query-current-scene') === target.uuid;
        const prior = !already && this.disk ? await this.disk.hash(target.url) : null;
        if (!already) await this.host.request('scene', 'open-scene', target.uuid);
        const current = await this.host.request<unknown>('scene', 'query-current-scene');
        if (current === target.uuid) {
            this.opened(target.uuid);
            if (!already) await this.recordCleanOpen(target.uuid, target.url, prior);
        }
        return { opened: current === target.uuid, url: target.url, current: typeof current === 'string' ? current : null, ...(already ? { alreadyOpen: true } : {}),
            note: current !== target.uuid ? t('creator.tools.notSwitched') : already ? '它已经打开着，没有重新加载，节点 uuid 不变' : /\.prefab$/i.test(target.url) ? 'Prefab 重新打开后节点 uuid 会变，要重新读取节点树' : '已打开' };
    }
    // Only ever closes a clean tab: unsaved edits are the person's to keep or drop.
    private async close(args: Record<string, unknown>): Promise<unknown> {
        const scene = await beforeWrite(async () => {
            this.host.assertIdle();
            const scene = await this.current();
            this.expectScene(scene, args.expectedScene);
            if ((await this.dirty()) !== false) throw new ConflictBeforeWrite(scene.url + ' 有未保存改动（或读不到保存状态），不会替你丢弃；先用 creator_scene_save 保存，或由用户决定');
            return scene;
        });
        const closed = await this.host.request<unknown>('scene', 'close-scene');
        // Closing a prefab goes back to the scene under it; a scene itself is never closed, Creator always keeps one open.
        if (closed === false) throw new RejectedBeforeWrite(scene.url + ' 没有被关闭，什么都没变：Creator 只关闭 Prefab 编辑，场景关不掉。只改内容直接用 creator_node_*、creator_property_set；要整文件改写、移动或删除它，先用 creator_scene_open 打开另一个场景，工程里没有别的场景时由用户决定');
        const current = await this.host.request<unknown>('scene', 'query-current-scene');
        if (closed !== true || current === scene.uuid) throw new Error('Creator 没有关闭 ' + scene.url + '；请到 Creator 核对');
        this.baselines.delete(scene.uuid);
        this.behind.delete(scene.uuid);
        this.cleanFiles.delete(scene.uuid);
        for (const [task, last] of this.lastEdited) if (last.uuid === scene.uuid) this.lastEdited.delete(task);
        // What is under the closed prefab is where the tools themselves went, not a tab someone switched to.
        this.openedUuid = typeof current === 'string' && current ? current : undefined;
        return { closed: true, scene: scene.url, current: typeof current === 'string' ? current : null };
    }
}
