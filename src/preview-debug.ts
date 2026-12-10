import { RejectedBeforeWrite } from './tool-errors';
import { promises as fs } from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { PreviewCapture, CaptureOptions } from './preview-capture';
import { sourceRevision, projectRoot, defaultRevisionRoots } from './preview-revision';
import { t, MessageError } from './i18n';
import type { ToolSchema } from './config';

import { EvidenceObject, evidenceArray, normalizeEvidence, summarizeState, compareStates } from './preview-evidence';
import { sanitizeText } from './preview-sanitize';
import { ScenarioRunner } from './scenario-runner';
interface Edges { left: number; top: number; right: number; bottom: number }
export interface ScreenshotSpace extends Edges { width: number; height: number; visible: Edges }
interface Rect { x: number; y: number; width: number; height: number }
export interface ScreenshotRegion { pixels: Buffer; full: Buffer; clip: Rect & {scale: number}; pixelClip: Rect; screenshotSize: {width: number; height: number} }
export interface PreviewPage {
    options: { url: string; root: string };
    status(): { present: boolean; connected: boolean; targetId: string | null; generation: number };
    evaluate(expression: string, options?: { awaitPromise?: boolean }): Promise<unknown>;
    screenshot(): Promise<Buffer>;
    screenshotRegion(space: ScreenshotSpace, padding: number): Promise<ScreenshotRegion>;
    // One CDP command against the current page for preview input.
    command?(method: string, params?: Record<string, unknown>): Promise<any>;
    onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void;
}
// Everything project-dependent the service needs: the project identity the page bridge must report,
// the bridge object names and api version, the fingerprint roots and the per-machine directories.
export interface PreviewDebugSettings {
    projectId: string;
    bridge: { controlName: string; debugName: string; apiVersion: string; environmentField?: string; testEnvironments?: readonly string[] };
    // Set when git-desk.config.json could not be used; page commands are then refused instead of running on the defaults.
    configError?: string | null;
    revisionRoots?: readonly string[];
    stateDir: string;
    outputDir: string;
}
interface Identity { apiVersion: string; projectId?: string; projectUuid?: string; preview: boolean; sessionId: string; loadedRevision?: { scope?: string; digest?: string } | null; injectionOnly?: boolean; integration?: string; }
interface BridgeResult { identity: Identity; data: any; }
export type { ToolSchema };
const bridgeMethods = new Set(['identity', 'hierarchy', 'inspect', 'state', 'events', 'stats', 'uiList', 'uiOpen', 'uiClose', 'language', 'mockSet', 'mockList', 'mockClear', 'captureBodies']);
const objectLimit = 16384;
export const bridgeGraceMs = 15000;

// A CDP capture can hang while the preview panel is hidden or the page is paused. This bound stays below the MCP
// adapter's 25-second wait for screenshot tools, so the caller gets this reason instead of a bare adapter timeout.
export const SCREENSHOT_TIMEOUT_MS = 12000;
interface EvidencePacket { report: EvidenceObject; state: EvidenceObject; sessionId: string; captureId: string | null; generation: number; startSequence: number; startEventId: number; }
interface EvidenceCheckpoint { id: string; label: string; createdAt: string; sessionId: string; captureId: string | null; generation: number; afterSequence: number; afterEventId: number; state: EvidenceObject; }

export function validateToolArgs(schema: ToolSchema | undefined, args: unknown): Record<string, unknown> {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new RejectedBeforeWrite(t('preview.argsNotObject'));
    const record = args as Record<string, unknown>;
    if (!schema) return record;
    for (const key of schema.inputSchema.required ?? []) if (!Object.prototype.hasOwnProperty.call(record, key)) throw new RejectedBeforeWrite(t('preview.argMissing', { key }));
    for (const [key, value] of Object.entries(record)) {
        const field = schema.inputSchema.properties[key];
        if (!field) throw new RejectedBeforeWrite(t('preview.argUnknown', { key }));
        if (field.type === 'boolean' && typeof value !== 'boolean') throw new RejectedBeforeWrite(t('preview.argBoolean', { key }));
        if (field.type === 'string' && (typeof value !== 'string' || value.length < (field.minLength ?? 0) || value.length > (field.maxLength ?? 4096) || (field.enum && !field.enum.includes(value)))) throw new RejectedBeforeWrite(t('preview.argInvalid', { key }));
        if (field.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value) || (field.minimum !== undefined && value < field.minimum) || (field.maximum !== undefined && value > field.maximum))) throw new RejectedBeforeWrite(t('preview.argNumber', { key }));
        if (field.type === 'integer' && (!Number.isSafeInteger(value) || (value as number) < (field.minimum ?? -Infinity) || (value as number) > (field.maximum ?? Infinity))) throw new RejectedBeforeWrite(t('preview.argInteger', { key }));
        const anyItems = field.type === 'array' && field.items && typeof field.items === 'object' && !('type' in field.items);
        if (anyItems && (!Array.isArray(value) || value.length > 200 || JSON.stringify(value).length > 64 * 1024)) throw new RejectedBeforeWrite(t('preview.argJsonArray', { key }));
        if (field.type === 'array' && !anyItems && (!Array.isArray(value) || value.length > 200 || value.some(item => typeof item !== 'string'))) throw new RejectedBeforeWrite(t('preview.argStringArray', { key }));
        if (field.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value).length > objectLimit)) throw new RejectedBeforeWrite(t('preview.argObject', { key }));
    }
    return record;
}

// In-process replacement for the former standalone browser-debug MCP: the page observer switch,
// the redacted event capture, bridge queries and evidence export, all over the bound preview page.
export class PreviewDebugService {
    readonly capture: PreviewCapture;
    private desired: boolean | null = null;
    private lastError: string | null = null;
    private navigatedAt = Date.now();
    private applied: string | null = null;
    private detach?: () => void;
    private readonly preferenceFile: string;
    private readonly outputRoot: string;
    private readonly checkpoints = new Map<string, EvidenceCheckpoint>();
    private readonly scenarios: ScenarioRunner;
    constructor(private page: PreviewPage, private runtime: (name: string, args: Record<string, unknown>) => Promise<unknown>, private schemas: ToolSchema[], private settings: PreviewDebugSettings) {
        this.capture = new PreviewCapture(page.options.url);
        const url = new URL(page.options.url);
        const key = createHash('sha256').update(page.options.root + '\0' + url.origin + url.pathname).digest('hex');
        this.preferenceFile = path.join(settings.stateDir, 'observer-' + key + '.json');
        this.outputRoot = settings.outputDir;
        const service = this;
        // Verification scenarios run through this same dispatcher, so every step keeps its own checks and test environment guard.
        this.scenarios = new ScenarioRunner({ call: (name, args) => this.call(name, args), requireTestEnvironment: action => this.requireTestEnvironment(action),
            captureState: () => ({ active: this.capture.active, newestEventId: this.capture.eventsBuffer[this.capture.eventsBuffer.length - 1]?.id ?? 0, sessionId: this.capture.sessionId }),
            stopCapture: () => { this.capture.stop(); this.checkpoints.clear(); }, scenarioRoot: path.join(page.options.root, 'debug-scenarios'),
            get outputRoot() { return service.outputRoot; }, get dataRoot() { return service.outputRoot; } });
        this.detach = page.onEvent((method, params) => {
            this.capture.handle(method, params);
            if (method === 'Page.frameNavigated' && !(params as { frame?: { parentId?: string } }).frame?.parentId) { this.applied = null; this.navigatedAt = Date.now(); }
        });
    }
    close(): void { this.detach?.(); this.detach = undefined; this.capture.stop(); this.checkpoints.clear(); }

