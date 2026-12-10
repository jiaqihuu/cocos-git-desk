'use strict';
const { projectOptions } = require('./setup.cjs');
const { InspectorFrames } = require('./inspector-frames.cjs');
// A loading-phase failure: the runtime inspector shows it as waiting, not as an error.
function notConnected() { const error = Error('The preview is not connected yet'); error.code = 'PREVIEW_NOT_CONNECTED'; return error; }
function allowedUrl(value, expected) {
    try { const u = new URL(value), e = new URL(expected); return u.origin === e.origin && u.pathname === e.pathname; } catch { return false; }
}
// Owns the dedicated preview webview: validates it, attaches the CDP debugger, fans events out to
// in-process listeners and runs page evaluations for the inspector and the MCP tools.
// Embedded preview only (the panel adds gitDeskEmbedded=1); the external browser keeps Creator's toolbar. A new-document
// script runs before <html> exists, so the style waits for the document element instead of throwing.
const HIDE_PAGE_TOOLBAR = "(()=>{if(new URLSearchParams(location.search).get('gitDeskEmbedded')!=='1')return;const add=()=>{if(document.getElementById('git-desk-hide-toolbar'))return;const s=document.createElement('style');s.id='git-desk-hide-toolbar';s.textContent='body>.toolbar{display:none!important}';(document.head||document.documentElement).appendChild(s);};if(document.documentElement)add();else new MutationObserver((_,o)=>{if(document.documentElement){o.disconnect();add();}}).observe(document,{childList:true});})()";
// Reads Creator's preview toolbar (device list, rotate, debug mode, FPS, pause) from the page; null without one. Each read
// also re-applies the hiding, so a page the bind-time scripts missed (Creator's own reload, a rebind) still loses the row.
const PAGE_TOOLBAR_STATE = "(()=>{const t=document.querySelector('body>.toolbar');if(!t)return null;" + HIDE_PAGE_TOOLBAR + ";const q=s=>t.querySelector(s),pick=q('#view-select'),debug=q('#opts-debug-mode'),fps=q('#input-set-fps'),checked=s=>!!(q(s)&&q(s).classList.contains('checked'));return {ready:!t.classList.contains('disabled'),device:pick?pick.getAttribute('value')||'':'',devices:pick?[...pick.querySelectorAll('li[data-device]')].map(li=>({value:li.dataset.device,label:li.textContent.replace(/\\s+/g,' ').trim()})):[],rotated:checked('#btn-rotate'),debugMode:debug?debug.value:'',debugModes:debug?[...debug.options].map(o=>({value:o.value,label:o.textContent.trim()})):[],showFps:checked('#btn-show-fps'),fps:fps?Number(fps.value):null,paused:checked('#btn-pause'),pageHidden:getComputedStyle(t).display==='none'};})()";
const PAGE_TOOLBAR_ACTIONS = ['device', 'rotate', 'debugMode', 'showFps', 'fps', 'pause', 'step'];

