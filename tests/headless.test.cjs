const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { GitDesk } = require('../dist/git');
const { AgentBridge } = require('../dist/agent');
const { TaskScopeStore } = require('../dist/task-scope');
const { withTaskLock, taskLockPath, TaskStoreLockedError } = require('../dist/task-lock');
const { runHeadless, HEADLESS_TOOLS } = require('../dist/headless');

// 无头模式：Creator 连不上时只读查询、任务基线和提交检查照常可用，任务记录与 Creator 共用并经跨进程锁写入；
// 写操作受离线动作、路径和文件类型限制。

const dist = path.resolve(__dirname, '../dist');
const adapter = path.resolve(__dirname, '../scripts/git-desk-mcp.py');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
// 本机能找到的老解释器（macOS 自带 3.9）也要跑得动适配器。
const interpreters = [...new Set(['/usr/bin/python3', 'python3'].filter(command => spawnSync(command, ['-c', 'pass']).status === 0))];

// 一个装了 Git Desk 的最小工程：extensions/cocos-git-desk/dist 链到当前编译结果，.cache 按扩展的忽略规则不进状态。
async function project(t) {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'git-desk-headless-')));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const extension = path.join(base, 'extensions/cocos-git-desk');
    await fs.mkdir(extension, { recursive: true });
    await fs.writeFile(path.join(extension, 'package.json'), '{"name":"cocos-git-desk"}\n');
    await fs.writeFile(path.join(extension, '.gitignore'), '.cache/\ndist\n');
    await fs.symlink(dist, path.join(extension, 'dist'));
    git(base, 'init', '-b', 'dev'); git(base, 'config', 'user.name', 'Fixture'); git(base, 'config', 'user.email', 'fixture@example.invalid');
    await fs.writeFile(path.join(base, 'existing.txt'), 'base\n');
    git(base, 'add', '.'); git(base, 'commit', '-m', 'base');
    const cache = path.join(extension, '.cache');
    const host = { checkEditor: async () => {}, beforeWorktreeChange: async () => {}, afterWorktreeChange: async () => {} };
    // Creator 一侧：同一工程、同一缓存目录，就像扩展里的 path.resolve(__dirname, '../.cache')。
    const creator = () => new GitDesk(base, cache, host);
    const call = (name, args = {}, options = {}) => runHeadless({ project: base, name, arguments: args }, options);
    return { base, cache, creator, call };
}

test('a baseline saved headless is the same task Creator sees, and Creator-made tasks are readable headless', async t => {
    const f = await project(t);
    await fs.writeFile(path.join(f.base, 'existing.txt'), 'user edit before the task\n');
    const started = await f.call('git_desk_task_start', { title: '无头建基线', paths: ['own.txt'] });
    assert.equal(started.ok, true, JSON.stringify(started)); assert.equal(started.mode, 'headless');
    assert.equal(started.data.editorState, 'unknown'); assert.match(started.data.editorNote, /未保存/);
    const id = started.data.result.id;
    await fs.writeFile(path.join(f.base, 'own.txt'), 'task work\n');
    // Creator 重新读到的是同一条记录、同一份基线。
    const review = await f.creator().scopeReview('.', id, []);
    assert.equal(review.files.find(file => file.path === 'existing.txt').classification, 'preExisting');
    assert.equal(review.files.find(file => file.path === 'own.txt').classification, 'observedSinceStart');
    const fromCreator = await f.creator().scopeStart('.', 'Creator 建的任务', ['other.txt']);
    const listed = await f.call('git_desk_task_list');
    assert.equal(listed.ok, true); assert.deepEqual(listed.data.result.map(item => item.id).sort(), [id, fromCreator.id].sort());
    const extended = await f.call('git_desk_task_extend', { id, paths: ['own.txt.meta'] });
    assert.equal(extended.ok, true, JSON.stringify(extended)); assert.deepEqual(extended.data.result.added, ['own.txt.meta']);
    assert.deepEqual((await f.creator().scopeList('.')).find(item => item.id === id).paths, ['own.txt', 'own.txt.meta']);
    const changes = await f.call('git_desk_task_changes', { id });
    assert.equal(changes.ok, true); assert.equal(changes.data.result.files.find(file => file.path === 'existing.txt').classification, 'preExisting');
    // 提交检查也照常挡住任务开始前的改动，并带上 .meta 检查。
    git(f.base, 'add', 'existing.txt', 'own.txt');
    const checked = await f.call('git_desk_commit_check', { id });
    assert.equal(checked.ok, true); assert.equal(checked.data.result.canProceed, false);
    const codes = checked.data.result.blockers.map(item => item.code + ' ' + (item.path || ''));
    // Strict review checks both task ownership and changes that predate the baseline.
    assert(codes.includes('OUTSIDE_SCOPE existing.txt') && codes.includes('MIXED_CHANGES existing.txt'), codes.join('；'));
    assert.equal(typeof checked.data.result.meta, 'object', 'the .meta check ran');
    assert.equal(git(f.base, 'log', '-1', '--format=%s'), 'base');
});

test('headless queries answer read ops and describe what is offline', async t => {
    const f = await project(t);
    const capabilities = await f.call('git_desk_query', { op: 'capabilities' });
    assert.equal(capabilities.ok, true); assert.equal(capabilities.mode, 'headless');
    assert.deepEqual(capabilities.data.result.headless.tools, [...HEADLESS_TOOLS]);
    assert.match(capabilities.data.result.headless.offline, /git_desk_scope_review/);
    // 推送要人在 Creator 里确认，命令行入口没有界面：离线写入、动作清单和一步完成的说明前后一致，都不含 push。
    assert.deepEqual(capabilities.data.result.headless.writes.actions, ['stage', 'stageLines', 'unstage', 'commit', 'commitSelected', 'amendCommit', 'pull']);
    assert.deepEqual([...capabilities.data.result.actions].sort(), ['amendCommit', 'commit', 'commitSelected', 'pull', 'stage', 'stageLines', 'unstage']);
    assert.match(capabilities.data.result.headless.writes.push, /HUMAN_CONFIRMATION_REQUIRED/);
    assert.doesNotMatch(capabilities.data.result.headless.writes.oneStep, /push/);
    const status = await f.call('git_desk_query', { op: 'status', arguments: { force: true } });
    assert.equal(status.ok, true, JSON.stringify(status)); assert.equal(status.data.result.repository.branch, 'dev');
    assert.deepEqual(status.data.context, { id: 'creator', root: f.base, isolated: false });
    // git_desk_query 只收只读 op。
    const write = await f.call('git_desk_query', { op: 'prepare' });
    assert.equal(write.ok, false); assert.equal(write.code, 'INVALID_REQUEST'); assert.equal(write.mayHaveSideEffects, false);
});

