const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { GitDesk } = require('../dist/git');
const { AgentBridge } = require('../dist/agent');
const { TaskScopeStore } = require('../dist/task-scope');
const { mcpQuery } = require('../dist/mcp-bridge');
const { runHeadless, HEADLESS_TOOLS } = require('../dist/headless');

// git_desk_task_rebase：HEAD 换了（换分支、rebase、重放）之后，只在能证明任务内容没被外来提交或 Git 操作动过时迁移锚点；
// 原始基线和分类保留，拒绝时逐路径给原因；自始至终不碰工作区和暂存区。

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const host = { checkEditor: async () => {}, beforeWorktreeChange: async () => {}, afterWorktreeChange: async () => {} };
const identity = cwd => { git(cwd, 'config', 'user.name', 'Fixture'); git(cwd, 'config', 'user.email', 'fixture@example.invalid'); };

// 带远端的仓库：repo 跟踪 origin/dev，other 是另一份克隆，用来往上游推提交。
async function fixture(t) {
    const base = await fs.mkdtemp(path.resolve(__dirname, '../.cache/task-rebase-'));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const remote = path.join(base, 'remote.git'), repo = path.join(base, 'repo'), other = path.join(base, 'other');
    git(base, 'init', '--bare', '-b', 'dev', remote);
    await fs.mkdir(repo); git(repo, 'init', '-b', 'dev'); identity(repo);
    for (const [name, text] of [['existing.txt', 'base\n'], ['own.txt', 'one\ntwo\nthree\n'], ['two.txt', 'a\nb\nc\nd\ne\nf\n'], ['up.txt', 'up\n']]) await fs.writeFile(path.join(repo, name), text);
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
    git(repo, 'remote', 'add', 'origin', remote); git(repo, 'push', '-u', 'origin', 'dev');
    git(base, 'clone', '-b', 'dev', remote, other); identity(other);
    const cache = path.join(base, 'cache');
    const service = new GitDesk(repo, cache, host);
    const agent = new AgentBridge(service, async () => ({}));
    const call = (op, args = {}) => agent.handle('.', { kind: 'agent', protocol: 1, op, ...args });
    const record = id => fs.readFile(path.join(cache, 'agent-tasks', id + '.json'), 'utf8').then(JSON.parse);
    // 上游提交：在另一份克隆里改文件并推上去，再在 repo 里 fetch。
    const upstream = async (files, message) => {
        git(other, 'pull', '--ff-only');
        for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(other, name), text);
        git(other, 'add', '.'); git(other, 'commit', '-m', message); git(other, 'push');
        git(repo, 'fetch', 'origin');
    };
    // 经 Git Desk 带 taskId 提交（任务记录里会有这笔提交），和真实流程一样。
    const commit = async (taskId, paths, message) => {
        const status = (await service.snapshot(true)).repositories[0];
        const preview = await call('prepare', { taskId, operation: { action: 'commitSelected', version: status.version, paths, message } });
        assert.equal(preview.ok, true, JSON.stringify(preview));
        const started = await call('execute', { token: preview.data.result.plan.token, digest: preview.data.result.digest });
        assert.equal(started.ok, true, JSON.stringify(started));
        for (let n = 0; n < 500 && service.task()?.status === 'running'; n++) await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(service.task().status, 'success', service.task().log);
    };
    // 工作区和暂存区的完整快照：调用前后必须一模一样。
    const scene = () => [git(repo, 'status', '--porcelain=v1', '-uall'), git(repo, 'diff'), git(repo, 'diff', '--cached'), git(repo, 'rev-parse', 'HEAD')].join('\n---\n');
    return { base, repo, other, cache, service, call, record, upstream, commit, scene };
}
const codes = result => result.refusals.map(item => item.code + ' ' + (item.path || ''));