class EmbeddedPreview {
    // options: url (git-desk.config.json preview.url), projectId, controlName (the page control object the
    // project bridge installs, if any) and engineVersions (which engines the inspector may be injected into).
    constructor(project, electron, logger = console, options = {}) {
        this.options = projectOptions(project, { url: options.url, projectId: options.projectId }); this.electron = electron;
        this.logger = logger;
        this.controlName = options.controlName || '__COCOS_GIT_DESK_PREVIEW_CONTROL__';
        this.engineVersions = options.engineVersions || ['3.8.x'];
        // persist: keeps localStorage, cookies and IndexedDB on disk, so the preview keeps its signed-in (or guest)
        // account across Creator restarts instead of starting as a new player every launch.
        this.partition = 'persist:cocos-git-desk-' + this.options.id;
        this.generation = 0; this.guest = null; this.listeners = new Set();
    }
    onEvent(listener) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
    async bind(id) {
        const guest = this.electron.webContents.fromId(id);
        if (!guest || guest.isDestroyed() || guest.getType() !== 'webview' || guest.session !== this.electron.session.fromPartition(this.partition)
            || !guest.hostWebContents || !guest.hostWebContents.getURL().startsWith('file://')
            || !(guest.getURL() === 'about:blank' || allowedUrl(guest.getURL(),this.options.url))) throw Error('Not the dedicated preview page of this project');
        // The same guest is kept only while its debugger is still attached; otherwise it is released and attached again.
        if (this.guest === guest && this.guestDebugger.isAttached()) return;
        this.release(); this.inspector = new InspectorFrames(guest, { engineVersions: this.engineVersions }); this.guest = guest; this.guestId = guest.id; this.guestDebugger = guest.debugger; this.generation++;
        this.onMessage = (_event, method, params) => {
            if (this.guest !== guest || guest.isDestroyed() || !allowedUrl(guest.getURL(),this.options.url)) return;
            if (method === 'Page.frameNavigated' && !params?.frame?.parentId) this.generation++;
            for (const listener of this.listeners) {
                try { listener(method, params || {}); } catch (error) { this.logger.error('[Git Desk] Preview event listener failed: ' + String(error && error.message || error)); }
            }
        };
        this.onNavigate = (event, url) => { if (!allowedUrl(url,this.options.url)) event.preventDefault(); };
        this.onConsole = (_event, level, message, line, sourceId) => {
            if(this.guest !== guest || guest.isDestroyed() || !allowedUrl(guest.getURL(),this.options.url))return;
            const text = plainConsoleText(message);
            const method = consoleMethod(level, text);
            const source = typeof sourceId === 'string' && sourceId ? `\n    ${sourceId}${Number.isFinite(line)&&line>0?':'+line:''}` : '';
            (this.logger[method] || this.logger.log)('[Git Desk] '+text+source);
        };
        this.onDestroyed = () => this.release();
        // A detach (DevTools, a crash) drops the binding, so status() reports the loss and the panel binds again.
        this.onDetach = () => { if (this.guest === guest) this.release(); };
        guest.setWindowOpenHandler(() => ({action:'deny'}));
        guest.on('will-navigate',this.onNavigate); guest.on('will-redirect',this.onNavigate);
        guest.on('console-message',this.onConsole);
        guest.once('destroyed',this.onDestroyed);
        try {
            guest.debugger.attach('1.3'); guest.debugger.on('message',this.onMessage); guest.debugger.on('detach',this.onDetach);
            for (const method of ['Runtime.enable','Log.enable','Network.enable','Page.enable']) {
                if (this.guest !== guest) throw Error('The preview panel was closed');
                await guest.debugger.sendCommand(method);
            }
            // The panel header carries Creator's preview controls, so the page's own toolbar row is hidden before it paints.
            await guest.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: HIDE_PAGE_TOOLBAR });
            // A rebind (extension reload, healed connection) keeps the live page, which the new-document script misses.
            await guest.debugger.sendCommand('Runtime.evaluate', { expression: HIDE_PAGE_TOOLBAR, silent: true });
            if (this.guest !== guest) throw Error('The preview panel was closed');
        } catch (error) { if (this.guest === guest) this.release(); throw error; }
    }
    inspectorFrames() { if(!this.inspector)throw notConnected();return this.inspector.list(); }
    inspectorCall(id,method,args) { if(!this.inspector)throw notConnected();return this.inspector.call(id,method,args); }
    status() {
        const guest = this.guest;
        return { present:!!guest && !guest.isDestroyed(), connected:!!guest && !guest.isDestroyed() && guest.debugger.isAttached() && allowedUrl(guest.getURL(),this.options.url),
            targetId:guest ? 'embedded-' + guest.id + '-' + this.generation : null, generation:this.generation };
    }
    // One CDP command against the current page; a page change during the call invalidates the result.
    async command(method, params = {}) {
        const guest = this.guest, state = this.status();
        if (!state.connected) throw Error('The embedded preview is not connected');
        const result = await guest.debugger.sendCommand(method, params);
        if (guest !== this.guest || !this.status().connected || state.targetId !== this.status().targetId) throw Error('The preview changed during the query');
        return result;
    }
    async evaluate(expression, { awaitPromise = true } = {}) {
        const response = await this.command('Runtime.evaluate', { expression, returnByValue: true, silent: true, awaitPromise });
        // CDP's description is "Error: message\n    at <anonymous>:7:48"; callers and the panel only need the message.
        if (response && response.exceptionDetails) throw Error(String(response.exceptionDetails.exception && response.exceptionDetails.exception.description || response.exceptionDetails.text || 'Page evaluation failed').split('\n')[0].replace(/^(Uncaught )?\w*Error: /, ''));
        return response && response.result ? response.result.value : undefined;
    }
    async screenshot() {
        const response = await this.command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        if (!response || !response.data) throw Error('Screenshot failed');
        return Buffer.from(response.data, 'base64');
    }
    // to the viewport; the whole page when no canvas is found. Returns PNG bytes. The page is captured whole and then
    // cropped by the image/viewport ratio: a CDP clip is off (and tiles the frame) once the panel zooms the page.
    async screenshotGame() {
        const rect = await this.evaluate("(()=>{const c=document.querySelector('#GameCanvas')||document.querySelector('#GameDiv canvas')||document.querySelector('canvas');if(!c)return null;const r=c.getBoundingClientRect(),x=Math.max(0,r.left),y=Math.max(0,r.top),w=Math.min(innerWidth,r.right)-x,h=Math.min(innerHeight,r.bottom)-y;return w>0&&h>0?{x,y,width:w,height:h,viewport:innerWidth}:null;})()", { awaitPromise: false });
        const full = await this.screenshot();
        if (!rect || ![rect.x, rect.y, rect.width, rect.height, rect.viewport].every(Number.isFinite) || !(rect.viewport > 0)) return { png: full, game: false };
        const image = this.electron.nativeImage.createFromBuffer(full), size = image.getSize(), ratio = size.width / rect.viewport;
        const x = Math.max(0, Math.round(rect.x * ratio)), y = Math.max(0, Math.round(rect.y * ratio));
        const width = Math.min(size.width - x, Math.round(rect.width * ratio)), height = Math.min(size.height - y, Math.round(rect.height * ratio));
        if (!(width > 0 && height > 0)) return { png: full, game: false };
        return { png: image.crop({ x, y, width, height }).toPNG(), game: true };
    }
    async pageToolbar() {
        if (!this.status().connected) return null;
        return await this.evaluate(PAGE_TOOLBAR_STATE, { awaitPromise: false }) || null;
    }
    // Drives the hidden toolbar through its own DOM controls, so Creator's handlers (and its saved options) stay in charge.
    async pageToolbarAction(action, value) {
        if (!PAGE_TOOLBAR_ACTIONS.includes(action)) throw Error('未知的预览设置：' + action);
        if ((action === 'device' || action === 'debugMode') && (typeof value !== 'string' || !value || value.length > 64)) throw Error('无效的预览设置值');
        if (action === 'fps' && !(Number.isInteger(value) && value >= 1 && value <= 240)) throw Error('FPS 需为 1～240 的整数');
        const script = "((action,value)=>{const t=document.querySelector('body>.toolbar');if(!t)throw Error('预览页没有 Cocos 工具栏');if(t.classList.contains('disabled'))throw Error('引擎尚未就绪，请稍后再试');const q=s=>{const e=t.querySelector(s);if(!e)throw Error('预览页缺少控件 '+s);return e;};const change=(e,v)=>{e.value=String(v);e.dispatchEvent(new Event('change',{bubbles:true}));};"
            + "if(action==='device'){const li=[...t.querySelectorAll('#view-select li[data-device]')].find(e=>e.dataset.device===value);if(!li)throw Error('没有这个分辨率选项');li.click();}"
            + "else if(action==='debugMode')change(q('#opts-debug-mode'),value);else if(action==='fps')change(q('#input-set-fps'),value);"
            + "else q({rotate:'#btn-rotate',showFps:'#btn-show-fps',pause:'#btn-pause',step:'#btn-step'}[action]).click();return true;})(" + JSON.stringify(action) + "," + JSON.stringify(value ?? null) + ")";
        await this.evaluate(script, { awaitPromise: false });
        return this.pageToolbar();
    }
    async screenshotRegion(space, padding) {
        const {left, top, right, bottom, width, height, visible} = space;
        if (!visible || ![left, top, right, bottom, width, height, visible.left, visible.top, visible.right, visible.bottom, padding].every(Number.isFinite)
            || width <= 0 || height <= 0 || Math.min(right, visible.right) <= Math.max(left, visible.left)
            || Math.min(bottom, visible.bottom) <= Math.max(top, visible.top)) throw Error('节点在整屏截图中没有可见区域');
        const x = Math.max(visible.left, left - padding), y = Math.max(visible.top, top - padding);
        const endX = Math.min(visible.right, right + padding), endY = Math.min(visible.bottom, bottom + padding);
        const clip = {x, y, width: endX - x, height: endY - y, scale: 1};
        // NativeImage sees exactly the same PNG as the full-screen tool, regardless of fit, manual zoom or display scale.
        const full = await this.screenshot();
        if (full.length > 20 * 1024 * 1024) throw Error('整屏截图超过 20 MiB');
        const image = this.electron.nativeImage.createFromBuffer(full, {scaleFactor: 1});
        const size = image.getSize();
        if (image.isEmpty() || size.width <= 0 || size.height <= 0) throw Error('无法读取整屏截图尺寸');
        const px = Math.floor(x * size.width / width), py = Math.floor(y * size.height / height);
        const pixelClip = {x: px, y: py, width: Math.ceil(endX * size.width / width) - px, height: Math.ceil(endY * size.height / height) - py};
        return {pixels: image.crop(pixelClip).toPNG(), full, clip, pixelClip, screenshotSize: size};
    }
    async pageStatus() {
        const state = this.status();
        if (!state.connected) return {...state,recording:null};
        const name = JSON.stringify(this.controlName);
        const value = await this.evaluate('window[' + name + '] ? window[' + name + '].status() : null', { awaitPromise: false });
        return {...state,recording:value || null};
    }
    // Layout of the preview page in CSS pixels, independent of the current zoom factor.
    async pageMetrics() {
        const state = this.status();
        if (!state.connected) return null;
        // Creator's preview sizes #GameDiv from the viewport at load time, and the viewport shrinks as the panel zooms in,
        // so fitting to #GameDiv ratchets the zoom up on every reload. The selected device's own size ("Name (393X852)",
        // swapped when rotated) does not depend on the zoom. Full-screen modes fill the viewport (0 × 0 keeps 100%);
        // a custom preview template without the device picker falls back to #GameDiv.
        const value = await this.evaluate("(()=>{const t=document.querySelector('.toolbar'),toolbar=t?t.offsetHeight:0,picker=document.querySelector('#view-select'),label=picker&&picker.querySelector('#name'),size=label&&/\\((\\d+)\\s*[xX\u00d7]\\s*(\\d+)\\)/.exec(label.textContent||'');if(size){const rotated=!!document.querySelector('#btn-rotate.checked');return {width:+size[rotated?2:1],height:+size[rotated?1:2],toolbar};}if(picker&&/FullScreen/.test(picker.getAttribute('value')||''))return {width:0,height:0,toolbar};const g=document.querySelector('#GameDiv');return {width:g?g.offsetWidth:0,height:g?g.offsetHeight:0,toolbar};})()", { awaitPromise: false });
        return value && Number.isFinite(value.width) && Number.isFinite(value.height) ? {width:value.width,height:value.height,toolbar:Number.isFinite(value.toolbar)?value.toolbar:0} : null;
    }
    release(id) {
        const guest = this.guest; if (!guest || id !== undefined && this.guestId !== id) return false;
        this.inspector?.close(); this.inspector=null;
        const debuggerSession = this.guestDebugger;
        this.guest = null; this.guestDebugger = null; this.guestId = undefined; this.generation++;
        guest.removeListener('will-navigate',this.onNavigate); guest.removeListener('will-redirect',this.onNavigate); guest.removeListener('destroyed',this.onDestroyed);
        guest.removeListener('console-message',this.onConsole);
        // The WebContents debugger getter throws after the destroyed event.
        debuggerSession.removeListener('message',this.onMessage); debuggerSession.removeListener('detach',this.onDetach);
        if (!guest.isDestroyed() && debuggerSession.isAttached()) debuggerSession.detach();
        return true;
    }
    async close() { this.release(); this.listeners.clear(); }
}
// Electron hands console-message the arguments joined, not printf-formatted. Game loggers that
// start with a DevTools format string ("%c%s…", "color:#…;") would otherwise show that verbatim.
const consoleFormat = /^(?:%[csdifoO])+[^\s]*\s+(?:(?:[a-z-]+\s*:\s*[^;]+;\s*)+)?/;
function plainConsoleText(message) {
    const text = String(message);
    return text.startsWith('%') ? text.replace(consoleFormat, '') : text;
}
// Some game loggers print every category through console.log with a bracketed tag such as
// [错误日志]; the tag decides the Creator console level so the console filters stay meaningful.
// Real warn/error levels win. Untagged lines keep their own level.
const tagLevels = { '错误日志': 'error', '警告日志': 'warn', '标准日志': 'log', '业务日志': 'log', '视图日志': 'log' };
const tagPattern = /^\s*(?:\[[^\]]{0,40}\]\s*)?\[([^\]]{1,12}日志)\]/;
function consoleMethod(level, text) {
    const base = level === 3 ? 'error' : level === 2 ? 'warn' : level === 0 ? 'debug' : 'log';
    if (level === 2 || level === 3) return base;
    const tag = tagPattern.exec(text)?.[1];
    return tag ? (tagLevels[tag] || 'info') : base;
}
module.exports = {EmbeddedPreview, allowedUrl, plainConsoleText, consoleMethod};
