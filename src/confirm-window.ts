import { t } from './i18n';
// AI 发起的推送、删分支、强制同步要人在 Creator 里亲手确认。原来用 Editor.Dialog.warn（系统提示框）：
// macOS 的提示框窄、居中、不能滚动，长哈希和远端地址折得很难看。这里改成 Git Desk 自己画的独立确认窗口：
// 页面不运行任何脚本（javascript:false），确认／取消是两个链接，主进程只认带本次随机 nonce 的那两个地址；
// 关闭窗口、按 Esc、超时、页面崩溃都按取消处理。窗口打不开时返回 'unavailable'，由调用方退回系统提示框。
import { randomBytes } from 'crypto';

export interface ConfirmWindowRequest {
    action: string;
    title: string;
    description: string;
    paths: readonly string[];
    warnings: readonly string[];
}

export type ConfirmField = { label: string; value: string; mono: boolean };
export type ConfirmItem = { hash?: string; text: string; meta?: string; merge?: boolean };
export type ConfirmBlock =
    | { kind: 'route'; repo?: string; from: string; to: string }
    | { kind: 'fields'; rows: ConfirmField[] }
    | { kind: 'list'; heading: string; items: ConfirmItem[] }
    | { kind: 'text'; lines: string[] };

/** 会改写或删掉内容的动作用红色强调；推送类用蓝色。 */
const DANGER_ACTIONS = new Set(['deleteBranch', 'forkResetPreferred', 'forkResetDev']);
// “不覆盖”“不强制”这类否定说法不算。
const DESTRUCTIVE = /(?<!不)(?:覆盖|清理|删除|丢弃|强制)|独有提交|不可恢复/;
/** 标题上方的小字：动作的简称，完整说法已经在标题里。 */
const KICKERS: Record<string, string> = { push: t('panel.html.push.span'), syncPush: '同步后推送', deleteBranch: '删除分支', forkResetPreferred: '强制同步', forkResetDev: '强制同步' };
/** 说明里个别标签单看有歧义，显示时换个说法；计划原文不变。 */
const LABEL_ALIASES: Record<string, string> = { 远端: '远端当前', 远端地址: '推送地址' };
const MAX_PATHS = 20;

const HASH_ITEM = /^([0-9a-f]{7,40})\s+(.*)$/i;
const MONO_VALUE = /[0-9a-f]{12,}|:\/\/|^[\w.-]+@[\w.-]+:|^refs\//i;
const FIELD = /^([^\s：:·…][^：:]{0,13})[：:]\s*(\S.*)$/;
const HEADING = /^([^：:]{1,40})[：:]$/;
const LIST_ITEM = /^(?:[0-9a-f]{7,40}\s|[…·•-]\s?)/i;

function commitItem(line: string): ConfirmItem {
    const match = HASH_ITEM.exec(line);
    if (!match) return { text: line.replace(/^[·•-]\s?/, '') };
    let text = match[2]!;
    const merge = /\s*\[合并提交\]$/.test(text);
    if (merge) text = text.replace(/\s*\[合并提交\]$/, '');
    const author = /^(.*?)（([^（）]+)）$/.exec(text);
    return { hash: match[1]!, text: author ? author[1]! : text, ...(author ? { meta: author[2]! } : {}), ...(merge ? { merge: true } : {}) };
}

function routeOf(line: string): ConfirmBlock | undefined {
    const arrow = line.indexOf(' → ');
    if (arrow < 0 || FIELD.test(line)) return undefined;
    const left = line.slice(0, arrow), to = line.slice(arrow + 3).trim();
    const dot = left.indexOf(' · ');
    if (!to) return undefined;
    return dot < 0 ? { kind: 'route', from: left.trim(), to } : { kind: 'route', repo: left.slice(0, dot).trim(), from: left.slice(dot + 3).trim(), to };
}

/**
 * 把计划说明拆成可排版的块：「A · 分支 → 远端/分支」成路线，「标签：值」成字段表，「标题：」后面的哈希开头行成清单，
 * 其余原样成段落。认不出的格式一律按原文显示，不丢内容。
 */
