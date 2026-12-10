const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { GitDesk } = require('../dist/git');

const work = path.resolve(__dirname, '../.test-work');
process.env.GIT_ALLOW_PROTOCOL = 'file';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(work, 'submodule-conflict-no-global-config');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, timeout: 30000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['pipe', 'pipe', 'pipe'] }).toString('utf8').trimEnd();
const identity = repo => { git(repo, 'config', 'user.name', 'Git Desk Test'); git(repo, 'config', 'user.email', 'git-desk@example.invalid'); git(repo, 'config', 'commit.gpgSign', 'false'); };

// Submodule history: A -> B (theirs) and A -> C (ours) diverge; M merges both; D follows C only.
async function fixture(t) {
    await fs.mkdir(work, { recursive: true });
    const base = await fs.mkdtemp(path.join(work, 'submodule-conflict-'));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const sub = path.join(base, 'sub'), repo = path.join(base, 'project');
    await fs.mkdir(sub); git(sub, 'init', '-b', 'main'); identity(sub);
    const commit = async (name) => { await fs.writeFile(path.join(sub, name), name + '\n'); git(sub, 'add', name); git(sub, 'commit', '-m', name); return git(sub, 'rev-parse', 'HEAD'); };
    const A = await commit('a'), B = await commit('b');
    git(sub, 'checkout', '-q', A); const C = await commit('c');
    git(sub, 'merge', '-q', '--no-edit', B); const M = git(sub, 'rev-parse', 'HEAD');
    git(sub, 'checkout', '-q', C); const D = await commit('d');
    await fs.mkdir(repo); git(repo, 'init', '-b', 'dev'); identity(repo); git(repo, 'config', 'core.hooksPath', path.join(base, 'no-hooks'));
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'm');
    const module = path.join(repo, 'm'); git(module, 'checkout', '-q', A); git(repo, 'add', 'm'); git(repo, 'commit', '-qm', 'base');
    const desk = new GitDesk(repo, path.join(base, 'cache'), { async checkEditor() {}, async beforeWorktreeChange() {}, async afterWorktreeChange() {} });
    return { base, repo, module, desk, A, B, C, D, M };
}
// A real merge where the pointer conflicts: theirs moves to `theirs`, ours to `ours`; the submodule is then checked out at `checkout`.
function conflict(f, ours, theirs, checkout) {
    git(f.repo, 'switch', '-qc', 'incoming'); git(f.module, 'checkout', '-q', theirs); git(f.repo, 'add', 'm'); git(f.repo, 'commit', '-qm', 'theirs');
    git(f.repo, 'switch', '-q', 'dev'); git(f.module, 'checkout', '-q', ours); git(f.repo, 'add', 'm'); git(f.repo, 'commit', '-qm', 'ours');
    // Hide the submodule objects from the superproject so Git cannot fast-forward the pointer itself (as on the real project).
    const objects = path.join(git(f.module, 'rev-parse', '--absolute-git-dir'), 'objects'), hidden = objects + '.hidden';
    execFileSync('mv', [objects, hidden]);
    try { assert.throws(() => git(f.repo, 'merge', '--no-edit', 'incoming')); } finally { execFileSync('mv', [hidden, objects]); }
    git(f.module, 'checkout', '-q', checkout);
    assert.equal(git(f.repo, 'ls-files', '-u', '--', 'm').split('\n').length, 3, 'the pointer must conflict');
}
async function view(desk) { const diff = await desk.diff({ repo: '.', path: 'm', area: 'conflict' }); assert.ok(diff.conflict); return diff.conflict; }
async function request(desk, current, mode, commit) {
    const snapshot = await desk.snapshot(true);
    return { repo: '.', version: snapshot.repositories[0].version, action: 'resolveConflict', paths: ['m'], resolution: { path: 'm', version: current.version, mode, ...(commit ? { commit } : {}) } };
}
async function finish(desk, preview) {
    desk.execute(preview.token);
    const start = Date.now();
    while (desk.task().status === 'running') { if (Date.now() - start > 30000) throw new Error('timeout'); await new Promise(r => setTimeout(r, 15)); }
    return desk.task();
}
const indexOf = f => git(f.repo, 'ls-files', '-s', '--', 'm');

