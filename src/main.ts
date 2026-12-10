import { locateRuntimeAsset } from './runtime-inspector-assets';
import { RuntimeInspectorHub, HubChange, Method, Frame, formatPrint, reason, reportRequestBroadcast } from './runtime-inspector-hub';
import { ExtensionLog } from './extension-log';
import { EmbeddedPreview } from '../browser-debug/embedded.cjs';
import * as browserDebug from '../browser-debug/actions.cjs';
import { PreviewDebugService } from './preview-debug';
import { PreviewSessions } from './preview-sessions';
import { attachExternal, describeProfile } from '../browser-debug/external.cjs';
import { CreatorTools, CaptureResult } from './creator-tools';
import { RejectedBeforeWrite } from './tool-errors';
import { compareLayout, DesignItem, LayoutSample, measureNonOverlap, readNodePairs } from './layout-compare';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { checkEditorFor, checkEditorState, checkEditorTouching, hasDrafts, EditorPreparationRequiredError, holdsEditor, parkPrefab, prefabForReopen, prepareEditorForGit, reopenParkedPrefab } from './editor-preparation';
import { ReflogQuery, ReflogPage } from './types';
import { RemoteQuery, RemotePage } from './types';
import path from 'path';
import { randomUUID } from 'crypto';
import { PANEL_SESSION_FILE, PANEL_SESSION_KEY } from './panel-session';
import { extensionIdentity, compareExtensionIdentity } from './environment-diagnostics';
import type { Task, RemoteCheckResult } from './types';
import { WorkspaceContexts } from './contexts';
import { ScriptSnapshot, snapshotScripts, staleImporters, staleImportReport, touchImporters } from './stale-imports';
import { refreshTargets } from './asset-refresh';
import os from 'os';
import { t, MessageError } from './i18n';
import { loadConfig, defaultConfig, projectId, loadLocalSettings, toolCatalogue, GitDeskConfig, ToolSchema } from './config';
let embedded: EmbeddedPreview | undefined;
const extensionAtLoad = extensionIdentity(path.resolve(__dirname, '..'));
let debugService: PreviewDebugService | undefined;
let sessions: PreviewSessions | undefined;
let creator: CreatorTools | undefined;
// Everything the extension says or fails at is kept here for runtime_inspector_status and creator_extension_log.
const extensionLog = new ExtensionLog(console);
const latestReports = new Map<string, { time: string; report: unknown }>();
let hub: RuntimeInspectorHub | undefined;
let config: GitDeskConfig | undefined, configError: string | null = null;
let creatorPreviewUrl: Promise<string | null> | undefined, resolvedPreviewUrl: string | null | undefined;
let catalogue: ToolSchema[] | undefined;
const cacheDir = () => path.resolve(__dirname, '../.cache');
// git-desk.config.json at the project root; an invalid file is reported once and the defaults are used.
function projectConfig(): GitDeskConfig {
    if (!config) {
        try { config = loadConfig(Editor.Project.path); configError = null; }
        catch (error) { configError = reason(error); extensionLog.issue('config', configError); extensionLog.console.error(t('main.configLoadFailed', { error: configError })); config = defaultConfig(); }
    }
    return config;
}
// preview.url unset: follow the URL this Creator serves its preview on. A second Creator instance or a changed port does
// not use 7456, and two checkouts of one project share a project id, so guessing could inspect the other game. The
// answer is kept for the session; a missing answer is retried next time and 7456 stays the fallback meanwhile.
function previewUrl(): Promise<string | null> {
    const configured = projectConfig().preview.url;
    if (configured) return Promise.resolve(configured);
    if (!creatorPreviewUrl) {
        let request: Promise<unknown>;
        try { request = Promise.resolve(Editor.Message.request<unknown>('preview', 'query-preview-url')); } catch (error) { request = Promise.reject(error); }
        creatorPreviewUrl = request.then(value => typeof value === 'string' && /^https?:\/\//i.test(value) ? localPreview(value) : null,
            error => { extensionLog.issue('preview-url', reason(error)); return null; });
    }
    const pending = creatorPreviewUrl;
    return pending.then(url => { if (creatorPreviewUrl === pending) { resolvedPreviewUrl = url; if (!url) creatorPreviewUrl = undefined; } return url; });
}
// Creator reports its preview on a LAN address (for phones). Inside the editor the page is loaded through localhost when
// that address is this machine, keeping it a secure context (crypto.randomUUID, getGamepads, clipboard) as in Creator's
// own browser preview; the port, which differs per Creator instance, is kept.
function localPreview(value: string): string {
    try {
        const url = new URL(value), local = new Set(['localhost', '127.0.0.1', '::1']);
        for (const list of Object.values(os.networkInterfaces())) for (const item of list ?? []) local.add(item.address);
        if (url.hostname !== 'localhost' && local.has(url.hostname.replace(/^\[|\]$/g, ''))) url.hostname = 'localhost';
        return url.toString();
    } catch { return value; }
}
const sameUrl = (a: string, b: string): boolean => { try { const x = new URL(a), y = new URL(b); return x.origin === y.origin && x.pathname === y.pathname; } catch { return a === b; } };
function tools(): ToolSchema[] { return catalogue ||= toolCatalogue(projectConfig()); }
function debugSettings() {
    const cfg = projectConfig(), id = projectId(Editor.Project.path), local = loadLocalSettings(cacheDir(), id);
    // The defaults stand in for an unusable file everywhere except the environment allow-list: page commands are
    // refused until the file is fixed, so a broken file never widens the environments a project narrowed.
    return { projectId: id, bridge: cfg.bridge, configError, revisionRoots: cfg.revision.roots, stateDir: local.debug.stateDir, outputDir: local.debug.outputDir };
}
const inspectorPanels=['cocos-git-desk.runtime-hierarchy','cocos-git-desk.runtime-properties','cocos-git-desk.runtime-inspector'] as const;
function inspectorPreview():EmbeddedPreview {
    if(!embedded?.status().present)throw new MessageError('main.openPreviewFirst');
    return embedded;
}
// One hub per bound preview; it is the only poller and publishes to every inspector surface.
function inspectorHub():RuntimeInspectorHub {
    inspectorPreview();
    // Async wrappers turn a vanished preview into a rejection the hub can handle instead of a synchronous throw.
    if(!hub||hub.isClosed)hub=new RuntimeInspectorHub(
        {frames:async()=>inspectorPreview().inspectorFrames() as Promise<Frame[]>,call:async(id,method,args)=>inspectorPreview().inspectorCall(id,method,args) as Promise<unknown>},
        state=>Editor.Message.broadcast('cocos-git-desk:runtime-inspector',state),
        record=>{ extensionLog.console.info(formatPrint(record)); void Editor.Panel.focus('console').catch(()=>{}); },
        // A canvas pick brings both runtime panels forward, like selecting an object in Unity's scene view.
        ()=>void methods.runtimeInspectorDock().catch(()=>{}));
    return hub;
}
// Reloads the embedded preview through its panel (same as the toolbar button) and waits for the new page to connect.
async function reloadPreview(args:Record<string,unknown>):Promise<unknown> {
    if(!await Editor.Panel.has('cocos-git-desk.debug-preview')||!embedded?.status().present)throw Error(t('main.host.needPreview'));
    const timeout=Math.min(Math.max(Number(args.timeoutMs)||15000,1000),30000),before=embedded.status().generation,started=Date.now();
    // Only the bound preview's HTTP cache; cookies, localStorage and account data are untouched.
    if(args.clearHttpCache===true)await embedded.command('Network.clearBrowserCache');
    Editor.Message.broadcast('cocos-git-desk:debug-preview-reload');
    while(Date.now()-started<timeout){
        await new Promise(resolve=>setTimeout(resolve,200));
        const state=embedded?.status();
        if(state?.present&&state.connected&&state.generation>before)return {reloaded:true,elapsedMs:Date.now()-started,targetId:state.targetId,clearHttpCache:args.clearHttpCache===true,note:t('main.host.reloaded')};
    }
    return {reloaded:false,elapsedMs:Date.now()-started,reason:'timeout',note:t('main.host.reloadTimeout')};
}
function closeHub():void { try { hub?.close(); } finally { hub=undefined; } }
// AI tools over the runtime inspector: read-only queries plus the two actions a person would also
// trigger from the panels (select, print). They share the hub, so the panels reflect the result.
async function runtimeTool(name:string,args:Record<string,unknown>):Promise<unknown> {
    if(name==='runtime_inspector_status')return inspectorStatus();
    if(name==='browser_debug_reload')return reloadPreview(args);
    const current=inspectorHub();
    const uuid=String(args.uuid||''),session=String(args.sessionId||'');
    switch(name){
        case 'runtime_inspector_trace': {
            const generation = embedded?.status().generation;
            const detail = await current.query('inspect', [uuid, session, { all: false }]);
            const result = await creatorTools().runtimeSources(detail, typeof args.limit === 'number' ? args.limit : 30);
            await current.query('inspect', [uuid, session, { all: false }]);
            if (embedded?.status().generation !== generation) throw Error(t('main.host.changedDuringLocate'));
            return result;
        }
        case 'runtime_inspector_hierarchy': return current.query('hierarchy',[args]);
        case 'runtime_inspector_layout': return current.query('layout',[args]);
        case 'runtime_inspector_locate': return current.query('locate',[args]);
        case 'runtime_inspector_layout_compare': {
            const pairs = args.nonOverlap === undefined ? null : readNodePairs(args.nonOverlap);
            const design=Array.isArray(args.design)?args.design as unknown[]:[];
            if((args.design !== undefined || !pairs) && (!design.length || design.length>500))throw Error(t('main.host.designSize'));
            for(const item of design){ const box=item as Record<string,unknown>; if(!box||typeof box!=='object'||typeof box.name!=='string'||!box.name||['x','y','width','height'].some(key=>typeof box[key]!=='number'||!Number.isFinite(box[key] as number)))throw Error(t('main.designItemShape')); }
            const generation = embedded?.status().generation;
            const layout=await current.query('layout',[{includeText:design.length>0,limit:1000,...(pairs ? {maxDepth:10000} : {}),...(typeof args.root==='string'?{root:args.root}:{}),...(typeof args.contains==='string'?{contains:args.contains}:{})}]) as LayoutSample & {design:unknown;visible:unknown};
            const number=(value:unknown)=>typeof value==='number'?value:undefined;
            return { ...(design.length ? compareLayout(layout.nodes,design as DesignItem[],{tolerance:number(args.tolerance),scale:number(args.scale),offsetX:number(args.offsetX),offsetY:number(args.offsetY),matchBy:args.matchBy==='path'?'path':'name',ignoreCase:args.ignoreCase!==false}) : {}),
                ...(pairs ? {nonOverlap: measureNonOverlap(layout, pairs, generation !== undefined && generation === embedded?.status().generation ? args.sessionId : undefined)} : {}),
                runtimeDesign:layout.design, runtimeVisible:layout.visible };
        }
        case 'runtime_inspector_inspect': return current.query('inspect',[uuid,session,{componentId:args.componentId,all:args.all===true,fieldPaths:args.fieldPaths}]);
        case 'runtime_inspector_select': {
            if(!await current.action('select',[uuid,session]))throw Error(current.state().message||t('main.selectNodeFailed'));
            await methods.runtimeInspectorDock();
            return {selected:uuid,sessionId:session};
        }
        case 'runtime_inspector_print': {
            if(!await current.action('print',[uuid,String(args.componentId||''),session]))throw Error(current.state().message||t('main.printFailed'));
            return current.lastPrint();
        }
        default: throw new RejectedBeforeWrite(t('main.host.unknownTool')+name);
    }
}
// One call that replaces "reload and look": preview binding, hub, panels, what each surface renders, recent failures.
async function inspectorStatus():Promise<unknown> {
    Editor.Message.broadcast(reportRequestBroadcast,Date.now());
    await new Promise<void>(resolve=>setTimeout(resolve,300));
    const panels:Record<string,boolean>={};
    for(const name of [...inspectorPanels,'cocos-git-desk.debug-preview','cocos-git-desk.default'])panels[name]=await Editor.Panel.has(name);
    const state=hub&&!hub.isClosed?hub.state():null;
    return { preview:embedded?.status()??{present:false,connected:false,targetId:null,generation:0}, observer:debugService?.status()??null,
        hub:state&&hub?{frame:state.frame,sessionId:state.snapshot?.sessionId??null,nodes:state.snapshot?.total??0,selected:state.snapshot?.selected??'',picking:!!state.snapshot?.picking,link:state.options.link,capturePending:state.capturePending,message:state.message,viewers:hub.viewerStates()}:null,
        panels, reports:Object.fromEntries(latestReports), issues:extensionLog.recentIssues(20),
        note:t('main.statusNote') };
}
function previewDebug():PreviewDebugService {
    const page=preview();
    if(!debugService)debugService=new PreviewDebugService(page,runtimeTool,tools(),debugSettings());
    return debugService;
}
// MCP 的预览工具经会话表分发：默认发给内嵌预览，外部预览只在 browser_debug_sessions 的 attach 附着后才有。
function previewSessions():PreviewSessions {
    if(!sessions){
        const schemas=tools();
        sessions=new PreviewSessions({
            embedded:previewDebug, embeddedStatus:()=>embedded?.status()??null,
            attach:async(profile,targetId)=>{ await currentPreviewUrl(); return attachExternal(Editor.Project.path,profile,targetId,{logger:extensionLog.console,nativeImage:require('electron').nativeImage}); },
            describeProfile:async profile=>{ await currentPreviewUrl(); return describeProfile(Editor.Project.path,profile); },
            launch:async profile=>{ await currentPreviewUrl(); return browserDebug.launchExternal(Editor.Project.path,profile); },
            createService:(page,runtime)=>new PreviewDebugService(page,runtime,schemas,debugSettings()),
        },schemas);
    }
    return sessions;
}
function closePreviewDebug():void { try { sessions?.close(); debugService?.close(); } finally { sessions=undefined; debugService=undefined; } }
// Editor basics for the AI (asset lookup, open, refresh, editor state, type check, preview status) on the same MCP.
function creatorTools():CreatorTools {
    const gitRunning=()=>!!(contexts?.running()||desk().task()?.status==='running');
    const busy=()=>{ const task=desk().task(); return holdsEditor(task)?task:null; };
    if(!creator)creator=new CreatorTools({
        project:Editor.Project.path,
        runtimeInfo:(revisions)=>({ pid:process.pid, executable:process.execPath, node:process.versions.node,
            extension:compareExtensionIdentity(extensionAtLoad,extensionIdentity(path.resolve(__dirname,'..')),revisions),
            preview:embedded?.status()??null, observer:debugService?.status()??null, capture:debugService?.capture.status()??null }),
        request:(channel,message,...args)=>Editor.Message.request(channel,message,...args),
        selectAsset:id=>{ Editor.Selection.update('asset',[id]); const selected=Editor.Selection.getSelected('asset'); if(selected.length!==1||selected[0]!==id)throw Error(t('main.assetSelectionUnconfirmed')); },
        assertIdle:()=>{ const task=busy(); if(task)throw new RejectedBeforeWrite(t('main.host.gitRunning')+task.title+t('main.host.waitForGit')); },
        gitRunning,
        profile:(pkg,key,scope)=>{ const profile=(Editor as unknown as {Profile?:{getConfig?:(pkg:string,key:string,scope:string)=>Promise<unknown>}}).Profile; if(!profile?.getConfig)return Promise.reject(Error(t('main.noProfileApi'))); return profile.getConfig(pkg,key,scope); },
        hasPanel:name=>Editor.Panel.has(name),
        openDebugPreview:async()=>{ const result=await methods.browserDebugOpen(); if(!result.ok)throw Error(result.error); return result.data; },
        log:query=>extensionLog.tail(query),
        taskPaths:async id=>{
            const task=await desk().scopeTaskPaths(id);
            // HEAD 变了先自动按 git_desk_task_rebase 的规则迁移锚点，迁不了才拒绝。
            if(task&&!task.canContinue&&(await desk().scopeRebase(task.repo,id) as {rebased?:boolean}).rebased!==true)throw new RejectedBeforeWrite(t('main.host.task')+id+t('main.host.staleTask'));
            return task?.paths??null;
        },
        // 目标不在任务范围内时自动扩展（同 git_desk_task_extend 的检查和上限）；任务失效时 scopeExtend 自己会拒绝。
        extendTask:async(id,paths)=>{
            const added=await desk().scopeTaskExtendProject(id,paths);
            if(added===null)throw new RejectedBeforeWrite(t('main.host.noTask')+id);
            return added;
        },
        capture:options=>captureEditor(options),
        metaCheck:options=>desk().metaCheck('.',options),
        languageKeys:options=>{ const i18n=projectConfig().i18n; return desk().languageKeys('.',{keyPattern:i18n.keyPattern,directory:i18n.directory,languages:i18n.languages,csvColumns:i18n.csvColumns,csvLayout:i18n.csvLayout,csvStatus:i18n.csvStatus,...options}); },
        reviewPolicy:async()=>({ ...await desk().scopePolicy(), settingsFile:path.resolve(__dirname,'../.cache/agent-settings.json') }),
        fileAt:async(name,revision)=>{
            if(revision==='worktree'){ try { return await require('fs').promises.readFile(path.join(Editor.Project.path,name),'utf8') as string; } catch(error){ if((error as NodeJS.ErrnoException).code==='ENOENT')return null; throw error; } }
            // Git only finds a file in its own repository, so a submodule file goes to the submodule.
            const repositories=(await desk().snapshot()).repositories as Array<{id:string}>;
            const owner=repositories.map(repo=>repo.id).filter(id=>id!=='.'&&name.startsWith(id+'/')).sort((a,b)=>b.length-a.length)[0];
            return desk().fileAt(owner??'.',(revision==='index'?':':revision+':')+(owner?name.slice(owner.length+1):name));
        },
        // Creator 3.8.8 has no Editor.Package.reload; its extension manager reloads a package by sending
        // the extension package the reload message with the package directory, which is what we send.
        reloadExtension:async name=>{
            let target=name==='cocos-git-desk'?path.resolve(__dirname,'..'):'';
            if(!target){
                const pkg=(Editor as unknown as {Package?:{getPackages?:(options?:unknown)=>Array<{name?:string;path?:string;info?:{name?:string;path?:string}}>}}).Package;
                const list=typeof pkg?.getPackages==='function'?pkg.getPackages():[];
                const found=list.find(item=>item?.name===name||item?.info?.name===name);
                target=found?.path||found?.info?.path||'';
                if(!target)throw Error(t('main.host.notLoaded')+name+t('main.host.loaded')+list.map(item=>item?.name||item?.info?.name).filter(Boolean).slice(0,20).join('、'));
            }
            const delayMs=400;
            setTimeout(()=>{ if(name==='cocos-git-desk')selfReload=true; Editor.Message.request('extension','reload',target).catch(error=>{ if(name==='cocos-git-desk')selfReload=false; extensionLog.console.error(t('main.reloadFailed',{error:String((error as Error)?.message??error)})); }); },delayMs);
            return {name,path:target,scheduled:true,delayMs};
        },
    },tools());
    return creator;
}
// The editor window is Creator's main BrowserWindow; a panel is located by its dock frame in the DOM
// and captured in content pixels (DOM bounds are CSS pixels, so the zoom factor is applied).
async function captureEditor(options:{panel?:string}):Promise<CaptureResult> {
    interface Win { id:number; isDestroyed():boolean; isVisible():boolean; getSize():[number,number]; getTitle():string; webContents:{ getZoomFactor():number; executeJavaScript(code:string):Promise<unknown>; capturePage(rect?:{x:number;y:number;width:number;height:number}):Promise<{ toPNG():Buffer; getSize():{width:number;height:number} }> }; }
    const {BrowserWindow}=require('electron') as { BrowserWindow:{ getAllWindows():Win[] } };
    const windows=BrowserWindow.getAllWindows().filter(window=>!window.isDestroyed()&&window.isVisible());
    const area=(window:Win)=>{ const [w,h]=window.getSize(); return w*h; };
    const main=windows.find(window=>/cocos creator/i.test(window.getTitle()))??windows.sort((a,b)=>area(b)-area(a))[0];
    if(!main)throw new MessageError('main.noWindowToCapture');
    let target=main,scale=main.webContents.getZoomFactor();
    let rect:{x:number;y:number;width:number;height:number}|undefined;
    if(options.panel){
        // Every panel-frame in the window (through shadow roots) with its box, whether it is laid out, and
        // whether the point at its centre actually hits it: a panel behind another dock tab is not shown.
        const script='(()=>{const found=[];const walk=root=>{for(const node of root.querySelectorAll("*")){const tag=(node.tagName||"").toLowerCase();'+
            'if(tag==="panel-frame"||tag==="ui-panel"||tag==="dock-panel"){const r=node.getBoundingClientRect();const visible=r.width>0&&r.height>0&&node.getClientRects().length>0&&getComputedStyle(node).visibility!=="hidden";'+
            'let shown=false;if(visible){try{const hit=node.getRootNode().elementFromPoint(r.left+r.width/2,r.top+r.height/2);shown=!!hit&&(hit===node||node.contains(hit));}catch(e){shown=true;}}'+
            'found.push({name:node.getAttribute("name")||node.getAttribute("panel")||"",x:r.left,y:r.top,width:r.width,height:r.height,visible,shown});}'+
            'if(node.shadowRoot)walk(node.shadowRoot);}};walk(document);return found;})()';
        type Frame={name:string;x:number;y:number;width:number;height:number;visible:boolean;shown:boolean};
        let frames:Frame[]=[],matches:Frame[]=[],found:Frame|undefined;
        for(const window of [main,...windows.filter(item=>item!==main)]){
            let list:Frame[];
            try { list=await window.webContents.executeJavaScript(script) as Frame[]; } catch { continue; }
            frames=frames.concat(list);
            const here=list.filter(frame=>frame.name===options.panel),hit=here.find(frame=>frame.shown)??here.find(frame=>frame.visible);
            matches=matches.concat(here);
            if(hit){found=hit;target=window;scale=window.webContents.getZoomFactor();break;}
        }
        if(!found){
            const others=[...new Set(frames.filter(frame=>frame.name).map(frame=>frame.name+(frame.shown?'':t('main.panelHiddenSuffix'))))].slice(0,30).join(t('main.listSeparator'));
            throw Error((matches.length?t('main.panelNotShown',{panel:options.panel}):t('main.panelNotFound',{panel:options.panel}))+t('main.panelsAvailable',{panels:others||t('main.none')}));
        }
        rect={x:Math.round(found.x*scale),y:Math.round(found.y*scale),width:Math.round(found.width*scale),height:Math.round(found.height*scale)};
    }
    const image=await target.webContents.capturePage(rect);
    const size=image.getSize();
    return {png:image.toPNG(),title:target.getTitle(),bounds:rect??{x:0,y:0,width:size.width,height:size.height},scale};
}
// Results also go to the console: Creator's bottom status bar shows the latest console line, and the
// notification area is used when the Task API is available.
function notice(type:'info'|'success'|'warn'|'error',message:string,title=t('panel.toolbar.preview')):void {
    (type==='warn'||type==='error'?extensionLog.console.warn:extensionLog.console.info)('['+title+'] '+message);
    const task=(Editor as unknown as {Task?:{addNotice?:(options:{title:string;message:string;type:string;source:string;timeout:number})=>unknown}}).Task;
    try { task?.addNotice?.({title,message,type,source:'Git Desk',timeout:type==='warn'||type==='error'?8000:4000}); } catch {}
}
// Preview actions report through the same channels as resource navigation: the panel's own status
// text, the Creator console and the bottom notification area.
function announced<T>(work: () => Promise<T> | T, type: 'success' | 'info' = 'success'): Promise<Reply<T>> {
    return reply(work).then(result => { if (result.ok) { if (typeof result.data === 'string' && result.data) notice(type, result.data); } else notice('warn', result.error); return result; });
}
// Creator 3.8.8: open on an already docked extension panel brings its tab forward, but open on a
// built-in panel such as inspector spawns another floating instance, so built-ins are never opened here.
// A docked tab that is present but hidden behind Creator's own panel only comes forward by re-docking it;
// open/focus on an existing panel do not switch tabs reliably in 3.8.8.
async function dockPanel(anchor:string,name:string,viewer:string):Promise<void> {
    if(await Editor.Panel.has(name)){
        if(!hub||hub.viewerVisible(viewer))return;
        await Editor.Panel.close(name);
    }
    if(!await Editor.Panel.has(anchor)||!await Editor.Panel.openBeside(anchor,name)){
        if(!await Editor.Panel.open(name))throw Error(t('main.host.cannotOpen')+name+t('main.host.reloadDesk'));
    }
    if(!await Editor.Panel.has(name))throw Error(t('main.host.cannotOpen')+name+t('main.host.reloadDesk'));
}
function preview(url?: string | null): EmbeddedPreview {
    if (!embedded) { const cfg = projectConfig(); embedded = new EmbeddedPreview(Editor.Project.path, require('electron'), extensionLog.console, { url: url ?? cfg.preview.url ?? resolvedPreviewUrl ?? null, controlName: cfg.bridge.controlName, engineVersions: cfg.preview.engineVersions, projectId: projectId(Editor.Project.path) }); }
    return embedded;
}
async function currentPreviewUrl(): Promise<string | null> {
    const value = await previewUrl();
    if (!value) return null;
    const url = browserDebug.setPreviewUrl(Editor.Project.path, value);
    if (embedded && !sameUrl(embedded.options.url, url)) {
        // 地址变化时丢弃旧采集和节点状态，不能让旧端口的事件或输入继续使用。
        debugService?.close(); debugService = undefined;
        closeHub(); embedded.release(); embedded.options.url = url;
    }
    return url;
}
let enabled = false;
let contexts: WorkspaceContexts | undefined;
// AI 发起的推送、删分支和 fork 强制同步要人在这里点确认：原生对话框，MCP 工具点不到，代理不能自己批准。
const ACTION_NAMES: Partial<Record<string, string>> = { push: t('panel.html.push.span'), syncPush: t('main.host.syncPush'), deleteBranch: t('main.host.deleteBranch'), forkResetPreferred: t('main.host.resetPreferred'), forkResetDev: t('main.host.resetDev') };
// 先开 Git Desk 自己的确认窗口（排版清楚、可滚动、不跑脚本，见 confirm-window.ts）；窗口没能显示时才退回系统提示框。
async function confirmHuman(request: HumanConfirmRequest, options: { deadline?: number } = {}): Promise<boolean> {
    const actionName = ACTION_NAMES[request.action] ?? request.action;
    let answer: boolean | 'unavailable' = 'unavailable';
    try {
        const electron = require('electron') as ConfirmWindowElectron & { BrowserWindow: { getAllWindows?(): Array<{ isDestroyed(): boolean; isVisible(): boolean; getTitle(): string }> } };
        const windows = electron.BrowserWindow.getAllWindows?.().filter(window => !window.isDestroyed() && window.isVisible()) ?? [];
        const parent = windows.find(window => /cocos creator/i.test(window.getTitle()));
        answer = await openConfirmWindow(electron, request, { actionName, ...(options.deadline ? { deadline: options.deadline } : {}), ...(parent ? { parent } : {}) });
    }
    catch (error) { extensionLog.console.warn(t('main.host.fallback') + (error instanceof Error ? error.message : String(error))); }
    if (answer !== 'unavailable') return answer === true;
    return confirmNative(request, actionName);
}
async function confirmNative(request: HumanConfirmRequest, actionName: string): Promise<boolean> {
    // 原生对话框不能滚动，正文限高后按钮才不会被挤出屏幕。
    const detail = buildConfirmDetail({ description: request.description, paths: request.paths, warnings: request.warnings });
    const answer = await Editor.Dialog.warn(t('main.host.aiRequest', { action: actionName, title: request.title }), {
        title: t('main.host.confirm'), detail,
        buttons: [t('panel.html.cancel'), t('panel.html.confirm')], default: 0, cancel: 0,
    });
    return answer.response === 1;
}
const agentOptions: AgentOptions = { confirmHuman };
function workspaceContexts(): WorkspaceContexts { return contexts ||= new WorkspaceContexts(desk(), navigateFile, async id => {
    // Creator 3.8.8 can return false after focusing an existing docked panel.
    await Editor.Panel.open('cocos-git-desk.default');
    if (!await Editor.Panel.has('cocos-git-desk.default')) throw new Error(t('main.openDeskForReview'));
    Editor.Message.broadcast('cocos-git-desk:scope-review-requested', id);
}, agentOptions); }
import { buildConfirmDetail } from './confirm-dialog';
import { ConfirmWindowElectron, openConfirmWindow } from './confirm-window';
import { GitDesk } from './git';
import { AgentBridge, AgentOptions, AgentQuery, HumanConfirmRequest } from './agent';
import { startMcpBridge } from './mcp-bridge';
import { creatorGitBusyPath, headlessGitLockPath, HEADLESS_GIT_STALE_MS, lockHeldSync } from './task-lock';
import { editorFile, EditorFileAction, openContainingFolder } from './editor-files';
import { TRASH_LIMIT, TrashResult, trashDetail, trashFiles, trashQuestion, trashTargets } from './file-trash';
import { TagPage, TagQuery, TreePage, TreeQuery, MergeQuery, MergeState } from './types';
import { Commit, CommitDetails, CommitDraft, CompareQuery, Comparison, DiffRequest, DraftQuery, FileBlame, HistoryPage, HistoryQuery, InspectQuery, OperationRequest, Reply, RepoDetails, SyncPage, SyncQuery } from './types';

