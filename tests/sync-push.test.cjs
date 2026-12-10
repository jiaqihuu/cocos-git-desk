const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { GitDesk } = require('../dist/git');

const work = path.join(require('node:os').homedir(), 'Codex', 'tmp', 'git-desk-tests');
process.env.GIT_ALLOW_PROTOCOL = 'file';
process.env.GIT_CONFIG_NOSYSTEM = '1';
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['pipe', 'pipe', 'pipe'] }).trimEnd();
const identity = (dir, name, email) => { git(dir, 'config', 'user.name', name); git(dir, 'config', 'user.email', email); git(dir, 'config', 'commit.gpgSign', 'false'); git(dir, 'config', 'core.hooksPath', path.join(dir, '.no-hooks')); };

// Project with an upstream on a bare remote plus a peer clone that publishes "incoming" commits.
// Every Git call of GitDesk goes through a logging wrapper so tests can see whether a fetch ran.
async function fixture(t) {
    await fs.mkdir(work, { recursive: true });
    const base = await fs.mkdtemp(path.join(work, 'sync-'));
    const repo = path.join(base, 'project'), remote = path.join(base, 'remote.git'), peer = path.join(base, 'peer'), log = path.join(base, 'git.log');
    await fs.mkdir(repo); git(repo, 'init', '-b', 'dev'); identity(repo, 'Git Desk Test', 'git-desk@example.invalid');
    await fs.writeFile(path.join(repo, 'file.txt'), 'first\n'); await fs.writeFile(path.join(repo, 'shared.txt'), 'shared\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'initial');
    git(base, 'init', '--bare', '-b', 'dev', remote); git(repo, 'remote', 'add', 'origin', remote); git(repo, 'push', '-u', 'origin', 'dev');
    git(base, 'clone', '-b', 'dev', remote, peer); identity(peer, 'Peer', 'peer@example.invalid');
    const wrapper = path.join(base, 'git-wrapper.sh');
    await fs.writeFile(wrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec git "$@"\n`, { mode: 0o755 });
    const previous = process.env.COCOS_GIT_DESK_GIT; process.env.COCOS_GIT_DESK_GIT = wrapper;
    const calls = { editor: 0, before: 0, after: 0, failBefore: false, failAfter: false, probes: [] };
    const desk = new GitDesk(repo, path.join(base, 'cache'), {
        async checkEditor() { calls.editor++; },
        async beforeWorktreeChange() { calls.before++; if (calls.failBefore) throw new Error('asset-db busy'); },
        async afterWorktreeChange() { calls.after++; if (calls.failAfter) throw new Error('refresh failed'); },
        remoteProbe(active) { calls.probes.push(active); },
    });
    t.after(async () => { if (previous === undefined) delete process.env.COCOS_GIT_DESK_GIT; else process.env.COCOS_GIT_DESK_GIT = previous; await fs.rm(base, { recursive: true, force: true }); });
    const commit = async (dir, name, content, subject, ...extra) => { await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true }); await fs.writeFile(path.join(dir, name), content); git(dir, 'add', '--', name); git(dir, 'commit', '-m', subject, ...extra); return git(dir, 'rev-parse', 'HEAD'); };
    const gitLog = async () => (await fs.readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean);
    return { base, repo, remote, peer, desk, calls, commit, gitLog, clearLog: () => fs.rm(log, { force: true }) };
}
async function plan(desk, args = {}, id = '.') {
    const s = await desk.snapshot(true), repo = s.repositories.find(r => r.id === id);
    return desk.prepare({ repo: id, version: repo.version, action: 'syncPush', ...args });
}
async function finish(desk, p) {
    desk.execute(p.token);
    const start = Date.now();
    while (desk.task().status === 'running') {
        if (Date.now() - start > 30000) throw new Error('task test timeout');
        await new Promise(resolve => setTimeout(resolve, 15));
    }
    return desk.task();
}
const backups = repo => git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/git-desk/backup/');

test('syncPush is a supported action', () => {
    assert.ok(new GitDesk(work, path.join(work, 'cache'), { async checkEditor() {}, async beforeWorktreeChange() {}, async afterWorktreeChange() {} }).supportedActions().includes('syncPush'));
});

test('matching remote HEAD never creates an empty sync-push confirmation or changes local edits', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'my draft\n');
    git(f.repo, 'add', 'file.txt');
    const before = git(f.repo, 'status', '--porcelain=v1'), head = git(f.repo, 'rev-parse', 'HEAD');
    await f.clearLog();
    await assert.rejects(plan(f.desk), /已是最新.*无需同步或推送/);
    const calls = await f.gitLog();
    assert.ok(calls.some(line => / ls-remote /.test(line)));
    assert.ok(!calls.some(line => / (push|fetch|stash|reset) /.test(line)), calls.join('\n'));
    assert.equal(git(f.repo, 'status', '--porcelain=v1'), before);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
    assert.equal(backups(f.repo), '');
});

test('remote catching up after the cached snapshot also prevents an empty push plan', async t => {
    const f = await fixture(t);
    const head = await f.commit(f.repo, 'local.txt', 'local\n', 'already delivered');
    git(f.repo, 'push');
    git(f.repo, 'update-ref', 'refs/remotes/origin/dev', git(f.repo, 'rev-parse', 'HEAD~'));
    await assert.rejects(plan(f.desk), /已是最新.*无需同步或推送/);
    assert.equal(git(f.repo, 'rev-parse', 'origin/dev'), head);
    assert.equal(backups(f.repo), '');
});

test('nothing incoming: plain push without fetching when ls-remote matches', async t => {
    const f = await fixture(t);
    const head = await f.commit(f.repo, 'local.txt', 'local\n', 'local work');
    await f.clearLog();
    const p = await plan(f.desk);
    assert.equal(p.title, '推送当前分支');
    assert.match(p.description, /未执行获取/);
    assert.deepEqual(p.paths, []);
    const calls = await f.gitLog();
    assert.ok(calls.some(line => / ls-remote /.test(line)));
    assert.ok(!calls.some(line => / fetch /.test(line)), calls.join('\n'));
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.equal(task.editorFree, true, 'with nothing incoming it only pushes, so editing in Creator can go on');
    assert.equal(git(f.remote, 'rev-parse', 'dev'), head);
    assert.ok(!(await f.gitLog()).some(line => / fetch /.test(line)));
    assert.equal(backups(f.repo), '');
});

test('incoming non-overlapping commits are replayed linearly, preserving metadata and unrelated local edits', async t => {
    const f = await fixture(t);
    const incoming = await f.commit(f.peer, 'assets/peer.txt', 'peer\n', 'peer work'); git(f.peer, 'push');
    const first = await f.commit(f.repo, 'local.txt', 'one\n', 'local one', '--author=Alice <alice@example.invalid>', '--date=2020-01-02T03:04:05+0800');
    const second = await f.commit(f.repo, 'dir/two.txt', 'two\n', 'local two\n\nbody line', '--author=Bob <bob@example.invalid>', '--date=2021-05-06T07:08:09-0300');
    const metadata = rev => git(f.repo, 'log', '-1', '--format=%an|%ae|%ad|%B', '--date=raw', rev);
    const expected = [metadata(second), metadata(first)];
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'dirty\n'); await fs.writeFile(path.join(f.repo, 'scratch.txt'), 'untracked\n');
    git(f.repo, 'add', 'shared.txt'); await fs.writeFile(path.join(f.repo, 'shared.txt'), 'staged later edit\n'); git(f.repo, 'add', 'shared.txt');
    await fs.writeFile(path.join(f.repo, 'planned.txt'), 'intent\n'); git(f.repo, 'add', '--intent-to-add', 'planned.txt');
    await f.clearLog();
    const p = await plan(f.desk);
    assert.equal(p.title, '同步后推送当前分支');
    // Fetched into a private ref, checked, then the tracking ref alone is moved.
    const fetchLog = await f.gitLog();
    assert.ok(fetchLog.some(line => / fetch /.test(line) && line.includes('+refs/heads/dev:refs/git-desk/sync-fetch/')), fetchLog.join('\n'));
    assert.ok(fetchLog.some(line => /update-ref .*refs\/remotes\/origin\/dev/.test(line)));
    assert.equal(git(f.repo, 'rev-parse', 'origin/dev'), incoming);
    assert.deepEqual(p.paths, ['assets/peer.txt']);
    assert.match(p.description, /已获取/); assert.match(p.description, /local one/); assert.match(p.description, /peer work（Peer）/);
    assert.match(p.description, new RegExp(second)); assert.match(p.description, new RegExp(incoming));
    assert.ok(p.warnings.some(w => /SHA 会改变/.test(w)) && p.warnings.some(w => /备份引用/.test(w)));
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.match(task.log, /重放 2\/2/); assert.match(task.log, /推送完成/);
    const head = git(f.repo, 'rev-parse', 'HEAD');
    assert.equal(git(f.remote, 'rev-parse', 'dev'), head);
    assert.equal(git(f.repo, 'rev-list', '--merges', 'HEAD'), '');
    assert.equal(git(f.repo, 'log', '--format=%s', 'HEAD'), 'local two\nlocal one\npeer work\ninitial');
    assert.equal(git(f.repo, 'rev-parse', 'HEAD~2'), incoming);
    assert.deepEqual([metadata('HEAD'), metadata('HEAD~1')], expected);
    assert.equal(git(f.repo, 'log', '-1', '--format=%cn', 'HEAD'), 'Git Desk Test');
    assert.equal(await fs.readFile(path.join(f.repo, 'assets/peer.txt'), 'utf8'), 'peer\n');
    assert.equal(await fs.readFile(path.join(f.repo, 'file.txt'), 'utf8'), 'dirty\n');
    assert.equal(await fs.readFile(path.join(f.repo, 'scratch.txt'), 'utf8'), 'untracked\n');
    assert.equal(git(f.repo, 'diff', '--cached', '--name-only'), 'shared.txt');
    assert.match(git(f.repo, 'status', '--porcelain', '--', 'planned.txt'), /^ A planned\.txt$/);
    assert.match(backups(f.repo), new RegExp(`^refs/git-desk/backup/dev-\\d{14}-[0-9a-f]{6} ${second}$`));
    // The preview's network probe was reported busy while it ran, and the fetch left FETCH_HEAD to pull.
    assert.deepEqual(f.calls.probes, [true, false]);
    await assert.rejects(fs.stat(path.join(f.repo, '.git/FETCH_HEAD')));
    // Incoming assets/ files: the reset runs inside the same pause/refresh/soft-reload window as pull.
    assert.deepEqual([f.calls.before, f.calls.after], [1, 1]);
    assert.ok(f.calls.editor >= 2);
    assert.equal(git(f.repo, 'for-each-ref', 'refs/git-desk/sync-fetch/'), '');
});

test('Creator asset protection: a failed pause moves nothing, a failed refresh still pushes and is reported', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'assets/peer.prefab', '{}\n', 'peer prefab'); git(f.peer, 'push');
    const head = await f.commit(f.repo, 'local.txt', 'l\n', 'local work');
    f.calls.failBefore = true;
    let task = await finish(f.desk, await plan(f.desk));
    assert.equal(task.status, 'failed');
    assert.match(task.log, /asset-db busy\n本地分支、暂存区和工作区均未改动/);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
    assert.equal(backups(f.repo), '');
    assert.equal(f.calls.after, 0);
    f.calls.failBefore = false; f.calls.failAfter = true;
    task = await finish(f.desk, await plan(f.desk));
    assert.equal(task.status, 'failed');
    assert.match(task.log, /推送完成.*\n[\s\S]*推送已完成，但 Creator 资源刷新失败/);
    assert.equal(git(f.remote, 'rev-parse', 'dev'), git(f.repo, 'rev-parse', 'HEAD'));
    assert.equal(git(f.repo, 'log', '--format=%s', 'HEAD'), 'local work\npeer prefab\ninitial');
});

test('the same file changed locally and incoming is refused', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'file.txt', 'peer\n', 'peer edit'); git(f.peer, 'push');
    const head = await f.commit(f.repo, 'file.txt', 'local\n', 'local edit');
    await assert.rejects(plan(f.desk), /相同文件：file\.txt[\s\S]*线性同步/);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
});

test('renames count on both sides of the overlap check', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'shared.txt', 'peer\n', 'peer edit'); git(f.peer, 'push');
    git(f.repo, 'mv', 'shared.txt', 'moved.txt'); git(f.repo, 'commit', '-m', 'rename');
    await assert.rejects(plan(f.desk), /相同文件：shared\.txt/);
});

test('a force-pushed remote is refused and the refused preview leaves the tracking ref alone', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'peer.txt', 'a\n', 'published'); git(f.peer, 'push');
    git(f.repo, 'fetch', 'origin');
    const known = git(f.repo, 'rev-parse', 'origin/dev');
    git(f.peer, 'reset', '--hard', 'HEAD~1'); await f.commit(f.peer, 'other.txt', 'b\n', 'rewritten'); git(f.peer, 'push', '--force');
    await f.commit(f.repo, 'local.txt', 'local\n', 'local');
    await assert.rejects(plan(f.desk), /历史已被改写/);
    assert.equal(git(f.repo, 'rev-parse', 'origin/dev'), known);
    assert.equal(git(f.repo, 'for-each-ref', 'refs/git-desk/'), '');
});

test('commits a force-push removed are never replayed, however the tracking ref was fetched', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'secret.txt', 'leaked\n', 'accidental secret'); git(f.peer, 'push');
    git(f.repo, 'pull', '--ff-only');
    git(f.peer, 'reset', '--hard', 'HEAD~1'); await f.commit(f.peer, 'peer.txt', 'p\n', 'peer after rewrite'); git(f.peer, 'push', '--force');
    const remoteTip = git(f.remote, 'rev-parse', 'dev');
    await f.commit(f.repo, 'local.txt', 'l\n', 'local work');
    // Clicking 推送 twice: the second preview must not pass just because the first one fetched.
    await assert.rejects(plan(f.desk), /历史已被改写/);
    await assert.rejects(plan(f.desk), /历史已被改写/);
    // A plain fetch (panel 获取, IDE, CLI) moves the tracking ref; its reflog still shows the dropped commit.
    git(f.repo, 'fetch', 'origin');
    await assert.rejects(plan(f.desk), /曾在远端分支 origin\/dev 上、现已不在/);
    assert.equal(git(f.remote, 'rev-parse', 'dev'), remoteTip);
    assert.equal(backups(f.repo), '');
});

test('without a tracking-ref reflog, commits by someone else are flagged in the plan', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'secret.txt', 'leaked\n', 'accidental secret'); git(f.peer, 'push');
    git(f.repo, 'pull', '--ff-only');
    git(f.peer, 'reset', '--hard', 'HEAD~1'); await f.commit(f.peer, 'peer.txt', 'p\n', 'peer after rewrite'); git(f.peer, 'push', '--force');
    await f.commit(f.repo, 'local.txt', 'l\n', 'local work');
    git(f.repo, 'fetch', 'origin');
    await fs.rm(path.join(f.repo, '.git/logs/refs/remotes/origin/dev'), { force: true });
    const p = await plan(f.desk);
    assert.ok(p.warnings.some(w => /1 个提交的提交者不是当前身份.*peer@example\.invalid/.test(w)), p.warnings.join('\n'));
});

test('a rewound remote is refused even when nothing is incoming', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'secret.txt', 'leaked\n', 'accidental secret'); git(f.peer, 'push');
    git(f.repo, 'pull', '--ff-only');
    git(f.peer, 'reset', '--hard', 'HEAD~1'); git(f.peer, 'push', '--force');
    await f.commit(f.repo, 'local.txt', 'l\n', 'local work');
    git(f.repo, 'fetch', 'origin');
    await assert.rejects(plan(f.desk), /曾在远端分支/);
    assert.equal(git(f.remote, 'log', '--format=%s', 'dev'), 'initial');
});

test('uncommitted (staged) edits on an incoming path are listed, stashed around the move and restored before the push', async t => {
    const f = await fixture(t);
    await f.commit(f.repo, 'big.txt', 'a\nb\nc\nd\ne\nf\n', 'add big'); git(f.repo, 'push'); git(f.peer, 'pull', '--ff-only');
    const incoming = await f.commit(f.peer, 'big.txt', 'A\nb\nc\nd\ne\nf\n', 'peer edit'); git(f.peer, 'push');
    await f.commit(f.repo, 'local.txt', 'local\n', 'local');
    await fs.writeFile(path.join(f.repo, 'big.txt'), 'a\nb\nc\nd\ne\nF\n'); git(f.repo, 'add', 'big.txt');
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'unrelated\n');
    const p = await plan(f.desk);
    assert.equal(p.title, '同步后推送当前分支');
    assert.ok(p.warnings.some(w => /临时保存到 Stash.*恢复.*big\.txt/.test(w)), p.warnings.join('\n'));
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.match(task.log, /已临时保存并恢复 1 个本地改动文件/);
    assert.equal(git(f.remote, 'rev-parse', 'dev~1'), incoming);
    assert.equal(await fs.readFile(path.join(f.repo, 'big.txt'), 'utf8'), 'A\nb\nc\nd\ne\nF\n');
    assert.equal(git(f.repo, 'status', '--porcelain'), 'M  big.txt\n M file.txt');
    assert.equal(git(f.repo, 'stash', 'list'), '');
});

test('a conflicting restore keeps the stash and the conflict, moves the branch with a backup and does not push', async t => {
    const f = await fixture(t);
    const incoming = await f.commit(f.peer, 'file.txt', 'peer\n', 'peer edit'); git(f.peer, 'push');
    const head = await f.commit(f.repo, 'local.txt', 'local\n', 'local');
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'dirty\n');
    const task = await finish(f.desk, await plan(f.desk));
    assert.equal(task.status, 'failed');
    assert.match(task.log, /恢复临时保存的本地改动时有冲突：file\.txt[\s\S]*临时 Stash [0-9a-f]{40} 已保留[\s\S]*未推送/);
    assert.equal(git(f.remote, 'rev-parse', 'dev'), incoming);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD~1'), incoming);
    assert.match(backups(f.repo), new RegExp(`refs/git-desk/backup/dev-\\S+ ${head}`));
    assert.match(git(f.repo, 'stash', 'list'), /Git Desk 临时保存（同步前）dev /);
    assert.match(git(f.repo, 'ls-files', '--unmerged'), /\tfile\.txt$/m);
});

test('pull: untracked copies of files the remote adds give way; a differing .meta is backed up, other files still refuse', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'gen/api.ts', 'export {}\n', 'add generated'); await f.commit(f.peer, 'gen/api.ts.meta', '{"uuid":"upstream"}\n', 'add meta'); git(f.peer, 'push');
    await fs.mkdir(path.join(f.repo, 'gen'));
    await fs.writeFile(path.join(f.repo, 'gen/api.ts'), 'export const mine = 1\n'); await fs.writeFile(path.join(f.repo, 'gen/api.ts.meta'), '{"uuid":"local"}\n');
    const pull = async () => { const s = await f.desk.snapshot(true), repo = s.repositories.find(r => r.id === '.'); return f.desk.prepare({ repo: '.', version: repo.version, action: 'pull' }); };
    // The tracking ref is refreshed while executing, so the first attempt is refused there, before anything moves.
    const head = git(f.repo, 'rev-parse', 'HEAD'), refused = await finish(f.desk, await pull());
    assert.equal(refused.status, 'failed'); assert.match(refused.log, /本地改动与本次操作要改的文件重叠：gen\/api\.ts/); assert.match(refused.log, /需要核对：gen\/api\.ts\n/);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
    assert.equal(await fs.readFile(path.join(f.repo, 'gen/api.ts.meta'), 'utf8'), '{"uuid":"local"}\n');
    await fs.writeFile(path.join(f.repo, 'gen/api.ts'), 'export {}\n');
    const p = await pull();
    assert.match(p.warnings.join('\n'), /远端新增的 2 个文件在本地已有未跟踪副本：1 个字节相同.*1 个不同/);
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), git(f.peer, 'rev-parse', 'HEAD'));
    assert.equal(await fs.readFile(path.join(f.repo, 'gen/api.ts.meta'), 'utf8'), '{"uuid":"upstream"}\n');
    assert.equal(git(f.repo, 'status', '--porcelain'), '');
    const aside = path.join(f.repo, '.git/git-desk/set-aside'), [folder] = await fs.readdir(aside);
    assert.equal(await fs.readFile(path.join(aside, folder, 'gen/api.ts.meta'), 'utf8'), '{"uuid":"local"}\n');
});

test('pull while the local branch is ahead never moves untracked files the remote still has', async t => {
    const f = await fixture(t);
    // Locally untracked again (git rm --cached), still present on disk; the remote keeps the file, so a diff to it "adds" it.
    git(f.repo, 'rm', '--cached', '-q', 'shared.txt'); git(f.repo, 'commit', '-m', 'stop tracking shared');
    await fs.writeFile(path.join(f.repo, 'shared.txt.meta'), '{"uuid":"local"}\n');
    const s = await f.desk.snapshot(true), repo = s.repositories.find(r => r.id === '.');
    let task;
    try { task = await finish(f.desk, await f.desk.prepare({ repo: '.', version: repo.version, action: 'pull' })); } catch { /* a refusal is fine too */ }
    assert.equal(await fs.readFile(path.join(f.repo, 'shared.txt'), 'utf8'), 'shared\n', task && task.log);
    assert.equal(await fs.readFile(path.join(f.repo, 'shared.txt.meta'), 'utf8'), '{"uuid":"local"}\n');
    assert.deepEqual(await fs.readdir(path.join(f.repo, '.git/git-desk/set-aside')).catch(() => []), []);
});

test('an ignored local file where the remote adds a file is refused and kept', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.repo, '.gitignore'), 'local.cfg\n'); git(f.repo, 'add', '.gitignore'); git(f.repo, 'commit', '-m', 'ignore'); git(f.repo, 'push');
    git(f.peer, 'pull', '--ff-only');
    await fs.writeFile(path.join(f.peer, 'local.cfg'), 'TEAM DEFAULT\n'); git(f.peer, 'add', '-f', 'local.cfg'); git(f.peer, 'commit', '-m', 'add cfg'); git(f.peer, 'push');
    await f.commit(f.repo, 'local.txt', 'l\n', 'local work');
    await fs.writeFile(path.join(f.repo, 'local.cfg'), 'MY PRIVATE SETTINGS\n');
    await assert.rejects(plan(f.desk), /本地磁盘上已有内容不同的同名文件或目录.*local\.cfg/);
    assert.equal(await fs.readFile(path.join(f.repo, 'local.cfg'), 'utf8'), 'MY PRIVATE SETTINGS\n');
});

test('paths that differ only in case count as the same file', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'Readme.txt', 'PEER\n', 'peer readme'); git(f.peer, 'push');
    await f.commit(f.repo, 'README.txt', 'LOCAL\n', 'local readme');
    await assert.rejects(plan(f.desk), /相同文件：Readme\.txt（路径不区分大小写比较/);
    await f.commit(f.peer, 'Docs/a.txt', 'a\n', 'peer docs'); git(f.peer, 'push');
    git(f.repo, 'reset', '--hard', 'HEAD~1'); await f.commit(f.repo, 'docs/b.txt', 'b\n', 'local docs');
    await assert.rejects(plan(f.desk), /相同文件：Docs\/a\.txt/);
});

test('a deleted remote branch points the panel at 获取 before pushing again', async t => {
    const f = await fixture(t);
    await f.commit(f.repo, 'local.txt', 'l\n', 'local work');
    git(f.remote, 'update-ref', '-d', 'refs/heads/dev');
    await assert.rejects(plan(f.desk), /先点击“获取”清理已删除的远端分支/);
});

test('a clean local merge is dropped and its commits replayed; a merge with its own content is refused', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'peer.txt', 'peer\n', 'peer'); git(f.peer, 'push');
    git(f.repo, 'switch', '-c', 'side'); await f.commit(f.repo, 'side.txt', 'side\n', 'side');
    git(f.repo, 'switch', 'dev'); await f.commit(f.repo, 'local.txt', 'local\n', 'local');
    git(f.repo, 'merge', '--no-ff', '-m', 'merge side', 'side');
    const merge = git(f.repo, 'rev-parse', 'HEAD');
    const p = await plan(f.desk);
    assert.equal(p.title, '同步后推送当前分支');
    assert.match(p.description, new RegExp(`将丢弃的本地合并提交（无自身改动）：\n${merge.slice(0, 7)} merge side`));
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.repo, 'rev-list', '--merges', 'HEAD'), '');
    assert.deepEqual(git(f.repo, 'log', '--format=%s', 'HEAD').split('\n').slice(2), ['peer', 'initial']);
    assert.equal(git(f.remote, 'rev-parse', 'dev'), git(f.repo, 'rev-parse', 'HEAD'));
    for (const name of ['side.txt', 'local.txt']) assert.ok(git(f.repo, 'ls-tree', 'HEAD', name));

    const g = await fixture(t);
    await g.commit(g.peer, 'peer.txt', 'peer\n', 'peer'); git(g.peer, 'push');
    git(g.repo, 'switch', '-c', 'side'); await g.commit(g.repo, 'side.txt', 'side\n', 'side');
    git(g.repo, 'switch', 'dev'); await g.commit(g.repo, 'local.txt', 'local\n', 'local');
    git(g.repo, 'merge', '--no-ff', '--no-commit', 'side'); await fs.writeFile(path.join(g.repo, 'shared.txt'), 'only in the merge\n'); git(g.repo, 'add', 'shared.txt'); git(g.repo, 'commit', '-m', 'evil merge');
    await assert.rejects(plan(g.desk), /合并提交含有自身改动/);
});

test('local commits already upstream by patch-id are listed apart from the replayed ones and skipped', async t => {
    const f = await fixture(t);
    const same = await f.commit(f.repo, 'shared.txt', 'fixed\n', '修复 #42 共享');
    const local = await f.commit(f.repo, 'local.txt', 'local\n', 'local work');
    await f.commit(f.peer, 'shared.txt', 'fixed\n', '修复 #42 共享'); const incoming = await f.commit(f.peer, 'peer.txt', 'peer\n', 'peer'); git(f.peer, 'push');
    const p = await plan(f.desk);
    assert.match(p.description, new RegExp(`将重放的本地提交（新→旧）：\n${local.slice(0, 7)} local work（Git Desk Test）\n\n已在远端、将跳过的等价提交（新→旧，共 1 个）：\n${same.slice(0, 7)} 修复 #42 共享`));
    assert.ok(p.warnings.some(w => /跳过 1 个经补丁和树条目核对已在远端/.test(w)));
    assert.deepEqual(p.paths, ['peer.txt']);
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.match(task.log, /跳过 1 个已在远端的等价提交/); assert.match(task.log, /重放 1\/1/);
    assert.equal(git(f.repo, 'log', '--format=%s', 'HEAD'), 'local work\npeer\n修复 #42 共享\ninitial');
    assert.equal(git(f.repo, 'rev-parse', 'HEAD~1'), incoming);
    assert.equal(git(f.remote, 'rev-parse', 'dev'), git(f.repo, 'rev-parse', 'HEAD'));
});

test('a patch-equivalent commit with different whitespace is not skipped; it stops on overlap and nothing is pushed', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'shared.txt', 'x = "abc"\n', '修复 #43 文案'); git(f.peer, 'push');
    const head = await f.commit(f.repo, 'shared.txt', 'x = "a b c"\n', '修复 #43 文案');
    git(f.repo, 'fetch');
    assert.match(git(f.repo, 'rev-list', '--right-only', '--cherry-mark', 'origin/dev...HEAD'), /^=/);
    await assert.rejects(plan(f.desk), error => {
        assert.match(error.message, /相同文件：shared\.txt/);
        assert.match(error.message, new RegExp(`- ${head.slice(0, 10)} 修复 #43 文案.*内容不同`));
        return true;
    });
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
    assert.notEqual(git(f.remote, 'rev-parse', 'dev'), head);
});

