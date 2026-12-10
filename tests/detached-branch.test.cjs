const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const script = path.resolve(__dirname, '../scripts/update_all_current_branches.py');
const OLD = { GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' };
function git(cwd, ...args) { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
function gitAt(cwd, env, ...args) { return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
// The remote has main (newest) and, unless left out, an older dev; the clone sits on a detached HEAD.
async function fixture(t, { dev = true } = {}) {
    const parent = path.resolve(__dirname, '../.cache/test-detached-branch'); await fs.mkdir(parent, { recursive: true });
    const base = await fs.mkdtemp(path.join(parent, 'case-')), remote = path.join(base, 'remote.git'), seed = path.join(base, 'seed'), repo = path.join(base, 'project');
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    await fs.mkdir(seed); git(base, 'init', '--bare', remote); git(seed, 'init', '-b', 'main');
    git(seed, 'config', 'user.name', 'Git Desk Test'); git(seed, 'config', 'user.email', 'test@example.invalid');
    await fs.writeFile(path.join(seed, 'file.txt'), 'base\n'); git(seed, 'add', '.'); gitAt(seed, OLD, 'commit', '-m', 'initial');
    git(seed, 'remote', 'add', 'origin', remote);
    if (dev) { git(seed, 'branch', 'dev'); git(seed, 'push', 'origin', 'dev'); }
    await fs.writeFile(path.join(seed, 'file.txt'), 'newer\n'); git(seed, 'commit', '-am', 'newer on main'); git(seed, 'push', '-u', 'origin', 'main');
    git(base, 'clone', '--branch', 'main', remote, repo); git(repo, 'checkout', '-q', '--detach');
    if (dev) git(repo, 'branch', '-q', '-D', 'main');
    return { base, remote, repo };
}
function target(repo) {
    const code = 'import sys\nfrom pathlib import Path\nsys.path.insert(0, sys.argv[1])\nimport update_all_current_branches as p\nprint("\\t".join(p.detached_target(Path(sys.argv[2]), "x")))';
    const out = execFileSync('python3', ['-B', '-c', code, path.dirname(script), repo], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n');
    const [branch, source] = out.at(-1).split('\t'); return { branch, source, log: out.slice(0, -1).join('\n') };
}

test('a detached HEAD prefers dev over a newer branch', async t => {
    const f = await fixture(t), chosen = target(f.repo);
    assert.equal(chosen.branch, 'dev'); assert.match(chosen.source, /优先分支/);
});
test('without dev a detached HEAD still takes the branch with the newest commit', async t => {
    const f = await fixture(t, { dev: false }), chosen = target(f.repo);
    assert.equal(chosen.branch, 'main'); assert.equal(chosen.source, '最新提交所在分支');
    assert.match(chosen.log, /优先分支.*dev 在本地和远端都不存在，跳过/);
});
test('gitdesk.preferredBranch names another branch, and an empty value switches the preference off', async t => {
    const f = await fixture(t);
    git(f.repo, 'config', 'gitdesk.preferredBranch', 'main'); assert.equal(target(f.repo).branch, 'main');
    git(f.repo, 'config', 'gitdesk.preferredBranch', ''); const off = target(f.repo);
    assert.equal(off.branch, 'main'); assert.equal(off.source, '最新提交所在分支');
    git(f.repo, 'config', 'gitdesk.preferredBranch', '-bad..name'); assert.equal(target(f.repo).branch, 'main');
});
test('the branch .gitmodules names for a submodule wins over dev', async t => {
    const f = await fixture(t), host = path.join(f.base, 'host');
    git(f.base, 'init', '-b', 'main', host); git(host, 'config', 'user.name', 'Git Desk Test'); git(host, 'config', 'user.email', 'test@example.invalid');
    git(host, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-b', 'main', f.remote, 'deps/lib'); git(host, 'commit', '-qm', 'add module');
    const child = path.join(host, 'deps/lib'); git(child, 'checkout', '-q', '--detach');
    const chosen = target(child); assert.equal(chosen.branch, 'main'); assert.match(chosen.source, /\.gitmodules/);
    git(host, 'config', '--file', '.gitmodules', '--unset', 'submodule.deps/lib.branch'); assert.equal(target(child).branch, 'dev');
});
test('the Fork command line attaches a detached HEAD to dev', async t => {
    const f = await fixture(t), out = execFileSync('python3', ['-B', script, '--repo', f.repo, '--apply'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(out, /游离 HEAD -> 优先分支.* dev/);
    assert.equal(git(f.repo, 'branch', '--show-current'), 'dev'); assert.equal(git(f.repo, 'rev-parse', 'HEAD'), git(f.repo, 'rev-parse', 'origin/dev'));
});
test('a detached repository is a remembered note, not a warning shown on every update', async t => {
    const f = await fixture(t), { GitDesk } = require('../dist/git');
    const desk = new GitDesk(f.repo, path.join(f.base, 'cache'), { async checkEditor() {}, async beforeWorktreeChange() {}, async afterWorktreeChange() {} });
    const version = (await desk.snapshot(true)).repositories[0].version, plan = await desk.prepare({ repo: '.', action: 'updateAll', version });
    const note = plan.warnings.find(text => /游离 HEAD/.test(text) && /dev/.test(text));
    assert.ok(note); assert.ok(plan.generalWarnings.includes(note));
    assert.ok(!plan.warnings.some(text => text.startsWith('本次仓库状态')));
    const again = await desk.prepare({ repo: '.', action: 'updateAll', version });
    assert.ok(again.generalWarnings.includes(note), 'same text on the next preview, so an acknowledgement still holds');
});
