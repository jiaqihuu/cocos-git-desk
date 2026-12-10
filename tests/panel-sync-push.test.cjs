const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

// The panel Controller without its DOM: el() hands out plain field objects, Editor.Message.request is scripted.
function fixture(reply) {
    const filename = path.resolve(__dirname, '../dist/panel.js'), exports = {}, calls = [], fields = new Map();
    const context = { exports, require: createRequire(filename), __dirname: path.dirname(filename), Editor: { Message: {
        request: async (pkg, method, ...args) => { calls.push({ method, args }); return reply(method, ...args); },
    } } };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8') + '\nexports.TestController = Controller;', context, { filename });
    const c = Object.create(exports.TestController.prototype);
    Object.assign(c, { warningPreferences: { read: () => [] }, closed: false, busy: false, planning: false, epoch: 1, dialogEpoch: 1, diffEpoch: 1, selectionEpoch: 1, repoId: '.', mode: 'working',
        selected: new Set(), selectedLines: new Set(), details: { repo: { version: 'v1', upstream: 'origin/dev', files: [] }, remoteBranches: [] },
        el(id) { if (!fields.has(id)) fields.set(id, { hidden: true, value: id === 'remote' ? 'origin' : '', checked: false, textContent: '', replaceChildren() {} }); return fields.get(id); },
        updateButtons() {}, renderPlanWarnings() {}, error(e) { this.lastError = e instanceof Error ? e.message : String(e); },
    });
    return { c, calls, field: id => c.el(id) };
}

test('the unified push arrow previews syncPush with an upstream and publishes normally without one', async () => {
    const f = fixture(() => ({ ok: false, error: 'preview only' }));
    await f.c.preparePush();
    assert.equal(f.calls[0].args[0].action, 'syncPush');
    assert.equal(f.calls[0].args[0].includePointers, false);
    f.c.details.repo.upstream = '';
    await f.c.preparePush();
    assert.equal(f.calls[1].args[0].action, 'push');
    assert.equal(f.calls[1].args[0].revision, undefined);
    f.c.busy = true;
    await f.c.preparePush();
    assert.equal(f.calls.length, 2);
});

test('daily push pins the displayed HEAD; first publication has no revision', async () => {
    const f = fixture(() => ({ ok:false, error:'preview only' }));
    f.c.details.repo.head = 'a'.repeat(40);
    await f.c.prepare('push');
    assert.equal(f.calls[0].args[0].action, 'push');
    assert.equal(f.calls[0].args[0].revision, f.c.details.repo.head);
    f.c.details.repo.upstream = '';
    await f.c.prepare('push');
    assert.equal(f.calls[1].args[0].revision, undefined);
});

test('a pointer refusal offers an explicit opt-in that re-prepares syncPush with includePointers, and the confirm names the replay', async () => {
    const refusal = '本地未推送提交包含子模块指针变化（assets/script/core）。确认要把这些指针一起推送时，在面板提示里点“允许推送子模块指针并重新预览”（MCP 传 includePointers: true）；否则…';
    const f = fixture((method, operation) => method !== 'prepare' ? { ok: true, data: {} } : operation.includePointers
        ? { ok: true, data: { token: 't', title: '同步后推送当前分支', description: '', paths: ['a.txt'], warnings: [], expiresAt: Date.now() + 60000 } }
        : { ok: false, error: refusal });
    f.field('pointers').checked = true;
    await f.c.prepare('syncPush');
    assert.equal(f.calls[0].args[0].includePointers, false, 'the commit-area pointer checkbox never leaks into a push');
    assert.match(f.c.lastError, /允许推送子模块指针并重新预览/);
    assert.equal(f.field('sync-push-pointers').hidden, false);
    await f.c.prepare('syncPush', undefined, true);
    assert.equal(f.calls[1].args[0].action, 'syncPush'); assert.equal(f.calls[1].args[0].includePointers, true);
    assert.equal(f.field('sync-push-pointers').hidden, true);
    assert.equal(f.field('modal').hidden, false);
    assert.equal(f.field('confirm').textContent, '确认重放本地提交并推送');
});

test('other syncPush refusals do not offer the pointer opt-in', async () => {
    const f = fixture(method => method === 'prepare' ? { ok: false, error: '本地提交与远端新提交修改了相同文件：a.txt' } : { ok: true, data: {} });
    await f.c.prepare('syncPush');
    assert.equal(f.field('sync-push-pointers').hidden, true);
});

test('the pointer opt-in is tied to the refused repository state and retires when it changes', async () => {
    const refusal = '本地未推送提交包含子模块指针变化（x）。确认要把这些指针一起推送时，在面板提示里点“允许推送子模块指针并重新预览”…';
    const f = fixture(method => method === 'prepare' ? { ok: false, error: refusal } : { ok: true, data: {} });
    f.c.error = function (e) { this.lastError = e instanceof Error ? e.message : String(e); this.el('notice').hidden = false; };
    await f.c.prepare('syncPush');
    assert.equal(f.field('sync-push-pointers').hidden, false); assert.equal(f.c.syncPointerOfferValid(), true);
    f.c.repoId = 'assets/shared';
    assert.equal(f.c.syncPointerOfferValid(), false, 'another repository is selected');
    f.c.repoId = '.'; f.c.details.repo.version = 'v2';
    assert.equal(f.c.syncPointerOfferValid(), false, 'the repository changed since the refusal');
    f.c.details.repo.version = 'v1'; f.field('notice').hidden = true;
    assert.equal(f.c.syncPointerOfferValid(), false, 'the notice was dismissed');
    f.c.hideSyncPointerOffer();
    assert.equal(f.field('sync-push-pointers').hidden, true); assert.equal(f.c.syncPointerOffer, undefined);
});

test('a working-tree refusal does not offer a push that leaves the local branch stale', async () => {
    const f = fixture(() => ({ ok: false, error: '本地状态阻止同步，请处理后继续线性同步' }));
    f.c.error = function (e) { this.lastError = String(e); this.el('notice').hidden = false; };
    await f.c.prepare('syncPush');
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].args[0].keepWorktree, undefined);
    assert.equal(f.c.syncPointerOffer, undefined);
});

test('English pointer review still requires a second preview and explicitly names the replay', async t => {
    const i18n = require('../dist/i18n');
    i18n.setLanguage('en');
    t.after(() => i18n.setLanguage(undefined));
    const f = fixture((method, operation) => method !== 'prepare' ? { ok: true, data: {} } : operation.includePointers
        ? { ok: true, data: { token: 'p', title: 'Sync and push the current branch', description: '', paths: ['assets/package'], warnings: [], expiresAt: Date.now() + 60000 } }
        : { ok: false, error: 'Submodule pointer changes require confirmation (includePointers: true).' });
    await f.c.preparePush();
    assert.equal(f.field('sync-push-pointers').hidden, false);
    assert.equal(f.calls[0].args[0].includePointers, false);
    await f.c.prepare('syncPush', undefined, true);
    assert.equal(f.field('confirm').textContent, 'Replay local commits and push');
    assert.equal(f.field('sync-push-pointers').hidden, true);
    assert.equal(f.calls.some(call => call.method === 'execute'), false);
});