test('an overlapping local commit names the commit, its files and an upstream commit for the same issue', async t => {
    const f = await fixture(t);
    const upstreamFix = await f.commit(f.peer, 'file.txt', 'peer\n', '修复 #3774 空状态样式'); git(f.peer, 'push');
    const head = await f.commit(f.repo, 'file.txt', 'local\n', '修复 #3774 样式不一致', '--author=Carol <carol@example.invalid>');
    await assert.rejects(plan(f.desk), error => {
        assert.match(error.message, /相同文件：file\.txt/);
        assert.match(error.message, new RegExp(`- ${head.slice(0, 10)} 修复 #3774 样式不一致（Carol，\\d{4}-\\d{2}-\\d{2}）\n  与远端改动重叠：file\.txt`));
        assert.match(error.message, new RegExp(`提示：远端 ${upstreamFix.slice(0, 10)}「修复 #3774 空状态样式」.*同一问题单 #3774`));
        return true;
    });
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
});

test('a local commit built on a change the remote later reverted is refused and nothing is pushed', async t => {
    const f = await fixture(t);
    const original = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n', bad = original.replace('line 2\n', 'line 2 BAD\n');
    await f.commit(f.repo, 'file.txt', original, 'long file'); git(f.repo, 'push'); git(f.peer, 'pull', '--ff-only');
    await f.commit(f.peer, 'file.txt', bad, 'feature X'); await f.commit(f.peer, 'file.txt', original, 'Revert "feature X"');
    const incoming = await f.commit(f.peer, 'shared.txt', 'peer\n', 'peer other'); git(f.peer, 'push');
    await f.commit(f.repo, 'file.txt', bad, 'feature X (picked)');
    const head = await f.commit(f.repo, 'file.txt', bad.replace('line 28\n', 'line 28 local\n'), 'local work on file');
    await assert.rejects(plan(f.desk), error => {
        assert.match(error.message, /相同文件：file\.txt/);
        assert.match(error.message, new RegExp(`- ${head.slice(0, 10)} local work on file.*\n  与远端改动重叠：file\.txt\n  重放前的内容与远端最新或前一个重放提交写出的内容不同`));
        return true;
    });
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head); assert.equal(backups(f.repo), '');
    assert.equal(git(f.remote, 'rev-parse', 'dev'), incoming);
});