    private async readPreference(): Promise<{ enabled: boolean; updatedAt: number }> {
        let data: { schema?: number; enabled?: unknown; updatedAt?: unknown };
        try { data = JSON.parse(await fs.readFile(this.preferenceFile, 'utf8')); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { enabled: false, updatedAt: 0 }; throw error; }
        if (data.schema !== 1 || typeof data.enabled !== 'boolean') throw new MessageError('preview.preferenceInvalid');
        const updatedAt = typeof data.updatedAt === 'number' && Number.isSafeInteger(data.updatedAt) && data.updatedAt >= 0 ? data.updatedAt : 0;
        return { enabled: data.enabled, updatedAt };
    }
    private async writePreference(enabled: boolean, timestamp?: number): Promise<number> {
        const updatedAt = timestamp ?? Math.max(Date.now(), (await this.readPreference()).updatedAt + 1);
        await fs.mkdir(path.dirname(this.preferenceFile), { recursive: true, mode: 0o700 });
        const temporary = this.preferenceFile + '.' + randomUUID();
        await fs.writeFile(temporary, JSON.stringify({ schema: 1, enabled, updatedAt }) + '\n', { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, this.preferenceFile);
        return updatedAt;
    }
    private guard(): string {
        const url = new URL(this.page.options.url);
        return `if (location.origin !== ${JSON.stringify(url.origin)} || location.pathname !== ${JSON.stringify(url.pathname)}) throw new Error('Preview page changed');`;
    }
    // The page bridge reports the project it was built for; it must be the project Creator has open.
    private identityCheck(): string {
        return `(identity.projectId ?? identity.projectUuid) !== ${JSON.stringify(this.settings.projectId)} || identity.apiVersion !== ${JSON.stringify(this.settings.bridge.apiVersion)}`;
    }
    private async control(enabled: boolean, updatedAt: number): Promise<Record<string, unknown>> {
        const value = await this.page.evaluate(`(() => { ${this.guard()}
            const control = window[${JSON.stringify(this.settings.bridge.controlName)}];
            if (!control) throw Error(${JSON.stringify(t('preview.bridgeControlMissing', { name: this.settings.bridge.controlName }))});
            const identity = control.identity();
            if (${this.identityCheck()}) throw Error(${JSON.stringify(t('preview.bridgeMismatch'))});
            const result = control.setEnabled(${JSON.stringify(enabled)}, ${JSON.stringify(updatedAt)});
            if (${JSON.stringify(enabled)} && !result.applied) throw Error(${JSON.stringify(t('preview.bridgeWaitingGame'))});
            return result.cleanup || result;
        })()`, { awaitPromise: false });
        return (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    }
    status(): Record<string, unknown> {
        const page = this.page.status(), waiting = this.startupWait(this.lastError);
        // Past the grace period a page without the bridge is a project that does not install one: a state, not an error.
        const noBridge = !waiting && this.lastError !== null && this.lastError === t('preview.bridgeControlMissing', { name: this.settings.bridge.controlName });
        return { enabled: this.desired === true, applied: this.applied === page.targetId && page.connected, lastError: waiting || noBridge ? null : this.lastError, waiting: waiting ? this.lastError : null, noBridge };
    }
    // While the page connects and the game boots, "not applied yet" is expected for a few seconds and is reported
    // as waiting, not as an error. Matched against the localized texts of the message ids, so it works in every
    // language. A missing bridge only counts as waiting shortly after a page load: a project that never installs
    // one must still see why bridge tools fail.
    private startupWait(error: string | null): boolean {
        if (!error) return false;
        if (error === t('preview.waitingConnection') || error === t('preview.bridgeWaitingGame')) return true;
        return error === t('preview.bridgeControlMissing', { name: this.settings.bridge.controlName }) && Date.now() - this.navigatedAt < bridgeGraceMs;
    }
    // Pushes the saved choice to the page; called after bind, on reload and from the panel's status poll.
    // A newer choice made inside the page (its own debug panel) wins over the saved one, as before.
    async reconcile(explicit = false, page?: { enabled?: unknown; updatedAt?: unknown } | null): Promise<Record<string, unknown>> {
        const state = this.page.status();
        try {
            const saved = await this.readPreference();
            if (this.desired === null) this.desired = saved.enabled;
            if (!state.connected) { this.applied = null; this.lastError = this.desired ? t('preview.waitingConnection') : null; return this.status(); }
            if (!explicit && page && typeof page.enabled === 'boolean' && typeof page.updatedAt === 'number' && Number.isSafeInteger(page.updatedAt) && page.updatedAt > saved.updatedAt) {
                await this.writePreference(page.enabled, page.updatedAt);
                this.desired = page.enabled;
                if (page.enabled) this.applied = state.targetId;
            }
            if (!this.desired) {
                if (this.applied !== null || explicit) { await this.control(false, (await this.readPreference()).updatedAt); this.applied = null; }
                this.lastError = null; return this.status();
            }
            if (this.applied !== state.targetId) {
                await this.control(true, (await this.readPreference()).updatedAt);
                this.applied = state.targetId;
            }
            this.lastError = null;
        } catch (error) { this.applied = null; this.lastError = error instanceof Error ? error.message : String(error); }
        return this.status();
    }
    async setEnabled(enabled: boolean): Promise<string> {
        if (typeof enabled !== 'boolean') throw new MessageError('preview.switchBoolean');
        await this.writePreference(enabled);
        this.desired = enabled;
        const result = await this.reconcile(true);
        if (result.lastError) return t('preview.switchSavedPending', { state: t(enabled ? 'preview.switchOn' : 'preview.switchOff'), error: String(result.lastError) });
        return enabled ? (result.applied ? t('preview.switchEnabledApplied') : t('preview.switchEnabledPending')) : t('preview.switchDisabledSynced');
    }
    private async bridge(method: string, args: unknown[] = []): Promise<BridgeResult> {
        if (!bridgeMethods.has(method)) throw new MessageError('preview.bridgeMethodUnknown');
        // Commands may resolve asynchronously (view loading, language reload); a bounded wait keeps the MCP call from hanging.
        const value = await this.page.evaluate(`(async () => { ${this.guard()}
            const api = window[${JSON.stringify(this.settings.bridge.debugName)}];
            // No control object either means the project installs no page bridge at all; say so instead of asking to enable.
            if (!api) throw new Error(window[${JSON.stringify(this.settings.bridge.controlName)}] ? ${JSON.stringify(t('preview.bridgeNotEnabled'))} : ${JSON.stringify(t('preview.bridgeControlMissing', { name: this.settings.bridge.controlName }))});
            const identity = api.identity();
            if (${this.identityCheck()} || identity.preview !== true) throw new Error(${JSON.stringify(t('preview.bridgeMismatch'))});
            if (typeof api[${JSON.stringify(method)}] !== 'function') throw new Error(${JSON.stringify(t('preview.bridgeMethodMissing', { method }))});
            const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(${JSON.stringify(t('preview.bridgeTimeout'))})), 20000));
            return { identity, data: await Promise.race([Promise.resolve(api[${JSON.stringify(method)}](...${JSON.stringify(args)})), timeout]) };
        })()`, { awaitPromise: true }) as BridgeResult | undefined;
        if (!value?.identity?.sessionId) throw new MessageError('preview.bridgeInvalidResult');
        if (JSON.stringify(value).length > 4 * 1024 * 1024) throw new MessageError('preview.bridgeResultTooLarge');
        return value;
    }
    private async identity({ compareDisk = false }: { compareDisk?: boolean } = {}): Promise<Record<string, unknown>> {
        const result: Record<string, unknown> = { ...await this.bridge('identity') };
        if (compareDisk) {
            const disk = await sourceRevision(this.page.options.root, this.settings.revisionRoots ?? defaultRevisionRoots);
            const again = await this.bridge('identity');
            const identity = result.identity as Identity;
            if (again.identity.sessionId !== identity.sessionId) throw new MessageError('preview.reloadedDuringCompare');
            result.disk = disk;
            result.stampMatchesDisk = identity.loadedRevision?.scope === disk.scope && identity.loadedRevision?.digest === disk.digest;
            result.freshness = (identity.injectionOnly || identity.integration === 'project-preview') ? 'disk-snapshot-only; runtime-session-does-not-assert-compiled-freshness' : result.stampMatchesDisk ? 'stamp-matches-scoped-disk-snapshot; compiled-modules-and-live-assets-not-proven' : 'stamp-differs-or-missing; restamp-compile-reload-required';
        }
        return { ...result, preference: this.status() };
    }
    private async evidenceDirectory(): Promise<string> {
        await projectRoot(this.page.options.root);
        if (!path.isAbsolute(this.outputRoot)) throw new MessageError('preview.outputDirRelative', { directory: this.outputRoot });
        await fs.mkdir(this.outputRoot, { recursive: true, mode: 0o700 });
        const actual = await fs.realpath(this.outputRoot);
        const directory = path.join(actual, 'evidence-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8));
        await fs.mkdir(directory, { mode: 0o700 });
        return directory;
    }
    private async evidencePacket(args: Record<string, unknown>, maximum = 200): Promise<EvidencePacket> {
        const startedAt = new Date().toISOString(), generation = this.page.status().generation, captureId = this.capture.sessionId;
        const checkpoint = typeof args.checkpointId === 'string' ? this.checkpoints.get(args.checkpointId) : undefined;
        if (args.checkpointId !== undefined && !checkpoint) throw Error('检查点不存在或已被淘汰，请创建新检查点');
        if (checkpoint && (checkpoint.generation !== generation || checkpoint.captureId !== captureId)) throw Error('检查点对应的预览或采集会话已变化');
        const startEventId = this.capture.eventsBuffer[this.capture.eventsBuffer.length - 1]?.id ?? 0;
        const first = await this.bridge('events', [0, 1]);
        const startSequence = Number(first.data.lastSequence) || 0, sessionId = first.identity.sessionId;
        if (checkpoint && checkpoint.sessionId !== sessionId) throw Error('检查点对应的页面桥会话已变化');
        const limit = Math.min(maximum, typeof args.limit === 'number' ? args.limit : 100);
        const afterSequence = typeof args.afterSequence === 'number' ? args.afterSequence : checkpoint?.afterSequence ?? Math.max(0, startSequence - limit);
        const afterEventId = typeof args.afterEventId === 'number' ? args.afterEventId : checkpoint?.afterEventId ?? Math.max(0, startEventId - limit);
        if (checkpoint && (afterSequence < checkpoint.afterSequence || afterEventId < checkpoint.afterEventId)) throw Error('分页游标不能早于检查点');
        const identity = await this.identity({ compareDisk: args.compareDisk === true });
        const hierarchy = await this.bridge('hierarchy', [{ activeOnly: true, limit: 300, maxDepth: 30, includeText: false }]);
        const state = await this.bridge('state');
        const trace = await this.bridge('events', [afterSequence, limit]);
        const final = await this.bridge('identity');
        if ([hierarchy, state, trace, final].some(item => item.identity.sessionId !== sessionId) ||
            (identity.identity as Identity).sessionId !== sessionId || this.capture.sessionId !== captureId || this.page.status().generation !== generation) throw Error('取证期间页面或采集会话发生变化，未返回混合现场');
        let entries = evidenceArray(trace.data.entries).map(({ bodies, ...event }) => bodies === undefined ? event : { ...event, bodiesOmitted: true });
        const originalBridgeCount = entries.length;
        const eligible = this.capture.eventsBuffer.filter(event => event.id > afterEventId);
        const matches = eligible.filter(event => event.pageGeneration === this.capture.pageGeneration), recent = matches.slice(0, limit);
        const oldest = this.capture.eventsBuffer[0]?.id ?? 0;
        let browserEvents = recent.map(event => ({ id: event.id, time: event.time, category: event.category, level: event.level,
            ...(event.category === 'marker' ? { message: event.message } : {}), requestId: event.requestId, operationId: event.operationId,
            status: event.status, outcome: event.outcome, method: event.method, url: event.url, source: event.source, pageGeneration: event.pageGeneration,
            elapsedMs: event.elapsedMs, resourceType: event.resourceType, canceled: event.canceled, networkErrorCode: event.networkErrorCode,
            blockedRpcMethod: event.blockedRpcMethod, recoveryPhase: event.recoveryPhase,
            direction: event.direction, opcode: event.opcode, encodedPayloadLength: event.encodedPayloadLength }));
        const summary = summarizeState(state.data, hierarchy.data);
        let unified = normalizeEvidence(entries, browserEvents, sessionId, captureId, this.capture.pageGeneration), responseBudgetReduced = false;
        while (maximum <= 200 && Buffer.byteLength(JSON.stringify(unified)) > 112 * 1024 && (entries.length > 1 || browserEvents.length > 1)) {
            if (entries.length >= browserEvents.length && entries.length > 1) entries = entries.slice(0, Math.max(1, Math.floor(entries.length / 2)));
            else browserEvents = browserEvents.slice(0, Math.max(1, Math.floor(browserEvents.length / 2)));
            unified = normalizeEvidence(entries, browserEvents, sessionId, captureId, this.capture.pageGeneration); responseBudgetReduced = true;
        }
        const nextSequence = entries[entries.length - 1]?.sequence ?? afterSequence;
        const bridgeHasMore = trace.data.hasMore === true || entries.length < originalBridgeCount;
        const browserCoverage = { ...this.capture.status(), exportedEvents: browserEvents.length, hasMore: matches.length > browserEvents.length,
            nextEventId: matches.length > browserEvents.length ? browserEvents[browserEvents.length - 1]?.id ?? afterEventId : this.capture.eventsBuffer[this.capture.eventsBuffer.length - 1]?.id ?? afterEventId,
            excludedOtherOrUnknownPage: eligible.length - matches.length, gap: afterEventId < oldest - 1 };
        const report: EvidenceObject = { schemaVersion: 2, startedAt, finishedAt: new Date().toISOString(), identity,
            interval: { checkpointId: checkpoint?.id ?? null, label: checkpoint?.label ?? null,
                mode: checkpoint ? 'since-checkpoint' : args.afterSequence !== undefined || args.afterEventId !== undefined ? 'cursors' : 'recent',
                afterSequence, afterEventId, sessionId, captureId, generation },
            hierarchy: hierarchy.data, state: state.data, stateSummary: summary,
            stateChanges: checkpoint ? compareStates(checkpoint.state, summary) : null,
            trace: { ...trace.data, entries, nextSequence, hasMore: bridgeHasMore }, browserCapture: browserCoverage, unified,
            next: { afterSequence: nextSequence, afterEventId: browserCoverage.nextEventId },
            coverage: { bridgeGap: trace.data.gap === true, browserGap: browserCoverage.gap,
                bridgeHasMore, browserHasMore: browserCoverage.hasMore, responseBudgetReduced,
                bridgeDropped: trace.data.dropped, pendingEvicted: trace.data.evictedPending, operationCoverage: trace.data.operationCoverage ?? null,
                operationObservedAt: trace.data.operationObservedAt ?? null,
                traceScope: trace.data.coverage, browserDropped: this.capture.status().droppedEvents, requestMetadataEvicted: this.capture.status().requestMetadataEvicted,
                excludedOtherOrUnknownPage: browserCoverage.excludedOtherOrUnknownPage,
                browserCaptureActive: this.capture.active, hierarchyTruncated: hierarchy.data.truncated === true || hierarchy.data.scanLimitReached === true || hierarchy.data.depthTruncated === true },
            timeline: [...entries.map(event => ({ source: 'bridge', time: Number(event.time), event })),
                ...browserEvents.map(event => ({ source: 'browser', time: Date.parse(event.time), event }))].sort((a, b) => a.time - b.time),
            notes: ['多次查询不是原子状态快照；两个游标分别分页。记录遗漏、未启用采集和截断不等于没有发生错误。',
                '来源内请求/操作编号精确分组，links 只记录同步调用栈；不推断跨异步上下文、浏览器/项目桥和服务器之间的因果关系。',
                'Browser console text, WebSocket payloads and captured request/response bodies are omitted. Screenshot pixels can still contain personal information.',
                'UI 方法返回不证明动画完成；资源 Promise 返回不证明节点引用已释放；WS 帧不证明业务通知被应用。',
                '源码摘要一致不证明编译模块或运行 Prefab 已更新。'] };
        return { report, state: summary, sessionId, captureId, generation, startSequence, startEventId };
    }
    private async checkpoint(label: string): Promise<Record<string, unknown>> {
        const packet = await this.evidencePacket({ limit: 1 });
        const item: EvidenceCheckpoint = { id: randomUUID(), label: sanitizeText(label, 120), createdAt: new Date().toISOString(),
            sessionId: packet.sessionId, captureId: packet.captureId, generation: packet.generation,
            afterSequence: packet.startSequence, afterEventId: packet.startEventId, state: packet.state };
        while (this.checkpoints.size >= 8) this.checkpoints.delete(this.checkpoints.keys().next().value!);
        this.checkpoints.set(item.id, item);
        const { state, ...metadata } = item;
        return { ...metadata, nodesObserved: Object.keys(state.nodes as Record<string, unknown>).length, retainedCheckpoints: this.checkpoints.size, coverage: packet.report.coverage,
            note: '游标位于检查点读取开始；状态在随后的多次查询中取得。仅记录现场，不执行复现动作。' };
    }
    private async evidence(args: Record<string, unknown>): Promise<Record<string, unknown>> {
        const { report } = await this.evidencePacket(args);
        const summary = report.stateSummary as EvidenceObject;
        const comparison = report.stateChanges as EvidenceObject | null;
        const changes = comparison ? evidenceArray(comparison.changes) : [];
        return { schemaVersion: report.schemaVersion, startedAt: report.startedAt, finishedAt: report.finishedAt,
            identity: report.identity, interval: report.interval, unified: report.unified,
            stateChanges: comparison ? { ...comparison, changes: changes.slice(0, 50), truncated: comparison.truncated === true || changes.length > 50 } : null,
            stateSummary: { connectionState: summary.connectionState, activeRequests: summary.activeRequests,
                nodesObserved: Object.keys(summary.nodes as Record<string, unknown>).length, coverage: summary.coverage },
            next: report.next, coverage: report.coverage, notes: report.notes };
    }
    async exportEvidence({ screenshot = true, compareDisk = false, checkpointId }: { screenshot?: boolean; compareDisk?: boolean; checkpointId?: string } = {}): Promise<Record<string, unknown>> {
        const packet = await this.evidencePacket({ compareDisk, checkpointId, limit: 1000 }, 1000);
        const { sessionId, captureId, generation, report } = packet;
        let pixels: Buffer | undefined;
        if (screenshot) { pixels = await this.captureWithin('取证截图', () => this.page.screenshot()); if (pixels.length > 20 * 1024 * 1024) throw new Error('截图超过 20 MiB'); }
        const final = await this.bridge('identity');
        if (final.identity.sessionId !== sessionId || this.capture.sessionId !== captureId || this.page.status().generation !== generation) throw Error('导出期间预览或采集会话发生变化，未保存现场');
        const directory = await this.evidenceDirectory();
        const files: Array<{ name: string; sha256: string }> = [];
        const save = async (name: string, bytes: Buffer | string) => { await fs.writeFile(path.join(directory, name), bytes, { flag: 'wx', mode: 0o600 }); files.push({ name, sha256: createHash('sha256').update(bytes).digest('hex') }); };
        try {
            await save('evidence.json', JSON.stringify(report, null, 2) + '\n');
            if (pixels) await save('screenshot.png', pixels);
            await save('README.md', t('preview.evidenceReadme', { sessionId }));
            await save('manifest.json', JSON.stringify({ complete: true, schemaVersion: 2, sessionId, checkpointId: checkpointId ?? null, files, coverage: report.coverage }, null, 2) + '\n');
        } catch (error) { throw new Error('现场写入失败，目录保留但不完整：' + directory + '：' + (error instanceof Error ? error.message : String(error))); }
        return { directory, sessionId, complete: true, files, screenshotIncluded: !!pixels, coverage: report.coverage, next: report.next };
    }

    // --- Seeing and operating the game: screenshots, clicks and text input on the embedded preview. ---
    private cdp(method: string, params: Record<string, unknown> = {}): Promise<any> {
        if (!this.page.command) throw new Error('当前预览不支持输入与裁切截图');
        return this.page.command(method, params);
    }
    // Chromium resolves Input.dispatchMouseEvent only once the renderer acknowledges it, so a page stuck in JS or at a
    // breakpoint would stall a drag with the button held. Each mouse event used by scroll and drag is time-boxed.
    inputTimeoutMs = 3000;
    screenshotTimeoutMs = SCREENSHOT_TIMEOUT_MS;
    // The capture itself cannot be cancelled; a late result is dropped and nothing is written for it.
    private captureWithin<T>(label: string, work: () => Promise<T>): Promise<T> {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}在 ${this.screenshotTimeoutMs / 1000} 秒内没有返回：调试预览面板可能不可见、页面卡在加载或断点。先用 browser_debug_status 或 runtime_inspector_status 核对，再重新截图`)), this.screenshotTimeoutMs); });
        return Promise.race([work(), timeout]).finally(() => clearTimeout(timer));
    }
    private mouse(params: Record<string, unknown>): Promise<any> {
        const sent = this.cdp('Input.dispatchMouseEvent', params);
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`页面 ${this.inputTimeoutMs} ms 内没有响应输入（${params.type}），可能卡在脚本或断点`)), this.inputTimeoutMs); });
        return Promise.race([sent, timeout]).finally(() => clearTimeout(timer));
    }
    private async locate(args: Record<string, unknown>): Promise<Record<string, any>> {
        if (typeof args.uuid !== 'string' && typeof args.path !== 'string') throw new Error('需要 uuid 或 path（来自 runtime_inspector_hierarchy）');
        try { return await this.runtime('runtime_inspector_locate', { ...(typeof args.uuid === 'string' ? { uuid: args.uuid } : { path: args.path }) }) as Record<string, any>; }
        catch (error) { const text = error instanceof Error ? error.message : String(error); throw new Error(/is not a function|locate/.test(text) && !/找不到|多个/.test(text) ? '页面里的检查器是旧版本，请刷新调试预览后重试' : text); }
    }
    // The configured environment comes from the preview control,
    // so the check does not depend on the observer being enabled.
    private async environment(): Promise<string | null> {
        const field = this.settings.bridge.environmentField ?? 'environment';
        const value = await this.page.evaluate(`(() => { ${this.guard()}
            const control = window[${JSON.stringify(this.settings.bridge.controlName)}];
            if (!control) throw Error(${JSON.stringify(t('preview.bridgeControlMissing', { name: this.settings.bridge.controlName }))});
            const identity = control.identity();
            if (${this.identityCheck()}) throw Error(${JSON.stringify(t('preview.bridgeMismatch'))});
            if (!identity || !(${JSON.stringify(field)} in identity)) throw Error(${JSON.stringify(t('preview.environmentFieldMissing', { field }))});
            return { environment: identity[${JSON.stringify(field)}] };
        })()`, { awaitPromise: false }) as { environment?: unknown } | null | undefined;
        if (!value || typeof value !== 'object') throw new MessageError('preview.bridgeInvalidResult');
        return typeof value.environment === 'string' && value.environment ? value.environment : null;
    }
    // Page commands run only on an allowed test environment; everything else, an environment that cannot be read
    // included, is refused before anything reaches the game.
    private async requireTestEnvironment(action: string): Promise<string> {
        if (this.settings.configError) throw new MessageError('preview.environmentConfigInvalid', { action, error: this.settings.configError });
        const allowed = this.settings.bridge.testEnvironments ?? ['dev', 'test', 'staging'];
        let environment: string | null;
        try { environment = await this.environment(); }
        catch (error) { throw new MessageError('preview.environmentUnreadable', { action, error: error instanceof Error ? error.message : String(error) }); }
        if (environment === null) throw new MessageError('preview.environmentNotReported', { action });
        if (!allowed.includes('*') && !allowed.includes(environment)) throw new MessageError('preview.environmentRefused', { action, environment, allowed: allowed.join(', ') });
        return environment;
    }
    // Tool dispatch for the MCP bridge; names are the ones the former standalone server exposed.
    private sameLoad(generation: number, action: string): void {
        if (this.page.status().generation !== generation) throw new Error(`确认运行环境后预览已重新加载，未执行${action}；重新定位节点后再试`);
    }
    private async lastSequence(): Promise<number | null> {
        try { const entries = (await this.bridge('events', [0, 1000])).data?.entries as Array<{ sequence?: number }> | undefined; return entries?.length ? Math.max(...entries.map(item => item.sequence ?? 0)) : 0; } catch { return null; }
    }
    private async after(sequence: number | null, waitMs: number): Promise<unknown> {
        await new Promise(resolve => setTimeout(resolve, waitMs));
        if (sequence === null) return { note: '调试采集未开启，没有时间线；需要请求记录时先 browser_debug_enable' };
        try { const data = (await this.bridge('events', [sequence, 100])).data; return { entries: data?.entries ?? [], pending: data?.pending ?? [] }; } catch (error) { return { note: '读取时间线失败：' + (error instanceof Error ? error.message : String(error)) }; }
    }
    private async shot(args: Record<string, unknown>): Promise<unknown> {
        const name = typeof args.fileName === 'string' ? args.fileName : 'game-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png';
        if (!/^[\w.-]+\.png$/i.test(name) || name.startsWith('.')) throw new Error('fileName 只能是普通的 .png 文件名');
        let pixels: Buffer, full: Buffer | undefined, region: Omit<ScreenshotRegion, 'pixels' | 'full'> | undefined, target: Record<string, unknown> | null = null;
        if (typeof args.uuid === 'string' || typeof args.path === 'string') {
            const generation = this.page.status().generation;
            const located = await this.locate(args);
            if (!located.rect) throw new Error('节点在画面上没有位置：' + (located.reason || '未知原因'));
            if (!located.screenshotSpace) throw new Error('无法换算节点在整屏截图中的位置，请刷新内嵌预览以加载新检查器并重新定位');
            const space = located.screenshotSpace, padding = typeof args.padding === 'number' ? args.padding : 8;
            const captured = await this.captureWithin('节点截图', () => this.page.screenshotRegion(space, padding));
            const after = await this.locate({uuid: located.uuid});
            if (generation !== this.page.status().generation || located.sessionId !== after.sessionId || located.path !== after.path ||
                JSON.stringify(located.screenshotSpace) !== JSON.stringify(after.screenshotSpace)) throw new Error('截图期间页面、缩放或目标位置已变化，请重新定位节点');
            pixels = captured.pixels;
            if (args.includeFull === true) full = captured.full;
            region = {clip: captured.clip, pixelClip: captured.pixelClip, screenshotSize: captured.screenshotSize};
            target = {uuid: located.uuid, path: located.path};
        } else pixels = await this.captureWithin('截图', () => this.page.screenshot());
        if (pixels.length > 20 * 1024 * 1024) throw new Error('截图超过 20 MiB');
        const directory = path.join(this.outputRoot, 'screenshots');
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        const file = path.join(directory, name);
        await fs.writeFile(file, pixels, { mode: 0o600, flag: 'wx' });
        const fullFile = full ? path.join(directory, 'full-' + randomUUID() + '.png') : undefined;
        if (fullFile && full) await fs.writeFile(fullFile, full, {mode: 0o600, flag: 'wx'});
        return { file, bytes: pixels.length, clip: null, ...region, ...(fullFile ? {fullFile} : {}), target, note: '用 Read 查看图片；截图可能含玩家信息，只留在本机' };
    }
    // Shared by click, scroll and drag: resolve the node to its on-screen centre and refuse when input there would
    // not reach it (inactive, off screen, covered, a non-interactable button); force:true overrides the last two.
    // verb is the short form used in "确认要…再传 force:true".
    private async aim(args: Record<string, unknown>, action: string, verb: string, checkButton: boolean): Promise<{ target: Record<string, any>; point: { x: number; y: number }; warnings: string[] }> {
        const warnings: string[] = [];
        const target = await this.locate(args);
        if (target.reason) throw new Error('不能' + action + ' ' + target.path + '：' + target.reason);
        if (checkButton && target.button && !target.button.interactable) { if (args.force !== true) throw new Error('按钮当前不可交互（interactable=false）：' + target.path + '；确认要' + verb + '再传 force:true'); warnings.push('按钮不可交互，仍按 force ' + action); }
        if (target.covered) { if (args.force !== true) throw new Error(action + '位置被 ' + target.covered.path + ' 挡住：' + target.path + '；确认要' + verb + '再传 force:true'); warnings.push(action + '位置被 ' + target.covered.path + ' 挡住，仍按 force ' + action); }
        if (!target.center) throw new Error('不能' + action + ' ' + target.path + '：节点在画面上没有位置');
        return { target, point: target.center, warnings };
    }
    private static point(point: { x: number; y: number }): { x: number; y: number } { return { x: Math.round(point.x * 100) / 100, y: Math.round(point.y * 100) / 100 }; }
    private async relocate(uuid: string): Promise<Record<string, any>> {
        try { return await this.locate({ uuid }); } catch (error) { return { gone: true, reason: error instanceof Error ? error.message : String(error) }; }
    }
    // The content offset of the ScrollView/PageView the node sits in, before and after, so an agent can tell whether it moved.
    private static scrollChange(before: Record<string, any> | null, after: Record<string, any> | null): unknown {
        const view = before?.scrollView;
        if (!view) return null;
        const now = after?.scrollView && after.scrollView.uuid === view.uuid ? after.scrollView : null;
        const offsetAfter = now?.offset ?? null;
        return { uuid: view.uuid, path: view.path, type: view.type, before: view.offset ?? null, after: offsetAfter, maxOffset: now?.maxOffset ?? view.maxOffset ?? null,
            ...(view.page !== undefined ? { pageBefore: view.page, pageAfter: now?.page ?? null } : {}),
            moved: !!view.offset && !!offsetAfter ? view.offset.x !== offsetAfter.x || view.offset.y !== offsetAfter.y : null };
    }
    private static sleep(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }
    // Clicks resolve a node to its on-screen centre and refuse when the click would not reach it, so a
    // reproduction never depends on guessed coordinates. Every press is real input to the page.
    private async click(args: Record<string, unknown>): Promise<unknown> {
        const generation = this.page.status().generation;
        const environment = await this.requireTestEnvironment('点击');
        let point: { x: number; y: number }, target: Record<string, any> | null = null, warnings: string[] = [];
        if (typeof args.x === 'number' && typeof args.y === 'number') point = { x: args.x, y: args.y };
        else ({ target, point, warnings } = await this.aim(args, '点击', '点', true));
        const sequence = await this.lastSequence();
        const base = { ...PreviewDebugService.point(point), button: 'left' };
        this.sameLoad(generation, '点击');
        await this.requireTestEnvironment('点击');
        await this.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...base, button: 'none' });
        await this.requireTestEnvironment('点击');
        this.sameLoad(generation, '点击');
        await this.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, clickCount: 1, buttons: 1 });
        this.sameLoad(generation, '释放点击');
        await this.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, clickCount: 1, buttons: 0 });
        const waitMs = typeof args.waitMs === 'number' ? args.waitMs : 800;
        const timeline = await this.after(sequence, waitMs);
        const afterTarget = target ? await this.relocate(target.uuid) : null;
        return { clicked: target ? { uuid: target.uuid, path: target.path } : null, point: base, environment, warnings, waitedMs: waitMs, timeline, target: afterTarget,
            note: 'This click sends real input to the active test preview.' };
    }
    // Mouse-wheel input at a node's centre (or a page point): cc.ScrollView/PageView scroll on wheel events in
    // the browser. The delta is split into steps about one frame apart; deltaY > 0 scrolls like turning the
    // wheel towards the user (content moves up), as DOM wheel events do.
    private async scroll(args: Record<string, unknown>): Promise<unknown> {
        const deltaX = typeof args.deltaX === 'number' ? args.deltaX : 0, deltaY = typeof args.deltaY === 'number' ? args.deltaY : 0;
        if (deltaX === 0 && deltaY === 0) throw new Error('deltaX 与 deltaY 至少一个不为 0');
        const hasPoint = typeof args.x === 'number' || typeof args.y === 'number';
        if (hasPoint && (typeof args.x !== 'number' || typeof args.y !== 'number')) throw new Error('按坐标滚动需要同时给 x 和 y');
        if (hasPoint && (typeof args.uuid === 'string' || typeof args.path === 'string')) throw new Error('uuid／path 与 x、y 只能给一种');
        const steps = typeof args.steps === 'number' ? args.steps : Math.min(5, Math.max(1, Math.ceil(Math.max(Math.abs(deltaX), Math.abs(deltaY)) / 100)));
        const generation = this.page.status().generation;
        const environment = await this.requireTestEnvironment('滚动');
        let point: { x: number; y: number }, target: Record<string, any> | null = null, warnings: string[] = [];
        if (hasPoint) point = { x: args.x as number, y: args.y as number };
        else ({ target, point, warnings } = await this.aim(args, '滚动', '滚', false));
        const sequence = await this.lastSequence();
        const base = PreviewDebugService.point(point);
        this.sameLoad(generation, '滚动');
        await this.mouse({ type: 'mouseMoved', ...base, button: 'none' });
        let sentX = 0, sentY = 0;
        for (let i = 1; i <= steps; i++) {
            if (i > 1) await PreviewDebugService.sleep(16);
            this.sameLoad(generation, i > 1 ? '后续滚动' : '滚动');
            await this.requireTestEnvironment('滚动');
            const x = Math.round(deltaX * i / steps * 100) / 100, y = Math.round(deltaY * i / steps * 100) / 100;
            await this.mouse({ type: 'mouseWheel', ...base, button: 'none', deltaX: Math.round((x - sentX) * 100) / 100, deltaY: Math.round((y - sentY) * 100) / 100 });
            sentX = x; sentY = y;
        }
        const waitMs = typeof args.waitMs === 'number' ? args.waitMs : 500;
        const timeline = await this.after(sequence, waitMs);
        const afterTarget = target ? await this.relocate(target.uuid) : null;
        return { scrolled: target ? { uuid: target.uuid, path: target.path } : null, point: base, delta: { x: deltaX, y: deltaY }, steps, environment, warnings, waitedMs: waitMs, timeline,
            scrollView: PreviewDebugService.scrollChange(target, afterTarget), target: afterTarget,
            note: '滚动是真实输入（鼠标滚轮），会触发列表加载等逻辑；只用于当前任务授权的复现，不替用户做真实业务操作' };
    }
    // An endpoint of a drag: a node (uuid/path), a page point (x/y) or, for the end only, an offset (dx/dy) from the start.
    private static endpoint(value: unknown, name: string, allowDelta: boolean): { uuid?: string; path?: string; x?: number; y?: number; dx?: number; dy?: number } {
        const shapes = allowDelta ? '{uuid}、{path}、{x,y} 或 {dx,dy}' : '{uuid}、{path} 或 {x,y}';
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(name + ' 应为 ' + shapes);
        const record = value as Record<string, unknown>, keys = Object.keys(record).sort().join(',');
        const text = (key: string, max: number) => typeof record[key] === 'string' && (record[key] as string).length >= 1 && (record[key] as string).length <= max;
        const number = (key: string, min: number, max: number) => typeof record[key] === 'number' && Number.isFinite(record[key]) && (record[key] as number) >= min && (record[key] as number) <= max;
        if (keys === 'uuid' && text('uuid', 64)) return { uuid: record.uuid as string };
        if (keys === 'path' && text('path', 1000)) return { path: record.path as string };
        if (keys === 'x,y' && number('x', 0, 20000) && number('y', 0, 20000)) return { x: record.x as number, y: record.y as number };
        if (allowDelta && keys === 'dx,dy' && number('dx', -5000, 5000) && number('dy', -5000, 5000)) {
            if (record.dx === 0 && record.dy === 0) throw new Error(name + ' 的 dx 与 dy 至少一个不为 0');
            return { dx: record.dx as number, dy: record.dy as number };
        }
        throw new Error(name + ' 应为 ' + shapes + '（x、y 为 0–20000 的页面 CSS 像素，dx、dy 绝对值不超过 5000）');
    }
    // Press at the start, move along a straight line in timed steps, release at the end. The button is always
    // released, also when a step fails or the page reloads mid-drag, so the page is never left with a pressed button.
    private async drag(args: Record<string, unknown>): Promise<unknown> {
        const from = PreviewDebugService.endpoint(args.from, 'from', false), to = PreviewDebugService.endpoint(args.to, 'to', true);
        const steps = typeof args.steps === 'number' ? args.steps : 10, durationMs = typeof args.durationMs === 'number' ? args.durationMs : 300, holdMs = typeof args.holdMs === 'number' ? args.holdMs : 0;
        const generation = this.page.status().generation;
        const environment = await this.requireTestEnvironment('拖动');
        let start: { x: number; y: number }, target: Record<string, any> | null = null, warnings: string[] = [];
        if (from.x !== undefined) start = { x: from.x, y: from.y as number };
        else ({ target, point: start, warnings } = await this.aim({ ...from, force: args.force === true }, '拖动', '拖', false));
        let end: { x: number; y: number }, endTarget: Record<string, any> | null = null;
        if (to.dx !== undefined) end = { x: start.x + to.dx, y: start.y + (to.dy as number) };
        else if (to.x !== undefined) end = { x: to.x, y: to.y as number };
        else {
            endTarget = await this.locate(to);
            if (endTarget.reason || !endTarget.center) throw new Error('不能拖到 ' + endTarget.path + '：' + (endTarget.reason || '节点在画面上没有位置'));
            end = endTarget.center;
        }
        if (end.x < 0 || end.y < 0) throw new Error('拖动终点在预览页面外：' + JSON.stringify(PreviewDebugService.point(end)));
        const sequence = await this.lastSequence();
        const a = PreviewDebugService.point(start), b = PreviewDebugService.point(end);
        this.sameLoad(generation, '拖动');
        await this.mouse({ type: 'mouseMoved', ...a, button: 'none' });
        const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
        let failure: unknown = null;
        try {
            await this.mouse({ type: 'mousePressed', ...a, button: 'left', clickCount: 1, buttons: 1 });
            if (holdMs > 0) await PreviewDebugService.sleep(holdMs);
            for (let i = 1; i <= steps; i++) {
                if (this.page.status().generation !== generation) throw new Error('拖动过程中预览已重新加载，已停止拖动');
                const p = i === steps ? b : PreviewDebugService.point({ x: a.x + (b.x - a.x) * i / steps, y: a.y + (b.y - a.y) * i / steps });
                await this.mouse({ type: 'mouseMoved', ...p, button: 'left', buttons: 1 });
                if (i < steps && durationMs > 0) await PreviewDebugService.sleep(durationMs / steps);
            }
        } catch (error) { failure = error; }
        // The release belongs to the page that got the press. After a reload that renderer is gone and the new page's
        // the environment was never checked, so nothing is sent to it.
        if (this.page.status().generation !== generation)
            throw new Error('拖动过程中预览已重新加载，没有向新页面发送松开（按下所在的页面已卸载）' + (failure ? '：' + reason(failure) : ''));
        let releaseError: unknown = null;
        try { await this.mouse({ type: 'mouseReleased', ...b, button: 'left', clickCount: 1, buttons: 0 }); } catch (error) { releaseError = error; }
        if (failure && releaseError) throw new Error('拖动中途失败，松开鼠标也失败，页面可能仍处于按下状态，刷新预览后再试：' + reason(failure) + '；松开失败：' + reason(releaseError));
        if (releaseError) throw new Error('松开鼠标失败，页面可能仍处于按下状态，刷新预览后再试：' + reason(releaseError));
        if (failure) throw new Error('拖动中途失败，已松开鼠标：' + reason(failure));
        const waitMs = typeof args.waitMs === 'number' ? args.waitMs : 800;
        const timeline = await this.after(sequence, waitMs);
        const afterTarget = target ? await this.relocate(target.uuid) : null;
        return { dragged: target ? { uuid: target.uuid, path: target.path } : null, from: a, to: b, toTarget: endTarget ? { uuid: endTarget.uuid, path: endTarget.path } : null,
            steps, durationMs, holdMs, environment, warnings, waitedMs: waitMs, timeline, scrollView: PreviewDebugService.scrollChange(target, afterTarget), target: afterTarget,
            note: '拖动是真实输入（按下、移动、松开），会触发拖拽、滑动列表等逻辑；只用于当前任务授权的复现，不替用户做真实业务操作' };
    }
    private async type(args: Record<string, unknown>): Promise<unknown> {
        if (typeof args.text !== 'string') throw new Error('缺少 text');
        const generation = this.page.status().generation;
        await this.requireTestEnvironment('输入文字');
        const located = await this.locate(args);
        if (!located.editBox) throw new Error('目标不是输入框（没有 cc.EditBox）：' + located.path);
        await this.click({ uuid: located.uuid, waitMs: 150, force: args.force === true });
        this.sameLoad(generation, '输入文字');
        const focused = await this.page.evaluate(`(() => { const el = document.activeElement; if (!el || !('value' in el)) return false; ${args.clear === false ? '' : "el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true }));"} return true; })()`, { awaitPromise: false });
        if (focused !== true) throw new Error('输入框没有进入编辑状态，可能被遮挡或已禁用：' + located.path);
        this.sameLoad(generation, '输入文字');
        await this.cdp('Input.insertText', { text: args.text });
        if (args.submit === true) for (const type of ['keyDown', 'keyUp']) await this.cdp('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) });
        await new Promise(resolve => setTimeout(resolve, typeof args.waitMs === 'number' ? args.waitMs : 300));
        const after = await this.locate({ uuid: located.uuid });
        return { target: { uuid: located.uuid, path: located.path }, typedLength: args.text.length, submitted: args.submit === true, editBox: after.editBox,
            note: located.editBox.password ? '密码框不回显内容' : '不要输入真实账号密码，只用测试数据' };
    }
    async call(name: string, input: unknown): Promise<unknown> {
        const args = validateToolArgs(this.schemas.find(tool => tool.name === name), input);
        if (name.startsWith('runtime_inspector_')) return this.runtime(name, args);
        switch (name) {
            case 'browser_debug_enable': return { message: await this.setEnabled(true), ...this.status() };
            case 'browser_debug_disable': return { message: await this.setEnabled(false), ...this.status() };
            case 'browser_debug_connect': return { ...this.page.status(), ...this.capture.status(), preference: await this.reconcile() };
            case 'browser_debug_identity': return this.identity(args as { compareDisk?: boolean });
            case 'browser_debug_hierarchy': return this.bridge('hierarchy', [args]);
            case 'browser_debug_inspect_node': return this.bridge('inspect', [args.uuid, args.sessionId, args.includeText ?? false]);
            case 'browser_debug_state': return this.bridge('state');
            case 'browser_debug_timeline': return this.bridge('events', [args.afterSequence ?? 0, args.limit ?? 200]);
            case 'browser_debug_checkpoint': return this.checkpoint(String(args.label));
            case 'browser_debug_evidence': return this.evidence(args);
            case 'browser_debug_reload': return this.runtime('browser_debug_reload', args);
            case 'browser_debug_export': return this.exportEvidence(args as { screenshot?: boolean; compareDisk?: boolean });
            case 'browser_debug_start': return { ...this.capture.start(args as CaptureOptions), ...this.page.status() };
            case 'browser_debug_status': return { ...this.page.status(), ...this.capture.status(), preference: this.status() };
            case 'browser_debug_events': return this.capture.events(args as Parameters<PreviewCapture['events']>[0]);
            case 'browser_debug_summary': return this.capture.summary(args as { sinceId?: number });
            case 'browser_debug_mark': return this.capture.mark(String(args.label));
            case 'browser_debug_wait_for_reload': return this.capture.waitForReload(args as unknown as { afterId: number; timeoutMs?: number });
            case 'browser_debug_compare': return this.capture.compare(args as unknown as { beforeStartId: number; beforeEndId: number; afterStartId: number; afterEndId?: number });
            case 'browser_debug_stop': { const message = await this.setEnabled(false); return { ...this.capture.stop(), preference: this.status(), message }; }
            // Commands: they change the running preview, so each one is also written to the page timeline and runs only on a
            // test environment the page reports (see requireTestEnvironment). Listing and clearing mocks stay allowed anywhere.
            case 'browser_debug_ui_list': return this.bridge('uiList');
            case 'browser_debug_ui_open': await this.requireTestEnvironment(t('preview.actionUiOpen')); return this.bridge('uiOpen', [args.name ?? args.uiid, ...(args.args === undefined ? [] : [args.args])]);
            case 'browser_debug_ui_close': await this.requireTestEnvironment(t('preview.actionUiClose')); return this.bridge('uiClose', [args.name ?? args.uiid]);
            case 'browser_debug_language':
                if (args.code === undefined) return this.bridge('language', []);
                await this.requireTestEnvironment(t('preview.actionLanguage')); return this.bridge('language', [args.code]);
            case 'browser_debug_mock_set': await this.requireTestEnvironment(t('preview.actionMockSet')); return this.bridge('mockSet', [args]);
            case 'browser_debug_mock_list': return this.bridge('mockList');
            case 'browser_debug_mock_clear':
                if (args.transport === undefined && args.name !== undefined) throw new MessageError('preview.mockClearNeedsTransport');
                return this.bridge('mockClear', args.transport === undefined ? [] : args.name === undefined ? [args.transport] : [args.transport, args.name]);
            case 'browser_debug_stats': return this.bridge('stats');
            case 'browser_debug_capture_bodies': return this.bridge('captureBodies', [args.enabled === true]);
            case 'browser_debug_screenshot': return this.shot(args);
            case 'browser_debug_click': return this.click(args);
            case 'browser_debug_type': return this.type(args);
            case 'browser_debug_scroll': return this.scroll(args);
            case 'browser_debug_drag': return this.drag(args);
            case 'browser_debug_scenario_run': return this.scenarios.run(args);
            case 'browser_debug_scenario_status': return this.scenarios.status(args);
            default: throw new MessageError('preview.unknownTool', { name });
        }
    }
}
