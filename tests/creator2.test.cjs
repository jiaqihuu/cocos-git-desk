'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { packageFiles, sourceOf } = require('../scripts/package.cjs');
const { prepareCreator2 } = require('../creator2/package-files.cjs');
const repo = path.resolve(__dirname, '..');

function stage(t) {
    const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-desk-creator2-')));
    t.after(() => fs.rmSync(project, { recursive: true, force: true }));
    const root = path.join(project, 'packages/cocos-git-desk');
    for (const file of packageFiles(repo)) {
        const target = path.join(root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(repo, sourceOf(file)), target);
    }
    prepareCreator2(root);
    return { project, root };
}

test('Creator 2 stages its package, Git-only MCP and shared panel without modifying the 3.x build', t => {
    const panel = path.join(repo, 'dist/panel.js'), before = fs.readFileSync(panel, 'utf8');
    const { root } = stage(t);
    const manifest = require(path.join(root, 'package.json'));
    assert.equal(manifest.version, require('../package.json').version);
    assert.equal(manifest.editor, '>=2.4.15 <3.0.0');
    assert.equal(manifest.panels, undefined);
    assert.equal(manifest.contributions, undefined);
    assert.equal(manifest.panel.type, 'dockable');
    for (const file of [manifest.main, manifest.panel.main, manifest['scene-script'], 'dist/headless.js']) {
        assert.ok(fs.existsSync(path.join(root, file)), file);
    }
    for (const file of ['mcp.json', 'codex-config.toml']) {
        const template = fs.readFileSync(path.join(root, 'templates', file), 'utf8');
        assert.match(template, /packages\/cocos-git-desk\/scripts\/git-desk-mcp\.py/);
        assert.doesNotMatch(template, /extensions\/cocos-git-desk/);
    }
    const catalogue = require(path.join(root, 'static/mcp-tools.core.json'));
    assert.ok(catalogue.length && catalogue.every(tool => tool.name.startsWith('git_desk_')));
    for (const file of ['static/mcp-tools.inspector.json', 'dist/main.js', 'browser-debug', 'creator2/package-files.cjs']) {
        assert.ok(!fs.existsSync(path.join(root, file)), file);
    }
    assert.equal(fs.readFileSync(panel, 'utf8'), before);
    assert.throws(() => prepareCreator2(repo), /staging/);
    assert.equal(require(path.join(root, 'dist/headless.js')).headlessCache(path.dirname(path.dirname(root))), path.join(root, '.cache'));
    const panelHost = require(path.join(root, 'creator2/panel-host'));
    let received;
    const listener = id => { received = id; };
    const message = 'cocos-git-desk:scope-review-requested';
    panelHost.editor.Message.addBroadcastListener(message, listener);
    panelHost.messages[message](null, 'review');
    panelHost.editor.Message.removeBroadcastListener(message, listener);
    panelHost.messages[message](null, 'later');
    assert.equal(received, 'review');
});

test('Creator 2 scene script fails closed during reload and preserves both Undo states and Prefab mode', () => {
    const sandbox = { module: {}, Editor: { Undo: { dirty: () => false } },
        cc: { engine: { editingRootNode: null } },
        _Scene: { _inited: true, isLoadingScene: false, currentScene: () => ({}), Undo: { dirty: () => false } } };
    vm.runInNewContext(fs.readFileSync(path.join(repo, 'creator2/scene.js'), 'utf8'), sandbox);
    function read() {
        let response;
        sandbox.module.exports.state({ reply(error, value) { response = { error, value }; } });
        return response;
    }
    assert.equal(read().value.dirty, false);
    sandbox.Editor.Undo.dirty = () => true;
    assert.equal(read().value.dirty, true);
    sandbox.Editor.Undo.dirty = () => false;
    sandbox._Scene.Undo.dirty = () => true;
    assert.equal(read().value.dirty, true);
    sandbox.cc.engine.editingRootNode = {};
    assert.equal(read().value.prefab, true);
    sandbox._Scene.Undo.dirty = () => undefined;
    assert.ok(read().error);
    sandbox._Scene.isLoadingScene = true;
    assert.ok(read().error);
});