let service: GitDesk | undefined;
let agent: AgentBridge | undefined;
let paused = false;
let scriptsBefore: ScriptSnapshot | undefined;
let editorPreparing = false;
let mcpStartup: Promise<{ close(): Promise<void> } | undefined> | undefined;
// Set for the whole unload: an `open` arriving while unload waits on busy work must not start a bridge nobody closes,
// which would keep taking the connection file back from the reloaded module.
let unloading = false;
function agentBridge(): AgentBridge { if (!agent) agent = new AgentBridge(desk(), navigateFile, agentOptions); return agent; }

let remoteProbePending = false;
// syncPush previews probe and fetch the upstream outside any task; GitDesk reports them through the host.
let syncProbes = 0;
async function startRemoteRefresh(repo: string): Promise<Task | null> {
    if (editorPreparing || syncProbes || workspaceContexts().externallyBusy('remote-refresh')) return null;
    if (typeof repo !== 'string' || !repo || repo.length > 4096) throw new Error(t('main.invalidRepo'));
    const current = (await desk().snapshot(true)).repositories.find(r => r.id === repo);
    if (!current?.initialized || current.error) throw new Error(t('main.repoUnreadable'));
    const plan = await desk().prepare({ repo, version: current.version, action: 'fetch' });
    return desk().execute(plan.token);
}

