import { promises as fs } from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { decompressUuid, parseSerialized } from './prefab-diff';

type ObjectValue = Record<string, unknown>;
type Lookup = (args: ObjectValue) => Promise<unknown>;
const object = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
const uuidOf = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const parts = value.split('@'), raw = parts[0]!;
    const base = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw) ? raw.toLowerCase() : decompressUuid(raw);
    return base ? base + (parts.length > 1 ? '@' + parts.slice(1).join('@') : '') : null;
};
const maximumBytes = 2 * 1024 * 1024;

async function sourceText(project: string, asset: ObjectValue): Promise<{ path: string; text: string; sha256: string }> {
    const root = await fs.realpath(project);
    const candidate = typeof asset.file === 'string' ? asset.file : typeof asset.url === 'string' && asset.url.startsWith('db://assets/')
        ? path.join(root, asset.url.slice(5)) : '';
    if (!candidate) throw Error('资源没有可读取的项目内文件路径');
    const full = await fs.realpath(candidate), relative = path.relative(root, full);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || relative.split(path.sep).includes('.git')) throw Error('资源文件不在项目范围内');
    const before = await fs.stat(full);
    if (!before.isFile() || before.size > maximumBytes) throw Error('文本关联读取上限为 2 MiB');
    const bytes = await fs.readFile(full), after = await fs.stat(full);
    if (bytes.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) throw Error('关联读取期间文件发生变化');
    return { path: relative.split(path.sep).join('/'), text: bytes.toString('utf8'), sha256: createHash('sha256').update(bytes).digest('hex') };
}