test('an exact equivalent commit between two local commits on a file the remote reverted is refused and nothing is pushed', async t => {
    const f = await fixture(t);
    const original = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n', bad = original.replace('line 2\n', 'line 2 BAD\n');
    await f.commit(f.repo, 'file.txt', original, 'long file'); git(f.repo, 'push'); git(f.peer, 'pull', '--ff-only');
    await f.commit(f.peer, 'file.txt', bad, 'feature X'); await f.commit(f.peer, 'file.txt', original, 'Revert "feature X"');
    const incoming = await f.commit(f.peer, 'shared.txt', 'peer\n', 'peer other'); git(f.peer, 'push');
    await f.commit(f.repo, 'file.txt', original.replace('line 1\n', 'line 1 TRY\n'), 'X1 try'); await f.commit(f.repo, 'file.txt', original, 'X1r undo');
    await f.commit(f.repo, 'file.txt', bad, 'feature X (picked)');
    const head = await f.commit(f.repo, 'file.txt', bad.replace('line 28\n', 'line 28 local\n'), 'local work on file');
    await assert.rejects(plan(f.desk), error => {
        assert.match(error.message, /相同文件：file\.txt/);
        assert.match(error.message, new RegExp(`- ${head.slice(0, 10)} local work on file.*\n  与远端改动重叠：file\.txt\n  重放前的内容与远端最新或前一个重放提交写出的内容不同`));
        return true;
    });
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head); assert.equal(backups(f.repo), '');
    assert.equal(git(f.remote, 'rev-parse', 'dev'), incoming); assert.ok(!git(f.remote, 'show', 'dev:file.txt').includes('BAD'));
});