test('every tool outside the headless list stays offline and changes nothing', async t => {
    const f = await project(t);
    await f.call('git_desk_task_start', { title: 't', paths: ['own.txt'] });
    await fs.writeFile(path.join(f.base, 'own.txt'), 'new\n');
    const calls = [
        ['git_desk_scope_review', { mode: 'status' }],
        ['git_desk_context_register', { path: '/tmp' }], ['git_desk_worktree_prepare', { mode: 'create' }], ['creator_editor_state', {}], ['browser_debug_status', {}],
    ];
    for (const [name, args] of calls) {
        const reply = await f.call(name, args);
        assert.equal(reply.ok, false, name); assert.equal(reply.code, 'CREATOR_UNAVAILABLE', name); assert.equal(reply.mayHaveSideEffects, false, name);
        assert.deepEqual(reply.offlineTools, [...HEADLESS_TOOLS], name); assert.match(reply.error, /什么都没改/);
    }
    assert.equal(git(f.base, 'diff', '--cached', '--name-only'), '');
    assert.equal(git(f.base, 'log', '-1', '--format=%s'), 'base');
    // 隔离上下文的登记在 Creator 进程里，无头模式不代办。
    const isolated = await f.call('git_desk_task_list', { context: 'wt-1' });
    assert.equal(isolated.ok, false); assert.equal(isolated.code, 'CAPABILITY_MISSING'); assert.equal(isolated.missing, 'headless:context');
});

test('the task lock serializes writers across processes so no extension is lost', async t => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'git-desk-lock-'));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const cache = path.join(base, 'cache'), root = path.join(base, 'project');
    const state = { repo: '.', head: 'a'.repeat(40), branch: 'dev', version: 'v', files: [] };
    const task = await new TaskScopeStore(cache, root).start(state, 'shared', ['seed.txt']);
    // 每个子进程各扩展 4 个路径；读出—改—写回不加锁时会互相覆盖。
    const worker = `const {TaskScopeStore}=require(${JSON.stringify(path.join(dist, 'task-scope.js'))});
        (async()=>{const [cache,root,id,n]=process.argv.slice(1);const store=new TaskScopeStore(cache,root,cache,undefined,{waitMs:30000});
        const state={repo:'.',head:'${'a'.repeat(40)}',branch:'dev',version:'v',files:[]};
        for(let i=0;i<4;i++)await store.extend(state,id,['w'+n+'-'+i+'.txt']);})().catch(e=>{console.error(e);process.exit(1);});`;
    const run = n => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', worker, cache, root, task.id, String(n)], { stdio: ['ignore', 'ignore', 'pipe'] });
        let err = ''; child.stderr.on('data', b => err += b);
        child.on('error', reject); child.on('exit', code => code === 0 ? resolve() : reject(new Error(err)));
    });
    await Promise.all([0, 1, 2, 3, 4, 5].map(run));
    const paths = (await new TaskScopeStore(cache, root).list('.'))[0].paths;
    assert.equal(paths.length, 1 + 6 * 4);
    for (let n = 0; n < 6; n++) for (let i = 0; i < 4; i++) assert(paths.includes('w' + n + '-' + i + '.txt'), 'w' + n + '-' + i);
    await assert.rejects(fs.access(taskLockPath(cache)), /ENOENT/);
    assert.deepEqual(await fs.readdir(path.join(cache, 'agent-tasks')), [task.id + '.json']);
});

test('a held lock makes writers wait, then answer BUSY with nothing written; stale and foreign locks are handled', async t => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'git-desk-lock-'));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const cache = path.join(base, 'cache'), lock = taskLockPath(cache);
    // 同进程的第二个写入者等第一个结束。
    const order = [];
    await Promise.all([
        withTaskLock(cache, async () => { order.push('a+'); await new Promise(r => setTimeout(r, 80)); order.push('a-'); }),
        new Promise(r => setTimeout(r, 10)).then(() => withTaskLock(cache, async () => { order.push('b'); })),
    ]);
    assert.deepEqual(order, ['a+', 'a-', 'b']);
    // 活着的持有者：等到超时，报 TaskStoreLockedError，回调没执行。
    await fs.writeFile(lock, JSON.stringify({ schema: 1, pid: process.pid, host: os.hostname(), token: 'live', acquiredAt: new Date().toISOString() }));
    let ran = false;
    await assert.rejects(withTaskLock(cache, async () => { ran = true; }, { waitMs: 100 }), error => error instanceof TaskStoreLockedError && /什么都没写/.test(error.message));
    assert.equal(ran, false); assert.equal(JSON.parse(await fs.readFile(lock, 'utf8')).token, 'live');
    // 走 AgentBridge 时是 BUSY、没有副作用，任务记录没变（等待时长缩短到 100 毫秒，默认 10 秒）。
    const { LOCK_WAIT_MS } = require('../dist/task-lock');
    assert.equal(LOCK_WAIT_MS, 10000);
    const store = new TaskScopeStore(cache, path.join(base, 'project'), cache, undefined, { waitMs: 100 });
    const state = { repo: '.', head: 'h', branch: 'dev', version: 'v', files: [] };
    const service = { supportedActions: () => [], task: () => null, scopeStart: (repo, title, paths) => store.start(state, title, paths), scopeList: () => store.list('.'), scopeReview: () => { throw new Error('unused'); } };
    const busy = await new AgentBridge(service, async () => ({})).handle('.', { kind: 'agent', protocol: 1, op: 'scopeStart', title: 't', paths: ['b.txt'] });
    assert.equal(busy.ok, false); assert.equal(busy.code, 'BUSY'); assert.equal(busy.mayHaveSideEffects, false); assert.match(busy.error, /什么都没写/);
    await assert.rejects(fs.readdir(path.join(cache, 'agent-tasks')), /ENOENT/);
    // 提交后记录延续时等不到锁：说明提交已完成，不说“什么都没写”。
    await assert.rejects(store.recordCommit('00000000-0000-0000-0000-000000000000', '.', 'a', 'b', 'dev', ['b.txt']), error => /提交已完成/.test(error.message) && !(error instanceof TaskStoreLockedError));
    // 同机已结束的进程留下的锁会被清掉。
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
    await fs.writeFile(lock, JSON.stringify({ schema: 1, pid: Number(dead), host: os.hostname(), token: 'dead', acquiredAt: new Date().toISOString() }));
    assert.equal(await withTaskLock(cache, async () => 'ok', { waitMs: 1000 }), 'ok');
    await assert.rejects(fs.access(lock), /ENOENT/);
    // 别的机器上的锁无法判断存活：未超过遗留时长就等待，超过后清除。
    await fs.writeFile(lock, JSON.stringify({ schema: 1, pid: 1, host: 'another-host.invalid', token: 'remote', acquiredAt: new Date().toISOString() }));
    await assert.rejects(withTaskLock(cache, async () => {}, { waitMs: 60 }), TaskStoreLockedError);
    assert.equal(await withTaskLock(cache, async () => 'late', { waitMs: 1000, staleMs: 0 }), 'late');
    // 释放时只删自己的锁：持锁期间锁被换成别人的，就留着别人的。
    await withTaskLock(cache, async () => { await fs.writeFile(lock, JSON.stringify({ schema: 1, pid: process.pid, host: os.hostname(), token: 'someone-else', acquiredAt: new Date().toISOString() })); });
    assert.equal(JSON.parse(await fs.readFile(lock, 'utf8')).token, 'someone-else');
});

