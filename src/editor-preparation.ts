import { t } from './i18n';
import type { Task } from './types';
export interface SceneTab { uuid: string; name: string; dirty: boolean; type: 'scene' | 'prefab'; }
// What holds the editor up: a task in the Creator checkout that reads or writes its files. A fetch or a plain push
// does not, and neither does whatever runs in another worktree, which is never the Creator checkout's own task.
export const holdsEditor = (task: Task | null | undefined): task is Task => task?.status === 'running' && !task.editorFree;
export type SceneRequest = <T = unknown>(name: string, message: string, ...args: unknown[]) => Promise<T>;
export class EditorPreparationRequiredError extends Error {
    constructor(message: string, readonly worktreeChange: boolean) { super(message); }
}
interface EditorState { dirty: boolean; scenes: SceneTab[]; }
export async function state(request: SceneRequest): Promise<EditorState> {
    const dirty = await request('scene', 'query-dirty');
    if (typeof dirty !== 'boolean') throw new Error(t('creator.tools.prepSceneStateUnknown'));
    const scenes = await request('scene', 'multi-scene-query');
    if (!Array.isArray(scenes) || scenes.some(s => !s || typeof s.dirty !== 'boolean' || typeof s.uuid !== 'string' || !['scene', 'prefab'].includes(s.type))) throw new Error(t('creator.tools.prepTabsStateUnknown'));
    return { dirty, scenes };
}
function required(value: EditorState, requireScene: boolean): boolean {
    return value.dirty || value.scenes.some(s => s.dirty || (requireScene && s.type === 'prefab'));
}
// A commit reads its files from disk, so an unsaved tab only matters when its file is part of the commit or of the task
// behind it: then the commit would go out without edits that were meant for it. Any other unsaved tab is let through
// and named, so whoever reads the plan knows what the commit leaves out.
export async function checkEditorFor(request: SceneRequest, relevant: string[]): Promise<string | undefined> {
    const value = await state(request);
    if (!required(value, false)) return undefined;
    const current = await request('scene', 'query-current-scene');
    const info = typeof current === 'string' && current ? await request<{ url?: unknown } | null>('asset-db', 'query-asset-info', current, ['uuid', 'url']) : null;
    const rel = typeof info?.url === 'string' && info.url.startsWith('db://') ? info.url.slice('db://'.length) : '';
    // Creator lists only the current scene or prefab; anything else unsaved cannot be placed, so it stops the commit as before.
    if (!rel || value.scenes.some(scene => scene.dirty && scene.uuid !== current)) throw new EditorPreparationRequiredError(t('creator.tools.prepSaveScenes'), false);
    if (relevant.includes(rel) || relevant.includes(rel + '.meta')) throw new EditorPreparationRequiredError('需要先保存 ' + rel + '：它在这次提交或任务的范围内，还有未保存改动。保存后再继续此 Git 操作。', false);
    return rel + ' 在 Creator 里有未保存改动；它不在这次提交和任务的范围内，提交不包含这些改动。';
}
// 改工作区的操作（拉取、切换分支、同步后推送）只拦会被它改写的文件：touched 是工程相对路径。
// 拒绝的情形：会被改写的场景或 Prefab 有未保存改动，或正在 Prefab 编辑模式里打开（Creator 会拿旧内容覆盖或重载）；
// 无法定位的未保存标签（不是当前标签）照旧拒绝；Prefab 编辑模式下底层场景的草稿查不到，这时只要改到任何场景也拒绝。
// 其余未保存的草稿留在编辑器里不动，返回一句说明放进计划。
export async function checkEditorTouching(request: SceneRequest, touched: string[]): Promise<string | undefined> {
    const value = await state(request);
    if (!required(value, true)) return undefined;
    const set = new Set(touched.map(name => name.toLowerCase()));
    const hits = (rel: string) => set.has(rel.toLowerCase()) || set.has((rel + '.meta').toLowerCase());
    const current = await request('scene', 'query-current-scene');
    const info = typeof current === 'string' && current ? await request<{ url?: unknown } | null>('asset-db', 'query-asset-info', current, ['uuid', 'url']) : null;
    const rel = typeof info?.url === 'string' && info.url.startsWith('db://') ? info.url.slice('db://'.length) : '';
    if (!rel || value.scenes.some(scene => scene.dirty && scene.uuid !== current)) throw new EditorPreparationRequiredError('需要先保存当前场景及其他未保存标签、退出 Prefab 编辑，再继续此 Git 操作（无法确认未保存的标签是不是这次会改到的文件）。', true);
    const prefabMode = value.scenes.some(scene => scene.type === 'prefab');
    const tab = value.scenes.find(scene => scene.uuid === current), dirty = value.dirty || !!tab?.dirty;
    // 干净的普通场景被改写没关系：刷新资源后 Creator 重新加载它，和没有草稿时一样。
    if (hits(rel) && (dirty || tab?.type === 'prefab')) throw new EditorPreparationRequiredError(`需要先${dirty ? '保存' : ''}${dirty && tab?.type === 'prefab' ? '并' : ''}${tab?.type === 'prefab' ? '退出 Prefab 编辑' : ''}：${rel} 会被这次操作改写，它在 Creator 里${dirty ? '还有未保存改动' : '正在 Prefab 编辑模式里打开'}。`, true);
    if (prefabMode && touched.some(name => /\.scene$/i.test(name))) throw new EditorPreparationRequiredError('需要先退出 Prefab 编辑：这次操作会改写场景文件，Prefab 编辑模式下查不到底层场景是否有未保存改动。', true);
    return `${rel} 在 Creator 里${dirty ? '有未保存改动' : '正在 Prefab 编辑'}，这次操作不改它，${dirty ? '草稿留在编辑器里' : '保持打开'}。`;
}
// 编辑器里是否还有未保存的场景或 Prefab。
export async function hasDrafts(request: SceneRequest): Promise<boolean> {
    const value = await state(request);
    return value.dirty || value.scenes.some(scene => scene.dirty);
}
export async function checkEditorState(request: SceneRequest, requireScene: boolean): Promise<void> {
    const value = await state(request);
    if (required(value, requireScene)) throw new EditorPreparationRequiredError(requireScene
        ? t('creator.tools.prepSaveAndExitPrefab')
        : t('creator.tools.prepSaveScenes'), requireScene);
}