test('a new branch at the anchor commit continues directly and task_rebase records the new branch', async t => {
    const f = await fixture(t);
    const task = await f.service.scopeStart('.', 'branch', ['own.txt']);
    await fs.writeFile(path.join(f.repo, 'own.txt'), 'task work\n');
    git(f.repo, 'switch', '-c', 'feature');
    let review = await f.service.scopeReview('.', task.id, ['own.txt']);
    assert.equal(review.canContinue, true); assert(!review.blockers.some(item => item.code === 'HEAD_CHANGED'));
    const before = f.scene();
    const reply = await f.call('scopeRebase', { id: task.id });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    const result = reply.data.result;
    assert.equal(result.rebased, true); assert.equal(result.kind, 'branch'); assert.equal(result.canContinue, true);
    assert.deepEqual(result.from, { head: git(f.repo, 'rev-parse', 'HEAD'), branch: 'dev' });
    assert.deepEqual(result.to, { head: git(f.repo, 'rev-parse', 'HEAD'), branch: 'feature' });
    assert.equal(f.scene(), before);
    const saved = await f.record(task.id);
    assert.equal(saved.baseline.branch, 'dev'); assert.deepEqual(saved.continuation, result.to); assert.equal(saved.rebases.length, 1);
    // 迁移后新分支上的无关快进照常延续。
    await fs.writeFile(path.join(f.repo, 'side.txt'), 'side\n'); git(f.repo, 'add', 'side.txt'); git(f.repo, 'commit', '-m', 'unrelated on feature');
    review = await f.service.scopeReview('.', task.id, ['own.txt']);
    assert.equal(review.canContinue, true); assert.equal(review.canProceed, true, JSON.stringify(review.blockers));
    // 已能延续时再调用不写记录。
    const again = await f.call('scopeRebase', { id: task.id });
    assert.equal(again.data.result.rebased, false); assert.equal(again.data.result.canContinue, true);
    assert.equal((await f.record(task.id)).rebases.length, 1);
});

test('rebasing onto upstream with replayed task and unrelated commits migrates and keeps classifications', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.repo, 'existing.txt'), 'user edit before the task\n');
    const task = await f.service.scopeStart('.', 'rebase', ['own.txt', 'two.txt', 'two.txt.meta']);
    const original = (await f.record(task.id)).baseline;
    await fs.writeFile(path.join(f.repo, 'own.txt'), 'one\ntwo\nthree\ntask\n');
    await f.commit(task.id, ['own.txt'], 'task commit');
    // 锚点是最后一次任务写入时的 HEAD（这里是任务提交）；之后的无关快进不挪锚点。
    const anchor = git(f.repo, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(f.repo, 'note.txt'), 'note\n'); git(f.repo, 'add', 'note.txt'); git(f.repo, 'commit', '-m', 'unrelated local');
    await fs.writeFile(path.join(f.repo, 'two.txt'), 'a\nb\nc\nd\ne\nf\ntask edit\n');
    // 上游既有无关提交，也有改到任务关联路径（新 .meta）的提交；后者也算上游，照样放行。
    await f.upstream({ 'up.txt': 'up changed\n', 'two.txt.meta': '{"uuid":"x"}\n' }, 'upstream work');
    git(f.repo, 'rebase', '--autostash', 'origin/dev');
    const head = git(f.repo, 'rev-parse', 'HEAD');
    assert.notEqual(anchor, head);
    let review = await f.service.scopeReview('.', task.id, []);
    assert.equal(review.canContinue, false); assert(review.blockers.some(item => item.code === 'HEAD_CHANGED'));
    assert.match(review.blockers.find(item => item.code === 'HEAD_CHANGED').message, /git_desk_task_rebase/);
    const before = f.scene();
    const reply = await f.call('scopeRebase', { id: task.id });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    const result = reply.data.result;
    assert.equal(result.rebased, true, JSON.stringify(result)); assert.equal(result.kind, 'history');
    assert.deepEqual(result.from, { head: anchor, branch: 'dev' }); assert.deepEqual(result.to, { head, branch: 'dev' });
    assert.deepEqual(result.sources, { upstream: 1, task: 0, replayed: 1, unrelated: 1, merges: 0 });
    assert.deepEqual(result.upstreamRefs, ['refs/remotes/origin/dev']);
    assert.equal(f.scene(), before, 'worktree and index untouched');
    const saved = await f.record(task.id);
    assert.deepEqual(saved.baseline, original); assert.equal(saved.commits.length, 1);
    assert.deepEqual(saved.rebases.map(item => [item.kind, item.from.head, item.to.head]), [['history', anchor, head]]);
    review = await f.service.scopeReview('.', task.id, ['two.txt']);
    assert.equal(review.canContinue, true); assert.equal(review.canProceed, true, JSON.stringify(review.blockers));
    assert.equal(review.files.find(item => item.path === 'existing.txt').classification, 'preExisting');
    assert.equal(review.files.find(item => item.path === 'two.txt').classification, 'observedSinceStart');
    // 迁移后照常提交，任务继续记录提交。
    await f.commit(task.id, ['two.txt'], 'second task commit');
    assert.equal((await f.record(task.id)).commits.length, 2);
});

