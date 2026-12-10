const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { GitDesk } = require('../dist/git');
const { mcpQuery } = require('../dist/mcp-bridge');

const work = path.resolve(__dirname, '../.test-work');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(work, 'rebase-no-global-config');
process.env.GIT_ALLOW_PROTOCOL = 'file';
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const tip = (repo, ref = 'HEAD') => git(repo, 'rev-parse', ref);
const resolve = async (desk, file) => {
    const view = (await desk.diff({ repo: '.', area: 'conflict', path: file })).conflict;
    assert.equal(view.resolution, 'content', view.blockedReason);
    await run(desk, await plan(desk, 'resolveConflict', { resolution: { path: file, version: view.version, mode: 'content' } }));
};

async function fixture(t, { conflict = false, binary = false, lfs = false, localLfs = false } = {}) {
    await fs.mkdir(work, { recursive: true });
    const base = await fs.mkdtemp(path.join(work, 'rebase-'));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const repo = path.join(base, 'repo'), hooks = path.join(base, 'hooks');
    await fs.mkdir(repo); await fs.mkdir(hooks);
    git(repo, 'init', '-b', 'dev');
    git(repo, 'config', 'user.name', 'Rebase Test'); git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'commit.gpgSign', 'false'); git(repo, 'config', 'core.hooksPath', hooks);
    const write = (name, value) => fs.writeFile(path.join(repo, name), value);
    const commit = (message) => { git(repo, 'add', '.'); git(repo, 'commit', '-m', message); return tip(repo); };
    await write('file.txt', 'base\n'); if (binary) await write('package.bin', Buffer.from([0, 1]));
    if (lfs) {
        git(repo, 'lfs', 'install', '--local', '--skip-repo');
        await write('.gitattributes', 'board.prefab filter=lfs diff=lfs merge=lfs -text\n');
        await write('board.prefab', 'original prefab payload\n');
    }
    const origin = commit('base');
    git(repo, 'switch', '-c', 'remote');
    await write('file.txt', 'upstream\n'); if (binary) await write('package.bin', Buffer.from([0, 2]));
    if (lfs) await write('board.prefab', 'upstream prefab payload\n');
    const target = commit('upstream');
    git(repo, 'update-ref', 'refs/remotes/origin/dev', target);
    git(repo, 'remote', 'add', 'origin', path.join(base, 'not-contacted'));
    git(repo, 'switch', 'dev'); git(repo, 'branch', '--set-upstream-to=origin/dev');
    await write(conflict ? 'file.txt' : 'local.txt', 'local one\n'); if (binary) await write('package.bin', Buffer.from([0, 3]));
    if (localLfs) await write('board.prefab', 'local prefab payload\n');
    const first = commit('local one');
    await write('second.txt', 'local two\n'); const head = commit('local two');
    const calls = { before: 0, after: 0, check: 0 };
    const createDesk = () => new GitDesk(repo, path.join(base, 'cache'), {
        async checkEditor() { calls.check++; },
        async beforeWorktreeChange() { calls.before++; },
        async afterWorktreeChange() { calls.after++; },
    });
    return { base, repo, hooks, origin, target, first, head, desk: createDesk(), createDesk, write, calls };
}

async function plan(desk, action, args) {
    const { repositories: [repo] } = await desk.snapshot(true);
    return desk.prepare({ repo: '.', version: repo.version, action, ...args });
}
async function run(desk, prepared, success = true) {
    desk.execute(prepared.token);
    for (let i = 0; desk.task().status === 'running'; i++) {
        if (i >= 1200) throw new Error('test task still running');
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    const result = desk.task();
    assert.equal(result.status, success ? 'success' : 'failed', result.log);
    return result;
}
const begin = (f) => plan(f.desk, 'beginRebase', { revision: f.target });
const step = async (desk, action, extra) => plan(desk, action, { rebaseVersion: (await desk.rebaseStatus('.')).version, ...extra });

// 和 src/git.ts 的分步 Rebase 前提一致：POSIX 且 Git 2.45+；不满足时跳过，不算失败。
const gitVersion = /(\d+)\.(\d+)/.exec(require('node:child_process').execFileSync('git', ['--version'], { encoding: 'utf8' }));
const supported = process.platform !== 'win32' && !!gitVersion && (+gitVersion[1] > 2 || +gitVersion[1] === 2 && +gitVersion[2] >= 45);
test('pinned divergent upstream replays both commits, runs checks, and never pushes', { skip: !supported }, async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.hooks, 'pre-commit'), `#!/bin/sh\necho checked >> '${path.join(f.base, 'checked')}'\n`, { mode: 0o755 });
    await run(f.desk, await begin(f));
    assert.equal(git(f.repo, 'log', '--format=%s', `${f.target}..HEAD`), 'local two\nlocal one');
    assert.notEqual(tip(f.repo), f.head);
    assert.equal(tip(f.repo, 'HEAD~2'), f.target);
    assert.equal(tip(f.repo, 'refs/remotes/origin/dev'), f.target);
    assert.equal((await fs.readFile(path.join(f.base, 'checked'), 'utf8')).trim().split('\n').length, 2);
    assert.equal(git(f.repo, 'for-each-ref', '--format=%(objectname)', 'refs/git-desk/backup'), f.head);
    assert.deepEqual([f.calls.before, f.calls.after], [1, 1]);
});