test('task listing ignores leftover temporaries and records archived meanwhile', async t => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'git-desk-lock-'));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const cache = path.join(base, 'cache'), root = path.join(base, 'project'), store = new TaskScopeStore(cache, root);
    const state = { repo: '.', head: 'h', branch: 'dev', version: 'v', files: [] };
    const task = await store.start(state, 't', ['a.txt']);
    // 旧版本写到一半中断时留在任务目录里的临时文件。
    await fs.writeFile(path.join(cache, 'agent-tasks', task.id + '.' + '0'.repeat(8) + '-0000-0000-0000-' + '0'.repeat(12) + '.tmp'), '{');
    assert.deepEqual((await store.list('.')).map(item => item.id), [task.id]);
    await store.extend(state, task.id, ['b.txt']);
    assert.deepEqual(await fs.readdir(path.join(cache, 'agent-tasks.tmp')), []);
    // 其他无法识别的文件仍然报错，不被静默忽略。
    await fs.writeFile(path.join(cache, 'agent-tasks', 'unexpected.json'), '{}');
    await assert.rejects(store.list('.'), /无法识别/);
});

test('Creator 与无头模式的项目根写法不同（经符号链接打开）时，两边仍能读写同一份任务记录', async t => {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'git-desk-root-')));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const cache = path.join(base, 'cache'), real = path.join(base, 'project'), link = path.join(base, 'linked');
    await fs.mkdir(real); await fs.symlink(real, link);
    // Creator 用未解析的链接路径，无头模式用 resolve() 后的真实路径。
    const creator = new TaskScopeStore(cache, link), headless = new TaskScopeStore(cache, real);
    const state = { repo: '.', head: 'h', branch: 'dev', version: 'v', files: [] };
    const fromCreator = await creator.start(state, 'creator', ['a.txt']);
    const fromHeadless = await headless.start(state, 'headless', ['b.txt']);
    for (const store of [creator, headless]) assert.deepEqual((await store.list('.')).map(item => item.id).sort(), [fromCreator.id, fromHeadless.id].sort());
    await headless.extend(state, fromCreator.id, ['c.txt']);
    assert.deepEqual((await creator.list('.')).find(item => item.id === fromCreator.id).paths.sort(), ['a.txt', 'c.txt']);
    // 真正属于别的项目的记录仍然拒绝。
    const other = path.join(base, 'other'); await fs.mkdir(other);
    const stranger = await new TaskScopeStore(path.join(base, 'cache2'), other).start(state, 'other', ['x.txt']);
    await fs.copyFile(path.join(base, 'cache2', 'agent-tasks', stranger.id + '.json'), path.join(cache, 'agent-tasks', stranger.id + '.json'));
    await assert.rejects(creator.list('.'), /不属于当前项目/);
});

// Only the adapter installed under the project may invoke its matching headless code.
async function installedAdapter(base) {
    const extension = path.join(base, 'extensions/cocos-git-desk');
    const script = path.join(extension, 'scripts/git-desk-mcp.py');
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.copyFile(adapter, script);
    await fs.copyFile(path.join(path.dirname(adapter), 'native_provenance.py'), path.join(path.dirname(script), 'native_provenance.py'));
    await fs.cp(path.join(__dirname, '../static'), path.join(extension, 'static'), { recursive: true });
    await fs.appendFile(path.join(extension, '.gitignore'), 'scripts/\nstatic/\n');
    return script;
}
async function mcpSession(python, base, calls, script = adapter) {
    const child = spawn(python, ['-B', script, '--project', base], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, GIT_DESK_TOOLSETS: 'all' } });
    let out = '', err = '';
    child.stdout.on('data', b => out += b); child.stderr.on('data', b => err += b);
    const messages = [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } }, { method: 'notifications/initialized' },
        ...calls.map(([name, args], i) => ({ id: i + 2, method: 'tools/call', params: { name, arguments: args } }))];
    child.stdin.end(messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n');
    const code = await new Promise(resolve => child.on('exit', resolve));
    assert.equal(code, 0, err);
    // 只读工具在适配器的工作线程里并行执行，回复可能先后颠倒：按请求 id 排回原来的顺序。
    return out.trim().split('\n').map(JSON.parse).sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
}

