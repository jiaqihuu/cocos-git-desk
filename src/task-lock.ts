import { promises as fs } from 'fs';
import fsSync from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';

// 任务记录（.cache/agent-tasks）的跨进程写锁。Creator 里的 Git Desk 与无头模式（dist/headless.js，Creator 不在线时
// 由适配器启动）共用同一个目录，两边每次“读出—改—写回”任务记录都先拿这把锁，免得两个进程同时改同一条记录时一方的
// 改动被覆盖。只读不拿锁：记录文件一律先写临时文件再原子改名，读的一方要么看到旧内容、要么看到新内容。
//
// 锁文件是 <cache>/agent-tasks.lock，内容为持有者的 pid、主机名和令牌，先写好临时文件再用硬链接放到位，
// 所以锁文件一出现内容就是完整的。持有者进程已不存在（同一台机器）或持有超过 LOCK_STALE_MS 才视为遗留锁，
// 改名移走并核对令牌后才清除，避免误删别人刚拿到的锁。

export const LOCK_WAIT_MS = 10000;
// 正常持锁只覆盖几次文件读写和少量本地 Git 查询；超过这个时长只可能是遗留的锁（例如 pid 被复用）。
export const LOCK_STALE_MS = 5 * 60 * 1000;
const LOCK_POLL_MS = 25;

interface LockOwner { schema: 1; pid: number; host: string; token: string; acquiredAt: string; process: string; }
// file：换一把锁（默认任务记录锁），同一套拿锁、遗留锁和释放规则；无头模式的 Git 写操作锁用它。
export interface TaskLockOptions { waitMs?: number; staleMs?: number; file?: string; }

// 等锁超时：这次什么都没写，可以稍后再调用。
export class TaskStoreLockedError extends Error {
    constructor(message: string, readonly holder?: Partial<LockOwner>) { super(message); }
}

export function taskLockPath(cache: string): string { return path.join(cache, 'agent-tasks.lock'); }
// 临时文件放在任务目录旁边的独立目录：任务目录里出现无法识别的文件名会让列表读取直接报错。
export function taskTempDirectory(cache: string): string { return path.join(cache, 'agent-tasks.tmp'); }
// 无头模式暂存、提交、推送的锁：预览和执行（含等待 Git 任务结束）整段持有。无头进程之间靠它互斥，
// Creator 里的 Git Desk 在 assertAvailable 里看到它被活着的进程持有时拒绝发起 Git 操作。
export function headlessGitLockPath(cache: string): string { return path.join(cache, 'headless-git.lock'); }
// 执行最长等适配器的超时（600 秒）；遗留时长要比它长，免得正在推送的锁被当成遗留锁清掉。
export const HEADLESS_GIT_STALE_MS = 20 * 60 * 1000;

// Creator 里的 Git Desk 执行 Git 任务期间（从 execute 到任务结束）留的忙标记，内容与锁文件同格式。
// 无头模式拿到 headless-git.lock 后再看它：Creator 先写标记再看无头锁，无头先拿锁再看标记，两边至少一方能看到对方。
export function creatorGitBusyPath(cache: string): string { return path.join(cache, 'creator-git.busy'); }
// Creator 进程活着就一直算持有；项目更新等长任务可能超过 20 分钟，遗留判断主要靠 pid，时长只兜底。
export const CREATOR_GIT_STALE_MS = 3 * 60 * 60 * 1000;
// 写忙标记，返回令牌；写不了时返回 undefined（不因此挡住 Creator 的 Git 操作）。
export function markBusySync(file: string): string | undefined {
    const owner: LockOwner = { schema: 1, pid: process.pid, host: os.hostname(), token: randomUUID(), acquiredAt: new Date().toISOString(), process: path.basename(process.argv[1] || process.execPath).slice(0, 128) };
    const temp = file + '.' + owner.token + '.tmp';
    try { fsSync.writeFileSync(temp, JSON.stringify(owner), { mode: 0o600 }); fsSync.renameSync(temp, file); return owner.token; }
    catch { try { fsSync.rmSync(temp, { force: true }); } catch { /* 临时文件清不掉不影响结果 */ } return undefined; }
}
// 只删自己写的标记：同一进程里后写的标记（下一个任务）不被前一个任务的收尾删掉。
export function clearBusySync(file: string, token: string | undefined): void {
    if (!token) return;
    try { if ((JSON.parse(fsSync.readFileSync(file, 'utf8')) as Partial<LockOwner>)?.token === token) fsSync.rmSync(file, { force: true }); } catch { /* 已不存在或读不出 */ }
}

