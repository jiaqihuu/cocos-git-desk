const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { GitDesk } = require('../dist/git');
const { WorkspaceContexts } = require('../dist/contexts');

// Isolated contexts: setUpstream is offered there, and an action that is not answers CAPABILITY_MISSING.
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' }, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const ok = reply => { assert.equal(reply.ok, true, JSON.stringify(reply)); return reply.data.result; };
async function fixture(t) {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'git-desk-worktree-context-')));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const repo = path.join(base, 'repo'); await fs.mkdir(repo);
    git(repo, 'init', '-b', 'dev'); git(repo, 'config', 'user.name', 'Fixture'); git(repo, 'config', 'user.email', 'fixture@example.invalid'); git(repo, 'config', 'commit.gpgSign', 'false');
    await fs.writeFile(path.join(repo, 'file.txt'), 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
    let manager;
    const service = new GitDesk(repo, path.join(base, 'cache'), { checkEditor: async () => {}, assertAvailable: () => { if (manager?.externallyBusy()) throw Error('other context busy'); }, beforeWorktreeChange: async () => {}, afterWorktreeChange: async () => {} });
    manager = new WorkspaceContexts(service, async () => ({}), undefined, { queueMs: 300 });
    const call = (op, args = {}, context = 'creator') => manager.handle('.', { kind: 'agent', protocol: 1, op, ...args }, context);
    return { base, repo, service, manager, call, head: git(repo, 'rev-parse', 'HEAD') };
}
async function settle(read) {
    for (let n = 0; n < 500 && read()?.status === 'running'; n++) await new Promise(resolve => setTimeout(resolve, 10));
    const task = read(); assert.equal(task.status, 'success', task.log); return task;
}
async function isolated(f) {
    const destination = path.join(f.base, 'isolated space');
    const plan = ok(await f.call('worktreePrepare', { mode: 'create', path: destination, branch: 'codex/test', revision: f.head }));
    ok(await f.call('worktreeExecute', { token: plan.token, digest: plan.digest }));
    await settle(() => f.manager.worktrees.task);
    return ok(await f.call('contexts')).contexts[0];
}

