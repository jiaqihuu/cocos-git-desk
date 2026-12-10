import { t } from './i18n';
import type { IncomingCommit, Repository } from './types';

// 「整体更新项目」的悬停提示：哪些仓库有更新、更新了什么。
// 数据来自扫描时读好的本地远端跟踪分支（Repository.incoming），悬停时不跑 Git、不联网。
// 获取时间只在没获取过或已经很久时才提，平常不占一行。
const STALE_MINUTES = 60;

interface RepoUpdate { name: string; branch: string; behind: number; ahead: number; commits: IncomingCommit[]; more: number; missing: boolean; }
interface UpdateModel { repos: RepoUpdate[]; failed: string[]; freshness: string; }

function model(repositories: Repository[], pending: Repository[], fetchedAt: Record<string, string>, now: number): UpdateModel {
    const failed = repositories.filter(item => item.error);
    const names = new Map<string, number>();
    for (const item of [...pending, ...failed]) names.set(item.name, (names.get(item.name) || 0) + 1);
    const label = (item: Repository) => (names.get(item.name) || 0) > 1 && item.id !== '.' ? `${item.name}（${item.id}）` : item.name;
    const repos = pending.map(item => {
        const commits = item.incoming || [];
        return { name: label(item), branch: item.branch || t('panel.detachedHead'), behind: item.behind, ahead: item.ahead > 0 ? item.ahead : 0, commits,
            more: commits.length ? Math.max(0, item.behind - commits.length) : 0, missing: !commits.length };
    });
    // 以最久没获取的那个仓库为准。
    const basis = (pending.length ? pending : repositories.filter(item => item.initialized && !item.error && item.upstream))
        .map(item => Date.parse(fetchedAt[item.id] || '')).filter(Number.isFinite);
    let freshness = '';
    if (!basis.length) freshness = '还没从远端获取过，点刷新检查';
    else {
        const oldest = Math.min(...basis);
        if (now - oldest >= STALE_MINUTES * 60000) freshness = `${ago(new Date(oldest).toISOString(), now) || new Date(oldest).toLocaleString()}获取，点刷新看最新`;
    }
    return { repos, failed: failed.map(label), freshness };
}

/** 纯文本版：读屏和测试用；悬停气泡用 projectUpdateView 的排版。 */
export function projectUpdateHint(repositories: Repository[], pending: Repository[], fetchedAt: Record<string, string>, now: number): string {
    const view = model(repositories, pending, fetchedAt, now);
    const lines: string[] = [];
    if (!view.repos.length) lines.push('没有发现更新');
    else if (view.repos.length > 1) lines.push(`${view.repos.length} 个仓库有更新`);
    for (const repo of view.repos) {
        lines.push(`${repo.name} · ${repo.branch}：${repo.behind} 个新提交` + (repo.ahead ? `，本地另有 ${repo.ahead} 个未推送` : ''));
        for (const commit of repo.commits) {
            const when = ago(commit.date, now);
            lines.push(`· ${commit.subject || '（无标题）'}（${commit.author}${when ? '，' + when : ''}）`);
        }
        if (repo.more) lines.push(`· 还有 ${repo.more} 个`);
        if (repo.missing) lines.push('· 提交标题没读到，点刷新重试');
    }
    for (const name of view.failed) lines.push(`${name}：读取失败，不知道有没有更新`);
    if (view.freshness) lines.push(view.freshness);
    return lines.join('\n');
}

/** 悬停气泡：仓库 · 分支 · 几个新提交是主信息，提交标题次之，作者和时间最小最淡。 */
export function projectUpdateView(document: Document, repositories: Repository[], pending: Repository[], fetchedAt: Record<string, string>, now: number): Node {
    const view = model(repositories, pending, fetchedAt, now);
    const node = (tag: string, className: string, text?: string): HTMLElement => {
        const element = document.createElement(tag); element.className = className;
        if (text !== undefined) element.textContent = text;
        return element;
    };
    const root = node('div', 'gd-update-tip');
    if (!view.repos.length) root.append(node('div', 'gd-update-tip-empty', '没有发现更新'));
    else if (view.repos.length > 1) root.append(node('div', 'gd-update-tip-summary', `${view.repos.length} 个仓库有更新`));
    for (const repo of view.repos) {
        const section = node('section', 'gd-update-tip-repo');
        const head = node('div', 'gd-update-tip-head');
        head.append(node('span', 'gd-update-tip-name', repo.name), node('span', 'gd-update-tip-branch', repo.branch), node('span', 'gd-update-tip-count', `${repo.behind} 个新提交`));
        section.append(head);
        if (repo.ahead) section.append(node('div', 'gd-update-tip-warn', `本地另有 ${repo.ahead} 个未推送`));
        if (repo.commits.length) {
            const list = node('ul', 'gd-update-tip-commits');
            for (const commit of repo.commits) {
                const item = node('li', 'gd-update-tip-commit');
                const when = ago(commit.date, now);
                item.append(node('div', 'gd-update-tip-subject', commit.subject || '（无标题）'), node('div', 'gd-update-tip-meta', [commit.author, when].filter(Boolean).join(' · ')));
                list.append(item);
            }
            section.append(list);
        }
        if (repo.more) section.append(node('div', 'gd-update-tip-more', `还有 ${repo.more} 个`));
        if (repo.missing) section.append(node('div', 'gd-update-tip-more', '提交标题没读到，点刷新重试'));
        root.append(section);
    }
    for (const name of view.failed) {
        const row = node('div', 'gd-update-tip-failed');
        row.append(node('span', 'gd-update-tip-name', name), node('span', 'gd-update-tip-error', t('panel.repos.readFailed')));
        root.append(row);
    }
    if (view.freshness) root.append(node('div', 'gd-update-tip-foot', view.freshness));
    return root;
}

export function ago(iso: string, now: number): string {
    const time = Date.parse(iso);
    if (!Number.isFinite(time)) return '';
    const minutes = Math.floor((now - time) / 60000);
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${minutes} 分钟前`;
    if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`;
    if (minutes < 30 * 24 * 60) return `${Math.floor(minutes / 1440)} 天前`;
    return new Date(time).toLocaleDateString();
}
