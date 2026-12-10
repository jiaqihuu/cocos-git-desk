import { t } from './i18n';
import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { RejectedBeforeWrite } from './tool-errors';

// Verification scenarios: one JSON file per ticket, run in one MCP call. Every action maps to an existing
// browser_debug_* / runtime_inspector_* tool through the same dispatcher, so argument checks and the configured test environment
// guard stay where they are. A scenario is data: no scripts, no eval, no arbitrary page code.

export const scenarioLimits = { fileBytes: 64 * 1024, steps: 100, mocks: 20, defaultTimeoutMs: 90000, maxTimeoutMs: 300000, failShots: 5,
    // After the main deadline only bounded extras run: the failure screenshot until +4 s, evidence until +8 s and cleanup until
    // +14 s. Each extra call also gets at most 4 s.
    shotMs: 4000, evidenceMs: 8000, postBudgetMs: 14000, callMs: 4000, waitMaxMs: 30000, untilDefaultMs: 5000, untilIntervalMs: 300, logLimit: 5000,
    // 场景在后台运行，一次工具调用最多等 callWaitMaxMs（低于适配器的 120 秒）；没跑完就先返回 runId，
    // 再用 browser_debug_scenario_status 带 waitMs 长轮询。默认场景（90 s + 14 s）在 run 的默认等待内跑完，照旧一次拿到结果。
    callWaitMaxMs: 110000, runWaitDefaultMs: 110000, statusWaitDefaultMs: 5000, keptRuns: 10 };

export interface ScenarioHost {
    // The service's own tool dispatch (catalogue validation included).
    call(name: string, args: Record<string, unknown>): Promise<any>;
    requireTestEnvironment(action: string): Promise<string>;
    captureState(): { active: boolean; newestEventId: number; sessionId: string | null };
    stopCapture(): void;
    scenarioRoot: string;
    // 结果写到 outputRoot/scenarios，且必须仍在 Git Desk 数据目录（dataRoot，见 data-dir.ts）内。
    readonly outputRoot: string;
    readonly dataRoot: string;
    now?(): number;
    sleep?(ms: number): Promise<void>;
}

type Json = Record<string, any>;
export interface Selector { path?: string; uuid?: string; name?: string; text?: string; within?: string; includeInactive?: boolean }
export interface Step extends Json { n: number; action: string; label?: string }
export interface Scenario { schemaVersion: 1; title: string; ticket?: string; notes?: string; language?: string; capture: boolean; timeoutMs: number; mock: Json[]; steps: Step[] }

// A check that ran and disagreed: what was expected and what was there.
export class ScenarioMismatch extends Error {
    constructor(readonly expected: string, readonly actual: string) { super('期望' + expected + '，实际' + actual); }
}
// The overall limit ran out; `last` is what a cut-short wait saw on its last check.
class ScenarioTimeout extends Error { constructor(text: string, readonly last?: string) { super(text); } }
class NotFound extends Error {}
class Ambiguous extends Error {}

// --- Format -------------------------------------------------------------------------------------------

const actions = ['open', 'close', 'click', 'type', 'scroll', 'drag', 'wait', 'reload', 'mock', 'mockClear', 'screenshot', 'expect'] as const;
const checks = ['exists', 'absent', 'visible', 'text', 'interactable', 'ui', 'request', 'noErrors'] as const;
// Actions that change the game; the scenario checks configured test environment once before anything runs, each tool checks again.
const mutating = new Set(['open', 'close', 'click', 'type', 'scroll', 'drag', 'mock']);
// Actions after which "since: step" request and error checks start counting.
const markers = new Set(['open', 'close', 'click', 'type', 'scroll', 'drag', 'reload', 'mock', 'mockClear']);
const pngName = /^[\w.-]+\.png$/;

function reject(where: string, message: string): never { throw new RejectedBeforeWrite('场景格式错误：' + where + '：' + message); }
function isObject(value: unknown): value is Json { return !!value && typeof value === 'object' && !Array.isArray(value); }
class Shape {
    constructor(readonly where: string, readonly value: Json, allowed: string[]) {
        const unknown = Object.keys(value).filter(key => !allowed.includes(key));
        if (unknown.length) reject(where, '未知字段 ' + unknown.join('、') + '（可用：' + allowed.join('、') + '）');
    }
    has(key: string): boolean { return this.value[key] !== undefined; }
    str(key: string, { required = false, min = 1, max = 300, values }: { required?: boolean; min?: number; max?: number; values?: readonly string[] } = {}): string | undefined {
        const value = this.value[key];
        if (value === undefined) { if (required) reject(this.where, '缺少 ' + key); return undefined; }
        if (typeof value !== 'string') reject(this.where + '.' + key, '应为字符串');
        if (value.length < min || value.length > max) reject(this.where + '.' + key, '长度应在 ' + min + '–' + max + ' 之间');
        if (values && !values.includes(value)) reject(this.where + '.' + key, '只能是 ' + values.join('、'));
        return value;
    }
    int(key: string, min: number, max: number, required = false): number | undefined {
        const value = this.value[key];
        if (value === undefined) { if (required) reject(this.where, '缺少 ' + key); return undefined; }
        if (!Number.isSafeInteger(value) || value < min || value > max) reject(this.where + '.' + key, '应为 ' + min + '–' + max + ' 的整数');
        return value;
    }
    num(key: string, min: number, max: number): number | undefined {
        const value = this.value[key];
        if (value === undefined) return undefined;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) reject(this.where + '.' + key, '应为 ' + min + '–' + max + ' 的数值');
        return value;
    }
    bool(key: string): boolean | undefined {
        const value = this.value[key];
        if (value !== undefined && typeof value !== 'boolean') reject(this.where + '.' + key, '应为 true 或 false');
        return value;
    }
    obj(key: string, maxBytes = 16384): Json | undefined {
        const value = this.value[key];
        if (value === undefined) return undefined;
        if (!isObject(value)) reject(this.where + '.' + key, '应为 JSON 对象');
        if (JSON.stringify(value).length > maxBytes) reject(this.where + '.' + key, '超过 ' + Math.round(maxBytes / 1024) + ' KB');
        return value;
    }
}
const clean = (value: Json): Json => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));

