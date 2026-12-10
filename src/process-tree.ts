import { spawn } from 'child_process';

interface Killable { pid?: number; kill(signal?: NodeJS.Signals): boolean; }
type Spawner = (command: string, args: string[], options: { windowsHide: boolean; stdio: 'ignore' }) => { on(event: 'error', listener: (error: Error) => void): unknown; unref?(): void };

// 超时或出错时结束子进程连同它启动的进程。Windows 上 child.kill() 只结束 git.exe 本身，
// git-remote-https、git-lfs、过滤程序等子进程会留下来继续占着 index.lock，所以用 taskkill /T /F 结束整棵进程树；
// taskkill 起不来时退回 child.kill()。其他系统沿用原来的信号（先 SIGTERM，调用方稍后再 SIGKILL）。
export function killTree(child: Killable, signal: NodeJS.Signals = 'SIGTERM', platform: NodeJS.Platform = process.platform, run: Spawner = spawn as unknown as Spawner): void {
    if (platform === 'win32' && child.pid) {
        try {
            const killer = run('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            killer.on('error', () => { child.kill(); });
            killer.unref?.();
            return;
        } catch { /* 退回下面的 child.kill() */ }
        child.kill();
        return;
    }
    child.kill(signal);
}
