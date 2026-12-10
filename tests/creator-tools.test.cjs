const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {CreatorTools,runTsc}=require('../dist/creator-tools');
const tools=require('../dist/config').toolCatalogue();
const prefabId='11111111-1111-1111-1111-111111111111',scriptId='22222222-2222-2222-2222-222222222222',dirId='33333333-3333-3333-3333-333333333333',sceneId='44444444-4444-4444-4444-444444444444';
function fixture(over={}){
 const assets={
  'db://assets/hall/HallView.prefab':{uuid:prefabId,url:'db://assets/hall/HallView.prefab',file:'/p/assets/hall/HallView.prefab',type:'cc.Prefab',name:'HallView'},
  'db://assets/script/HallView.ts':{uuid:scriptId,url:'db://assets/script/HallView.ts',file:'/p/assets/script/HallView.ts',type:'cc.Script',name:'HallView'},
  'db://assets/hall':{uuid:dirId,url:'db://assets/hall',file:'/p/assets/hall',type:'cc.Asset',name:'hall',isDirectory:true},
  'db://assets/main.scene':{uuid:sceneId,url:'db://assets/main.scene',file:'/p/assets/main.scene',type:'cc.SceneAsset',name:'main'},
 };
 const byUuid=Object.fromEntries(Object.values(assets).map(a=>[a.uuid,a]));
 const calls=[],selected=[];
 const host={project:'/p',
  request:async(channel,message,...args)=>{calls.push([channel,message,...args]);
   if(channel==='asset-db'&&message==='query-uuid'){const key=args[0];return assets[key]?.uuid??Object.values(assets).find(a=>a.file===key)?.uuid??null;}
   if(channel==='asset-db'&&message==='query-asset-info')return byUuid[args[0]]||null;
   if(channel==='asset-db'&&message==='query-assets'){const needle=args[0].pattern.replace('db://assets/**/*','').replace(/\*$/,'');return Object.values(assets).filter(a=>a.url.includes(needle)&&(!args[0].ccType||a.type===args[0].ccType));}
   if(channel==='asset-db'&&['open-asset','refresh-asset'].includes(message))return true;
   if(channel==='asset-db'&&message==='query-ready')return over.ready??true;
   if(channel==='assets'&&message==='twinkle')return true;
   if(channel==='scene'&&message==='query-dirty')return over.dirty??false;
   if(channel==='scene'&&message==='multi-scene-query')return over.scenes??[{uuid:sceneId,name:'main',dirty:false,type:'scene'}];
   if(channel==='scene'&&message==='query-current-scene')return over.current??sceneId;
   if(channel==='preview'&&message==='query-preview-url'){if(over.urlError)throw Error(over.urlError);return 'http://localhost:7456';}
   throw Error('unexpected '+channel+' '+message);},
  selectAsset:id=>selected.push(id),assertIdle:()=>{if(over.running)throw Error('Git 操作正在执行，请结束后再操作编辑器');},gitRunning:()=>!!over.running,
  profile:async(pkg,key,scope)=>{calls.push(['profile',pkg,key,scope]);if(over.modeError)throw Error(over.modeError);return over.mode??'browser';},
  hasPanel:async name=>{calls.push(['hasPanel',name]);return over.panel??true;},openDebugPreview:async()=>'已打开内嵌调试预览。',
  typecheck:async()=>over.typecheck??{command:'tsc -p tsconfig.json --noEmit',exitCode:0,output:'',elapsedMs:5,timedOut:false},
  log:query=>{calls.push(['log',query]);return {entries:[{id:1,level:'warn',text:'x'}],query};},
  taskPaths:async id=>id==='task-1'?['assets/hall/HallView.prefab','assets/hall/HallView.prefab.meta','assets/script/HallView.ts','assets/script/HallView.ts.meta','assets/new/config.json','assets/new/config.json.meta',...(over.taskPaths??[])]:null};
 return {tools:new CreatorTools(host,tools),calls,selected,host};
}
test('asset query resolves uuid, db url and file path through asset-db, and searches by name with type and limit',async()=>{
 const f=fixture();
 const byUuid=await f.tools.call('creator_asset_query',{uuid:prefabId});assert.equal(byUuid.url,'db://assets/hall/HallView.prefab');assert.equal(byUuid.type,'cc.Prefab');assert.equal(byUuid.invalid,false);
 assert.equal((await f.tools.call('creator_asset_query',{url:'db://assets/script/HallView.ts'})).uuid,scriptId);
 assert.equal((await f.tools.call('creator_asset_query',{path:'assets/hall/HallView.prefab'})).uuid,prefabId);assert.ok(f.calls.some(c=>c[1]==='query-uuid'&&c[2]==='/p/assets/hall/HallView.prefab'),'relative paths resolve under the project');
 const named=await f.tools.call('creator_asset_query',{name:'HallView'});assert.equal(named.total,2);assert.deepEqual(named.assets.map(a=>a.type).sort(),['cc.Prefab','cc.Script']);
 const typed=await f.tools.call('creator_asset_query',{name:'HallView',type:'cc.Prefab'});assert.equal(typed.total,1);assert.equal(typed.assets[0].uuid,prefabId);
 const limited=await f.tools.call('creator_asset_query',{name:'HallView',limit:1});assert.equal(limited.assets.length,1);assert.equal(limited.truncated,true);
 await assert.rejects(f.tools.call('creator_asset_query',{}),/需要 uuid、url 或 path/);
 await assert.rejects(f.tools.call('creator_asset_query',{url:'db://assets/missing.png'}),/没有这个资源/);
 await assert.rejects(f.tools.call('creator_asset_query',{path:'../outside.ts'}),/不能包含/);
 await assert.rejects(f.tools.call('creator_asset_query',{uuid:prefabId,extra:1}),/未知参数/);
});
test('open and reveal go through asset-db and the assets panel, refuse directories and wait for Git operations',async()=>{
 const f=fixture();
 const script=await f.tools.call('creator_asset_open',{url:'db://assets/script/HallView.ts'});assert.equal(script.kind,'script');assert.ok(f.calls.some(c=>c[1]==='open-asset'&&c[2]===scriptId));
 const prefab=await f.tools.call('creator_asset_open',{uuid:prefabId});assert.equal(prefab.kind,'prefab');assert.match(prefab.message,/节点 uuid 会变/);
 // What is already open is left alone: opening it again could reload it under its edits.
 const open=await f.tools.call('creator_asset_open',{url:'db://assets/main.scene'});assert.equal(open.kind,'scene');assert.equal(open.alreadyOpen,true);assert.match(open.message,/没有重新加载/);assert.ok(!f.calls.some(c=>c[1]==='open-asset'&&c[2]===sceneId));
 await assert.rejects(f.tools.call('creator_asset_open',{url:'db://assets/hall'}),/目录不能打开/);
 const draft=fixture({dirty:true});await assert.rejects(draft.tools.call('creator_asset_open',{uuid:prefabId}),error=>{assert.equal(error.constructor.name,'ConflictBeforeWrite');assert.match(error.message,/未保存改动/);return true;});assert.ok(!draft.calls.some(c=>c[1]==='open-asset'));
 assert.equal((await draft.tools.call('creator_asset_open',{url:'db://assets/script/HallView.ts'})).kind,'script','a script does not touch the scene');
 assert.equal((await draft.tools.call('creator_asset_open',{uuid:sceneId})).alreadyOpen,true);assert.ok(!draft.calls.some(c=>c[1]==='open-asset'&&c[2]===sceneId),'the open scene keeps its unsaved edits');
 const reveal=await f.tools.call('creator_asset_reveal',{uuid:prefabId});assert.match(reveal.message,/已定位：db:\/\/assets\/hall\/HallView.prefab/);assert.deepEqual(f.selected,[prefabId]);
 const busy=fixture({running:true});
 await assert.rejects(busy.tools.call('creator_asset_open',{uuid:prefabId}),/Git 操作正在执行/);
 await assert.rejects(busy.tools.call('creator_asset_reveal',{uuid:prefabId}),/Git 操作正在执行/);
 await assert.rejects(busy.tools.call('creator_assets_refresh',{}),/Git 操作正在执行/);
 assert.equal(busy.calls.length,0,'nothing reaches the editor while Git runs');
});
test('refresh targets db://assets by default, validates the url and reports readiness',async()=>{
 const f=fixture();
 assert.deepEqual(await f.tools.call('creator_assets_refresh',{}),{refreshed:'db://assets',reimported:false,ready:true});assert.ok(f.calls.some(c=>c[1]==='refresh-asset'&&c[2]==='db://assets'));
 assert.equal((await f.tools.call('creator_assets_refresh',{url:'db://assets/hall'})).refreshed,'db://assets/hall');
 await assert.rejects(f.tools.call('creator_assets_refresh',{url:'db://other/x'}),/只支持 assets 或 internal/);
 assert.equal((await fixture({ready:false}).tools.call('creator_assets_refresh',{})).ready,false);
});
test('a refresh tells the scene tools what was refreshed, in the form they keep it, and only once the database has caught up',async t=>{
 const f=diskFixture(t),seen=[];
 f.tools.scene.refreshing=async url=>{seen.push(['before',url,f.calls.some(c=>c[1]==='refresh-asset')]);};f.tools.scene.refreshed=url=>seen.push(['after',url]);
 await f.tools.call('creator_assets_refresh',{url:'assets/hall/HallView.prefab'});
 assert.deepEqual(seen,[['before','db://assets/hall/HallView.prefab',false],['after','db://assets/hall/HallView.prefab']]);
 const importing=fixture({ready:false}),later=[];importing.tools.scene.refreshed=url=>later.push(url);
 await importing.tools.call('creator_assets_refresh',{});assert.deepEqual(later,[],'a database still importing has not caught up');
});
test('editor state is a read-only snapshot with tabs, prefab mode, current scene url and Git status',async()=>{
 const f=fixture();
 const state=await f.tools.call('creator_editor_state',{});
 assert.equal(state.dirty,false);assert.equal(state.prefabMode,false);assert.equal(state.current,sceneId);assert.equal(state.currentUrl,'db://assets/main.scene');assert.equal(state.assetDbReady,true);assert.equal(state.gitRunning,false);
 assert.equal(f.calls.some(c=>c[1]==='multi-save-all-scene'||c[1]==='close-scene'),false,'never saves or closes');
 const prefab=fixture({dirty:true,running:true,scenes:[{uuid:sceneId,name:'main',dirty:false,type:'scene'},{uuid:prefabId,name:'HallView',dirty:true,type:'prefab'}],current:prefabId});
 const inPrefab=await prefab.tools.call('creator_editor_state',{});assert.equal(inPrefab.prefabMode,true);assert.equal(inPrefab.dirty,true);assert.equal(inPrefab.gitRunning,true);assert.equal(inPrefab.currentUrl,'db://assets/hall/HallView.prefab');
 assert.equal((await fixture({current:'not-a-uuid'}).tools.call('creator_editor_state',{})).currentUrl,null);
});
test('script diagnostics parse tsc output into bounded structured entries',async()=>{
 const output=['assets/script/a.ts(12,5): error TS2322: Type string is not assignable to type number.','assets/script/b.ts(3,1): error TS2304: Cannot find name foo.','assets/script/c.ts(7,9): warning TS6133: unused.','noise line'].join('\n');
 const f=fixture({typecheck:{command:'tsc -p tsconfig.json --noEmit',exitCode:2,output,elapsedMs:4000,timedOut:false}});
 const result=await f.tools.call('creator_script_diagnostics',{});
 assert.equal(result.errorCount,2);assert.equal(result.diagnosticCount,3);assert.deepEqual(result.diagnostics[0],{file:'assets/script/a.ts',line:12,column:5,severity:'error',code:'TS2322',message:'Type string is not assignable to type number.'});assert.equal(result.unparsed,'');
 const limited=await f.tools.call('creator_script_diagnostics',{limit:1});assert.equal(limited.diagnostics.length,1);assert.equal(limited.truncated,true);
 const clean=await fixture().tools.call('creator_script_diagnostics',{});assert.equal(clean.errorCount,0);assert.equal(clean.exitCode,0);
 const broken=await fixture({typecheck:{command:'tsc',exitCode:1,output:'error TS5058: The specified path does not exist',elapsedMs:1,timedOut:false}}).tools.call('creator_script_diagnostics',{});assert.match(broken.unparsed,/TS5058/);assert.equal(broken.completed,false);assert.match(broken.note,/退出码 1 异常结束.*errorCount 不可信.*unparsed/);
 const failed=await fixture({typecheck:{command:'tsc',exitCode:2,output,elapsedMs:4000,timedOut:false}}).tools.call('creator_script_diagnostics',{});assert.equal(failed.completed,true,'a check that reported diagnostics did complete');
 await assert.rejects(runTsc('/nonexistent-project'),/缺少 node_modules\/\.bin\/tsc/);
 const cut=await fixture({typecheck:{command:'tsc',exitCode:null,output:'',elapsedMs:100000,timedOut:true}}).tools.call('creator_script_diagnostics',{});assert.equal(cut.completed,false);assert.match(cut.note,/没有跑完.*不能当作无错误/);assert.equal(clean.completed,true);
});
test('a tsc that cannot start is an error, Windows runs the compiler entry with node, and the time limit is reported',async t=>{
 const fsp=require('node:fs/promises');await fsp.mkdir(path.resolve(__dirname,'../.cache'),{recursive:true});
 const project=await fsp.mkdtemp(path.resolve(__dirname,'../.cache/tsc-'));t.after(()=>fsp.rm(project,{recursive:true,force:true}));
 await fsp.mkdir(path.join(project,'node_modules/.bin'),{recursive:true});await fsp.writeFile(path.join(project,'node_modules/.bin/tsc'),'not a program\n',{mode:0o644});
 if(process.platform!=='win32')await assert.rejects(runTsc(project),/类型检查没有运行：无法启动 tsc（E[A-Z]+/);
 if(process.platform!=='win32'){
  // What `#!/usr/bin/env node` gives when node is not on PATH: env itself starts and exits 127.
  await fsp.writeFile(path.join(project,'node_modules/.bin/tsc'),'#!/bin/sh\necho "env: node: No such file or directory" >&2\nexit 127\n');await fsp.chmod(path.join(project,'node_modules/.bin/tsc'),0o755);
  const raw=await runTsc(project);assert.equal(raw.exitCode,127);assert.equal(raw.timedOut,false);
  const missing=await new CreatorTools({...fixture().host,project,typecheck:undefined},tools).call('creator_script_diagnostics',{});
  assert.equal(missing.completed,false);assert.equal(missing.exitCode,127);assert.equal(missing.errorCount,0);assert.match(missing.note,/退出码 127 异常结束.*不能当作无错误/);assert.match(missing.unparsed,/env: node/);
  await fsp.writeFile(path.join(project,'node_modules/.bin/tsc'),'not a program\n');await fsp.chmod(path.join(project,'node_modules/.bin/tsc'),0o644);
 }
 await assert.rejects(runTsc(project,100000,'win32'),/缺少 node_modules\/typescript\/bin\/tsc/);
 await fsp.mkdir(path.join(project,'node_modules/typescript/bin'),{recursive:true});const entry=path.join(project,'node_modules/typescript/bin/tsc');
 await fsp.writeFile(entry,"console.log('a.ts(1,2): error TS1: '+process.argv.slice(2).join(' '));process.exit(2);\n");
 const ran=await runTsc(project,100000,'win32');assert.equal(ran.exitCode,2);assert.equal(ran.timedOut,false);assert.match(ran.output,/a\.ts\(1,2\): error TS1: -p tsconfig\.json --noEmit/);
 await fsp.writeFile(entry,'setTimeout(()=>{},60000);\n');
 const slow=await runTsc(project,300,'win32');assert.equal(slow.timedOut,true);assert.equal(slow.exitCode,null);
});
test('preview status reads the mode and url, reports the embedded panel, and open goes through the panel entry',async()=>{
 const f=fixture();
 const status=await f.tools.call('creator_preview',{});assert.equal(status.mode,'browser');assert.equal(status.url,'http://localhost:7456');assert.equal(status.debugPreviewOpen,true);assert.equal(status.modeError,'');
 assert.ok(f.calls.some(c=>c[0]==='profile'&&c[2]==='preview.current.platform'&&c[3]==='local'));
 const opened=await f.tools.call('creator_preview',{action:'open'});assert.equal(opened.opened,true);assert.match(opened.message,/已打开/);
 const degraded=await fixture({modeError:'no profile',urlError:'no preview',panel:false}).tools.call('creator_preview',{action:'status'});assert.equal(degraded.mode,null);assert.equal(degraded.modeError,'no profile');assert.equal(degraded.url,null);assert.equal(degraded.urlError,'no preview');assert.equal(degraded.debugPreviewOpen,false);
 await assert.rejects(f.tools.call('creator_preview',{action:'start'}),/参数无效：action/);
 await assert.rejects(fixture({running:true}).tools.call('creator_preview',{action:'open'}),/Git 操作正在执行/);
});
test('the catalog declares the editor tools with the right read-only hints',()=>{
 const {sceneToolNames}=require('../dist/scene-tools');const names=tools.filter(t=>t.name.startsWith('creator_')&&!sceneToolNames.has(t.name)).map(t=>t.name);
 assert.deepEqual(names.filter(name=>!['creator_environment_diagnose','creator_asset_trace'].includes(name)),['creator_asset_query','creator_asset_open','creator_asset_reveal','creator_assets_refresh','creator_editor_state','creator_script_diagnostics','creator_preview','creator_extension_log','creator_asset_write','creator_asset_delete','creator_asset_move','creator_asset_copy','creator_asset_mkdir','creator_asset_import','creator_asset_meta','creator_asset_users','creator_project_log','creator_screenshot','creator_reload_extension','creator_message','creator_meta_check','creator_prefab_diff','creator_language_keys']);
 for(const name of ['creator_asset_query','creator_editor_state','creator_script_diagnostics','creator_extension_log','creator_asset_users','creator_project_log','creator_screenshot','creator_message','creator_meta_check','creator_prefab_diff','creator_language_keys'])assert.equal(tools.find(t=>t.name===name).annotations.readOnlyHint,true,name);
 for(const name of ['creator_asset_open','creator_asset_reveal','creator_assets_refresh','creator_preview','creator_asset_write','creator_asset_delete','creator_asset_move','creator_asset_copy','creator_asset_mkdir','creator_asset_import','creator_asset_meta','creator_reload_extension'])assert.equal(tools.find(t=>t.name===name).annotations.readOnlyHint,false,name);
 assert.equal(tools.find(t=>t.name==='creator_asset_delete').annotations.destructiveHint,true);
});
test('the extension log reader validates its paging arguments and hands them to the host buffer',async()=>{
 const f=fixture();
 const result=await f.tools.call('creator_extension_log',{level:['warn','error'],sinceId:3,limit:10,query:'预览'});
 assert.deepEqual(result.query,{level:['warn','error'],sinceId:3,limit:10,query:'预览'});assert.equal(result.entries[0].text,'x');
 await assert.rejects(f.tools.call('creator_extension_log',{limit:0}),/整数：limit/);
 await assert.rejects(f.tools.call('creator_extension_log',{level:'warn'}),/字符串数组：level/);
});