test('a merge of upstream that keeps one parent per task path migrates; a merge that rewrites a task path is refused', async t => {
    const f = await fixture(t);
    const task = await f.service.scopeStart('.', 'merge', ['two.txt', 'own.txt']);
    await fs.writeFile(path.join(f.repo, 'note.txt'), 'note\n'); git(f.repo, 'add', 'note.txt'); git(f.repo, 'commit', '-m', 'unrelated local');
    await f.service.scopeReview('.', task.id, []);
    await f.upstream({ 'two.txt': 'a\nb\nc\nd\ne\nf\nupstream\n' }, 'upstream touches a task file');
    git(f.repo, 'merge', '--no-ff', '-m', 'merge upstream', 'origin/dev');
    let reply = await f.call('scopeRebase', { id: task.id });
    assert.equal(reply.data.result.rebased, true, JSON.stringify(reply.data.result));
    assert.deepEqual(reply.data.result.sources, { upstream: 1, task: 0, replayed: 0, unrelated: 1, merges: 1 });
    // 合并时另改任务文件：合并结果和两个父提交都不同。
    git(f.repo, 'switch', '-c', 'side', 'HEAD~1'); await fs.writeFile(path.join(f.repo, 'side.txt'), 'side\n'); git(f.repo, 'add', 'side.txt'); git(f.repo, 'commit', '-m', 'side');
    git(f.repo, 'switch', 'dev'); git(f.repo, 'merge', '--no-ff', '--no-commit', 'side');
    await fs.writeFile(path.join(f.repo, 'own.txt'), 'evil resolution\n'); git(f.repo, 'add', 'own.txt'); git(f.repo, 'commit', '-m', 'evil merge');
    const before = f.scene(), saved = JSON.stringify(await f.record(task.id));
    reply = await f.call('scopeRebase', { id: task.id });
    const result = reply.data.result;
    assert.equal(result.rebased, false); assert.equal(result.canContinue, false);
    assert.deepEqual(codes(result), ['MERGE_RESOLUTION own.txt']);
    assert.equal(result.refusals[0].commit, git(f.repo, 'rev-parse', 'HEAD'));
    assert.equal(f.scene(), before); assert.equal(JSON.stringify(await f.record(task.id)), saved, 'task record unchanged');
});

test('foreign commits, dropped task commits and rewritten dirty task files are refused path by path without writes', async t => {
    const f = await fixture(t);
    const task = await f.service.scopeStart('.', 'refuse', ['own.txt', 'two.txt']);
    // 1. 任务外的人提交了任务文件。
    await fs.writeFile(path.join(f.repo, 'own.txt'), 'someone else\n'); git(f.repo, 'add', 'own.txt'); git(f.repo, 'commit', '-m', 'external overlap');
    const foreign = git(f.repo, 'rev-parse', 'HEAD');
    let before = f.scene(), saved = JSON.stringify(await f.record(task.id));
    let result = (await f.call('scopeRebase', { id: task.id })).data.result;
    assert.equal(result.rebased, false); assert.deepEqual(codes(result), ['FOREIGN_COMMIT own.txt']); assert.equal(result.refusals[0].commit, foreign);
    assert.match(result.note, /没有迁移/); assert.equal(f.scene(), before); assert.equal(JSON.stringify(await f.record(task.id)), saved);
    git(f.repo, 'reset', '--hard', 'HEAD~1');
    assert.equal((await f.call('scopeRebase', { id: task.id })).data.result.canContinue, true);
    // 2. 本任务提交被 reset 丢掉。
    await fs.writeFile(path.join(f.repo, 'own.txt'), 'task\n');
    await f.commit(task.id, ['own.txt'], 'task commit');
    const dropped = git(f.repo, 'rev-parse', 'HEAD');
    git(f.repo, 'reset', '--hard', 'HEAD~1');
    result = (await f.call('scopeRebase', { id: task.id })).data.result;
    assert.deepEqual(codes(result), ['DROPPED_COMMIT own.txt']); assert.equal(result.refusals[0].commit, dropped);
    git(f.repo, 'reset', '--hard', dropped);
    // 3. 上游改了任务文件，autostash 把未提交的任务改动合并到了新版本上：工作区可能被动过。
    await fs.writeFile(path.join(f.repo, 'two.txt'), 'a\nb\nc\nd\ne\nf\ntask edit\n');
    await f.upstream({ 'two.txt': 'upstream\na\nb\nc\nd\ne\nf\n' }, 'upstream touches two');
    git(f.repo, 'rebase', '--autostash', 'origin/dev');
    assert.equal(git(f.repo, 'diff', '--name-only'), 'two.txt');
    before = f.scene(); saved = JSON.stringify(await f.record(task.id));
    result = (await f.call('scopeRebase', { id: task.id })).data.result;
    assert.deepEqual(codes(result), ['WORKTREE_UNCERTAIN two.txt']);
    assert.equal(result.sources.upstream, 1); assert.equal(result.sources.replayed, 1);
    assert.equal(f.scene(), before); assert.equal(JSON.stringify(await f.record(task.id)), saved);
    // 改动提交（或另行处理）后再调用就能迁移。
    git(f.repo, 'stash');
    assert.equal((await f.call('scopeRebase', { id: task.id })).data.result.rebased, true);
});