test('a diverged pointer resolves to a submodule checkout that contains both sides, leaving the merge, HEAD and checkout alone', async t => {
    const f = await fixture(t); conflict(f, f.C, f.B, f.M);
    const head = git(f.repo, 'rev-parse', 'HEAD'), mergeHead = git(f.repo, 'rev-parse', 'MERGE_HEAD');
    const current = await view(f.desk);
    assert.deepEqual(current.submodule.choices.map(c => [c.commit, c.source]), [[f.M, 'checkout']]);
    assert.equal(current.submodule.checkout, f.M); assert.equal(current.blockedReason, undefined);
    const page = await f.desk.agentDiffPage('.', { path: 'm', area: 'conflict', view: 'summary', offset: 0, limit: 1000 });
    assert.deepEqual(page.conflict.submodule, current.submodule, 'the Agent diff page carries the choices');
    const preview = await f.desk.prepare(await request(f.desk, current, 'submodule', f.M));
    assert.deepEqual(preview.paths, ['m']); assert.match(preview.description, new RegExp(f.M));
    const result = await finish(f.desk, preview); assert.equal(result.status, 'success', result.log);
    assert.equal(indexOf(f), `160000 ${f.M} 0\tm`);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head); assert.equal(git(f.repo, 'rev-parse', 'MERGE_HEAD'), mergeHead);
    assert.equal(git(f.module, 'rev-parse', 'HEAD'), f.M);
    git(f.repo, 'commit', '--no-edit'); assert.equal(git(f.repo, 'rev-parse', 'HEAD:m'), f.M);
});

test('when one side already contains the other that side is offered, and recording it keeps the checkout where it is', async t => {
    const f = await fixture(t); conflict(f, f.D, f.C, f.D);
    const current = await view(f.desk);
    assert.deepEqual(current.submodule.choices.map(c => [c.commit, c.source]), [[f.D, 'stage2']]);
    const result = await finish(f.desk, await f.desk.prepare(await request(f.desk, current, 'submodule', f.D)));
    assert.equal(result.status, 'success', result.log); assert.equal(indexOf(f), `160000 ${f.D} 0\tm`);
});

test('diverged sides without a checkout containing both stay blocked and nothing is written', async t => {
    const f = await fixture(t); conflict(f, f.C, f.B, f.C);
    const current = await view(f.desk), before = indexOf(f);
    assert.deepEqual(current.submodule.choices, []); assert.match(current.blockedReason, /互不包含/);
    for (const commit of [f.C, f.B, f.M]) await assert.rejects(f.desk.prepare(await request(f.desk, current, 'submodule', commit)));
    await assert.rejects(f.desk.prepare(await request(f.desk, current, 'content')), /子模块指针冲突/);
    assert.equal(indexOf(f), before);
});

test('a commit outside the offered choices, a non-submodule mode and a moved checkout are all refused', async t => {
    const f = await fixture(t); conflict(f, f.C, f.B, f.M);
    const current = await view(f.desk), before = indexOf(f);
    await assert.rejects(f.desk.prepare(await request(f.desk, current, 'submodule', f.A)), /不在可记录/);
    await assert.rejects(f.desk.prepare(await request(f.desk, current, 'stage2')));
    const preview = await f.desk.prepare(await request(f.desk, current, 'submodule', f.M));
    git(f.module, 'checkout', '-q', f.D);
    const result = await finish(f.desk, preview);
    assert.notEqual(result.status, 'success'); assert.equal(indexOf(f), before);
});

// Index stages written directly: stage 1 = base, 2 = ours, 3 = theirs, all gitlinks.
function stagesOf(f, base, ours, theirs) {
    const lines = [`0 ${'0'.repeat(40)}\tm\0`, `160000 ${base} 1\tm\0`, `160000 ${ours} 2\tm\0`, `160000 ${theirs} 3\tm\0`].join('');
    execFileSync('git', ['update-index', '-z', '--index-info'], { cwd: f.repo, input: lines });
}

test('a side that rolled the pointer back is blocked instead of being silently overwritten', async t => {
    const f = await fixture(t);
    git(f.module, 'checkout', '-q', f.D);
    stagesOf(f, f.C, f.D, f.A);
    const current = await view(f.desk);
    assert.deepEqual(current.submodule.choices, []); assert.match(current.blockedReason, /回退/);
    await assert.rejects(f.desk.prepare(await request(f.desk, current, 'submodule', f.D)));
});

test('a leftover grafts file in the submodule cannot fake a containing commit', async t => {
    const f = await fixture(t); conflict(f, f.C, f.B, f.C);
    const gitDir = git(f.module, 'rev-parse', '--absolute-git-dir');
    await fs.mkdir(path.join(gitDir, 'info'), { recursive: true });
    await fs.writeFile(path.join(gitDir, 'info', 'grafts'), `${f.C} ${f.B}\n`);
    const current = await view(f.desk);
    assert.deepEqual(current.submodule.choices, []); assert.match(current.blockedReason, /互不包含/);
});