// Same globalThis slot as contexts.ts orphanWrite(): a write the previous module instance left running at unload.
// The unloaded instance (enabled false) keeps running its own task through this module, so it skips the check.
type Orphan = { title: string; startedAt: string; alive(): boolean; owner?: unknown };
const orphanKey = Symbol.for('cocos-git-desk.orphan-write'), orphanSlot = globalThis as unknown as Record<symbol, Orphan | undefined>;
function assertNoOrphan(): void {
    const orphan = orphanSlot[orphanKey];
    if (!enabled) return;
    if (orphan && !orphan.alive()) orphanSlot[orphanKey] = undefined;
    else if (orphan) throw new Error(t('main.host.previousWrite', { title: orphan.title, time: orphan.startedAt }));
}
function editorGuard(): void {
    assertNoOrphan();
    if (contexts?.externallyBusy('creator')) throw new Error(t('main.worktreeBusy'));
    if (editorPreparing) throw new Error(t('main.editorPreparing'));
}
const ASSET_DB_WAIT_MS = 30_000;
async function waitFor(ready: () => Promise<boolean>, limit: number, step = 250): Promise<boolean> {
    for (const end = Date.now() + limit; ; await new Promise(resolve => setTimeout(resolve, step))) {
        if (await ready()) return true;
        if (Date.now() >= end) return false;
    }
}
async function checkEditor(requireScene = false, relevant?: string[]): Promise<string | void> {
    editorGuard();
    if (!requireScene && relevant) return checkEditorFor(Editor.Message.request, relevant);
    // 改工作区的操作给出了会改写的路径：只有这些文件未保存或正在 Prefab 编辑时才拒绝。
    if (requireScene && relevant) return checkEditorTouching(Editor.Message.request, relevant);
    await checkEditorState(Editor.Message.request, requireScene);
}
// reopenPrefab 恢复的是层级管理器里的节点选中。
const nodeSelection = { get: () => Editor.Selection.getSelected('node'), set: (uuids: string[]) => Editor.Selection.update('node', uuids) };

