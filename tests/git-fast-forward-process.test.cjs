const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { superviseFastForward, FastForwardInterruptedError } = require('../dist/git-fast-forward-process');

const posix = { skip: process.platform === 'win32', timeout: 8000 };
const start = script => spawn(process.execPath, ['-e', script], { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });

function kill(pid) {
    if (!pid) return;
    try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}

test('普通快进完整排空输出，不中断进程', posix, async t => {
    const child = start('process.stdout.write("output"); process.stderr.write("warning");');
    t.after(() => kill(-child.pid));
    let output = '', errors = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { errors += data; });
    const reports = [];
    const operation = superviseFastForward(child, 4000, value => reports.push(value));
    child.stdin.end();
    assert.equal(await operation.done, 0);
    assert.equal(output, 'output');
    assert.equal(errors, 'warning');
    assert.deepEqual(reports, []);
});

test('Git 已退出但分离进程占用旧管道，确认原进程组结束后不再等待管道', posix, async t => {
    let output = '';
    const child = start(`
        const { spawn } = require('node:child_process');
        const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'],
            { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
        console.log(holder.pid);
        holder.unref();
    `);
    t.after(() => { kill(-child.pid); kill(Number(output.trim())); });
    child.stdout.on('data', data => { output += data; });
    child.stderr.resume();
    const operation = superviseFastForward(child, 5000, () => {}, { drainMs: 75 });
    child.stdin.end();
    await assert.rejects(operation.done, error => error instanceof FastForwardInterruptedError && /输出管道未关闭/.test(error.message));
    assert.equal(child.exitCode, 0);
    assert.throws(() => process.kill(-child.pid, 0), { code: 'ESRCH' });
    assert.doesNotThrow(() => process.kill(Number(output.trim()), 0), '不应终止独立的进程组');
});

test('超时不提前放行，TERM 无效后等待 KILL 和退出确认', posix, async t => {
    const child = start('process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);');
    t.after(() => kill(-child.pid));
    child.stderr.resume();
    await once(child.stdout, 'data');
    const closed = once(child, 'close');
    let directExit = false;
    child.once('exit', () => { directExit = true; });
    const operation = superviseFastForward(child, 75, () => {}, { graceMs: 100, pollMs: 20 });
    child.stdin.end();
    await assert.rejects(operation.done, /快进命令超时/);
    assert.equal(directExit, true);
    assert.deepEqual(await closed, [null, 'SIGKILL']);
    assert.throws(() => process.kill(-child.pid, 0), { code: 'ESRCH' });
});

test('超时信号发给整个快进进程组，退出前回收同组后代', posix, async t => {
    const child = start(`
        const { spawn } = require('node:child_process');
        process.on('SIGTERM', () => {});
        const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
        holder.once('spawn', () => console.log(holder.pid));
        holder.once('exit', (_, signal) => process.exit(signal === 'SIGTERM' ? 0 : 9));
    `);
    t.after(() => kill(-child.pid));
    child.stderr.resume();
    const [pid] = await once(child.stdout, 'data');
    const operation = superviseFastForward(child, 75, () => {}, { graceMs: 1000, pollMs: 20 });
    child.stdin.end();
    await assert.rejects(operation.done, /快进命令超时/);
    assert.equal(child.exitCode, 0, 'Git 模拟进程收到同组后代的退出通知并正常结束');
    assert.throws(() => process.kill(Number(String(pid).trim()), 0), { code: 'ESRCH' });
});
