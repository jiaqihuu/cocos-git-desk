const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareEditorForGit, checkEditorState, checkEditorFor, holdsEditor, EditorPreparationRequiredError } = require('../dist/editor-preparation');
const { GitDesk } = require('../dist/git');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const clone = value => JSON.parse(JSON.stringify(value));
function fixture({ dirty = false, prefab = true } = {}) {
    let state = { dirty, scenes: [{ uuid: 'active', name: prefab ? 'Thing.prefab' : 'main.scene', type: prefab ? 'prefab' : 'scene', dirty }] }, current = 'active';
    const calls = [], data = { consent: true, failSave: false, failClose: false, locked: false };
    const host = {
        assertIdle() { if (data.locked) throw Error('busy'); },
        async confirm(detail, canDiscard) { calls.push(['confirm', detail, canDiscard]); return data.consent; },
        async request(channel, message, ...args) {
            calls.push([message, ...args]);
            if (message === 'query-dirty') return state.dirty;
            if (message === 'multi-scene-query') return clone(state.scenes);
            if (message === 'query-current-scene') return current;
            if (message === 'multi-save-all-scene') { if (!data.failSave) { state.dirty = false; state.scenes.forEach(s => { s.dirty = false; }); } return undefined; }
            if (message === 'multi-scene-focus') { current = args[0]; return undefined; }
            if (message === 'close-scene') {
                if (data.failClose) return false;
                // Creator closes prefab editing only: on a scene it answers false and changes nothing.
                if (state.scenes.find(s => s.uuid === current)?.type === 'scene') return false;
                state.scenes = state.scenes.filter(s => s.uuid !== current);
                // A dirty underlying scene is invisible until the Prefab closes.
                state.scenes.push({ uuid: 'underlying-' + current, name: 'underlying.scene', type: 'scene', dirty: true });
                current = 'underlying-' + current; state.dirty = true; return true;
            }
            throw Error('unexpected: ' + message);
        },
    };
    return { host, data, calls, state: () => state };
}
const writes = f => f.calls.filter(([m]) => ['multi-save-all-scene', 'close-scene', 'multi-scene-focus'].includes(m));
test('clean scene proceeds without dialog or writes; dirty state yields structured requirement', async () => {
    const f = fixture({ prefab: false }); assert.equal(await prepareEditorForGit(true, f.host), true); assert.equal(writes(f).length, 0); assert.ok(!f.calls.some(([m]) => m === 'confirm'));
    const g = fixture({ dirty: true }); await assert.rejects(checkEditorState(g.host.request, true), e => e instanceof EditorPreparationRequiredError && e.worktreeChange); assert.equal(writes(g).length, 0);
});
test('cancel never saves, exits or retries Git', async () => {
    const f = fixture({ dirty: true }); f.data.consent = false; assert.equal(await prepareEditorForGit(true, f.host), false); assert.equal(writes(f).length, 0); assert.equal(f.state().dirty, true);
});
test('consent saves Prefab then exits, then saves previously hidden underlying scene', async () => {
    const f = fixture({ dirty: true }); assert.equal(await prepareEditorForGit(true, f.host), true);
    assert.deepEqual(writes(f).map(([m]) => m), ['multi-save-all-scene', 'close-scene', 'multi-save-all-scene']);
    assert.ok(f.state().scenes.every(s => !s.dirty && s.type === 'scene')); assert.equal(f.state().dirty, false);
});
test('save-only operation leaves clean Prefab open; failure or save-as cancellation stops before closing', async () => {
    const f = fixture({ dirty: true }); assert.equal(await prepareEditorForGit(false, f.host), true); assert.equal(f.state().scenes[0].type, 'prefab'); assert.ok(!f.calls.some(([m]) => m === 'close-scene'));
    const g = fixture({ dirty: true }); g.data.failSave = true; await assert.rejects(prepareEditorForGit(true, g.host), /保存未完成/); assert.ok(!g.calls.some(([m]) => m === 'close-scene'));
});
test('close cancellation, tab change during confirmation, invalid state and busy host fail closed', async () => {
    const f = fixture(); f.data.failClose = true; await assert.rejects(prepareEditorForGit(true, f.host), /退出 Prefab 未完成/);
    const g = fixture(); g.host.confirm = async () => { g.state().scenes.push({ uuid: 'other', name: 'other.scene', type: 'scene', dirty: false }); return true; }; await assert.rejects(prepareEditorForGit(true, g.host), /标签已变化/); assert.equal(writes(g).length, 0);
    const h = fixture(); h.data.locked = true; await assert.rejects(prepareEditorForGit(true, h.host), /busy/); assert.equal(h.calls.length, 0);
    const i = fixture(); i.host.request = async () => null; await assert.rejects(prepareEditorForGit(true, i.host), /无法确认/);
});
test('multiple Prefab tabs focus and close exact targets; no ordinary scene is closed', async () => {
    const f = fixture(); f.state().scenes.push({ uuid: 'second', name: 'second.prefab', type: 'prefab', dirty: false });
    assert.equal(await prepareEditorForGit(true, f.host), true); assert.equal(f.calls.filter(([m]) => m === 'close-scene').length, 2);
    assert.ok(f.calls.some(([m, id]) => m === 'multi-scene-focus' && id === 'second')); assert.ok(f.state().scenes.every(s => s.type === 'scene'));
});
test('Git prepare and execute refuse work while editor recovery is active', async () => {
    const desk = new GitDesk('/nonexistent-fixture', path.resolve(__dirname, '../.cache/editor-preparation-test'), { assertAvailable() { throw Error('editor preparation busy'); }, checkEditor: async () => {}, beforeWorktreeChange: async () => {}, afterWorktreeChange: async () => {} });
    await assert.rejects(desk.prepare({ action: 'updateAll', repo: '.', version: 'v' }), /editor preparation busy/); assert.throws(() => desk.execute('none'), /editor preparation busy/);
});
function panelFixture(answer = true, drift = false) {
    const filename = path.resolve(__dirname, '../dist/panel.js'), code = fs.readFileSync(filename, 'utf8') + '\nmodule.exports.TestController = Controller;';
    const calls = [], repo = { id: '.', head: 'a'.repeat(40), branch: 'dev', path: '/fixture', version: 'before' };
    const context = { exports: {}, module: { exports: {} }, require: createRequire(filename), __dirname: path.dirname(filename), Editor: { Message: { async request(pkg, method, ...args) {
        calls.push([method, ...args]);
        if (method === 'prepare') return calls.filter(([m]) => m === 'prepare').length === 1 ? { ok: false, code: 'EDITOR_PREPARATION_REQUIRED', worktreeChange: true, error: 'save needed' } : { ok: true, data: { token: 'new-plan', paths: args[0].paths, title: 'fresh preview' } };
        if (method === 'prepare-editor') return { ok: true, data: answer };
        if (method === 'details') return { ok: true, data: { repo: { ...repo, version: 'after', head: drift ? 'b'.repeat(40) : repo.head } } };
        throw Error('unexpected: ' + method);
    } } } };
    vm.runInNewContext(code, context, { filename });
    const fake = { closed: false, epoch: 1, dialogEpoch: 1, selectionEpoch: 1, diffEpoch: 1, repoId: '.', details: { repo }, snapshot: { repositories: [repo] }, mode: 'working', renderRepos() {}, renderFiles() {}, updateButtons() {}, el() { return { hidden: false }; } };
    return { run: context.module.exports.TestController.prototype.requestPlan.bind(fake), calls };
}
test('panel resumes with new repo version but original paths/revision/line selection; never executes Git', async () => {
    const f = panelFixture(), operation = { action: 'discardLines', repo: '.', version: 'before', paths: ['fixed.txt'], revision: 'c'.repeat(40), lines: { path: 'fixed.txt', version: 'fixed-version', ids: ['line-1'] } };
    assert.equal((await f.run(operation)).token, 'new-plan'); const again = f.calls.filter(([m]) => m === 'prepare')[1][1];
    assert.equal(again.version, 'after'); assert.deepEqual(again.paths, operation.paths); assert.equal(again.revision, operation.revision); assert.deepEqual(again.lines, operation.lines); assert.equal(operation.version, 'before'); assert.ok(!f.calls.some(([m]) => m === 'execute'));
});
test('panel cancellation does not re-prepare; branch or commit drift prevents continuation', async () => {
    const f = panelFixture(false); assert.equal(await f.run({ action: 'updateAll', repo: '.', version: 'before' }), undefined); assert.equal(f.calls.filter(([m]) => m === 'prepare').length, 1);
    const g = panelFixture(true, true); await assert.rejects(g.run({ action: 'updateAll', repo: '.', version: 'before' }), /提交已变化/); assert.equal(g.calls.filter(([m]) => m === 'prepare').length, 1);
});
test('discard flow closes dirty tabs via Creator, never saves or writes Git, and preserves clean scenes',async()=>{
 const f=fixture({dirty:true});f.data.consent='discard';
 f.state().scenes.push({uuid:'clean',name:'clean.scene',type:'scene',dirty:false});
 const request=f.host.request;
 f.host.request=async(channel,message,...args)=>{
  if(message==='close-scene'){
   const current=await request(channel,'query-current-scene');f.calls.push(['close-scene']);
   f.state().scenes=f.state().scenes.filter(s=>s.uuid!==current);f.state().dirty=false;return true;
  }
  return request(channel,message,...args);
 };
 assert.equal(await prepareEditorForGit(true,f.host),true);
 assert.deepEqual(f.state().scenes.map(s=>s.uuid),['clean']);
 assert.equal(f.calls.some(([m])=>m==='multi-save-all-scene'),false);
});
test('for a commit an unsaved tab matters only when it is one of the files concerned',async()=>{
 const host=(dirty,scenes,current='s1',url='db://assets/main.scene')=>async(channel,message)=>message==='query-dirty'?dirty:message==='multi-scene-query'?scenes:message==='query-current-scene'?current:message==='query-asset-info'?{uuid:current,url}:undefined;
 const tab={uuid:'s1',name:'main',type:'scene',dirty:true};
 assert.equal(await checkEditorFor(host(false,[{...tab,dirty:false}]),['assets/a.prefab']),undefined,'nothing unsaved, nothing to say');
 // A commit reads its files from disk: edits in a tab that is neither in the commit nor in its task stay where they are, and the plan says so.
 assert.match(await checkEditorFor(host(true,[tab]),['assets/a.prefab','assets/a.prefab.meta']),/assets\/main\.scene 在 Creator 里有未保存改动.*提交不包含这些改动/);
 for(const relevant of [['assets/main.scene'],['assets/a.prefab','assets/main.scene.meta']])await assert.rejects(checkEditorFor(host(true,[tab]),relevant),error=>error instanceof EditorPreparationRequiredError&&error.worktreeChange===false&&/需要先保存 assets\/main\.scene/.test(error.message));
 // What cannot be placed stops the commit as before.
 await assert.rejects(checkEditorFor(host(true,[tab],''),[]),EditorPreparationRequiredError);
 await assert.rejects(checkEditorFor(host(true,[tab,{uuid:'s2',name:'other',type:'prefab',dirty:true}]),[]),EditorPreparationRequiredError);
 await assert.rejects(checkEditorFor(host(null,[tab]),[]),/无法确认/);
});
test('only work on the files of the Creator checkout holds the editor up',()=>{
 assert.equal(holdsEditor({status:'running'}),true);
 assert.equal(holdsEditor({status:'running',editorFree:true}),false,'a fetch or a plain push leaves the files alone');
 assert.equal(holdsEditor({status:'success'}),false);assert.equal(holdsEditor(null),false);assert.equal(holdsEditor(undefined),false);
});
test('a scene cannot be closed, so dropping its edits is neither offered nor tried',async()=>{
 // Creator closes prefab editing only: close-scene on a scene answers false and changes nothing.
 const f=fixture({dirty:true,prefab:false});f.data.consent='discard';
 await assert.rejects(prepareEditorForGit(false,f.host),/场景“main\.scene”还有未保存改动.*不能靠关闭来丢弃.*保存并继续/);
 const [,detail,canDiscard]=f.calls.find(([m])=>m==='confirm');assert.equal(canDiscard,false);assert.match(detail,/不能靠关闭来丢弃/);assert.doesNotMatch(detail,/丢弃改动并继续/);
 assert.equal(writes(f).length,0,'nothing was sent to Creator');assert.equal(f.state().dirty,true);
 f.data.consent='save';assert.equal(await prepareEditorForGit(false,f.host),true,'saving is the way that works');
 // A prefab over a scene with unsaved edits of its own: the prefab closes, then the scene stops it and says so.
 const g=fixture({dirty:true});g.data.consent='discard';
 await assert.rejects(prepareEditorForGit(true,g.host),/场景“underlying\.scene”.*已关闭的 Prefab 不会恢复/);
 assert.equal(g.calls.find(([m])=>m==='confirm')[2],true);assert.deepEqual(writes(g).map(([m])=>m),['close-scene'],'one close for the prefab, none for the scene');
});
test('discard cancellation or changed tabs stop before continuing',async()=>{
 const f=fixture({dirty:true});f.data.consent='discard';f.data.failClose=true;
 await assert.rejects(prepareEditorForGit(true,f.host),/关闭已取消/);assert.equal(f.state().dirty,true);
 assert.equal(f.calls.some(([m])=>m==='multi-save-all-scene'),false);
 const g=fixture({dirty:true});g.host.confirm=async()=>{g.state().scenes.push({uuid:'new',type:'scene',dirty:true});return 'discard';};
 await assert.rejects(prepareEditorForGit(true,g.host),/标签已变化/);assert.equal(writes(g).length,0);
});