export function parseConfirmDescription(description: string): ConfirmBlock[] {
    const blocks: ConfirmBlock[] = [];
    let list: Extract<ConfirmBlock, { kind: 'list' }> | undefined;
    const last = () => blocks[blocks.length - 1];
    for (const raw of description.split('\n')) {
        const line = raw.trimEnd();
        if (!line.trim()) { list = undefined; continue; }
        if (list && (LIST_ITEM.test(line) || (!FIELD.test(line) && !HEADING.test(line) && !routeOf(line)))) { list.items.push(commitItem(line)); continue; }
        list = undefined;
        const route = routeOf(line);
        if (route) {
            // 上一行若只是仓库名（没有 “·” 的路线写法），并进路线里显示。
            const previous = last();
            if (route.kind === 'route' && !route.repo && previous?.kind === 'text' && previous.lines.length === 1 && !/\s/.test(previous.lines[0]!)) { blocks.pop(); route.repo = previous.lines[0]!; }
            blocks.push(route);
            continue;
        }
        const heading = HEADING.exec(line);
        if (heading) { list = { kind: 'list', heading: heading[1]!, items: [] }; blocks.push(list); continue; }
        const field = FIELD.exec(line);
        if (field) {
            const label = field[1]!.trim(), value = field[2]!.trim();
            const row: ConfirmField = { label: LABEL_ALIASES[label] ?? label, value, mono: MONO_VALUE.test(value) };
            const previous = last();
            if (previous?.kind === 'fields') previous.rows.push(row); else blocks.push({ kind: 'fields', rows: [row] });
            continue;
        }
        const previous = last();
        if (previous?.kind === 'text') previous.lines.push(line); else blocks.push({ kind: 'text', lines: [line] });
    }
    return blocks.filter(block => block.kind !== 'list' || block.items.length);
}

const escape = (text: string): string => text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

function renderRoute(block: Extract<ConfirmBlock, { kind: 'route' }>): string {
    return `${block.repo ? `<div class="repo">${escape(block.repo)}</div>` : ''}<div class="refs"><span class="ref">${escape(block.from)}</span><span class="arrow" aria-label="到">→</span><span class="ref target">${escape(block.to)}</span></div>`;
}
/** 连续的路线（例如强制同步里每个子仓库一行）合成一块显示。 */
function renderBlocks(blocks: readonly ConfirmBlock[]): string {
    let html = '';
    for (let index = 0; index < blocks.length;) {
        const block = blocks[index]!;
        if (block.kind !== 'route') { html += renderBlock(block); index++; continue; }
        const group: Array<Extract<ConfirmBlock, { kind: 'route' }>> = [];
        while (index < blocks.length && blocks[index]!.kind === 'route') group.push(blocks[index++] as Extract<ConfirmBlock, { kind: 'route' }>);
        html += `<section class="route">${group.map(renderRoute).join('')}</section>`;
    }
    return html;
}
function renderBlock(block: Exclude<ConfirmBlock, { kind: 'route' }>): string {
    if (block.kind === 'fields') {
        return `<section><dl class="fields">${block.rows.map(row => `<dt>${escape(row.label)}</dt><dd${row.mono ? ' class="mono"' : ''}>${escape(row.value)}</dd>`).join('')}</dl></section>`;
    }
    if (block.kind === 'list') {
        return `<section><h2>${escape(block.heading)}</h2><ul class="commits">${block.items.map(item => `<li${item.hash ? '' : ' class="plain"'}>${item.hash ? `<code class="hash" title="${escape(item.hash)}">${escape(item.hash.slice(0, 10))}</code>` : ''}<span class="subject">${escape(item.text)}${item.merge ? '<span class="tag">合并提交</span>' : ''}</span>${item.meta ? `<span class="author">${escape(item.meta)}</span>` : ''}</li>`).join('')}</ul></section>`;
    }
    return `<section class="text">${block.lines.map(line => `<p>${escape(line)}</p>`).join('')}</section>`;
}