test('a remote that moves between prepare and execute stops before any change', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'peer.txt', 'peer\n', 'peer'); git(f.peer, 'push');
    const head = await f.commit(f.repo, 'local.txt', 'local\n', 'local');
    const p = await plan(f.desk);
    await f.commit(f.peer, 'later.txt', 'later\n', 'later'); git(f.peer, 'push');
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'failed');
    assert.match(task.log, /预览后又有更新/);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
    assert.equal(backups(f.repo), '');
    assert.equal(git(f.remote, 'log', '-1', '--format=%s', 'dev'), 'later');
});

test('a local gitlink change needs includePointers', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'peer.txt', 'peer\n', 'peer'); git(f.peer, 'push');
    const pointer = git(f.repo, 'rev-parse', 'HEAD');
    git(f.repo, 'update-index', '--add', '--cacheinfo', `160000,${pointer},lib`); git(f.repo, 'commit', '-m', 'pointer');
    // The refusal names the panel's own way out, not only the API field.
    await assert.rejects(plan(f.desk), /子模块指针变化（lib）.*允许推送子模块指针并重新预览.*includePointers/);
    const p = await plan(f.desk, { includePointers: true });
    assert.ok(p.warnings.some(w => /子模块指针/.test(w)));
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.repo, 'ls-tree', 'HEAD', 'lib').split(/\s/)[2], pointer);
    assert.equal(git(f.repo, 'log', '--format=%s', 'HEAD'), 'pointer\npeer\ninitial');
    // Nothing under assets/ came in, so Creator's asset database is left alone.
    assert.deepEqual([f.calls.before, f.calls.after], [0, 0]);
});