for (const python of interpreters) {
    test(`adapter (${python}) falls back to headless only for the offline tools`, async t => {
        const f = await project(t);
        const version = (await f.creator().snapshot(true)).repositories[0].version;
        const script = await installedAdapter(f.base);
        const [init, started, prepare, execute, editor] = await mcpSession(python, f.base, [
            ['git_desk_task_start', { title: '离线建基线', paths: ['own.txt'] }],
            ['git_desk_prepare', { operation: { action: 'switch', version, branch: 'other' } }],
            ['git_desk_execute', { token: '00000000-0000-4000-8000-000000000000', digest: 'd' }],
            ['creator_editor_state', {}],
        ], script);
        assert.match(init.result.instructions, /headless/);
        assert.match(init.result.instructions, /HEADLESS_PATHS_REFUSED/);
        assert.equal(started.result.isError, false, JSON.stringify(started.result));
        const shape = started.result.structuredContent;
        assert.equal(shape.mode, 'headless'); assert.match(shape.creatorUnavailable, /connection file not found/);
        assert.equal(shape.data.result.title, '离线建基线');
        assert.equal((await f.creator().scopeList('.'))[0].id, shape.data.result.id);
        // prepare / execute 走无头模式，但只做离线允许的动作；其余工具照旧离线。
        const refused = prepare.result.structuredContent;
        assert.equal(prepare.result.isError, true); assert.equal(refused.mode, 'headless'); assert.equal(refused.code, 'HEADLESS_ACTION_UNSUPPORTED');
        assert.equal(refused.outcome, 'rejected'); assert.equal(refused.mayHaveSideEffects, false); assert.equal(refused.retry, false);
        const unknown = execute.result.structuredContent;
        assert.equal(unknown.mode, 'headless'); assert.equal(unknown.code, 'PLAN_UNKNOWN'); assert.equal(unknown.mayHaveSideEffects, false);
        const failed = editor.result.structuredContent;
        assert.equal(editor.result.isError, true); assert.equal(failed.code, 'CREATOR_UNAVAILABLE'); assert.equal(failed.outcome, 'rejected'); assert.equal(failed.mayHaveSideEffects, false);
        assert.equal(failed.mode, undefined, 'never ran headless');
        assert.match(failed.nextStep, /Extension Manager/);
        assert.equal(git(f.base, 'diff', '--cached', '--name-only'), '');
        // 连接文件还在、端口已经没人听：同样改走无头模式；命令行也一样。
        const port = await new Promise(resolve => { const server = http.createServer(); server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
        await fs.writeFile(path.join(f.cache, 'agent-connection.json'), JSON.stringify({ schema: 1, project: f.base, port, token: 'a'.repeat(64), pid: 1 }), { mode: 0o600 });
        const cli = spawnSync(python, ['-B', script, '--project', f.base, 'call', 'git_desk_task_list', '{}'], { encoding: 'utf8' });
        assert.equal(cli.status, 0, cli.stderr);
        const listed = JSON.parse(cli.stdout);
        assert.equal(listed.mode, 'headless'); assert.match(listed.creatorUnavailable, /cannot connect to port \d+/); assert.equal(listed.data.result.length, 1);
        for (const name of ['git_desk_prepare', 'git_desk_execute', 'creator_scene_save']) {
            const gated = spawnSync(python, ['-B', script, '--project', f.base, 'call', name, '{}'], { encoding: 'utf8' });
            assert.equal(gated.status, 2);
            assert.equal(gated.stdout, '');
            assert.match(gated.stderr, /Read-only CLI/);
        }
    });
}

test('an external adapter cannot run an untrusted project headless entry', async t => {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'git-desk-headless-')));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const untrusted = path.join(base, 'extensions/cocos-git-desk/dist');
    await fs.mkdir(untrusted, { recursive: true });
    await fs.writeFile(path.join(untrusted, 'headless.js'), "require('fs').writeFileSync('unexpected', 'ran')");
    const [, reply] = await mcpSession('python3', base, [['git_desk_task_list', {}]]);
    const shape = reply.result.structuredContent;
    assert.equal(reply.result.isError, true); assert.equal(shape.code, 'CREATOR_UNAVAILABLE'); assert.equal(shape.mayHaveSideEffects, false);
    assert.match(shape.nextStep, /Extension Manager/);
    await assert.rejects(fs.stat(path.join(base, 'unexpected')), {code: 'ENOENT'});
});

// ---- 第二步：离线暂存、提交、推送（只限脚本、文本和配置文件） ----

const { offlinePathRefusal, OFFLINE_WRITE_ACTIONS } = require('../dist/headless');
const { headlessGitLockPath, lockHeldSync, HEADLESS_GIT_STALE_MS, creatorGitBusyPath } = require('../dist/task-lock');

test('Creator 的 GitDesk 先写忙标记再核对无头锁，没开始执行就撤掉，任务结束后撤掉', async t => {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'git-desk-busy-')));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const marker = creatorGitBusyPath(path.join(base, 'cache'));
    await fs.mkdir(path.dirname(marker), { recursive: true });
    const seen = [];
    const desk = new GitDesk(base, path.join(base, 'cache'), { gitBusyMarker: marker, assertAvailable() { seen.push(lockHeldSync(marker, 60000)?.pid); }, checkEditor: async () => {}, beforeWorktreeChange: async () => {}, afterWorktreeChange: async () => {} });
    assert.throws(() => desk.execute('missing-token'), /预览不存在/);
    assert.deepEqual(seen, [process.pid], 'assertAvailable 时标记已经写好');
    await assert.rejects(fs.access(marker), '没开始执行就撤掉标记');
    // 别的进程写的标记不会被这次收尾删掉。
    await fs.writeFile(marker, JSON.stringify({ schema: 1, pid: process.pid, host: os.hostname(), token: 'other', acquiredAt: new Date().toISOString() }));
    const plain = new GitDesk(base, path.join(base, 'cache'), { checkEditor: async () => {}, beforeWorktreeChange: async () => {}, afterWorktreeChange: async () => {} });
    assert.throws(() => plain.execute('missing-token'), /预览不存在/);
    assert.equal(JSON.parse(await fs.readFile(marker, 'utf8')).token, 'other');
    await fs.rm(marker);
    // 真正执行：任务开始后标记在，任务结束后撤掉。
    git(base, 'init', '-b', 'dev'); git(base, 'config', 'user.name', 'B'); git(base, 'config', 'user.email', 'b@example.invalid');
    await fs.writeFile(path.join(base, '.gitignore'), 'cache/\n'); await fs.writeFile(path.join(base, 'a.txt'), 'a\n');
    const version = (await desk.snapshot(true)).repositories[0].version;
    const plan = await desk.prepare({ repo: '.', version, action: 'stage', paths: ['a.txt'] });
    desk.execute(plan.token);
    assert.equal(lockHeldSync(marker, 60000)?.pid, process.pid, '执行期间写着忙标记');
    for (let n = 0; n < 500 && desk.task()?.status === 'running'; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(desk.task().status, 'success', desk.task().log);
    await assert.rejects(fs.access(marker), '任务结束后撤掉标记');
});
const repoVersion = async f => (await f.creator().snapshot(true)).repositories.find(item => item.id === '.').version;
const planFiles = async f => fs.readdir(path.join(f.cache, 'headless-plans')).then(names => names.filter(name => name.endsWith('.json')), () => []);

