import type { ChildProcessWithoutNullStreams } from 'child_process';

export class FastForwardInterruptedError extends Error {}

// The caller starts this command in its own POSIX process group. A hook or an
// LFS filter can outlive Git and keep its stdio open after Git emits `exit`.
export function superviseFastForward(
    child: ChildProcessWithoutNullStreams,
    timeoutMs: number,
    report: (message: string) => void,
    { drainMs = 1000, graceMs = 2500, pollMs = 200, operation = '快进' } = {},
): { done: Promise<number | null>; interrupt: (reason: string) => void } {
    const groupId = child.pid;
    let interrupt!: (reason: string) => void;
    const done = new Promise<number | null>((resolve, reject) => {
        let settled = false, exited = false, escalated = false, reported = false;
        let reason: string | undefined;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        let escalationTimer: ReturnType<typeof setTimeout> | undefined;
        let pollTimer: ReturnType<typeof setTimeout> | undefined;
        const timeout = setTimeout(() => interrupt(`${operation}命令超时，正在停止本次操作的进程。`), timeoutMs);
        const finish = (code: number | null, error?: Error) => {
            if (settled) return;
            settled = true;
            for (const timer of [timeout, drainTimer, escalationTimer, pollTimer]) clearTimeout(timer);
            if (error) reject(error);
            else resolve(code);
        };
        const signalGroup = (signal: NodeJS.Signals | 0): 'absent' | 'present' | 'unknown' => {
            if (!groupId) return 'unknown';
            try { process.kill(-groupId, signal); return 'present'; }
            catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'absent' : 'unknown'; }
        };
        const checkStopped = () => {
            if (settled || !reason) return;
            clearTimeout(pollTimer);
            if (exited && signalGroup(0) === 'absent') {
                // A detached descendant can leak a descriptor, so don't require
                // Node's `close` after the owned process group has disappeared.
                child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
                finish(null, new FastForwardInterruptedError(reason));
                return;
            }
            if (escalated && !reported) {
                reported = true;
                report(`尚未确认${operation}进程组全部退出；暂不开放新的 Git 写入。`);
            }
            pollTimer = setTimeout(checkStopped, pollMs);
        };
        interrupt = value => {
            if (settled || reason) return;
            reason = value;
            report(value);
            clearTimeout(timeout);
            clearTimeout(drainTimer);
            signalGroup('SIGTERM');
            escalationTimer = setTimeout(() => {
                escalated = true;
                signalGroup('SIGKILL');
                checkStopped();
            }, graceMs);
            checkStopped();
        };
        child.once('error', error => {
            if (!groupId) finish(null, new Error('无法运行 Git：' + error.message));
            else interrupt(`${operation}进程异常：` + error.message);
        });
        child.once('exit', () => {
            exited = true;
            if (reason) checkStopped();
            else if (!settled) drainTimer = setTimeout(() => interrupt(`Git 已退出，但${operation}命令的输出管道未关闭，正在清理本次操作。`), drainMs);
        });
        child.once('close', code => {
            if (reason) { exited = true; checkStopped(); }
            else finish(code);
        });
    });
    return { done, interrupt };
}
