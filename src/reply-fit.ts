// 回复超过传输上限时不再整份拒绝，而是截短后照常返回：反复把当前最大的数组或文本砍掉一半，直到放得下，
// 并在结果里写明截掉了哪里。写操作走到回复这一步时已经执行完，拒绝只会让调用方把成功当成“结果未知”；
// 读操作截短后附说明，调用方按说明缩小分页或范围再读。代理桥（agent.ts）与 MCP 传输层（mcp-bridge.ts）共用。

export interface TruncationNote { fields: string[]; fieldsTotal: number; note: string; }

const NOTE = '结果超过回复上限，已截短下列字段（数组只保留前面一部分，文本只保留开头）；需要完整内容时缩小分页、路径或操作范围后重新读取。';
const MAX_ROUNDS = 400;

interface Candidate { size: number; parent: Record<string, unknown> | unknown[]; key: string | number; label: string; }

// 近似的 JSON 字节数：一次遍历算出每个节点的大小，同时记下可截短的最大数组或文本。
function measure(value: unknown, parent: Candidate['parent'] | null, key: string | number, label: string, best: { found?: Candidate }): number {
    if (typeof value === 'string') {
        const size = Buffer.byteLength(JSON.stringify(value));
        if (parent && value.length > 64 && (!best.found || size > best.found.size)) best.found = { size, parent, key, label };
        return size;
    }
    if (Array.isArray(value)) {
        let size = 2 + Math.max(0, value.length - 1);
        value.forEach((item, index) => { size += measure(item, value, index, label + '[' + index + ']', best); });
        if (parent && value.length > 1 && (!best.found || size > best.found.size)) best.found = { size, parent, key, label };
        return size;
    }
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        let size = 2;
        for (const [name, item] of Object.entries(record)) size += Buffer.byteLength(JSON.stringify(name)) + 2 + measure(item, record, name, label ? label + '.' + name : name, best);
        return size;
    }
    return value === undefined ? 0 : JSON.stringify(value)?.length ?? 4;
}

function wrap(value: unknown, note: TruncationNote): unknown {
    return value && typeof value === 'object' && !Array.isArray(value) ? { ...value as Record<string, unknown>, responseTruncated: note } : { value, responseTruncated: note };
}

// limit：结果序列化后允许的字节数。放得下就原样返回同一个对象。
export function fitReply(value: unknown, limit: number): unknown {
    if (Buffer.byteLength(JSON.stringify(value ?? null)) <= limit) return value;
    const root: { value: unknown } = { value: JSON.parse(JSON.stringify(value ?? null)) };
    const cut = new Set<string>();
    const note = (): TruncationNote => ({ fields: [...cut].slice(0, 20), fieldsTotal: cut.size, note: NOTE });
    for (let round = 0; round < MAX_ROUNDS && Buffer.byteLength(JSON.stringify(wrap(root.value, note()))) > limit; round++) {
        const best: { found?: Candidate } = {};
        measure(root.value, root as unknown as Record<string, unknown>, 'value', '', best);
        const target = best.found;
        if (!target) break;
        const current = (target.parent as Record<string | number, unknown>)[target.key];
        if (typeof current === 'string') (target.parent as Record<string | number, unknown>)[target.key] = current.slice(0, Math.floor(current.length / 2)) + '…（已截断）';
        else if (Array.isArray(current)) (target.parent as Record<string | number, unknown>)[target.key] = current.slice(0, Math.ceil(current.length / 2));
        // 同一个数组反复减半只记一次；下标路径统一成 [] 便于阅读。
        cut.add(target.label.replace(/\[\d+\]/g, '[]') || '(根)');
    }
    const fitted = wrap(root.value, note());
    if (Buffer.byteLength(JSON.stringify(fitted)) <= limit) return fitted;
    return { responseTruncated: { fields: ['(全部)'], fieldsTotal: 1, note: '结果过大，截短后仍超过回复上限，已整体省略；请缩小分页、路径或操作范围后重新读取。' } };
}