test('an isolated context sets its branch upstream; the Creator branch and checkout stay as they were', async t => {
    const f = await fixture(t), c = await isolated(f);
    const remote = path.join(f.base, 'remote.git'); git(f.base, 'init', '--bare', '-b', 'dev', remote);
    git(f.repo, 'remote', 'add', 'origin', remote); git(c.root, 'push', 'origin', 'codex/test');
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'creator dirty\n');
    const creatorStatus = git(f.repo, 'status', '--porcelain');
    const caps = ok(await f.call('capabilities', {}, c.id));
    assert.ok(caps.workspaces.isolatedActions.includes('setUpstream'));
    const service = await f.manager.service(c.id);
    const version = (await service.snapshot(true)).repositories[0].version;
    const operation = { action: 'setUpstream', version, branch: 'codex/test', revision: git(c.root, 'rev-parse', 'HEAD'), remoteBranch: 'refs/remotes/origin/codex/test', upstreamRevision: git(c.root, 'rev-parse', 'refs/remotes/origin/codex/test') };
    const prepared = ok(await f.call('prepare', { operation }, c.id));
    ok(await f.call('execute', { token: prepared.plan.token, digest: prepared.digest }, c.id));
    await settle(() => service.task());
    assert.equal(git(c.root, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/codex/test');
    assert.throws(() => git(f.repo, 'rev-parse', '--abbrev-ref', 'dev@{upstream}'), 'the Creator branch got no upstream');
    assert.equal(git(f.repo, 'status', '--porcelain'), creatorStatus);
});

test('an action the isolated context does not offer answers CAPABILITY_MISSING and names the gap', async t => {
    const f = await fixture(t), c = await isolated(f);
    const service = await f.manager.service(c.id);
    const version = (await service.snapshot(true)).repositories[0].version;
    const reply = await f.call('prepare', { operation: { action: 'createTag', version, tag: 'v1', revision: f.head } }, c.id);
    assert.equal(reply.ok, false); assert.equal(reply.code, 'CAPABILITY_MISSING');
    assert.equal(reply.missing, 'isolatedActions:createTag');
    assert.equal(reply.mayHaveSideEffects, false);
    assert.match(reply.error, /createTag/); assert.match(reply.error, /不要改用裸 Git/);
    assert.equal(git(c.root, 'tag'), '', 'nothing was created');
    // Other failures keep their own code.
    const unknown = await f.call('prepare', { operation: { action: 'setUpstream', version } }, 'missing-context');
    assert.equal(unknown.ok, false); assert.equal(unknown.code, 'CONTEXT_OPERATION_FAILED');
});

test('an isolated context cannot set the upstream of a branch it does not have checked out', async t => {
    const f = await fixture(t), c = await isolated(f);
    const remote = path.join(f.base, 'remote.git'); git(f.base, 'init', '--bare', '-b', 'dev', remote);
    git(f.repo, 'branch', 'idle'); git(f.repo, 'remote', 'add', 'origin', remote); git(f.repo, 'push', 'origin', 'idle', 'dev');
    const service = await f.manager.service(c.id);
    const version = (await service.snapshot(true)).repositories[0].version;
    for (const branch of ['idle', 'dev']) {
        const operation = { action: 'setUpstream', version, branch, revision: git(f.repo, 'rev-parse', branch), remoteBranch: 'refs/remotes/origin/' + branch, upstreamRevision: git(f.repo, 'rev-parse', 'refs/remotes/origin/' + branch) };
        const reply = await f.call('prepare', { operation }, c.id);
        assert.equal(reply.ok, false, branch); assert.match(reply.error, /只能设置本工作区当前分支（codex\/test）的上游/);
        // Refused before anything was written: its own code, nothing to refresh, safe to report as unchanged.
        assert.equal(reply.code, 'CONTEXT_SCOPE_REFUSED', branch); assert.equal(reply.mayHaveSideEffects, false, branch); assert.equal(reply.refreshRequired, false, branch);
        assert.equal(reply.currentBranch, 'codex/test');
        assert.throws(() => git(f.repo, 'rev-parse', '--abbrev-ref', branch + '@{upstream}'), branch + ' got no upstream');
    }
    // The Creator context still manages an idle branch as before.
    const own = { action: 'setUpstream', version: (await f.service.snapshot(true)).repositories[0].version, branch: 'idle', revision: git(f.repo, 'rev-parse', 'idle'), remoteBranch: 'refs/remotes/origin/idle', upstreamRevision: git(f.repo, 'rev-parse', 'refs/remotes/origin/idle') };
    ok(await f.call('prepare', { operation: own }));
});

test('a misspelled or malformed action in an isolated context gets the same code as in creator, not CAPABILITY_MISSING', async t => {
    const f = await fixture(t), c = await isolated(f);
    const service = await f.manager.service(c.id);
    const version = (await service.snapshot(true)).repositories[0].version, creatorVersion = (await f.service.snapshot(true)).repositories[0].version;
    for (const [action, code] of [['commitSelect', 'UNSUPPORTED_ACTION'], [undefined, 'INVALID_REQUEST'], [42, 'INVALID_REQUEST']]) {
        const isolatedReply = await f.call('prepare', { operation: { action, version } }, c.id);
        const creatorReply = await f.call('prepare', { operation: { action, version: creatorVersion } });
        assert.equal(isolatedReply.ok, false, String(action)); assert.equal(isolatedReply.code, code, String(action) + ': ' + isolatedReply.error);
        assert.equal(creatorReply.code, code, String(action));
        assert.equal(isolatedReply.missing, undefined); assert.equal(isolatedReply.mayHaveSideEffects, false, String(action));
    }
    const notObject = await f.call('prepare', { operation: 'setUpstream' }, c.id);
    assert.equal(notObject.code, 'INVALID_REQUEST'); assert.equal(notObject.mayHaveSideEffects, false);
});