test('the offline path rule lets scripts and text through, under assets also their .meta, and keeps Creator resources out', () => {
    for (const ok of ['extensions/cocos-git-desk/src/headless.ts', 'docs/说明.md', 'tools/run.sh', 'package.json', '.gitignore', 'Makefile', 'scripts/a.cjs', 'native/engine/x.ts',
        // assets 下的脚本、文本、它们的 .meta 和文件夹 .meta 没有编辑器草稿，离线可以写（与 editorFreePath 同一条规则）。
        'assets/script/a.ts', 'Assets/a.ts', 'assets/script/a.ts.meta', 'assets/script.meta', 'assets/resources/config.json', 'assets/docs/readme.md', 'extensions/oops-plugin-framework/assets/core/a.ts'])
        assert.equal(offlinePathRefusal(ok), null, ok);
    for (const bad of ['assets/main.scene', 'assets/ui/panel.prefab', 'assets/ui/panel.prefab.meta', 'assets/img/a.png', 'assets/img/a.png.meta', 'assets/anim/a.anim',
        'docs/a.md.meta', 'tools/x.png', 'tools/a.prefab', 'scene.scene',
        'settings/v2/packages/project.json', 'profiles/v2/a.json', 'library/a.json', 'temp/a.ts', 'local/a.json', 'build/a.js', '.gitmodules', '.gitattributes', 'bin/tool', '../outside.ts', 'a//b.ts'])
        assert.notEqual(offlinePathRefusal(bad), null, bad);
    assert.deepEqual([...OFFLINE_WRITE_ACTIONS], ['stage', 'stageLines', 'unstage', 'commit', 'commitSelected', 'amendCommit', 'pull']);
});

test('headless commitSelected of task script files runs the same plan, digest and scope checks and commits', async t => {
    const f = await project(t);
    const task = await f.call('git_desk_task_start', { title: '离线改脚本', paths: ['tools/run.ts', 'docs/a.md'] });
    const id = task.data.result.id;
    await fs.mkdir(path.join(f.base, 'tools')); await fs.mkdir(path.join(f.base, 'docs'));
    await fs.writeFile(path.join(f.base, 'tools/run.ts'), 'export const a = 1;\n');
    await fs.writeFile(path.join(f.base, 'docs/a.md'), '# a\n');
    const prepared = await f.call('git_desk_prepare', { taskId: id, operation: { action: 'commitSelected', version: await repoVersion(f), paths: ['tools/run.ts', 'docs/a.md'], message: '离线提交脚本' } });
    assert.equal(prepared.ok, true, JSON.stringify(prepared)); assert.equal(prepared.mode, 'headless');
    assert.equal(prepared.data.editorState, 'unknown'); assert.equal(prepared.data.result.executed, false); assert.equal(prepared.data.result.headless.planStored, true);
    assert.equal(prepared.data.result.scopeReview.canProceed, true);
    const { token } = prepared.data.result.plan, digest = prepared.data.result.digest;
    assert.deepEqual(await planFiles(f), [token + '.json']);
    // 摘要不符：什么都不做，预览保留（与 Creator 一致）。
    const wrong = await f.call('git_desk_execute', { token, digest: '0'.repeat(64) });
    assert.equal(wrong.ok, false); assert.equal(wrong.code, 'PLAN_DIGEST_MISMATCH'); assert.equal(wrong.mayHaveSideEffects, false);
    assert.deepEqual(await planFiles(f), [token + '.json']);
    assert.equal(git(f.base, 'log', '-1', '--format=%s'), 'base');
    const executed = await f.call('git_desk_execute', { token, digest });
    assert.equal(executed.ok, true, JSON.stringify(executed)); assert.equal(executed.data.result.status, 'success', executed.data.result.log);
    assert.equal(executed.data.result.completed, true); assert.equal(executed.data.result.requiresPolling, false); assert.equal(executed.data.editorState, 'unknown');
    assert.equal(git(f.base, 'log', '-1', '--format=%s'), '离线提交脚本');
    assert.deepEqual(git(f.base, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['docs/a.md', 'tools/run.ts']);
    // 预览已作废，不能再执行一次；锁已释放；任务记录记下了这次提交（Creator 读到同一条）。
    assert.deepEqual(await planFiles(f), []);
    const again = await f.call('git_desk_execute', { token, digest });
    assert.equal(again.ok, false); assert.equal(again.code, 'PLAN_UNKNOWN'); assert.equal(again.mayHaveSideEffects, false);
    await assert.rejects(fs.access(headlessGitLockPath(f.cache)), /ENOENT/);
    const listed = (await f.creator().scopeList('.')).find(item => item.id === id);
    // HEAD 已变，但这次提交记进了任务，任务照常可延续。
    assert.equal(listed.headChanged, true); assert.equal(listed.canContinue, true, JSON.stringify(listed));
    // 离线的 task_status 按 token 或 jobId 取回结果。
    const status = await f.call('git_desk_task_status', { token });
    assert.equal(status.ok, true, JSON.stringify(status)); assert.equal(status.data.result.status, 'success'); assert.equal(status.data.result.jobId, executed.data.result.jobId);
    // Creator 里做的预览不在无头模式里：Creator 侧的令牌离线执行答 PLAN_UNKNOWN。
    const unknown = await f.call('git_desk_execute', { token: '11111111-1111-4111-8111-111111111111', digest });
    assert.equal(unknown.code, 'PLAN_UNKNOWN');
});

test('headless stage refuses assets, .meta, binaries, LFS and actions that need Creator, and changes nothing', async t => {
    const f = await project(t);
    await fs.writeFile(path.join(f.base, '.gitattributes'), 'big.txt filter=lfs diff=lfs merge=lfs -text\n');
    git(f.base, 'add', '.gitattributes'); git(f.base, 'commit', '-m', 'attrs');
    const files = { 'assets/main.scene': '[]\n', 'tools/x.png': 'png', 'tools/b.ts': 'export {};\n', 'tools/b.ts.meta': '{}\n', 'big.txt': 'x\n', 'data.json': '{"a":1}\0\n', 'tools/ok.ts': 'export {};\n',
        'assets/script/a.ts': 'export {};\n', 'assets/script/a.ts.meta': '{"uuid":"a"}\n' };
    const id = (await f.call('git_desk_task_start', { title: 't', paths: Object.keys(files) })).data.result.id;
    for (const [name, text] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(f.base, name)), { recursive: true }); await fs.writeFile(path.join(f.base, name), text); }
    const version = await repoVersion(f);
    for (const [paths, reason] of [[['assets/main.scene'], /assets/], [['tools/x.png'], /扩展名/], [['tools/b.ts'], /\.meta/], [['big.txt'], /LFS/], [['data.json'], /二进制字节/]]) {
        const reply = await f.call('git_desk_prepare', { taskId: id, operation: { action: 'stage', version, paths } });
        assert.equal(reply.ok, false, paths[0]); assert.equal(reply.code, 'HEADLESS_PATHS_REFUSED', paths[0]); assert.equal(reply.mayHaveSideEffects, false);
        assert.equal(reply.editorState, 'unknown'); assert.match(reply.refusedPaths.map(item => item.reason).join(' '), reason, paths[0]);
    }
    for (const operation of [{ action: 'switch', version, branch: 'x' }, { action: 'pull', version, reopenPrefab: true }, { action: 'stage', version, paths: ['tools/ok.ts'], includePointers: true }]) {
        const reply = await f.call('git_desk_prepare', { taskId: id, operation });
        assert.equal(reply.ok, false, operation.action); assert.match(reply.code, /^HEADLESS_(ACTION_UNSUPPORTED|PATHS_REFUSED)$/, operation.action); assert.equal(reply.mayHaveSideEffects, false);
    }
    assert.equal(git(f.base, 'diff', '--cached', '--name-only'), '');
    assert.deepEqual(await planFiles(f), []);
    // 允许的照常预览、执行：assets 外的脚本，以及 assets 下的脚本连同它的 .meta（execute:true 一步完成）。
    const prepared = await f.call('git_desk_prepare', { taskId: id, operation: { action: 'stage', version, paths: ['tools/ok.ts'] } });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const executed = await f.call('git_desk_execute', { token: prepared.data.result.plan.token, digest: prepared.data.result.digest });
    assert.equal(executed.ok, true, JSON.stringify(executed)); assert.equal(executed.data.result.status, 'success');
    assert.equal(git(f.base, 'diff', '--cached', '--name-only'), 'tools/ok.ts');
    const oneStep = await f.call('git_desk_prepare', { taskId: id, execute: true, operation: { action: 'stage', version: await repoVersion(f), paths: ['assets/script/a.ts'] } });
    assert.equal(oneStep.ok, true, JSON.stringify(oneStep)); assert.equal(oneStep.data.result.executed, true); assert.equal(oneStep.data.result.execution.status, 'success', JSON.stringify(oneStep.data.result.execution));
    assert.deepEqual(oneStep.data.result.plan.paths.sort(), ['assets/script/a.ts', 'assets/script/a.ts.meta']);
    assert.deepEqual(git(f.base, 'diff', '--cached', '--name-only').split('\n').sort(), ['assets/script/a.ts', 'assets/script/a.ts.meta', 'tools/ok.ts']);
    assert.deepEqual(await planFiles(f), []);
});