// 假的签名程序：按 Git 调用 gpg 的方式（--status-fd=2 -bsau <key>）读入提交、输出一段签名；fail 时像密钥不可用那样退出。
async function signer(f, fail = false) {
    const program = path.join(f.base, fail ? 'gpg-broken.sh' : 'gpg-fake.sh');
    await fs.writeFile(program, fail ? '#!/bin/sh\ncat >/dev/null\necho "gpg: signing failed: No secret key" >&2\nexit 2\n'
        : "#!/bin/sh\ncat >/dev/null\nprintf '\\n[GNUPG:] SIG_CREATED D 1 8 00 0 0 FAKE\\n' >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nZmFrZQ==\\n-----END PGP SIGNATURE-----\\n'\n", { mode: 0o755 });
    git(f.repo, 'config', 'gpg.program', program); git(f.repo, 'config', 'user.signingKey', 'FAKE'); git(f.repo, 'config', 'commit.gpgSign', 'true');
}

test('an already synchronized branch needs no push; with commit signing on, replayed commits are signed with the configured key', async t => {
    const f = await fixture(t);
    await assert.rejects(plan(f.desk), /已是最新.*无需同步或推送/);
    await f.commit(f.peer, 'peer.txt', 'peer\n', 'peer'); git(f.peer, 'push');
    await f.commit(f.repo, 'local.txt', 'local\n', 'local');
    await signer(f);
    const p = await plan(f.desk);
    assert.ok(p.warnings.some(w => /commit\.gpgsign=true.*重新签名.*签名失败时本地分支、暂存区和工作区都不改动/.test(w)), p.warnings.join('\n'));
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.repo, 'log', '--format=%s', 'HEAD'), 'local\npeer\ninitial');
    assert.match(git(f.repo, 'cat-file', 'commit', 'HEAD'), /^gpgsig -----BEGIN PGP SIGNATURE-----/m);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), git(f.remote, 'rev-parse', 'dev'));
});

test('a signing failure during replay leaves the branch, index and working tree untouched and says how to continue', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'peer.txt', 'peer\n', 'peer'); git(f.peer, 'push');
    await f.commit(f.repo, 'local.txt', 'local\n', 'local');
    const before = git(f.repo, 'rev-parse', 'HEAD');
    await signer(f, true);
    const task = await finish(f.desk, await plan(f.desk));
    assert.equal(task.status, 'failed');
    assert.match(task.log, /重新签名提交 [0-9a-f]{10} 失败[\s\S]*git pull --rebase/);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), before);
    assert.equal(git(f.repo, 'status', '--porcelain'), '');
    assert.notEqual(git(f.remote, 'rev-parse', 'dev'), before);
});

test('turning commit signing on after the preview stops the push before any change', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'peer.txt', 'peer\n', 'peer'); git(f.peer, 'push');
    await f.commit(f.repo, 'local.txt', 'local\n', 'local');
    const before = git(f.repo, 'rev-parse', 'HEAD'), p = await plan(f.desk);
    await signer(f);
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'failed');
    // 仓库配置变化先被预览指纹拦下；指纹没覆盖到时还有执行前的签名设置复核。
    assert.match(task.log, /预览后/);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), before);
});

test('a local commit with a binary asset over 7 MB replays onto an advanced upstream without patches', async t => {
    const f = await fixture(t);
    const incoming = await f.commit(f.peer, 'peer.txt', 'peer\n', 'peer'); git(f.peer, 'push');
    const big = require('node:crypto').randomBytes(7.5 * 1024 * 1024);
    await f.commit(f.repo, 'assets/big.bin', big, 'big art');
    const blob = git(f.repo, 'rev-parse', 'HEAD:assets/big.bin');
    await f.clearLog();
    const task = await finish(f.desk, await plan(f.desk));
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD~1'), incoming);
    assert.equal(git(f.remote, 'rev-parse', 'dev:assets/big.bin'), blob);
    assert.ok(!(await f.gitLog()).some(line => / apply | -p --binary/.test(line)), 'no patch is generated or applied');
});

test('a push rejected after the branch moved keeps the replayed commits and names the backup', async t => {
    const f = await fixture(t);
    const incoming = await f.commit(f.peer, 'peer.txt', 'peer\n', 'peer'); git(f.peer, 'push');
    const head = await f.commit(f.repo, 'local.txt', 'local\n', 'local');
    await fs.writeFile(path.join(f.remote, 'hooks/pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const task = await finish(f.desk, await plan(f.desk));
    assert.equal(task.status, 'failed');
    const [ref, object] = backups(f.repo).split(' ');
    assert.match(ref, /^refs\/git-desk\/backup\/dev-\d{14}-[0-9a-f]{6}$/); assert.equal(object, head);
    assert.match(task.log, new RegExp(`推送未成功完成[\\s\\S]*原提交备份在 ${ref}[\\s\\S]*不自动重试`));
    assert.notEqual(git(f.repo, 'rev-parse', 'HEAD'), head);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD~1'), incoming);
    assert.equal(git(f.repo, 'log', '-1', '--format=%s'), 'local');
    assert.equal(git(f.remote, 'rev-parse', 'dev'), incoming);
});

test('a reset --keep that fails half-way restores what it wrote, checks again and only then drops the backup', { skip: process.getuid?.() === 0 && 'root ignores directory permissions' }, async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.peer, 'file.txt'), 'peer\n'); await fs.mkdir(path.join(f.peer, 'ro')); await fs.writeFile(path.join(f.peer, 'ro/new.txt'), 'new\n');
    git(f.peer, 'add', '.'); git(f.peer, 'commit', '-m', 'peer'); git(f.peer, 'push');
    const head = await f.commit(f.repo, 'local.txt', 'local\n', 'local');
    // reset --keep writes file.txt first, then cannot create ro/new.txt in a read-only directory.
    const ro = path.join(f.repo, 'ro'); await fs.mkdir(ro);
    const p = await plan(f.desk);
    await fs.chmod(ro, 0o555);
    let task;
    try { task = await finish(f.desk, p); } finally { await fs.chmod(ro, 0o755); }
    assert.equal(task.status, 'failed');
    assert.match(task.log, /移动分支失败（reset --keep）[\s\S]*已把 reset 写出的远端文件恢复为原 HEAD 版本[\s\S]*已核对本地分支未移动、远端改动的路径与原 HEAD 一致，已移除备份引用/);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
    assert.equal(await fs.readFile(path.join(f.repo, 'file.txt'), 'utf8'), 'first\n');
    await assert.rejects(fs.stat(path.join(ro, 'new.txt')));
    assert.equal(git(f.repo, 'status', '--porcelain'), '');
    assert.equal(backups(f.repo), '');
});

for (const mode of ['edit', 'create']) test(`a ${mode === 'edit' ? 'save' : 'new file'} landing on an incoming path just before reset --keep is kept, not rolled back, and the backup stays`, async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.peer, 'shared.txt'), 'peer change\n'); await fs.writeFile(path.join(f.peer, 'added.txt'), 'peer added\n');
    git(f.peer, 'add', '.'); git(f.peer, 'commit', '-m', 'peer'); git(f.peer, 'push');
    const head = await f.commit(f.repo, 'local.txt', 'local\n', 'local');
    const file = mode === 'edit' ? 'shared.txt' : 'added.txt';
    // An editor save between the move re-check and reset --keep: git refuses ("not uptodate" / "would be overwritten").
    await fs.writeFile(path.join(f.base, 'git-wrapper.sh'), `#!/bin/sh\ncase "$*" in *"reset --keep"*) printf 'MY WORK\\n' > '${path.join(f.repo, file)}';; esac\nexec git "$@"\n`, { mode: 0o755 });
    const task = await finish(f.desk, await plan(f.desk));
    assert.equal(task.status, 'failed');
    assert.match(task.log, /操作期间出现的本地改动或新文件（不是 reset 写出的，插件未动它们）：(shared|added)\.txt/);
    assert.doesNotMatch(task.log, /已移除备份引用|按原 HEAD 恢复/);
    assert.equal(await fs.readFile(path.join(f.repo, file), 'utf8'), 'MY WORK\n');
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
    assert.match(backups(f.repo), new RegExp(`refs/git-desk/backup/dev-\\S+ ${head}`));
});

test('a tracked file the remote turns into a directory, and a case-only rename, are not treated as occupied', async t => {
    const f = await fixture(t);
    git(f.peer, 'rm', '-q', 'shared.txt'); await fs.mkdir(path.join(f.peer, 'shared.txt')); await fs.writeFile(path.join(f.peer, 'shared.txt/inner.txt'), 'inner\n');
    git(f.peer, 'mv', 'file.txt', 'File.txt'); git(f.peer, 'add', '.'); git(f.peer, 'commit', '-m', 'peer reshapes'); git(f.peer, 'push');
    await f.commit(f.repo, 'local.txt', 'local\n', 'local');
    const task = await finish(f.desk, await plan(f.desk));
    assert.equal(task.status, 'success', task.log);
    assert.equal(await fs.readFile(path.join(f.repo, 'shared.txt/inner.txt'), 'utf8'), 'inner\n');
    assert.deepEqual(git(f.repo, 'ls-files').split('\n').sort(), ['File.txt', 'local.txt', 'shared.txt/inner.txt']);
    assert.equal(git(f.repo, 'status', '--porcelain'), '');
});

