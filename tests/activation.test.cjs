const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm'),{createRequire}=require('node:module'),{EventEmitter}=require('node:events');
// main.js runs with __dirname inside a temporary extension root, so the reopen marker never lands in the real .cache.
function extensionRoot(t){const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'gd-activation-')));fs.mkdirSync(path.join(root,'dist'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
function projectDir(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gd-project-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
test('load starts once, repeated open does not duplicate services, unload closes MCP, reload restarts',async t=>{
 const root=extensionRoot(t);
 const filename=path.resolve(__dirname,'../dist/main.js'),req=createRequire(filename),counts={desk:0,bridge:0,closed:0},exports={};
 class Desk{constructor(){counts.desk++;}task(){return undefined;}}
 class Contexts{constructor(){this.worktrees={ready:Promise.resolve()};}running(){return false;}handle(){} }
 vm.runInNewContext(fs.readFileSync(filename,'utf8'),{exports,__dirname:path.join(root,'dist'),console,setTimeout,clearTimeout,require:Object.assign(n=>n==='./git'?{GitDesk:Desk}:n==='./contexts'?{WorkspaceContexts:Contexts}:n==='./mcp-bridge'?{startMcpBridge:async()=>{counts.bridge++;return {close:async()=>counts.closed++};}}:req(n),{cache:req.cache}),Editor:{Project:{path:'/fixture'},Message:{addBroadcastListener(){},removeBroadcastListener(){},},Panel:{has:async()=>true,open:async()=>true,close:async()=>{}}}});
 exports.load();await Promise.resolve();await Promise.resolve();assert.deepEqual(counts,{desk:1,bridge:1,closed:0});
 await exports.methods.open();await exports.methods.open();await Promise.resolve();assert.equal(counts.desk,1);assert.equal(counts.bridge,1);
 await exports.unload();assert.equal(counts.closed,1);assert.equal((await exports.methods.snapshot()).ok,false);
 exports.load();await Promise.resolve();await Promise.resolve();assert.equal(counts.desk,2);assert.equal(counts.bridge,2);await exports.unload();assert.equal(counts.closed,2);
});
test('saves and closes in Creator reach the scene tools through the broadcasts Creator really sends',async t=>{
 const root=extensionRoot(t),filename=path.resolve(__dirname,'../dist/main.js'),req=createRequire(filename),exports={},added=new Map(),removed=[],seen=[];let tool;
 fs.symlinkSync(path.resolve(__dirname,'../static'),path.join(root,'static'));
 class Contexts{constructor(){this.worktrees={ready:Promise.resolve()};}running(){return false;}handle(){}}
 class Tools{async call(){return {};}async assetChanged(uuid){seen.push(['change',uuid]);}async sceneClosed(){seen.push(['close']);}}
 vm.runInNewContext(fs.readFileSync(filename,'utf8'),{exports,__dirname:path.join(root,'dist'),console,setTimeout,clearTimeout,
  require:Object.assign(n=>n==='./git'?{GitDesk:class{task(){return undefined;}}}:n==='./contexts'?{WorkspaceContexts:Contexts}:n==='./mcp-bridge'?{startMcpBridge:async(_cache,_project,_handle,call)=>{tool=call;return {close:async()=>{}};}}:n==='./creator-tools'?{...req(n),CreatorTools:Tools}:req(n),{cache:req.cache}),
  Editor:{Project:{path:'/fixture'},Message:{addBroadcastListener(name,fn){added.set(name,fn);},removeBroadcastListener(name){removed.push(name);}},Panel:{has:async()=>true,open:async()=>true,close:async()=>{}}}});
 exports.load();await new Promise(resolve=>setImmediate(resolve));
 // Creator 3.8.8 sends no scene:save for a save; the asset database announces the changed file instead.
 assert.ok(added.has('asset-db:asset-change')&&added.has('scene:close'));assert.equal(added.has('scene:save'),false);
 await tool('creator_editor_state',{});
 added.get('asset-db:asset-change')('uuid-1');added.get('asset-db:asset-change')({not:'a uuid'});added.get('scene:close')();
 assert.deepEqual(seen,[['change','uuid-1'],['close']]);
 await exports.unload();assert.ok(removed.includes('asset-db:asset-change')&&removed.includes('scene:close'));
});
test('unload closes an open debug preview and leaves a marker; the next load reopens it once, a stale marker or a quit does not',async t=>{
 const root=extensionRoot(t),project=projectDir(t),marker=path.join(root,'.cache','debug-preview-reopen-'+require('../dist/config').projectId(project)),filename=path.resolve(__dirname,'../dist/main.js'),req=createRequire(filename),exports={},calls=[],timers=[],app=new EventEmitter(),editor=new EventEmitter(),panel=new EventEmitter();
 editor.getTitle=()=>'Cocos Creator - demo';panel.getTitle=()=>'Debug Preview';let tool;
 fs.symlinkSync(path.resolve(__dirname,'../static'),path.join(root,'static'));
 const open=new Set(['scene','hierarchy','inspector','cocos-git-desk.default','cocos-git-desk.debug-preview']);
 vm.runInNewContext(fs.readFileSync(filename,'utf8'),{exports,__dirname:path.join(root,'dist'),console,setTimeout:(fn,ms)=>timers.push({fn,ms}),clearTimeout:id=>{if(timers[id-1])timers[id-1].fn=null;},
  require:Object.assign(n=>n==='./git'?{GitDesk:class{task(){return undefined;}}}:n==='./contexts'?{WorkspaceContexts:class{constructor(){this.worktrees={ready:Promise.resolve()};}running(){return false;}}}:n==='./mcp-bridge'?{startMcpBridge:async(_cache,_project,_handle,call)=>{tool=call;return {close:async()=>{calls.push(['mcp-close']);}};}}:n==='electron'?{app,BrowserWindow:{getAllWindows:()=>[panel,editor]}}:req(n),{cache:req.cache}),
  Editor:{Project:{path:project},Message:{addBroadcastListener(){},removeBroadcastListener(){},request:async(...args)=>{if(args[0]==='scene')return null;if(args[0]==='preview')return undefined;calls.push(args);return true;}},Panel:{has:async name=>open.has(name),open:async()=>true,focus:async name=>{calls.push(['focus',name]);return true;},close:async name=>{calls.push(['close',name]);open.delete(name);},openBeside:async(anchor,name)=>{calls.push(['beside',anchor,name]);open.add(name);return true;}}}});
 // Startup asks Creator for its preview URL; those requests are not part of what this test checks.
 // Timers fire in order; the 2 s marker recheck and the 500 ms reopen are both one-shot.
 const runTimers=async()=>{for(const timer of timers.splice(0))timer.fn?.();await new Promise(resolve=>setImmediate(resolve));};
 const pending=()=>timers.filter(timer=>timer.fn);
 exports.load();assert.equal(app.listenerCount('before-quit'),1);assert.equal(editor.listenerCount('close'),1,'the editor window, found by its title');assert.equal(panel.listenerCount('close'),0);
 assert.deepEqual(pending().map(timer=>timer.ms),[2000],'without a marker only the late-marker recheck waits');
 await exports.unload();assert.deepEqual(calls,[['mcp-close'],['close','cocos-git-desk.debug-preview']],'the MCP port is released before the tab closes');
 assert.equal(app.listenerCount('before-quit'),0);assert.equal(editor.listenerCount('close'),0);
 assert.ok(Date.now()-Number(fs.readFileSync(marker,'utf8'))<5000,'the marker records when the tab was closed');
 calls.length=0;timers.length=0;exports.load();assert.equal(fs.existsSync(marker),false,'load consumes the marker');assert.deepEqual(pending().map(timer=>timer.ms),[500]);
 await runTimers();assert.deepEqual(calls,[['beside','cocos-git-desk.default','cocos-git-desk.debug-preview']],'the tab comes back beside Git Desk');
 assert.deepEqual(pending().map(timer=>timer.ms),[1500],'then the runtime panels are docked once more');calls.length=0;await runTimers();
 assert.deepEqual(calls,[['beside','hierarchy','cocos-git-desk.runtime-hierarchy'],['beside','inspector','cocos-git-desk.runtime-properties']],'after the closed tab\'s late restore request');
 exports.load();assert.deepEqual(pending().map(timer=>timer.ms),[2000],'only once');await exports.unload();
 calls.length=0;timers.length=0;fs.writeFileSync(marker,String(Date.now()-3*60*1000));exports.load();assert.equal(fs.existsSync(marker),false);assert.deepEqual(pending().map(timer=>timer.ms),[2000],'a stale marker is dropped');
 // A load that ran before the old unload finished writing its marker picks it up on the recheck.
 fs.writeFileSync(marker,String(Date.now()));await runTimers();assert.equal(fs.existsSync(marker),false);assert.deepEqual(pending().map(timer=>timer.ms),[500]);
 await runTimers();assert.deepEqual(calls,[['beside','cocos-git-desk.default','cocos-git-desk.debug-preview']]);await runTimers();assert.equal(timers.length,0,'the recheck looks only once');
 await exports.unload();fs.rmSync(marker,{force:true});
 calls.length=0;timers.length=0;fs.writeFileSync(marker,String(Date.now()));exports.load();assert.equal(pending().length,1);await exports.unload();await runTimers();assert.equal(calls.some(c=>c[0]==='beside'),false,'an unload cancels a pending reopen');
 open.add('cocos-git-desk.debug-preview');fs.rmSync(marker,{force:true});exports.load();calls.length=0;
 app.emit('before-quit');await exports.unload();assert.deepEqual(calls,[['mcp-close']],'a quit leaves the tab to Creator\'s layout');assert.equal(fs.existsSync(marker),false);
 exports.load();calls.length=0;editor.emit('close');await exports.unload();assert.equal(calls.some(c=>c[0]==='close'),false,'closing the editor window counts as quitting');assert.equal(fs.existsSync(marker),false);
 exports.load();calls.length=0;panel.emit('close');await exports.unload();assert.equal(calls.some(c=>c[0]==='close'),true,'closing another window does not');fs.rmSync(marker,{force:true});
 open.add('cocos-git-desk.debug-preview');exports.load();calls.length=0;timers.length=0;editor.emit('close');
 // creator_reload_extension marks its own reload, which reopens the tab even after the editor window started closing.
 await new Promise(resolve=>setImmediate(resolve));await tool('creator_reload_extension',{name:'cocos-git-desk'});
 const reload=timers.find(timer=>timer.ms===400);reload.fn();assert.deepEqual(calls.at(-1),['extension','reload',root]);
 await exports.unload();assert.ok(calls.some(c=>c[0]==='close'));assert.ok(fs.existsSync(marker),'a requested reload reopens');
 timers.length=0;exports.load();assert.deepEqual(pending().map(timer=>timer.ms),[500]);await exports.unload();
});
test('the reopen marker belongs to one project, and a failed self-reload does not turn a later quit into a reload',async t=>{
 const root=extensionRoot(t),filename=path.resolve(__dirname,'../dist/main.js'),req=createRequire(filename),{projectId}=require('../dist/config');
 const timers=[],app=new EventEmitter(),editor=new EventEmitter();editor.getTitle=()=>'Cocos Creator - demo';fs.symlinkSync(path.resolve(__dirname,'../static'),path.join(root,'static'));
 const make=project=>{const exports={},calls=[],open=new Set(['scene','cocos-git-desk.default','cocos-git-desk.debug-preview']);let tool,reload=async()=>true;
  vm.runInNewContext(fs.readFileSync(filename,'utf8'),{exports,__dirname:path.join(root,'dist'),console,setTimeout:(fn,ms)=>timers.push({fn,ms}),clearTimeout:id=>{if(timers[id-1])timers[id-1].fn=null;},
   require:Object.assign(n=>n==='./git'?{GitDesk:class{task(){return undefined;}}}:n==='./contexts'?{WorkspaceContexts:class{constructor(){this.worktrees={ready:Promise.resolve()};}running(){return false;}}}:n==='./mcp-bridge'?{startMcpBridge:async(_c,_p,_h,call)=>{tool=call;return {close:async()=>{}};}}:n==='electron'?{app,BrowserWindow:{getAllWindows:()=>[editor]}}:req(n),{cache:req.cache}),
   Editor:{Project:{path:project},Message:{addBroadcastListener(){},removeBroadcastListener(){},request:async(...args)=>{if(args[0]==='scene')return null;if(args[0]==='preview')return undefined;calls.push(args);return args[1]==='reload'?reload():true;}},Panel:{has:async name=>open.has(name),open:async()=>true,focus:async()=>true,close:async name=>{calls.push(['close',name]);open.delete(name);},openBeside:async(a,name)=>{calls.push(['beside',a,name]);open.add(name);return true;}}}});
  return {exports,calls,open,tool:()=>tool,failReload:()=>{reload=async()=>{throw Error('reload refused');};}};};
 const pa=projectDir(t),pb=projectDir(t),pc=projectDir(t),a=make(pa),b=make(pb),markerA=path.join(root,'.cache','debug-preview-reopen-'+projectId(pa));
 a.exports.load();await a.exports.unload();assert.ok(fs.existsSync(markerA),'project A leaves its own marker');
 timers.length=0;b.exports.load();assert.ok(fs.existsSync(markerA),'project B does not consume it');for(const timer of timers.splice(0))timer.fn?.();await new Promise(resolve=>setImmediate(resolve));for(const timer of timers.splice(0))timer.fn?.();await new Promise(resolve=>setImmediate(resolve));assert.ok(fs.existsSync(markerA),'not even on the late recheck');
 assert.equal(b.calls.some(c=>c[0]==='beside'),false,'and does not open a preview it never had');await b.exports.unload();fs.rmSync(markerA,{force:true});
 const c=make(pc),markerC=path.join(root,'.cache','debug-preview-reopen-'+projectId(pc));c.failReload();c.exports.load();await new Promise(resolve=>setImmediate(resolve));
 timers.length=0;await c.tool()('creator_reload_extension',{name:'cocos-git-desk'});timers.find(timer=>timer.ms===400).fn();await new Promise(resolve=>setImmediate(resolve));
 app.emit('before-quit');c.calls.length=0;await c.exports.unload();
 assert.equal(c.calls.some(call=>call[0]==='close'),false,'a reload that never happened does not count as a self-reload at quit');assert.equal(fs.existsSync(markerC),false);
});

function unloadFixture(t,{task,contexts}){
 const root=extensionRoot(t),filename=path.resolve(__dirname,'../dist/main.js'),req=createRequire(filename),exports={},warnings=[],requests=[],notices=[],state={host:undefined,interrupted:[]};let closed=0;
 class Desk{constructor(_p,_c,host){state.host=host;}task(){return task();}reportInterrupted(text){state.interrupted.push(text);}}
 class Contexts{constructor(){this.worktrees={ready:Promise.resolve()};}running(){return !!contexts?.();}displayTask(){return contexts?.()||null;}externallyBusy(){return false;}handle(){} }
 const logger={log(){},info(){},debug(){},error(){},warn:(...a)=>warnings.push(a.join(' '))};
 const answers={'query-ready':true,'query-dirty':false,'multi-scene-query':[],pause:true};
 vm.runInNewContext(fs.readFileSync(filename,'utf8'),{exports,__dirname:path.join(root,'dist'),console:logger,setTimeout,clearTimeout,require:Object.assign(n=>n==='./git'?{GitDesk:Desk}:n==='./contexts'?{WorkspaceContexts:Contexts}:n==='./mcp-bridge'?{startMcpBridge:async()=>{state.bridges=(state.bridges||0)+1;return {close:async()=>closed++};}}:req(n),{cache:req.cache}),
  Editor:{Project:{path:'/fixture'},Task:{addNotice:o=>notices.push(o)},Panel:{has:async()=>false,close:async()=>true},Message:{addBroadcastListener(){},removeBroadcastListener(){},request:async(channel,message)=>{requests.push(channel+':'+message);return answers[message];},addBroadcastListener(){},removeBroadcastListener(){}}}});
 return {root,exports,warnings,requests,notices,state,closed:()=>closed,record:path.join(root,'.cache','unload-interrupted.json')};
}
const settle=async()=>{await Promise.resolve();await Promise.resolve();};
test('unload stops waiting for read-only work after the short limit, says so in a notice and leaves a record the next load reports',async t=>{
 const f=unloadFixture(t,{task:()=>undefined,contexts:()=>({status:'running',remoteOnly:true,title:'获取',startedAt:'x'})});
 f.exports.unloadWait.ms=300;f.exports.unloadWait.writeMs=5000;f.exports.load();await settle();
 const started=Date.now();await f.exports.unload();const took=Date.now()-started;
 assert.equal(f.closed(),1);assert.ok(took>=250&&took<3000,'a remote-only isolated task gets the read-only limit ('+took+' ms)');
 assert.ok(f.warnings.some(w=>/卸载等待 \d+ 秒后仍在进行/.test(w)&&/隔离工作区任务/.test(w)),'the stuck work is named: '+f.warnings.join(' | '));
 assert.equal(f.notices.at(-1).title,'Git Desk');assert.equal(f.notices.at(-1).type,'warn');
 assert.deepEqual(JSON.parse(fs.readFileSync(f.record,'utf8')).busy,['隔离工作区任务']);
 f.exports.load();await settle();
 assert.equal(fs.existsSync(f.record),false,'the record is read once');
 assert.match(f.state.interrupted[0],/上次卸载 Git Desk 时.*隔离工作区任务.*请先刷新并核对 Git 状态/);
 assert.match(f.notices.at(-1).message,/上次卸载 Git Desk 时/);
 await f.exports.unload();
});
test('a running Git write gets its own longer bound; past it asset-db stays paused for the old task to resume',async t=>{
 let running=true;const task=()=>running?{status:'running',title:'同步后推送当前分支',startedAt:'2026-10-31T00:00:00Z'}:{status:'success'};
 let f=unloadFixture(t,{task});
 f.exports.unloadWait.ms=100;f.exports.unloadWait.writeMs=2000;f.exports.load();await settle();
 setTimeout(()=>{running=false;},500);
 let started=Date.now();await f.exports.unload();let took=Date.now()-started;
 assert.ok(took>=450&&took<1900,'waited past the read-only limit until the write finished ('+took+' ms)');
 assert.equal(f.warnings.some(w=>/卸载等待/.test(w)),false);assert.equal(fs.existsSync(f.record),false);
 running=true;f=unloadFixture(t,{task});
 f.exports.unloadWait.ms=100;f.exports.unloadWait.writeMs=400;f.exports.load();await settle();
 await f.state.host.beforeWorktreeChange();assert.ok(f.requests.includes('asset-db:pause'));
 started=Date.now();await f.exports.unload();took=Date.now()-started;
 assert.ok(took>=350&&took<1900,'the write bound still ends the wait ('+took+' ms)');
 assert.equal(f.requests.includes('asset-db:resume'),false,'no import while reset or checkout may still be writing');
 assert.ok(f.warnings.some(w=>/Git 任务/.test(w)&&/资源导入保持暂停/.test(w)),f.warnings.join(' | '));
 assert.equal(JSON.parse(fs.readFileSync(f.record,'utf8')).task.title,'同步后推送当前分支');
 // The orphaned task's own afterWorktreeChange resumes imports when it ends.
 await f.state.host.afterWorktreeChange();assert.ok(f.requests.includes('asset-db:resume'));
 // The bound is per command, so the old task can outlast it: the reloaded module refuses writes until that task ends.
 assert.match(f.warnings.find(w=>/卸载等待/.test(w)),/结束前插件会拒绝新的 Git 写操作/);
 f.exports.load();await settle();
 assert.throws(()=>f.state.host.assertAvailable(),/上次卸载时未结束的 Git 操作（同步后推送当前分支.*仍在后台进行/);
 await assert.rejects(f.state.host.beforeWorktreeChange(),/仍在后台进行/);
 running=false;f.state.host.assertAvailable();
 await f.exports.unload();
});
test('a syncPush preview probe counts as a busy remote check',async t=>{
 const f=unloadFixture(t,{task:()=>undefined});f.exports.load();await settle();
 f.state.host.remoteProbe(true);
 assert.equal((await f.exports.methods.checkRemote('.')).data.state,'busy');
 f.exports.unloadWait.ms=200;const pending=f.exports.unload();setTimeout(()=>f.state.host.remoteProbe(false),100);await pending;
 assert.equal(f.warnings.some(w=>/卸载等待/.test(w)),false,'unload waited for the probe');
});
test('command-line build instance does not start services or publish MCP',async t=>{
 const filename=path.resolve(__dirname,'../dist/main.js'),req=createRequire(filename),counts={desk:0,bridge:0},exports={};
 class Desk{constructor(){counts.desk++;}task(){return undefined;}}
 class Contexts{constructor(){this.worktrees={ready:Promise.resolve()};}running(){return false;}}
 vm.runInNewContext(fs.readFileSync(filename,'utf8'),{exports,__dirname:path.join(extensionRoot(t),'dist'),console,setTimeout,clearTimeout,process:{argv:['CocosCreator','--project','/fixture','--build','configPath=x.json']},require:Object.assign(n=>n==='./git'?{GitDesk:Desk}:n==='./contexts'?{WorkspaceContexts:Contexts}:n==='./mcp-bridge'?{startMcpBridge:async()=>{counts.bridge++;return {close:async()=>{}};}}:req(n),{cache:req.cache}),Editor:{Project:{path:'/fixture'},Message:{addBroadcastListener(){},removeBroadcastListener(){},},Panel:{has:async()=>true,open:async()=>true,close:async()=>{}}}});
 exports.load();await Promise.resolve();await Promise.resolve();assert.deepEqual(counts,{desk:0,bridge:0});
 await exports.unload();
});
test('opening Git Desk while unload waits on busy work does not start a bridge that is never closed',async t=>{
 let running=true;const f=unloadFixture(t,{task:()=>running?{status:'running',title:'推送',startedAt:'x'}:{status:'success'}});
 f.exports.unloadWait.ms=100;f.exports.unloadWait.writeMs=2000;f.exports.load();await settle();await settle();assert.equal(f.state.bridges,1);
 const unloading=f.exports.unload();await new Promise(r=>setTimeout(r,50));
 await f.exports.methods.open().catch(()=>{});await settle();await settle();
 running=false;await unloading;
 assert.equal(f.state.bridges,1,'no second bridge during unload');assert.equal(f.closed(),1);
 f.exports.load();await settle();await settle();assert.equal(f.state.bridges,2,'a later load starts again');await f.exports.unload();
});