test('a recorded task commit cherry-picked onto the branch matches by patch-id', async t => {
    const f = await fixture(t);
    const task = await f.service.scopeStart('.', 'patch-id', ['own.txt']);
    const anchor = git(f.repo, 'rev-parse', 'HEAD');
    git(f.repo, 'switch', '-c', 'side');
    await fs.writeFile(path.join(f.repo, 'own.txt'), 'one\ntwo\nthree\nside\n'); git(f.repo, 'add', 'own.txt'); git(f.repo, 'commit', '-m', 'task work elsewhere');
    const side = git(f.repo, 'rev-parse', 'HEAD');
    git(f.repo, 'switch', 'dev');
    // 任务记录里登记了这笔提交（锚点不在它之后），当前分支上是它的 cherry-pick。
    const file = path.join(f.cache, 'agent-tasks', task.id + '.json'), item = JSON.parse(await fs.readFile(file, 'utf8'));
    item.commits = [{ at: new Date().toISOString(), from: anchor, head: side, branch: 'side', paths: ['own.txt'], kind: 'commit' }];
    await fs.writeFile(file, JSON.stringify(item));
    git(f.repo, 'cherry-pick', side);
    assert.equal((await f.service.scopeReview('.', task.id, [])).canContinue, false);
    const result = (await f.call('scopeRebase', { id: task.id })).data.result;
    assert.equal(result.rebased, true, JSON.stringify(result)); assert.equal(result.sources.task, 1);
    // 同样的改动但内容不同（patch-id 不同）就不认。
    await fs.writeFile(path.join(f.repo, 'own.txt'), 'other\n'); git(f.repo, 'commit', '-am', 'not the task patch');
    assert.deepEqual(codes((await f.call('scopeRebase', { id: task.id })).data.result), ['FOREIGN_COMMIT own.txt']);
});