function desk(): GitDesk {
    if (!service) service = new GitDesk(Editor.Project.path, path.resolve(__dirname, '../.cache'), {
        // 执行 Git 任务期间写着它；无头模式看到它就不写入（含 MCP 端口还没开或已先关的启动、卸载窗口）。
        gitBusyMarker: creatorGitBusyPath(path.resolve(__dirname, '../.cache')),
        checkEditor,
        async prefabForReopen() { editorGuard(); return prefabForReopen(Editor.Message.request); },
        async parkPrefab() { editorGuard(); return parkPrefab(Editor.Message.request, nodeSelection); },
        reopenPrefab: parked => reopenParkedPrefab(Editor.Message.request, nodeSelection, parked),
        assertAvailable() { assertNoOrphan(); if (contexts?.externallyBusy('creator')) throw new Error(t('main.worktreeBusy'));
            // Creator 不在线时由无头模式发起的暂存、提交或推送可能还没结束（Creator 刚打开或扩展刚重载）。
            const headless = lockHeldSync(headlessGitLockPath(path.resolve(__dirname, '../.cache')), HEADLESS_GIT_STALE_MS);
            if (headless) throw new Error(t('main.host.headlessWrite', { pid: headless.pid ?? '?' }));
            if (editorPreparing) throw new Error(t('main.editorPreparingGit')); },
        async beforeWorktreeChange(relevant) {
            // Creator often is still importing right after a save or a switch back to the window; wait briefly instead of failing.
            if (!await waitFor(async () => await Editor.Message.request('asset-db', 'query-ready') === true, ASSET_DB_WAIT_MS)) throw new Error(t('main.host.importWait'));
            await checkEditor(true, relevant);
            // Script list before Git writes, to find unchanged importers of scripts the change adds (see stale-imports.ts).
            scriptsBefore = await snapshotScripts(Editor.Project.path).catch(() => undefined);
            // The 3.8.8 pause argument is an operation label; resume must run even on Git failure.
            paused = true;
            try {
                if (await Editor.Message.request('asset-db', 'pause', 'Git Desk') !== true) throw new Error(t('main.assetDbPauseFailed'));
            } catch (error) {
                await Editor.Message.request('asset-db', 'resume');
                paused = false;
                throw error;
            }
        },
        async afterWorktreeChange(relevant, written) {
            if (paused) {
                await Editor.Message.request('asset-db', 'resume');
                paused = false;
            }
            // packer-driver keeps a cached "module not found" for an unchanged importer of a newly added script; a new mtime
            // on the importer makes the refresh below recompile it.
            const before = scriptsBefore; scriptsBefore = undefined;
            const after = before ? await snapshotScripts(Editor.Project.path).catch(() => undefined) : undefined;
            const stale = before && after ? await staleImporters(Editor.Project.path, before, after).catch(() => undefined) : undefined;
            const touchedImporters = stale?.importers.length ? await touchImporters(Editor.Project.path, stale.importers) : [];
            // A known file list refreshes only the folders it touched; with nothing under assets/ there is nothing to import,
            // so neither the refresh nor the scene reload below runs.
            const targets = written ? await refreshTargets(Editor.Project.path, [...written, ...touchedImporters]) : ['db://assets'];
            const note = stale ? staleImportReport(stale, touchedImporters, true) : '';
            if (!targets.length) return note;
            try { for (const url of targets) await Editor.Message.request('asset-db', 'refresh-asset', url); }
            catch (error) { throw stale?.importers.length ? new Error(reason(error) + '\n' + staleImportReport(stale, touchedImporters, false)) : error; }
            await checkEditor(true, relevant);
            // 留着与本次改动无关的未保存草稿时不做 soft-reload：草稿只在编辑器内存里，不冒重新加载的风险；资源库已刷新。
            if (relevant && await hasDrafts(Editor.Message.request)) return note;
            await Editor.Message.request('scene', 'soft-reload');
            return note;
        },
        remoteProbe(active) { syncProbes = Math.max(0, syncProbes + (active ? 1 : -1)); },
    });
    return service;
}