// 拉取、切换分支、同步只拦会被改写的文件：checkEditorTouching 按工程相对路径判断。
const { checkEditorTouching } = require('../dist/editor-preparation');
function touching({ scenes, dirty = false, current = 'a', urls = { a: 'db://assets/ui/A.prefab', s: 'db://assets/main.scene' } }) {
    return async (channel, message, ...args) => {
        if (message === 'query-dirty') return dirty;
        if (message === 'multi-scene-query') return clone(scenes);
        if (message === 'query-current-scene') return current;
        if (message === 'query-asset-info') return { uuid: args[0], url: urls[args[0]] };
        throw Error('unexpected: ' + message);
    };
}
test('a worktree change only stops for unsaved or Prefab-mode files it would rewrite', async () => {
    const required = (promise, pattern) => assert.rejects(promise, e => e instanceof EditorPreparationRequiredError && e.worktreeChange === true && pattern.test(e.message));
    // 没有草稿、没有 Prefab 编辑：什么都不说。
    assert.equal(await checkEditorTouching(touching({ scenes: [{ uuid: 's', name: 'main', type: 'scene', dirty: false }], current: 's' }), ['assets/main.scene']), undefined);
    // 正在编辑的 Prefab 没被改到：放行并点名；被改到（含它的 .meta）：拒绝。
    const prefab = touching({ scenes: [{ uuid: 'a', name: 'A', type: 'prefab', dirty: true }], dirty: true });
    assert.match(await checkEditorTouching(prefab, ['assets/script/x.ts', 'assets/script/x.ts.meta']), /assets\/ui\/A\.prefab 在 Creator 里有未保存改动，这次操作不改它/);
    await required(checkEditorTouching(prefab, ['assets/ui/A.prefab']), /会被这次操作改写/);
    await required(checkEditorTouching(prefab, ['assets/ui/A.prefab.meta']), /会被这次操作改写/);
    // Prefab 编辑模式下查不到底层场景的草稿：改到任何场景都拒绝。
    await required(checkEditorTouching(touching({ scenes: [{ uuid: 'a', name: 'A', type: 'prefab', dirty: false }] }), ['assets/other.scene']), /退出 Prefab 编辑/);
    // 干净的普通场景被改写没关系；有草稿的场景被改写要先保存。
    assert.equal(await checkEditorTouching(touching({ scenes: [{ uuid: 's', name: 'main', type: 'scene', dirty: false }], current: 's' }), ['assets/main.scene']), undefined);
    await required(checkEditorTouching(touching({ scenes: [{ uuid: 's', name: 'main', type: 'scene', dirty: true }], dirty: true, current: 's' }), ['assets/main.scene']), /保存/);
    // 不是当前标签的未保存标签定位不了：照旧拒绝。
    await required(checkEditorTouching(touching({ scenes: [{ uuid: 's', name: 'main', type: 'scene', dirty: false }, { uuid: 'b', name: 'B', type: 'prefab', dirty: true }], current: 's' }), ['assets/script/x.ts']), /无法确认/);
});