test('an asset and its .meta count as one: dirty pairs, local/incoming pairs and a deleted folder meta are refused', async t => {
    let f = await fixture(t);
    await f.commit(f.peer, 'assets/a.prefab.meta', '{"uuid":"x"}\n', 'peer meta'); git(f.peer, 'push');
    await f.commit(f.repo, 'local.txt', 'l\n', 'local');
    await fs.mkdir(path.join(f.repo, 'assets')); await fs.writeFile(path.join(f.repo, 'assets/a.prefab'), '{}\n');
    // The untracked half of an incoming pair is set aside around the move, not refused.
    assert.ok((await plan(f.desk)).warnings.some(w => /临时保存并恢复的文件：assets\/a\.prefab。/.test(w)));
    f = await fixture(t);
    await f.commit(f.peer, 'img.png.meta', '{}\n', 'peer meta'); git(f.peer, 'push');
    await f.commit(f.repo, 'img.png', 'png\n', 'local image');
    await assert.rejects(plan(f.desk), /相同文件：img\.png\.meta/);
    for (const removeMeta of [true, false]) {
        f = await fixture(t);
        await f.commit(f.repo, 'dir.meta', 'folder\n', 'folder meta'); await f.commit(f.repo, 'dir/a.txt', 'a\n', 'folder file'); git(f.repo, 'push'); git(f.peer, 'pull', '--ff-only');
        if (removeMeta) { git(f.peer, 'rm', '-q', 'dir.meta', 'dir/a.txt'); git(f.peer, 'commit', '-m', 'drop folder'); }
        else await f.commit(f.peer, 'dir.meta', 'bundle settings\n', 'folder settings');
        git(f.peer, 'push');
        await f.commit(f.repo, 'dir/b.txt', 'b\n', 'local file in folder');
        // A deleted folder meta takes the folder with it; an edited one (bundle settings) does not block files inside.
        if (removeMeta) await assert.rejects(plan(f.desk), /相同文件：dir\.meta/);
        else assert.equal((await plan(f.desk)).title, '同步后推送当前分支');
    }
});

test('incoming submodule pointer changes are listed with the 同步子模块 hint', async t => {
    const f = await fixture(t);
    const pointer = git(f.peer, 'rev-parse', 'HEAD');
    git(f.peer, 'update-index', '--add', '--cacheinfo', `160000,${pointer},lib`); git(f.peer, 'commit', '-m', 'peer pointer'); git(f.peer, 'push');
    await f.commit(f.repo, 'local.txt', 'l\n', 'local');
    const p = await plan(f.desk);
    assert.ok(p.warnings.some(w => /远端更新包含子模块指针变化（lib）.*同步子模块/.test(w)), p.warnings.join('\n'));
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.match(task.log, /子模块工作目录未切换；请使用“同步子模块”/);
    assert.equal(git(f.repo, 'ls-tree', 'HEAD', 'lib').split(/\s/)[2], pointer);
});

test('a submodule mounted under assets/ gets the Creator asset pause and refresh; one under extensions/ does not', async t => {
    for (const mount of ['assets/x', 'extensions/y']) {
        const f = await fixture(t);
        const source = path.join(f.base, 'sub-src'), subRemote = path.join(f.base, 'sub.git'), subPeer = path.join(f.base, 'sub-peer');
        await fs.mkdir(source); git(source, 'init', '-b', 'dev'); identity(source, 'Sub', 'sub@example.invalid');
        await fs.writeFile(path.join(source, 'a.ts'), 'a\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'sub init');
        git(f.base, 'init', '--bare', '-b', 'dev', subRemote); git(source, 'push', subRemote, 'dev');
        git(f.repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-b', 'dev', subRemote, mount); git(f.repo, 'commit', '-m', 'add sub'); git(f.repo, 'push');
        const sub = path.join(f.repo, mount); identity(sub, 'Git Desk Test', 'git-desk@example.invalid');
        git(f.base, 'clone', '-b', 'dev', subRemote, subPeer); identity(subPeer, 'Peer', 'peer@example.invalid');
        await f.commit(subPeer, 'ui/Foo.ts', 'export {};\n', 'peer script'); git(subPeer, 'push');
        await f.commit(sub, 'local.txt', 'l\n', 'local in sub');
        const task = await finish(f.desk, await plan(f.desk, {}, mount));
        assert.equal(task.status, 'success', task.log);
        assert.equal(git(subRemote, 'log', '--format=%s', 'dev'), 'local in sub\npeer script\nsub init');
        assert.deepEqual([f.calls.before, f.calls.after], mount.startsWith('assets/') ? [1, 1] : [0, 0], mount);
    }
});

test('a successful run keeps the five newest backups of its own branch', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'peer.txt', 'peer\n', 'peer'); git(f.peer, 'push');
    const head = await f.commit(f.repo, 'local.txt', 'l\n', 'local');
    for (let i = 0; i < 6; i++) git(f.repo, 'update-ref', `refs/git-desk/backup/dev-2020010100000${i}`, head);
    git(f.repo, 'update-ref', 'refs/git-desk/backup/dev-foo-20200101000000', head);
    const task = await finish(f.desk, await plan(f.desk));
    assert.equal(task.status, 'success', task.log);
    const refs = backups(f.repo).split('\n').map(line => line.split(' ')[0]);
    assert.deepEqual(refs.filter(ref => /backup\/dev-\d/.test(ref)).map(ref => ref.replace(/^refs\/git-desk\/backup\//, '').slice(0, 18)).sort(),
        ['dev-20200101000002', 'dev-20200101000003', 'dev-20200101000004', 'dev-20200101000005', 'dev-' + refs.find(ref => /-[0-9a-f]{6}$/.test(ref)).match(/dev-(\d{14})/)[1]].sort());
    assert.ok(refs.includes('refs/git-desk/backup/dev-foo-20200101000000'), 'another branch\'s backups are left alone');
    assert.match(task.log, /已删除 2 个较旧的备份引用/);
});

test('other branches that still hold the commits to be replayed are named in the plan', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'peer.txt', 'peer\n', 'peer'); git(f.peer, 'push');
    await f.commit(f.repo, 'local.txt', 'l\n', 'local');
    git(f.repo, 'branch', 'feature-x');
    const p = await plan(f.desk);
    assert.ok(p.warnings.some(w => /仍包含将被重放的旧提交：feature-x/.test(w)), p.warnings.join('\n'));
    assert.ok(!p.warnings.some(w => /旧提交：.*\bdev\b/.test(w)));
});

test('a blocked working tree cannot bypass local synchronization with keepWorktree', async t => {
    const f = await fixture(t);
    const incoming = await f.commit(f.peer, 'assets/shared.prefab', '{"peer":1}\n', 'peer prefab'); git(f.peer, 'push');
    const head = await f.commit(f.repo, 'local.txt', 'local\n', 'local work');
    await fs.mkdir(path.join(f.repo, 'assets'), { recursive: true });
    await fs.writeFile(path.join(f.repo, 'assets/shared.prefab'), 'my draft\n');
    await assert.rejects(plan(f.desk), /已有内容不同的同名文件/);
    const status = git(f.repo, 'status', '--porcelain');
    await assert.rejects(plan(f.desk, { keepWorktree: true }), /已停用 keepWorktree/);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
    assert.equal(git(f.remote, 'rev-parse', 'dev'), incoming);
    assert.equal(git(f.repo, 'status', '--porcelain'), status);
});

test('remote-only updates synchronize the local branch and restore staged and unstaged edits without a push', async t => {
    const f = await fixture(t);
    const incoming = await f.commit(f.peer, 'assets/peer.txt', 'peer\n', 'remote only'); git(f.peer, 'push');
    await fs.writeFile(path.join(f.repo, 'shared.txt'), 'staged\n'); git(f.repo, 'add', 'shared.txt');
    await fs.writeFile(path.join(f.repo, 'shared.txt'), 'later\n');
    const p = await plan(f.desk);
    assert.ok(p.paths.includes('assets/peer.txt'));
    const status = git(f.repo, 'status', '--porcelain');
    await f.clearLog();
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), incoming);
    assert.equal(git(f.repo, 'status', '--porcelain'), status);
    assert.equal(git(f.repo, 'show', ':shared.txt'), 'staged');
    assert.equal(await fs.readFile(path.join(f.repo, 'shared.txt'), 'utf8'), 'later\n');
    assert.ok(!(await f.gitLog()).some(line => / push --porcelain /.test(line)), 'the temporary stash may run stash push, but nothing is pushed');
    assert.match(task.log, /领先 0、落后 0/);
});

