import { execFile } from 'child_process';

export interface PythonCommand { command: string; args: string[]; }
type Probe = (command: string, args: string[]) => Promise<string>;

// 项目更新脚本要 Python 3.9+。Windows 上直接调 python 可能命中应用商店的占位程序（不报“找不到”，而是打印安装提示后退出），
// 所以按 py -3、python3、python 的顺序逐个试，并实际运行一次确认版本；macOS／Linux 试 python3、python。
// COCOS_GIT_DESK_PYTHON 指定时只用它（同样校验版本）。结果按进程缓存，失败不缓存，装好 Python 后不用重启 Creator。
export function pythonCandidates(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): PythonCommand[] {
    if (env.COCOS_GIT_DESK_PYTHON) return [{ command: env.COCOS_GIT_DESK_PYTHON, args: [] }];
    return platform === 'win32'
        ? [{ command: 'py', args: ['-3'] }, { command: 'python3', args: [] }, { command: 'python', args: [] }]
        : [{ command: 'python3', args: [] }, { command: 'python', args: [] }];
}
const VERSION_CHECK = 'import sys; print("GITDESK-PY %d.%d" % sys.version_info[:2])';
const defaultProbe: Probe = (command, args) => new Promise((resolve, reject) => {
    execFile(command, [...args, '-I', '-c', VERSION_CHECK], { timeout: 15000, windowsHide: true, encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve(stdout));
});
export interface PythonNeed { minor: number; purpose: string; }
const cached = new Map<number, PythonCommand>();
export async function findPython(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, probe: Probe = defaultProbe, useCache = true,
    need: PythonNeed = { minor: 9, purpose: '项目更新' }): Promise<PythonCommand> {
    const hit = useCache ? cached.get(need.minor) : undefined;
    if (hit) return hit;
    const tried: string[] = [];
    for (const candidate of pythonCandidates(platform, env)) {
        const name = [candidate.command, ...candidate.args].join(' ');
        try {
            const match = /GITDESK-PY (\d+)\.(\d+)/.exec(await probe(candidate.command, candidate.args));
            if (!match) { tried.push(`${name}（没有输出版本，可能是应用商店占位程序）`); continue; }
            const [major, minor] = [Number(match[1]), Number(match[2])];
            if (major < 3 || (major === 3 && minor < need.minor)) { tried.push(`${name}（版本 ${major}.${minor}）`); continue; }
            if (useCache) cached.set(need.minor, candidate);
            return candidate;
        } catch (error) {
            tried.push(`${name}（${(error as NodeJS.ErrnoException).code === 'ENOENT' ? '找不到' : '运行失败'}）`);
        }
    }
    throw new Error(`${need.purpose}需要 Python 3.${need.minor}+，试过：${tried.join('、')}。请安装 Python 3.${need.minor} 或更高版本${platform === 'win32' ? '（python.org 安装包会带 py 启动器）' : ''}，或用环境变量 COCOS_GIT_DESK_PYTHON 指定解释器路径。`);
}
