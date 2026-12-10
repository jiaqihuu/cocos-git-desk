import { t } from './i18n';
import { promises as fs } from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { GitDesk } from './git';
import { taskPath } from './task-scope';
import { SCOPE_REVIEW_TTL_MS, SCOPE_REVIEW_PATCH_BYTES } from './types';

export interface ReviewNotes { summary: string; focus: string; validation: string; }
export interface ReviewFile { path: string; reasons: string[]; }
export interface ReviewSection { file: number; area: 'index' | 'worktree' | 'notice'; start: number; length: number; }
function reviewNotes(value: unknown): ReviewNotes | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(t('agent.reviewFieldsRequired'));
    const fields = value as Record<string, unknown>;
    if (Object.keys(fields).some(key => !['summary', 'focus', 'validation'].includes(key))) throw new Error(t('agent.reviewUnknownField'));
    for (const key of ['summary', 'focus', 'validation']) if (typeof fields[key] !== 'string' || !(fields[key] as string).trim() || (fields[key] as string).length > 4000 || (fields[key] as string).includes('\0')) throw new Error('审核说明须为 1–4000 字：' + key);
    return { summary: (fields.summary as string).trim(), focus: (fields.focus as string).trim(), validation: (fields.validation as string).trim() };
}

export interface ScopeApproval {
    schema: 1; id: string; context: string; repo: string; taskId: string; title: string; root: string; paths: string[];
    head: string; branch: string; state: string; digest: string; patch: string; createdAt: string; expiresAt: number;
    status: 'pending' | 'approved' | 'rejected';
    review?: ReviewNotes; files?: ReviewFile[]; sections?: ReviewSection[];
    // 谁批准的：面板里人工点批准（panel），或用户在对话里同意后由代理调用 mode=approve（agent，userApproval 记下用户的确认）。
    decidedBy?: 'panel' | 'agent'; decidedAt?: string; userApproval?: string;
}
// 审核记录要装下 SCOPE_REVIEW_PATCH_BYTES 的完整差异及其 JSON 转义，上限按差异上限的两倍留余量。
const RECORD_BYTES = 2 * SCOPE_REVIEW_PATCH_BYTES + 256 * 1024;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export class ScopeReviewQueue {
    constructor(private readonly cache: string, private readonly resolve: (context: string) => Promise<GitDesk>, private readonly busy: () => boolean) {}
    private get directory(): string { return path.join(this.cache, 'scope-reviews'); }
    private get archive(): string { return path.join(this.cache, 'scope-review-archives'); }
    private async read(id: string, directory = this.directory): Promise<ScopeApproval> {
        if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error(t('agent.invalidReviewId'));
        const filename = path.join(directory, id + '.json'), stat = await fs.lstat(filename);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > RECORD_BYTES) throw new Error(t('agent.reviewRecordInvalid'));
        const item: ScopeApproval = JSON.parse(await fs.readFile(filename, 'utf8'));
        if (item.schema !== 1 || item.id !== id || typeof item.context !== 'string' || typeof item.repo !== 'string' || typeof item.taskId !== 'string' || !Array.isArray(item.paths) || item.paths.length > 50 || typeof item.patch !== 'string' || typeof item.state !== 'string' || typeof item.digest !== 'string' || !['pending', 'approved', 'rejected'].includes(item.status) || typeof item.expiresAt !== 'number') throw new Error(t('agent.reviewRecordCorrupt'));
        item.paths.forEach(taskPath); return item;
    }
    private async write(item: ScopeApproval): Promise<void> {
        await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
        const temp = path.join(this.directory, item.id + '.' + randomUUID() + '.tmp');
        const content = JSON.stringify(item);
        if (Buffer.byteLength(content) > RECORD_BYTES) throw new Error(t('agent.reviewTooLarge'));
        await fs.writeFile(temp, content, { mode: 0o600, flag: 'wx' }); await fs.rename(temp, path.join(this.directory, item.id + '.json'));
    }
    async list() {
        let names: string[];
        try { names = (await fs.readdir(this.directory)).filter(n => n.endsWith('.json')); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; }
        if (names.length > 64) throw new Error(t('agent.tooManyReviews'));
        const results = [];
        for (const name of names) {
            const item = await this.read(name.slice(0, -5));
            results.push({ id: item.id, context: item.context, repo: item.repo, title: item.title, paths: item.paths, status: item.status === 'pending' && item.expiresAt < Date.now() ? 'expired' : item.status, createdAt: item.createdAt, expiresAt: item.expiresAt, ...(item.decidedBy ? { decidedBy: item.decidedBy } : {}) });
        }
        return results;
    }
    // What MCP status reads. A finished or expired request is archived by the next request, so a lookup by id
    // falls back to the archive; an empty answer then means this context and repository never had that id.
    async status(context: string, repo: string, id?: unknown) {
        if (id !== undefined && (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))) throw new Error(t('agent.invalidReviewId'));
        const expired = { nextStep: `审核申请 ${SCOPE_REVIEW_TTL_MS / 3600000} 小时内未处理，已过期，不能再批准；仍需审核时用 mode=request 重新申请，会得到新的 id。` };
        const records: Array<Record<string, unknown>> = (await this.list()).filter(r => r.context === context && r.repo === repo && (id === undefined || r.id === id))
            .map(r => ({ ...r, ...(r.status === 'expired' ? expired : {}) }));
        if (id === undefined || records.length) return records;
        let item: ScopeApproval;
        try { item = await this.read(id, this.archive); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
        if (item.context !== context || item.repo !== repo) return [];
        const status = item.status === 'pending' ? 'expired' : item.status;
        return [{ id: item.id, context: item.context, repo: item.repo, title: item.title, paths: item.paths, status, createdAt: item.createdAt, expiresAt: item.expiresAt, archived: true, ...(status === 'expired' ? expired : {}) }];
    }
    private async archiveFinished() {
        let names: string[];
        try { names = (await fs.readdir(this.directory)).filter(name => name.endsWith('.json')); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
        const archive = this.archive;
        for (const name of names) {
            const item = await this.read(name.slice(0, -5));
            if (item.status === 'pending' && item.expiresAt >= Date.now()) continue;
            await fs.mkdir(archive, { recursive: true, mode: 0o700 });
            await fs.link(path.join(this.directory, name), path.join(archive, name));
            await fs.unlink(path.join(this.directory, name));
        }
    }
    async request(context: string, repo: string, taskId: string, names: string[], notes?: unknown) {
        const review = reviewNotes(notes);
        if (this.busy()) throw new Error(t('agent.waitForOperationFirst'));
        if (!Array.isArray(names) || !names.length || names.length > 50) throw new Error(t('agent.reviewPathsRange'));
        const paths = [...new Set(names.map(taskPath))], service = await this.resolve(context);
        await this.archiveFinished();
        const existing = await this.list(); if (existing.length >= 64 || existing.filter(r => r.status === 'pending').length >= 16) throw new Error(t('agent.reviewQueueFull'));
        const state = await service.taskScopeState(repo, paths);
        const task = (await service.scopeList(repo)).find(item => item.id === taskId);
        if (!task) throw new Error(t('agent.taskNotInContext'));
        const scope = await service.scopeReview(repo, taskId, paths);
        if (!scope.canContinue || state.operation) throw new Error(t('agent.taskStateChangedCheck'));
        const chunks: string[] = [], sections: ReviewSection[] = [];
        const append = (name: string, area: ReviewSection['area'], heading: string, content: string) => {
            const start = chunks.join('\n\n').length + (chunks.length ? 2 : 0) + heading.length;
            sections.push({ file: paths.indexOf(name), area, start, length: content.length });
            chunks.push(heading + content);
        };
        for (const name of paths) {
            const file = state.files.find(f => f.path === name || f.oldPath === name);
            if (!file || file.conflict) throw new Error('文件没有当前改动或仍有冲突：' + name);
            if (file.submodule) { append(name, 'notice', '', name + '\n子模块指针：索引 ' + file.indexObject + ' → 工作区 HEAD ' + file.workingObject + '\n不代表子模块内容已提交；写操作仍需 includePointers。'); continue; }
            if (file.oldPath === name && file.path !== name) { append(name, 'notice', '', name + ' → ' + file.path + '（重命名旧路径，也必须在审核范围中）'); continue; }
            for (const area of ['index', 'worktree'] as const) {
                const diff = await service.diff({ repo, path: name, area });
                if (diff.before.image || diff.after.image || diff.before.notice || diff.after.notice) throw new Error('此文件无法完整文本审阅，请在原有面板人工处理：' + name);
                const content = diff.patch || (diff.before.text === diff.after.text ? t('agent.reviewSameContent') : '变更前：\n' + (diff.before.text || t('agent.reviewEmptySide')) + '\n变更后：\n' + (diff.after.text || t('agent.reviewEmptySide')));
                if (diff.patchNotice) throw new Error('差异未完整读取，不能批准：' + name);
                append(name, area, name + ' · ' + (area === 'index' ? t('agent.reviewAreaIndex') : t('agent.reviewAreaWorktree')) + '\n', content);
                if (Buffer.byteLength(chunks.join('\n\n')) > SCOPE_REVIEW_PATCH_BYTES) throw new Error(`差异超过完整审核上限（${SCOPE_REVIEW_PATCH_BYTES / 1024 / 1024} MB），请分批选择文件，不能批准截断内容。`);
            }
        }
        if (Buffer.byteLength(chunks.join('\n\n')) > SCOPE_REVIEW_PATCH_BYTES) throw new Error(t('agent.reviewDiffTooLarge'));
        const files = paths.map(name => {
            const file = scope.files.find(f => f.path === name || f.oldPath === name);
            const reasons: string[] = [];
            if (file?.classification === 'preExisting') reasons.push(t('agent.reviewReasonPreexisting'));
            if (file?.classification === 'mixed') reasons.push(t('agent.reviewReasonMixed'));
            if (file && !file.inScope) reasons.push(t('agent.reviewReasonOutOfScope'));
            if (!reasons.length) reasons.push(t('agent.reviewReasonRequested'));
            for (const blocker of scope.blockers.filter(b => b.path === name && !['PREEXISTING_CHANGES', 'MIXED_CHANGES', 'MIXED_WHOLE_FILE', 'OUTSIDE_SCOPE'].includes(b.code))) reasons.push(blocker.message);
            return { path: name, reasons };
        });
        const expected = scope.snapshotVersion;
        if ((await service.scopeReview(repo, taskId, paths)).snapshotVersion !== expected) throw new Error(t('agent.reviewStateChangedWhileDiffing'));
        const item: ScopeApproval = { schema: 1, id: randomUUID(), context, repo, taskId, title: task.title, root: (await service.snapshot()).repositories.find(r => r.id === repo)!.path, paths, head: state.head, branch: state.branch, state: expected, digest: '', patch: chunks.join('\n\n'), createdAt: new Date().toISOString(), expiresAt: Date.now() + SCOPE_REVIEW_TTL_MS, status: 'pending', review, files, sections };
        item.digest = hash([item.id, context, repo, taskId, item.root, item.paths, item.head, item.state, item.patch, item.review, item.files, item.sections]);
        await this.write(item);
        return { id: item.id, status: item.status, context, repo, paths, expiresAt: item.expiresAt, instruction: `审核申请已保存，将在 Creator 中自动打开。请核对审核原因、AI 说明与完整差异；批准仅允许纳入任务，不执行 Git。若未弹出，可从 Git Desk 顶部 AI 改动审核入口打开。用户已在对话里明确同意时，也可以用 mode=approve 带这个 id 和 userApproval 批准。申请 ${SCOPE_REVIEW_TTL_MS / 3600000} 小时内有效（expiresAt 为到期时间的毫秒时间戳）；过期后不能再批准，需用 mode=request 重新申请，再用 mode=status 加新 id 查询结果。` };
    }
    // 代理代为批准（用户已在对话里同意）：只批准本上下文、本仓库里未过期的待审申请，摘要取记录自身的；
    // 内容快照核对（scopeApprove 的 expectedState）与面板批准完全相同，内容变了照样作废。
    async approveByAgent(context: string, repo: string, id: string, userApproval: string) {
        const item = await this.read(id);
        if (item.context !== context || item.repo !== repo) throw new Error('这个审核申请不属于当前上下文和仓库。');
        return this.decide(id, item.digest, true, { decidedBy: 'agent', userApproval });
    }
    async view(id: string): Promise<ScopeApproval> { return this.read(id); }
    async decide(id: string, digest: string, approve: boolean, by: { decidedBy: 'panel' | 'agent'; userApproval?: string } = { decidedBy: 'panel' }) {
        if (this.busy()) throw new Error(t('agent.waitForOperationFirst'));
        const item = await this.read(id);
        if (item.status !== 'pending' || item.expiresAt < Date.now() || digest !== item.digest) throw new Error(t('agent.reviewAlreadyHandled'));
        if (approve) { const service = await this.resolve(item.context); await service.scopeApprove(item.repo, item.taskId, item.paths, item.id, item.state); }
        item.status = approve ? 'approved' : 'rejected';
        item.decidedBy = by.decidedBy; item.decidedAt = new Date().toISOString();
        if (by.userApproval) item.userApproval = by.userApproval;
        await this.write(item);
        return { id, status: item.status, decidedBy: by.decidedBy, paths: item.paths, taskId: item.taskId, gitExecuted: false };
    }
}