// A project on disk plus a fake asset database that mirrors Creator's write messages onto the files.
function diskFixture(t,over={}){
 const os=require('node:os'),crypto=require('node:crypto');
 const project=fs.mkdtempSync(path.join(os.tmpdir(),'gd-assets-'));t.after(()=>fs.rmSync(project,{recursive:true,force:true}));
 const write=(rel,content)=>{fs.mkdirSync(path.dirname(path.join(project,rel)),{recursive:true});fs.writeFileSync(path.join(project,rel),content);};
 const spriteId='55555555-5555-5555-5555-555555555555';
 const prefab=JSON.stringify([{__type__:'cc.Prefab',_name:'HallView'},{__type__:'cc.Node',_name:'bg'},{__type__:'cc.Sprite',_spriteFrame:{__uuid__:spriteId+'@f9941'}}]);
 write('assets/hall/HallView.prefab',prefab);write('assets/hall/HallView.prefab.meta',JSON.stringify({uuid:prefabId,ver:'1.1.50',userData:{}}));write('assets/script/HallView.ts','export class HallView {}');
 write('assets/other/Scene.scene',JSON.stringify([{__type__:'cc.SceneAsset'},{__type__:'cc.Sprite',_spriteFrame:{__uuid__:require('../dist/creator-tools').compressUuid(spriteId)}}]));
 write('temp/logs/project.log',['10-28-2026 20:00:00 - info: [调试预览] 启动','10-28-2026 20:00:01 - error: Compile error TS2322 in assets/script/HallView.ts','10-28-2026 20:00:02 - warn: 其他','10-28-2026 20:00:03 - error: import failed sprite.png'].join('\n')+'\n');
 const byUrl={'db://assets/hall/HallView.prefab':{uuid:prefabId,type:'cc.Prefab'},'db://assets/script/HallView.ts':{uuid:scriptId,type:'cc.Script'},'db://assets/hall':{uuid:dirId,type:'cc.Asset',isDirectory:true},['db://assets/sprite.png']:{uuid:spriteId,type:'cc.ImageAsset'}};
 const metas={[prefabId]:{uuid:prefabId,ver:'1.1.50',userData:{}}};
 const calls=[];
 const host={project,
  request:async(channel,message,...args)=>{calls.push([channel,message,...args]);
   const fileOf=url=>path.join(project,String(url).replace(/^db:\/\//,''));
   if(channel==='asset-db'&&message==='query-uuid'){const url=args[0].startsWith('db://')?args[0]:'db://'+path.relative(project,args[0]).split(path.sep).join('/');return byUrl[url]?.uuid??(fs.existsSync(fileOf(url))?'99999999-9999-9999-9999-999999999999':null);}
   if(channel==='asset-db'&&message==='query-asset-info'){const key=args[0];const entry=Object.entries(byUrl).find(([url,info])=>info.uuid===key||url===key);if(!entry)return null;const [url,info]=entry;return {uuid:info.uuid,url,file:fileOf(url),type:info.type,name:path.basename(url),isDirectory:info.isDirectory===true};}
   if(channel==='asset-db'&&message==='save-asset'){fs.writeFileSync(fileOf(args[0]),args[1]);return true;}
   if(channel==='asset-db'&&message==='create-asset'){fs.mkdirSync(path.dirname(fileOf(args[0])),{recursive:true});fs.writeFileSync(fileOf(args[0]),args[1]);byUrl[args[0]]={uuid:'77777777-7777-7777-7777-777777777777',type:'cc.JsonAsset'};return true;}
   if(channel==='asset-db'&&message==='delete-asset'){fs.rmSync(fileOf(args[0]));fs.rmSync(fileOf(args[0])+'.meta',{force:true});delete byUrl[args[0]];return true;}
   if(channel==='asset-db'&&message==='query-asset-meta')return metas[args[0]]??null;
   if(channel==='asset-db'&&message==='save-asset-meta'){metas[args[0]]=JSON.parse(args[1]);const entry=Object.entries(byUrl).find(([,info])=>info.uuid===args[0]);fs.writeFileSync(fileOf(entry[0])+'.meta',args[1]);return true;}
   if(channel==='asset-db'&&message==='query-asset-users'){if(over.users==='native')return [{uuid:prefabId,url:'db://assets/hall/HallView.prefab'}];throw Error('unknown message');}
   if(channel==='asset-db'&&['refresh-asset'].includes(message))return true;
   if(channel==='asset-db'&&message==='query-ready')return true;
   if(channel==='asset-db'&&['move-asset','copy-asset'].includes(message)){
    if(over.ignoreRelocate)return null;
    const [from,to]=args;fs.mkdirSync(path.dirname(fileOf(to)),{recursive:true});fs.copyFileSync(fileOf(from),fileOf(to));
    if(message==='move-asset'){fs.rmSync(fileOf(from));if(!over.oldMetaStays)fs.renameSync(fileOf(from)+'.meta',fileOf(to)+'.meta');else fs.copyFileSync(fileOf(from)+'.meta',fileOf(to)+'.meta');byUrl[to]=byUrl[from];delete byUrl[from];}
    else{byUrl[to]={uuid:over.copySameUuid?byUrl[from].uuid:'66666666-6666-6666-6666-666666666666',type:byUrl[from].type};if(!over.noMeta)fs.writeFileSync(fileOf(to)+'.meta',JSON.stringify({uuid:byUrl[to].uuid}));}
    return {url:to};}
   if(channel==='scene'&&message==='query-dirty')return over.dirty??false;
   if(channel==='scene'&&message==='multi-scene-query')return over.scenes??[];
   if(channel==='scene'&&message==='query-current-scene')return over.current??'';
   throw Error('unexpected '+channel+' '+message);},
  selectAsset(){},assertIdle:()=>{if(over.running)throw Error('Git 操作正在执行，请结束后再操作编辑器');},gitRunning:()=>!!over.running,profile:async()=>'browser',hasPanel:async()=>true,openDebugPreview:async()=>'',log:()=>({}),
  taskPaths:async id=>id==='task-1'?['assets/hall/HallView.prefab','assets/hall/HallView.prefab.meta','assets/script/HallView.ts','assets/script/HallView.ts.meta','assets/new/config.json','assets/new/config.json.meta',...(over.taskPaths??[])]:null};
 const sha=rel=>crypto.createHash('sha256').update(fs.readFileSync(path.join(project,rel))).digest('hex');
 return {tools:new CreatorTools(host,tools),host,byUrl,calls,project,sha,prefabId,spriteId,read:rel=>fs.readFileSync(path.join(project,rel),'utf8')};
}
test('asset writes are guarded by task scope, content hash and serialized-reference validation, then re-imported',async t=>{
 const f=diskFixture(t);
 const current=(await f.tools.call('creator_asset_query',{url:'db://assets/hall/HallView.prefab'})).sha256;assert.equal(current,f.sha('assets/hall/HallView.prefab'));
 const next=JSON.stringify([{__type__:'cc.Prefab',_name:'HallView'},{__type__:'cc.Sprite',_spriteFrame:{__uuid__:f.spriteId}}]);
 // taskId 可选：不带时不核对任务范围，其余保护照旧（这里先被 expectedSha256 拦下）。
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/hall/HallView.prefab',content:next}),/必须提供 expectedSha256/);
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/hall/HallView.prefab',content:next,taskId:'nope',expectedSha256:current}),/任务不存在/);
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/other/Scene.scene',content:next,taskId:'task-1',expectedSha256:current}),/不在任务范围内/);
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/hall/HallView.prefab',content:next,taskId:'task-1'}),/必须提供 expectedSha256/);
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/hall/HallView.prefab',content:next,taskId:'task-1',expectedSha256:'0'.repeat(64)}),/已被其他改动修改/);
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/hall/HallView.prefab',content:'{not json',taskId:'task-1',expectedSha256:current}),/不是合法 JSON/);
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/hall/HallView.prefab',content:'{"a":1}',taskId:'task-1',expectedSha256:current}),/序列化格式/);
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/hall/HallView.prefab',content:JSON.stringify([{__type__:'cc.Prefab'},{__type__:'cc.Sprite',_spriteFrame:{__uuid__:'12121212-1212-1212-1212-121212121212'}}]),taskId:'task-1',expectedSha256:current}),/引用的资源不存在（1 个）/);
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/hall/HallView.prefab',content:next,taskId:'task-1',expectedSha256:current,create:true}),/已存在/);
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/hall/HallView.prefab.meta',content:'{}',taskId:'task-1'}),/creator_asset_meta/);
 assert.equal(f.calls.some(c=>c[1]==='save-asset'),false,'nothing was written by the refused calls');
 const written=await f.tools.call('creator_asset_write',{url:'assets/hall/HallView.prefab',content:next,taskId:'task-1',expectedSha256:current});
 assert.equal(written.created,false);assert.equal(written.references,1);assert.equal(written.uuid,f.prefabId);assert.equal(f.read('assets/hall/HallView.prefab'),next);assert.equal(written.sha256,f.sha('assets/hall/HallView.prefab'));
 assert.ok(f.calls.some(c=>c[1]==='save-asset'&&c[2]==='db://assets/hall/HallView.prefab'),'relative paths are turned into db urls');
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/new/config.json',content:'{"a":1}',taskId:'task-1'}),/要新建请传 create:true/);
 fs.mkdirSync(path.join(f.project,'assets/new'),{recursive:true});const created=await f.tools.call('creator_asset_write',{url:'db://assets/new/config.json',content:'{"a":1}',taskId:'task-1',create:true});
 assert.equal(created.created,true);assert.equal(f.read('assets/new/config.json'),'{"a":1}');assert.ok(f.calls.some(c=>c[1]==='create-asset'));
 await assert.rejects(diskFixture(t,{running:true}).tools.call('creator_asset_write',{url:'db://assets/hall/HallView.prefab',content:next,taskId:'task-1',expectedSha256:current}),/Git 操作正在执行/);
});
test('asset delete and meta respect the task scope; users come from Creator or a bounded scan',async t=>{
 const f=diskFixture(t);
 await assert.rejects(f.tools.call('creator_asset_delete',{url:'db://assets/other/Scene.scene',taskId:'task-1',expectedSha256:'0'.repeat(64)}),/不在任务范围内/);
 await assert.rejects(f.tools.call('creator_asset_delete',{url:'db://assets/hall',taskId:'task-1',expectedSha256:'0'.repeat(64)}),/不在任务范围内|目录/);
 await assert.rejects(f.tools.call('creator_asset_delete',{url:'db://assets/script/HallView.ts',taskId:'task-1'}),/缺少参数：expectedSha256/);
 await assert.rejects(f.tools.call('creator_asset_delete',{url:'db://assets/script/HallView.ts',taskId:'task-1',expectedSha256:'0'.repeat(64)}),/已被其他改动修改/);
 const deleted=await f.tools.call('creator_asset_delete',{url:'db://assets/script/HallView.ts',taskId:'task-1',expectedSha256:f.sha('assets/script/HallView.ts')});assert.equal(deleted.deleted,true);assert.equal(fs.existsSync(path.join(f.project,'assets/script/HallView.ts')),false);
 const meta=await f.tools.call('creator_asset_meta',{url:'db://assets/hall/HallView.prefab'});assert.equal(meta.meta.ver,'1.1.50');
 await assert.rejects(f.tools.call('creator_asset_meta',{url:'db://assets/hall/HallView.prefab',meta:{uuid:f.prefabId,ver:'2'}}),/expectedSha256/);
 await assert.rejects(f.tools.call('creator_asset_meta',{url:'db://assets/hall/HallView.prefab',meta:{uuid:f.prefabId,ver:'2'},taskId:'task-1'}),/expectedSha256/);
 await assert.rejects(f.tools.call('creator_asset_meta',{url:'db://assets/hall/HallView.prefab',meta:{uuid:f.prefabId,ver:'2'},taskId:'task-1',expectedSha256:'0'.repeat(64)}),/已被其他改动修改/);
 assert.equal(meta.sha256,f.sha('assets/hall/HallView.prefab.meta'));
 const saved=await f.tools.call('creator_asset_meta',{url:'db://assets/hall/HallView.prefab',meta:{uuid:f.prefabId,ver:'2'},taskId:'task-1',expectedSha256:meta.sha256});assert.equal(saved.meta.ver,'2');assert.ok(f.calls.some(c=>c[1]==='save-asset-meta'&&c[2]===f.prefabId));
 const scanned=await f.tools.call('creator_asset_users',{uuid:f.spriteId});
 assert.equal(scanned.source,'scan');assert.deepEqual(scanned.users.map(u=>u.url).sort(),['db://assets/hall/HallView.prefab','db://assets/other/Scene.scene'],'full and compressed uuid spellings are both found');
 const native=await diskFixture(t,{users:'native'}).tools.call('creator_asset_users',{uuid:f.spriteId});assert.equal(native.source,'asset-db');assert.equal(native.total,1);
});
test('refresh accepts file paths and the project log is filtered by text or regex',async t=>{
 const f=diskFixture(t);
 await f.tools.call('creator_assets_refresh',{url:'assets/script/HallView.ts'});assert.deepEqual(f.calls.filter(c=>c[1]==='refresh-asset').at(-1).slice(0,3),['asset-db','refresh-asset','db://assets/script/HallView.ts']);
 await f.tools.call('creator_assets_refresh',{url:path.join(f.project,'assets/hall')});assert.deepEqual(f.calls.filter(c=>c[1]==='refresh-asset').at(-1).slice(0,3),['asset-db','refresh-asset','db://assets/hall']);
 await assert.rejects(f.tools.call('creator_assets_refresh',{url:'../outside'}),/只支持 assets 或 internal/);
 const errors=await f.tools.call('creator_project_log',{query:'error:'});assert.equal(errors.matching,2);assert.match(errors.entries[0].text,/TS2322/);assert.match(errors.entries[1].text,/import failed/);
 const re=await f.tools.call('creator_project_log',{query:'TS\\d{4}|import failed',regex:true,limit:1});assert.equal(re.matching,2);assert.equal(re.truncated,true);assert.match(re.entries[0].text,/import failed/,'the newest match is kept');
 await assert.rejects(f.tools.call('creator_project_log',{query:'(',regex:true}),/正则无效/);
 assert.equal((await f.tools.call('creator_project_log',{})).matching,4);
 await assert.rejects(fixture().tools.call('creator_project_log',{}),/没有找到 Creator 项目日志/);
});
test('screenshots land under the extension cache and extension reload is scheduled by the host',async()=>{
 const os=require('node:os');const project=fs.mkdtempSync(path.join(os.tmpdir(),'gd-shot-'));
 const calls=[];const png=Buffer.from('89504e470d0a1a0a','hex');
 const host={project,request:async()=>{throw Error('unused');},selectAsset(){},assertIdle:()=>{if(host.running)throw Error('Git 操作正在执行');},gitRunning:()=>false,profile:async()=>'browser',hasPanel:async()=>true,openDebugPreview:async()=>'',log:()=>({}),taskPaths:async()=>null,
  capture:async options=>{calls.push(['capture',options]);return {png,title:'Cocos Creator - DemoGame',bounds:{x:0,y:0,width:10,height:5},scale:1};},
  reloadExtension:async name=>{calls.push(['reload',name]);return {name,scheduled:true,delayMs:400};}};
 const t=new CreatorTools(host,tools);
 const shot=await t.call('creator_screenshot',{});
 assert.ok(shot.file.startsWith(path.join(project,'extensions','cocos-git-desk','.cache','captures')));assert.match(path.basename(shot.file),/^editor-.*\.png$/);assert.equal(fs.readFileSync(shot.file).toString('hex'),'89504e470d0a1a0a');assert.equal(shot.bytes,8);assert.deepEqual(calls[0],['capture',{panel:undefined}]);
 const panel=await t.call('creator_screenshot',{panel:'scene',fileName:'scene.png'});assert.equal(path.basename(panel.file),'scene.png');assert.equal(panel.panel,'scene');assert.deepEqual(calls[1],['capture',{panel:'scene'}]);
 await assert.rejects(t.call('creator_screenshot',{fileName:'../x.png'}),/文件名/);await assert.rejects(t.call('creator_screenshot',{fileName:'notes.txt'}),/文件名/);
 const reload=await t.call('creator_reload_extension',{});assert.deepEqual(calls[2],['reload','cocos-git-desk']);assert.equal(reload.scheduled,true);assert.match(reload.note,/MCP/);
 const other=await t.call('creator_reload_extension',{name:'example-helper'});assert.equal(other.name,'example-helper');assert.match(other.note,/example-helper/);
 host.running=true;await assert.rejects(t.call('creator_reload_extension',{}),/Git 操作正在执行/);
 const bare=new CreatorTools({...host,capture:undefined,reloadExtension:undefined},tools);await assert.rejects(bare.call('creator_screenshot',{}),/不支持截图/);await assert.rejects(bare.call('creator_reload_extension',{}),/不支持重载扩展/);
 fs.rmSync(project,{recursive:true,force:true});
});
test('creator_message forwards allowlisted queries with positional args and refuses everything else',async()=>{
 const f=fixture();
 const out=await f.tools.call('creator_message',{channel:'asset-db',message:'query-asset-info',args:[prefabId]});
 assert.equal(out.result.url,'db://assets/hall/HallView.prefab');assert.equal(out.truncated,false);assert.ok(f.calls.some(c=>c[0]==='asset-db'&&c[1]==='query-asset-info'&&c[2]===prefabId));
 assert.equal((await f.tools.call('creator_message',{channel:'scene',message:'query-dirty'})).result,false);
 await assert.rejects(f.tools.call('creator_message',{channel:'asset-db',message:'save-asset',args:['db://assets/x.json','{}']}),/不允许的消息.*creator_asset_write/);
 await assert.rejects(f.tools.call('creator_message',{channel:'scene',message:'set-property'}),/不允许的消息/);
 await assert.rejects(f.tools.call('creator_message',{channel:'program',message:'execute'}),/不支持的频道/);
 await assert.rejects(f.tools.call('creator_message',{channel:'asset-db',message:'query-uuid',args:[1,2,3,4,5,6,7,8,9]}),/最多 8 个/);
 assert.ok(!f.calls.some(c=>c[1]==='save-asset'||c[1]==='set-property'),'refused messages never reach Creator');
 // Opening and refreshing change what the editor holds; their own tools carry the checks that needs.
 for(const [message,tool] of [['open-asset','creator_asset_open'],['refresh-asset','creator_assets_refresh']])await assert.rejects(f.tools.call('creator_message',{channel:'asset-db',message,args:['db://assets']}),error=>{assert.equal(error.constructor.name,'RejectedBeforeWrite');assert.match(error.message,new RegExp('不是只读查询.*'+tool));return true;});
 assert.ok(!f.calls.some(c=>c[1]==='open-asset'||c[1]==='refresh-asset'));
 const big=fixture();big.tools.host.request=async()=>({blob:'x'.repeat(70*1024)});
 const cut=await big.tools.call('creator_message',{channel:'scene',message:'query-node-tree'});assert.equal(cut.truncated,true);assert.equal(cut.result,null);assert.ok(cut.resultText.length<=64*1024+1);
});
test('creator_meta_check normalizes paths and hands scope to the host', async () => {
 const calls=[];const base=fixture();const host={...base.tools.host,metaCheck:async options=>{calls.push(options);return {scope:options.scope,blockers:[],issues:[]};}};
 const t=new CreatorTools(host,tools);
 assert.deepEqual((await t.call('creator_meta_check',{})).scope,'worktree');assert.deepEqual(calls[0],{scope:'worktree'});
 await t.call('creator_meta_check',{scope:'index',paths:['db://assets/hall','/p/assets/x.png','assets/y.meta']});assert.deepEqual(calls[1],{scope:'index',paths:['assets/hall','assets/x.png','assets/y.meta']});
 await assert.rejects(t.call('creator_meta_check',{paths:['../outside']}),/项目内/);
 await assert.rejects(new CreatorTools({...base.tools.host,metaCheck:undefined},tools).call('creator_meta_check',{}),/不支持/);
});
test('creator_prefab_diff reads both versions through the host and labels references through asset-db', async () => {
 const base=fixture();const reads=[];
 const node=(name,parent,children,components,prefab)=>({__type__:'cc.Node',_name:name,_parent:parent,_children:children,_components:components,_prefab:prefab,_id:''});
 const left=[{__type__:'cc.Prefab',data:{__id__:1}},node('Root',null,[],[{__id__:2}],{__id__:3}),{__type__:'cc.Sprite',node:{__id__:1},_spriteFrame:{__uuid__:prefabId,__expectedType__:'cc.SpriteFrame'}},{__type__:'cc.PrefabInfo',root:{__id__:1},asset:{__uuid__:scriptId},fileId:'r'}];
 const right=JSON.parse(JSON.stringify(left));right[2]._spriteFrame={__uuid__:sceneId,__expectedType__:'cc.SpriteFrame'};
 const host={...base.tools.host,fileAt:async(name,revision)=>{reads.push([name,revision]);return JSON.stringify(revision==='HEAD'?left:right);}};
 const t=new CreatorTools(host,tools);
 const out=await t.call('creator_prefab_diff',{path:'db://assets/hall/HallView.prefab'});
 assert.deepEqual(reads,[['assets/hall/HallView.prefab','HEAD'],['assets/hall/HallView.prefab','worktree']]);
 assert.equal(out.properties.length,1);assert.equal(out.properties[0].component,'cc.Sprite');assert.equal(out.properties[0].before,'asset:hall/HallView.prefab');assert.equal(out.properties[0].after,'asset:main.scene');
 assert.deepEqual(out.assets.map(a=>[a.label,a.before,a.after]),[['hall/HallView.prefab',1,0],['main.scene',0,1]]);assert.match(out.summary,/属性改动 1/);
 await assert.rejects(t.call('creator_prefab_diff',{path:'assets/x.png'}),/只支持/);await assert.rejects(t.call('creator_prefab_diff',{path:'assets/a.prefab',left:'-x'}),/无效的版本/);
 const missing=new CreatorTools({...host,fileAt:async()=>null},tools);await assert.rejects(missing.call('creator_prefab_diff',{path:'assets/a.prefab'}),/两个版本都没有/);
});
test('creator_language_keys normalizes its options before handing them to Git Desk', async () => {
 const base=fixture();const calls=[];const t=new CreatorTools({...base.tools.host,languageKeys:async options=>{calls.push(options);return {keys:[]};}},tools);
 await t.call('creator_language_keys',{});assert.deepEqual(calls[0],{history:true,csv:false});
 await t.call('creator_language_keys',{keys:['lab_a'],paths:['db://assets/hall'],since:'origin/dev',history:false,csv:'all',limit:5});assert.deepEqual(calls[1],{keys:['lab_a'],paths:['assets/hall'],since:'origin/dev',history:false,csv:'all',limit:5});
 await t.call('creator_language_keys',{csv:'missing'});assert.equal(calls[2].csv,true);
 await assert.rejects(t.call('creator_language_keys',{since:'-bad'}),/无效的版本/);
 await assert.rejects(new CreatorTools({...base.tools.host,languageKeys:undefined},tools).call('creator_language_keys',{}),/不支持/);
});
test('creator_prefab_diff names a prefab instance after its asset and a mounted script after its class, without the file extension', async () => {
 const base=fixture();const {compressUuid}=require('../dist/creator-tools');
 const spinId='62584ab4-0bcf-4a59-a363-d8f8ee2717c3',islandsId='0f2c2a41-6d0e-4c2b-9a3b-1c3d5e7f9a01',spinType=compressUuid(spinId);
 const assets={[spinId]:{url:'db://assets/scripts/Spin.ts',name:'Spin.ts'},[islandsId]:{url:'db://assets/models/islands.prefab',name:'islands.prefab'}};
 const scene=speed=>[{__type__:'cc.SceneAsset',scene:{__id__:1}},{__type__:'cc.Scene',_name:'main',_parent:null,_children:[{__id__:2}],_components:[],_prefab:null,_id:'s'},
  {__type__:'cc.Node',_parent:{__id__:1},_children:[],_components:[],_prefab:{__id__:3},_id:''},{__type__:'cc.PrefabInfo',root:{__id__:2},asset:{__uuid__:islandsId},fileId:'root',instance:{__id__:4}},
  {__type__:'cc.PrefabInstance',propertyOverrides:[],mountedChildren:[],mountedComponents:[{__id__:5}]},{__type__:'cc.MountedComponentsInfo',targetInfo:{__id__:6},components:[{__id__:7}]},{__type__:'cc.TargetInfo',localID:['root']},
  {__type__:spinType,node:{__id__:2},_enabled:true,speed}];
 const host={...base.tools.host,fileAt:async(name,revision)=>JSON.stringify(scene(revision==='HEAD'?20:45)),
  request:async(target,method,uuid)=>target==='asset-db'&&method==='query-asset-info'?assets[uuid]??null:base.tools.host.request(target,method,uuid)};
 const out=await new CreatorTools(host,tools).call('creator_prefab_diff',{path:'assets/scene/main.scene'});
 assert.deepEqual(out.properties,[{node:'main/islands',component:'Spin',property:'speed',before:20,after:45}]);
});

test('asset writes refuse scenes and prefabs with unsaved edits in Creator',async t=>{
 const body=JSON.stringify([{__type__:'cc.Prefab',_name:'HallView'}]);
 const write=async over=>{const f=diskFixture(t,over);return f.tools.call('creator_asset_write',{url:'db://assets/hall/HallView.prefab',content:body,taskId:'task-1',expectedSha256:f.sha('assets/hall/HallView.prefab')});};
 await assert.rejects(write({scenes:[{uuid:prefabId,name:'HallView',dirty:true,type:'prefab'}]}),/未保存改动/);
 await assert.rejects(write({current:prefabId,dirty:true,scenes:[]}),/未保存改动/);
 await assert.rejects(write({scenes:[{uuid:prefabId,name:'HallView',dirty:false,type:'prefab'}]}),/creator_scene_close/,'an open tab would go stale, so it has to be closed first');
 assert.equal((await write({scenes:[{uuid:sceneId,name:'main',dirty:true,type:'scene'}]})).created,false,'unsaved edits elsewhere do not matter');
 // A scene cannot be closed, so the way on is the scene tools or another scene.
 const open=diskFixture(t,{taskPaths:['assets/other/Scene.scene'],scenes:[{uuid:'99999999-9999-9999-9999-999999999999',name:'Scene',dirty:false,type:'scene'}]});
 await assert.rejects(open.tools.call('creator_asset_write',{url:'db://assets/other/Scene.scene',content:JSON.stringify([{__type__:'cc.SceneAsset'}]),taskId:'task-1',expectedSha256:open.sha('assets/other/Scene.scene')}),error=>{assert.equal(error.constructor.name,'ConflictBeforeWrite');assert.match(error.message,/场景关不掉.*creator_scene_open/);assert.doesNotMatch(error.message,/creator_scene_close/);return true;});
 const unreadable=diskFixture(t,{scenes:[{uuid:prefabId}]});await assert.rejects(unreadable.tools.call('creator_asset_write',{url:'db://assets/hall/HallView.prefab',content:body,taskId:'task-1',expectedSha256:unreadable.sha('assets/hall/HallView.prefab')}),/无法确认/);
 const script=diskFixture(t,{dirty:true});const written=await script.tools.call('creator_asset_write',{url:'db://assets/script/HallView.ts',content:'export {}',taskId:'task-1',expectedSha256:script.sha('assets/script/HallView.ts')});assert.equal(written.created,false);assert.ok(!script.calls.some(c=>c[1]==='multi-scene-query'),'only scenes and prefabs ask the editor');
});
test('asset delete and meta refuse drafts; delete also refuses an open tab',async t=>{
 const open=diskFixture(t,{scenes:[{uuid:prefabId,name:'HallView',dirty:false,type:'prefab'}]});
 await assert.rejects(open.tools.call('creator_asset_delete',{url:'db://assets/hall/HallView.prefab',taskId:'task-1',expectedSha256:open.sha('assets/hall/HallView.prefab')}),/正在 Creator 里打开/);
 const draft=diskFixture(t,{scenes:[{uuid:prefabId,name:'HallView',dirty:true,type:'prefab'}]});
 const read=await draft.tools.call('creator_asset_meta',{url:'db://assets/hall/HallView.prefab'});
 await assert.rejects(draft.tools.call('creator_asset_meta',{url:'db://assets/hall/HallView.prefab',meta:{uuid:prefabId},taskId:'task-1',expectedSha256:read.sha256}),/未保存改动/);
});
test('a scene file cannot be written while Creator hides its state behind prefab mode',async t=>{
 const f=diskFixture(t,{taskPaths:['assets/other/Scene.scene'],scenes:[{uuid:prefabId,name:'HallView',dirty:false,type:'prefab'}]});
 const body=JSON.stringify([{__type__:'cc.SceneAsset'}]);
 const expectedSha256=f.sha('assets/other/Scene.scene');
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/other/Scene.scene',content:body,taskId:'task-1',expectedSha256}),/退出 Prefab 编辑/);
});
test('asset move keeps the uuid, stays inside the task and never overwrites',async t=>{
 const scope=['assets/hall/HallView.prefab.meta','assets/moved/Hall.prefab','assets/moved/Hall.prefab.meta'];
 const make=over=>{const f=diskFixture(t,{taskPaths:scope,...over});fs.mkdirSync(path.join(f.project,'assets/moved'),{recursive:true});return f;};
 const request={source:'db://assets/hall/HallView.prefab',target:'db://assets/moved/Hall.prefab',taskId:'task-1'};
 const f=make();const out=await f.tools.call('creator_asset_move',request);
 assert.equal(out.moved,true);assert.equal(out.uuid,prefabId);assert.equal(out.source,request.source);assert.equal(out.target,request.target);assert.equal(fs.existsSync(path.join(f.project,'assets/moved/Hall.prefab')),true);assert.match(out.note,/resources\.load/);
 assert.deepEqual(f.calls.find(c=>c[1]==='move-asset').slice(2),[request.source,request.target,{overwrite:false,rename:false}]);
 const reject=async(args,pattern,over)=>{const g=make(over);await assert.rejects(g.tools.call('creator_asset_move',{...request,...args}),error=>{assert.match(error.message,pattern);assert.match(error.constructor.name,/BeforeWrite$/);return true;});assert.ok(!g.calls.some(c=>c[1]==='move-asset'));};
 await reject({taskId:'task-9'},/任务不存在/);
 await reject({},/不在任务范围内：assets\/moved\/Hall\.prefab\.meta/,{taskPaths:['assets/hall/HallView.prefab.meta','assets/moved/Hall.prefab']});
 await reject({source:'db://assets/hall',target:'db://assets/moved/hall',},/不在任务范围内|目录/);
 await reject({target:'db://assets/moved/Hall.png'},/扩展名/);
 await reject({target:'db://assets/script/HallView.ts',source:'db://assets/script/HallView.ts'},/不在任务范围内|已存在/,{taskPaths:['assets/script/HallView.ts.meta']});
 await reject({target:'db://assets/none/Hall.prefab'},/不在任务范围内|目标目录/,{taskPaths:[...scope,'assets/none/Hall.prefab','assets/none/Hall.prefab.meta']});
 await reject({target:'db://assets/moved/Hall.prefab.meta'},/\.meta/);
 await reject({source:'db://internal/x.prefab'},/只支持 assets/);
 await reject({},/未保存改动/,{scenes:[{uuid:prefabId,name:'HallView',dirty:true,type:'prefab'}]});
 await reject({},/正在 Creator 里打开/,{scenes:[{uuid:prefabId,name:'HallView',dirty:false,type:'prefab'}]});
 await reject({},/Git 操作正在执行/,{running:true});
 await assert.rejects(make({ignoreRelocate:true}).tools.call('creator_asset_move',request),error=>{assert.match(error.message,/结果和预期不符/);assert.equal(error.constructor.name,'Error');return true;});
});
test('asset copy needs only the target in the task and refuses LFS pointers',async t=>{
 const scope=['assets/hall/Copy.prefab','assets/hall/Copy.prefab.meta'];
 const request={source:'db://assets/hall/HallView.prefab',target:'db://assets/hall/Copy.prefab',taskId:'task-1'};
 const f=diskFixture(t,{taskPaths:scope,scenes:[{uuid:prefabId,name:'HallView',dirty:false,type:'prefab'}]});
 const out=await f.tools.call('creator_asset_copy',request);
 assert.equal(out.copied,true);assert.notEqual(out.uuid,prefabId);assert.equal(fs.existsSync(path.join(f.project,'assets/hall/HallView.prefab')),true,'the source stays');assert.equal(out.sha256,f.sha('assets/hall/Copy.prefab'));
 const pointer=diskFixture(t,{taskPaths:scope});fs.writeFileSync(path.join(pointer.project,'assets/hall/HallView.prefab'),'version https://git-lfs.github.com/spec/v1\noid sha256:'+'0'.repeat(64)+'\nsize 1\n');
 await assert.rejects(pointer.tools.call('creator_asset_copy',request),/LFS 指针/);assert.ok(!pointer.calls.some(c=>c[1]==='copy-asset'));
 await assert.rejects(diskFixture(t,{taskPaths:scope,scenes:[{uuid:prefabId,name:'HallView',dirty:true,type:'prefab'}]}).tools.call('creator_asset_copy',request),/未保存改动/);
 await assert.rejects(diskFixture(t,{taskPaths:scope,ignoreRelocate:true}).tools.call('creator_asset_copy',request),/结果和预期不符/);
 await assert.rejects(diskFixture(t,{taskPaths:scope,copySameUuid:true}).tools.call('creator_asset_copy',request),/结果和预期不符/);
});
test('creator_message opens the two new read-only queries and classifies refusals',async()=>{
 const {messageAllowlist}=require('../dist/creator-tools');
 assert.ok(messageAllowlist['asset-db'].includes('query-asset-dependencies'));assert.ok(messageAllowlist.scene.includes('query-nodes-miss-assets'));
 await assert.rejects(fixture().tools.call('creator_message',{channel:'scene',message:'set-parent'}),error=>{assert.equal(error.constructor.name,'RejectedBeforeWrite');return true;});
 await assert.rejects(fixture().tools.call('creator_asset_query',{uuid:'11111111-1111-1111-1111-111111111199'}),error=>{assert.equal(error.constructor.name,'RejectedBeforeWrite');return true;});
});
test('folders and outside files come in through the asset database, inside the task',async t=>{
 const os=require('node:os');
 const outside=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'gd-import-')),'slice.png');fs.writeFileSync(outside,'png-bytes');t.after(()=>fs.rmSync(path.dirname(outside),{recursive:true,force:true}));
 const scope=['assets/hall/new.meta','assets/hall/slice.png','assets/hall/slice.png.meta'];
 const fake=(f,over={})=>{const base=f.host.request;f.host.request=async(channel,message,...args)=>{
   if(channel==='asset-db'&&message==='create-asset'&&args[1]===null){f.calls.push([channel,message,...args]);if(over.noMkdir)return null;fs.mkdirSync(path.join(f.project,args[0].slice(5)));f.byUrl[args[0]]={uuid:'88888888-8888-8888-8888-888888888888',type:'cc.Asset',isDirectory:true};return {url:args[0]};}
   if(channel==='asset-db'&&message==='import-asset'){f.calls.push([channel,message,...args]);if(over.noImport)return null;fs.copyFileSync(args[0],path.join(f.project,args[1].slice(5)));f.byUrl[args[1]]={uuid:'99999999-1111-1111-1111-999999999999',type:'cc.ImageAsset'};fs.writeFileSync(path.join(f.project,args[1].slice(5))+'.meta',JSON.stringify({uuid:'99999999-1111-1111-1111-999999999999'}));return {url:args[1]};}
   return base(channel,message,...args);};return f;};
 const f=fake(diskFixture(t,{taskPaths:scope}));
 const made=await f.tools.call('creator_asset_mkdir',{url:'db://assets/hall/new',taskId:'task-1'});assert.equal(made.created,true);assert.equal(fs.statSync(path.join(f.project,'assets/hall/new')).isDirectory(),true);
 assert.deepEqual(f.calls.find(c=>c[1]==='create-asset').slice(2),['db://assets/hall/new',null]);
 await assert.rejects(f.tools.call('creator_asset_mkdir',{url:'db://assets/hall/new',taskId:'task-1'}),/已存在/);
 await assert.rejects(f.tools.call('creator_asset_mkdir',{url:'db://assets/hall/other',taskId:'task-1'}),/不在任务范围内/);
 await assert.rejects(fake(diskFixture(t,{taskPaths:['assets/a/b.meta']})).tools.call('creator_asset_mkdir',{url:'db://assets/a/b',taskId:'task-1'}),/目标目录不存在/);
 await assert.rejects(fake(diskFixture(t,{taskPaths:scope}),{noMkdir:true}).tools.call('creator_asset_mkdir',{url:'db://assets/hall/new',taskId:'task-1'}),/没有创建目录/);
 const request={source:outside,target:'db://assets/hall/slice.png',taskId:'task-1'};
 const imported=await f.tools.call('creator_asset_import',request);assert.equal(imported.sha256,require('node:crypto').createHash('sha256').update('png-bytes').digest('hex'));
 assert.deepEqual(f.calls.find(c=>c[1]==='import-asset').slice(2),[outside,request.target,{overwrite:false,rename:false}]);
 await assert.rejects(f.tools.call('creator_asset_import',request),/已存在/);
 await assert.rejects(f.tools.call('creator_asset_import',{...request,source:'slice.png'}),/绝对路径/);
 await assert.rejects(f.tools.call('creator_asset_import',{...request,source:outside+'.none'}),/不是普通文件/);
 await assert.rejects(f.tools.call('creator_asset_import',{...request,target:'db://assets/hall/slice.jpg'}),/扩展名/);
 await assert.rejects(fake(diskFixture(t,{taskPaths:scope}),{noImport:true}).tools.call('creator_asset_import',request),/结果和预期不符/);
});
test('re-import is held to the rules of a write',async t=>{
 const f=diskFixture(t);const url='db://assets/hall/HallView.prefab';
 for(const args of [{reimport:true},{url:'db://assets',reimport:true},{url:'db://assets/',reimport:true},{url:'db://assets/.',reimport:true}])await assert.rejects(f.tools.call('creator_assets_refresh',args),/单个资源|只支持 assets/);
 // 不带 taskId 不核对范围，草稿等保护照旧；下面带了不在范围内的目录仍按范围拒绝（宿主没有提供自动扩展时）。
 await assert.rejects(f.tools.call('creator_assets_refresh',{url:'db://assets/hall',reimport:true,taskId:'task-1'}),/不在任务范围内/);
 await assert.rejects(diskFixture(t,{taskPaths:['assets/hall.meta']}).tools.call('creator_assets_refresh',{url:'db://assets/hall',reimport:true,taskId:'task-1'}),/不支持目录/);
 await assert.rejects(diskFixture(t,{scenes:[{uuid:prefabId,name:'HallView',dirty:true,type:'prefab'}]}).tools.call('creator_assets_refresh',{url,reimport:true,taskId:'task-1'}),/未保存改动/);
 const base=f.host.request;f.host.request=async(channel,message,...args)=>message==='reimport-asset'?(f.calls.push([channel,message,...args]),true):base(channel,message,...args);
 const out=await f.tools.call('creator_assets_refresh',{url,reimport:true,taskId:'task-1'});assert.equal(out.reimported,true);assert.deepEqual(f.calls.find(c=>c[1]==='reimport-asset').slice(2),[url]);
 const warned=await diskFixture(t,{scenes:[{uuid:prefabId,name:'HallView',dirty:true,type:'prefab'}]}).tools.call('creator_assets_refresh',{});assert.match(warned.warning,/HallView/,'a plain refresh still runs, but says so');
});
test('paths are checked segment by segment',async t=>{
 const f=diskFixture(t);
 for(const url of ['db://assets/../x.png','db://assets/./x.png','db://assets//x.png','db://other/x.png'])await assert.rejects(f.tools.call('creator_asset_query',{url}).then(()=>f.tools.call('creator_asset_delete',{url,taskId:'task-1',expectedSha256:'0'.repeat(64)})),/只支持|资源库中没有/,url);
 await assert.rejects(diskFixture(t,{taskPaths:['assets/hall/new.meta']}).tools.call('creator_asset_mkdir',{url:'db://assets/none/new/',taskId:'task-1'}),/不在任务范围内：assets\/none\/new\.meta/,'a trailing slash is the same folder');
});
test('targets are checked on disk too, and case-only renames and outside folders are refused',async t=>{
 const scope=['assets/hall/Other.prefab','assets/hall/Other.prefab.meta','assets/hall/hallview.prefab','assets/hall/hallview.prefab.meta'];
 const request={source:'db://assets/hall/HallView.prefab',target:'db://assets/hall/Other.prefab',taskId:'task-1'};
 const orphan=diskFixture(t,{taskPaths:scope});fs.writeFileSync(path.join(orphan.project,'assets/hall/Other.prefab.meta'),'{}');
 await assert.rejects(orphan.tools.call('creator_asset_move',request),/已在磁盘上/);
 const unimported=diskFixture(t,{taskPaths:scope});fs.writeFileSync(path.join(unimported.project,'assets/hall/Other.prefab.png'),'');
 await assert.rejects(diskFixture(t,{taskPaths:scope}).tools.call('creator_asset_move',{...request,target:'db://assets/hall/hallview.prefab'}),/只改大小写/);
 const outside=diskFixture(t,{taskPaths:['assets/link/x.prefab','assets/link/x.prefab.meta']});const elsewhere=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'gd-out-'));t.after(()=>fs.rmSync(elsewhere,{recursive:true,force:true}));fs.symlinkSync(elsewhere,path.join(outside.project,'assets/link'));
 await assert.rejects(outside.tools.call('creator_asset_move',{...request,target:'db://assets/link/x.prefab'}),/项目外/);
 const half=diskFixture(t,{taskPaths:scope,oldMetaStays:true});fs.mkdirSync(path.join(half.project,'assets/moved'),{recursive:true});
 await assert.rejects(half.tools.call('creator_asset_move',request),/结果和预期不符/,'the old .meta stayed behind');
 await assert.rejects(diskFixture(t,{taskPaths:scope,noMeta:true}).tools.call('creator_asset_copy',request),/结果和预期不符/,'the copy has no .meta of its own');
});
test('.meta saves check the .meta path, and a stale read says so',async t=>{
 const only=diskFixture(t,{taskPaths:[]});const read=await only.tools.call('creator_asset_meta',{url:'db://assets/script/HallView.ts'}).catch(()=>null);
 const f=diskFixture(t);const meta=await f.tools.call('creator_asset_meta',{url:'db://assets/hall/HallView.prefab'});
 const narrow=diskFixture(t);narrow.host.taskPaths=async()=>['assets/hall/HallView.prefab'];
 await assert.rejects(narrow.tools.call('creator_asset_meta',{url:'db://assets/hall/HallView.prefab',meta:{uuid:prefabId},taskId:'task-1',expectedSha256:meta.sha256}),/不在任务范围内：assets\/hall\/HallView\.prefab\.meta/);
 const exact=diskFixture(t);exact.host.taskPaths=async()=>['assets/hall/HallView.prefab.meta'];
 assert.equal((await exact.tools.call('creator_asset_meta',{url:'db://assets/hall/HallView.prefab',meta:{uuid:prefabId},taskId:'task-1',expectedSha256:meta.sha256})).saved,true);
 const stale=diskFixture(t);fs.writeFileSync(path.join(stale.project,'assets/hall/HallView.prefab.meta'),JSON.stringify({uuid:prefabId,userData:{changed:true}}));
 const metaPath='assets/hall/HallView.prefab.meta', url='db://assets/hall/HallView.prefab';
 const staleRead=await stale.tools.call('creator_asset_meta',{url});
 assert.equal(staleRead.stale,true);assert.equal(staleRead.sha256,null);assert.equal(staleRead.diskSha256,stale.sha(metaPath));
 await assert.rejects(stale.tools.call('creator_asset_meta',{url,meta:staleRead.meta,taskId:'task-1',expectedSha256:staleRead.diskSha256}),error=>error.constructor.name==='ConflictBeforeWrite');
 assert.ok(!stale.calls.some(call=>call[1]==='save-asset-meta'));assert.equal(stale.sha(metaPath),staleRead.diskSha256);
 assert.ok(read===null||read);
});
test('results Creator did not deliver are not reported as done, and a conflict hides nothing to copy',async t=>{
 const asset='db://assets/script/HallView.ts';
 const silent=diskFixture(t);const base=silent.host.request;silent.host.request=async(channel,message,...args)=>message==='save-asset'?null:base(channel,message,...args);
 await assert.rejects(silent.tools.call('creator_asset_write',{url:asset,content:'export {};',taskId:'task-1',expectedSha256:silent.sha('assets/script/HallView.ts')}),/没有写入/);
 const ignored=diskFixture(t);const pass=ignored.host.request;ignored.host.request=async(channel,message,...args)=>message==='save-asset'?true:pass(channel,message,...args);
 await assert.rejects(ignored.tools.call('creator_asset_write',{url:asset,content:'export {};',taskId:'task-1',expectedSha256:ignored.sha('assets/script/HallView.ts')}),/没有写入/,'the file did not change');
 const rewritten=diskFixture(t);const through=rewritten.host.request;rewritten.host.request=async(channel,message,...args)=>message==='save-asset'?(fs.writeFileSync(path.join(rewritten.project,'assets/script/HallView.ts'),'formatted'),true):through(channel,message,...args);
 assert.equal((await rewritten.tools.call('creator_asset_write',{url:asset,content:'export {};',taskId:'task-1',expectedSha256:rewritten.sha('assets/script/HallView.ts')})).rewrittenOnImport,true);
 const keep=diskFixture(t);const on=keep.host.request;keep.host.request=async(channel,message,...args)=>message==='delete-asset'?true:on(channel,message,...args);
 await assert.rejects(keep.tools.call('creator_asset_delete',{url:asset,taskId:'task-1',expectedSha256:keep.sha('assets/script/HallView.ts')}),/没有删干净/);
 const conflict=diskFixture(t);await assert.rejects(conflict.tools.call('creator_asset_delete',{url:asset,taskId:'task-1',expectedSha256:'0'.repeat(64)}),error=>{assert.equal(error.constructor.name,'ConflictBeforeWrite');assert.doesNotMatch(error.message,/[a-f0-9]{64}/,'the current hash is not handed over for a blind retry');return true;});
 const big=diskFixture(t);fs.writeFileSync(path.join(big.project,'assets/script/HallView.ts'),Buffer.alloc(33*1024*1024));assert.match((await big.tools.call('creator_asset_query',{url:asset})).sha256,/^[a-f0-9]{64}$/,'large files hash too');
});
test('imports refuse what would bring trouble along',async t=>{
 const os=require('node:os');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gd-source-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=(name,content='x')=>{const full=path.join(dir,name);fs.writeFileSync(full,content);return full;};
 const scope=['assets/hall/a.png','assets/hall/a.png.meta','assets/hall/a.prefab','assets/hall/a.prefab.meta'];
 const call=(source,target='db://assets/hall/a.png')=>diskFixture(t,{taskPaths:scope}).tools.call('creator_asset_import',{source,target,taskId:'task-1'});
 const withMeta=file('a.png');file('a.png.meta','{}');await assert.rejects(call(withMeta),/旁边有 \.meta/);
 await assert.rejects(call(file('b.png','version https://git-lfs.github.com/spec/v1\n')),/LFS 指针/);
 await assert.rejects(call(file('c.prefab','{}'),'db://assets/hall/a.prefab'),/creator_asset_write/);
 const big=path.join(dir,'big.png');fs.writeFileSync(big,Buffer.alloc(17*1024*1024));await assert.rejects(call(big),/超过 16 MB/);
 const inside=diskFixture(t,{taskPaths:scope});fs.writeFileSync(path.join(inside.project,'inside.png'),'x');await assert.rejects(inside.tools.call('creator_asset_import',{source:path.join(inside.project,'inside.png'),target:'db://assets/hall/a.png',taskId:'task-1'}),/已在项目内/);
});
test('imports only take files from the allowed folders, never hidden ones or arbitrary places',async t=>{
 const os=require('node:os');const {importSourceRoots,IMPORT_ROOTS_ENV}=require('../dist/creator-tools');
 const scope=['assets/hall/a.png','assets/hall/a.png.meta'];
 const call=source=>diskFixture(t,{taskPaths:scope}).tools.call('creator_asset_import',{source,target:'db://assets/hall/a.png',taskId:'task-1'});
 // 不在任何允许目录下：本仓库自己的测试工作目录（不在系统临时目录、下载/桌面/文档/图片或调试输出下）。
 const elsewhere=path.resolve(__dirname,'../.test-work','import-source-'+process.pid);fs.mkdirSync(elsewhere,{recursive:true});t.after(()=>fs.rmSync(elsewhere,{recursive:true,force:true}));
 const stray=path.join(elsewhere,'a.png');fs.writeFileSync(stray,'x');
 const previous=process.env[IMPORT_ROOTS_ENV];t.after(()=>{if(previous===undefined)delete process.env[IMPORT_ROOTS_ENV];else process.env[IMPORT_ROOTS_ENV]=previous;});
 delete process.env[IMPORT_ROOTS_ENV];
 await assert.rejects(call(stray),error=>{assert.match(error.message,/不在允许导入的目录里/);assert.match(error.message,new RegExp(IMPORT_ROOTS_ENV));return true;});
 // 隐藏目录里的文件即使在允许目录下也不收（例如 ~/Downloads/.ssh 或临时目录里的 .config）。
 const hidden=fs.mkdtempSync(path.join(os.tmpdir(),'gd-hidden-'));t.after(()=>fs.rmSync(hidden,{recursive:true,force:true}));
 fs.mkdirSync(path.join(hidden,'.secret'));fs.writeFileSync(path.join(hidden,'.secret','a.png'),'x');
 await assert.rejects(call(path.join(hidden,'.secret','a.png')),/不在允许导入的目录里/);
 // 本人用环境变量加上的目录可以导入；相对路径的条目被忽略。
 process.env[IMPORT_ROOTS_ENV]=['relative/dir',elsewhere].join(path.delimiter);
 assert.ok(importSourceRoots().includes(elsewhere));assert.ok(!importSourceRoots().includes('relative/dir'));
 const f=diskFixture(t,{taskPaths:scope});const base=f.host.request;
 f.host.request=async(channel,message,...args)=>{if(channel==='asset-db'&&message==='import-asset')throw new Error('reached import');return base(channel,message,...args);};
 await assert.rejects(f.tools.call('creator_asset_import',{source:stray,target:'db://assets/hall/a.png',taskId:'task-1'}),/reached import/);
 const home=importSourceRoots({},'/home/someone');for(const name of ['Downloads','Desktop','Documents','Pictures'])assert.ok(home.includes(path.join('/home/someone',name)));assert.ok(!home.includes('/home/someone'));
});
test('failures of read-only tools and of arguments say nothing changed',async t=>{
 const named=async promise=>assert.rejects(promise,error=>{assert.equal(error.constructor.name,'RejectedBeforeWrite',error.message);return true;});
 await named(fixture().tools.call('creator_asset_open',{url:'db://assets/none.png'}));
 await named(fixture().tools.call('creator_asset_open',{url:'db://assets/hall'}));
 await named(fixture().tools.call('creator_asset_reveal',{url:'db://assets/none.png'}));
 await named(fixture().tools.call('creator_message',{channel:'scene',message:'query-node-tree'}));
 await named(fixture().tools.call('creator_screenshot',{fileName:'../x.png'}));
});
test('key order alone does not make a .meta look stale',async t=>{
 const f=diskFixture(t);const base=f.host.request;f.host.request=async(channel,message,...args)=>message==='query-asset-meta'?{uuid:prefabId,userData:{a:1,b:2}}:base(channel,message,...args);
 fs.writeFileSync(path.join(f.project,'assets/hall/HallView.prefab.meta'),JSON.stringify({uuid:prefabId,userData:{b:2,a:1}}));
 assert.equal((await f.tools.call('creator_asset_meta',{url:'db://assets/hall/HallView.prefab'})).stale,undefined);
});
test('creator_environment_diagnose reports the effective review policy, scope-review limits and both check rules without changing them', async () => {
 const base=fixture();
 const withPolicy=new CreatorTools({...base.tools.host,reviewPolicy:async()=>({mode:'tiered',required:false,source:'project',setting:'reviewPolicy',settingsFile:'/p/extensions/cocos-git-desk/.cache/agent-settings.json'})},tools);
 const review=(await withPolicy.call('creator_environment_diagnose',{})).taskReview;
 assert.deepEqual(review.policy,{available:true,mode:'tiered',required:false,source:'project',setting:'reviewPolicy',settingsFile:'/p/extensions/cocos-git-desk/.cache/agent-settings.json'});
 assert.equal(review.scopeReviewTtlMs,24*60*60*1000);assert.equal(review.scopeReviewPatchBytes,2*1024*1024);
 assert.deepEqual(Object.keys(review.checks).sort(),['effect','protectTaskContent','scopeReview']);
 assert.match(review.checks.protectTaskContent,/与范围检查同一条规则/);assert.match(review.checks.scopeReview,/warn.*tiered.*strict/);
 // 设置损坏时只报告读不到，诊断本身照常返回。
 const broken=new CreatorTools({...base.tools.host,reviewPolicy:async()=>{throw Error('requireHumanReview 须为布尔值。');}},tools);
 assert.deepEqual((await broken.call('creator_environment_diagnose',{})).taskReview.policy,{available:false,reason:'requireHumanReview 须为布尔值。'});
 assert.equal((await base.tools.call('creator_environment_diagnose',{})).taskReview.policy.available,false);
});