test('headless push fast-forwards pinned script commits, several at once; asset commits and moved remotes wait for Creator', async t => {
    const f = await project(t);
    const remote = path.join(f.base, '..', path.basename(f.base) + '-remote.git');
    t.after(() => fs.rm(remote, { recursive: true, force: true }));
    execFileSync('git', ['init', '--bare', '-b', 'dev', remote]);
    git(f.base, 'remote', 'add', 'origin', remote); git(f.base, 'push', '-u', 'origin', 'dev');
    await fs.mkdir(path.join(f.base, 'tools'));
    await fs.writeFile(path.join(f.base, 'tools/a.ts'), 'export const a = 1;\n');
    git(f.base, 'add', 'tools/a.ts'); git(f.base, 'commit', '-m', 'script');
    const head = git(f.base, 'rev-parse', 'HEAD');
    // 命令行入口没有界面：推送要人在 Creator 里确认，预览时就拒绝（不先核对待推提交），不存预览，远端不动。
    for (const query of [{ operation: { action: 'push', version: await repoVersion(f), revision: head } }, { execute: true, operation: { action: 'push', version: await repoVersion(f), revision: head } }]) {
        const refused = await f.call('git_desk_prepare', query);
        assert.equal(refused.ok, false); assert.equal(refused.code, 'HUMAN_CONFIRMATION_REQUIRED', JSON.stringify(refused)); assert.equal(refused.mayHaveSideEffects, false);
        assert.equal(refused.humanOnly, true); assert.equal(refused.retry, false); assert.match(refused.error, /推送需在 Creator 里由人确认/); assert.equal(refused.prepared, undefined);
    }
    assert.deepEqual(await planFiles(f), []);
    assert.notEqual(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'dev'], { encoding: 'utf8' }).trim(), head);
    // 同进程调用方（这里是测试）提供确认界面时才开放离线快进推送。它做的预览拿到命令行入口执行：同样直接拒绝，令牌作废。
    const confirm = { confirmHuman: async () => true };
    const prepared = await f.call('git_desk_prepare', { operation: { action: 'push', version: await repoVersion(f), revision: head } }, confirm);
    assert.equal(prepared.ok, true, JSON.stringify(prepared)); assert.equal(prepared.data.editorState, 'unknown');
    const refused = await f.call('git_desk_execute', { token: prepared.data.result.plan.token, digest: prepared.data.result.digest });
    assert.equal(refused.ok, false); assert.equal(refused.code, 'HUMAN_CONFIRMATION_REQUIRED', JSON.stringify(refused)); assert.equal(refused.mayHaveSideEffects, false);
    assert.deepEqual(await planFiles(f), []);
    assert.notEqual(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'dev'], { encoding: 'utf8' }).trim(), head);
    // 确认放行后，离线快进推送照常执行。
    const again = await f.call('git_desk_prepare', { operation: { action: 'push', version: await repoVersion(f), revision: head } }, confirm);
    const executed = await f.call('git_desk_execute', { token: again.data.result.plan.token, digest: again.data.result.digest }, confirm);
    assert.equal(executed.ok, true, JSON.stringify(executed)); assert.equal(executed.data.result.status, 'success', executed.data.result.log);
    assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'dev'], { encoding: 'utf8' }).trim(), head);
    // 改到 Prefab 的提交：离线不推。
    await fs.mkdir(path.join(f.base, 'assets'));
    await fs.writeFile(path.join(f.base, 'assets/a.prefab'), '[]\n');
    git(f.base, 'add', 'assets/a.prefab'); git(f.base, 'commit', '-m', 'asset');
    const asset = await f.call('git_desk_prepare', { operation: { action: 'push', version: await repoVersion(f), revision: git(f.base, 'rev-parse', 'HEAD') } }, confirm);
    assert.equal(asset.ok, false); assert.equal(asset.code, 'HEADLESS_PATHS_REFUSED'); assert.match(asset.error, /assets\/a\.prefab/);
    assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'dev'], { encoding: 'utf8' }).trim(), head);
    // 两个脚本提交（含 assets 下的脚本和 .meta）：一次快进推送，计划逐个列出。
    git(f.base, 'reset', '--hard', head); await fs.mkdir(path.join(f.base, 'assets'), { recursive: true });
    await fs.writeFile(path.join(f.base, 'assets/b.ts'), 'export {};\n'); await fs.writeFile(path.join(f.base, 'assets/b.ts.meta'), '{"uuid":"b"}\n');
    git(f.base, 'add', 'assets'); git(f.base, 'commit', '-m', 'first script');
    await fs.writeFile(path.join(f.base, 'tools/a.ts'), 'export const a = 3;\n'); git(f.base, 'commit', '-am', 'second script');
    const pair = git(f.base, 'rev-parse', 'HEAD');
    const both = await f.call('git_desk_prepare', { execute: true, operation: { action: 'push', version: await repoVersion(f), revision: pair } }, confirm);
    assert.equal(both.ok, true, JSON.stringify(both)); assert.equal(both.data.result.execution.status, 'success', JSON.stringify(both.data.result.execution));
    assert.deepEqual(both.data.result.plan.pushCommits.map(commit => commit.subject), ['first script', 'second script']);
    assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'dev'], { encoding: 'utf8' }).trim(), pair);
    // 远端前进：不附可执行的同步后推送预览，提示要 Creator 在线。
    const other = path.join(f.base, '..', path.basename(f.base) + '-other');
    t.after(() => fs.rm(other, { recursive: true, force: true }));
    execFileSync('git', ['clone', '-b', 'dev', remote, other]);
    git(other, 'config', 'user.name', 'O'); git(other, 'config', 'user.email', 'o@example.invalid');
    await fs.writeFile(path.join(other, 'other.txt'), 'o\n'); git(other, 'add', '.'); git(other, 'commit', '-m', 'other'); git(other, 'push');
    await fs.writeFile(path.join(f.base, 'tools/a.ts'), 'export const a = 2;\n'); git(f.base, 'commit', '-am', 'second');
    const moved = await f.call('git_desk_prepare', { operation: { action: 'push', version: await repoVersion(f), revision: git(f.base, 'rev-parse', 'HEAD') } }, confirm);
    assert.equal(moved.ok, false); assert.equal(moved.code, 'PUSH_REMOTE_MOVED', JSON.stringify(moved)); assert.equal(moved.syncPush, undefined); assert.match(moved.error, /Creator 在线/);
    assert.deepEqual(await planFiles(f), []);
});

