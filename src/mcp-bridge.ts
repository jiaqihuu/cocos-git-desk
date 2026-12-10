import { t } from './i18n';
import { enabledCatalogues, loadConfig } from './config';
import http from 'http';
import { promises as fs } from 'fs';
import path from 'path';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { AgentReply } from './agent';
import { ConflictBeforeWrite, RejectedBeforeWrite, beforeWrite } from './tool-errors';
import { fitReply } from './reply-fit';

// Refused at the door: the call never started.
// outcome 仍用 rejected-before-write：适配器可能比 Creator 里加载的扩展旧，旧适配器只认这个值；适配器对外统一成 rejected。
const notStarted = { outcome: 'rejected-before-write', mayHaveSideEffects: false, retry: true };
// 只有调用方自己给的大写下划线码才原样带出；Node 的 ENOENT 之类系统码不算。
const errorCode = (error: unknown, fallback: string) => error instanceof RejectedBeforeWrite && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code : fallback;
const requestLimit = 1024 * 1024;
const assetContentLimit = 8 * 1024 * 1024;
// 资源文本经 JSON 转义可能膨胀；先限制传输帧，再按工具校验实际业务大小。
const transportLimit = 64 * 1024 * 1024;
// 回复上限与适配器读取上限一致；超出时截短并附说明（reply-fit.ts），不再整份报错。
const responseLimit = 256 * 1024;

// git_desk_query 允许的只读 op；无头模式（headless.ts）沿用同一份清单。
export const reads = ['capabilities', 'repositories', 'status', 'files', 'tags', 'tree', 'remotes', 'reflog', 'merge', 'rebaseStatus', 'fileCompare', 'worktreeCompare', 'indexCompare', 'branches', 'remoteBranches', 'stashes', 'history', 'diff', 'sync', 'commitDetails', 'commitFiles'];
const fields: Record<string, string[]> = {
    git_desk_query: ['repo', 'op', 'arguments'], git_desk_task_start: ['repo', 'title', 'paths'],
    git_desk_task_list: ['repo'], git_desk_task_extend: ['repo', 'id', 'paths'], git_desk_task_rebase: ['repo', 'id'], git_desk_task_changes: ['repo', 'id', 'verbose'], git_desk_commit_check: ['repo', 'id', 'includePointers', 'amendRevision', 'verbose'],
    git_desk_prepare: ['repo', 'operation', 'taskId', 'verbose', 'execute', 'wait', 'waitMs'], git_desk_execute: ['repo', 'token', 'digest', 'wait', 'waitMs'], git_desk_task_status: ['repo', 'jobId', 'taskId', 'token', 'logLimit', 'waitMs'],
    git_desk_context_list: ['baseRepo'], git_desk_context_register: ['baseRepo', 'path'], git_desk_context_forget: [],
    git_desk_worktree_prepare: ['mode', 'baseRepo', 'path', 'branch', 'revision', 'targetContext'], git_desk_worktree_execute: ['token', 'digest'],
    git_desk_scope_review: ['mode', 'taskId', 'paths', 'id', 'review', 'userApproval'],
};
function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(t('main.mcpArgsNotObject'));
    return value as Record<string, unknown>;
}
export function mcpQuery(name: string, input: unknown): { repo: string; query: unknown; context?: string } {
    const args = record(input), allowed = fields[name];
    if (!allowed) throw new Error('未知工具：' + name);
    const unknown = Object.keys(args).find(key => key !== 'context' && key !== 'repo' && !allowed.includes(key));
    if (unknown !== undefined) throw new Error('未知参数 ' + unknown + '；可用：' + ['repo', ...allowed, 'context'].join('、'));
    const { repo = '.', context, ...rest } = args;
    if (typeof repo !== 'string' || repo.length > 4096) throw new Error(t('main.mcpInvalidRepo'));
    if (context !== undefined && (typeof context !== 'string' || !context || context.length > 128)) throw new Error(t('main.mcpInvalidContext'));
    let op: string, params: Record<string, unknown> = rest;
    if (name === 'git_desk_query') {
        if (typeof args.op !== 'string' || !reads.includes(args.op)) throw new Error(t('main.mcpReadOnlyOp'));
        op = args.op; params = args.arguments === undefined ? {} : record(args.arguments);
        if (['op', 'kind', 'protocol', 'repo', 'context'].some(key => key in params)) throw new Error(t('main.mcpProtocolFields'));
    } else {
        op = ({ git_desk_task_start: 'scopeStart', git_desk_task_list: 'scopeList', git_desk_task_extend: 'scopeExtend', git_desk_task_rebase: 'scopeRebase', git_desk_task_changes: 'scopeChanges', git_desk_commit_check: 'commitCheck', git_desk_prepare: 'prepare', git_desk_execute: 'execute', git_desk_task_status: 'task', git_desk_context_list: 'contexts', git_desk_context_register: 'contextRegister', git_desk_context_forget: 'contextForget', git_desk_worktree_prepare: 'worktreePrepare', git_desk_worktree_execute: 'worktreeExecute' })[name] || '';
        if (name === 'git_desk_scope_review') {
            // approve：用户已在对话里明确同意时由代理批准（userApproval 写明用户的原话或确认内容，进审核记录）；批准仍不执行 Git。
            if (args.mode !== 'request' && args.mode !== 'status' && args.mode !== 'approve') throw new Error('mode 只能是 request、status 或 approve。');
            if (args.mode !== 'approve' && args.userApproval !== undefined) throw new Error('userApproval 只用于 mode=approve。');
            op = args.mode === 'request' ? 'scopeReviewRequest' : args.mode === 'status' ? 'scopeReviewStatus' : 'scopeReviewApprove';
            const { mode, ...review } = rest; params = review;
        }
    }
    return { repo, context: typeof context === 'string' ? context : undefined, query: { ...params, kind: 'agent', protocol: 1, op } };
}
// Runtime inspector, preview debug and creator_* tools share the transport but never reach the Git service or its
// plan/token flow. They are NOT all read-only: creator_asset_write/delete/move/copy/mkdir/import/meta, scene edits and
// creator_reload_extension change the project or the editor directly. Their guards are their own (task scope, disk hash,
// unsaved drafts, Git busy) plus this bridge's token; read each tool's readOnlyHint instead of assuming observation.
export type DebugToolHandler = (name: string, args: Record<string, unknown>) => Promise<unknown>;
export const debugToolPrefixes = ['runtime_inspector_', 'browser_debug_', 'creator_'];
export function isDebugTool(name: string): boolean { return debugToolPrefixes.some(prefix => name.startsWith(prefix)); }