export async function prepareEditorForGit(requireScene: boolean, host: {
    request: SceneRequest;
    // canDiscard: whether dropping the edits is on offer. Creator closes prefab editing only; a scene stays open
    // whatever is sent, so with nothing but a scene to deal with there is nothing a close could drop.
    confirm(detail: string, canDiscard: boolean): Promise<boolean | 'save' | 'discard'>;
    assertIdle(): void;
}): Promise<boolean> {
    host.assertIdle();
    const before = await state(host.request);
    if (!required(before, requireScene)) return true;
    const context = (value: EditorState) => JSON.stringify(value.scenes.map(s => [s.uuid, s.type]));
    const canDiscard = before.scenes.some(s => s.type === 'prefab');
    const detail = [
        '将保存所有未保存的场景／Prefab' + (requireScene ? t('creator.tools.prepWillExitPrefab') : '。'),
        '当前标签：' + (before.scenes.map(s => s.name || s.uuid || t('creator.tools.unnamed')).join('、') || t('creator.tools.unnamedScene')),
        canDiscard
            ? '也可以选择丢弃改动并继续：将关闭正在编辑的 Prefab，请在 Creator 随后的提示中选择不保存，取消关闭则停止 Git 操作。场景关不掉：Prefab 下面的场景如果也有未保存改动，仍要保存，或在 Creator 里撤销回保存位置。'
            : '场景的改动不能靠关闭来丢弃（Creator 只能关闭 Prefab 编辑）。不想保存就取消，在 Creator 里撤销回保存位置后再发起。',
        t('creator.tools.prepScopeNote'),
        t('creator.tools.prepSaveNote'),
    ].join('\n');
    const choice=await host.confirm(detail, canDiscard);
    if (!choice) return false;
    host.assertIdle();
    if (context(await state(host.request)) !== context(before)) throw new Error(t('creator.tools.prepTabsChanged'));
    if(choice==='discard') {
        // Creator owns the unsaved-changes prompt. Never clear dirty flags,
        // auto-answer dialogs, reset Git files or silently save on this path.
        for(let count=0;count<100;count++) {
            host.assertIdle();
            const current=await state(host.request);
            if(!required(current,requireScene))return true;
            const active=await host.request('scene','query-current-scene');
            const tab=current.scenes.find(s=>s.dirty || (requireScene&&s.type==='prefab'))
                || current.scenes.find(s=>s.uuid===active);
            if(!tab)throw Error(t('creator.tools.prepCannotConfirmClose'));
            // close-scene on a scene answers false and changes nothing, which would read as a cancelled close.
            if(tab.type==='scene')throw Error('场景“'+(tab.name||tab.uuid)+'”还有未保存改动，而场景不能靠关闭来丢弃，Git 操作已停止'+(count?'；已关闭的 Prefab 不会恢复':'')+'。请在 Creator 里把它撤销回保存位置，或重新发起并选择“保存并继续”。');
            if(active!==tab.uuid) {
                await host.request('scene','multi-scene-focus',tab.uuid);
                if(await host.request('scene','query-current-scene')!==tab.uuid)throw Error(t('creator.tools.prepCannotFocus'));
            }
            host.assertIdle();
            if(await host.request('scene','close-scene')!==true)throw Error(t('creator.tools.prepCloseCancelled'));
            if((await state(host.request)).scenes.some(s=>s.uuid===tab.uuid&&s.type===tab.type))throw Error(t('creator.tools.prepNotClosed'));
        }
        throw Error(t('creator.tools.prepTooManyCloses'));
    }
    const saveAll = async () => {
        host.assertIdle();
        const current = await state(host.request);
        if (current.dirty || current.scenes.some(s => s.dirty)) {
            // Creator's multiSaveAllScene returns void; a read-back detects save-as cancellation.
            await host.request('scene', 'multi-save-all-scene');
            const saved = await state(host.request);
            if (saved.dirty || saved.scenes.some(s => s.dirty)) throw new Error(t('creator.tools.prepSaveIncomplete'));
        }
    };
    await saveAll();
    if (requireScene) {
        const tabs = (await state(host.request)).scenes.filter(s => s.type === 'prefab');
        for (const tab of tabs) {
            host.assertIdle();
            if (await host.request('scene', 'query-current-scene') !== tab.uuid) {
                await host.request('scene', 'multi-scene-focus', tab.uuid);
                if (await host.request('scene', 'query-current-scene') !== tab.uuid) throw new Error(t('creator.tools.prepCannotFocusPrefab'));
            }
            await saveAll();
            host.assertIdle();
            if (await host.request('scene', 'close-scene') !== true) throw new Error(t('creator.tools.prepExitPrefabIncomplete'));
            if ((await state(host.request)).scenes.some(s => s.uuid === tab.uuid && s.type === 'prefab')) throw new Error(t('creator.tools.prepPrefabNotExited'));
            // A dirty underlying scene may only become visible after the Prefab closes.
            await saveAll();
        }
    }
    host.assertIdle();
    await checkEditorState(host.request, requireScene);
    return true;
}
export { state as readEditorState };

