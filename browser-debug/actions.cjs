'use strict';
const fs = require('node:fs');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { configureClients, clientsConfigured, profileOptions, setPreviewUrl, browserCandidates, browserArgs } = require('./setup.cjs');
const { writeLaunchRecord, listTargets, verifyLaunch, processAlive, previewUrlMatches } = require('./external.cjs');
function targets(port) {
    return new Promise(resolve => {
        let settled = false;
        const finish = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
        const timer = setTimeout(() => { finish(null); req.destroy(); }, 1000);
        const req = http.get({ hostname: '127.0.0.1', port, path: '/json/list' }, response => {
            let data = '';
            response.on('data', chunk => { data += chunk; if (data.length > 1024 * 1024) { finish(null); req.destroy(); } });
            response.on('end', () => { try { finish(JSON.parse(data)); } catch { finish(null); } });
            response.on('error', () => finish(null));
            response.on('aborted', () => finish(null));
        });
        req.on('error', () => finish(null));
    });
}
// 浏览器把命令行里的预览地址打开后，页面地址可能多出引擎加上的查询串或 #hash，所以只比较来源和路径（与附着时的规则相同）。
// 冷启动的浏览器要几秒才出现页面，按截止时间轮询，不再只看固定的约 3 秒。
const previewWaitMs = 15000;
function hasPreviewPage(tabs, url) {
    return Array.isArray(tabs) && tabs.some(tab => tab && tab.type === 'page' && previewUrlMatches(String(tab.url || ''), url));
}
async function waitForPreview(options, readTargets = targets, timing = {}, legacyPause) {
    // Existing clients can still supply a bounded attempt count and a pause callback.
    const { timeoutMs = previewWaitMs, intervalMs = 250, now = Date.now,
        pause = legacyPause || (ms => new Promise(resolve => setTimeout(resolve, ms))) } = timing;
    let remaining = typeof timing === 'number' ? timing : Infinity;
    const deadline = now() + timeoutMs;
    for (;;) {
        if (hasPreviewPage(await readTargets(options.port), options.url)) return;
        const left = deadline - now();
        if (left <= 0 || --remaining <= 0) break;
        await pause(Math.min(intervalMs, left));
    }
    throw Error('The browser started but has not connected to the preview page. Check the Creator preview server.');
}
const opening = new Map();
// 按配置名启动外部预览浏览器（default 即工具栏「外部浏览器」用的配置；second 等名字各用独立目录和端口，
// 可登录第二个账号）。调试端口只监听 127.0.0.1，不使用 --disable-web-security；启动后在配置目录写启动记录，
// browser_debug_sessions 的 attach 只附着有这份记录且进程仍在的浏览器。端口上已有没有记录的浏览器时不补写记录
// （无法证明是谁启动的），只回报 launchedByGitDesk:false、页面都不可附着，并提示关闭后重新启动。
async function launchExternal(project, profile = 'default', deps = {}) {
    const options = profileOptions(project, profile);
    if (options.url === 'about:blank') throw Error('尚未取得当前工程 Creator 的预览地址，请先打开本工程调试预览');
    if (opening.has(options.profile)) return opening.get(options.profile);
    const task = (async () => {
        const read = deps.readTargets || targets;
        const existing = await read(options.port);
        const describe = async already => {
            let launchError = null;
            try { verifyLaunch(options, deps.alive || processAlive); } catch (error) { launchError = String(error && error.message || error); }
            const launched = launchError === null;
            return { profile: options.profileName, port: options.port, alreadyRunning: already, launchedByGitDesk: launched, ...(launched ? {} : { launchError }),
                targets: (await listTargets(options, read, launched)) || [],
                note: launched ? '用 browser_debug_sessions {action:"attach", profile, targetId} 附着；默认会话仍是内嵌预览，需要时加 select:true 或传 previewSession'
                    : '调试端口上的浏览器没有 Git Desk 的有效启动记录（旧版工具栏按钮或手动启动），不能附着；关闭这个浏览器后再调用 browser_debug_launch_external' };
        };
        if (Array.isArray(existing)) {
            if (hasPreviewPage(existing, options.url)) return describe(true);
            throw Error('调试端口 127.0.0.1:' + options.port + ' 已有其他页面，请关闭对应调试浏览器后重试。');
        }
        const binary = (deps.candidates || browserCandidates()).find(file => fs.existsSync(file));
        if (!binary) throw Error('未找到 Chrome 或 Edge。普通 Preview 的页面调试面板仍可使用。');
        fs.mkdirSync(options.profile, { recursive: true });
        const pid = await new Promise((resolve, reject) => {
            const child = (deps.spawn || spawn)(binary, browserArgs(options), { detached: true, stdio: 'ignore', shell: false });
            child.once('error', reject); child.once('spawn', () => { child.unref(); resolve(child.pid); });
        });
        writeLaunchRecord(options, pid);
        await waitForPreview(options, read, { timeoutMs: deps.timeoutMs, now: deps.now, pause: deps.pause });
        return describe(false);
    })();
    opening.set(options.profile, task);
    try { return await task; } finally { opening.delete(options.profile); }
}
// 工具栏入口：启动 default 配置；页面内的调试面板仍可使用，AI 工具要附着时用 browser_debug_sessions 的 attach。
async function openBrowser(project, options = {}) {
    if (options.url) setPreviewUrl(project, options.url);
    const result = await launchExternal(project, 'default');
    if (result.alreadyRunning) return result.launchedByGitDesk ? '调试页面已打开，请切换到调试浏览器。' : '调试页面已打开，请切换到调试浏览器。这个浏览器不是由当前版本 Git Desk 启动的，AI 工具不能附着；需要时关闭它，再点「外部浏览器」重新打开。';
    return '已打开预览浏览器；页面内的调试面板仍可使用。AI 工具默认观察内嵌预览，需要时可用 browser_debug_sessions 的 attach 附着这个浏览器。';
}
module.exports = { configureClients, clientsConfigured, openBrowser, launchExternal, waitForPreview, setPreviewUrl };