test('a write whose target is outside the given task extends the task and says so; without a task nothing is extended',async t=>{
 const extended=[];
 const f=diskFixture(t);
 f.host.extendTask=async(id,paths)=>{extended.push({id,paths});return paths;};
 fs.mkdirSync(path.join(f.project,'assets/extra'),{recursive:true});
 const created=await f.tools.call('creator_asset_write',{url:'db://assets/extra/new.json',content:'{"a":1}',taskId:'task-1',create:true});
 assert.deepEqual(extended,[{id:'task-1',paths:['assets/extra/new.json','assets/extra/new.json.meta']}]);
 assert.deepEqual(created.taskScopeExtended.added,['assets/extra/new.json','assets/extra/new.json.meta']);assert.equal(created.taskScopeExtended.taskId,'task-1');assert.match(created.taskScopeExtended.note,/自动加入任务/);
 // 已在范围内：不扩展，回复也不带说明。
 const inside=await f.tools.call('creator_asset_write',{url:'db://assets/script/HallView.ts',content:'export {}',taskId:'task-1',expectedSha256:f.sha('assets/script/HallView.ts')});
 assert.equal(inside.taskScopeExtended,undefined);assert.equal(extended.length,1);
 // 不带 taskId：不核对、不扩展；不存在的任务照旧拒绝。
 const free=await f.tools.call('creator_asset_write',{url:'db://assets/extra/other.json',content:'{"b":1}',create:true});
 assert.equal(free.taskScopeExtended,undefined);assert.equal(extended.length,1);
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/extra/third.json',content:'{}',taskId:'task-9',create:true}),/任务不存在/);
 // 磁盘哈希保护不因自动扩展放松。
 await assert.rejects(f.tools.call('creator_asset_write',{url:'db://assets/extra/new.json',content:'{"a":2}',taskId:'task-1',expectedSha256:'0'.repeat(64)}),/已被其他改动修改/);
});
