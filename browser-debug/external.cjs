'use strict';
// 外部预览：附着到 Git Desk 自己启动的 Chrome／Edge（见 actions.cjs launchExternal）里的项目预览页。
// 只连 127.0.0.1 上该配置的调试端口，只接受地址是项目预览地址的页面；断开、离开预览地址后不再执行任何命令。
// 运行环境保护（rel 拒绝、正式服输入授权）在 src/preview-debug.ts 里对每个会话分别生效，这里只负责连接。
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { profileOptions } = require('./setup.cjs');
const { InspectorFrames } = require('./inspector-frames.cjs');
const launchRecordName = 'git-desk-launch.json';
const targetIdPattern = /^[A-Za-z0-9]{8,64}$/;
const maxMessageBytes = 64 * 1024 * 1024;
// 只比较来源和路径：引擎或页面自己加的查询串、#hash 不影响是否为项目预览页。
function allowedUrl(value, expected) {
    try { const u = new URL(value), e = new URL(expected); return u.origin === e.origin && u.pathname === e.pathname; } catch { return false; }
}
// 只回报来源和路径，查询串里可能带登录令牌。
function plainUrl(value) {
    try { const u = new URL(value); return u.origin + u.pathname; } catch { return ''; }
}

// --- 启动记录：证明这个调试端口属于 Git Desk 为本项目、本配置名启动的浏览器 ---
function launchRecordFile(options) { return path.join(options.profile, launchRecordName); }
function writeLaunchRecord(options, pid, now = Date.now()) {
    fs.mkdirSync(options.profile, { recursive: true, mode: 0o700 });
    const file = launchRecordFile(options), temporary = file + '.' + crypto.randomUUID();
    fs.writeFileSync(temporary, JSON.stringify({ schema: 1, projectId: options.id, profile: options.profileName, port: options.port, pid, launchedAt: new Date(now).toISOString() }) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
}
function processAlive(pid) {
    try { process.kill(pid, 0); return true; } catch (error) { return error && error.code === 'EPERM'; }
}
// 返回启动记录；记录缺失、属于其他项目／配置／端口或进程已退出时抛出原因。
// 端口上可能已有旧版工具栏按钮或手动启动的浏览器：它没有记录，再调用启动工具也只会回报“已在运行”，所以提示先关闭。
function verifyLaunch(options, alive = processAlive) {
    let record;
    const restart = '；若调试端口 127.0.0.1:' + options.port + ' 上已有浏览器（旧版工具栏按钮或手动启动），先关闭它，再用 browser_debug_launch_external 启动';
    try { record = JSON.parse(fs.readFileSync(launchRecordFile(options), 'utf8')); }
    catch (error) { throw Error(error && error.code === 'ENOENT' ? `配置 ${options.profileName} 没有 Git Desk 的启动记录` + restart : '外部预览启动记录无效' + restart); }
    if (!record || record.schema !== 1 || record.projectId !== options.id || record.profile !== options.profileName || record.port !== options.port || !Number.isSafeInteger(record.pid) || record.pid <= 0)
        throw Error('外部预览启动记录与当前项目或配置不符' + restart);
    if (!alive(record.pid)) throw Error(`配置 ${options.profileName} 的外部预览浏览器已退出（记录的进程不在了）` + restart);
    return record;
}

// --- 只读访问调试端口的 HTTP 列表 ---
function readTargets(port, timeoutMs = 1500) {
    return new Promise(resolve => {
        let settled = false;
        const finish = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
        const timer = setTimeout(() => { finish(null); req.destroy(); }, timeoutMs);
        const req = http.get({ hostname: '127.0.0.1', port, path: '/json/list' }, response => {
            let data = '';
            response.setEncoding('utf8');
            response.on('data', chunk => { data += chunk; if (data.length > 1024 * 1024) { finish(null); req.destroy(); } });
            response.on('end', () => { try { finish(JSON.parse(data)); } catch { finish(null); } });
            response.on('error', () => finish(null));
            response.on('aborted', () => finish(null));
        });
        req.on('error', () => finish(null));
    });
}
// 列出该配置浏览器里的页面；eligible 表示可以附着（有有效启动记录、类型为页面且地址是项目预览地址）。
async function listTargets(options, read = readTargets, launched = true) {
    const tabs = await read(options.port);
    if (!Array.isArray(tabs)) return null;
    return tabs.filter(tab => tab && typeof tab.id === 'string').slice(0, 50).map(tab => ({
        targetId: tab.id, type: String(tab.type || ''), url: plainUrl(String(tab.url || '')),
        eligible: launched && tab.type === 'page' && targetIdPattern.test(tab.id) && allowedUrl(String(tab.url || ''), options.url) }));
}

// --- 最小 WebSocket 客户端（RFC 6455，只做 CDP 需要的文本帧），只连 127.0.0.1 ---
class LoopbackSocket {
    constructor(socket, head) {
        this.socket = socket; this.chunks = []; this.size = 0; this.need = 2; this.fragments = null; this.fragmentBytes = 0;
        this.open = true; this.onmessage = null; this.onclose = null;
        socket.setNoDelay?.(true);
        socket.on('data', chunk => this.receive(chunk));
        socket.on('close', () => this.closed());
        socket.on('error', () => this.closed());
        if (head && head.length) this.receive(Buffer.from(head));
    }
    frame(opcode, payload) {
        const mask = crypto.randomBytes(4), length = payload.length;
        const header = length < 126 ? Buffer.from([0x80 | opcode, 0x80 | length])
            : length < 65536 ? Buffer.from([0x80 | opcode, 0x80 | 126, length >> 8, length & 255])
            : Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 127, 0, 0, 0, 0]), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(length); return b; })()]);
        const body = Buffer.alloc(length);
        for (let i = 0; i < length; i++) body[i] = payload[i] ^ mask[i & 3];
        this.socket.write(Buffer.concat([header, mask, body]));
    }
    send(text) { if (!this.open) throw Error('外部预览调试连接已断开'); this.frame(1, Buffer.from(text, 'utf8')); }
    receive(chunk) {
        if (!this.open) return;
        this.chunks.push(chunk); this.size += chunk.length;
        if (this.size < this.need) return;
        let buffer = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
        for (;;) {
            if (buffer.length < 2) { this.need = 2; break; }
            const first = buffer[0], second = buffer[1], fin = (first & 0x80) !== 0, opcode = first & 0x0f, masked = (second & 0x80) !== 0;
            let length = second & 0x7f, offset = 2;
            if (length === 126) { if (buffer.length < 4) { this.need = 4; break; } length = buffer.readUInt16BE(2); offset = 4; }
            else if (length === 127) { if (buffer.length < 10) { this.need = 10; break; } if (buffer.readUInt32BE(2) !== 0) return this.fail(); length = buffer.readUInt32BE(6); offset = 10; }
            if (length > maxMessageBytes) return this.fail();
            const total = offset + (masked ? 4 : 0) + length;
            if (buffer.length < total) { this.need = total; break; }
            let payload = buffer.subarray(offset + (masked ? 4 : 0), total);
            if (masked) { const key = buffer.subarray(offset, offset + 4); payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3]; }
            buffer = buffer.subarray(total);
            if (!this.handle(fin, opcode, payload)) return;
        }
        this.chunks = buffer.length ? [buffer] : []; this.size = buffer.length;
    }
    handle(fin, opcode, payload) {
        if (opcode === 8) { this.closed(); return false; }
        if (opcode === 9) { this.frame(10, payload); return true; }
        if (opcode === 10) return true;
        if (opcode === 1 || opcode === 2) { this.fragments = [payload]; this.fragmentBytes = payload.length; }
        else if (opcode === 0 && this.fragments) { this.fragments.push(payload); this.fragmentBytes += payload.length; }
        else { this.fail(); return false; }
        if (this.fragmentBytes > maxMessageBytes) { this.fail(); return false; }
        if (fin) { const text = Buffer.concat(this.fragments).toString('utf8'); this.fragments = null; this.fragmentBytes = 0; this.onmessage?.(text); }
        return this.open;
    }
    fail() { this.socket.destroy(); this.closed(); }
    closed() { if (!this.open) return; this.open = false; this.chunks = []; this.size = 0; this.onclose?.(); }
    close() { if (!this.open) return; try { this.socket.write(Buffer.from([0x88, 0x80, 0, 0, 0, 0])); } catch {} this.socket.end(); this.closed(); }
}
function openLoopbackSocket(port, pathName, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const key = crypto.randomBytes(16).toString('base64');
        const req = http.request({ hostname: '127.0.0.1', port, path: pathName, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' } });
        const timer = setTimeout(() => req.destroy(Error('连接外部预览调试端口超时')), timeoutMs);
        req.once('response', response => { clearTimeout(timer); response.resume(); reject(Error('调试端口拒绝连接：HTTP ' + response.statusCode)); });
        req.once('error', error => { clearTimeout(timer); reject(error); });
        req.once('upgrade', (response, socket, head) => {
            clearTimeout(timer);
            const expected = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
            if (response.headers['sec-websocket-accept'] !== expected) { socket.destroy(); reject(Error('调试端口握手无效')); return; }
            resolve(new LoopbackSocket(socket, head));
        });
        req.end();
    });
}
class CdpConnection {
    constructor(socket, commandTimeoutMs = 30000) {
        this.socket = socket; this.nextId = 1; this.pending = new Map(); this.listeners = new Set(); this.closeListeners = new Set(); this.commandTimeoutMs = commandTimeoutMs;
        socket.onmessage = text => {
            let message; try { message = JSON.parse(text); } catch { return; }
            if (message && Number.isSafeInteger(message.id) && this.pending.has(message.id)) {
                const item = this.pending.get(message.id); this.pending.delete(message.id); clearTimeout(item.timer);
                if (message.error) item.reject(Error(String(message.error.message || '调试命令失败'))); else item.resolve(message.result);
            } else if (message && typeof message.method === 'string') for (const listener of this.listeners) listener(message.method, message.params || {});
        };
        socket.onclose = () => {
            for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(Error('外部预览调试连接已断开')); }
            this.pending.clear();
            for (const listener of this.closeListeners) listener();
        };
    }
    get open() { return this.socket.open; }
    send(method, params = {}) {
        return new Promise((resolve, reject) => {
            if (!this.socket.open) { reject(Error('外部预览调试连接已断开')); return; }
            const id = this.nextId++;
            const timer = setTimeout(() => { this.pending.delete(id); reject(Error(`调试命令 ${method} 在 ${this.commandTimeoutMs / 1000} 秒内没有返回`)); }, this.commandTimeoutMs);
            timer.unref?.();
            this.pending.set(id, { resolve, reject, timer });
            try { this.socket.send(JSON.stringify({ id, method, params })); } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
        });
    }
    close() { this.socket.close(); }
}