// 会改仓库的面板 IPC（prepare / execute / prepare-editor / scope-review-decision）只接受本扩展面板：
// 每次启用生成一个随机会话号，写在扩展自己的 .cache 里，面板读出来附在最后一个参数上。
// 其他插件或通用 MCP 转发的 Editor.Message 请求拿不到它，只能走 git_desk_* 工具和人工确认。
let panelSession: string | undefined;
const panelSessionPath = () => path.resolve(__dirname, '..', PANEL_SESSION_FILE);
function openPanelSession(): void {
    panelSession = randomUUID();
    try { mkdirSync(path.dirname(panelSessionPath()), { recursive: true }); writeFileSync(panelSessionPath(), panelSession, { encoding: 'utf8', mode: 0o600 }); }
    catch (error) { extensionLog.console.warn(t('main.host.sessionError') + reason(error)); }
}
function closePanelSession(): void {
    // 只删自己写的那一份：新模块可能已在旧模块卸载完成前写了新的会话号。
    try { if (readFileSync(panelSessionPath(), 'utf8') === panelSession) rmSync(panelSessionPath(), { force: true }); } catch { /* 文件不在就不用删 */ }
    panelSession = undefined;
}
function panelOnly<A extends unknown[], T>(method: (...args: A) => Promise<Reply<T>>): (...args: unknown[]) => Promise<Reply<T>> {
    return async (...args: unknown[]) => {
        const last = args[args.length - 1] as Record<string, unknown> | null | undefined;
        if (!panelSession || !last || typeof last !== 'object' || last[PANEL_SESSION_KEY] !== panelSession) {
            return { ok: false, code: 'PANEL_SESSION_REQUIRED', error: t('main.host.sessionRequired') };
        }
        return method(...(args.slice(0, -1) as A));
    };
}

async function reply<T>(work: () => Promise<T> | T): Promise<Reply<T>> {
    try { if (!enabled) throw new Error(t('main.notEnabled')); return { ok: true, data: await work() }; }
    catch (error) { return { ok: false, error: reason(error), ...(error instanceof EditorPreparationRequiredError ? { code: 'EDITOR_PREPARATION_REQUIRED' as const, worktreeChange: error.worktreeChange } : {}) }; }
}

async function navigateFile(repo: string, name: string, action: EditorFileAction) {
    if (holdsEditor(desk().task()) && action !== 'describe') throw new Error(t('main.gitRunningNavigate'));
    const result = await editorFile(Editor.Project.path, await desk().fileTarget(repo, name), action, <T>(channel: string, message: string, ...args: unknown[]): Promise<T> => {
        if (((channel === 'asset-db' && message === 'open-asset') || (channel === 'assets' && message === 'twinkle')) && holdsEditor(desk().task())) throw new Error(t('main.gitStartedDuringNavigate'));
        return Editor.Message.request<T>(channel, message, ...args);
    });
    if (result.revealRequested || result.openRequested) {
        if (!result.uuid) throw new Error(t('main.navigateNoUuid'));
        if (holdsEditor(desk().task())) throw new Error(t('main.gitStartedAfterNavigate'));
        Editor.Selection.update('asset', [result.uuid]);
        const selected = Editor.Selection.getSelected('asset');
        if (selected.length !== 1 || selected[0] !== result.uuid) throw new Error(t('main.navigateSelectionUnconfirmed'));
        await Editor.Panel.focus('assets');
    }
    return result;
}