function selector(where: string, value: unknown): Selector {
    if (!isObject(value)) reject(where, '应为节点对象：{path}、{uuid}、{name, within?} 或 {text, within?}');
    const shape = new Shape(where, value, ['path', 'uuid', 'name', 'text', 'within', 'includeInactive']);
    const kinds = ['path', 'uuid', 'name', 'text'].filter(key => shape.has(key));
    if (kinds.length !== 1) reject(where, 'path、uuid、name、text 只能且必须给一个');
    if (shape.has('within') && (shape.has('path') || shape.has('uuid'))) reject(where, 'within 只用于 name 或 text 查找');
    return clean({ path: shape.str('path', { max: 1000 }), uuid: shape.str('uuid', { max: 64 }), name: shape.str('name', { max: 200 }), text: shape.str('text', { max: 200 }),
        within: shape.str('within', { max: 200 }), includeInactive: shape.bool('includeInactive') }) as Selector;
}
function uiTarget(where: string, value: unknown): string | number {
    if (typeof value === 'string' && value.length >= 1 && value.length <= 300) return value;
    if (Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 1000000) return value as number;
    reject(where, '应为界面名、prefab 路径或 uiid（来自 browser_debug_ui_list）');
}
const mockFields = ['transport', 'name', 'method', 'response', 'fail', 'status', 'err', 'code', 'reason', 'msg', 'once', 'delayMs'];
// 结构化失败（服务端 ErrorInfo 的 code、reason、msg）只用于 fail:true，且 reason、msg 需要数值 code；
// browser_debug_mock_set 与场景 mock 共用这条检查，页面桥会再查一遍。
export function mockFailureProblem(mock: Record<string, unknown>): string | null {
    const given = ['code', 'reason', 'msg'].filter(key => mock[key] !== undefined);
    if (!given.length) return null;
    if (mock.fail !== true) return given.join('、') + ' 只用于 fail:true 的失败假响应';
    if (mock.code === undefined) return 'reason、msg 需要同时给数值 code（服务端 ErrorInfo.code）';
    return null;
}
function mockSpec(shape: Shape): Json {
    const transport = shape.str('transport', { required: true, values: ['rpc', 'http'] });
    const name = shape.str('name', { required: true, max: 300 })!;
    if (transport === 'rpc' && /^gateway\//i.test(name)) reject(shape.where + '.name', '网关登录和网关命令不能 mock');
    const fail = shape.bool('fail'), response = shape.obj('response');
    if (!fail && !response) reject(shape.where, '缺少 response（fail:true 时可省略）');
    const spec = clean({ transport, name, method: shape.str('method', { max: 10 }), response, fail, status: shape.int('status', 100, 599), err: shape.str('err', { max: 100 }),
        code: shape.int('code', 1, 2147483647), reason: shape.str('reason', { min: 0, max: 100 }), msg: shape.str('msg', { min: 0, max: 300 }),
        once: shape.bool('once'), delayMs: shape.int('delayMs', 0, 10000) });
    const problem = mockFailureProblem(spec);
    if (problem) reject(shape.where, problem);
    return spec;
}
function check(where: string, value: unknown): Json {
    if (!isObject(value)) reject(where, '应为对象');
    const kind = value.check;
    if (typeof kind !== 'string' || !(checks as readonly string[]).includes(kind)) reject(where + '.check', '只能是 ' + checks.join('、'));
    const own = (fields: string[]) => new Shape(where, value, ['action', 'label', 'check', ...fields]);
    switch (kind) {
        case 'exists': case 'absent': { own(['node']); return { check: kind, node: selector(where + '.node', value.node) }; }
        case 'visible': { const s = own(['node', 'visible']); return { check: kind, node: selector(where + '.node', value.node), visible: s.bool('visible') ?? true }; }
        case 'interactable': { const s = own(['node', 'interactable']); return { check: kind, node: selector(where + '.node', value.node), interactable: s.bool('interactable') ?? true }; }
        case 'text': {
            const s = own(['node', 'equals', 'contains']);
            if (s.has('equals') === s.has('contains')) reject(where, 'equals 与 contains 只能且必须给一个');
            return clean({ check: kind, node: selector(where + '.node', value.node), equals: s.str('equals', { min: 0, max: 2000 }), contains: s.str('contains', { max: 2000 }) });
        }
        case 'ui': { const s = own(['ui', 'open']); return { check: kind, ui: uiTarget(where + '.ui', value.ui), open: s.bool('open') ?? true }; }
        case 'request': {
            const s = own(['transport', 'name', 'method', 'since', 'count', 'min', 'max', 'status', 'failed', 'mocked']);
            const transport = s.str('transport', { required: true, values: ['rpc', 'http'] });
            if (transport === 'rpc' && (s.has('method') || s.has('status'))) reject(where, 'method、status 只用于 http');
            if (s.has('count') && (s.has('min') || s.has('max'))) reject(where, 'count 不能与 min、max 同时给');
            const min = s.int('min', 0, 1000), max = s.int('max', 0, 1000);
            if (min !== undefined && max !== undefined && min > max) reject(where, 'min 不能大于 max');
            return clean({ check: kind, transport, name: s.str('name', { required: true, max: 300 }), method: s.str('method', { max: 10 })?.toUpperCase(),
                since: s.str('since', { values: ['scenario', 'step'] }) ?? 'scenario', count: s.int('count', 0, 1000), min, max,
                status: s.int('status', 100, 599), failed: s.bool('failed'), mocked: s.bool('mocked') });
        }
        default: {
            const s = own(['since', 'ignore']);
            const ignore = value.ignore;
            if (ignore !== undefined && (!Array.isArray(ignore) || ignore.length > 20 || ignore.some(item => typeof item !== 'string' || !item || item.length > 200)))
                reject(where + '.ignore', '应为最多 20 个非空字符串（每个 ≤200 字）');
            return { check: kind, since: s.str('since', { values: ['scenario', 'step'] }) ?? 'scenario', ignore: ignore ?? [] };
        }
    }
}
function step(index: number, value: unknown): Step {
    const where = 'steps[' + index + ']';
    if (!isObject(value)) reject(where, '应为对象');
    const action = value.action;
    if (typeof action !== 'string' || !(actions as readonly string[]).includes(action)) reject(where + '.action', '只能是 ' + actions.join('、'));
    const base = (fields: string[]) => new Shape(where, value, ['action', 'label', ...fields]);
    const label = typeof value.label === 'string' ? value.label : undefined;
    if (value.label !== undefined && (typeof value.label !== 'string' || !value.label || value.label.length > 120)) reject(where + '.label', '应为 1–120 字的字符串');
    const head = { n: index + 1, action, ...(label ? { label } : {}) };
    switch (action) {
        case 'open': { const s = base(['ui', 'args']); return { ...head, ui: uiTarget(where + '.ui', value.ui), ...clean({ args: s.obj('args') }) }; }
        case 'close': { base(['ui']); return { ...head, ui: uiTarget(where + '.ui', value.ui) }; }
        case 'click': { const s = base(['node', 'force', 'waitMs']); return { ...head, node: selector(where + '.node', value.node), ...clean({ force: s.bool('force'), waitMs: s.int('waitMs', 0, 10000) }) }; }
        case 'type': {
            const s = base(['node', 'text', 'clear', 'submit', 'force', 'waitMs']);
            return { ...head, node: selector(where + '.node', value.node), text: s.str('text', { required: true, min: 0, max: 2000 }),
                ...clean({ clear: s.bool('clear'), submit: s.bool('submit'), force: s.bool('force'), waitMs: s.int('waitMs', 0, 10000) }) };
        }
        case 'scroll': {
            const s = base(['node', 'deltaX', 'deltaY', 'steps', 'force', 'waitMs']);
            const deltaX = s.num('deltaX', -5000, 5000), deltaY = s.num('deltaY', -5000, 5000);
            if (!deltaX && !deltaY) reject(where, 'deltaX 与 deltaY 至少一个不为 0');
            return { ...head, node: selector(where + '.node', value.node), ...clean({ deltaX, deltaY, steps: s.int('steps', 1, 20), force: s.bool('force'), waitMs: s.int('waitMs', 0, 10000) }) };
        }
        case 'drag': {
            const s = base(['from', 'to', 'steps', 'durationMs', 'holdMs', 'force', 'waitMs']);
            let to: Json;
            if (isObject(value.to) && (value.to.dx !== undefined || value.to.dy !== undefined)) {
                const t = new Shape(where + '.to', value.to, ['dx', 'dy']);
                const dx = t.num('dx', -5000, 5000) ?? 0, dy = t.num('dy', -5000, 5000) ?? 0;
                if (!dx && !dy) reject(where + '.to', 'dx 与 dy 至少一个不为 0');
                to = { dx, dy };
            } else to = selector(where + '.to', value.to);
            return { ...head, from: selector(where + '.from', value.from), to,
                ...clean({ steps: s.int('steps', 2, 60), durationMs: s.int('durationMs', 0, 5000), holdMs: s.int('holdMs', 0, 2000), force: s.bool('force'), waitMs: s.int('waitMs', 0, 10000) }) };
        }
        case 'wait': {
            const s = base(['ms', 'until', 'timeoutMs', 'intervalMs']);
            if (s.has('ms') === s.has('until')) reject(where, 'ms 与 until 只能且必须给一个');
            if (s.has('ms')) { if (s.has('timeoutMs') || s.has('intervalMs')) reject(where, 'timeoutMs、intervalMs 只用于 until'); return { ...head, ms: s.int('ms', 0, scenarioLimits.waitMaxMs) }; }
            return { ...head, until: check(where + '.until', value.until), timeoutMs: s.int('timeoutMs', 100, scenarioLimits.waitMaxMs) ?? scenarioLimits.untilDefaultMs,
                intervalMs: s.int('intervalMs', 100, 5000) ?? scenarioLimits.untilIntervalMs };
        }
        case 'reload': { const s = base(['timeoutMs']); return { ...head, ...clean({ timeoutMs: s.int('timeoutMs', 1000, 30000) }) }; }
        case 'mock': return { ...head, mock: mockSpec(base(mockFields)) };
        case 'mockClear': {
            const s = base(['transport', 'name']);
            const transport = s.str('transport', { values: ['rpc', 'http'] }), name = s.str('name', { max: 300 });
            if (name !== undefined && transport === undefined) reject(where, '按名字清除需要同时给 transport');
            return { ...head, ...clean({ transport, name }) };
        }
        case 'screenshot': {
            const s = base(['node', 'fileName']);
            const fileName = s.str('fileName', { min: 5, max: 120 });
            if (fileName !== undefined && (!pngName.test(fileName) || fileName.startsWith('.'))) reject(where + '.fileName', '只能是普通的 .png 文件名');
            return { ...head, ...clean({ node: value.node === undefined ? undefined : selector(where + '.node', value.node), fileName }) };
        }
        default: return { ...head, ...check(where, value) };
    }
}

// Validates a scenario object and returns its normalized form; any problem is a refusal before anything ran.
export function parseScenario(value: unknown): Scenario {
    if (!isObject(value)) reject('场景', '应为 JSON 对象');
    const s = new Shape('场景', value, ['schemaVersion', 'title', 'ticket', 'notes', 'language', 'capture', 'timeoutMs', 'mock', 'steps']);
    if (value.schemaVersion !== 1) reject('schemaVersion', '必须为 1');
    const title = s.str('title', { required: true, max: 200 })!;
    const mocks = value.mock ?? [];
    if (!Array.isArray(mocks) || mocks.length > scenarioLimits.mocks) reject('mock', '应为最多 ' + scenarioLimits.mocks + ' 项的数组');
    const steps = value.steps;
    if (!Array.isArray(steps) || !steps.length || steps.length > scenarioLimits.steps) reject('steps', '应为 1–' + scenarioLimits.steps + ' 步的数组');
    const mock = mocks.map((item: unknown, index: number) => {
        if (!isObject(item)) reject('mock[' + index + ']', '应为对象');
        return mockSpec(new Shape('mock[' + index + ']', item, mockFields));
    });
    const keys = mock.map(item => mockKey(item.transport, item.name));
    const duplicate = keys.find((key, index) => keys.indexOf(key) !== index);
    if (duplicate) reject('mock', '同一请求设置了两次：' + duplicate);
    return { schemaVersion: 1, title, ...clean({ ticket: s.str('ticket', { max: 40 }), notes: s.str('notes', { max: 2000 }), language: s.str('language', { max: 32 }) }),
        capture: s.bool('capture') ?? false, timeoutMs: s.int('timeoutMs', 1000, scenarioLimits.maxTimeoutMs) ?? scenarioLimits.defaultTimeoutMs,
        mock, steps: steps.map((item: unknown, index: number) => step(index, item)) } as Scenario;
}

// The page bridge stores an HTTP mock under the URL path without query or fragment.
export function mockKey(transport: string, name: string): string {
    if (transport !== 'http') return transport + ':' + name;
    let value = name;
    if (/^https?:\/\//i.test(value)) { try { const url = new URL(value); value = url.origin + url.pathname; } catch { /* kept as given */ } }
    else value = value.split(/[?#]/, 1)[0] ?? value;
    return 'http:' + value;
}

// Reads <project>/debug-scenarios/<file>; refuses absolute paths, "..", other roots and symbolic-link escapes.
export async function readScenarioFile(root: string, file: string): Promise<{ scenario: unknown; file: string; path: string }> {
    if (typeof file !== 'string' || !file || file.length > 200 || file.includes('\0') || file.includes('\\') || path.isAbsolute(file) || /^[A-Za-z]:/.test(file))
        throw new RejectedBeforeWrite('file 只能是 debug-scenarios 目录下的相对路径');
    const parts = file.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || part.startsWith('.'))) throw new RejectedBeforeWrite('file 不能包含 ..、. 开头或空的路径段：' + file);
    if (!file.toLowerCase().endsWith('.json')) throw new RejectedBeforeWrite('场景文件必须是 .json：' + file);
    let base: string;
    try { base = await fs.realpath(root); } catch { throw new RejectedBeforeWrite('工程里没有 debug-scenarios 目录：' + root); }
    let real: string;
    try { real = await fs.realpath(path.join(base, ...parts)); } catch { throw new RejectedBeforeWrite('找不到场景文件：debug-scenarios/' + file); }
    const rel = path.relative(base, real);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new RejectedBeforeWrite('场景文件经链接指到了 debug-scenarios 之外，已拒绝：' + file);
    const stat = await fs.stat(real);
    if (!stat.isFile()) throw new RejectedBeforeWrite('不是普通文件：debug-scenarios/' + file);
    if (stat.size > scenarioLimits.fileBytes) throw new RejectedBeforeWrite('场景文件超过 64 KB：' + file);
    const text = await fs.readFile(real, 'utf8');
    if (Buffer.byteLength(text) > scenarioLimits.fileBytes) throw new RejectedBeforeWrite('场景文件超过 64 KB：' + file);
    try { return { scenario: JSON.parse(text), file, path: real }; }
    catch (error) { throw new RejectedBeforeWrite('场景文件不是有效 JSON：' + file + '：' + (error instanceof Error ? error.message : String(error))); }
}

// --- Descriptions --------------------------------------------------------------------------------------

const cut = (value: unknown, max = 160): string => { const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value); return text.length > max ? text.slice(0, max - 1) + '…' : text; };
export function describeSelector(node: Selector): string {
    if (node.path) return node.path + (node.includeInactive ? '（含未激活）' : '');
    if (node.uuid) return 'uuid ' + node.uuid + (node.includeInactive ? '（含未激活）' : '');
    const scope = (node.within ? '，路径含“' + node.within + '”' : '') + (node.includeInactive ? '，含未激活' : '');
    return node.name !== undefined ? '名字含“' + node.name + '”' + scope : '文本含“' + node.text + '”' + scope;
}
function describeCheck(item: Json): string {
    switch (item.check) {
        case 'exists': return '节点存在：' + describeSelector(item.node);
        case 'absent': return '节点不存在：' + describeSelector(item.node);
        case 'visible': return (item.visible ? '节点可见：' : '节点不可见：') + describeSelector(item.node);
        case 'text': return '文本' + (item.equals !== undefined ? '等于“' + item.equals + '”' : '包含“' + item.contains + '”') + '：' + describeSelector(item.node);
        case 'interactable': return (item.interactable ? '按钮可交互：' : '按钮不可交互：') + describeSelector(item.node);
        case 'ui': return '界面' + (item.open ? '已打开：' : '未打开：') + item.ui;
        case 'request': return (item.since === 'step' ? '上一动作以来' : '场景开始以来') + '出现 ' + item.transport + ' ' + (item.method ? item.method + ' ' : '') + item.name + ' ' + countText(item);
        default: return (item.since === 'step' ? '上一动作以来' : '场景开始以来') + '没有控制台错误和未捕获异常' + (item.ignore.length ? '（忽略 ' + item.ignore.length + ' 种）' : '');
    }
}
function countText(item: Json): string {
    const filters = [item.status !== undefined ? 'status=' + item.status : '', item.failed !== undefined ? (item.failed ? t('panel.update.rowFailed') : t('panel.update.rowSuccess')) : '', item.mocked !== undefined ? (item.mocked ? 'mock 命中' : '真实请求') : ''].filter(Boolean).join('、');
    const count = item.count !== undefined ? item.count + ' 次' : item.min !== undefined || item.max !== undefined ? (item.min ?? 0) + '–' + (item.max ?? '∞') + ' 次' : '至少 1 次';
    return count + (filters ? '（' + filters + '）' : '');
}
export function describeStep(item: Step): string {
    switch (item.action) {
        case 'open': return '打开界面 ' + item.ui + (item.args ? '（带参数）' : '');
        case 'close': return '关闭界面 ' + item.ui;
        case 'click': return '点击 ' + describeSelector(item.node);
        case 'type': return '在 ' + describeSelector(item.node) + ' 输入 ' + item.text.length + ' 个字符' + (item.submit ? '并回车' : '');
        case 'scroll': return '在 ' + describeSelector(item.node) + ' 滚动 ' + JSON.stringify({ x: item.deltaX ?? 0, y: item.deltaY ?? 0 });
        case 'drag': return '从 ' + describeSelector(item.from) + ' 拖到 ' + (item.to.dx !== undefined ? JSON.stringify(item.to) : describeSelector(item.to));
        case 'wait': return item.ms !== undefined ? '等待 ' + item.ms + ' ms' : '等到 ' + describeCheck(item.until) + '（最多 ' + item.timeoutMs + ' ms）';
        case 'reload': return '刷新调试预览';
        case 'mock': return '设置假响应 ' + item.mock.transport + ' ' + item.mock.name + (item.mock.fail ? '（失败）' : '');
        case 'mockClear': return '清除本场景设置的假响应' + (item.name ? ' ' + item.transport + ' ' + item.name : item.transport ? '（' + item.transport + '）' : '');
        case 'screenshot': return '截图' + (item.node ? ' ' + describeSelector(item.node) : '');
        default: return '断言 ' + describeCheck(item);
    }
}

// --- Running -------------------------------------------------------------------------------------------

interface LogEntry { kind: string; name: string; outcome?: string; status?: number; requestId?: string; transport?: string }
interface Context {
    deadline: number; postDeadline: number; session: string | null; cursor: number; log: LogEntry[]; stepMark: number;
    captureStart: number; captureStep: number; captureSession: string | null; observerError: string | null; gaps: Set<string>;
    owned: Map<string, { transport: string; name: string }>; dropped: string[]; checkpointId: string | null; screenshots: string[]; failShots: number; slug: string; reloaded: boolean;
}
const keptKinds = /^(rpc|http)-(start|end)$|^mock-hit$|^error$|^unhandledrejection$|^ui-end$|^command$/;
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
// The inspector scans at most 10000 nodes; past that a name or text search cannot say a node is absent or unique.
const scanLimitText = '场景节点超过检查器扫描上限（10000 个），按名字或文本查找的结果不完整，无法判断节点是否存在或唯一；先关掉不相关的界面再试';

// 一次场景运行的记录：运行中只有一个；结束后保留最近 keptRuns 次，供 browser_debug_scenario_status 按 runId 取结果。
interface RunProgress { phase: 'preflight' | 'setup' | 'steps' | 'cleanup'; step: number; total: number; done: number; failed: number }
interface RunRecord {
    runId: string; scenario: Json; startedAt: string; startedMs: number; finishedAt?: string; finishedMs?: number;
    status: 'running' | 'finished' | 'error'; progress: RunProgress; result?: Json; error?: unknown; done: Promise<void>;
}
function waitArgument(value: unknown, key: string, fallback: number): number {
    if (value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > scenarioLimits.callWaitMaxMs)
        throw new RejectedBeforeWrite(key + ' 应为 0–' + scenarioLimits.callWaitMaxMs + ' 的整数（毫秒）');
    return value as number;
}

export class ScenarioRunner {
    private running = false;
    private current: RunRecord | null = null;
    // 按开始顺序保存；超出 keptRuns 时丢掉最早的已结束记录（结果文件不受影响）。
    private readonly runs = new Map<string, RunRecord>();
    constructor(private host: ScenarioHost) {}
    private now(): number { return this.host.now ? this.host.now() : Date.now(); }
    private sleep(ms: number): Promise<void> { return this.host.sleep ? this.host.sleep(ms) : new Promise(resolve => setTimeout(resolve, ms)); }
    // Every awaited page call is raced against a deadline; the call itself cannot be cancelled and may still finish later.
    private async bounded<T>(work: Promise<T>, until: number, what = '总时限'): Promise<T> {
        work.catch(() => {});
        const left = until - this.now();
        if (left <= 0) throw new ScenarioTimeout(what + '已到');
        let timer: NodeJS.Timeout | undefined;
        try { return await Promise.race([work, new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new ScenarioTimeout(what + '已到')), left); })]); }
        finally { clearTimeout(timer); }
    }
    private tool(ctx: Context, name: string, args: Json, until = ctx.deadline): Promise<any> { return this.bounded(this.host.call(name, clean(args)), until); }

    // 校验后在后台开始运行。wait（默认 true）时最多等 waitMs：跑完就和原来一样返回完整结果（另带 runId），
    // 写前拒绝等错误照原样抛出；没跑完返回 runId 和进度，调用方改用 status 长轮询。wait:false 等同 waitMs:0。
    async run(input: Json): Promise<Json> {
        if (this.running) throw new RejectedBeforeWrite('已有场景在运行' + (this.current ? '（runId ' + this.current.runId + '）' : '') + '，这次没有开始；用 browser_debug_scenario_status 带 waitMs 等它结束再调');
        if (input.wait !== undefined && typeof input.wait !== 'boolean') throw new RejectedBeforeWrite('wait 应为 true 或 false');
        const waitMs = input.wait === false ? 0 : waitArgument(input.waitMs, 'waitMs', scenarioLimits.runWaitDefaultMs);
        this.running = true;
        let started = false;
        try {
            const hasFile = input.file !== undefined, hasInline = input.scenario !== undefined;
            if (hasFile === hasInline) throw new RejectedBeforeWrite(hasFile ? 'file 与 scenario 只能给一个' : '需要 file（debug-scenarios 下的 .json）或 scenario（内联对象）');
            const source = hasFile ? await readScenarioFile(this.host.scenarioRoot, input.file) : { scenario: input.scenario, file: null, path: null };
            const scenario = parseScenario(source.scenario);
            const options = { stopOnFail: input.stopOnFail !== false, screenshotOnFail: input.screenshotOnFail !== false };
            if (input.dryRun === true) return this.plan(scenario, source.file);
            const record = this.begin(scenario, source.file, options);
            started = true;
            const before = this.now();
            await this.settle(record, waitMs);
            if (record.status === 'error') throw record.error;
            if (record.status === 'finished') return { runId: record.runId, ...record.result };
            return this.view(record, this.now() - before);
        } finally { if (!started) this.running = false; }
    }

    // 查询一次运行：不给 runId 时取正在运行的，否则取最近一次。运行中且 waitMs > 0 时等到结束或 waitMs 到。
    async status(input: Json): Promise<Json> {
        const runId = input.runId;
        if (runId !== undefined && (typeof runId !== 'string' || !runId || runId.length > 64)) throw new RejectedBeforeWrite('runId 应为 browser_debug_scenario_run 返回的字符串');
        const waitMs = waitArgument(input.waitMs, 'waitMs', scenarioLimits.statusWaitDefaultMs);
        const record = runId !== undefined ? this.runs.get(runId) : this.current ?? [...this.runs.values()].pop();
        if (!record) {
            const known = [...this.runs.keys()];
            throw new RejectedBeforeWrite(runId !== undefined
                ? '找不到 runId ' + runId + '：只保留本次扩展加载以来最近 ' + scenarioLimits.keptRuns + ' 次运行（重载扩展或重启 Creator 后清空）' + (known.length ? '；现有 ' + known.join('、') : '') + '；已结束的完整结果仍在数据目录的 scenarios/ 下'
                : '本次扩展加载以来还没有运行过场景');
        }
        const before = this.now();
        await this.settle(record, waitMs);
        return this.view(record, this.now() - before);
    }

    private begin(scenario: Scenario, file: string | null, options: { stopOnFail: boolean; screenshotOnFail: boolean }): RunRecord {
        const startedMs = this.now();
        const record: RunRecord = { runId: 'sr-' + startedMs.toString(36) + '-' + randomBytes(4).toString('hex'), scenario: this.identity(scenario, file),
            startedAt: new Date().toISOString(), startedMs, status: 'running', progress: { phase: 'preflight', step: 0, total: scenario.steps.length, done: 0, failed: 0 }, done: Promise.resolve() };
        record.done = this.execute(scenario, file, options, record).then(
            result => { record.status = 'finished'; record.result = result; },
            error => { record.status = 'error'; record.error = error; })
            .finally(() => {
                record.finishedAt = new Date().toISOString(); record.finishedMs = this.now();
                this.running = false; if (this.current === record) this.current = null;
                const finished = [...this.runs.values()].filter(item => item.status !== 'running');
                for (const item of finished.slice(0, Math.max(0, this.runs.size - scenarioLimits.keptRuns))) this.runs.delete(item.runId);
            });
        this.current = record;
        this.runs.set(record.runId, record);
        return record;
    }
    // 等待用真实计时器：场景里的 sleep 可能被替换，调用方的等待时间不能跟着变。
    private async settle(record: RunRecord, waitMs: number): Promise<void> {
        if (record.status !== 'running' || waitMs <= 0) return;
        let timer: NodeJS.Timeout | undefined;
        try { await Promise.race([record.done, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]); }
        finally { clearTimeout(timer); }
    }
    private view(record: RunRecord, waitedMs: number): Json {
        const head: Json = { runId: record.runId, status: record.status, scenario: record.scenario, startedAt: record.startedAt,
            ...(record.finishedAt ? { finishedAt: record.finishedAt } : {}), elapsedMs: (record.finishedMs ?? this.now()) - record.startedMs, waitedMs, requiresPolling: record.status === 'running' };
        if (record.status === 'running') return { ...head, progress: { ...record.progress },
            note: '场景仍在运行；用 browser_debug_scenario_status {runId, waitMs} 继续等待，不要循环轮询，也不要重新运行；运行期间不要另外调用改变游戏状态的工具' };
        if (record.status === 'finished') return { ...head, result: record.result };
        const error = record.error, refused = error instanceof RejectedBeforeWrite;
        return { ...head, error: clean({ message: message(error), outcome: refused ? 'rejected-before-write' : 'unknown', mayHaveSideEffects: !refused,
            code: refused && typeof error.code === 'string' ? error.code : undefined }),
            note: refused ? '场景没有开始，页面没有改动；按错误改正后再运行' : '场景中途出错，可能已经改动页面；先用 browser_debug_status 和 browser_debug_mock_list 核对现场，不要直接重跑' };
    }

    private plan(scenario: Scenario, file: string | null): Json {
        return { dryRun: true, scenario: this.identity(scenario, file), timeoutMs: scenario.timeoutMs,
            setup: { language: scenario.language ?? null, mocks: scenario.mock.map(item => item.transport + ' ' + item.name), capture: scenario.capture },
            changesGame: this.changesGame(scenario), steps: scenario.steps.map(item => item.n + '. ' + (item.label ? item.label + '：' : '') + describeStep(item)),
            note: '只校验了格式，没有连接页面；会改变游戏状态的步骤运行时只在 dev 或 pre 执行' };
    }
    private identity(scenario: Scenario, file: string | null): Json { return clean({ title: scenario.title, ticket: scenario.ticket, file: file ?? undefined }); }
    private changesGame(scenario: Scenario): boolean { return !!scenario.language || scenario.mock.length > 0 || scenario.steps.some(item => mutating.has(item.action)); }

    private async execute(scenario: Scenario, file: string | null, options: { stopOnFail: boolean; screenshotOnFail: boolean }, run: { runId: string; progress: RunProgress }): Promise<Json> {
        const progress = run.progress;
        const started = this.now(), startedAt = new Date().toISOString();
        const deadline = started + scenario.timeoutMs;
        const slug = (file ? path.basename(file, '.json') : (scenario.ticket ? scenario.ticket + '-' : '') + scenario.title);
        const ctx: Context = { deadline, postDeadline: deadline + scenarioLimits.postBudgetMs, session: null, cursor: 0, log: [], stepMark: 0,
            captureStart: 0, captureStep: 0, captureSession: null, observerError: null, gaps: new Set(), owned: new Map(), dropped: [], checkpointId: null, screenshots: [], failShots: 0, reloaded: false,
            slug: slug.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 60) || 'scenario' };
        const fileSlug = slug.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[-.]+|-+$/g, '').slice(0, 60) || 'scenario';
        const preflight = async <T>(work: () => Promise<T>, prefix: string): Promise<T> => {
            try { return await this.bounded(work(), deadline); }
            catch (error) { throw new RejectedBeforeWrite('场景未开始：' + prefix + message(error)); }
        };

        // Preflight: reads only. A failure here is a refusal before anything changed.
        if (this.changesGame(scenario)) await preflight(() => this.host.requireTestEnvironment('运行会改变游戏状态的场景'), '');
        const ownMockSteps = scenario.steps.some(item => item.action === 'mock');
        if (scenario.mock.length || ownMockSteps) {
            const existing = await preflight(() => this.host.call('browser_debug_mock_list', {}), '读取现有假响应失败：');
            const taken = new Set(((existing?.data?.mocks ?? []) as Json[]).map(item => mockKey(String(item.transport), String(item.name))));
            const clash = scenario.mock.filter(item => taken.has(mockKey(item.transport, item.name)));
            if (clash.length) throw new RejectedBeforeWrite('场景未开始：页面上已有同名假响应，场景不覆盖别人设置的：' + clash.map(item => item.transport + ' ' + item.name).join('、') + '；先确认后用 browser_debug_mock_clear 清掉，或改场景');
        }
        let originalLanguage: string | null = null;
        if (scenario.language) {
            const current = await preflight(() => this.host.call('browser_debug_language', {}), '读取当前语言失败：');
            originalLanguage = typeof current?.data?.current === 'string' ? current.data.current : null;
            const available: unknown[] = Array.isArray(current?.data?.languages) ? current.data.languages : [];
            if (available.length && !available.includes(scenario.language)) throw new RejectedBeforeWrite('场景未开始：游戏不支持语言 ' + scenario.language + '；可选 ' + available.join('、'));
        }
        const captureBefore = this.host.captureState();
        let captureStarted = false;
        // browser_debug_start empties the buffer of a stopped capture, so the page bridge is checked with a read first;
        // once the capture has started, a later failure is no longer "nothing changed".
        const bufferNote = '；开启浏览器采集时已清空上一段已停止采集的缓冲';
        if (scenario.capture && !captureBefore.active) {
            await preflight(() => this.host.call('browser_debug_timeline', { afterSequence: 0, limit: 1 }), '页面桥不可用，没有开启浏览器采集：');
            try { await this.bounded(this.host.call('browser_debug_start', {}), deadline); }
            catch (error) { throw new Error('场景未开始：开启浏览器采集失败（' + message(error) + '）' + bufferNote + '（可能）'); }
            captureStarted = true;
        }
        let checkpoint: Json;
        try { checkpoint = await this.bounded(this.host.call('browser_debug_checkpoint', { label: cut('scenario ' + scenario.title, 120) }), deadline); }
        catch (error) {
            const text = '场景未开始：打检查点失败（' + message(error) + '）';
            const hint = '；先 browser_debug_enable 并确认调试预览已连接、游戏已启动';
            if (!captureStarted) throw new RejectedBeforeWrite(text + hint);
            this.host.stopCapture();
            throw new Error(text + bufferNote + '，采集已再次停止' + hint);
        }
        ctx.checkpointId = checkpoint.id ?? null; ctx.session = checkpoint.sessionId ?? null; ctx.cursor = Number(checkpoint.afterSequence) || 0;
        const capture = this.host.captureState();
        ctx.captureSession = capture.sessionId; ctx.captureStart = ctx.captureStep = captureStarted ? 0 : capture.newestEventId;

        progress.phase = 'setup';
        const results: Json[] = [], details: Json[] = [], failures: Json[] = [], warnings: string[] = [];
        const state: { timedOut: Json | null; failed: boolean; languageTouched: boolean } = { timedOut: null, failed: false, languageTouched: false };
        const record = async (item: Step | { n: number; action: string; label?: string }, t0: number, error: unknown) => {
            const timeout = error instanceof ScenarioTimeout;
            const mismatch = error instanceof ScenarioMismatch ? error : null;
            const failure: Json = { n: item.n, action: item.action, ...(item.label ? { label: item.label } : {}),
                expected: mismatch ? mismatch.expected : timeout ? '在总时限 ' + scenario.timeoutMs + ' ms 内完成' : '步骤执行成功',
                actual: mismatch ? mismatch.actual : timeout ? '总时限到，停在这一步（这一步可能仍在页面里执行）' + (error.last ? '；最后一次检查：' + cut(error.last, 400) : '') : '出错：' + cut(message(error), 600) };
            results.push({ n: item.n, action: item.action, ...(item.label ? { label: item.label } : {}), ok: false, ms: this.now() - t0, result: cut(failure.actual) });
            if (options.screenshotOnFail && ctx.failShots >= scenarioLimits.failShots) failure.screenshotError = '已达失败截图上限（' + scenarioLimits.failShots + ' 张），这一步没有截图';
            else if (options.screenshotOnFail) {
                ctx.failShots++;
                try {
                    const until = Math.min(this.now() + scenarioLimits.callMs, ctx.deadline + scenarioLimits.shotMs);
                    const shot = await this.tool(ctx, 'browser_debug_screenshot', { fileName: ctx.slug + '-step' + item.n + '-fail-' + Date.now() + '.png' }, until);
                    failure.screenshot = shot?.file ?? null; if (shot?.file) ctx.screenshots.push(shot.file);
                } catch (shotError) { failure.screenshotError = cut(message(shotError)); }
            }
            failures.push(failure); state.failed = true; progress.failed = failures.length;
            if (timeout) state.timedOut = { step: item.n, action: item.action };
        };

        // Setup: language and fake responses. Mocks are marked as ours before the call, so cleanup also covers an uncertain result.
        const t0 = this.now();
        try {
            if (scenario.language && originalLanguage !== scenario.language) {
                state.languageTouched = true;
                const switched = await this.tool(ctx, 'browser_debug_language', { code: scenario.language });
                if (switched?.data?.success === false) throw new Error('游戏没有切换到 ' + scenario.language);
            }
            for (const mock of scenario.mock) {
                ctx.owned.set(mockKey(mock.transport, mock.name), { transport: mock.transport, name: mock.name });
                await this.tool(ctx, 'browser_debug_mock_set', mock);
            }
        } catch (error) { await record({ n: 0, action: 'setup', label: '开始前设置' }, t0, error); }

        progress.phase = 'steps';
        for (const item of scenario.steps) {
            progress.step = item.n; progress.done = results.filter(row => row.n > 0).length;
            if (state.timedOut || state.failed && options.stopOnFail) { results.push({ n: item.n, action: item.action, ...(item.label ? { label: item.label } : {}), skipped: true }); continue; }
            const begin = this.now();
            try {
                if (this.now() >= deadline) throw new ScenarioTimeout('总时限已到');
                if (markers.has(item.action)) await this.mark(ctx);
                const out = await this.bounded(this.step(item, ctx), deadline);
                results.push({ n: item.n, action: item.action, ...(item.label ? { label: item.label } : {}), ok: true, ms: this.now() - begin, result: cut(out.note) });
                details.push({ n: item.n, detail: cut(out.detail ?? null, 2000) });
            } catch (error) { await record(item, begin, error); }
        }

        progress.phase = 'cleanup'; progress.done = results.filter(row => row.n > 0).length;
        // Evidence while the failure is still on screen, then cleanup, then the result file.
        let evidence: Json | null = null;
        if (failures.length) evidence = await this.evidence(ctx);
        const cleanup: Json = { mocksCleared: [], language: null, captureStopped: false, errors: [] };
        for (const [key, mock] of ctx.owned) {
            try { const cleared = await this.tool(ctx, 'browser_debug_mock_clear', mock, Math.min(this.now() + scenarioLimits.callMs, ctx.postDeadline)); cleanup.mocksCleared.push(key + (cleared?.data?.removed === 0 ? '（已不在）' : '')); }
            catch (error) { cleanup.errors.push('清除假响应 ' + key + ' 失败：' + cut(message(error))); }
        }
        if (ctx.dropped.length) warnings.push('刷新页面已清掉本场景设置的假响应：' + ctx.dropped.join('、'));
        if (state.languageTouched && originalLanguage) {
            try {
                const now = await this.tool(ctx, 'browser_debug_language', {}, Math.min(this.now() + scenarioLimits.callMs, ctx.postDeadline));
                if (now?.data?.current !== originalLanguage) { await this.tool(ctx, 'browser_debug_language', { code: originalLanguage }, Math.min(this.now() + scenarioLimits.callMs, ctx.postDeadline)); cleanup.language = '已恢复为 ' + originalLanguage; }
                else cleanup.language = '仍是 ' + originalLanguage;
            } catch (error) { cleanup.errors.push('恢复语言 ' + originalLanguage + ' 失败：' + cut(message(error))); }
        } else if (state.languageTouched) warnings.push('开始前读不到当前语言，场景结束后没有恢复语言');
        if (captureStarted) { this.host.stopCapture(); cleanup.captureStopped = true; }
        if (ctx.observerError) warnings.push('读取页面时间线失败：' + cut(ctx.observerError));
        for (const gap of ctx.gaps) warnings.push(gap);

        const passed = results.filter(item => item.ok === true).length, skipped = results.filter(item => item.skipped).length;
        const failedSteps = failures.map(item => item.n);
        const summary: Json = { ok: failures.length === 0 && !cleanup.errors.length, passed, failed: failures.length, skipped, total: scenario.steps.length,
            ms: this.now() - started, failedSteps, ...(state.timedOut ? { timedOutAt: state.timedOut } : {}), ...(cleanup.errors.length ? { cleanupFailed: true } : {}) };
        const result: Json = { scenario: this.identity(scenario, file), summary, steps: results,
            ...(failures.length ? { failure: { steps: failures, evidence } } : {}), cleanup, ...(warnings.length ? { warnings } : {}) };
        try {
            result.resultFile = await this.save(fileSlug, { schemaVersion: 1, runId: run.runId, startedAt, finishedAt: new Date().toISOString(), ...result, details, definition: scenario });
        } catch (error) { result.resultFile = null; result.resultFileError = cut(message(error)); }
        return result;
    }

    private async save(slug: string, content: Json): Promise<string> {
        const directory = path.join(this.host.outputRoot, 'scenarios');
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        const canonical = await fs.realpath(this.host.dataRoot), actual = await fs.realpath(directory);
        const rel = path.relative(canonical, actual);
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('结果只能写到 Git Desk 数据目录内：' + canonical);
        const file = path.join(actual, slug + '-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
        await fs.writeFile(file, JSON.stringify(content, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        return file;
    }

    // --- Page timeline: bridge events since the scenario started, kept across a reload. ---
    private async sync(ctx: Context): Promise<void> {
        for (let page = 0; page < 6; page++) {
            const reply = await this.tool(ctx, 'browser_debug_timeline', { afterSequence: ctx.cursor, limit: 1000 });
            const data = reply?.data ?? {}, session = reply?.identity?.sessionId ?? data.sessionId ?? null;
            if (session !== ctx.session) {
                // Our own reload step expects a new page session; any other change means events may be missing.
                if (!ctx.reloaded) ctx.gaps.add('场景运行期间页面会话变化（页面被刷新），变化前未读到的请求和错误没有计入');
                ctx.reloaded = false; ctx.session = session; ctx.cursor = 0;
                continue;
            }
            if (data.gap === true) ctx.gaps.add('页面时间线缓冲溢出，部分请求和错误没有读到，计数可能偏少');
            for (const entry of Array.isArray(data.entries) ? data.entries as Json[] : []) {
                if (!keptKinds.test(String(entry.kind))) continue;
                if (ctx.log.length >= scenarioLimits.logLimit) { ctx.gaps.add('场景事件超过 ' + scenarioLimits.logLimit + ' 条，之后的没有记录'); break; }
                ctx.log.push(clean({ kind: String(entry.kind), name: String(entry.name ?? ''), outcome: typeof entry.outcome === 'string' ? entry.outcome : undefined,
                    status: typeof entry.status === 'number' ? entry.status : undefined, transport: typeof entry.transport === 'string' ? entry.transport : undefined,
                    requestId: entry.requestId === undefined ? undefined : String(session) + ':' + String(entry.requestId) }) as unknown as LogEntry);
            }
            const next = Number(data.nextSequence ?? data.lastSequence);
            if (Number.isSafeInteger(next) && next > ctx.cursor) ctx.cursor = next;
            if (data.hasMore !== true) return;
        }
    }
    private async mark(ctx: Context): Promise<void> {
        try { await this.sync(ctx); ctx.observerError = null; } catch (error) { if (error instanceof ScenarioTimeout) throw error; ctx.observerError = message(error); }
        ctx.stepMark = ctx.log.length;
        const capture = this.host.captureState();
        ctx.captureStep = capture.active ? capture.newestEventId : ctx.captureStep;
    }

    // --- Nodes ---
    private async find(ctx: Context, node: Selector): Promise<{ uuid: string; path: string }[]> {
        if (node.name !== undefined) {
            const needle = node.name.toLowerCase(), within = node.within?.toLowerCase();
            const found: { uuid: string; path: string }[] = [];
            let offset = 0;
            for (let page = 0; ; page++) {
                const reply = await this.tool(ctx, 'runtime_inspector_hierarchy', { contains: node.within ?? node.name, activeOnly: node.includeInactive !== true, offset, limit: 500 });
                if (reply?.scanLimitReached === true) throw new Error(scanLimitText);
                const rows: Json[] = Array.isArray(reply?.nodes) ? reply.nodes : [];
                for (const row of rows) if (String(row.name ?? '').toLowerCase().includes(needle) && (!within || String(row.path ?? '').toLowerCase().includes(within))) found.push({ uuid: String(row.uuid), path: String(row.path) });
                if (reply?.truncated !== true || !rows.length) break;
                if (page >= 9) throw new Error('层级里匹配的节点超过 5000 个，结果不完整；加 within 缩小范围');
                offset += rows.length;
            }
            return found;
        }
        const reply = await this.tool(ctx, 'runtime_inspector_layout', clean({ includeText: true, activeOnly: node.includeInactive !== true, limit: 1000, contains: node.within }));
        if (reply?.scanLimitReached === true) throw new Error(scanLimitText);
        if (reply?.truncated === true) throw new Error('布局结果超过 1000 行被截断，按文本查找不完整；加 within 缩小范围');
        const rows: Json[] = Array.isArray(reply?.nodes) ? reply.nodes : [];
        return rows.filter(row => typeof row.text === 'string' && row.text.includes(node.text!)).map(row => ({ uuid: String(row.uuid), path: String(row.path) }));
    }
    private async unique(ctx: Context, node: Selector): Promise<{ uuid: string; path: string }> {
        const found = await this.find(ctx, node);
        if (!found.length) throw new NotFound('找不到节点（' + describeSelector(node) + (node.includeInactive ? '' : '，只找激活节点') + '）');
        if (found.length > 1) throw new Ambiguous('匹配到 ' + found.length + ' 个节点：' + found.slice(0, 5).map(item => item.path).join('、') + (found.length > 5 ? t('git.andOthers') : '') + '；加 within 缩小范围或改用 path');
        return found[0]!;
    }
    private async target(ctx: Context, node: Selector): Promise<Json> {
        if (node.uuid) return { uuid: node.uuid };
        if (node.path) return { path: node.path };
        return { uuid: (await this.unique(ctx, node)).uuid };
    }
    private async locate(ctx: Context, node: Selector): Promise<Json> {
        const target = await this.target(ctx, node);
        try { return await this.tool(ctx, 'runtime_inspector_locate', target); }
        catch (error) {
            if (error instanceof ScenarioTimeout) throw error;
            const text = message(error);
            if (/找不到节点/.test(text)) throw new NotFound(text);
            if (/对应 \d+ 个节点/.test(text)) throw new Ambiguous(text);
            throw error;
        }
    }

    // --- Checks: each returns a short note or throws ScenarioMismatch with expected/actual. ---
    private async evaluate(ctx: Context, item: Json): Promise<string> {
        const expected = describeCheck(item);
        const miss = (actual: string): never => { throw new ScenarioMismatch(expected, actual); };
        const located = async (): Promise<Json> => {
            try { return await this.locate(ctx, item.node); }
            catch (error) { if (error instanceof NotFound || error instanceof Ambiguous) miss(error.message); throw error; }
        };
        switch (item.check) {
            // exists/absent count only active nodes unless includeInactive, whichever selector found the node
            // (name/text searches already skip inactive ones; path/uuid locate them, so it is checked here).
            case 'exists': {
                const node = await located(), inactive = node.activeInHierarchy === false;
                if (inactive && item.node.includeInactive !== true) miss('节点在但未激活：' + node.path + '（要连未激活节点一起算，加 "includeInactive": true）');
                return '存在：' + node.path + (inactive ? '（未激活）' : '');
            }
            case 'absent': {
                let node: Json;
                try { node = await this.locate(ctx, item.node); }
                catch (error) { if (error instanceof NotFound) return '不存在'; if (error instanceof Ambiguous) miss(error.message); throw error; }
                if (node.activeInHierarchy === false && item.node.includeInactive !== true) return '不存在激活节点（' + node.path + ' 未激活）';
                return miss('存在：' + node.path + (node.activeInHierarchy === false ? '（未激活）' : ''));
            }
            case 'visible': {
                let node: Json | null = null, why = '';
                try { node = await this.locate(ctx, item.node); } catch (error) { if (error instanceof Ambiguous) miss(error.message); if (!(error instanceof NotFound)) throw error; why = error.message; }
                if (node) why = node.reason ? String(node.reason) : node.covered ? '被 ' + node.covered.path + ' 挡住' : node.inViewport === false ? '不在画面内' : '';
                const visible = !!node && !why;
                if (visible !== item.visible) miss(visible ? '可见：' + node!.path : why);
                return visible ? '可见：' + node!.path : '不可见：' + why;
            }
            case 'interactable': {
                const node = await located(), control = node.button ?? node.toggle;
                if (!control) miss('节点没有 Button 或 Toggle：' + node.path);
                const state = control.interactable === true && control.enabled !== false;
                if (state !== item.interactable) miss((state ? '可交互' : '不可交互') + '（interactable=' + control.interactable + (control.enabled !== undefined ? '，enabled=' + control.enabled : '') + '）：' + node.path);
                return (state ? '可交互：' : '不可交互：') + node.path;
            }
            case 'text': {
                const node = await located();
                // An active node reads only the Labels a player can see; an inactive one shows nothing, so its subtree is read as it is.
                const reply = await this.tool(ctx, 'runtime_inspector_layout', { root: node.uuid, includeText: true, activeOnly: node.activeInHierarchy !== false, limit: 200 });
                const rows: Json[] = Array.isArray(reply?.nodes) ? reply.nodes : [];
                const children = rows.filter(entry => entry.uuid !== node.uuid && typeof entry.text === 'string');
                const row = rows.find(entry => entry.uuid === node.uuid && typeof entry.text === 'string') ?? children[0];
                if (!row) miss('节点及其' + (node.activeInHierarchy !== false ? '激活的' : '') + '子节点没有 Label：' + node.path);
                const text = String(row!.text), source = row!.uuid === node.uuid ? '' : '（来自 ' + row!.path + '）' + (children.length > 1 ? '（子树有 ' + children.length + ' 个 Label，取第一个）' : '');
                const ok = item.equals !== undefined ? text === item.equals : text.includes(item.contains);
                if (!ok) miss('“' + cut(text, 300) + '”' + source);
                return '文本“' + cut(text, 80) + '”' + source;
            }
            case 'ui': {
                const reply = await this.tool(ctx, 'browser_debug_ui_list', {});
                const views: Json[] = Array.isArray(reply?.data?.views) ? reply.data.views : [];
                let matches = typeof item.ui === 'number' ? views.filter(view => view.uiid === item.ui) : views.filter(view => view.prefab === item.ui);
                if (!matches.length && typeof item.ui === 'string') matches = views.filter(view => view.name === item.ui);
                if (!matches.length) miss('没有注册这个界面（' + item.ui + '）；用 browser_debug_ui_list 查名字');
                if (matches.length > 1) miss('同名界面有 ' + matches.length + ' 个：' + matches.slice(0, 5).map(view => view.prefab).join('、') + '；改用 prefab 全路径');
                const view = matches[0]!;
                if ((view.open === true) !== item.open) miss((view.open ? '已打开' : '未打开') + '：' + view.prefab);
                return (view.open ? '已打开：' : '未打开：') + view.prefab;
            }
            case 'request': {
                await this.syncForCheck(ctx);
                const entries = item.since === 'step' ? ctx.log.slice(ctx.stepMark) : ctx.log;
                const matched = this.requests(entries, item);
                const count = matched.length;
                const ok = item.count !== undefined ? count === item.count : count >= (item.min ?? 1) && (item.max === undefined || count <= item.max);
                const seen = matched.slice(0, 3).map(entry => entry.name + (entry.outcome ? ' ' + entry.outcome : '') + (entry.status ? ' ' + entry.status : '')).join('；');
                if (!ok) {
                    const similar = ctx.log.filter(entry => entry.kind === item.transport + '-start').map(entry => entry.name);
                    miss(count + ' 次' + (seen ? '（' + seen + '）' : '') + (count === 0 && similar.length ? '；场景内的同类请求有：' + [...new Set(similar)].slice(0, 5).join('、') : '')
                        + (ctx.gaps.size ? '；注意：' + [...ctx.gaps].join('；') : ''));
                }
                return count + ' 次' + (seen ? '：' + seen : '');
            }
            default: {
                await this.syncForCheck(ctx);
                const ignore = (item.ignore as string[]).map(text => text.toLowerCase());
                const skip = (text: string) => ignore.some(pattern => text.toLowerCase().includes(pattern));
                // The page bridge records the same uncaught errors as the browser capture, but only as "file:line" or a fixed
                // text, so ignore patterns cannot match them. With the capture on they are not counted; without it they are a hint.
                const bridge = (item.since === 'step' ? ctx.log.slice(ctx.stepMark) : ctx.log).filter(entry => entry.kind === 'error' || entry.kind === 'unhandledrejection')
                    .map(entry => (entry.kind === 'error' ? '页面异常 ' : '未处理的 Promise 拒绝 ') + entry.name).filter(text => !skip(text));
                const capture = this.host.captureState();
                if (!capture.active) miss('浏览器采集未开启，无法检查控制台错误；在场景里加 "capture": true 或先调用 browser_debug_start' + (bridge.length ? '；页面桥另记录到 ' + bridge.length + ' 个异常：' + bridge.slice(0, 3).join('；') : ''));
                if (capture.sessionId !== ctx.captureSession) miss('场景运行期间浏览器采集被重新开始，无法确认场景开始以来的控制台错误');
                const browser: string[] = [];
                let sinceId = item.since === 'step' ? ctx.captureStep : ctx.captureStart;
                for (let page = 0; page < 10; page++) {
                    const reply = await this.tool(ctx, 'browser_debug_events', { sinceId, latest: false, limit: 200, categories: ['console', 'exception'], levels: ['error'] });
                    for (const event of Array.isArray(reply?.events) ? reply.events as Json[] : []) {
                        const text = (event.category === 'exception' ? '未捕获异常 ' : '控制台错误 ') + String(event.message ?? '');
                        if (!skip(String(event.message ?? ''))) browser.push(text);
                    }
                    if (reply?.gapBeforeCursor === true) ctx.gaps.add('浏览器采集缓冲有缺口，部分控制台事件已丢弃');
                    if (reply?.hasMore !== true) break;
                    sinceId = Number(reply.nextSinceId) || sinceId;
                }
                if (browser.length) miss(browser.length + ' 条：' + browser.slice(0, 3).map(text => cut(text, 200)).join('；') + (browser.length > 3 ? t('git.andOthers') : ''));
                return '没有错误';
            }
        }
    }
    private async syncForCheck(ctx: Context): Promise<void> {
        try { await this.sync(ctx); ctx.observerError = null; }
        catch (error) { if (error instanceof ScenarioTimeout) throw error; throw new ScenarioMismatch('能读取页面时间线', '读取失败：' + cut(message(error)) + '；先 browser_debug_enable'); }
    }
    private requests(entries: LogEntry[], item: Json): LogEntry[] {
        const matchName = (name: string): boolean => {
            if (item.transport === 'rpc') return name === item.name || name.endsWith('/' + item.name) || name.endsWith('.' + item.name);
            const space = name.indexOf(' '), method = space > 0 ? name.slice(0, space).toUpperCase() : '', target = space > 0 ? name.slice(space + 1) : name;
            if (item.method && method !== item.method) return false;
            let pathname = target;
            if (/^https?:\/\//i.test(target)) { try { pathname = new URL(target).pathname; } catch { /* kept */ } }
            const wanted = String(item.name);
            return target === wanted || pathname === wanted || (wanted.startsWith('/') && pathname.endsWith(wanted));
        };
        const ends = new Map<string, LogEntry>(), mocked = new Set<string>();
        for (const entry of entries) {
            if (!entry.requestId) continue;
            if (entry.kind === item.transport + '-end') ends.set(entry.requestId, entry);
            if (entry.kind === 'mock-hit') mocked.add(entry.requestId);
        }
        const found: LogEntry[] = [];
        for (const entry of entries) {
            if (entry.kind !== item.transport + '-start' || !matchName(entry.name)) continue;
            const end = entry.requestId ? ends.get(entry.requestId) : undefined;
            if (item.mocked !== undefined && (entry.requestId ? mocked.has(entry.requestId) : false) !== item.mocked) continue;
            if (item.failed !== undefined && (!end || ['failed', 'thrown'].includes(String(end.outcome)) !== item.failed)) continue;
            if (item.status !== undefined && end?.status !== item.status) continue;
            found.push({ ...entry, ...(end ? { outcome: end.outcome, status: end.status } : { outcome: 'pending' }) });
        }
        return found;
    }

    // --- Steps ---
    private async step(item: Step, ctx: Context): Promise<{ note: string; detail?: unknown }> {
        switch (item.action) {
            case 'open': case 'close': {
                const out = await this.tool(ctx, item.action === 'open' ? 'browser_debug_ui_open' : 'browser_debug_ui_close', { ...(typeof item.ui === 'number' ? { uiid: item.ui } : { name: item.ui }), ...(item.action === 'open' ? { args: item.args } : {}) });
                const data = out?.data ?? {};
                return { note: (item.action === 'open' ? '已请求打开 ' : '已请求关闭 ') + (data.prefab ?? item.ui) + (item.action === 'open' ? '（异步加载，用 wait until 确认）' : ''), detail: data };
            }
            case 'click': {
                const out = await this.tool(ctx, 'browser_debug_click', { ...await this.target(ctx, item.node), force: item.force, waitMs: item.waitMs });
                return { note: '已点击 ' + (out?.clicked?.path ?? describeSelector(item.node)) + (out?.warnings?.length ? '；' + out.warnings.join('；') : ''), detail: { clicked: out?.clicked, point: out?.point, warnings: out?.warnings } };
            }
            case 'type': {
                const out = await this.tool(ctx, 'browser_debug_type', { ...await this.target(ctx, item.node), text: item.text, clear: item.clear, submit: item.submit, force: item.force, waitMs: item.waitMs });
                return { note: '已输入 ' + (out?.typedLength ?? item.text.length) + ' 个字符到 ' + (out?.target?.path ?? describeSelector(item.node)), detail: { target: out?.target, editBox: out?.editBox } };
            }
            case 'scroll': {
                const out = await this.tool(ctx, 'browser_debug_scroll', { ...await this.target(ctx, item.node), deltaX: item.deltaX, deltaY: item.deltaY, steps: item.steps, force: item.force, waitMs: item.waitMs });
                return { note: '已滚动 ' + (out?.scrolled?.path ?? describeSelector(item.node)) + (out?.scrollView ? (out.scrollView.moved ? '，内容已移动' : '，内容没有移动') : ''), detail: { scrolled: out?.scrolled, scrollView: out?.scrollView } };
            }
            case 'drag': {
                const to = item.to.dx !== undefined ? { dx: item.to.dx, dy: item.to.dy } : await this.target(ctx, item.to);
                const out = await this.tool(ctx, 'browser_debug_drag', { from: await this.target(ctx, item.from), to, steps: item.steps, durationMs: item.durationMs, holdMs: item.holdMs, force: item.force, waitMs: item.waitMs });
                return { note: '已拖动 ' + JSON.stringify(out?.from ?? null) + ' → ' + JSON.stringify(out?.to ?? null), detail: { from: out?.from, to: out?.to, dragged: out?.dragged, scrollView: out?.scrollView } };
            }
            case 'wait': {
                if (item.ms !== undefined) { await this.sleep(item.ms); return { note: '已等待 ' + item.ms + ' ms' }; }
                const capped = this.now() + item.timeoutMs > ctx.deadline;
                const until = capped ? ctx.deadline : this.now() + item.timeoutMs, begin = this.now();
                let last: ScenarioMismatch | null = null;
                for (;;) {
                    try { const note = await this.bounded(this.evaluate(ctx, item.until), until, '等待时限'); return { note: '第 ' + Math.round((this.now() - begin)) + ' ms 满足：' + note }; }
                    catch (error) {
                        if (error instanceof ScenarioTimeout) { if (this.now() >= ctx.deadline) throw new ScenarioTimeout(error.message, last?.actual); break; }
                        last = error instanceof ScenarioMismatch ? error : new ScenarioMismatch(describeCheck(item.until), '出错：' + cut(message(error)));
                    }
                    if (this.now() + item.intervalMs >= until) break;
                    await this.sleep(item.intervalMs);
                }
                // Cut short by the overall limit: report the limit, not a wait that never got its full time.
                if (capped) throw new ScenarioTimeout('总时限已到', '等了 ' + (this.now() - begin) + ' ms（设定 ' + item.timeoutMs + ' ms）仍不满足：' + (last?.actual ?? '检查没有完成'));
                throw new ScenarioMismatch(describeCheck(item.until) + '（' + item.timeoutMs + ' ms 内）', '到时仍不满足：' + (last?.actual ?? '检查没有完成'));
            }
            case 'reload': {
                try { await this.sync(ctx); } catch (error) { if (error instanceof ScenarioTimeout) throw error; }
                const out = await this.tool(ctx, 'browser_debug_reload', { timeoutMs: item.timeoutMs });
                // A reload empties the page's mock table and invalidates the checkpoint; nothing of ours is left to clear.
                // Without a confirmed reload the mocks stay ours, so cleanup still removes them.
                if (out?.reloaded === true) {
                    for (const key of ctx.owned.keys()) ctx.dropped.push(key);
                    ctx.owned.clear(); ctx.checkpointId = null; ctx.reloaded = true;
                }
                if (out?.reloaded !== true) throw new ScenarioMismatch('调试预览刷新完成', '没有在时限内看到页面重新连接（' + cut(out?.reason ?? t('panel.unknown')) + '）');
                return { note: '已刷新，用时 ' + out.elapsedMs + ' ms；游戏可能仍在加载，用 wait until 确认', detail: out };
            }
            case 'mock': {
                const key = mockKey(item.mock.transport, item.mock.name);
                if (!ctx.owned.has(key)) {
                    const list = await this.tool(ctx, 'browser_debug_mock_list', {});
                    if (((list?.data?.mocks ?? []) as Json[]).some(entry => mockKey(String(entry.transport), String(entry.name)) === key)) throw new Error('页面上已有别人设置的同名假响应 ' + key + '，场景不覆盖');
                }
                ctx.owned.set(key, { transport: item.mock.transport, name: item.mock.name });
                await this.tool(ctx, 'browser_debug_mock_set', item.mock);
                return { note: '已设置假响应 ' + key + (item.mock.once ? '（只命中一次）' : '') };
            }
            case 'mockClear': {
                const own = [...ctx.owned].filter(([, mock]) => (!item.transport || mock.transport === item.transport) && (!item.name || mockKey(mock.transport, mock.name) === mockKey(item.transport, item.name)));
                if (item.name && !own.length) throw new Error('本场景没有设置过 ' + item.transport + ' ' + item.name + '，不清除别人设置的假响应');
                for (const [key, mock] of own) { await this.tool(ctx, 'browser_debug_mock_clear', mock); ctx.owned.delete(key); }
                return { note: own.length ? '已清除 ' + own.map(([key]) => key).join('、') : '本场景没有需要清除的假响应' };
            }
            // 注入与只读调用都绑定场景开始时（或刷新后同步到）的页面会话。
            case 'screenshot': {
                const out = await this.tool(ctx, 'browser_debug_screenshot', { ...(item.node ? await this.target(ctx, item.node) : {}), fileName: item.fileName ?? ctx.slug + '-step' + item.n + '-' + Date.now() + '.png' });
                if (out?.file) ctx.screenshots.push(out.file);
                return { note: '截图：' + out?.file, detail: { file: out?.file, target: out?.target } };
            }
            default: return { note: await this.evaluate(ctx, item) };
        }
    }

    // A short digest of browser_debug_evidence since the checkpoint (or the recent window after a reload).
    private async evidence(ctx: Context): Promise<Json> {
        const until = Math.min(this.now() + scenarioLimits.callMs, ctx.deadline + scenarioLimits.evidenceMs);
        let report: Json;
        try { report = await this.tool(ctx, 'browser_debug_evidence', ctx.checkpointId ? { checkpointId: ctx.checkpointId, limit: 100 } : { limit: 100 }, until); }
        catch (error) {
            if (!ctx.checkpointId) return { error: cut(message(error)) };
            try { report = await this.tool(ctx, 'browser_debug_evidence', { limit: 100 }, Math.min(this.now() + scenarioLimits.callMs, ctx.deadline + scenarioLimits.evidenceMs)); report.fallback = '检查点已失效（' + cut(message(error), 80) + '），改取最近窗口'; }
            catch (again) { return { error: cut(message(again)) }; }
        }
        const records: Json[] = Array.isArray(report?.unified?.records) ? report.unified.records : [];
        const line = (record: Json) => { const data = record.data ?? {}; return cut([record.kind, data.name ?? data.url ?? '', data.outcome ?? '', data.status ?? '', data.elapsedMs !== undefined ? Math.round(data.elapsedMs) + 'ms' : ''].filter(item => item !== '').join(' ')); };
        const requests = records.filter(record => /^(rpc|http)-end$|^mock-hit$/.test(String(record.kind)) || record.origin === 'browser' && record.kind === 'request-end' && record.data?.level === 'error');
        const errors = records.filter(record => ['error', 'unhandledrejection', 'exception'].includes(String(record.kind)) || record.origin === 'browser' && record.data?.level === 'error' && record.kind !== 'request-end');
        const ui = records.filter(record => record.kind === 'ui-end' || record.kind === 'command');
        const changes: Json[] = Array.isArray(report?.stateChanges?.changes) ? report.stateChanges.changes : [];
        const coverage = report?.coverage ?? {};
        return clean({ since: ctx.checkpointId ? 'checkpoint' : 'recent', checkpointId: ctx.checkpointId ?? undefined, fallback: report.fallback,
            requests: { total: requests.length, last: requests.slice(-15).map(line) }, errors: { total: errors.length, last: errors.slice(-10).map(line) },
            ui: ui.slice(-10).map(line), stateChanges: { total: changes.length, sample: changes.slice(0, 8).map(change => cut((change.after?.path ?? change.before?.path ?? change.field ?? change.uuid) + '：' + JSON.stringify(change.before ?? null) + ' → ' + JSON.stringify(change.after ?? null), 200)) },
            coverage: clean({ bridgeGap: coverage.bridgeGap, browserGap: coverage.browserGap, bridgeHasMore: coverage.bridgeHasMore, browserHasMore: coverage.browserHasMore, browserCaptureActive: coverage.browserCaptureActive }),
            screenshots: ctx.screenshots.length ? ctx.screenshots : undefined,
            note: '摘要截短；完整现场用 browser_debug_evidence 或 browser_debug_export 取' });
    }
}