test('Creator 2 checks drafts before and after pausing, resumes on errors and refreshes only changed assets', async t => {
    const { project, root } = stage(t);
    const { createHost } = require(path.join(root, 'creator2/host'));
    let watch = 'watch-on', dirty = false, prefab = false, corrupt = false, dirtyAfterPause = false;
    const events = [];
    const editor = {
        Scene: { callSceneScript(_name, _method, _args, cb) { cb(null, corrupt ? {} : { dirty, prefab }); } },
        AssetDB: { loading: false },
        assetdb: {
            getWatchState: () => watch,
            watchOFF() { watch = 'watch-off'; events.push('pause'); if (dirtyAfterPause) dirty = true; },
            watchON() { watch = 'watch-on'; events.push('resume'); },
            refresh(url, cb) { events.push(url); cb(null); },
        },
        Ipc: { sendToPanel(_panel, method) { events.push(method); } },
    };
    const host = createHost(editor, project, path.join(root, '.cache'), () => null);
    dirty = true;
    await assert.rejects(host.beforeWorktreeChange());
    dirty = false; prefab = true;
    await assert.rejects(host.beforeWorktreeChange());
    prefab = false; corrupt = true;
    await assert.rejects(host.beforeWorktreeChange());
    assert.deepEqual(events, []);
    corrupt = false; dirtyAfterPause = true;
    await assert.rejects(host.beforeWorktreeChange());
    assert.deepEqual(events.splice(0), ['pause', 'resume']);
    dirty = false; dirtyAfterPause = false;
    await host.beforeWorktreeChange();
    await host.afterWorktreeChange(undefined, ['README.md']);
    assert.deepEqual(events.splice(0), ['pause', 'resume']);
    await host.beforeWorktreeChange();
    dirty = true;
    await assert.rejects(host.afterWorktreeChange(undefined, ['assets/main.fire']));
    assert.deepEqual(events.splice(0), ['pause', 'resume', 'db://assets']);
    dirty = false;
    await host.beforeWorktreeChange();
    await host.afterWorktreeChange(undefined, ['assets/main.fire']);
    assert.deepEqual(events, ['pause', 'resume', 'db://assets', 'scene:soft-reload']);
});

test('Creator 2 IPC reads a real repository and gates staged writes with the current panel session', async t => {
    const { project, root } = stage(t);
    const git = (...args) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim();
    git('init', '-q');
    fs.writeFileSync(path.join(project, '.gitignore'), 'packages/\n');
    fs.writeFileSync(path.join(project, 'sample.txt'), 'initial\n');
    git('add', '.gitignore', 'sample.txt');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init');
    fs.appendFileSync(path.join(project, 'sample.txt'), 'new line\n');
    const previous = global.Editor;
    const pkg = require(root);
    global.Editor = { lang: 'en', Project: { path: project }, error: () => {}, Panel: { open() {} } };
    try {
        pkg.load();
        const call = (method, ...args) => new Promise(resolve => {
            pkg.messages.rpc({ reply(error, value) { assert.ifError(error); resolve(value); } }, method, args);
        });
        const snapshot = await call('snapshot', true);
        assert.ok(snapshot.ok, snapshot.error);
        assert.equal(snapshot.data.repositories[0].id, '.');
        assert.equal((await call('history', '.', 0)).data.length, 1);
        assert.ok((await call('diff', { repo: '.', path: 'sample.txt', area: 'worktree' })).ok);
        const operation = { action: 'stage', repo: '.', paths: ['sample.txt'], version: snapshot.data.repositories[0].version };
        assert.equal((await call('prepare', operation)).code, 'PANEL_SESSION_REQUIRED');
        assert.equal((await call('constructor')).ok, false);
        assert.equal((await call('runtime-inspector-open')).ok, false);
        const file = path.join(root, '.cache/panel-session');
        const session = { gitDeskPanelSession: fs.readFileSync(file, 'utf8') };
        const plan = await call('prepare', operation, session);
        assert.ok(plan.ok, plan.error);
        assert.equal((await call('execute', plan.data.token, { gitDeskPanelSession: 'stale' })).ok, false);
        const started = await call('execute', plan.data.token, session);
        assert.ok(started.ok, started.error);
        let task = started.data;
        for (let i = 0; i < 200 && task.status === 'running'; i++) {
            await new Promise(resolve => setTimeout(resolve, 50));
            task = (await call('task')).data;
        }
        assert.equal(task.status, 'success', task.log);
        assert.equal(git('diff', '--cached', '--name-only'), 'sample.txt');
        fs.writeFileSync(file, 'replacement');
        await pkg.unload();
        assert.equal(fs.readFileSync(file, 'utf8'), 'replacement');
        assert.ok(!fs.existsSync(path.join(root, '.cache/agent-connection.json')));
    } finally {
        await pkg.unload();
        if (previous === undefined) delete global.Editor; else global.Editor = previous;
    }
});

test('Creator 2 resolves .fire files through AssetDB and never opens a scene over unsaved edits', async t => {
    const { project, root } = stage(t);
    const { navigate } = require(path.join(root, 'creator2/host'));
    const file = path.join(project, 'assets/test.fire');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '[]');
    let dirty = true;
    const calls = [];
    const editor = {
        assetdb: {
            assetInfoByPath: () => ({ uuid: 'test', url: 'db://assets/test.fire' }),
            uuidToFspath: () => file, uuidToUrl: () => 'db://assets/test.fire', loadMetaByUuid: () => ({}),
        },
        Scene: { callSceneScript(_name, _method, _args, cb) { cb(null, { dirty, prefab: false }); } },
        Ipc: { sendToMain(...args) { calls.push(args); } },
    };
    const request = action => navigate(editor, project, { fileTarget: async () => file }, () => false, '.', 'assets/test.fire', action);
    assert.equal((await request('describe')).canOpen, false);
    assert.ok(!(await request('open')).openRequested);
    assert.deepEqual(calls, []);
    dirty = false;
    assert.equal((await request('open')).openRequested, true);
    assert.deepEqual(calls, [['scene:open-by-uuid', 'test']]);
});
