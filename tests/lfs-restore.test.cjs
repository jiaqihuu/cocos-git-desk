const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { GitDesk } = require('../dist/git');

const work = path.resolve(__dirname, '../.test-work');
process.env.GIT_ALLOW_PROTOCOL = 'file';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(work, 'lfs-no-global-config');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 30000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['pipe', 'pipe', 'pipe'] }).trimEnd();
let lfs = true; try { execFileSync('git', ['lfs', 'version'], { stdio: 'ignore' }); } catch { lfs = false; }
const content = Buffer.concat([Buffer.from('%YAML prefab\n'), Buffer.alloc(4096, 7)]), oid = createHash('sha256').update(content).digest('hex');

async function fixture(t) {
    await fs.mkdir(work, { recursive: true });
    const base = await fs.mkdtemp(path.join(work, 'lfs-'));
    t.after(async () => { await fs.rm(base, { recursive: true, force: true }); });
    const remote = path.join(base, 'remote.git'), repo = path.join(base, 'project');
    git(base, 'init', '--bare', '-b', 'dev', remote); git(base, 'init', '-b', 'dev', repo);
    for (const [k, v] of [['user.name', 'Git Desk Test'], ['user.email', 'git-desk@example.invalid'], ['commit.gpgSign', 'false'], ['core.hooksPath', path.join(base, 'no-hooks')]]) git(repo, 'config', k, v);
    git(repo, 'lfs', 'install', '--local'); git(repo, 'remote', 'add', 'origin', remote);
    await fs.writeFile(path.join(repo, '.gitattributes'), '*.prefab filter=lfs diff=lfs merge=lfs -text\n*.txt filter=custom\n');
    await fs.writeFile(path.join(repo, 'View.prefab'), content); await fs.writeFile(path.join(repo, 'note.txt'), 'note\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'initial'); git(repo, 'push', '-u', 'origin', 'dev');
    const desk = new GitDesk(repo, path.join(base, 'cache'), { async checkEditor() {}, async beforeWorktreeChange() {}, async afterWorktreeChange() {} });
    return { repo, desk };
}
async function perform(desk, action, args) {
    const snapshot = await desk.snapshot(true), preview = await desk.prepare({ repo: '.', version: snapshot.repositories[0].version, action, ...args });
    desk.execute(preview.token); const start = Date.now();
    while (desk.task().status === 'running') { if (Date.now() - start > 30000) throw new Error('task test timeout'); await new Promise(r => setTimeout(r, 15)); }
    assert.equal(desk.task().status, 'success', desk.task().log); return { preview, task: desk.task() };
}

test('discard restores a deleted LFS file with real content, not the pointer', { skip: !lfs && 'git-lfs not installed' }, async t => {
    const { repo, desk } = await fixture(t);
    assert.match(git(repo, 'cat-file', 'blob', 'HEAD:View.prefab'), /^version https:\/\/git-lfs/);
    await fs.unlink(path.join(repo, 'View.prefab'));
    const { preview } = await perform(desk, 'discardFiles', { paths: ['View.prefab'] });
    assert.match(JSON.stringify(preview), /LFS 文件：View\.prefab/);
    assert.ok((await fs.readFile(path.join(repo, 'View.prefab'))).equals(content)); assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('restoreFiles restores real LFS content from a commit; missing local object is refused before writing', { skip: !lfs && 'git-lfs not installed' }, async t => {
    const { repo, desk } = await fixture(t), revision = git(repo, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(repo, 'View.prefab'), 'changed'); git(repo, 'commit', '-am', 'change');
    await perform(desk, 'restoreFiles', { paths: ['View.prefab'], revision });
    assert.ok((await fs.readFile(path.join(repo, 'View.prefab'))).equals(content));
    git(repo, 'checkout', '--', 'View.prefab');
    await fs.rm(path.join(repo, '.git', 'lfs', 'objects', oid.slice(0, 2)), { recursive: true, force: true });
    const snapshot = await desk.snapshot(true);
    await assert.rejects(desk.prepare({ repo: '.', version: snapshot.repositories[0].version, action: 'restoreFiles', paths: ['View.prefab'], revision }), /lfsFetch/);
    assert.equal(await fs.readFile(path.join(repo, 'View.prefab'), 'utf8'), 'changed');
});

test('non-LFS custom filters are still refused', { skip: !lfs && 'git-lfs not installed' }, async t => {
    const { repo, desk } = await fixture(t);
    await fs.writeFile(path.join(repo, 'note.txt'), 'edited\n');
    const snapshot = await desk.snapshot(true);
    await assert.rejects(desk.prepare({ repo: '.', version: snapshot.repositories[0].version, action: 'discardFiles', paths: ['note.txt'] }), /自定义过滤器/);
});

test('LFS settings that make git-lfs write pointers are refused before writing', { skip: !lfs && 'git-lfs not installed' }, async t => {
    const { repo, desk } = await fixture(t);
    await fs.writeFile(path.join(repo, 'View.prefab'), 'user edit');
    for (const [setup, undo] of [[() => git(repo, 'config', 'lfs.fetchexclude', '*.prefab'), () => git(repo, 'config', '--unset', 'lfs.fetchexclude')], [() => git(repo, 'config', 'filter.lfs.process', 'git-lfs filter-process --skip'), () => git(repo, 'config', 'filter.lfs.process', 'git-lfs filter-process')]]) {
        setup(); const snapshot = await desk.snapshot(true);
        await assert.rejects(desk.prepare({ repo: '.', version: snapshot.repositories[0].version, action: 'discardFiles', paths: ['View.prefab'] }), /fetchexclude|--skip/);
        assert.equal(await fs.readFile(path.join(repo, 'View.prefab'), 'utf8'), 'user edit'); undo();
    }
});