test('push publishes only the pinned single commit and leaves other edits alone', async t => {
    const f = await fixture(t);
    const head = await f.commit(f.repo, 'local.txt', 'mine\n', 'local');
    await fs.writeFile(path.join(f.repo, 'draft.txt'), 'unfinished');
    await assert.rejects(plan(f.desk, {action:'push'}), /revision/);
    const p = await plan(f.desk, {action:'push', revision:head});
    assert.equal(p.title, '只推本次提交');
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.remote, 'rev-parse', 'dev'), head);
    assert.equal(await fs.readFile(path.join(f.repo, 'draft.txt'), 'utf8'), 'unfinished');
    assert.equal(backups(f.repo), '');
});

test('push fast-forwards every pending local commit at once, lists them oldest first and pins the lease to the remote tip', async t => {
    const f = await fixture(t);
    const remote = git(f.remote,'rev-parse','dev');
    const first = await f.commit(f.repo,'other.txt','other','other task');
    const head = await f.commit(f.repo,'this.txt','mine','this task');
    const p = await plan(f.desk,{action:'push',revision:head});
    assert.equal(p.title, '快进推送 2 个本地提交');
    assert.deepEqual(p.pushCommits.map(commit => [commit.sha, commit.subject]), [[first, 'other task'], [head, 'this task']]);
    assert.match(p.description, /待推提交（旧→新，共 2 个）/); assert.ok(p.warnings.some(warning => /一次推送 2 个本地提交/.test(warning)));
    assert.equal(git(f.remote,'rev-parse','dev'),remote,'the preview pushes nothing');
    await f.clearLog();
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.remote,'rev-parse','dev'),head);
    assert.ok((await f.gitLog()).some(line => line.includes('--force-with-lease=refs/heads/dev:' + remote)), 'the lease is the remote tip seen at preview');
    assert.equal(backups(f.repo), '');
});
test('push stops on extra local commits or a remote change after preview', async t => {
    const f = await fixture(t);
    const one = await f.commit(f.repo, 'one.txt', '1', 'one');
    const p = await plan(f.desk, {action:'push', revision:one});
    const other = await f.commit(f.peer, 'remote.txt', 'peer', 'remote');
    git(f.peer, 'push');
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'failed');
    assert.equal(git(f.remote, 'rev-parse', 'dev'), other);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), one);
    const two = await f.commit(f.repo, 'two.txt', '2', 'two');
    // 远端已经有本地没有的提交：不是快进，按 PUSH_REMOTE_MOVED 拒绝（代理桥会附同步后推送预览）。
    await assert.rejects(plan(f.desk, {action:'push', revision:two}), error => error.code === 'PUSH_REMOTE_MOVED');
    await assert.rejects(plan(f.desk, {action:'push', revision:one}), /revision/);
    assert.equal(backups(f.repo), '');
});

test('a strict push refused because the remote moved names PUSH_REMOTE_MOVED; a clean single-commit replay is marked autoProceed', async t => {
    const f = await fixture(t);
    const incoming = await f.commit(f.peer, 'peer.txt', 'peer\n', 'peer work'); git(f.peer, 'push');
    const head = await f.commit(f.repo, 'local.txt', 'mine\n', 'local');
    await assert.rejects(plan(f.desk, { action: 'push', revision: head }), error => error.code === 'PUSH_REMOTE_MOVED' && error.remoteTip === incoming && /不是它的后代.*syncPush/.test(error.message));
    assert.equal(git(f.remote, 'rev-parse', 'dev'), incoming);
    const p = await plan(f.desk);
    assert.equal(p.title, '同步后推送当前分支');
    assert.deepEqual(p.syncPushReview, { pendingCommits: 1, autoProceed: true, stopReasons: [] });
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD~'), incoming);
    assert.equal(git(f.remote, 'rev-parse', 'dev'), git(f.repo, 'rev-parse', 'HEAD'));
});

test('a dry-run-verified three-way text replay and several own commits stay under the push authorization', async t => {
    const f = await fixture(t);
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}\n`);
    await f.commit(f.repo, 'shared.txt', lines.join(''), 'multiline base'); git(f.repo, 'push'); git(f.peer, 'pull', '--ff-only');
    const remoteLines = [...lines]; remoteLines[2] = 'remote change\n';
    await f.commit(f.peer, 'shared.txt', remoteLines.join(''), 'remote hunk'); git(f.peer, 'push');
    const localLines = [...lines]; localLines[23] = 'local change\n';
    const head = await f.commit(f.repo, 'shared.txt', localLines.join(''), 'local hunk');
    await assert.rejects(plan(f.desk, { action: 'push', revision: head }), error => error.code === 'PUSH_REMOTE_MOVED');
    const overlap = await plan(f.desk);
    assert.deepEqual(overlap.syncPushReview, { pendingCommits: 1, autoProceed: true, stopReasons: [] });
    assert.ok(overlap.warnings.some(warning => /三方文本重放已预演：shared\.txt/.test(warning)), overlap.warnings.join('\n'));
    await f.commit(f.repo, 'other.txt', 'other\n', 'second local');
    const several = await plan(f.desk);
    assert.deepEqual(several.syncPushReview, { pendingCommits: 2, autoProceed: true, stopReasons: [] });
    assert.equal(git(f.repo, 'rev-list', '--count', 'origin/dev..HEAD'), '2', 'previews move nothing');
    const task = await finish(f.desk, several);
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.remote, 'rev-parse', 'dev'), git(f.repo, 'rev-parse', 'HEAD'));
    assert.match(await fs.readFile(path.join(f.repo, 'shared.txt'), 'utf8'), /remote change[\s\S]*local change/);
});

test('an asset and its .meta count as one path: the replay engine refuses the pair before any review, whatever the case', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'assets/a.prefab.meta', '{"uuid":"x"}\n', 'remote meta'); git(f.peer, 'push');
    const before = git(f.repo, 'rev-parse', 'HEAD');
    for (const name of ['assets/A.prefab', 'assets/a.prefab']) {
        await f.commit(f.repo, name, 'prefab\n', 'local asset');
        // 资源与 .meta 的重叠由回放引擎直接拒绝（不出预览），push 授权覆盖不到；锁定具体原因，不接受任意报错。
        await assert.rejects(plan(f.desk), error => /相同文件：assets\/a\.prefab\.meta/.test(error.message) && /资源与其 \.meta 视为同一资源/.test(error.message), name);
        git(f.repo, 'reset', '--hard', before);
    }
});

test('incoming Creator assets nobody touched locally and a cleanly restorable autoStash keep the push authorization; a stash that may conflict stops it', async t => {
    const f = await fixture(t);
    // 远端只带来 .meta（场景、Prefab、assets 下任意文件同理）：与本地提交不重叠，自动继续（执行时照常做编辑器保护）。
    await f.commit(f.peer, 'assets/a.prefab.meta', '{"uuid":"x"}\n', 'remote meta'); git(f.peer, 'push');
    await f.commit(f.repo, 'assets/b.txt', 'b\n', 'local unrelated');
    const assets = await plan(f.desk);
    assert.deepEqual(assets.syncPushReview, { pendingCommits: 1, autoProceed: true, stopReasons: [] });
    assert.ok(assets.warnings.some(warning => /Creator 资源/.test(warning)), 'the editor protection is still announced');
    git(f.repo, 'reset', '--hard', 'origin/dev');
    // assets 下的二进制文件同样算 Creator 资源（只按路径判断，不读 LFS 属性）。
    await fs.mkdir(path.join(f.peer, 'assets'), { recursive: true });
    await fs.writeFile(path.join(f.peer, 'assets/icon.bin'), Buffer.from([0, 1, 2, 0, 255]));
    git(f.peer, 'add', '.'); git(f.peer, 'commit', '-m', 'remote binary'); git(f.peer, 'push');
    await f.commit(f.repo, 'local.txt', 'mine\n', 'local');
    const binary = await plan(f.desk);
    assert.equal(binary.syncPushReview.autoProceed, true, binary.syncPushReview.stopReasons.join('\n'));
    git(f.repo, 'reset', '--hard', 'origin/dev');
    // 远端改到的文本文件在本地有未提交改动，且改在同一行：恢复临时 Stash 会冲突，先问用户。
    await f.commit(f.peer, 'file.txt', 'remote\n', 'remote edit'); git(f.peer, 'push');
    await f.commit(f.repo, 'local.txt', 'mine\n', 'local');
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'uncommitted\n');
    const stashed = await plan(f.desk);
    assert.equal(stashed.syncPushReview.autoProceed, false);
    assert.deepEqual(stashed.syncPushReview.stopReasons, ['临时保存的本地改动恢复时可能冲突（file.txt）；需要用户确认。']);
    git(f.repo, 'checkout', '--', 'file.txt');
    const clean = await plan(f.desk);
    assert.deepEqual(clean.syncPushReview, { pendingCommits: 1, autoProceed: true, stopReasons: [] });
    git(f.repo, 'reset', '--hard', 'origin/dev');
    // 改在不同的行：预演能干净恢复，自动继续；执行后本地改动原样回来，临时 Stash 已删除。
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}\n`);
    await f.commit(f.peer, 'long.txt', lines.join(''), 'long base'); git(f.peer, 'push'); git(f.repo, 'pull', '--ff-only');
    const remoteLines = [...lines]; remoteLines[1] = 'remote line\n';
    await f.commit(f.peer, 'long.txt', remoteLines.join(''), 'remote line'); git(f.peer, 'push');
    await f.commit(f.repo, 'local2.txt', 'mine\n', 'local again');
    const localLines = [...lines]; localLines[27] = 'my uncommitted line\n';
    await fs.writeFile(path.join(f.repo, 'long.txt'), localLines.join(''));
    const restorable = await plan(f.desk);
    assert.deepEqual(restorable.syncPushReview, { pendingCommits: 1, autoProceed: true, stopReasons: [] });
    assert.ok(restorable.warnings.some(warning => /都能干净恢复/.test(warning)), restorable.warnings.join('\n'));
    const task = await finish(f.desk, restorable);
    assert.equal(task.status, 'success', task.log);
    const merged = await fs.readFile(path.join(f.repo, 'long.txt'), 'utf8');
    assert.match(merged, /remote line/); assert.match(merged, /my uncommitted line/);
    assert.equal(git(f.repo, 'stash', 'list'), '');
});