// 快进拉取的 reopenPrefab：没有草稿的 Prefab 编辑先关闭，拉取后重新打开并恢复选中节点。
// Prefab 重新打开后节点 uuid 会变，所以选中节点按“名称 + 同级序号”的路径记录，回来时再按路径找。
export interface NodeStep { name: string; index: number; }
export interface ParkedPrefab { uuid: string; name: string; url?: string; selection: NodeStep[][]; }
export interface NodeSelection { get(): string[]; set(uuids: string[]): void; }
interface PrefabTreeNode { uuid?: unknown; name?: unknown; children?: unknown; }
const SELECTION_LIMIT = 50;
const draftRefusal = '有未保存的场景或 Prefab 改动；reopenPrefab 只处理没有草稿的 Prefab，先保存，或由用户决定是否放弃，再重新预览。';
const children = (node: PrefabTreeNode): PrefabTreeNode[] => Array.isArray(node.children) ? node.children as PrefabTreeNode[] : [];
async function treeRoots(request: SceneRequest): Promise<PrefabTreeNode[]> {
    const root = await request<PrefabTreeNode | PrefabTreeNode[] | null>('scene', 'query-node-tree');
    return !root ? [] : Array.isArray(root) ? root : [root];
}
function pathOf(nodes: PrefabTreeNode[], uuid: string, trail: NodeStep[] = []): NodeStep[] | null {
    for (let index = 0; index < nodes.length; index++) {
        const node = nodes[index]!, step = [...trail, { name: String(node.name ?? ''), index }];
        if (node.uuid === uuid) return step;
        const found = pathOf(children(node), uuid, step);
        if (found) return found;
    }
    return null;
}
// 同序号同名优先；序号对不上时只接受唯一的同名节点，有歧义就不选。
function resolvePath(nodes: PrefabTreeNode[], steps: NodeStep[]): string | null {
    let level = nodes, node: PrefabTreeNode | undefined;
    for (const step of steps) {
        const same = level[step.index];
        const named = level.filter(item => String(item.name ?? '') === step.name);
        node = same && String(same.name ?? '') === step.name ? same : named.length === 1 ? named[0] : undefined;
        if (!node) return null;
        level = children(node);
    }
    return node && typeof node.uuid === 'string' && node.uuid ? node.uuid : null;
}
// 预览时用：有草稿就拒绝（EDITOR_PREPARATION_REQUIRED），没在编辑 Prefab 返回 null，否则返回会被关闭的 Prefab。
export async function prefabForReopen(request: SceneRequest): Promise<{ uuid: string; name: string } | null> {
    const value = await state(request);
    if (value.dirty || value.scenes.some(s => s.dirty)) throw new EditorPreparationRequiredError(draftRefusal, true);
    const prefabs = value.scenes.filter(s => s.type === 'prefab');
    if (!prefabs.length) return null;
    if (prefabs.length > 1) throw new EditorPreparationRequiredError('同时打开了多个 Prefab，reopenPrefab 只处理一个；请先在 Creator 里退出其余 Prefab 编辑。', true);
    const prefab = prefabs[0]!;
    if (await request('scene', 'query-current-scene') !== prefab.uuid) throw new EditorPreparationRequiredError('当前标签不是正在编辑的 Prefab，无法确认要关闭哪一个；请切回该 Prefab 或先退出 Prefab 编辑。', true);
    return { uuid: prefab.uuid, name: prefab.name || prefab.uuid };
}
// 执行时用：记下 Prefab 与选中节点路径后关闭它。关闭后才能看到底层场景是否有草稿；有就拒绝，不拉取。
// 这时尝试重新打开会因当前场景有草稿而只给出说明（切换可能弹窗卡住任务），由用户在 Creator 里处理。
export async function parkPrefab(request: SceneRequest, selection: NodeSelection): Promise<ParkedPrefab | null> {
    const prefab = await prefabForReopen(request);
    if (!prefab) return null;
    const info = await request<{ url?: unknown } | null>('asset-db', 'query-asset-info', prefab.uuid, ['uuid', 'url']);
    const roots = await treeRoots(request);
    const paths = selection.get().slice(0, SELECTION_LIMIT).map(uuid => pathOf(roots, uuid)).filter((item): item is NodeStep[] => !!item);
    const parked: ParkedPrefab = { ...prefab, ...(typeof info?.url === 'string' ? { url: info.url } : {}), selection: paths };
    if (await request('scene', 'close-scene') !== true) throw new Error('退出 Prefab 未完成或已取消，未拉取。');
    const after = await state(request);
    if (after.scenes.some(s => s.uuid === prefab.uuid && s.type === 'prefab')) throw new Error('Creator 尚未退出 Prefab，未拉取。');
    if (after.dirty || after.scenes.some(s => s.dirty || s.type === 'prefab')) {
        let note: string;
        try { note = await reopenParkedPrefab(request, selection, parked); } catch (error) { note = '重新打开 Prefab 失败：' + (error instanceof Error ? error.message : String(error)); }
        throw new EditorPreparationRequiredError('退出 Prefab 后发现底层场景有未保存改动，未拉取；' + note + '。请先保存场景，或由用户决定是否放弃，再重新预览。', true);
    }
    return parked;
}
// 重新打开并恢复选中；返回给任务日志的说明。当前标签有草稿时不切换（Creator 会弹窗等人处理）。
export async function reopenParkedPrefab(request: SceneRequest, selection: NodeSelection, parked: ParkedPrefab): Promise<string> {
    const label = parked.url || parked.name;
    const info = await request<{ url?: unknown } | null>('asset-db', 'query-asset-info', parked.uuid, ['uuid', 'url']);
    if (!info) return label + ' 已不在资源库里（可能被这次拉取删除或移动），未重新打开';
    if (await request('scene', 'query-current-scene') !== parked.uuid) {
        if (await request('scene', 'query-dirty') !== false) return '当前场景有未保存改动（或读不到保存状态），切换会弹窗，未重新打开 ' + label + '；请在 Creator 里手动打开';
        await request('scene', 'open-scene', parked.uuid);
        if (await request('scene', 'query-current-scene') !== parked.uuid) return 'Creator 没有切换到 ' + label + '，请在 Creator 里手动打开';
    }
    if (!parked.selection.length) return '已重新打开 ' + label;
    const roots = await treeRoots(request);
    const found = parked.selection.map(steps => resolvePath(roots, steps)).filter((uuid): uuid is string => !!uuid);
    if (found.length) selection.set(found);
    const lost = parked.selection.length - found.length;
    return '已重新打开 ' + label + '，恢复选中 ' + found.length + ' 个节点' + (lost ? '；' + lost + ' 个按原路径找不到（可能被这次拉取改动），未选中' : '');
}