test('detached HEAD, operations in progress, wrong repository and a moved anchor are refused', async t => {
    const f = await fixture(t);
    const task = await f.service.scopeStart('.', 'guards', ['own.txt']);
    await fs.writeFile(path.join(f.repo, 'note.txt'), 'n\n'); git(f.repo, 'add', 'note.txt'); git(f.repo, 'commit', '-m', 'n');
    git(f.repo, 'switch', '--detach', 'HEAD~1');
    assert.deepEqual(codes((await f.call('scopeRebase', { id: task.id })).data.result), ['DETACHED_HEAD ']);
    git(f.repo, 'switch', 'dev');
    // 冲突中的 cherry-pick：有进行中的操作就不核对。
    git(f.repo, 'switch', '-c', 'conflict', 'HEAD~1'); await fs.writeFile(path.join(f.repo, 'note.txt'), 'other\n'); git(f.repo, 'add', 'note.txt'); git(f.repo, 'commit', '-m', 'c');
    git(f.repo, 'switch', 'dev');
    assert.throws(() => git(f.repo, 'cherry-pick', 'conflict'));
    assert.deepEqual(codes((await f.call('scopeRebase', { id: task.id })).data.result), ['OPERATION_IN_PROGRESS ']);
    git(f.repo, 'cherry-pick', '--abort');
    const wrong = await f.call('scopeRebase', { id: task.id, repo: 'missing' });
    assert.equal(wrong.ok, false);
    const unknown = await f.call('scopeRebase', { id: '00000000-0000-0000-0000-000000000000' });
    assert.equal(unknown.ok, false);
    assert.equal((await f.call('scopeRebase', {})).ok, false);
    // 存储层：锚点在核对之后被别的写入挪过，就不写。
    const store = new TaskScopeStore(path.join(f.base, 'store'), path.resolve(f.repo));
    const state = { repo: '.', head: 'a'.repeat(40), branch: 'dev', version: 'v', files: [] };
    const stored = await store.start(state, 'store', ['own.txt']);
    await assert.rejects(store.rebase({ ...state, head: 'b'.repeat(40) }, stored.id, { head: 'c'.repeat(40), branch: 'dev' }, 'history'), /锚点已变化/);
    await assert.rejects(store.rebase({ ...state, head: 'b'.repeat(40), branch: '' }, stored.id, { head: 'a'.repeat(40), branch: 'dev' }, 'history'), /有名分支/);
    const entry = await store.rebase({ ...state, head: 'b'.repeat(40) }, stored.id, { head: 'a'.repeat(40), branch: 'dev' }, 'history', { upstream: 1, task: 0, replayed: 0, unrelated: 0, merges: 0 });
    assert.equal(entry.to.head, 'b'.repeat(40));
    assert.equal(await store.continuable(stored.id, { repo: '.', head: 'b'.repeat(40), branch: 'dev' }), true);
    // 损坏的迁移记录不被当成有效任务。
    const file = path.join(f.base, 'store', 'agent-tasks', stored.id + '.json'), item = JSON.parse(await fs.readFile(file, 'utf8'));
    item.rebases[0].kind = 'other'; await fs.writeFile(file, JSON.stringify(item));
    await assert.rejects(store.paths(stored.id), /迁移记录损坏/);
});

test('the MCP tool maps to scopeRebase, is catalogued as a non-destructive write and runs headless', async t => {
    assert.deepEqual(mcpQuery('git_desk_task_rebase', { id: 'x' }).query, { id: 'x', kind: 'agent', protocol: 1, op: 'scopeRebase' });
    assert.throws(() => mcpQuery('git_desk_task_rebase', { id: 'x', paths: [] }), /未知参数/);
    const tool = require('../static/mcp-tools.core.json').find(item => item.name === 'git_desk_task_rebase');
    assert.equal(tool.annotations.readOnlyHint, false); assert.equal(tool.annotations.destructiveHint, false);
    assert.deepEqual(tool.inputSchema.required, ['id']);
    assert(HEADLESS_TOOLS.includes('git_desk_task_rebase'));
    // 无头模式：Creator 不在线时也能迁移（只写任务记录，与 Creator 共用）。
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'git-desk-rebase-headless-')));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const extension = path.join(base, 'extensions/cocos-git-desk');
    await fs.mkdir(extension, { recursive: true });
    await fs.writeFile(path.join(extension, 'package.json'), '{"name":"cocos-git-desk"}\n');
    await fs.writeFile(path.join(extension, '.gitignore'), '.cache/\n');
    git(base, 'init', '-b', 'dev'); identity(base);
    await fs.writeFile(path.join(base, 'own.txt'), 'base\n'); git(base, 'add', '.'); git(base, 'commit', '-m', 'base');
    const call = (name, args = {}) => runHeadless({ project: base, name, arguments: args });
    const started = await call('git_desk_task_start', { title: 't', paths: ['own.txt'] });
    assert.equal(started.ok, true, JSON.stringify(started));
    git(base, 'switch', '-c', 'feature');
    const reply = await call('git_desk_task_rebase', { id: started.data.result.id });
    assert.equal(reply.ok, true, JSON.stringify(reply)); assert.equal(reply.mode, 'headless');
    assert.equal(reply.data.result.rebased, true); assert.equal(reply.data.result.kind, 'branch');
    assert.equal(reply.data.editorState, 'unknown');
});