// 一个外部预览页面；接口与 EmbeddedPreview 中 PreviewDebugService 用到的部分一致。
class ExternalPreview {
    constructor(options, targetId, connection, url, logger = console, nativeImage = null) {
        this.nativeImage = nativeImage; this.options = options; this.profileName = options.profileName; this.rawTargetId = targetId; this.connection = connection;
        this.url = url; this.generation = 1; this.listeners = new Set(); this.logger = logger; this.closedByUs = false;
        const self = this;
        // 检查器只注入主 frame：游戏画布在预览页主文档里。
        const frame = { processId: 0, routingId: 0, name: 'main', get url() { return self.url; }, executeJavaScript: code => self.evaluate(code) };
        this.inspector = new InspectorFrames({ isDestroyed: () => !self.status().connected, mainFrame: { framesInSubtree: [frame] } });
        connection.listeners.add((method, params) => {
            if (method === 'Page.frameNavigated' && params && params.frame && !params.frame.parentId) { this.url = String(params.frame.url || ''); this.generation++; }
            if (!allowedUrl(this.url, this.options.url)) return;
            for (const listener of this.listeners) {
                try { listener(method, params || {}); } catch (error) { this.logger.error('[外部预览] 事件处理失败：' + String(error && error.message || error)); }
            }
        });
        connection.closeListeners.add(() => { this.generation++; this.inspector.close(); });
    }
    onEvent(listener) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
    status() {
        const present = this.connection.open;
        return { present, connected: present && allowedUrl(this.url, this.options.url),
            targetId: 'external-' + this.profileName + '-' + this.rawTargetId.slice(0, 12) + '-' + this.generation, generation: this.generation };
    }
    describe() { return { kind: 'external', profile: this.profileName, port: this.options.port, cdpTargetId: this.rawTargetId, url: plainUrl(this.url), ...this.status() }; }
    async command(method, params = {}) {
        const state = this.status();
        if (!state.connected) throw Error(state.present ? '外部预览已离开项目预览地址，命令未执行' : '外部预览未连接');
        const result = await this.connection.send(method, params);
        if (this.status().targetId !== state.targetId || !this.status().connected) throw Error('查询期间预览已变化');
        return result;
    }
    async evaluate(expression, { awaitPromise = true } = {}) {
        const response = await this.command('Runtime.evaluate', { expression, returnByValue: true, silent: true, awaitPromise });
        if (response && response.exceptionDetails) throw Error(String(response.exceptionDetails.exception && response.exceptionDetails.exception.description || response.exceptionDetails.text || '页面求值失败').split('\n')[0].replace(/^(Uncaught )?\w*Error: /, ''));
        return response && response.result ? response.result.value : undefined;
    }
    async screenshot() {
        const response = await this.command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        if (!response || !response.data) throw Error('截图失败');
        return Buffer.from(response.data, 'base64');
    }
    // 与内嵌预览相同：只截一次整屏，用 Electron NativeImage 从同一张图裁出区域，pixels、full 和 pixelClip 来自同一帧。
    async screenshotRegion(space, padding) {
        if (!this.nativeImage) throw Error('外部预览节点截图需要 Electron NativeImage，未截图');
        const { left, top, right, bottom, width, height, visible } = space;
        if (!visible || ![left, top, right, bottom, width, height, visible.left, visible.top, visible.right, visible.bottom, padding].every(Number.isFinite)
            || width <= 0 || height <= 0 || Math.min(right, visible.right) <= Math.max(left, visible.left)
            || Math.min(bottom, visible.bottom) <= Math.max(top, visible.top)) throw Error('节点在整屏截图中没有可见区域');
        const x = Math.max(visible.left, left - padding), y = Math.max(visible.top, top - padding);
        const endX = Math.min(visible.right, right + padding), endY = Math.min(visible.bottom, bottom + padding);
        const clip = { x, y, width: endX - x, height: endY - y, scale: 1 };
        const full = await this.screenshot();
        if (full.length > 20 * 1024 * 1024) throw Error('整屏截图超过 20 MiB');
        const image = this.nativeImage.createFromBuffer(full, { scaleFactor: 1 });
        const size = image.getSize();
        if (image.isEmpty() || size.width <= 0 || size.height <= 0) throw Error('无法读取整屏截图尺寸');
        const px = Math.floor(x * size.width / width), py = Math.floor(y * size.height / height);
        const pixelClip = { x: px, y: py, width: Math.ceil(endX * size.width / width) - px, height: Math.ceil(endY * size.height / height) - py };
        return { pixels: image.crop(pixelClip).toPNG(), full, clip, pixelClip, screenshotSize: size };
    }
    inspectorCall(method, args) { return this.inspector.call('0:0', method, args); }
    // 刷新外部预览并等待新页面加载；只清该浏览器的 HTTP 缓存，不动 cookie 和本地存储。
    async reload({ timeoutMs = 15000, clearHttpCache = false } = {}) {
        const before = this.generation, started = Date.now(), limit = Math.min(Math.max(Number(timeoutMs) || 15000, 1000), 30000);
        if (clearHttpCache === true) await this.command('Network.clearBrowserCache');
        await this.command('Page.reload', { ignoreCache: false }).catch(error => { if (this.generation === before) throw error; });
        while (Date.now() - started < limit) {
            const state = this.status();
            if (state.connected && state.generation > before) return { reloaded: true, elapsedMs: Date.now() - started, targetId: state.targetId, clearHttpCache: clearHttpCache === true, note: '页面已重新导航；游戏可能仍在加载资源' };
            if (!state.present) break;
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        return { reloaded: false, elapsedMs: Date.now() - started, reason: this.status().present ? 'timeout' : 'disconnected', note: '未在时限内观察到页面重新导航；用 browser_debug_status 核对' };
    }
    close() { this.closedByUs = true; this.inspector.close(); this.listeners.clear(); this.connection.close(); }
}

// 附着到 Git Desk 启动的外部预览浏览器中的一个页面。依赖可注入，测试不碰真实浏览器。
async function attachExternal(project, profile, targetId, { logger = console, alive = processAlive, read = readTargets, connect = openLoopbackSocket, nativeImage = null, options: given } = {}) {
    const options = given || profileOptions(project, profile);
    if (typeof targetId !== 'string' || !targetIdPattern.test(targetId)) throw Error('targetId 无效：用 browser_debug_connect 只给 profile 列出可附着的页面');
    verifyLaunch(options, alive);
    const tabs = await read(options.port);
    if (!Array.isArray(tabs)) throw Error(`配置 ${options.profileName} 的调试端口 127.0.0.1:${options.port} 没有响应`);
    const tab = tabs.find(item => item && item.id === targetId);
    if (!tab) throw Error('外部预览浏览器里没有这个 targetId，页面可能已关闭');
    if (tab.type !== 'page') throw Error('只能附着到页面类型的 target');
    if (!allowedUrl(String(tab.url || ''), options.url)) throw Error('只能附着到项目预览地址 ' + options.url + ' 的页面，这个页面是 ' + (plainUrl(String(tab.url || '')) || '未知地址'));
    // WebSocket 地址由端口和 targetId 拼出，不使用列表里返回的地址，确保只连本机。
    const socket = await connect(options.port, '/devtools/page/' + targetId);
    const connection = new CdpConnection(socket);
    const page = new ExternalPreview(options, targetId, connection, String(tab.url), logger, nativeImage);
    try {
        for (const method of ['Runtime.enable', 'Log.enable', 'Network.enable', 'Page.enable']) await connection.send(method);
        const href = await connection.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true, silent: true });
        page.url = String(href && href.result && href.result.value || '');
        if (!allowedUrl(page.url, options.url)) throw Error('页面已离开项目预览地址');
    } catch (error) { page.close(); throw error; }
    return page;
}
// 只读：某个配置的启动记录和可附着页面，供 browser_debug_connect 只给 profile 时返回。
async function describeProfile(project, profile, { alive = processAlive, read = readTargets } = {}) {
    const options = profileOptions(project, profile);
    let launch = null, launchError = null;
    try { const record = verifyLaunch(options, alive); launch = { pid: record.pid, launchedAt: record.launchedAt }; }
    catch (error) { launchError = String(error && error.message || error); }
    const targets = await listTargets(options, read, !!launch);
    return { profile: options.profileName, port: options.port, previewUrl: options.url, launchedByGitDesk: !!launch, launch, launchError,
        reachable: targets !== null, targets: targets || [] };
}
module.exports = { ExternalPreview, describeProfile, CdpConnection, LoopbackSocket, attachExternal, listTargets, readTargets, verifyLaunch, writeLaunchRecord, launchRecordFile, openLoopbackSocket, processAlive, plainUrl, previewUrlMatches: allowedUrl };
