import { t } from './i18n';
import { FileContent, FileDiff, Repository, RepositoryUpdate } from './types';

export function updateRecoveryState(row: RepositoryUpdate, repo: Repository, retained: boolean): { conflicts: string[]; blocked: string; title: string } {
    const conflicts = repo.files.filter(file => file.conflict).map(file => file.path);
    const blocked = !retained ? '本轮改动备份已不在 Stash 列表，先核对备份位置，不能重复恢复。'
        : repo.head !== row.head || repo.branch !== row.branch ? '分支或提交已变化，这份失败记录不能代表当前状态。'
        : repo.operation ? '当前还有 Git 操作未完成：' + repo.operation : '';
    return { conflicts, blocked, title: blocked ? '需要核对当前状态' : conflicts.length ? `还有 ${conflicts.length} 个文件需要处理` : '冲突已清零，请核对恢复结果' };
}

export function emptyDiffSide(content: FileContent): boolean {
    return content.exists === false || (!content.text && !content.image && !content.notice);
}
export function sameDisplayedDiff(a: FileDiff | undefined, b: FileDiff): boolean {
    const sameContent = (x: FileContent, y: FileContent) => x.exists === y.exists && x.text === y.text && x.image === y.image && x.notice === y.notice && x.lfs === y.lfs;
    return !!a && sameContent(a.before, b.before) && sameContent(a.after, b.after) && a.patch === b.patch && a.patchNotice === b.patchNotice && a.summary === b.summary && a.partial?.version === b.partial?.version && a.partialReason === b.partialReason && a.conflict?.version === b.conflict?.version && JSON.stringify(a.conflict?.recovery) === JSON.stringify(b.conflict?.recovery);
}
export type HelpAction = 'working' | 'sync' | 'stash' | 'branches' | 'remotes' | 'repreview' | 'conflicts' | 'merge' | 'recover' | 'keepMine' | 'useRemote';
export function updateFailureHelp(row: RepositoryUpdate): { title: string; steps: string; action: HelpAction } {
    const text = row.phase + '\n' + row.detail;
    if (row.conflicts) return { title: '本地改动和更新改到同一处，选择保留哪一边', steps: `此仓库没有更新，文件保持原样。“保留我的”：${row.conflicts.files.length} 个冲突文件保持你的内容，其余照常更新，远端对它们的改动只进新提交。“用远端的”：这些文件改成更新后的版本。两种都会先把这些文件的本地改动存进一条 Stash 备份，确认框里会再说明一次；也可以先查看改动，自己提交或处理后再更新。`, action: 'working' };
    if (row.stashOid || /待恢复本地改动|已同步，恢复本地改动冲突/.test(row.phase))
        return { title: '处理更新后的本地改动', steps: '分支更新步骤已结束，卡住的是恢复本地编辑。点击“逐个处理并继续更新”，在 Git Desk 中核对文件、采用需要的版本或编辑合并结果，再标记已解决。原始修改仍保存在本轮 Stash 备份中，不能重复应用。', action: 'recover' };
    if (row.mergeAlternative) return { title: '文本重放有冲突，可改为合并上游', steps: '先核对双方提交。预览合并使用这轮记录的上游提交；确认后，Git 会合并可自动处理的内容，其余留在冲突列表。合并会改变历史形状。', action: 'sync' };
    // A diverged repository Git Desk tried to sync after dropping commits already upstream.
    if (/未自动同步/.test(row.phase)) {
        if (/请重新预览/.test(row.detail)) return { title: '仓库状态已变化，重新读取并预览', steps: '检查后仓库的 HEAD、分支、远端跟踪引用或工作区发生了变化，此仓库未改动。等其他 Git 操作结束后点击“重新读取并预览”：新预览没有新风险、仓库列表也没变时，按确认偏好直接更新，否则弹框核对后再确认；这不是本地提交冲突，不需要在 Fork 变基或合并。', action: 'repreview' };
        if (/commit\.gpgsign/.test(row.detail)) return { title: '提交签名开启，不能自动重放', steps: '仓库配置了 commit.gpgsign=true，自动重放的提交无法重新签名，此仓库未改动。可在 Fork 中手动变基本地独有提交（会按你的签名配置重新签名），完成后再预览“快进更新全部仓库”。', action: 'sync' };
        if (/未提交改动|已有同名文件/.test(row.detail)) return { title: '先整理上游要更新的本地文件', steps: '与上游等价的提交可以自动跳过；上游要更新的文件上的普通未提交改动会临时保存并在同步后恢复，但这里涉及磁盘同名文件（未跟踪或被忽略），或子模块路径、.gitmodules、未解决冲突、git add -N 记录，不能临时保存。先提交、Stash 或移走这些文件，再重新预览“快进更新全部仓库”；插件不会覆盖它们，此仓库未改动。', action: 'working' };
        return { title: '本地独有提交需要手动处理', steps: '与上游等价的提交可以自动跳过，但仍有本地独有提交与上游改动重叠、合并提交含自身改动，或无法证明重放安全（见明细）。明细提示同一问题单号时，本地提交可能已被上游版本取代。先在 Fork 查看两侧提交，确定变基、合并或丢弃本地提交；此仓库未改动，不要反复点击快进更新。', action: 'sync' };
    }
    if (/(?:恢复|还原|应用|保留).{0,24}(?:stash|冲突)|stash.{0,24}(?:冲突|conflict|apply|pop|恢复|还原)|(?:apply|pop).{0,12}stash|暂存.*恢复/i.test(text)) return { title: t('misc.help.stashTitle'), steps: t('misc.help.stashSteps'), action: 'stash' };
    if (/分叉|不能快进|无法快进|non.fast.forward|diverg|not possible to fast.forward/i.test(text)) return { title: t('misc.help.syncTitle'), steps: t('misc.help.syncSteps'), action: 'sync' };
    if (/conflict|unmerged|冲突|MERGE_HEAD|rebase|cherry.pick/i.test(text)) return { title: t('misc.help.conflictTitle'), steps: t('misc.help.conflictSteps'), action: 'working' };
    if (/index\.lock|config\.lock|packed-refs\.lock|cannot lock ref|another git process|存在.*锁|锁文件/i.test(text)) return { title: t('misc.help.lockTitle'), steps: t('misc.help.lockSteps'), action: 'working' };
    if (/no space left|disk full|磁盘.*满|空间不足/i.test(text)) return { title: t('misc.help.diskTitle'), steps: t('misc.help.diskSteps'), action: 'working' };
    if (/(?:(?:unable|failed) to|cannot|could not) (?:create|open|write|unlink)|unable to unlink|insufficient permission.*(?:object|database)|read.only file system/i.test(text)) return { title: t('misc.help.localWriteTitle'), steps: t('misc.help.localWriteSteps'), action: 'working' };
    if (/publickey|permission denied|authentication|could not read username|repository not found|access denied|认证|权限/i.test(text)) return { title: t('misc.help.authTitle'), steps: t('misc.help.authSteps'), action: 'remotes' };
    if (/timed? out|resolve host(?:name)?|unable to access|connection (?:refused|reset|closed)|failed to connect|network is unreachable|remote end hung up|ssl certificate|网络|连接失败/i.test(text)) return { title: t('misc.help.networkTitle'), steps: t('misc.help.networkSteps'), action: 'remotes' };
    if (/预览后.*变化|编辑器准备期间.*变化|等待期间.*变化|获取期间.*变化|预览后项目仓库范围变化/i.test(text)) return { title: t('misc.help.staleTitle'), steps: '先保存需要保留的编辑，等待其他 Git 操作结束。点击“重新读取并预览”：新预览有新风险或仓库列表变了会弹框，核对当前仓库、分支和更新说明后再确认；没有新风险时按确认偏好直接更新（git config gitdesk.updateConfirm always 可改成每次确认）。如果再次中止，复制本次具体变化原因用于排查，不要 reset、clean 或反复执行旧计划。', action: 'repreview' };
    if (/变化|changed|overwritten|local changes|覆盖|本地改动/i.test(text)) return { title: t('misc.help.changedTitle'), steps: t('misc.help.changedSteps'), action: 'working' };
    if (/上游|远端分支|游离|多个.*分支/i.test(text)) return { title: t('misc.help.branchesTitle'), steps: t('misc.help.branchesSteps'), action: 'branches' };
    if (/LFS|filter|hook|钩子|过滤器/i.test(text)) return { title: t('misc.help.extensionTitle'), steps: t('misc.help.extensionSteps'), action: 'working' };
    return { title: t('misc.help.unknownTitle'), steps: t('misc.help.unknownSteps'), action: 'working' };
}
