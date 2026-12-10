import { pickTemplate, linkTemplate, inspectorActionsTemplate, renderTemplate, inspectorTheme, inspectorStyle, mountInspector, InspectorMount } from './runtime-inspector-panel';
import { PreviewDockSize } from './preview-dock-size';
import { PanelTooltips, setTooltipTitle } from './panel-tooltips';
import { BrowserDebugFeedback } from './browser-debug-feedback';
import type { Reply } from './types';
import { t } from './i18n';
import { attr, html } from './panel-i18n';
// "Configure AI client" result: the main process report (what was written) plus the .mcp.json / config.toml snippets.
const clientConfigTemplate = `<section id="client-config" class="client-config" aria-labelledby="client-config-title" hidden><div class="client-config-head"><strong id="client-config-title">${html('panel.preview.clientConfigTitle')}</strong><span id="client-config-note" role="status" aria-live="polite"></span><button id="client-config-copy" class="text" type="button">${html('panel.preview.clientConfigCopy')}</button><button id="client-config-close" type="button" aria-label="${attr('panel.preview.clientConfigClose')}" title="${attr('panel.preview.clientConfigClose')}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg></button></div><pre id="client-config-text" tabindex="0"></pre></section>`;
interface PageToolbar { ready:boolean; device:string; devices:{value:string;label:string}[]; rotated:boolean; debugMode:string; debugModes:{value:string;label:string}[]; showFps:boolean; fps:number|null; paused:boolean; }
export const template = `<div id="preview"><header><div class="actions" role="group" aria-label="${attr('panel.preview.actionsAria')}">
<button id="reload" type="button" aria-label="${attr('panel.preview.reload')}" title="${attr('panel.preview.reload')}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2 6M20 4v7h-7"/></svg></button>
<button id="screenshot" type="button" aria-label="${attr('panel.preview.screenshot')}" title="${attr('panel.preview.screenshotTitle')}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg></button>
<button id="export" type="button" aria-label="${attr('panel.preview.export')}" title="${attr('panel.preview.exportTitle')}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/></svg></button>
<button id="external" type="button" aria-label="${attr('panel.html.browser-debug-external')}" title="${attr('panel.preview.externalTitle')}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3h7v7m0-7L10 14M10 3H3v18h18v-7"/></svg></button>
<button id="devtools" type="button" aria-label="${attr('panel.preview.devtools')}" title="${attr('panel.preview.devtoolsTitle')}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/></svg></button>
<span class="sep" aria-hidden="true"></span><button id="zoom-out" type="button" aria-label="${attr('panel.preview.zoomOut')}" title="${attr('panel.preview.zoomOutTitle')}"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5M8 11h6"/></svg></button><button id="zoom-in" type="button" aria-label="${attr('panel.preview.zoomIn')}" title="${attr('panel.preview.zoomInTitle')}"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5M8 11h6m-3-3v6"/></svg></button><button id="zoom-fit" type="button" aria-pressed="false" aria-label="${attr('panel.preview.fit')}" title="${attr('panel.preview.fitTitle')}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/><rect x="8" y="8" width="8" height="8" rx="1"/></svg></button><span class="sep" aria-hidden="true"></span>
${pickTemplate}${linkTemplate}${inspectorActionsTemplate}<span class="sep" aria-hidden="true"></span>
<button id="detach-inspector" type="button" aria-pressed="false" title="${attr('panel.preview.detachTitle')}" aria-label="${attr('panel.preview.detach')}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="8" width="14" height="12" rx="1.5"/><path d="M3 11.5h14M7 8V5.5A1.5 1.5 0 0 1 8.5 4h11A1.5 1.5 0 0 1 21 5.5v9a1.5 1.5 0 0 1-1.5 1.5H17"/></svg></button>
<button id="audio" type="button" aria-label="${attr('panel.preview.mute')}" aria-pressed="false" title="${attr('panel.preview.soundOn')}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 4 6 8H3v8h3l5 4Z"/><path class="sound-on" d="M15 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14"/><path class="sound-off" d="m16 9 6 6m0-6-6 6"/></svg></button><button id="clear-console" type="button" aria-pressed="true" aria-label="${attr('panel.preview.clear')}" title="${attr('panel.preview.clearTitle')}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h12M4 11h12M4 16h7"/><path d="m15 15 5 5m0-5-5 5"/></svg></button>
<button id="codex" type="button" aria-label="${attr('panel.preview.configureClient')}" title="${attr('panel.preview.configureClient')}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-14-2 20"/></svg></button>
</div><div class="cocos" role="group" aria-label="${attr('panel.preview.settings')}" hidden><span class="sep" aria-hidden="true"></span><select id="cocos-device" aria-label="${attr('panel.preview.resolution')}" title="${attr('panel.preview.resolution')}"></select><button id="cocos-rotate" type="button" aria-pressed="false" aria-label="${attr('panel.preview.rotate')}" title="${attr('panel.preview.rotateTitle')}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="3" width="10" height="18" rx="2"/><path d="M3 9a9 9 0 0 1 3-5m-1 0h1.5V5.5M21 15a9 9 0 0 1-3 5m1 0h-1.5v-1.5"/></svg></button><span class="sep" aria-hidden="true"></span><button id="cocos-fps" class="text" type="button" aria-pressed="false" aria-label="${attr('panel.preview.fps')}" title="${attr('panel.preview.fpsTitle')}">FPS</button><input id="cocos-fps-value" type="number" min="1" max="240" step="1" aria-label="${attr('panel.preview.target')}" title="${attr('panel.preview.targetTitle')}"><span class="sep" aria-hidden="true"></span><button id="cocos-pause" type="button" aria-pressed="false" aria-label="${attr('panel.preview.pause')}" title="${attr('panel.preview.pauseTitle')}"><svg viewBox="0 0 24 24" aria-hidden="true"><path class="pause-on" d="M8 5v14m8-14v14"/><path class="pause-off" d="m8 5 11 7-11 7z"/></svg></button><button id="cocos-step" type="button" aria-label="${attr('panel.preview.step')}" title="${attr('panel.preview.stepTitle')}" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 5 9 7-9 7zM18 5v14"/></svg></button></div><div class="messages"><span id="status" role="status" aria-live="polite">${html('panel.preview.connecting')}…</span><span id="connection" role="status"></span><span class="inspector-message" role="status"></span><span id="game-version" title="${attr('panel.preview.gameVersion')}"></span></div></header>${clientConfigTemplate}${renderTemplate}<div id="preview-body"><div id="host"></div></div></div>`;
export const style = inspectorTheme+`:host{display:flex;height:100%;background:var(--gd-bg);color:var(--gd-text);font-family:var(--font-family,system-ui,sans-serif)}#preview{position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-height:0}header{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:2px 6px;border-bottom:1px solid var(--gd-border);background:var(--gd-bg-weak)}.actions{display:flex;flex-wrap:wrap;align-items:center;gap:2px;flex-shrink:0}.actions .sep{width:1px;height:14px;background:var(--gd-line);margin:0 3px}button{display:inline-flex;align-items:center;justify-content:center;width:22px;height:20px;background:transparent;color:var(--gd-text);border:1px solid transparent;border-radius:2px;padding:2px;cursor:pointer;font:inherit}button:hover{background:var(--gd-hover);color:var(--gd-text-strong)}button:focus-visible{outline:1px solid var(--gd-focus);outline-offset:1px}button:disabled{opacity:.5;cursor:wait}button[hidden]{display:none}button[aria-pressed="true"]{background:var(--gd-active);color:#fff}.cocos{display:flex;align-items:center;gap:2px;flex-shrink:0}.cocos[hidden]{display:none}.cocos .sep{width:1px;height:14px;background:var(--gd-line);margin:0 3px}.cocos select,.cocos input{box-sizing:border-box;height:20px;padding:0 2px;font-size:11px;color:var(--gd-text);background:var(--gd-field,transparent);border:1px solid var(--gd-border);border-radius:2px}.cocos select:disabled,.cocos input:disabled{opacity:.5}#cocos-device{max-width:128px}#cocos-fps-value{width:36px}button.text{width:auto;padding:0 4px;font-size:10px;font-weight:600;letter-spacing:.02em}#cocos-pause .pause-off{display:none}#cocos-pause[aria-pressed="true"] .pause-off{display:block}#cocos-pause[aria-pressed="true"] .pause-on{display:none}#audio .sound-off{display:none}#audio[aria-pressed="true"] .sound-off{display:block}#audio[aria-pressed="true"] .sound-on{display:none}svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}.messages{flex:1 1 0;min-width:0;margin-left:auto;display:flex;justify-content:flex-end;align-items:center;gap:10px;font-size:11px;line-height:16px;overflow:hidden;white-space:nowrap}.messages span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.messages span:empty{display:none}#connection{color:var(--gd-warn)}#connection.waiting{color:var(--gd-text-weak)}#game-version{flex:0 1 auto;max-width:150px;color:var(--gd-text-weak)}#game-version:empty{display:none}#preview-body{display:flex;flex:1;min-height:0;min-width:0}#host{flex:1;min-height:0;display:flex;background:#000}webview{flex:1;width:100%;height:100%}.gd-tooltip{position:absolute;z-index:1000;pointer-events:none;width:max-content;max-width:calc(100% - 16px);padding:6px 9px;border:1px solid var(--gd-line);border-radius:3px;background:var(--gd-bg-weaker);color:var(--gd-text-strong);white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.5 sans-serif;box-shadow:0 4px 14px #0007}.gd-tooltip[hidden]{display:none}`+inspectorStyle+`
#preview .inspector-message{color:#efbc79}#preview .inspector-message.waiting{color:var(--gd-text-weak)}#preview #inspector-render{flex:none;max-height:40vh;overflow:auto;padding:4px 8px;border-bottom:1px solid #465264}#preview .client-config{flex:none;display:flex;flex-direction:column;max-height:45vh;min-height:0;border-bottom:1px solid var(--gd-border);background:var(--gd-bg-weak)}#preview .client-config[hidden]{display:none}#preview .client-config-head{display:flex;align-items:center;gap:8px;padding:4px 8px}#preview .client-config-head strong{font-size:12px;white-space:nowrap}#preview #client-config-note{flex:1;min-width:0;font-size:11px;color:var(--gd-text-weak);text-align:right;overflow-wrap:anywhere}#preview .client-config button.text{width:auto;padding:0 8px;white-space:nowrap;border-color:var(--gd-line)}#preview #client-config-text{flex:1;min-height:0;margin:0;padding:6px 8px;overflow:auto;white-space:pre;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;color:var(--gd-text-strong);user-select:text;-webkit-user-select:text}`;
export const $ = {preview:'#preview'};
interface Guest extends HTMLElement { getWebContentsId(): number; loadURL(url: string): Promise<void>; reload(): void; openDevTools(): void; setAudioMuted(muted:boolean):void; isAudioMuted?():boolean; isCurrentlyAudible?():boolean; setZoomFactor(factor:number):void; }
interface PageMetrics { width:number; height:number; toolbar:number; }
const zoomRange=[0.25,3] as const;
// Fit keeps the device frame plus the page toolbar inside the host, never upscaling beyond the zoom range.
export function fitZoom(host:{width:number;height:number},metrics:PageMetrics):number {
    if(!(metrics.width>0&&metrics.height>0)||!(host.width>0&&host.height>0))return 1;
    const factor=Math.min(host.width/metrics.width,host.height/(metrics.height+metrics.toolbar));
    return Math.round(Math.max(zoomRange[0],Math.min(zoomRange[1],factor))*100)/100;
}
interface Instance { $: {preview:HTMLElement}; dispose?:()=>void; dockSize?:PreviewDockSize; visibility?:(value:boolean)=>void; }
async function request<T>(method:string,...args:unknown[]):Promise<T> {
    const reply = await Editor.Message.request<Reply<T>>('cocos-git-desk',method,...args);
    if (!reply.ok) throw Error(reply.error); return reply.data;
}
export async function ready(this:Instance):Promise<void> {
    const root=this.$.preview, status=root.querySelector<HTMLElement>('#status')!;
    // Messages stay on one line; the full text (long errors included) is in the tooltip.
    const Observer=(root.ownerDocument?.defaultView as (Window & typeof globalThis)|null)?.MutationObserver;
    const messageTitles=Observer?new Observer(()=>{for(const span of root.querySelectorAll<HTMLElement>('.messages span'))span.title=span.textContent||'';}):null;
    const messages=root.querySelector('.messages');if(messageTitles&&messages)messageTitles.observe(messages,{subtree:true,childList:true,characterData:true});
    const tooltips=new PanelTooltips(root);
    this.dockSize=new PreviewDockSize(root);
    this.dockSize.show();
    let closed=false, id:number|undefined, bound=false, binding:Promise<void>|undefined, started=false, loading=false, gone=false, lost=0, muted=false, audible=false, audioPreferenceKey='', zoomKey='', zoom=1, fit=true, fitting=false;
    const audio=root.querySelector<HTMLButtonElement>('#audio')!;
    let clearConsole=true,clearKey='',clearWarned=false,clearedAt=0,pending=false,clearNote:ReturnType<typeof setTimeout>|undefined;
    const clearButton=root.querySelector<HTMLButtonElement>('#clear-console')!, clearedText=t('panel.preview.cleared');
    const updateClearButton=()=>{clearButton.setAttribute('aria-pressed',String(clearConsole));setTooltipTitle(clearButton,clearConsole?t('panel.preview.clearOn'):t('panel.preview.clearOff'));};
    // The key is per project; a click before the config arrives would store under '' and then be overwritten.
    clearButton.addEventListener('click',()=>{if(!clearKey)return;clearConsole=!clearConsole;updateClearButton();try{root.ownerDocument.defaultView?.localStorage.setItem(clearKey,String(clearConsole));}catch{}});
    const updateAudioButton=()=>{audio.setAttribute('aria-pressed',String(muted));setTooltipTitle(audio,muted?t('panel.preview.soundOff'):t('panel.preview.soundOn'));};
    // Chromium ignores setAudioMuted(true) on a page it already counts as muted, so a mute that stopped working while
    // the flag stayed set (a new page, an audio stream created after the mute) is only rebuilt by unmuting first, the
    // same as clicking the button off and on. Throws when the guest refuses; the caller keeps the previous state.
    const applyAudio=(value:boolean,rebuild:boolean)=>{
        if(value&&rebuild)guest.setAudioMuted(false);
        guest.setAudioMuted(value);
        let actual:boolean|undefined;try{actual=guest.isAudioMuted?.();}catch{}
        if(actual!==undefined&&actual!==value)throw Error(value?t('panel.preview.muteMismatch'):t('panel.preview.audibleMismatch'));
    };
    const syncAudio=(rebuild:boolean)=>{if(closed)return;try{applyAudio(muted,rebuild);}catch(error){status.textContent=t('panel.preview.audioFailed',{error:String(error)})+t('panel.preview.audioRetry');}};
    // Runs on every status poll, also while the tab is hidden behind another panel (the game keeps playing there): the
    // guest's flag is put back when it drifted, and when sound starts after silence on a muted page the mute is rebuilt
    // once, so the speaker icon and what plays never disagree for longer than one poll.
    const checkAudio=()=>{
        let actual:boolean|undefined,now=false;
        try{actual=guest.isAudioMuted?.();now=!!guest.isCurrentlyAudible?.();}catch{return;}
        const started=now&&!audible;audible=now;
        if(actual!==undefined&&actual!==muted)syncAudio(true);
        else if(muted&&started)syncAudio(true);
    };
    // The clear toggle is a preference, not an action, so it stays usable while an export or refresh is pending.
    const feedback=new BrowserDebugFeedback((message,busy)=>{if(closed)return;pending=busy;status.textContent=message;for(const b of root.querySelectorAll<HTMLButtonElement>('.actions button'))if(b!==clearButton)b.disabled=busy;});
    // A reload request that arrives while another action is pending (MCP browser_debug_reload, a scene re-save) used to be
    // dropped by feedback.run, so the MCP call waited out its whole timeout. It now runs once that action settles; several
    // requests share one reload, and a refresh that has not navigated yet already covers a request made meanwhile.
    let reloadQueued=false,refreshing=false;
    const act=(label:string,work:()=>Promise<string>)=>feedback.run(label,work).then(()=>{if(reloadQueued&&!closed&&!feedback.busy){reloadQueued=false;reloadPage();}});
    // Renderer-side Editor.Logger.clear when Creator provides it, otherwise the main process clears its own store.
    const clearCreatorConsole=async()=>{
        const logger=(Editor as unknown as {Logger?:{clear?:()=>void}}).Logger;
        try { if(typeof logger?.clear==='function')logger.clear(); else await request<boolean>('debug-preview-clear-console'); }
        catch(error){ if(!clearWarned){clearWarned=true;console.warn(t('panel.preview.clearFailure',{error:errorText(error)}));} return; }
        clearedAt=Date.now();
        if(closed||pending)return;
        status.textContent=clearedText;clearTimeout(clearNote);clearNote=setTimeout(()=>{if(!closed&&status.textContent===clearedText)status.textContent='';},4000);
    };
    const guest=root.ownerDocument.createElement('webview') as Guest;
    const host=root.querySelector<HTMLElement>('#host')!,fitButton=root.querySelector<HTMLButtonElement>('#zoom-fit')!;
    const saveZoom=()=>{try{root.ownerDocument.defaultView?.localStorage.setItem(zoomKey,JSON.stringify({zoom}));}catch{}};
    const applyZoom=(factor:number,persist=true)=>{
        zoom=Math.round(Math.max(zoomRange[0],Math.min(zoomRange[1],factor))*100)/100;
        if(bound)try{guest.setZoomFactor(zoom);}catch(error){status.textContent=t('panel.preview.zoomFailed',{error:String(error)});}
        setTooltipTitle(root.querySelector<HTMLElement>('#zoom-in')!,t('panel.preview.zoomInCurrent',{percent:Math.round(zoom*100)}));setTooltipTitle(root.querySelector<HTMLElement>('#zoom-out')!,t('panel.preview.zoomOutCurrent',{percent:Math.round(zoom*100)}));
        if(persist)saveZoom();
    };
    const refit=async()=>{
        if(closed||!fit||!bound||fitting)return;fitting=true;
        try { const metrics=await request<PageMetrics|null>('debug-preview-metrics');const rect=host.getBoundingClientRect();if(closed||!fit||!metrics)return;const factor=fitZoom({width:rect.width,height:rect.height},metrics);if(Math.abs(factor-zoom)>=0.01)applyZoom(factor); }
        catch(error){ if(!closed)status.textContent=t('panel.preview.metricsFailed',{error:String(error)}); }
        finally{ fitting=false; }
    };
    const showZoom=()=>{for(const id of ['#zoom-in','#zoom-out'])root.querySelector<HTMLElement>(id)!.hidden=fit;};
    const setFit=(value:boolean)=>{fit=value;fitButton.setAttribute('aria-pressed',String(fit));showZoom();if(fit)void refit();};
    root.querySelector('#zoom-in')!.addEventListener('click',()=>{if(fit)setFit(false);applyZoom(zoom*1.25);});
    root.querySelector('#zoom-out')!.addEventListener('click',()=>{if(fit)setFit(false);applyZoom(zoom/1.25);});
    fitButton.addEventListener('click',()=>setFit(!fit));
    const observer=typeof ResizeObserver==='function'?new ResizeObserver(()=>void refit()):undefined;observer?.observe(host);
    // The toolbar follows the shared inspector state without keeping the page polled on its own.
    const inspector:InspectorMount=mountInspector(root,{passive:true,viewer:'preview'});
    let visible=true;
    // Showing the preview tab brings the runtime panels forward in their dock groups; hiding it restores Creator's own.
    const arrange=(value:boolean)=>void request<string>(value?'runtime-inspector-dock':'runtime-inspector-restore').catch(error=>{if(!closed&&value)status.textContent=String(error);});
    this.visibility=value=>{visible=value;inspector.setVisible(value);arrange(value);if(value&&bound)checkAudio();};
    arrange(true);
    root.querySelector('#detach-inspector')!.addEventListener('click',()=>void act(t('panel.preview.openingDetached'),()=>request<string>('runtime-inspector-open')));
    // Configuring an AI client does not need a running preview, so the entry is always available. The main process writes
    // only the clients named in git-desk.config.json and returns a report with both snippets, shown here for copying.
    const clientConfig=root.querySelector<HTMLElement>('#client-config')!,clientText=root.querySelector<HTMLElement>('#client-config-text')!,clientNote=root.querySelector<HTMLElement>('#client-config-note')!;
    const selectClientText=()=>{try{const selection=root.ownerDocument.defaultView?.getSelection?.(),range=root.ownerDocument.createRange?.();if(!selection||!range)return;range.selectNodeContents(clientText);selection.removeAllRanges();selection.addRange(range);}catch{}};
    const copyClientConfig=async()=>{
        const clipboard=root.ownerDocument.defaultView?.navigator?.clipboard;
        try { if(!clipboard)throw Error(t('panel.clipboardUnavailable')); await clipboard.writeText(clientText.textContent||''); if(!closed)clientNote.textContent=t('panel.preview.clientConfigCopied'); }
        catch { if(!closed){clientNote.textContent=t('panel.preview.clientConfigCopyFailed');selectClientText();} }
    };
    root.querySelector('#codex')!.addEventListener('click',()=>void act(t('panel.preview.configuringClient'),async()=>{
        const report=await request<string>('browser-debug-connect-codex');
        if(closed)return t('panel.preview.closed');
        clientText.textContent=report;clientNote.textContent='';clientConfig.hidden=false;
        return t('panel.preview.clientConfigShown');
    }));
    root.querySelector('#client-config-copy')!.addEventListener('click',()=>void copyClientConfig());
    root.querySelector('#client-config-close')!.addEventListener('click',()=>{clientConfig.hidden=true;});
    const listeners:Array<[string,EventListener]>=[];
    const listen=(name:string,fn:EventListener)=>{guest.addEventListener(name,fn);listeners.push([name,fn]);};
    // The MCP browser_debug_reload tool reloads through the same path as the toolbar button (Clear on Play included).
    let reloadPage=()=>{};
    const onReload=()=>{if(closed)return;if(!feedback.busy)reloadPage();else if(!refreshing)reloadQueued=true;};
    Editor.Message.addBroadcastListener('cocos-git-desk:debug-preview-reload',onReload);
    const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);
    // Binding never waits behind the shared action feedback, so a pending export or client setup cannot leave the
    // guest unbound. Callers share the bind in flight; bound turns true only once the main process accepted it.
    const bind=()=>binding??=(async()=>{id=guest.getWebContentsId();await request('debug-preview-bind',id);if(!closed)bound=true;})().finally(()=>{binding=undefined;});
    // An extension reload or a detached debugger leaves this tab bound to nothing. Binding the same guest again is
    // enough: the main process accepts the live page and re-applies the debug preference, so the game keeps its state.
    const healText=t('panel.preview.reconnecting');
    const heal=()=>{bound=false;status.textContent=healText;void bind().then(()=>{if(!closed&&status.textContent===healText)status.textContent='';},error=>{if(!closed)status.textContent=t('panel.preview.reconnectFailed',{error:errorText(error)});});};
    // Creator names devices like '设计分辨率 (1920X1080)'; the header shows '设计 1920×1080' and keeps the full name as the option title.
    const deviceLabel=(label:string)=>{const match=/^(.*?)\s*[（(]\s*(\d+)\s*[xX×*]\s*(\d+)\s*[)）]$/.exec(label);if(!match)return label;const name=/^(?:设计分辨率|Design Resolution)$/i.test(match[1]||'')?t('panel.preview.designShort'):match[1];return (name?name+' ':'')+match[2]+'×'+match[3];};
    // Creator's preview toolbar lives hidden in the page; these controls mirror it and act through its own DOM controls.
    const cocos=root.querySelector<HTMLElement>('.cocos')!,deviceSelect=root.querySelector<HTMLSelectElement>('#cocos-device')!,
        rotateButton=root.querySelector<HTMLButtonElement>('#cocos-rotate')!,fpsButton=root.querySelector<HTMLButtonElement>('#cocos-fps')!,fpsInput=root.querySelector<HTMLInputElement>('#cocos-fps-value')!,
        pauseButton=root.querySelector<HTMLButtonElement>('#cocos-pause')!,stepButton=root.querySelector<HTMLButtonElement>('#cocos-step')!;
    const cocosControls=[deviceSelect,rotateButton,fpsButton,fpsInput,pauseButton,stepButton];
    let cocosBusy=false,cocosReading=false;
    const focused=(element:Element)=>(root.getRootNode?.() as Document|ShadowRoot|undefined)?.activeElement===element;
    const fill=(select:HTMLSelectElement,options:{value:string;label:string}[],value:string,short:(label:string)=>string=label=>label)=>{
        const signature=JSON.stringify(options);
        if(select.dataset.options!==signature){select.replaceChildren(...options.map(option=>{const item=root.ownerDocument.createElement('option');item.value=option.value;item.textContent=short(option.label);if(item.textContent!==option.label)item.title=option.label;return item;}));select.dataset.options=signature;}
        if(!focused(select))select.value=value;
    };
    const renderCocos=(state:PageToolbar|null)=>{
        if(closed)return;cocos.hidden=!state;if(!state)return;
        fill(deviceSelect,state.devices,state.device,deviceLabel);
        rotateButton.setAttribute('aria-pressed',String(state.rotated));fpsButton.setAttribute('aria-pressed',String(state.showFps));
        if(state.fps!==null&&!focused(fpsInput))fpsInput.value=String(state.fps);
        pauseButton.setAttribute('aria-pressed',String(state.paused));setTooltipTitle(pauseButton,state.paused?t('panel.preview.resumeTitle'):t('panel.preview.pauseTitle'));stepButton.hidden=!state.paused;
        for(const control of cocosControls)control.disabled=!state.ready||cocosBusy;
    };
    const refreshCocos=async()=>{if(closed||cocosReading||cocosBusy)return;cocosReading=true;try{renderCocos(await request<PageToolbar|null>('debug-preview-page-toolbar'));}catch{}finally{cocosReading=false;}};
    const cocosAction=(action:string,value?:unknown)=>{
        if(cocosBusy)return;cocosBusy=true;for(const control of cocosControls)control.disabled=true;
        void request<PageToolbar|null>('debug-preview-page-toolbar-action',action,value).then(state=>{cocosBusy=false;renderCocos(state);},error=>{cocosBusy=false;if(!closed)status.textContent=t('panel.preview.settingError',{error:errorText(error)});void refreshCocos();});
    };
    deviceSelect.addEventListener('change',()=>cocosAction('device',deviceSelect.value));
    rotateButton.addEventListener('click',()=>cocosAction('rotate'));
    fpsButton.addEventListener('click',()=>cocosAction('showFps'));
    pauseButton.addEventListener('click',()=>cocosAction('pause'));
    stepButton.addEventListener('click',()=>cocosAction('step'));
    fpsInput.addEventListener('change',()=>{const value=Number(fpsInput.value);if(Number.isInteger(value)&&value>=1&&value<=240)cocosAction('fps',value);else{status.textContent=t('panel.preview.fpsInvalid');void refreshCocos();}});
    let polling=false;
    const poll=setInterval(async()=>{
        if(closed||!bound)return;
        checkAudio();
        if(polling||!visible)return;polling=true;
        try {
            const state=await request<{floating:boolean;present?:boolean;connected:boolean;recording:{enabled:boolean;applied:boolean;lastError?:string|null;waiting?:string|null;noBridge?:boolean;gameVersion?:string;mocks?:number}|null}>('debug-preview-status');
            if(closed)return;
            root.querySelector('#detach-inspector')!.setAttribute('aria-pressed',String(state.floating));
            if(fit&&state.connected)void refit();
            if(state.connected)void refreshCocos();else renderCocos(null);
            const version=root.querySelector<HTMLElement>('#game-version')!;version.textContent=state.connected ? state.recording?.gameVersion || '' : '';version.title=version.textContent ? t('panel.preview.gameVersionValue',{version:version.textContent}) : t('panel.preview.gameVersion');
            const connection=root.querySelector<HTMLElement>('#connection')!, recording=state.connected?state.recording:null, waiting=!!recording?.waiting, noBridge=recording?.noBridge===true;
            // Active fake responses change what the game receives: shown after any other state, in the warning colour.
            const mocks=Number(recording?.mocks)>0?t('panel.preview.mocksActive',{count:Number(recording!.mocks)}):'';
            connection.classList.toggle('waiting',(waiting||noBridge)&&!mocks);
            connection.textContent=[!state.connected?t('panel.preview.disconnected'):!recording?'':waiting?t('panel.preview.waitingGame'):noBridge?t('panel.preview.noBridge'):recording.lastError || (recording.enabled?'':t('panel.preview.recordingOff')),mocks].filter(Boolean).join(t('panel.preview.messageSeparator'));
            // One rebind per loss: it needs two polls where the main process holds no guest, with no bind or page load in
            // flight, and a connected poll re-arms it. A held guest on another URL keeps its binding; a crashed one cannot bind.
            if(state.connected)lost=0;else if(!state.present&&!gone&&!binding&&!loading&&++lost===2)heal();
        } catch(error){if(!closed)root.querySelector('#connection')!.textContent=t('panel.preview.statusFailed',{error:String(error)});}
        finally{polling=false;}
    },2000);
    const startup=setTimeout(()=>{if(!closed&&!bound)status.textContent=t('panel.preview.notReady');},10000);
    this.dispose=()=>{closed=true;Editor.Message.removeBroadcastListener('cocos-git-desk:debug-preview-reload',onReload);clearTimeout(clearNote);this.visibility=undefined;observer?.disconnect();messageTitles?.disconnect();void request('runtime-inspector-restore').catch(()=>{});inspector.dispose();this.dockSize?.close();this.dockSize=undefined;tooltips.close();clearInterval(poll);clearTimeout(startup);feedback.dispose();for(const [name,fn]of listeners)guest.removeEventListener(name,fn);guest.remove();if(id!==undefined)void request('debug-preview-release',id).catch(console.error);};
    try {
        const config=await request<{url:string;partition:string;clearOnOpen?:boolean}>('debug-preview-config');
        if(closed)return;
        audioPreferenceKey='gitdesk-preview-muted:'+config.partition;zoomKey='gitdesk-preview-zoom:'+config.partition;
        try { muted=root.ownerDocument.defaultView?.localStorage.getItem(audioPreferenceKey)==='true'; } catch {}
        clearKey='gitdesk-preview-clear-console:'+config.partition;
        try { clearConsole=root.ownerDocument.defaultView?.localStorage.getItem(clearKey)!=='false'; } catch {}
        updateClearButton();
        // The preview always opens fitted to the panel; manual zoom lasts until the panel closes. The last factor is
        // only the starting point until the page reports its size, so reopening does not flash at 100%.
        try { const saved=JSON.parse(root.ownerDocument.defaultView?.localStorage.getItem(zoomKey)||'{}'); if(Number.isFinite(saved.zoom))zoom=Math.max(zoomRange[0],Math.min(zoomRange[1],saved.zoom)); } catch {}
        fitButton.setAttribute('aria-pressed',String(fit));showZoom();applyZoom(zoom,false);
        updateAudioButton();
        const url=new URL(config.url);url.searchParams.set('gitDeskEmbedded','1');
        config.url=url.toString();
        await request<string>('browser-debug-set-enabled',true);
        if(closed)return;
        guest.setAttribute('partition',config.partition);
        guest.setAttribute('webpreferences','contextIsolation=yes,nodeIntegration=no,sandbox=yes');
        listen('dom-ready',()=>{
            if(closed)return;
            clearTimeout(startup);gone=false;
            // A new page (refresh, script reload, Creator's own reload, a recreated guest) gets the mute rebuilt, not just re-flagged.
            audible=false;syncAudio(true);
            try { guest.setZoomFactor(zoom); } catch(error) { status.textContent=t('panel.preview.zoomFailed',{error:String(error)}); }
            if(bound||binding)return;
            status.textContent=t('panel.preview.connecting')+'…';
            // Only the first bind navigates; a later one (after a failed reconnect) keeps the page that just loaded.
            // Load failures are reported by did-fail-load.
            void bind().then(()=>{if(closed)return;status.textContent='';if(!started){started=true;guest.loadURL(config.url).catch(()=>{});}},
                error=>{if(!closed)status.textContent=t('panel.preview.connectFailed',{error:errorText(error)});});
        });
        listen('did-finish-load',()=>{if(!closed&&fit)void refit();});
        listen('media-started-playing',()=>{if(!closed&&muted)syncAudio(true);});
        // A main-frame navigation to the game (refresh, reload after a script change, an explicit open) starts a fresh
        // run whose logs read better without the previous output. The blank page the guest starts on never clears, nor
        // does the first game page of a panel that Creator restored at startup or that reopened after an extension
        // reload: that would erase startup and unload warnings nobody has seen yet.
        let firstGame=true;
        listen('did-navigate',event=>{
            const url=(event as Event&{url?:string}).url||'';
            if(closed||url==='about:blank')return;
            const automatic=firstGame&&!config.clearOnOpen&&!refreshing;firstGame=false;refreshing=false;
            if(!clearConsole||automatic)return;
            void clearCreatorConsole();
        });
        listen('did-start-loading',()=>{loading=true;if(!closed)root.querySelector('#game-version')!.textContent='';});
        listen('did-stop-loading',()=>{loading=false;});
        listen('did-fail-load',event=>{const failure=event as Event & {errorCode:number;errorDescription:string;isMainFrame:boolean};if(!closed&&failure.isMainFrame&&failure.errorCode!==-3)status.textContent=t('panel.preview.loadFailed',{error:failure.errorDescription});});
        listen('render-process-gone',()=>{gone=true;if(!closed)status.textContent=t('panel.preview.processGone');});
        reloadPage=()=>{const since=Date.now();void act(t('panel.preview.reload'),async()=>{refreshing=true;
            // A reload can arrive before the status poll notices the guest was detached.
            if(bound){const state=await request<{present?:boolean}>('debug-preview-status');if(!state.present)bound=false;}
            if(!bound)await bind();if(closed)return t('panel.preview.closed');started=true;await guest.loadURL(config.url);return clearedAt>=since?clearedText:'';});};
        root.querySelector('#reload')!.addEventListener('click',()=>reloadPage());
        root.querySelector('#devtools')!.addEventListener('click',()=>void act(t('panel.preview.openingDevtools'),async()=>{if(!bound)throw Error(t('panel.preview.notBound'));guest.openDevTools();return t('panel.preview.devtoolsRequested');}));
        audio.addEventListener('click',()=>void act(t('panel.preview.togglingAudio'),async()=>{
            if(closed)return '';
            if(!bound)throw Error(t('panel.preview.notBound'));
            const next=!muted;
            applyAudio(next,true);
            muted=next;
            updateAudioButton();
            try { root.ownerDocument.defaultView?.localStorage.setItem(audioPreferenceKey,String(muted)); } catch { return t('panel.preview.audioNotSaved'); }
            return muted?t('panel.preview.audioMuted'):t('panel.preview.audioUnmuted');
        }));
        root.querySelector('#screenshot')!.addEventListener('click',()=>void act(t('panel.preview.takingScreenshot'),async()=>{if(!bound)throw Error(t('panel.preview.notBound'));return request<string>('debug-preview-screenshot');}));
        root.querySelector('#export')!.addEventListener('click',()=>void act(t('panel.preview.exporting'),()=>request<string>('browser-debug-export-open')));
        root.querySelector('#external')!.addEventListener('click',()=>void act(t('panel.debug.openingExternal'),()=>request<string>('browser-debug-external')));
        guest.setAttribute('src','about:blank');root.querySelector('#host')!.appendChild(guest);
    } catch(error){if(!closed)status.textContent=t('panel.preview.startFailed',{error:String(error)});}
}
export function close(this:Instance):void {this.dispose?.();this.dispose=undefined;}

export const listeners = {
    show(this:Instance):void { this.dockSize?.show(); this.visibility?.(true); },
    hide(this:Instance):void { this.dockSize?.hide(); this.visibility?.(false); },
};
