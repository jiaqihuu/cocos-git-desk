const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { GitDesk } = require('../dist/git');

const work = path.resolve(__dirname, '../.test-work');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(work, 'cherry-pick-no-global-config');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['pipe', 'pipe', 'pipe'] }).toString('utf8').trimEnd();
const write = async (repo, name, content) => { await fs.mkdir(path.dirname(path.join(repo, name)), { recursive: true }); await fs.writeFile(path.join(repo, name), content); };
const read = (repo, name) => fs.readFile(path.join(repo, name), 'utf8');

// dev: a.txt, b.txt, a.txt.meta. topic adds new.txt and edits b.txt; conflict edits a.txt differently on both sides.
async function fixture(t) {
    await fs.mkdir(work, { recursive: true });
    const base = await fs.mkdtemp(path.join(work, 'cherry-pick-'));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const repo = path.join(base, 'project'); await fs.mkdir(repo);
    git(repo, 'init', '-b', 'dev'); git(repo, 'config', 'user.name', 'Tester'); git(repo, 'config', 'user.email', 't@example.invalid'); git(repo, 'config', 'commit.gpgSign', 'false'); git(repo, 'config', 'core.autocrlf', 'false');
    await write(repo, 'a.txt', 'a\n'); await write(repo, 'a.txt.meta', 'meta\n'); await write(repo, 'b.txt', 'b\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'initial');
    git(repo, 'switch', '-q', '-c', 'topic');
    await write(repo, 'new.txt', 'new\n'); await write(repo, 'b.txt', 'b topic\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'topic pick');
    const pick = git(repo, 'rev-parse', 'HEAD');
    await write(repo, 'a.txt', 'a topic\n'); git(repo, 'commit', '-am', 'topic conflict');
    const conflict = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'switch', '-q', 'dev');
    await write(repo, 'a.txt', 'a dev\n'); git(repo, 'commit', '-am', 'dev change');
    const editor = { calls: [] };
    const desk = new GitDesk(repo, path.join(base, 'cache'), {
        async checkEditor(change) { editor.calls.push(['check', change]); },
        async beforeWorktreeChange() { editor.calls.push(['before']); },
        async afterWorktreeChange() { editor.calls.push(['after']); },
    });
    return { repo, desk, editor, pick, conflict, head: git(repo, 'rev-parse', 'HEAD') };
}
async function prepare(f, fields) {
    const repo = (await f.desk.snapshot(true)).repositories.find(r => r.id === '.');
    return f.desk.prepare({ repo: '.', version: repo.version, action: 'cherryPick', ...fields });
}
async function waitTask(desk) { for (let i = 0; i < 400; i++) { const task = desk.task(); if (task && task.status !== 'running') return task; await new Promise(r => setTimeout(r, 25)); } throw new Error('task timeout'); }
async function execute(f, plan) { f.desk.execute(plan.token); return waitTask(f.desk); }

test('clean pick lands in the worktree unstaged and uncommitted, unrelated edits kept', async t => {
    const f = await fixture(t);
    await write(f.repo, 'unrelated.txt', 'local\n');
    const plan = await prepare(f, { revision: f.pick });
    assert.equal(plan.title, '挑拣提交到工作区');
    assert.deepEqual([...plan.paths].sort(), ['b.txt', 'new.txt']);
    assert.match(plan.warnings.join('\n'), /不暂存、不提交/);
    const task = await execute(f, plan);
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.head);
    assert.equal(git(f.repo, 'diff', '--cached', '--name-only'), '');
    assert.equal(await read(f.repo, 'b.txt'), 'b topic\n');
    assert.equal(await read(f.repo, 'new.txt'), 'new\n');
    assert.equal(await read(f.repo, 'unrelated.txt'), 'local\n');
    assert.deepEqual(git(f.repo, 'status', '--porcelain').split('\n').sort(), [' M b.txt', '?? new.txt', '?? unrelated.txt']);
    assert.equal(await fs.stat(path.join(git(f.repo, 'rev-parse', '--absolute-git-dir'), 'CHERRY_PICK_HEAD')).catch(() => null), null);
    assert.deepEqual(f.editor.calls.filter(c => c[0] !== 'check'), [['before'], ['after']]);
});

test('overlapping local edit (case-insensitive, .meta pair) refuses with no changes', async t => {
    const f = await fixture(t);
    await write(f.repo, 'b.txt', 'local edit\n');
    await assert.rejects(prepare(f, { revision: f.pick }), /重叠/);
    assert.equal(await read(f.repo, 'b.txt'), 'local edit\n');
    await assert.rejects(fs.stat(path.join(f.repo, 'new.txt')));
    git(f.repo, 'checkout', '--', 'b.txt');
    await write(f.repo, 'new.txt.meta', 'untracked meta\n');
    await assert.rejects(prepare(f, { revision: f.pick }), /重叠/);
});

test('conflicting pick refuses with the paths and writes nothing', async t => {
    const f = await fixture(t);
    const before = git(f.repo, 'status', '--porcelain');
    await assert.rejects(prepare(f, { revision: f.conflict }), /冲突.*a\.txt/);
    assert.equal(git(f.repo, 'status', '--porcelain'), before);
    assert.equal(await read(f.repo, 'a.txt'), 'a dev\n');
});

test('already contained or equivalent commit refuses', async t => {
    const f = await fixture(t);
    await assert.rejects(prepare(f, { revision: f.head }), /已包含/);
    git(f.repo, 'cherry-pick', f.pick);
    await assert.rejects(prepare(f, { revision: f.pick }), /等价|无需挑拣/);
    await assert.rejects(prepare(f, { revision: f.pick.slice(0, 10) }), /完整提交哈希/);
});

test('file becoming a directory lands; case-only rename refuses before writing', async t => {
    const f = await fixture(t);
    git(f.repo, 'switch', '-q', '-c', 'shape', f.head);
    git(f.repo, 'rm', '-q', 'b.txt'); await write(f.repo, 'b.txt/inner.txt', 'inner\n'); git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'file to dir');
    const shape = git(f.repo, 'rev-parse', 'HEAD');
    git(f.repo, 'mv', 'a.txt', 'A.txt'); git(f.repo, 'commit', '-qm', 'case only');
    const caseOnly = git(f.repo, 'rev-parse', 'HEAD');
    git(f.repo, 'switch', '-q', 'dev');
    await assert.rejects(prepare(f, { revision: caseOnly }), /仅大小写不同/);
    assert.equal(git(f.repo, 'status', '--porcelain'), '');
    const task = await execute(f, await prepare(f, { revision: shape }));
    assert.equal(task.status, 'success', task.log);
    assert.equal(await read(f.repo, 'b.txt/inner.txt'), 'inner\n');
    assert.equal(git(f.repo, 'diff', '--cached', '--name-only'), '');
});