// 同步判断锁是否被活着的进程持有（Creator 的 assertAvailable 是同步的）。读不出或已遗留都算没被持有。
export function lockHeldSync(file: string, staleMs: number): Partial<LockOwner> | null {
    try {
        const stat = fsSync.lstatSync(file);
        if (!stat.isFile() || stat.size > 4096) return null;
        const value: unknown = JSON.parse(fsSync.readFileSync(file, 'utf8'));
        const owner = value && typeof value === 'object' && !Array.isArray(value) ? value as Partial<LockOwner> : undefined;
        return stale({ owner, mtimeMs: stat.mtimeMs }, staleMs) ? null : owner ?? {};
    } catch { return null; }
}

function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
async function readOwner(file: string): Promise<{ owner?: Partial<LockOwner>; mtimeMs: number } | null> {
    let stat;
    try { stat = await fs.lstat(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    if (!stat.isFile() || stat.size > 4096) throw new Error('任务记录锁文件类型或大小异常：' + file + '；请核对后手动处理，Git Desk 不会自动删除。');
    try {
        const value: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
        return { owner: value && typeof value === 'object' && !Array.isArray(value) ? value as Partial<LockOwner> : undefined, mtimeMs: stat.mtimeMs };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        return { mtimeMs: stat.mtimeMs };
    }
}
function stale(record: { owner?: Partial<LockOwner>; mtimeMs: number }, staleMs: number): boolean {
    const { owner } = record;
    const since = owner && typeof owner.acquiredAt === 'string' ? Date.parse(owner.acquiredAt) : NaN;
    const age = Date.now() - (Number.isFinite(since) ? Math.min(since, record.mtimeMs) : record.mtimeMs);
    if (age > staleMs) return true;
    // 别的机器（共享目录）上的进程无法判断存活，只按时长处理。
    return !!owner && owner.host === os.hostname() && typeof owner.pid === 'number' && Number.isInteger(owner.pid) && owner.pid > 0 && !alive(owner.pid);
}
function describe(owner?: Partial<LockOwner>): string {
    if (!owner) return '未知进程';
    return `pid ${owner.pid ?? '?'}，主机 ${owner.host ?? '?'}${owner.acquiredAt ? '，自 ' + owner.acquiredAt : ''}`;
}

// 把遗留锁改名移走后核对令牌：移走的正是判定为遗留的那把锁才删除；移走的是别人刚拿到的锁就原样放回。
async function clearStale(file: string, temp: string, observed: { owner?: Partial<LockOwner> }): Promise<void> {
    const moved = path.join(temp, 'stale-' + randomUUID() + '.lock');
    try { await fs.rename(file, moved); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    let token: unknown;
    try { token = (JSON.parse(await fs.readFile(moved, 'utf8')) as Partial<LockOwner>)?.token; } catch { token = undefined; }
    if (token !== observed.owner?.token) {
        // 放回失败说明又有第三方拿到了锁；此时原持有者释放时会发现令牌不符而不删除别人的锁。
        try { await fs.link(moved, file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    await fs.rm(moved, { force: true });
}

export async function withTaskLock<T>(cache: string, work: () => Promise<T>, options: TaskLockOptions = {}): Promise<T> {
    const file = options.file ?? taskLockPath(cache), temp = taskTempDirectory(cache);
    const waitMs = options.waitMs ?? LOCK_WAIT_MS, staleMs = options.staleMs ?? LOCK_STALE_MS;
    await fs.mkdir(temp, { recursive: true, mode: 0o700 });
    const owner: LockOwner = { schema: 1, pid: process.pid, host: os.hostname(), token: randomUUID(), acquiredAt: '', process: path.basename(process.argv[1] || process.execPath).slice(0, 128) };
    const deadline = Date.now() + waitMs;
    let holder: Partial<LockOwner> | undefined;
    for (;;) {
        owner.acquiredAt = new Date().toISOString();
        const candidate = path.join(temp, owner.token + '.lock');
        await fs.writeFile(candidate, JSON.stringify(owner), { mode: 0o600, flag: 'w' });
        let acquired = false;
        try { await fs.link(candidate, file); acquired = true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { await fs.rm(candidate, { force: true }); throw error; } }
        await fs.rm(candidate, { force: true });
        if (acquired) break;
        const record = await readOwner(file);
        if (!record) continue;
        holder = record.owner;
        if (stale(record, staleMs)) { await clearStale(file, temp, record); continue; }
        if (Date.now() >= deadline) throw new TaskStoreLockedError(`任务记录正被另一个 Git Desk 进程写入（${describe(holder)}），等待 ${Math.round(waitMs / 1000)} 秒仍未释放；这次什么都没写。稍后再调用；确认该进程已经结束仍然如此时，再删除 ${file}。`, holder);
        await new Promise(resolve => setTimeout(resolve, Math.min(LOCK_POLL_MS, Math.max(1, deadline - Date.now()))));
    }
    try { return await work(); }
    finally {
        // 只删除自己的锁：锁被当作遗留锁清掉后别人可能已重新拿到。
        const record = await readOwner(file).catch(() => null);
        if (record?.owner?.token === owner.token) await fs.rm(file, { force: true });
    }
}
