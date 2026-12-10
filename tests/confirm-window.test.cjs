const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { parseConfirmDescription, renderConfirmPage, confirmUrls, openConfirmWindow } = require('../dist/confirm-window');

const PUSH = {
    action: 'push', title: '只推本次提交', paths: [], warnings: [],
    description: 'data-assets · next → origin/next\n远端：aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n待推提交（旧→新，共 2 个）：\n8888888888 更新示例项目构建流程（developer）\n1234567890 合并 dev（someone） [合并提交]\n远端地址：git@example.org:demo/data-assets.git',
};

test('推送说明拆成路线、字段、提交清单，推送地址单独成字段', () => {
    const blocks = parseConfirmDescription(PUSH.description);
    assert.deepEqual(blocks[0], { kind: 'route', repo: 'data-assets', from: 'next', to: 'origin/next' });
    assert.deepEqual(blocks[1], { kind: 'fields', rows: [{ label: '远端当前', value: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', mono: true }] });
    assert.equal(blocks[2].kind, 'list');
    assert.equal(blocks[2].heading, '待推提交（旧→新，共 2 个）');
    assert.deepEqual(blocks[2].items[0], { hash: '8888888888', text: '更新示例项目构建流程', meta: 'developer' });
    assert.deepEqual(blocks[2].items[1], { hash: '1234567890', text: '合并 dev', meta: 'someone', merge: true });
    assert.deepEqual(blocks[3], { kind: 'fields', rows: [{ label: '推送地址', value: 'git@example.org:demo/data-assets.git', mono: true }] });
});

test('同步后推送和强制同步的说明：仓库名并进路线，其余行不丢', () => {
    const sync = parseConfirmDescription('DemoGame\norigin/dev → dev\n本地 HEAD：' + 'a'.repeat(40) + '\n\n待推送提交（新→旧）：\nabcdef1234 修复：棋盘（x）\n…另有 3 个\n\n已获取该远端分支的最新提交。');
    assert.deepEqual(sync[0], { kind: 'route', repo: 'DemoGame', from: 'origin/dev', to: 'dev' });
    assert.equal(sync[1].rows[0].label, '本地 HEAD');
    assert.deepEqual(sync[2].items.map(item => item.text), ['修复：棋盘', '…另有 3 个']);
    assert.deepEqual(sync[3], { kind: 'text', lines: ['已获取该远端分支的最新提交。'] });
    const fork = parseConfirmDescription('范围：当前 Creator 项目主仓库及已初始化子模块。\n目标分支：dev\nassets/sub0 → dev · aaaa · origin');
    const text = JSON.stringify(fork);
    for (const part of ['范围', '目标分支', 'assets/sub0', 'dev · aaaa · origin']) assert.ok(text.includes(part), part);
});

test('确认页不含脚本，内容转义，按钮指向本次 nonce 地址且默认焦点在取消', () => {
    const nonce = 'n'.repeat(32);
    const html = renderConfirmPage({ ...PUSH, title: '<img src=x onerror=alert(1)>', warnings: ['将覆盖目标本地分支的独有提交', '不强推'], paths: ['a.ts'] }, { nonce, actionName: '推送', waitSeconds: 240 });
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /<img src=x/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /default-src 'none'/);
    const urls = confirmUrls(nonce);
    assert.ok(html.includes(`href="${urls.cancel}" autofocus>取消</a>`));
    assert.ok(html.includes(`href="${urls.confirm}">确认执行</a>`));
    assert.ok(html.indexOf('将覆盖') < html.indexOf('不强推'), '会覆盖内容的注意事项排前面');
    assert.match(html, /只有你点“确认执行”才会做/);
    assert.match(html, /4 分钟内不处理、关闭窗口或按 Esc 都算取消/);
    assert.match(html, /AI 请求推送/);
});

function fakeElectron({ failLoad = false, throwOnCreate = false } = {}) {
    const created = [];
    class BrowserWindow extends EventEmitter {
        constructor(options) {
            super();
            if (throwOnCreate) throw new Error('no window');
            this.options = options; this.destroyed = false; this.shown = false; this.webContents = new EventEmitter();
            this.webContents.setWindowOpenHandler = handler => { this.openHandler = handler; };
            created.push(this);
        }
        isDestroyed() { return this.destroyed; }
        destroy() { if (this.destroyed) return; this.destroyed = true; this.emit('closed'); }
        show() { this.shown = true; }
        focus() {}
        removeMenu() {}
        loadURL(url) { this.url = url; return failLoad ? Promise.reject(new Error('load failed')) : Promise.resolve().then(() => this.emit('ready-to-show')); }
    }
    return { electron: { BrowserWindow, nativeTheme: { shouldUseDarkColors: true } }, created };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const navigate = (window, url) => { let prevented = false; window.webContents.emit('will-navigate', { preventDefault() { prevented = true; } }, url); return prevented; };
const nonceOf = window => /gitdesk-confirm\.invalid\/([0-9a-f]{32})\//.exec(decodeURIComponent(window.url))[1];

test('只有点本次 nonce 的“确认执行”才返回 true，窗口随之关闭', async () => {
    const { electron, created } = fakeElectron();
    const answer = openConfirmWindow(electron, PUSH, { actionName: '推送' });
    await tick();
    const [window] = created;
    assert.equal(window.shown, true);
    assert.equal(window.options.webPreferences.javascript, false);
    assert.equal(window.options.webPreferences.nodeIntegration, false);
    assert.equal(window.options.webPreferences.devTools, false);
    assert.deepEqual(window.openHandler(), { action: 'deny' });
    assert.ok(navigate(window, confirmUrls(nonceOf(window)).confirm));
    assert.equal(await answer, true);
    assert.equal(window.destroyed, true);
});

test('别的 nonce、取消、Esc、关窗、超时都算取消', async () => {
    const cases = {
        wrongNonce: window => navigate(window, confirmUrls('0'.repeat(32)).confirm),
        cancel: window => navigate(window, confirmUrls(nonceOf(window)).cancel),
        otherPage: window => navigate(window, 'https://example.invalid/'),
        escape: window => window.webContents.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'Escape' }),
        close: window => window.destroy(),
        crash: window => window.webContents.emit('render-process-gone', {}, { reason: 'crashed' }),
    };
    for (const [name, act] of Object.entries(cases)) {
        const { electron, created } = fakeElectron();
        const answer = openConfirmWindow(electron, PUSH, { actionName: '推送' });
        await tick();
        act(created[0]);
        assert.equal(await answer, false, name);
        // 已经作答后再点确认也不会翻成 true。
        navigate(created[0], confirmUrls(nonceOf(created[0])).confirm);
        assert.equal(await answer, false, name);
    }
    const { electron, created } = fakeElectron();
    const answer = openConfirmWindow(electron, PUSH, { actionName: '推送', deadline: Date.now() + 20 });
    assert.equal(await answer, false);
    assert.equal(created[0].destroyed, true);
});

test('窗口建不出来或页面加载失败时返回 unavailable，交给调用方退回系统提示框', async () => {
    assert.equal(await openConfirmWindow(fakeElectron({ failLoad: true }).electron, PUSH, { actionName: '推送' }), 'unavailable');
    assert.throws(() => openConfirmWindow(fakeElectron({ throwOnCreate: true }).electron, PUSH, { actionName: '推送' }), /no window/);
});

test('“不覆盖”这类否定说法不标红；连续的子仓库路线合成一块；小标题用动作简称', () => {
    const html = renderConfirmPage({ action: 'forkResetDev', title: '强制同步到 dev 并清理未跟踪文件', description: '目标分支：dev\nassets/a → dev · aaaa · origin\nassets/b → dev · bbbb · origin', paths: [],
        warnings: ['只快进，远端变化则推送被拒、不覆盖。', '将覆盖目标本地分支的独有提交。'] }, { nonce: 'n'.repeat(32), actionName: '强制同步到 dev 并清理未跟踪文件' });
    assert.match(html, /<li class="destructive">将覆盖目标本地分支的独有提交。<\/li>/);
    assert.match(html, /<li>只快进，远端变化则推送被拒、不覆盖。<\/li>/);
    assert.equal((html.match(/<section class="route">/g) || []).length, 1);
    assert.match(html, /AI 请求强制同步 · 需要你确认/);
    assert.match(html, /<body class="danger">/);
});

test('挂到传入的 Creator 主窗口下；macOS 上先把应用带到前台', async () => {
    const { electron, created } = fakeElectron();
    const focused = [];
    electron.app = { focus: options => focused.push(options) };
    const parent = { title: 'Cocos Creator' };
    const answer = openConfirmWindow(electron, PUSH, { actionName: '推送', parent, platform: 'darwin' });
    await tick();
    assert.equal(created[0].options.parent, parent);
    assert.deepEqual(focused, [{ steal: true }]);
    created[0].destroy();
    assert.equal(await answer, false);
    const other = fakeElectron();
    other.electron.app = { focus: options => focused.push(options) };
    const second = openConfirmWindow(other.electron, PUSH, { actionName: '推送', platform: 'win32' });
    await tick();
    assert.equal('parent' in other.created[0].options, false);
    assert.equal(focused.length, 1);
    other.created[0].destroy();
    await second;
});