// Creator's extension reload keeps an open debug preview tab on its old panel code, with nothing bound in the new
// main process. Unload closes the tab and leaves this marker; the next load reopens the tab once if it is fresh.
const previewPanel = 'cocos-git-desk.debug-preview';
const reopenMarker = () => { let id = ''; try { id = projectId(Editor.Project.path); } catch {} return path.join(cacheDir(), 'debug-preview-reopen' + (id ? '-' + id : '')); };
let reopenTimer: ReturnType<typeof setTimeout> | undefined;
// An unload during quit leaves the tab to Creator's saved layout. Quitting through the editor window's close button
// reaches before-quit only after the window has closed, so that close counts as quitting too. A reload this extension
// requested itself (creator_reload_extension) always reopens, even after a cancelled window close.
let quitting = false, selfReload = false;
type Closable = { on(event: string, fn: () => void): unknown; removeListener(event: string, fn: () => void): unknown; isDestroyed?(): boolean };
let editorWindow: Closable | undefined;
const onQuit = () => { quitting = true; };
function watchQuit(on: boolean): void {
    try {
        const { app, BrowserWindow } = require('electron') as { app: Closable; BrowserWindow?: { getAllWindows?(): Array<Closable & { getTitle(): string }> } };
        app.removeListener('before-quit', onQuit); if (editorWindow && !editorWindow.isDestroyed?.()) editorWindow.removeListener('close', onQuit); editorWindow = undefined;
        if (!on) return;
        app.on('before-quit', onQuit);
        const windows = BrowserWindow?.getAllWindows?.() ?? [];
        editorWindow = windows.find(window => /cocos creator/i.test(window.getTitle())) ?? windows[0]; editorWindow?.on('close', onQuit);
    } catch {}
}
// Reads and consumes the marker; should this load run before the old unload wrote it, it looks once more.
function reopenFromMarker(retry: boolean): void {
    let closedAt = NaN;
    try { closedAt = Number(readFileSync(reopenMarker(), 'utf8')); rmSync(reopenMarker(), { force: true }); } catch {}
    const age = Date.now() - closedAt;
    if (age >= 0 && age < 120000) reopenTimer = setTimeout(() => {
        reopenTimer = undefined;
        void openPreview(true).then(result => {
            if (!result.ok) { notice('warn', t('main.previewReopenFailed', { error: result.error })); return; }
            // 被关掉的旧标签在清理时会请求还原 Creator 原生面板，这个请求可能晚于新标签停靠运行时面板到达，
            // 把运行时面板又关掉；等它落定后再停靠一次。
            reopenTimer = setTimeout(() => { reopenTimer = undefined; void methods.runtimeInspectorDock(); }, 1500);
        });
    }, 500);
    else if (retry) reopenTimer = setTimeout(() => { reopenTimer = undefined; reopenFromMarker(false); }, 2000);
}
// An unload that gave up waiting leaves this record; the next load says so in the panel, the extension log and a notice.
const interruptedRecord = () => path.resolve(__dirname, '../.cache/unload-interrupted.json');
function reportInterrupted(): void {
    let record: { at?: string; busy?: string[]; task?: { title?: string; startedAt?: string } } | undefined;
    try { record = JSON.parse(readFileSync(interruptedRecord(), 'utf8')); rmSync(interruptedRecord(), { force: true }); } catch { return; }
    const text = t('main.host.interrupted', { time: record?.at || t('main.host.unknownTime'), busy: (record?.busy || []).join('、') || t('main.host.unknownWork'), task: record?.task?.title ? t('main.host.taskTime', { title: record.task.title, time: record.task.startedAt || t('panel.unknown') }) : '' });
    extensionLog.issue('unload', text);
    notice('warn', text, 'Git Desk');
    desk().reportInterrupted(text);
}
// `CocosCreator --project … --build` loads every extension in a headless instance that exits
// after the build; Git Desk must not publish its MCP connection or consume the editor's markers from there.
const commandLineBuild = typeof process === 'object' && process.argv.includes('--build');
export function load(): void {
    if (commandLineBuild) return;
    unloading = false;
    startServices();
    quitting = false; selfReload = false;
    watchQuit(true);
    reportInterrupted();
    reopenFromMarker(true);
}
// 节点选择恢复编辑器面板；资源选择不切换面板，避免异步抢走资源树的键盘焦点。
// 双击打开 Prefab / 场景仍由 scene:ready 切换，运行时定位则由 quietSelectUntil 保留预览。
let quietSelectUntil = 0;
const onEditorSelect = (...args: unknown[]) => {
    const type = args[0];
    if (type !== 'node' || Date.now() < quietSelectUntil) return;
    void (async () => {
        if (!await Editor.Panel.has('cocos-git-desk.debug-preview')) return;
        // 节点选择保持原有场景与运行时面板联动。
        if (await Editor.Panel.has('scene')) await Editor.Panel.focus('scene');
        for (const name of ['cocos-git-desk.runtime-hierarchy', 'cocos-git-desk.runtime-properties']) if (await Editor.Panel.has(name)) { await methods.runtimeInspectorRestore(); return; }
    })().catch(() => {});
};
// The guest's own focus event in the main process: the <webview> element in the panel does not report clicks into
// the game, and with the runtime tabs closed nothing polls the page to notice a canvas pick either.
let focusedGuest: { removeListener(event: string, fn: () => void): unknown } | undefined;
const onGuestFocus = () => { void methods.runtimeInspectorDock().catch(() => {}); };
function watchGuestFocus(id: number): void {
    focusedGuest?.removeListener('focus', onGuestFocus); focusedGuest = undefined;
    const guest = require('electron').webContents.fromId(id);
    if (guest && !guest.isDestroyed()) { guest.on('focus', onGuestFocus); focusedGuest = guest; }
}
// Opening a prefab or scene (double-click in the assets panel) loads it in the scene editor, but a debug preview tab in
// the same dock group stays in front; bring the scene editor forward. Startup's own scene load is left alone.
const startedAt = Date.now();
let lastSceneUuid: string | undefined;
let sceneReadyVersion = 0;
async function rememberScene(): Promise<void> {
    const version = sceneReadyVersion;
    const uuid = await Editor.Message.request<unknown>('scene', 'query-current-scene');
    if (enabled && version === sceneReadyVersion && typeof uuid === 'string' && uuid) lastSceneUuid = uuid;
}
const onAssetChange = (uuid: unknown) => { if (typeof uuid === 'string') void creator?.assetChanged(uuid).catch(() => {}); };
const onSceneClose = () => { void creator?.sceneClosed().catch(() => {}); };
const onSceneReady = (uuid: unknown) => {
    if (typeof uuid !== 'string' || !uuid) return;
    const previous = lastSceneUuid, version = ++sceneReadyVersion;
    lastSceneUuid = uuid;
    if (Date.now() - startedAt < 10000) return;
    void (async () => {
        if (!await Editor.Panel.has(previewPanel) || !enabled || version !== sceneReadyVersion) return;
        if (previous !== undefined && previous !== uuid) {
            if (await Editor.Panel.has('scene') && enabled && version === sceneReadyVersion) await Editor.Panel.focus('scene');
        } else {
            // 使用面板现有刷新入口，保留当前标签及运行时清空控制台等偏好。
            Editor.Message.broadcast('cocos-git-desk:debug-preview-reload');
        }
    })().catch(error => extensionLog.console.warn(t('main.host.sceneError') + reason(error)));
};
function startServices(): void {
    if (enabled || unloading || commandLineBuild) return;
    Editor.Message.addBroadcastListener('selection:select', onEditorSelect);
    Editor.Message.addBroadcastListener('scene:ready', onSceneReady);
    Editor.Message.addBroadcastListener('asset-db:asset-change', onAssetChange);
    Editor.Message.addBroadcastListener('scene:close', onSceneClose);
    enabled = true;
    openPanelSession();
    if (typeof Editor.Message.request === 'function') void rememberScene().catch(error => extensionLog.console.warn(t('main.host.readSceneError') + reason(error)));
    desk();
    workspaceContexts();
    void previewUrl();
    mcpStartup = workspaceContexts().worktrees.ready.then(() => startMcpBridge(path.resolve(__dirname, '../.cache'), Editor.Project.path,
        (repo, query, context) => workspaceContexts().handle(repo, query, context),
        async (name, args) => {
            if (!enabled) throw new MessageError('main.notEnabledShort');
            try { return await (name.startsWith('creator_') ? creatorTools().call(name, args) : previewSessions().call(name, args)); }
            catch (error) { extensionLog.issue('mcp:' + name, reason(error)); throw error; }
        })).catch(error => { extensionLog.console.error(t('main.mcpNotStarted'), error); return undefined; });
}
// Upper bounds for unload to wait on running work; tests shorten them. Read-only waits (remote probes, the scene
// preparation dialog, isolated contexts that are not writing) get 30 s; a running Git write gets its own 180 s
// command timeout plus a margin, so a slow push or reset --keep is not cut off half-way by a reload.
export const unloadWait = { ms: 30000, writeMs: 200000 };
export async function unload(): Promise<void> {
    unloading = true;
    clearTimeout(reopenTimer); reopenTimer = undefined;
    // The MCP port is released first, as before, so a load that does not wait for this unload can bind it again.
    await (await mcpStartup)?.close(); mcpStartup = undefined;
    // Closed before the services stop, so the tab releases its page the usual way. The quit check follows an
    // await, so a before-quit emitted along with this unload has been seen.
    try {
        if (await Editor.Panel.has(previewPanel) && (selfReload || !quitting)) {
            mkdirSync(path.dirname(reopenMarker()), { recursive: true }); writeFileSync(reopenMarker(), String(Date.now()));
            await Editor.Panel.close(previewPanel);
        }
    } catch (error) { extensionLog.console.warn(t('main.previewCloseOnUnloadFailed', { error: reason(error) })); }
    watchQuit(false); selfReload = false;
    Editor.Message.removeBroadcastListener('selection:select', onEditorSelect);
    Editor.Message.removeBroadcastListener('scene:ready', onSceneReady);
    Editor.Message.removeBroadcastListener('asset-db:asset-change', onAssetChange);
    Editor.Message.removeBroadcastListener('scene:close', onSceneClose);
    focusedGuest?.removeListener('focus', onGuestFocus); focusedGuest = undefined;
    enabled = false;
    closePanelSession();
    // Waits for running work to settle, but never forever: an unload that never returns keeps Creator from loading the
    // extension again and leaves the MCP port closed until Creator restarts (seen 2026-10-30). Past the limit it
    // carries on and says what was still busy.
    const ownTask = () => service?.task()?.status === 'running' ? service.task() : null;
    const writeTask = () => { const task = contexts?.running() ? contexts.displayTask(false) : ownTask(); return task && !task.remoteOnly ? task : null; };
    const busy = () => [editorPreparing && t('main.host.preparing'), (remoteProbePending || syncProbes) && t('main.host.remote'), contexts?.running() && !ownTask() && t('main.host.worktree'), ownTask() && t('main.host.gitTask')].filter(Boolean) as string[];
    const started = Date.now();
    while (busy().length && Date.now() < started + (writeTask() ? unloadWait.writeMs : unloadWait.ms)) await new Promise<void>(resolve => setTimeout(resolve, 200));
    const still = busy(), writing = writeTask();
    if (still.length) {
        const waited = Math.round((Date.now() - started) / 1000);
        // The old module keeps running a Git write and resumes asset-db from its own afterWorktreeChange; resuming here
        // would let Creator import files that reset or checkout is still writing.
        const text = t('main.host.unloading', { seconds: waited, busy: still.join('、'), warning: writing ? t('main.host.background') + (paused ? t('main.host.paused') : '') + t('main.host.locked') : '' });
        notice('warn', text, 'Git Desk');
        // Each command has its own timeout, so a task can outlast the bound; until it ends the reloaded module refuses writes.
        const oldService = service, oldContexts = contexts;
        if (writing) orphanSlot[orphanKey] = { title: writing.title, startedAt: writing.startedAt, alive: () => oldService?.task()?.status === 'running' || !!oldContexts?.running(), owner: oldContexts };
        try { mkdirSync(path.dirname(interruptedRecord()), { recursive: true }); writeFileSync(interruptedRecord(), JSON.stringify({ at: new Date().toISOString(), busy: still, task: writing ? { title: writing.title, startedAt: writing.startedAt } : undefined })); } catch {}
    }
    if (paused && !writing) { await Editor.Message.request('asset-db', 'resume'); paused = false; }
    closeHub();
    for(const name of inspectorPanels)if(await Editor.Panel.has(name))await Editor.Panel.close(name);
    closePreviewDebug();
    await embedded?.close(); embedded = undefined; creatorPreviewUrl = undefined; resolvedPreviewUrl = undefined;
    contexts = undefined; service = undefined; agent = undefined; creator = undefined; config = undefined; catalogue = undefined; latestReports.clear();
    // Creator 3.8.8 clears by registration path; symlink installs have real paths in Node's cache.
    const moduleRoot = path.resolve(__dirname) + path.sep;
    for (const filename of Object.keys(require.cache)) {
        if (filename.startsWith(moduleRoot) || filename.startsWith(path.resolve(__dirname, '../browser-debug') + path.sep)) delete require.cache[filename];
    }
}

