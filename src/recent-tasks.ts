import fs from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import type { Task } from './types';

// 最近结束的执行任务也写到磁盘：扩展重载（或 Creator 主进程里旧模块继续跑完的写操作）之后，
// git_desk_task_status 仍能按 jobId 或执行时用的预览令牌查到结果。令牌只存摘要，任务执行后它本身也已作废。
const SIZE_LIMIT = 2 * 1024 * 1024;

interface Entry { task: Task; token?: string; }

const digest = (token: string) => createHash('sha256').update(token).digest('hex');

function isFinished(value: unknown): value is Task {
    if (!value || typeof value !== 'object') return false;
    const task = value as Record<string, unknown>;
    return typeof task.id === 'string' && typeof task.title === 'string' && typeof task.log === 'string'
        && (task.status === 'success' || task.status === 'failed')
        && typeof task.startedAt === 'string' && (task.finishedAt === undefined || typeof task.finishedAt === 'string')
        && (task.repositories === undefined || Array.isArray(task.repositories) && task.repositories.length <= 200);
}

const copy = (task: Task): Task => ({ ...task, repositories: task.repositories?.map(row => ({ ...row })) });

export class RecentTaskStore {
    private readonly filename: string;
    private readonly project: string;

    constructor(cache: string, project: string, private readonly limit = 16) {
        this.project = path.resolve(project);
        this.filename = path.join(cache, 'recent-tasks', createHash('sha256').update(this.project).digest('hex') + '.json');
    }

    private entries(): Entry[] {
        try {
            if (fs.statSync(this.filename).size > SIZE_LIMIT) throw new Error('最近任务记录超过保存上限');
            const saved = JSON.parse(fs.readFileSync(this.filename, 'utf8'));
            if (saved?.version !== 1 || saved.project !== this.project || !Array.isArray(saved.entries)) throw new Error('最近任务记录格式无效');
            return saved.entries.filter((entry: unknown): entry is Entry => !!entry && typeof entry === 'object'
                && isFinished((entry as Entry).task) && ((entry as Entry).token === undefined || typeof (entry as Entry).token === 'string'));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Git Desk 无法读取最近任务记录。', error);
            return [];
        }
    }

    find(id: string): Task | null {
        const entry = this.entries().find(item => item.task.id === id);
        return entry ? copy(entry.task) : null;
    }

    findByToken(token: string): Task | null {
        const hash = digest(token), entry = this.entries().find(item => item.token === hash);
        return entry ? copy(entry.task) : null;
    }

    // 先读再写，保留其他模块实例（重载前后的扩展）写进来的记录；超过上限时丢最早的。
    save(task: Task, token?: string): boolean {
        const temporary = this.filename + '.' + randomUUID() + '.tmp';
        try {
            if (!isFinished(task)) throw new Error('只保存已结束的任务');
            let entries: Entry[] = [{ task: copy(task), ...(token ? { token: digest(token) } : {}) }, ...this.entries().filter(item => item.task.id !== task.id)].slice(0, this.limit);
            let content = JSON.stringify({ version: 1, project: this.project, entries });
            while (Buffer.byteLength(content) > SIZE_LIMIT && entries.length > 1) {
                entries = entries.slice(0, -1);
                content = JSON.stringify({ version: 1, project: this.project, entries });
            }
            if (Buffer.byteLength(content) > SIZE_LIMIT) throw new Error('任务结果超过保存上限');
            fs.mkdirSync(path.dirname(this.filename), { recursive: true });
            fs.writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
            fs.renameSync(temporary, this.filename);
            return true;
        } catch (error) {
            console.warn('Git Desk 无法保存最近任务记录。', error);
            return false;
        } finally {
            try { fs.unlinkSync(temporary); } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Git Desk 无法清理最近任务临时文件。', error);
            }
        }
    }
}