export async function traceAsset(project: string, args: ObjectValue, lookup: Lookup, users: Lookup): Promise<ObjectValue> {
    const selectors = ['uuid', 'url', 'path'].filter(key => typeof args[key] === 'string');
    if (selectors.length !== 1) throw Error('uuid、url、path 必须且只能提供一个');
    const limit = typeof args.limit === 'number' ? args.limit : 30;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw Error('limit 必须为 1–50');
    const asset = object(await lookup({ [selectors[0]!]: args[selectors[0]!] }));
    const links: ObjectValue[] = [], bindings: ObjectValue[] = [], code: ObjectValue[] = [], gaps: string[] = [];
    if (args.nodePath !== undefined && typeof args.nodePath !== 'string') throw Error('nodePath 必须为字符串');
    let source: { path: string; sha256: string } | null = null, visited = 0, truncated = false;
    const add = (target: ObjectValue[], value: ObjectValue) => { if (target.length < limit) target.push(value); else truncated = true; };
    const ext = path.extname(String(asset.file || asset.url || '')).toLowerCase();
    if (args.nodePath !== undefined && ext !== '.prefab' && ext !== '.scene') throw Error('nodePath 只适用于 Prefab 或 Scene');
    if (['.prefab', '.scene', '.anim', '.mtl', '.json', '.ts', '.js'].includes(ext)) {
        try {
            const file = await sourceText(project, asset);
            source = { path: file.path, sha256: file.sha256 };
            if (ext === '.ts' || ext === '.js') {
                const lines = file.text.split(/\r?\n/);
                for (let index = 0; index < lines.length; index++) {
                    const line = lines[index]!;
                    for (const match of line.matchAll(/\blab_[A-Za-z0-9_]+\b/g)) add(code, { kind: 'language-key-text-match', value: match[0], line: index + 1 });
                    const imported = line.match(/\b(?:from\s*|import\s*|require\s*\()(['"])([^'"]+)\1/);
                    if (imported) add(code, { kind: 'import-text-match', value: imported[2], line: index + 1 });
                    const decorated = line.match(/@ccclass\s*\(\s*(['"])([^'"]+)\1/);
                    if (decorated) add(code, { kind: 'component-name', value: decorated[2], line: index + 1 });
                }
                gaps.push('代码关联是文本定位，可能包含注释；不替代语义引用查询或后台语言配置核对。');
            } else {
                const document: unknown = ['.prefab', '.scene'].includes(ext) ? parseSerialized(file.text) : JSON.parse(file.text);
                const records = Array.isArray(document) ? document.map(object) : [];
                const nodeName = (id: unknown): string | null => {
                    if (!Number.isSafeInteger(id)) return null;
                    const names: string[] = [], seen = new Set<number>(); let current = id as number;
                    for (let depth = 0; depth < 80 && !seen.has(current); depth++) {
                        seen.add(current); const row = records[current]; if (!row) break;
                        if (typeof row._name === 'string') names.unshift(row._name);
                        const parent = object(row._parent).__id__;
                        if (!Number.isSafeInteger(parent)) break;
                        current = parent as number;
                    }
                    return names.length ? names.join('/') : null;
                };
                const walk = (value: unknown, location: string, owner: string | null, depth: number): void => {
                    if (++visited > 20000 || depth > 40) { truncated = true; return; }
                    if (typeof value === 'string') {
                        for (const match of value.matchAll(/<on\b[^>]*\bclick\s*=\s*(['"])([A-Za-z_$][\w$]*)\1/g))
                            add(bindings, { kind: 'rich-text-handler', location, owner, handler: match[2], targetNode: owner });
                        return;
                    }
                    if (!value || typeof value !== 'object') return;
                    if (Array.isArray(value)) { for (let i = 0; i < value.length && visited <= 20000; i++) walk(value[i], location + '/' + i, owner, depth + 1); return; }
                    const row = object(value);
                    const ref = uuidOf(row.__uuid__);
                    if (ref) add(links, { kind: 'serialized-asset-reference', uuid: ref, location, owner });
                    const script = uuidOf(row.__type__);
                    if (script) add(links, { kind: 'component-script', uuid: script, location: location + '/__type__', owner });
                    if (typeof row.handler === 'string' && row.handler) {
                        add(bindings, { location, owner, handler: row.handler.slice(0, 200),
                            component: typeof row._componentId === 'string' ? row._componentId : typeof row.component === 'string' ? row.component : null,
                            targetNode: nodeName(object(row.target).__id__), targetIndex: object(row.target).__id__ ?? null });
                    }
                    for (const [key, child] of Object.entries(row)) walk(child, location + '/' + key.replace(/~/g, '~0').replace(/\//g, '~1'), owner, depth + 1);
                };
                if (records.length) {
                    const bindingOwners = new Map<number, Set<string>>();
                    for (const row of records) {
                        const owner = nodeName(object(row.node).__id__);
                        if (!owner) continue;
                        for (const key of ['clickEvents', '_clickEvents', 'checkEvents', '_checkEvents', 'slideEvents', 'scrollEvents']) {
                            for (const event of Array.isArray(row[key]) ? row[key] as unknown[] : []) {
                                const id = object(event).__id__;
                                if (!Number.isSafeInteger(id)) continue;
                                const owners = bindingOwners.get(id as number) ?? new Set<string>(); owners.add(owner); bindingOwners.set(id as number, owners);
                            }
                        }
                    }
                    for (let i = 0; i < records.length && visited <= 20000; i++) {
                        const row = records[i]!, owners = bindingOwners.get(i);
                        const owner = nodeName(row.__type__ === 'cc.Node' ? i : object(row.node).__id__) ?? (owners?.size === 1 ? [...owners][0]! : null);
                        if (typeof args.nodePath === 'string' && owner !== args.nodePath && !owners?.has(args.nodePath)) continue;
                        walk(row, '/' + i, owner, 0);
                    }
                } else walk(document, '', null, 0);
                if (typeof args.nodePath === 'string' && visited === 0) gaps.push('未找到指定 nodePath，未将空结果解释为没有引用。');
            }
        } catch (error) { gaps.push(error instanceof Error ? error.message : String(error)); }
    }
    const resolved = new Map<string, ObjectValue>();
    for (const link of links) {
        const uuid = String(link.uuid);
        if (!resolved.has(uuid)) {
            try { resolved.set(uuid, { uuid, status: 'resolved', asset: await lookup({ uuid }) }); }
            catch (error) { resolved.set(uuid, { uuid, status: 'unresolved', reason: error instanceof Error ? error.message : String(error) }); }
        }
    }
    let incoming: unknown = null;
    if (args.includeUsers !== false) {
        try { const value = object(await users({ uuid: asset.uuid, limit })); incoming = { ...value,
            truncated: value.truncated === true || typeof value.total === 'number' && value.total > limit }; }
        catch (error) { gaps.push('反向引用不可读：' + (error instanceof Error ? error.message : String(error))); }
    }
    return { schemaVersion: 1, observedAt: new Date().toISOString(), project, asset, source, links, resolved: [...resolved.values()],
        bindings, code, incoming, coverage: { visited, truncated, gaps, scope: '单个资源的直接序列化引用、事件绑定及文本定位；未递归扫描整个依赖图，不证明绑定的业务处理已执行。' } };
}

export async function traceRuntimeSources(value: unknown, lookup: Lookup, limit: number): Promise<ObjectValue> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw Error('limit 必须为 1–50');
    const record = object(value), owner = object(record.owner), targets: ObjectValue[] = [];
    const add = (kind: string, value: unknown) => {
        const item = object(value), uuid = uuidOf(item.uuid ?? item.script);
        if (uuid) targets.push({ kind, uuid, type: item.type ?? null });
        else if (kind.endsWith('-component') && typeof item.type === 'string' && !item.type.startsWith('cc.'))
            targets.push({ kind, uuid: null, type: item.type, status: 'unresolved', reason: '运行组件未提供可解码的脚本 UUID；需用源码符号查询核对类名。' });
    };
    add('prefab', record.prefab);
    const richTextHandlers = new Set<string>();
    for (const item of Array.isArray(record.components) ? record.components : []) {
        add('node-component', item);
        const component = object(item);
        if (component.type === 'cc.RichText') for (const raw of Array.isArray(component.fields) ? component.fields : []) {
            const field = object(raw);
            if ((field.name === 'string' || field.name === '_string') && typeof field.value === 'string')
                for (const match of field.value.matchAll(/<on\b[^>]*\bclick\s*=\s*(['"])([A-Za-z_$][\w$]*)\1/g)) richTextHandlers.add(match[2]!);
        }
    }
    for (const item of Array.isArray(owner.components) ? owner.components : []) add('owner-component', item);
    for (const item of Array.isArray(record.assets) ? record.assets : []) add('component-asset', item);
    const unique = [...new Map(targets.map(item => [item.kind + ':' + (item.uuid ?? item.type), item])).values()], results: ObjectValue[] = [];
    for (const target of unique.slice(0, limit)) {
        if (target.uuid === null) { results.push(target); continue; }
        try { results.push({ ...target, status: 'resolved', asset: await lookup({ uuid: target.uuid }) }); }
        catch (error) { results.push({ ...target, status: 'unresolved', reason: error instanceof Error ? error.message : String(error) }); }
    }
    return { schemaVersion: 1, sessionId: record.sessionId, node: { uuid: record.uuid, path: record.path, prefabFileId: record.prefabFileId },
        owner: { uuid: owner.uuid ?? null, path: owner.path ?? null }, sources: results, richTextHandlers: [...richTextHandlers].slice(0, 30),
        coverage: { truncated: unique.length > limit || record.componentsLimited === true || richTextHandlers.size > 30,
            fieldsLimited: Array.isArray(record.components) && record.components.some(item => object(item).fieldsLimited === true),
            scope: '运行节点、最近脚本祖先、Prefab 和直接资源引用；不返回组件业务字段。资源详细绑定继续使用 creator_asset_trace。' } };
}