test('an autoStash of a Prefab or .meta the move touches is never text-merged automatically, even on different lines', async t => {
    const f = await fixture(t);
    const lines = Array.from({ length: 30 }, (_, i) => `  "line${i}": ${i},\n`);
    for (const name of ['assets/view.prefab', 'assets/view.prefab.meta']) {
        await f.commit(f.peer, name, lines.join(''), 'base ' + name); git(f.peer, 'push'); git(f.repo, 'pull', '--ff-only');
        const remoteLines = [...lines]; remoteLines[1] = '  "remote": 1,\n';
        await f.commit(f.peer, name, remoteLines.join(''), 'remote ' + name); git(f.peer, 'push');
        await f.commit(f.repo, 'local-' + path.basename(name) + '.txt', 'mine\n', 'local');
        const localLines = [...lines]; localLines[27] = '  "mine": 1,\n';
        await fs.writeFile(path.join(f.repo, name), localLines.join(''));
        // 同样的改动放在脚本或文本里能干净恢复；资源和 .meta 不按普通文本合并，交给人核对。
        const review = (await plan(f.desk)).syncPushReview;
        assert.equal(review.autoProceed, false, name);
        assert.deepEqual(review.stopReasons, [`临时保存的本地改动恢复时可能冲突（${name}）；需要用户确认。`], name);
        git(f.repo, 'checkout', '--', name); git(f.repo, 'reset', '--hard', 'origin/dev');
        git(f.repo, 'pull', '--ff-only');
    }
});

test('a replayed commit whose committer is someone else still stops the push authorization', async t => {
    const f = await fixture(t);
    await f.commit(f.peer, 'peer.txt', 'peer\n', 'peer work'); git(f.peer, 'push');
    await fs.writeFile(path.join(f.repo, 'foreign.txt'), 'x\n'); git(f.repo, 'add', 'foreign.txt');
    execFileSync('git', ['-c', 'user.name=Other', '-c', 'user.email=other@example.invalid', 'commit', '-m', 'foreign'], { cwd: f.repo, stdio: 'ignore' });
    const p = await plan(f.desk);
    assert.equal(p.syncPushReview.autoProceed, false);
    assert.ok(p.syncPushReview.stopReasons.some(reason => /提交者不是当前身份/.test(reason)), p.syncPushReview.stopReasons.join('\n'));
});

test('ordinary commit preview shows the staged patch and does not mutate the index', async t => {
    const f = await fixture(t);
    const name = path.join(f.repo, 'file.txt');
    await fs.writeFile(name, 'staged text\n');
    git(f.repo, 'add', 'file.txt');
    await fs.writeFile(name, 'separate local edit\n');
    const index = path.join(f.repo, '.git/index');
    const before = await fs.readFile(index);
    const p = await plan(f.desk, {action:'commit', message:'selected part'});
    assert.deepEqual(await fs.readFile(index), before);
    assert.match(p.patch, /staged text/);
    assert.doesNotMatch(p.patch, /separate local edit/);
    assert.ok(p.warnings.some(w => w.includes('file.txt') && w.includes('未暂存')));
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.repo, 'show', 'HEAD:file.txt'), 'staged text');
    assert.equal(await fs.readFile(name, 'utf8'), 'separate local edit\n');
});

test('pull explains an identical incoming file while keeping it on disk', async t => {
    const f = await fixture(t);
    await f.commit(f.peer,'file.txt','incoming\n','update'); git(f.peer,'push');
    git(f.repo,'fetch','origin');
    await fs.writeFile(path.join(f.repo,'file.txt'),'incoming\n');
    await assert.rejects(plan(f.desk,{action:'pull'}), /工作文件内容和模式与来件相同：file.txt/);
    await fs.writeFile(path.join(f.repo,'file.txt'),'my draft\n');
    await assert.rejects(plan(f.desk,{action:'pull'}), /需要核对：file.txt/);
    assert.equal(await fs.readFile(path.join(f.repo,'file.txt'),'utf8'),'my draft\n');
});

test('different hunks in the same ordinary text file replay as a single-parent commit and preserve dirty edits', async t => {
    const f = await fixture(t);
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}\n`);
    const base = await f.commit(f.repo, 'shared.txt', lines.join(''), 'multiline base'); git(f.repo, 'push'); git(f.peer, 'pull', '--ff-only');
    const remoteLines = [...lines]; remoteLines[2] = 'remote change\n';
    const incoming = await f.commit(f.peer, 'shared.txt', remoteLines.join(''), 'remote hunk'); git(f.peer, 'push');
    const localLines = [...lines]; localLines[23] = 'local change\n';
    const head = await f.commit(f.repo, 'shared.txt', localLines.join(''), 'local hunk', '--author=Alice <alice@example.invalid>');
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'unfinished\n'); git(f.repo, 'add', 'file.txt');
    const staged = git(f.repo, 'show', ':file.txt');
    const p = await plan(f.desk);
    assert.ok(p.paths.includes('shared.txt'));
    assert.ok(p.warnings.some(w => /三方文本重放已预演/.test(w)));
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    const expected = [...remoteLines]; expected[23] = 'local change\n';
    assert.equal(await fs.readFile(path.join(f.repo, 'shared.txt'), 'utf8'), expected.join(''));
    assert.equal(git(f.repo, 'rev-parse', 'HEAD~'), incoming);
    assert.equal(git(f.repo, 'show', ':file.txt'), staged);
    assert.equal(git(f.repo, 'rev-list', '--merges', `${base}..HEAD`), '');
    assert.equal(git(f.repo, 'log', '-1', '--format=%an'), 'Alice');
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), git(f.remote, 'rev-parse', 'dev'));
});

test('several local commits already delivered as one exact final tree are dropped before reset --keep', async t => {
    const f = await fixture(t);
    const old = await f.commit(f.repo, 'shared.txt', 'intermediate\n', 'local first');
    const head = await f.commit(f.repo, 'shared.txt', 'delivered\n', 'local correction');
    const incoming = await f.commit(f.peer, 'shared.txt', 'delivered\n', 'combined delivery'); git(f.peer, 'push');
    const p = await plan(f.desk);
    assert.match(p.description, /将跳过的等价提交[\s\S]*local first/);
    const task = await finish(f.desk, p);
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), incoming);
    assert.match(backups(f.repo), new RegExp(head));
    assert.equal(git(f.repo, 'rev-list', '--merges', `${old}...HEAD`), '');
});
