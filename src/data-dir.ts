import os from 'os';
import path from 'path';

export const DATA_DIR_ENV = 'GIT_DESK_DATA_DIR';
const APP_NAME = 'cocos-git-desk';

export type DataRootSource = 'env' | 'platform';
export interface DataRoot { root: string; source: DataRootSource }
export interface DataRootOptions {
    env?: NodeJS.ProcessEnv;
    home?: string;
    platform?: NodeJS.Platform;
}

function expandHome(value: string, home: string): string {
    if (value === '~') return home;
    if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2));
    return value;
}

// 只接受绝对路径：Creator 的工作目录不固定，相对路径会落到不可预期的位置。
function absoluteFrom(name: string, value: string, home: string): string {
    const expanded = expandHome(value.trim(), home);
    if (!path.isAbsolute(expanded)) throw new Error(name + ' must be an absolute directory path');
    return path.resolve(expanded);
}

export function platformDataRoot(options: DataRootOptions = {}): string {
    const env = options.env ?? process.env, home = options.home ?? os.homedir(), platform = options.platform ?? process.platform;
    if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', APP_NAME);
    if (platform === 'win32') {
        const local = env.LOCALAPPDATA?.trim();
        return path.win32.join(local && path.win32.isAbsolute(local) ? local : path.win32.join(home, 'AppData', 'Local'), APP_NAME);
    }
    // XDG 规范：XDG_DATA_HOME 不是绝对路径时视为未设置。
    const xdg = env.XDG_DATA_HOME?.trim();
    return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.local', 'share'), APP_NAME);
}

export function resolveDataRoot(options: DataRootOptions = {}): DataRoot {
    const env = options.env ?? process.env, home = options.home ?? os.homedir();
    const override = env[DATA_DIR_ENV];
    if (override !== undefined && override.trim() !== '') return { root: absoluteFrom(DATA_DIR_ENV, override, home), source: 'env' };
    return { root: platformDataRoot({ ...options, env, home }), source: 'platform' };
}

export const dataPaths = {
    conflictBackups: (root: string) => path.join(root, 'debug', 'git-desk', 'conflict-backups'),
    replayTemp: (root: string) => path.join(root, 'tmp', 'git-desk'),
};
