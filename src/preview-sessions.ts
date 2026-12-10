import { PreviewDebugService, PreviewPage, validateToolArgs } from './preview-debug';
import { maskPasswords } from './runtime-inspector-hub';
import { RejectedBeforeWrite } from './tool-errors';

// 多个预览会话：内嵌预览（embedded，始终存在、默认）加最多两个外部预览（external:<配置名>）。
// 每个会话有自己的 PreviewDebugService，所以采集、检查点、测试环境检查都各自独立；
// 不传 previewSession 的调用发给当前会话，当前会话默认是内嵌预览，与只有内嵌预览时的行为一致。
export const EMBEDDED_SESSION = 'embedded';
export const MAX_EXTERNAL_SESSIONS = 2;
const sessionPattern = /^(embedded|external:[a-z0-9][a-z0-9-]{0,31})$/;
type PageState = { present: boolean; connected: boolean; targetId: string | null; generation: number };
interface ToolSchema { name: string; inputSchema: { properties: Record<string, any>; required?: string[] } }
export interface ExternalPage extends PreviewPage {
    profileName: string;
    rawTargetId: string;
    describe(): Record<string, unknown>;
    inspectorCall(method: string, args: unknown[]): Promise<unknown>;
    reload(options?: { timeoutMs?: number; clearHttpCache?: boolean }): Promise<Record<string, unknown>>;
    close(): void;
}
export interface PreviewSessionDeps {
    embedded(): PreviewDebugService;
    embeddedStatus(): PageState | null;
    attach(profile: string, targetId: string): Promise<ExternalPage>;
    describeProfile(profile: string): Promise<Record<string, unknown>>;
    launch(profile: string): Promise<unknown>;
    createService(page: ExternalPage, runtime: (name: string, args: Record<string, unknown>) => Promise<unknown>): PreviewDebugService;
}
interface ExternalSession { id: string; page: ExternalPage; service: PreviewDebugService }

// 外部预览没有 Creator 检查器面板；只提供 AI 工具需要的只读查询和刷新，其余运行时检查器操作明确拒绝。
export function externalRuntime(page: ExternalPage): (name: string, args: Record<string, unknown>) => Promise<unknown> {
    return async (name, args) => {
        const uuid = String(args.uuid || ''), session = String(args.sessionId || '');
        switch (name) {
            case 'runtime_inspector_status': return { preview: page.describe(), note: '外部预览没有 Creator 检查器面板；支持 runtime_inspector_hierarchy、layout、locate、inspect' };
            case 'runtime_inspector_hierarchy': return page.inspectorCall('hierarchy', [args]);
            case 'runtime_inspector_layout': return page.inspectorCall('layout', [args]);
            case 'runtime_inspector_locate': return page.inspectorCall('locate', [args]);
            case 'runtime_inspector_inspect': return maskPasswords(await page.inspectorCall('inspect', [uuid, session, { componentId: args.componentId, all: args.all === true, fieldPaths: args.fieldPaths }]));
            case 'browser_debug_reload':
                if (args.configCorsOnceUrl !== undefined) throw new RejectedBeforeWrite('configCorsOnceUrl 只支持内嵌预览，外部预览未刷新');
                return page.reload({ timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined, clearHttpCache: args.clearHttpCache === true });
            default: throw new RejectedBeforeWrite(name + ' 只支持内嵌预览；外部预览可用 runtime_inspector_hierarchy、layout、locate、inspect');
        }
    };
}

export class PreviewSessions {
    private current = EMBEDDED_SESSION;
    private readonly external = new Map<string, ExternalSession>();
    // 所有附着排成一条队列：上限检查、读取同名旧会话和登记新会话之间不会插入另一次附着。
    private attachQueue: Promise<unknown> = Promise.resolve();
    // close() 后递增；附着等待期间整张表被关闭时，新连接不再登记。
    private epoch = 0;
    constructor(private readonly deps: PreviewSessionDeps, private readonly schemas: ToolSchema[]) {}

