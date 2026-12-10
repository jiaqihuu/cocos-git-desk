import { sanitizeText, safeUrl } from './preview-sanitize';

export type EvidenceObject = Record<string, unknown>;
export const evidenceObject = (value: unknown): EvidenceObject => value && typeof value === 'object' && !Array.isArray(value) ? value as EvidenceObject : {};
export const evidenceArray = (value: unknown): EvidenceObject[] => Array.isArray(value) ? value.map(evidenceObject) : [];
const scalar = (value: unknown): unknown => value === null || typeof value === 'boolean' || typeof value === 'number' ? value : typeof value === 'string' ? sanitizeText(value).slice(0, 300) : undefined;
const bridgeFields = ['kind', 'name', 'transport', 'requestId', 'operationId', 'parentOperationId', 'outcome', 'status', 'elapsedMs', 'remaining', 'uiid', 'generation'];
const browserFields = ['category', 'level', 'requestId', 'method', 'status', 'outcome', 'canceled', 'networkErrorCode', 'blockedRpcMethod', 'recoveryPhase',
    'elapsedMs', 'resourceType', 'direction', 'opcode', 'encodedPayloadLength', 'pageGeneration'];

export function normalizeEvidence(bridge: unknown, browser: unknown, sessionId: string, captureId: string | null, generation: number): EvidenceObject {
    const records: EvidenceObject[] = [], requests = new Map<string, EvidenceObject>(), links = new Map<string, EvidenceObject>();
    const add = (origin: string, event: EvidenceObject) => {
        const id = origin === 'bridge' ? event.sequence : event.id;
        const time = origin === 'bridge' ? event.time : Date.parse(String(event.time));
        if (!Number.isSafeInteger(id) || typeof time !== 'number' || !Number.isFinite(time)) return;
        const data: EvidenceObject = {};
        for (const field of origin === 'bridge' ? bridgeFields : browserFields) {
            const value = scalar(event[field]); if (value !== undefined) data[field] = value;
        }
        if (typeof event.url === 'string') data.url = safeUrl(event.url);
        if (event.source && typeof event.source === 'object') {
            const source = evidenceObject(event.source);
            data.location = { url: typeof source.url === 'string' ? safeUrl(source.url) : null, line: source.line ?? null, column: source.column ?? null };
        }
        if (event.category === 'marker') data.label = scalar(event.message);
        let correlation: string | null = null;
        if (typeof event.requestId === 'string' || typeof event.requestId === 'number') {
            correlation = origin === 'bridge' ? 'bridge:' + sessionId + ':' + event.requestId
                : 'browser:' + captureId + ':' + String(event.pageGeneration ?? generation) + ':' + event.requestId;
        } else if (typeof event.operationId === 'number') correlation = 'operation:' + sessionId + ':' + event.operationId;
        const record: EvidenceObject = { id: origin + ':' + id, origin, time, kind: event.kind ?? event.category ?? 'unknown', correlation, data };
        if (origin === 'bridge' && correlation && Number.isSafeInteger(event.parentOperationId) && Number(event.parentOperationId) > 0) {
            const parent = 'operation:' + sessionId + ':' + event.parentOperationId;
            links.set(parent + '>' + correlation, { parent, child: correlation, evidence: 'synchronous-call-stack', record: record.id });
        }
        records.push(record);
        if (correlation) {
            const request = requests.get(correlation) ?? { correlation, origin, firstRecord: record.id, observedRecords: 0, startObserved: false, completionObserved: false };
            request.lastRecord = record.id;
            request.observedRecords = Number(request.observedRecords) + 1;
            const kind = String(event.kind ?? event.category);
            if (kind.endsWith('-start') || kind === 'request-start') request.startObserved = true;
            if (kind.endsWith('-end') || kind === 'request-end') request.completionObserved = true;
            if (origin === 'browser' && kind === 'request-end') {
                for (const field of ['status', 'canceled', 'networkErrorCode']) {
                    if (data[field] !== undefined) request[field] = data[field];
                }
            }
            if (origin === 'bridge' && kind === 'mock-hit') request.mockHitObserved = true;
            if (event.outcome !== undefined) request.outcome = scalar(event.outcome);
            if (event.elapsedMs !== undefined) request.elapsedMs = scalar(event.elapsedMs);
            requests.set(correlation, request);
        }
    };
    for (const event of evidenceArray(bridge)) add('bridge', event);
    for (const event of evidenceArray(browser)) add('browser', event);
    records.sort((a, b) => Number(a.time) - Number(b.time) || String(a.id).localeCompare(String(b.id)));
    return { schemaVersion: 1, records, groups: [...requests.values()], links: [...links.values()], omittedInvalidRecords: evidenceArray(bridge).length + evidenceArray(browser).length - records.length,
        omitted: ['console text', 'request/response bodies', 'WebSocket payloads', 'account fields'],
        correlation: '来源内的请求号/操作号可精确分组；links 仅记录同一同步调用栈。异步上下文、浏览器与项目桥及服务端之间不推断关联。时间相邻不代表同一操作。' };
}

export function summarizeState(state: unknown, hierarchy: unknown): EvidenceObject {
    const data = evidenceObject(state), tree = evidenceObject(hierarchy);
    const nodes: EvidenceObject = Object.create(null) as EvidenceObject;
    for (const node of evidenceArray(tree.nodes).slice(0, 300)) {
        if (typeof node.uuid !== 'string') continue;
        const button = evidenceObject(node.button);
        nodes[node.uuid] = { path: scalar(node.path), active: node.active === true, activeInHierarchy: node.activeInHierarchy === true,
            inputBlocker: node.inputBlocker === true, interactable: typeof button.interactable === 'boolean' ? button.interactable : null };
    }
    return { connectionState: scalar(data.connectionState) ?? null, activeRequests: scalar(data.activeRequests) ?? null, nodes,
        coverage: { truncated: tree.truncated === true || evidenceArray(tree.nodes).length > 300, scanLimitReached: tree.scanLimitReached === true, depthTruncated: tree.depthTruncated === true } };
}

export function compareStates(before: EvidenceObject, after: EvidenceObject): EvidenceObject {
    const changes: EvidenceObject[] = []; let truncated = false;
    const add = (item: EvidenceObject) => { if (changes.length < 200) changes.push(item); else truncated = true; };
    for (const field of ['connectionState', 'activeRequests']) if (before[field] !== after[field]) add({ field, before: before[field], after: after[field] });
    const left = evidenceObject(before.nodes), right = evidenceObject(after.nodes);
    for (const uuid of new Set([...Object.keys(left), ...Object.keys(right)])) {
        if (JSON.stringify(left[uuid]) !== JSON.stringify(right[uuid])) add({ uuid, before: left[uuid] ?? null, after: right[uuid] ?? null });
    }
    return { changes, truncated, beforeCoverage: before.coverage, afterCoverage: after.coverage,
        note: '多个读取组成的状态观察，不是原子快照；节点缺席也可能由扫描范围或截断引起，不能直接判定已销毁。' };
}