test('text and binary conflicts pause, require a new disk result, survive reload, and resume', { skip: !supported }, async t => {
    const f = await fixture(t, { conflict: true, binary: true });
    const result = await run(f.desk, await begin(f));
    assert.match(result.log, /已暂停/);
    const desk = f.createDesk(), state = await desk.rebaseStatus('.');
    assert.equal(state.owned, true, state.reason);
    assert.equal(state.stoppedCommit, f.first);
    assert.deepEqual(state.conflicts.sort(), ['file.txt', 'package.bin']);
    await assert.rejects(step(desk, 'continueRebase'), /未解决/);
    await assert.rejects(step(desk, 'stageRebaseBinary', { paths: ['package.bin'] }), /等于原冲突一侧/);
    await f.write('file.txt', 'merged text\n'); await resolve(desk, 'file.txt');
    await f.write('package.bin', Buffer.from([0, 4]));
    const stale = await step(desk, 'stageRebaseBinary', { paths: ['package.bin'] });
    await f.write('package.bin', Buffer.from([0, 5]));
    await run(desk, stale, false);
    await run(desk, await step(desk, 'stageRebaseBinary', { paths: ['package.bin'] }));
    await run(desk, await step(desk, 'continueRebase'));
    assert.equal((await desk.rebaseStatus('.')).operation, '');
    assert.deepEqual(await fs.readFile(path.join(f.repo, 'package.bin')), Buffer.from([0, 5]));
    assert.equal(git(f.repo, 'log', '--format=%s', `${f.target}..HEAD`), 'local two\nlocal one');
});

test('abort restores the original branch; an out-of-scope edit prevents abort', { skip: !supported }, async t => {
    const f = await fixture(t, { conflict: true });
    await run(f.desk, await begin(f));
    const pending = await step(f.desk, 'abortRebase');
    await f.write('unrelated.txt', 'leave me');
    await run(f.desk, pending, false);
    assert.match((await f.desk.rebaseStatus('.')).reason, /范围外/);
    await fs.unlink(path.join(f.repo, 'unrelated.txt'));
    await run(f.desk, await step(f.desk, 'abortRebase'));
    assert.equal(tip(f.repo), f.head);
    assert.equal(git(f.repo, 'status', '--porcelain'), '');
});

test('refuses an external rebase and refuses dirty or stale start plans', { skip: !supported }, async t => {
    const f = await fixture(t, { conflict: true });
    await assert.rejects(plan(f.desk, 'beginRebase', { revision: f.origin }), /当前远端跟踪/);
    const pending = await begin(f);
    await f.write('local-draft.txt', 'draft');
    await assert.rejects(begin(f), /本地改动/);
    await run(f.desk, pending, false);
    await fs.unlink(path.join(f.repo, 'local-draft.txt'));
    assert.throws(() => git(f.repo, 'rebase', f.target));
    const status = await f.desk.rebaseStatus('.');
    assert.equal(status.operation, 'rebase-merge');
    assert.equal(status.owned, false);
});

test('failed check pauses the sequence with the original branch still pinned', { skip: !supported }, async t => {
    const f = await fixture(t);
    const hook = path.join(f.hooks, 'pre-commit');
    await fs.writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const result = await run(f.desk, await begin(f));
    assert.match(result.log, /校验步骤未通过/);
    assert.equal(tip(f.repo, 'refs/heads/dev'), f.head);
    assert.equal((await f.desk.rebaseStatus('.')).canContinue, true);
    await fs.writeFile(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await run(f.desk, await step(f.desk, 'continueRebase'));
    assert.equal(tip(f.repo, 'HEAD~2'), f.target);
});

test('rebaseStatus is routed by the read-only MCP bridge without allowing write operations', () => {
    assert.equal(mcpQuery('git_desk_query', { op: 'rebaseStatus' }).query.op, 'rebaseStatus');
    assert.throws(() => mcpQuery('git_desk_query', { op: 'continueRebase' }), /只读/);
});

const lfsAvailable = (() => { try { return /^git-lfs\//.test(git(__dirname, 'lfs', 'version')); } catch { return false; } })();

test('upstream-only cached LFS change survives a paused text rebase as hydrated content', { skip: !supported || !lfsAvailable }, async t => {
    const f = await fixture(t, { lfs: true, conflict: true });
    await run(f.desk, await begin(f));
    const status = await f.desk.rebaseStatus('.');
    assert.equal(status.owned, true, status.reason);
    assert.deepEqual(status.conflicts, ['file.txt']);
    assert.equal(await fs.readFile(path.join(f.repo, 'board.prefab'), 'utf8'), 'upstream prefab payload\n');
    await f.write('file.txt', 'upstream and local\n');
    await resolve(f.desk, 'file.txt');
    await run(f.desk, await step(f.desk, 'continueRebase'));
    assert.equal(git(f.repo, 'show', 'HEAD:board.prefab'), git(f.repo, 'show', `${f.target}:board.prefab`));
    assert.equal(git(f.repo, 'status', '--porcelain'), '');
});

test('rebase refuses missing LFS objects and any local LFS edit before writing', { skip: !supported || !lfsAvailable }, async t => {
    const missing = await fixture(t, { lfs: true });
    const oid = /oid sha256:([a-f0-9]{64})/.exec(git(missing.repo, 'show', `${missing.target}:board.prefab`))[1];
    await fs.rm(path.join(missing.repo, '.git', 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid));
    await assert.rejects(begin(missing), /本地 LFS 对象/);
    assert.equal(tip(missing.repo), missing.head);
    const overlap = await fixture(t, { lfs: true, localLfs: true });
    await assert.rejects(begin(overlap), /本地修改的 LFS 文件/);
    assert.equal(tip(overlap.repo), overlap.head);
});