    get currentSession(): string { return this.current; }
    private schema(name: string): ToolSchema | undefined { return this.schemas.find(tool => tool.name === name); }
    private label(id: string): { id: string; kind: 'embedded' | 'external'; targetId: string | null; profile?: string } {
        if (id === EMBEDDED_SESSION) return { id, kind: 'embedded', targetId: this.deps.embeddedStatus()?.targetId ?? null };
        const entry = this.external.get(id)!;
        return { id, kind: 'external', targetId: entry.page.status().targetId, profile: entry.page.profileName };
    }
    private resolve(id: string): PreviewDebugService {
        if (id === EMBEDDED_SESSION) return this.deps.embedded();
        const entry = this.external.get(id);
        if (!entry) throw new RejectedBeforeWrite('预览会话 ' + id + ' 未附着；用 browser_debug_sessions 查看现有会话，或用 browser_debug_sessions {action:"attach"} 附着');
        return entry.service;
    }
    // 结果对象都带上 previewSession；非对象结果只在外部会话时包一层，内嵌会话保持原样。
    private static tag(result: unknown, label: Record<string, unknown>, embedded: boolean): unknown {
        if (result && typeof result === 'object' && !Array.isArray(result) && !Buffer.isBuffer(result)) return { ...result as Record<string, unknown>, previewSession: label };
        return embedded ? result : { result, previewSession: label };
    }

    async call(name: string, input: unknown): Promise<unknown> {
        // connect 是只读工具（命令行不带 --allow-write 也能调用），附着和切换当前会话会改共享状态，只放在非只读的 browser_debug_sessions。
        if (name === 'browser_debug_connect' && input && typeof input === 'object' && !Array.isArray(input) && ('targetId' in input || 'select' in input))
            throw new RejectedBeforeWrite('browser_debug_connect 只读，不附着也不切换会话；附着用 browser_debug_sessions {action:"attach", profile, targetId}，切换用 {action:"select", previewSession}');
        const all = validateToolArgs(this.schema(name), input);
        const { previewSession, ...args } = all;
        if (previewSession !== undefined && (typeof previewSession !== 'string' || !sessionPattern.test(previewSession)))
            throw new RejectedBeforeWrite('previewSession 只能是 embedded 或 external:<配置名>');
        if (name === 'browser_debug_sessions') return this.sessions(args, previewSession as string | undefined);
        if (name === 'browser_debug_launch_external') return this.deps.launch(typeof args.profile === 'string' ? args.profile : 'default');
        if (name === 'browser_debug_connect' && args.profile !== undefined) return this.describeProfile(args.profile as string, previewSession as string | undefined);
        const id = (previewSession as string | undefined) ?? this.current;
        const service = this.resolve(id);
        const label = this.label(id);
        return PreviewSessions.tag(await service.call(name, args), label, id === EMBEDDED_SESSION);
    }