test('pull and branch switches hand the files they would rewrite to the editor check; other worktree changes keep the full check', async t => {
    const os = require('node:os'), { execFileSync } = require('node:child_process');
    const base = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'git-desk-touched-')));
    t.after(() => fs.promises.rm(base, { recursive: true, force: true }));
    const repo = path.join(base, 'repo'), remote = path.join(base, 'remote.git'), other = path.join(base, 'other');
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    execFileSync('git', ['init', '--bare', '-b', 'dev', remote]);
    fs.mkdirSync(repo); git(repo, 'init', '-b', 'dev'); git(repo, 'config', 'user.name', 'F'); git(repo, 'config', 'user.email', 'f@example.invalid');
    fs.mkdirSync(path.join(repo, 'assets')); fs.writeFileSync(path.join(repo, 'assets/a.ts'), 'a\n'); fs.writeFileSync(path.join(repo, 'assets/b.ts'), 'b\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base'); git(repo, 'remote', 'add', 'origin', remote); git(repo, 'push', '-u', 'origin', 'dev');
    execFileSync('git', ['clone', '-b', 'dev', remote, other]); git(other, 'config', 'user.name', 'O'); git(other, 'config', 'user.email', 'o@example.invalid');
    fs.writeFileSync(path.join(other, 'assets/b.ts'), 'b2\n'); git(other, 'commit', '-am', 'remote b'); git(other, 'push');
    git(repo, 'fetch', 'origin'); git(repo, 'branch', 'side', 'origin/dev');
    const checks = [], before = [], after = [];
    const desk = new GitDesk(repo, path.join(base, 'cache'), { checkEditor: async (worktree, relevant) => { checks.push([worktree, relevant]); }, beforeWorktreeChange: async relevant => { before.push(relevant); }, afterWorktreeChange: async relevant => { after.push(relevant); } });
    const version = async () => (await desk.snapshot(true)).repositories[0].version;
    await desk.prepare({ repo: '.', version: await version(), action: 'pull' });
    assert.deepEqual(checks.at(-1), [true, ['assets/b.ts']], 'pull names the incoming paths');
    await desk.prepare({ repo: '.', version: await version(), action: 'switch', branch: 'side' });
    assert.deepEqual(checks.at(-1), [true, ['assets/b.ts']], 'switch names the paths that differ from HEAD');
    // 执行拉取：按刚获取的 FETCH_HEAD 重新算，同一份路径交给 before/after。
    const plan = await desk.prepare({ repo: '.', version: await version(), action: 'pull' });
    desk.execute(plan.token);
    for (let n = 0; n < 500 && desk.task()?.status === 'running'; n++) await new Promise(r => setTimeout(r, 10));
    assert.equal(desk.task().status, 'success', desk.task().log);
    assert.deepEqual(before.at(-1), ['assets/b.ts']); assert.deepEqual(after.at(-1), ['assets/b.ts']);
    // 其他改工作区的操作（这里是 stash）仍按整体检查，不给路径。
    fs.writeFileSync(path.join(repo, 'assets/a.ts'), 'dirty\n');
    await desk.prepare({ repo: '.', version: await version(), action: 'stashPush' });
    assert.deepEqual(checks.at(-1), [true, undefined]);
});