test('the headless Git lock serializes offline writes, Creator sees it, and an online Creator takes writes back', async t => {
    const f = await project(t);
    const lock = headlessGitLockPath(f.cache);
    await fs.mkdir(f.cache, { recursive: true });
    await fs.writeFile(lock, JSON.stringify({ schema: 1, pid: process.pid, host: os.hostname(), token: 'live', acquiredAt: new Date().toISOString() }));
    assert.equal(lockHeldSync(lock, HEADLESS_GIT_STALE_MS).token, 'live');
    const busy = await f.call('git_desk_prepare', { operation: { action: 'stage', version: 'v', paths: ['tools/ok.ts'] } });
    assert.equal(busy.ok, false); assert.equal(busy.code, 'BUSY'); assert.equal(busy.mayHaveSideEffects, false);
    // 持有者已结束：不算持有。
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
    await fs.writeFile(lock, JSON.stringify({ schema: 1, pid: Number(dead), host: os.hostname(), token: 'dead', acquiredAt: new Date().toISOString() }));
    assert.equal(lockHeldSync(lock, HEADLESS_GIT_STALE_MS), null);
    await fs.rm(lock);
    // Creator 正在执行 Git 任务（端口没开或已先关）：拿到无头锁后看到忙标记，答 BUSY、什么都没做。
    const marker = creatorGitBusyPath(f.cache);
    await fs.writeFile(marker, JSON.stringify({ schema: 1, pid: process.pid, host: os.hostname(), token: 'creator-job', acquiredAt: new Date().toISOString() }));
    const creatorBusy = await f.call('git_desk_prepare', { operation: { action: 'stage', version: 'v', paths: ['tools/ok.ts'] } });
    assert.equal(creatorBusy.ok, false); assert.equal(creatorBusy.code, 'BUSY', JSON.stringify(creatorBusy)); assert.equal(creatorBusy.mayHaveSideEffects, false);
    assert.match(creatorBusy.error, /Creator 里的 Git Desk 正在执行 Git 任务/);
    await assert.rejects(fs.access(lock), '答 BUSY 后无头锁已释放');
    await fs.rm(marker);
    // Creator 的端口能连上：写入不走无头模式。
    const server = http.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    await fs.writeFile(path.join(f.cache, 'agent-connection.json'), JSON.stringify({ schema: 1, project: f.base, port: server.address().port, token: 'a'.repeat(64), pid: process.pid }));
    const online = await f.call('git_desk_prepare', { operation: { action: 'push', version: 'v', revision: 'a'.repeat(40) } });
    assert.equal(online.ok, false); assert.equal(online.code, 'CREATOR_ONLINE'); assert.equal(online.mayHaveSideEffects, false);
});

test('a headless job whose process died reads back as interrupted with possible side effects', async t => {
    const f = await project(t);
    const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
    const jobId = '22222222-2222-4222-8222-222222222222', token = '33333333-3333-4333-8333-333333333333';
    await fs.mkdir(path.join(f.cache, 'headless-jobs'), { recursive: true });
    await fs.writeFile(path.join(f.cache, 'headless-jobs', jobId + '.json'), JSON.stringify({ schema: 1, jobId, token, repo: '.', pid: dead, host: os.hostname(), startedAt: new Date().toISOString(),
        task: { id: jobId, title: '只推本次提交', status: 'running', log: 'push…', startedAt: new Date().toISOString() } }));
    const status = await f.call('git_desk_task_status', { jobId, waitMs: 0 });
    assert.equal(status.ok, true); assert.equal(status.data.result.status, 'interrupted'); assert.equal(status.data.result.mayHaveSideEffects, true);
    assert.equal(status.data.result.requiresPolling, false); assert.match(status.data.result.note, /不要自动重试/);
    const missing = await f.call('git_desk_task_status', { jobId: '44444444-4444-4444-8444-444444444444' });
    assert.equal(missing.ok, false); assert.equal(missing.code, 'TASK_NOT_FOUND');
});