    list(): Record<string, unknown> {
        const embedded = this.deps.embeddedStatus();
        return { current: this.current, maxExternal: MAX_EXTERNAL_SESSIONS,
            sessions: [{ id: EMBEDDED_SESSION, kind: 'embedded', ...(embedded ?? { present: false, connected: false, targetId: null, generation: 0 }) },
                ...[...this.external.values()].map(entry => ({ id: entry.id, ...entry.page.describe() }))],
            note: '不传 previewSession 的工具发给 current；每个会话的采集、检查点、正式服授权分别独立' };
    }
    private async sessions(args: Record<string, unknown>, target: string | undefined): Promise<unknown> {
        const action = args.action ?? 'list';
        if (action !== 'attach' && (args.profile !== undefined || args.targetId !== undefined || args.select !== undefined))
            throw new RejectedBeforeWrite('profile、targetId、select 只用于 action:"attach"');
        if (action === 'attach') return this.connect(args, target);
        if (action === 'list') return this.list();
        if (!target) throw new RejectedBeforeWrite(action === 'select' ? '切换当前会话需要 previewSession' : '断开需要 previewSession');
        if (action === 'select') {
            if (target !== EMBEDDED_SESSION && !this.external.has(target)) throw new RejectedBeforeWrite('预览会话 ' + target + ' 未附着');
            this.current = target;
            return this.list();
        }
        if (action === 'detach') {
            if (target === EMBEDDED_SESSION) throw new RejectedBeforeWrite('内嵌预览不能断开；关闭 Creator 调试预览面板即可');
            if (!this.detach(target)) throw new RejectedBeforeWrite('预览会话 ' + target + ' 未附着');
            return { detached: target, ...this.list() };
        }
        throw new RejectedBeforeWrite('action 只能是 list、attach、select 或 detach');
    }
    private detach(id: string): boolean {
        const entry = this.external.get(id);
        if (!entry) return false;
        this.external.delete(id);
        if (this.current === id) this.current = EMBEDDED_SESSION;
        try { entry.service.close(); } finally { entry.page.close(); }
        return true;
    }
    // 只读：列出某个配置浏览器里的页面，不附着、不改当前会话。
    private async describeProfile(profile: string, target: string | undefined): Promise<unknown> {
        const id = 'external:' + profile;
        if (target !== undefined && target !== id) throw new RejectedBeforeWrite('previewSession 与 profile 不一致');
        return { ...await this.deps.describeProfile(profile), session: this.external.has(id) ? this.label(id) : null, current: this.current,
            note: '只读：列出该配置浏览器里的页面；eligible=true 的 targetId 可用 browser_debug_sessions {action:"attach"} 附着' };
    }
    private async connect(args: Record<string, unknown>, target: string | undefined): Promise<unknown> {
        const profile = typeof args.profile === 'string' ? args.profile : target?.startsWith('external:') ? target.slice('external:'.length) : 'default';
        const id = 'external:' + profile;
        if (target !== undefined && target !== id) throw new RejectedBeforeWrite('previewSession 与 profile 不一致');
        if (typeof args.targetId !== 'string') throw new RejectedBeforeWrite('附着需要 targetId；先用 browser_debug_connect {profile} 列出页面');
        const targetId = args.targetId, select = args.select === true;
        const work = this.attachQueue.catch(() => undefined).then(() => this.attach(id, profile, targetId, select));
        this.attachQueue = work;
        return work;
    }
    private async attach(id: string, profile: string, targetId: string, select: boolean): Promise<unknown> {
        const existing = this.external.get(id);
        if (existing && existing.page.rawTargetId === targetId && existing.page.status().present) {
            if (select) this.current = id;
            return this.connected(existing, true);
        }
        const limit = () => new RejectedBeforeWrite('最多同时附着 ' + MAX_EXTERNAL_SESSIONS + ' 个外部预览；先用 browser_debug_sessions 断开一个');
        if (!existing && this.external.size >= MAX_EXTERNAL_SESSIONS) throw limit();
        const epoch = this.epoch;
        const page = await this.deps.attach(profile, targetId);
        // 等待期间表可能被断开或整体关闭：重新读取同名会话并复查上限，不覆盖未经关闭的条目。
        let service: PreviewDebugService;
        try {
            if (epoch !== this.epoch) throw new Error('附着期间预览会话已全部关闭，新连接已断开');
            if (!this.external.has(id) && this.external.size >= MAX_EXTERNAL_SESSIONS) throw limit();
            service = this.deps.createService(page, externalRuntime(page));
        } catch (error) { page.close(); throw error; }
        // 新会话建好后才替换同一配置的旧会话；附着失败时旧会话保持不变。
        try { if (this.external.has(id)) this.detach(id); }
        catch (error) { try { service.close(); } finally { page.close(); } throw error; }
        const entry = { id, page, service };
        this.external.set(id, entry);
        if (select) this.current = id;
        return this.connected(entry, false);
    }
    private async connected(entry: ExternalSession, reused: boolean): Promise<unknown> {
        return { ...entry.page.status(), ...entry.service.capture.status(), preference: await entry.service.reconcile(), reused,
            previewSession: this.label(entry.id), current: this.current,
            note: '已附着外部预览；运行环境保护与内嵌预览相同（rel 拒绝输入和页面命令，正式服点击／滚动需该会话自己的授权）。其他工具传 previewSession 指定会话' };
    }
    close(): void {
        this.epoch++;
        for (const id of [...this.external.keys()]) { try { this.detach(id); } catch { /* 卸载时尽量全部关闭 */ } }
        this.current = EMBEDDED_SESSION;
    }
}