// Clear on Play skips the first page of a panel that Creator restored from its layout or that reopened itself after
// a reload, so startup and unload warnings survive; an explicit open (toolbar, menu, agent) clears like a refresh.
let clearOnOpen = false;
function openPreview(automatic: boolean): Promise<Reply<string>> {
    return reply(async () => {
        const name = 'cocos-git-desk.debug-preview';
        if (await Editor.Panel.has(name)) await Editor.Panel.focus(name);
        else {
            clearOnOpen = !automatic;
            const anchor = await Editor.Panel.has('cocos-git-desk.default') ? 'cocos-git-desk.default' : 'scene';
            if (!await Editor.Panel.has(anchor) || !await Editor.Panel.openBeside(anchor, name)) { clearOnOpen = false; throw Error(t('main.previewDockFailed')); }
        }
        if (!await Editor.Panel.has(name)) throw Error(t('main.previewOpenFailed'));
        return t('main.previewOpened');
    });
}
export const methods = {
    browserDebugOpen: () => openPreview(false),
    browserDebugExternal: () => announced(async () => browserDebug.openBrowser(Editor.Project.path, { url: await currentPreviewUrl(), projectId: projectId(Editor.Project.path) })),
    debugPreviewConfig: () => reply(async () => {
        const url = await currentPreviewUrl(), p = preview(url), clients = projectConfig().clients, clear = clearOnOpen;
        clearOnOpen = false;
        return { url: p.options.url, partition: p.partition, clearOnOpen: clear, clients, codexConfigured: browserDebug.clientsConfigured(Editor.Project.path, { clients }) };
    }),
    // Kept under its historical message name: shows the MCP configuration for AI clients and writes the
    // files for the clients listed in git-desk.config.json (codex: .codex/config.toml, claude-code: .mcp.json).
    browserDebugConnectCodex: () => announced(() => {
        const result = browserDebug.configureClients(Editor.Project.path, { clients: projectConfig().clients });
        const written = result.written.length ? t('main.clientsWritten', { files: result.written.join(t('main.listSeparator')) }) : t('main.clientsNoneWritten');
        return written + '\n\n' + t('main.clientsSnippets', { codex: result.snippets.codex.trim(), claude: result.snippets.claudeCode.trim() });
    }, 'info'),
    // Fallback for a panel renderer without Editor.Logger: the main process owns the console store.
    debugPreviewClearConsole: () => reply(() => { const logger = (Editor as unknown as { Logger?: { clear?: () => void } }).Logger; if (typeof logger?.clear !== 'function') throw Error(t('main.host.noClear')); logger.clear(); return true; }),
    // Every binding starts a fresh hub so stale viewers or frames from an earlier page never linger;
    // the saved debug preference is pushed to the page as soon as it connects.
    debugPreviewBind: (id: number) => reply(async () => { await currentPreviewUrl(); await preview().bind(id); watchGuestFocus(id); closeHub(); inspectorHub().announce(); void previewDebug().reconcile(); return true; }),
    runtimeInspectorOpen: () => reply(async () => {
        inspectorHub();
        await Editor.Panel.open('cocos-git-desk.runtime-inspector');
        await Editor.Panel.focus('cocos-git-desk.runtime-inspector');
        return t('main.inspectorOpened');
    }),
    // The panels do not need the hub yet: they register once the preview binds and the hub announces itself.
    runtimeInspectorDock: () => reply(async () => {
        await dockPanel('hierarchy','cocos-git-desk.runtime-hierarchy','hierarchy');
        await dockPanel('inspector','cocos-git-desk.runtime-properties','properties');
        return '';
    }),
    runtimeInspectorRestore: () => reply(async () => {
        // Closing the runtime tabs is the only reliable way back to Creator's own hierarchy and inspector.
        for(const name of ['cocos-git-desk.runtime-hierarchy','cocos-git-desk.runtime-properties'])if(await Editor.Panel.has(name))await Editor.Panel.close(name);
        return '';
    }),
    runtimeInspectorState: () => reply(() => inspectorHub().state()),
    runtimeInspectorView: (viewer:string,visible:boolean) => reply(() => { inspectorHub().setViewer(viewer,visible); return true; }),
    runtimeInspectorUpdate: (change:HubChange) => reply(() => inspectorHub().update(change)),
    runtimeInspectorAction: (method:Method,args:unknown[]) => reply(() => inspectorHub().action(method,args)),
    runtimeInspectorRead: (uuid:string,id:string,key:string) => reply(() => inspectorHub().read(uuid,id,key)),
    // Panels answer the status broadcast here, and report renderer errors the same way.
    runtimeInspectorReport: (viewer:string, report:{kind?:string;message?:string}) => reply(() => {
        if(typeof viewer!=='string'||!viewer||viewer.length>64||!report||typeof report!=='object')throw Error(t('main.invalidPanelReport'));
        if(report.kind==='issue')extensionLog.issue('panel:'+viewer,String(report.message||t('main.unknownError')));
        else latestReports.set(viewer,{time:new Date().toISOString(),report});
        return true;
    }),
    runtimeInspectorCall: (id:string,method:string,args:unknown[]) => reply(() => inspectorPreview().inspectorCall(id,method,args)),
    runtimeInspectorAsset: (uuid:string, action:'reveal'|'open'|'prefab', fileId?:string) => reply(async () => {
        const checkNavigation = () => { if(holdsEditor(desk().task())) throw Error(t('main.gitRunningLocate')); };
        if(action==='reveal')quietSelectUntil=Date.now()+2000;
        checkNavigation();
        const message = await locateRuntimeAsset(uuid,action,async <T>(channel:string,message:string,...args:unknown[]):Promise<T> => {
            checkNavigation();return Editor.Message.request<T>(channel,message,...args);
        },id=>{checkNavigation();Editor.Selection.update('asset',[id]);
            const selected=Editor.Selection.getSelected('asset');if(selected.length!==1||selected[0]!==id)throw Error(t('main.assetSelectionUnconfirmed'));
        },fileId,id=>{checkNavigation();Editor.Selection.update('node',[id]);return Editor.Selection.getSelected('node').includes(id);});
        if(action==='reveal')await Editor.Panel.focus('assets');
        // Source navigation hands over to editor mode: scene editor plus Creator's own hierarchy and inspector.
        if(action==='prefab'){ await Editor.Panel.open('scene'); await Editor.Panel.focus('scene'); await methods.runtimeInspectorRestore(); }
        notice('success',message);
        return message;
    }).then(result=>{ if(!result.ok)notice('warn',result.error); return result; }),
    debugPreviewMetrics: () => reply(() => embedded?.pageMetrics() ?? null),
    // Creator's preview toolbar, hidden in the page and shown in the panel header instead.
    debugPreviewPageToolbar: () => reply(async () => embedded?.status().connected ? await embedded.pageToolbar() : null),
    debugPreviewPageToolbarAction: (action: string, value?: unknown) => reply(async () => {
        if (!embedded?.status().connected) throw Error(t('panel.preview.disconnected'));
        return embedded.pageToolbarAction(action, value);
    }),
    // Panel button: game canvas to the system clipboard (PNG), nothing written to disk.
    debugPreviewScreenshot: () => reply(async () => {
        if (!embedded?.status().connected) throw Error(t('main.host.screenshotWait'));
        const { png, game } = await embedded.screenshotGame();
        const { nativeImage, clipboard } = require('electron');
        const image = nativeImage.createFromBuffer(png);
        if (image.isEmpty()) throw Error(t('main.host.emptyImage'));
        clipboard.writeImage(image);
        const { width, height } = image.getSize();
        return t('main.host.copiedImage', { source: game ? t('main.host.game') : t('main.host.preview'), width, height });
    }),
    // The panel's 2 s status poll doubles as the preference reconciliation tick (page reloads, late page bridge).
    debugPreviewStatus: () => reply(async () => {
        const page = await embedded?.pageStatus() as {present:boolean;connected:boolean;recording:Record<string,unknown>|null} | undefined;
        const preference = page && embedded ? await previewDebug().reconcile(false, page.recording) : null;
        return {...(page || {present:false,connected:false}),recording:page?.recording || preference ? {...(page?.recording || {}),...(preference || {})} : null,
            floating:await Editor.Panel.has('cocos-git-desk.runtime-inspector')};
    }),
    browserDebugExport: () => announced(async () => {
        const { directory } = await previewDebug().exportEvidence({ screenshot: true }) as { directory: string };
        try {
            const error = await require('electron').shell.openPath(directory);
            if (error) return t('main.exportedOpenFailed', { directory, error });
        }
        catch (error) { return t('main.exportedOpenFailed', { directory, error: String(error) }); }
        return t('main.exportedOpened', { directory });
    }),
    debugPreviewRelease: (id: number) => reply(async () => {
        embedded?.release(id);
        if (!embedded?.status().present) {
            closeHub();
            for(const name of inspectorPanels)if(await Editor.Panel.has(name))await Editor.Panel.close(name);
        }
        return true;
    }),
    // The observer switch runs on every preview open, so only a failure is worth a notification.
    browserDebugSetEnabled: (value: boolean) => reply(() => previewDebug().setEnabled(value)).then(result => { if (!result.ok) notice('warn', result.error); return result; }),
    prepareEditor: panelOnly((requireScene: boolean) => reply(async () => {
        if (typeof requireScene !== 'boolean') throw new Error(t('main.prepareArgInvalid'));
        if (editorPreparing || (contexts?.running() || desk().task()?.status === 'running')) throw new Error(t('main.prepareBusy'));
        editorPreparing = true;
        const project = Editor.Project.path;
        try {
            return await prepareEditorForGit(requireScene, {
                request: Editor.Message.request,
                assertIdle() {
                    if (Editor.Project.path !== project || (contexts?.running() || desk().task()?.status === 'running')) throw new Error(t('main.prepareStateChanged'));
                },
                async confirm(detail, canDiscard) {
                    const answer = await Editor.Dialog.warn(t('main.unsavedQuestion'), { title: t('main.unsavedTitle'), detail, buttons: [t('panel.html.cancel'), t('main.saveAndContinue'), ...(canDiscard ? [t('main.discardAndContinue')] : [])], default: 0, cancel: 0 });
                    return answer.response === 1 ? 'save' : canDiscard && answer.response === 2 ? 'discard' : false;
                },
            });
        } finally { editorPreparing = false; }
    })),
    open: async (): Promise<boolean> => {
        startServices();
        const name = 'cocos-git-desk.default';
        if (await Editor.Panel.has(name)) return Editor.Panel.open(name);
        for (const anchor of ['scene', 'assets']) {
            if (!await Editor.Panel.has(anchor)) continue;
            if (await Editor.Panel.openBeside(anchor, name)) return true;
            throw new Error(t('main.deskDockFailed'));
        }
        throw new Error(t('main.deskNeedsAnchor'));
    },
    snapshot: (force = false, changedRepo?: string) => reply(async () => {
        if (changedRepo !== undefined && (typeof changedRepo !== 'string' || !changedRepo || changedRepo.length > 4096)) throw new Error(t('main.invalidRepo'));
        return { ...await desk().snapshot(force, changedRepo), task: workspaceContexts().displayTask() };
    }),
    scopeReviews: () => reply(() => workspaceContexts().reviews.list()),
    scopeReviewView: (id: string) => reply(() => workspaceContexts().reviews.view(id)),
    scopeReviewDecision: panelOnly((id: string, digest: string, approve: boolean) => reply(() => { if (typeof approve !== 'boolean') throw new Error(t('main.reviewDecisionInvalid')); return workspaceContexts().reviewDecision(id, digest, approve); })),
    details: (repo: string, query?: CompareQuery | DraftQuery | AgentQuery | TagQuery | TreeQuery | MergeQuery | RemoteQuery | ReflogQuery) => {
        if (!enabled) return reply(() => undefined);
        if (query && typeof query === 'object' && 'kind' in query && query.kind === 'agent') {
            return agentBridge().handle(repo, query);
        }
        return reply<RepoDetails | Comparison | CommitDraft | TagPage | TreePage | MergeState | RemotePage | ReflogPage>(() => {
            if (query && 'kind' in query) {
                if (query.kind === 'reflog') return desk().reflog(repo, query);
                if (query.kind === 'remotes') return desk().remotePage(repo, query);
                if (query.kind === 'merge') {
                    if (Object.keys(query).some(key => key !== 'kind')) throw new Error(t('main.mergeQueryArgs'));
                    return desk().mergeState(repo);
                }
                if (query.kind === 'tree') return desk().tree(repo, query);
                if (query.kind === 'tags') return desk().tags(repo, query);
                if (query.kind === 'draft') return desk().commitDraft(repo, query);
                throw new Error(t('main.detailsKindUnsupported'));
            }
            return query ? desk().compare(repo, query) : desk().details(repo);
        });
    },
    diff: (request: DiffRequest) => reply(() => desk().diff(request)),
    history: (repo: string, skip = 0, query?: HistoryQuery | InspectQuery | SyncQuery) => reply<HistoryPage | Commit[] | CommitDetails | FileBlame | SyncPage>(() => {
        if (query && 'kind' in query) {
            if (query.kind === 'sync') return desk().syncPage(repo, query);
            if (query.kind === 'commit') return desk().commitDetails(repo, query.revision);
            if (query.kind === 'blame') return desk().blame(repo, query);
            throw new Error(t('main.historyKindUnsupported'));
        }
        return query ? desk().historyPage(repo, query) : desk().history(repo, skip);
    }),
    commitFiles: (repo: string, revision: string, kind: 'commit' | 'stash' = 'commit') => reply(() => {
        if (kind !== 'commit' && kind !== 'stash') throw new Error(t('main.commitKindUnsupported'));
        return kind === 'stash' ? desk().stashFiles(repo, revision) : desk().commitFiles(repo, revision);
    }),
    refreshRemote: (repo: string) => reply(() => startRemoteRefresh(repo)),
    checkRemote: (repo: string) => reply<RemoteCheckResult>(async () => {
        if (typeof repo !== 'string' || !repo || repo.length > 4096) throw new Error(t('main.invalidRepo'));
        if (remoteProbePending || editorPreparing || syncProbes || workspaceContexts().externallyBusy('remote-check')) return { state: 'busy' };
        remoteProbePending = true;
        try {
            const changed = await desk().remoteChanged(repo), checkedAt = new Date().toISOString();
            if (editorPreparing || syncProbes || workspaceContexts().externallyBusy('remote-check')) return { state: 'busy' };
            if (!changed) return { state: 'unchanged', checkedAt };
            const task = await startRemoteRefresh(repo);
            return task ? { state: 'changed', checkedAt, task } : { state: 'busy' };
        } finally { remoteProbePending = false; }
    }),
    prepare: panelOnly((request: OperationRequest) => reply(() => desk().prepare(request))),
    execute: panelOnly((token: string, immediate?: unknown) => reply(() => desk().execute(token, undefined, immediate === true))),
    task: () => reply(() => workspaceContexts().displayTask()),
    openFileFolder: panelOnly((repo: string, name: string) => reply(async () => {
        const file = await desk().fileTarget(repo, name);
        await openContainingFolder(Editor.Project.path, file, require('electron').shell);
        return { opened: true };
    })),
    // 右键“删除文件”：只认当前变更列表里的普通文件，先弹原生确认框列出路径，再移到系统回收站，不直接删除。
    deleteFiles: panelOnly((repo: string, names: unknown) => reply<TrashResult>(async () => {
        if (typeof repo !== 'string' || !repo || !Array.isArray(names) || !names.length || names.length > TRASH_LIMIT || names.some(name => typeof name !== 'string' || !name)) throw new Error(t('main.host.invalidFiles'));
        const busy = () => editorPreparing || paused || workspaceContexts().running();
        if (busy()) throw new Error(t('main.host.deleteBusy'));
        const { root, files } = await desk().trashPaths(repo, [...new Set(names as string[])]);
        const targets = await trashTargets(Editor.Project.path, root, files);
        const answer = await Editor.Dialog.warn(trashQuestion(targets), {
            title: t('main.host.trashTitle'), detail: trashDetail(targets),
            buttons: [t('panel.html.cancel'), t('main.host.trash')], default: 0, cancel: 0,
        });
        if (answer.response !== 1) return { cancelled: true, trashed: [], failed: [] };
        if (busy()) throw new Error(t('main.host.deleteRace'));
        const result = await trashFiles(targets, require('electron').shell);
        // 回收站里的路径是解析过符号链接的真实路径；项目路径也要解析后再算相对路径，否则项目在符号链接目录下时一个都刷新不到。
        const project = await require('fs').promises.realpath(path.resolve(Editor.Project.path)).catch(() => path.resolve(Editor.Project.path)) as string;
        try {
            const urls = await refreshTargets(project, result.trashed.map(file => path.relative(project, file)));
            for (const url of urls) await Editor.Message.request('asset-db', 'refresh-asset', url);
        } catch (error) { result.note = t('main.host.refreshError') + reason(error) + t('main.host.refreshManually'); }
        return result;
    })),
    reveal: (repo: string, name: string, action?: EditorFileAction) => reply(async () => {
        if (action !== undefined) return navigateFile(repo, name, action);
        const file = await desk().reveal(repo, name);
        const asset = file.endsWith('.meta') ? file.slice(0, -5) : file;
        const uuid = await Editor.Message.request<unknown>('asset-db', 'query-uuid', asset);
        if (typeof uuid !== 'string' || !uuid) throw new Error(t('main.fileNotInAssetDb'));
        await Editor.Message.request('assets', 'twinkle', uuid);
        return file;
    }),
};
// Every failed reply is remembered for runtime_inspector_status, so a panel error can be read without the Creator console.
for (const [name, fn] of Object.entries(methods) as Array<[string, (...args: unknown[]) => unknown]>) {
    (methods as Record<string, unknown>)[name] = async (...args: unknown[]) => {
        const result = await fn(...args);
        if (result && typeof result === 'object' && (result as { ok?: unknown }).ok === false && typeof (result as { error?: unknown }).error === 'string') extensionLog.issue(name, (result as { error: string }).error);
        return result;
    };
}