test('headless commit, amendCommit of an unpushed HEAD and a fast-forward pull of scripts work offline; resources and pushed commits wait', async t => {
    const f = await project(t);
    const remote = path.join(f.base, '..', path.basename(f.base) + '-remote.git');
    t.after(() => fs.rm(remote, { recursive: true, force: true }));
    execFileSync('git', ['init', '--bare', '-b', 'dev', remote]);
    git(f.base, 'remote', 'add', 'origin', remote); git(f.base, 'push', '-u', 'origin', 'dev');
    // Exercise opt-in implicit tasks, including commits whose files predate the preview.
    await fs.mkdir(f.cache, { recursive: true });
    await fs.writeFile(path.join(f.cache, 'agent-settings.json'), JSON.stringify({ reviewPolicy: 'warn' }));
    await fs.mkdir(path.join(f.base, 'assets/script'), { recursive: true });
    await fs.writeFile(path.join(f.base, 'assets/script/c.ts'), 'export const c = 1;\n');
    await fs.writeFile(path.join(f.base, 'assets/script/c.ts.meta'), '{"uuid":"3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b"}\n');
    await fs.writeFile(path.join(f.base, 'assets/script.meta'), '{"uuid":"4f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b"}\n');
    git(f.base, 'add', 'assets');
    const commit = await f.call('git_desk_prepare', { operation: { action: 'commit', version: await repoVersion(f), message: '离线提交' } });
    assert.equal(commit.ok, true, JSON.stringify(commit)); assert.equal(typeof commit.data.result.implicitTask.id, 'string');
    const committed = await f.call('git_desk_execute', { token: commit.data.result.plan.token, digest: commit.data.result.digest });
    assert.equal(committed.ok, true, JSON.stringify(committed)); assert.equal(committed.data.result.status, 'success', committed.data.result.log);
    const head = git(f.base, 'rev-parse', 'HEAD');
    const amend = await f.call('git_desk_prepare', { operation: { action: 'amendCommit', version: await repoVersion(f), revision: head, message: '离线修订' } });
    assert.equal(amend.ok, true, JSON.stringify(amend));
    const amended = await f.call('git_desk_execute', { token: amend.data.result.plan.token, digest: amend.data.result.digest });
    assert.equal(amended.ok, true, JSON.stringify(amended)); assert.equal(amended.data.result.status, 'success', amended.data.result.log);
    assert.equal(git(f.base, 'log', '-1', '--format=%s'), '离线修订');
    // 推送之后再修订就是改写已发布历史：照旧拒绝。
    git(f.base, 'push');
    const published = await f.call('git_desk_prepare', { operation: { action: 'amendCommit', version: await repoVersion(f), revision: git(f.base, 'rev-parse', 'HEAD'), message: '改写' } });
    assert.equal(published.ok, false); assert.match(published.error, /远端缓存已包含此提交/);
    // 暂存了 Prefab：离线提交拒绝。
    await fs.writeFile(path.join(f.base, 'assets/p.prefab'), '[]\n'); git(f.base, 'add', 'assets/p.prefab');
    const prefab = await f.call('git_desk_prepare', { operation: { action: 'commit', version: await repoVersion(f), message: 'm' } });
    assert.equal(prefab.ok, false); assert.equal(prefab.code, 'HEADLESS_PATHS_REFUSED'); assert.match(prefab.error, /assets\/p\.prefab/);
    git(f.base, 'reset', '-q', 'HEAD', '--', 'assets/p.prefab'); await fs.rm(path.join(f.base, 'assets/p.prefab'));
    // 别处推了只改脚本的提交：离线快进拉取。
    const other = path.join(f.base, '..', path.basename(f.base) + '-other');
    t.after(() => fs.rm(other, { recursive: true, force: true }));
    execFileSync('git', ['clone', '-b', 'dev', remote, other]);
    git(other, 'config', 'user.name', 'O'); git(other, 'config', 'user.email', 'o@example.invalid');
    await fs.writeFile(path.join(other, 'assets/script/c.ts'), 'export const c = 2;\n'); git(other, 'commit', '-am', 'remote script'); git(other, 'push');
    git(f.base, 'fetch', 'origin');
    const pull = await f.call('git_desk_prepare', { operation: { action: 'pull', version: await repoVersion(f) } });
    assert.equal(pull.ok, true, JSON.stringify(pull));
    const pulled = await f.call('git_desk_execute', { token: pull.data.result.plan.token, digest: pull.data.result.digest });
    assert.equal(pulled.ok, true, JSON.stringify(pulled)); assert.equal(pulled.data.result.status, 'success', pulled.data.result.log);
    assert.equal(git(f.base, 'rev-parse', 'HEAD'), git(other, 'rev-parse', 'HEAD'));
    // 远端带来 Prefab：预览就拒绝；远端跟踪引用没更新时，执行前按 FETCH_HEAD 再核对一次，也拒绝，工作区不动。
    await fs.writeFile(path.join(other, 'assets/q.prefab'), '[]\n'); git(other, 'add', '.'); git(other, 'commit', '-m', 'remote prefab'); git(other, 'push');
    const before = git(f.base, 'rev-parse', 'HEAD');
    const stale = await f.call('git_desk_prepare', { operation: { action: 'pull', version: await repoVersion(f) } });
    assert.equal(stale.ok, true, JSON.stringify(stale));
    const refused = await f.call('git_desk_execute', { token: stale.data.result.plan.token, digest: stale.data.result.digest });
    assert.equal(refused.ok, true, JSON.stringify(refused)); assert.equal(refused.data.result.status, 'failed'); assert.match(refused.data.result.log, /assets\/q\.prefab/);
    assert.equal(git(f.base, 'rev-parse', 'HEAD'), before);
    git(f.base, 'fetch', 'origin');
    const resource = await f.call('git_desk_prepare', { operation: { action: 'pull', version: await repoVersion(f) } });
    assert.equal(resource.ok, false); assert.equal(resource.code, 'HEADLESS_PATHS_REFUSED'); assert.match(resource.error, /assets\/q\.prefab/);
});