const CANCEL = 'cancel', CONFIRM = 'confirm';
/** 本次确认页上两个按钮的地址：.invalid 域名永远解析不到，主进程拦下导航、比对 nonce 后才算数。 */
export function confirmUrls(nonce: string): { base: string; confirm: string; cancel: string } {
    const base = `https://gitdesk-confirm.invalid/${nonce}/`;
    return { base, confirm: base + CONFIRM, cancel: base + CANCEL };
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--text:#1d2129;--muted:#6b7280;--line:#e3e6eb;--chip:#eef1f5;--accent:#2f6fec;--accent-ink:#fff;--accent-soft:#e8f0fe;--warn:#a15c00;--warn-bg:#fff6e5;--warn-line:#f3d9a4;--danger:#c62828;--danger-bg:#fdecec;--danger-line:#f3bcbc}
@media (prefers-color-scheme:dark){:root{--bg:#1e1f22;--card:#2a2b2f;--text:#e7e9ee;--muted:#9aa0aa;--line:#3a3c42;--chip:#34363c;--accent:#4c8dff;--accent-ink:#fff;--accent-soft:#233452;--warn:#f0b354;--warn-bg:#3a2f1c;--warn-line:#5c4720;--danger:#ff6b6b;--danger-bg:#3d2224;--danger-line:#6b2f33}}
*{box-sizing:border-box}html,body{height:100%;margin:0}
body{display:flex;flex-direction:column;background:var(--bg);color:var(--text);font:13px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei UI","Microsoft YaHei","Segoe UI",sans-serif;-webkit-user-select:text;user-select:text}
header{display:flex;gap:12px;align-items:center;padding:18px 22px 14px;border-bottom:1px solid var(--line);background:var(--card)}
.badge{flex:none;width:36px;height:36px;border-radius:10px;display:grid;place-items:center;background:var(--accent-soft);color:var(--accent)}
.danger .badge{background:var(--danger-bg);color:var(--danger)}
.badge svg{width:20px;height:20px}
.kicker{font-size:12px;color:var(--muted);letter-spacing:.02em}
h1{margin:1px 0 0;font-size:17px;font-weight:600;line-height:1.35}
main{flex:1;overflow:auto;padding:14px 22px 18px}
section{margin:0 0 12px;padding:12px 14px;border:1px solid var(--line);border-radius:10px;background:var(--card)}
h2{margin:0 0 8px;font-size:12px;font-weight:600;color:var(--muted)}
.route .repo{font-weight:600;font-size:14px;margin-bottom:6px;word-break:break-all}
.refs{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.refs+.refs{margin-top:8px}.refs+.repo{margin-top:12px}
.ref{font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--chip);border-radius:6px;padding:3px 8px;word-break:break-all}
.ref.target{background:var(--accent-soft);color:var(--accent)}
.danger .ref.target{background:var(--danger-bg);color:var(--danger)}
.arrow{color:var(--muted)}
.fields{display:grid;grid-template-columns:max-content 1fr;gap:6px 14px;margin:0}
dt{color:var(--muted);white-space:nowrap}dd{margin:0;min-width:0;word-break:break-word}
.mono,code{font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all}
.commits{list-style:none;margin:0;padding:0}
.commits li{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;padding:7px 0;border-top:1px solid var(--line)}
.commits li:first-child{border-top:0;padding-top:0}
.hash{align-self:start;background:var(--chip);border-radius:5px;padding:1px 6px;color:var(--accent)}
.subject{word-break:break-word}.author{grid-column:2;font-size:12px;color:var(--muted)}
.commits li.plain .subject,.commits li.plain .author{grid-column:1 / -1}
.tag{margin-left:6px;font-size:11px;padding:0 6px;border-radius:4px;background:var(--warn-bg);color:var(--warn);border:1px solid var(--warn-line)}
.text p{margin:0 0 4px;word-break:break-word}.text p:last-child{margin:0}
.notes{background:var(--warn-bg);border-color:var(--warn-line)}
.notes h2{color:var(--warn)}
.notes ul{margin:0;padding-left:18px}.notes li{margin:2px 0;word-break:break-word}
.notes li.destructive{color:var(--danger);font-weight:600}
details summary{cursor:pointer;color:var(--muted);font-size:12px;font-weight:600}
details ul{margin:8px 0 0;padding-left:18px}details li{font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all}
footer{border-top:1px solid var(--line);background:var(--card);padding:12px 22px 16px}
.who{margin:0 0 12px;font-size:12px;color:var(--muted)}.who strong{color:var(--text)}
.buttons{display:flex;justify-content:flex-end;gap:10px}
.button{display:inline-block;min-width:96px;padding:7px 16px;border-radius:8px;text-align:center;text-decoration:none;font-weight:600;border:1px solid var(--line);color:var(--text);background:var(--chip)}
.button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
.danger .button.primary{background:var(--danger);border-color:var(--danger)}
`;

const ICON_PUSH = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 14V4M5.5 8.5 10 4l4.5 4.5M4 16.5h12"/></svg>';
const ICON_WARN = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3 2.5 16.5h15L10 3Z"/><path d="M10 8v4M10 14.5v.01"/></svg>';

/** 生成确认页 HTML：不含任何脚本；按钮是指向本次 nonce 地址的链接，默认焦点在“取消”。 */
export function renderConfirmPage(request: ConfirmWindowRequest, options: { nonce: string; actionName: string; waitSeconds?: number }): string {
    const urls = confirmUrls(options.nonce);
    const danger = DANGER_ACTIONS.has(request.action);
    const blocks = renderBlocks(parseConfirmDescription(request.description));
    const ranked = [...request.warnings.filter(line => DESTRUCTIVE.test(line)), ...request.warnings.filter(line => !DESTRUCTIVE.test(line))];
    const notes = ranked.length ? `<section class="notes"><h2>注意</h2><ul>${ranked.map(line => `<li${DESTRUCTIVE.test(line) ? ' class="destructive"' : ''}>${escape(line)}</li>`).join('')}</ul></section>` : '';
    const shownPaths = request.paths.slice(0, MAX_PATHS);
    const paths = request.paths.length ? `<section><details${request.paths.length <= 6 ? ' open' : ''}><summary>涉及 ${request.paths.length} 项</summary><ul>${shownPaths.map(item => `<li>${escape(item)}</li>`).join('')}${request.paths.length > shownPaths.length ? `<li>…另有 ${request.paths.length - shownPaths.length} 项</li>` : ''}</ul></details></section>` : '';
    const wait = options.waitSeconds && options.waitSeconds > 0 ? `${options.waitSeconds >= 120 ? Math.round(options.waitSeconds / 60) + ' 分钟' : Math.round(options.waitSeconds) + ' 秒'}内不处理、关闭窗口或按 Esc 都算取消。` : '关闭窗口或按 Esc 都算取消。';
    return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
        + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`
        + `<title>Git Desk · 需要你确认</title><style>${STYLE}</style></head>`
        + `<body class="${danger ? 'danger' : 'normal'}">`
        + `<header><div class="badge">${danger ? ICON_WARN : ICON_PUSH}</div><div><div class="kicker">AI 请求${escape(KICKERS[request.action] ?? options.actionName)} · 需要你确认</div><h1>${escape(request.title)}</h1></div></header>`
        + `<main>${blocks}${notes}${paths}</main>`
        + `<footer><p class="who">这一步由 AI 发起，<strong>只有你点“确认执行”才会做</strong>。${wait}</p>`
        + `<div class="buttons"><a class="button" role="button" href="${urls.cancel}" autofocus>取消</a><a class="button primary" role="button" href="${urls.confirm}">确认执行</a></div></footer>`
        + '</body></html>';
}

/** 按内容估算窗口高度；内容区本身可滚动，估得不准也不会挡住按钮。 */
export function estimateConfirmHeight(request: ConfirmWindowRequest): number {
    const blocks = parseConfirmDescription(request.description);
    let height = 206; // 标题栏、底部按钮区、内容区上下留白
    blocks.forEach((block, index) => {
        if (block.kind === 'route') { height += blocks[index - 1]?.kind === 'route' ? 36 : 82; return; }
        height += 40;
        if (block.kind === 'fields') height += block.rows.reduce((sum, row) => sum + 23 * Math.max(1, Math.ceil(row.value.length / 44)), 0);
        else if (block.kind === 'list') height += 28 + block.items.reduce((sum, item) => sum + (item.meta ? 52 : 32), 0);
        else height += block.lines.length * 21;
    });
    if (request.warnings.length) height += 58 + request.warnings.reduce((sum, line) => sum + 21 * Math.max(1, Math.ceil(line.length / 34)), 0);
    if (request.paths.length) height += 58 + (request.paths.length <= 6 ? request.paths.length * 20 : 0);
    return Math.round(height);
}

interface WindowLike {
    isDestroyed(): boolean;
    destroy(): void;
    show(): void;
    focus(): void;
    removeMenu?(): void;
    on(event: 'closed', listener: () => void): unknown;
    once(event: 'ready-to-show', listener: () => void): unknown;
    loadURL(url: string): Promise<void>;
    webContents: {
        on(event: string, listener: (...args: any[]) => void): unknown;
        setWindowOpenHandler?(handler: () => { action: 'deny' }): void;
    };
}
export interface ConfirmWindowElectron {
    BrowserWindow: new (options: Record<string, unknown>) => WindowLike;
    screen?: { getPrimaryDisplay(): { workAreaSize: { width: number; height: number } } };
    nativeTheme?: { shouldUseDarkColors?: boolean };
    app?: { focus?(options?: { steal: boolean }): void };
}

/**
 * 打开确认窗口并等人点。true＝人点了“确认执行”；false＝取消、关窗、Esc、超时或页面出错；
 * 'unavailable'＝窗口没能显示出来（创建或加载失败），调用方应改用系统提示框，不能当成确认。
 */
export function openConfirmWindow(electron: ConfirmWindowElectron, request: ConfirmWindowRequest, options: { actionName: string; deadline?: number; parent?: unknown; platform?: string }): Promise<boolean | 'unavailable'> {
    const nonce = randomBytes(16).toString('hex');
    const urls = confirmUrls(nonce);
    const waitSeconds = options.deadline ? Math.max(0, (options.deadline - Date.now()) / 1000) : undefined;
    const html = renderConfirmPage(request, { nonce, actionName: options.actionName, ...(waitSeconds ? { waitSeconds } : {}) });
    const area = electron.screen?.getPrimaryDisplay().workAreaSize;
    const maxHeight = Math.max(360, Math.min(760, (area?.height ?? 900) - 80));
    const dark = electron.nativeTheme?.shouldUseDarkColors === true;
    const window = new electron.BrowserWindow({
        width: 560, height: Math.min(maxHeight, Math.max(340, estimateConfirmHeight(request))), useContentSize: true,
        minWidth: 420, minHeight: 300, resizable: true, minimizable: false, maximizable: false, fullscreenable: false,
        show: false, center: true, alwaysOnTop: true, autoHideMenuBar: true, title: 'Git Desk · 需要你确认',
        backgroundColor: dark ? '#1e1f22' : '#f6f7f9',
        // 挂在 Creator 主窗口下：Creator 全屏时也出现在同一个桌面空间，并始终在它上面。
        ...(options.parent ? { parent: options.parent } : {}),
        // 页面不跑脚本、不开 Node、不开开发者工具：确认只能来自人点链接（或在链接上按回车）。
        webPreferences: { javascript: false, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, devTools: false, spellcheck: false, webgl: false, images: true },
    });
    return new Promise(resolve => {
        let settled = false, shown = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (value: boolean | 'unavailable') => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(value);
            try { if (!window.isDestroyed()) window.destroy(); } catch {}
        };
        const reveal = () => {
            if (settled || shown || window.isDestroyed()) return;
            shown = true;
            // macOS 上 Creator 不在前台时只 focus 窗口不会激活应用；系统提示框原来会激活，这里照样把 Creator 带到前台。默认焦点在“取消”，误按回车只会取消。
            if ((options.platform ?? process.platform) === 'darwin') { try { electron.app?.focus?.({ steal: true }); } catch {} }
            window.show(); window.focus();
        };
        try {
            window.removeMenu?.();
            const contents = window.webContents;
            contents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
            // 所有导航都拦下；只有本次 nonce 的“确认”地址算确认，其余一律当取消。
            contents.on('will-navigate', (event: { preventDefault(): void }, url: string) => {
                event.preventDefault();
                finish(url === urls.confirm);
            });
            contents.on('will-redirect', (event: { preventDefault(): void }) => { event.preventDefault(); finish(false); });
            contents.on('before-input-event', (event: { preventDefault(): void }, input: { type?: string; key?: string }) => {
                if (input.type === 'keyDown' && input.key === 'Escape') { event.preventDefault(); finish(false); }
            });
            contents.on('render-process-gone', () => finish(shown ? false : 'unavailable'));
            contents.on('did-fail-load', () => finish(shown ? false : 'unavailable'));
            window.on('closed', () => finish(shown ? false : 'unavailable'));
            window.once('ready-to-show', reveal);
            if (options.deadline) timer = setTimeout(() => finish(false), Math.max(0, options.deadline - Date.now()));
            window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).then(reveal, () => finish(shown ? false : 'unavailable'));
        } catch { finish(shown ? false : 'unavailable'); }
    });
}