// What was on disk when this process loaded the extension. The adapter reads the catalogue from disk on every start,
// so after a pull it can know tools this process does not; it compares these fields to tell that from a wrong call.
export async function loadedIdentity(root = path.resolve(__dirname, '..'), project = path.resolve(root, '../..')): Promise<{ extensionVersion?: string; catalogueSha256?: string }> {
    const identity: { extensionVersion?: string; catalogueSha256?: string } = {};
    try { const version = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')).version; if (typeof version === 'string' && version.length <= 64) identity.extensionVersion = version; } catch { /* reported as unknown */ }
    try {
        const digest = createHash('sha256');
        for (const name of enabledCatalogues(loadConfig(project))) {
            digest.update(await fs.readFile(path.join(root, 'static/mcp-tools.' + name + '.json')));
        }
        identity.catalogueSha256 = digest.digest('hex');
    } catch { /* reported as unknown */ }
    return identity;
}
// 会等待（执行、长轮询、等预览就绪）的调用和其他调用分开计数：4 个长轮询不再把只读查询全挡住。
export const waitingTools = new Set(['git_desk_prepare', 'git_desk_execute', 'git_desk_task_status', 'git_desk_worktree_execute',
    'browser_debug_reload', 'browser_debug_wait_for_reload', 'browser_debug_wait_for_ready', 'browser_debug_scenario_run', 'browser_debug_scenario_status']);
const LANE_LIMIT = 4;
// 连接文件里的进程还在：EPERM 说明进程存在只是不属于本用户。
export function processAlive(pid: unknown): boolean {
    if (!Number.isInteger(pid) || (pid as number) <= 0) return false;
    try { process.kill(pid as number, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
export async function startMcpBridge(cache: string, project: string, handle: (repo: string, query: unknown, context?: string) => Promise<AgentReply>, debug?: DebugToolHandler, reclaimMs = 10000, loaded?: { extensionVersion?: string; catalogueSha256?: string }): Promise<{ close(): Promise<void> }> {
    await fs.mkdir(cache, { recursive: true });
    if ((await fs.lstat(cache)).isSymbolicLink()) throw new Error(t('main.mcpCacheSymlink'));
    const identity = loaded ?? await loadedIdentity(undefined, project);
    const token = randomBytes(32).toString('hex'), filename = path.join(cache, 'agent-connection.json');
    const active = { waiting: 0, quick: 0 };
    const server = http.createServer((request, response) => {
        const finish = (status: number, data: unknown) => { if (!response.destroyed) { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(data)); } };
        const supplied = request.headers.authorization;
        const expected = 'Bearer ' + token;
        if (request.method !== 'POST' || request.url !== '/rpc' || request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined || request.headers.host !== '127.0.0.1:' + (server.address() as import('net').AddressInfo).port || typeof supplied !== 'string' || Buffer.byteLength(supplied) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) { finish(403, { error: 'Forbidden', code: 'FORBIDDEN', ...notStarted }); request.resume(); return; }
        let lane: keyof typeof active | undefined;
        const release = () => { if (lane) { active[lane]--; lane = undefined; } };
        let length = 0, overflow = false; const chunks: Buffer[] = [];
        request.on('data', chunk => { length += chunk.length; if (length > transportLimit) { if (!overflow) finish(413, { error: '请求超过 64 MiB', code: 'REQUEST_TOO_LARGE', ...notStarted }); overflow = true; chunks.length = 0; } else if (!overflow) chunks.push(chunk); });
        request.on('end', () => { void (async () => {
            if (overflow) return;
            const { name, args } = await beforeWrite(() => {
                const call = record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                if (Object.keys(call).some(key => key !== 'name' && key !== 'arguments') || typeof call.name !== 'string') throw new Error(t('main.mcpInvalidCall'));
                return { name: call.name, args: call.arguments ?? {} };
            });
            const wanted: keyof typeof active = waitingTools.has(name) ? 'waiting' : 'quick';
            if (active[wanted] >= LANE_LIMIT) {
                finish(429, { error: `已有 ${LANE_LIMIT} 个${wanted === 'waiting' ? '会等待结果的' : ''}调用在执行，这次没有开始；稍后再调，一直如此就检查 Creator 是否卡住`, code: 'BUSY', ...notStarted }); return;
            }
            if (response.destroyed) return;
            active[wanted]++; lane = wanted;
            if (name !== 'creator_asset_write' && length > requestLimit) {
                finish(413, { error: '非资源写入的请求超过 1 MiB', code: 'REQUEST_TOO_LARGE', ...notStarted }); return;
            }
            if (name === 'creator_asset_write') {
                const { content } = await beforeWrite(() => record(args));
                if (typeof content === 'string' && Buffer.byteLength(content) > assetContentLimit) {
                    finish(413, { error: '资源内容超过 8 MiB', code: 'REQUEST_TOO_LARGE', ...notStarted }); return;
                }
            }
            let result: unknown;
            if (isDebugTool(name)) {
                if (!debug) throw new RejectedBeforeWrite(t('main.mcpNoDebugTools'), 'CAPABILITY_MISSING');
                result = { ok: true, data: await debug(name, await beforeWrite(() => record(args))) };
            } else {
                const { repo, query, context } = await beforeWrite(() => mcpQuery(name, args));
                result = await handle(repo, query, context);
            }
            // 工具已经执行完，只是回复装不下：截短最大的字段并说明，不把已完成的调用报成结果未知。
            if (Buffer.byteLength(JSON.stringify(result)) > responseLimit) {
                const reply = result as { ok?: unknown; data?: unknown };
                result = reply && reply.ok === true && 'data' in reply ? { ...reply, data: fitReply(reply.data, responseLimit - 8192) } : fitReply(result, responseLimit - 8192);
            }
            finish(200, result);
        })().catch(error => {
            const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
            finish(400, error instanceof ConflictBeforeWrite ? { error: message, code: errorCode(error, 'CONFLICT_BEFORE_WRITE'), outcome: 'conflict', mayHaveSideEffects: false, retry: false }
                : error instanceof RejectedBeforeWrite ? { error: message, code: errorCode(error, 'REJECTED_BEFORE_WRITE'), ...notStarted }
                : { error: message, code: 'OPERATION_FAILED', outcome: 'unknown', mayHaveSideEffects: true, retry: false });
        }).finally(release); });
        request.on('aborted', release);
        request.on('error', () => { release(); response.destroy(); });
    });
    // 执行最多等 300 秒、排队最多 45 秒：传输超时留出余量，适配器对这几个工具等 360 秒。
    server.requestTimeout = 360000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000; server.maxConnections = 12;
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); }); });
    server.unref();
    server.on('error', error => console.error('Git Desk MCP transport error', error.message));
    let closed = false;
    const publish = async () => {
        await fs.mkdir(cache, { recursive: true });
        const temporary = filename + '.' + randomBytes(8).toString('hex');
        await fs.writeFile(temporary, JSON.stringify({ schema: 1, project, port: (server.address() as import('net').AddressInfo).port, token, pid: process.pid, ...identity }), { mode: 0o600, flag: 'wx' });
        if (closed) { await fs.rm(temporary, { force: true }); return; }
        await fs.rename(temporary, filename);
    };
    try { await publish(); } catch (error) { server.close(); server.closeAllConnections(); throw error; }
    // Another instance on the same project (a command-line build, a second editor) may overwrite or remove the file.
    // While that process is alive it keeps the file; once it exits (or the file is gone or broken) this editor takes it back,
    // so clients never stay pointed at a closed port and two live editors do not swap it back and forth.
    let reclaiming = false;
    const reclaim = setInterval(async () => {
        if (reclaiming) return; reclaiming = true;
        try {
            const current = JSON.parse(await fs.readFile(filename, 'utf8'));
            // 同一工程开了另一个 Creator（或无头实例）且它还活着：让它用，不来回抢；它退出后再收回。
            if (current.token !== token && (current.pid === process.pid || !processAlive(current.pid))) await publish();
        }
        catch (error) {
            try { if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) await publish(); }
            catch (failure) { console.error('Git Desk MCP connection file', (failure as Error).message); }
        } finally { reclaiming = false; }
    }, reclaimMs);
    reclaim.unref();
    return { async close() {
        closed = true; clearInterval(reclaim);
        server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
        try { if (JSON.parse(await fs.readFile(filename, 'utf8')).token === token) await fs.unlink(filename); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    } };
}
