import { createHash } from 'crypto';
import type { Action } from './types';

export const rebaseActions = ['beginRebase', 'continueRebase', 'abortRebase', 'stageRebaseBinary'] as const;
export const isRebaseAction = (action: Action) => (rebaseActions as readonly Action[]).includes(action);
export const REBASE_CHECK = 'git hook run --ignore-missing pre-commit && git diff --quiet --ignore-submodules=none && git diff --cached --quiet --ignore-submodules=none';
export const rebaseConfig = ['--no-replace-objects', '-c', 'rebase.instructionFormat=%s', '-c', 'rebase.abbreviateCommands=false', '-c', 'rebase.autoStash=false', '-c', 'rebase.updateRefs=false', '-c', 'rerere.enabled=false', '-c', 'rerere.autoupdate=false', '-c', 'submodule.recurse=false', '-c', 'merge.renames=false', '-c', 'merge.directoryRenames=false', '-c', 'merge.renormalize=false', '-c', 'merge.lfs.driver=false', '-c', 'filter.lfs.required=true', '-c', 'lfs.skipdownloaderrors=false'];
export const rebaseEnv = { GIT_EDITOR: ':', GIT_SEQUENCE_EDITOR: ':', GIT_REFLOG_ACTION: 'git-desk rebase', GIT_LFS_SKIP_SMUDGE: '0', GIT_LFS_SKIP_DOWNLOAD_ERRORS: '0' };
export const rebaseHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export interface RebaseSession {
    schema: 1;
    branch: string;
    head: string;
    target: string;
    base: string;
    upstream: string;
    backup: string;
    commits: string[];
    paths: string[];
    identity?: string;
}
export interface RebaseStatus {
    operation: string;
    owned: boolean;
    version?: string;
    branch?: string;
    originalHead?: string;
    upstream?: string;
    target?: string;
    backup?: string;
    head?: string;
    stoppedCommit?: string;
    conflicts?: string[];
    staged?: string[];
    unstaged?: string[];
    canContinue?: boolean;
    continueReason?: string;
    canAbort?: boolean;
    reason?: string;
}
