const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {SceneTools,sceneToolNames}=require('../dist/scene-tools');
const {CreatorTools}=require('../dist/creator-tools');
const tools=require('../dist/config').toolCatalogue();
const sceneId='44444444-4444-4444-4444-444444444444',prefabId='11111111-1111-1111-1111-111111111111',root='aaaa',child='bbbb';
function dump(value,type,extra={}){return {value,type,...extra};}
function fixture(over={}){
 const calls=[];let dirty=over.dirty??false,current=over.current??sceneId,made=0;
 const byUuid={[sceneId]:{uuid:sceneId,url:'db://assets/main.scene'},[prefabId]:{uuid:prefabId,url:'db://assets/hall/HallView.prefab'},'55555555-5555-5555-5555-555555555555':{uuid:'55555555-5555-5555-5555-555555555555',url:'db://assets/a.png'}};
 const tree={uuid:root,name:'Canvas',active:true,type:'cc.Node',children:[{uuid:child,name:'Label',active:false,type:'cc.Node',prefab:{uuid:'p'},children:[{uuid:'cccc',name:'Deep',children:[]}]},{uuid:'dddd',name:'Bg',prefab:{state:0,assetUuid:''},children:[]}]};
 const find=(uuid,node=tree,parent=null)=>{if(node.uuid===uuid)return {node,parent};for(const item of node.children??[]){const hit=find(uuid,item,node);if(hit)return hit;}return null;};
 const node={name:dump('Label','String'),active:dump(false,'Boolean'),position:dump({x:1,y:2,z:0},'cc.Vec3'),parent:dump({uuid:root},'cc.Node'),children:[],
  __type__:'cc.Node',__prefab__:{uuid:'p',fileId:'f'},__comps__:[{type:'cc.Label',value:{uuid:dump('comp-1','String'),enabled:dump(true,'Boolean'),string:dump('x'.repeat(600),'String'),color:dump({r:1,g:2,b:3,a:255},'cc.Color'),font:dump({uuid:'55555555-5555-5555-5555-555555555555'},'cc.Font',{readonly:false}),nested:{deep:{deeper:{deepest:{too:1}}}}}}]};
 const wrapped=value=>value&&typeof value==='object'&&'value' in value&&'type' in value;
 const setAt=(path,value)=>{let at=node;const keys=path.split('.'),last=keys.pop();for(const key of keys){if(wrapped(at))at=at.value;at=at?.[key];}if(wrapped(at))at=at.value;if(!at||!(last in at))return;if(wrapped(at[last]))at[last].value=value;else at[last]=value;};
 const host={request:async(channel,message,...args)=>{calls.push([channel,message,...args]);
   if(over.fail===message)throw Error('scene refused '+message);
   if(channel==='scene'&&message==='query-current-scene')return current;
   if(channel==='scene'&&message==='query-dirty')return dirty;
   if(channel==='scene'&&message==='query-node-tree')return args[0]?(find(args[0])?.node??tree.children[0]):tree;
   if(channel==='scene'&&message==='query-node')return args[0]===child?node:args[0]==='wrapper'?{__type__:'cc.Node',name:dump('should_hide_in_hierarchy','String'),__comps__:[]}:null;
   if(channel==='scene'&&message==='begin-recording')return over.noRecording?null:'record-1';
   // Creator 3.8.8: ending a recording answers null and marks the scene unsaved even when nothing changed; cancelling leaves it.
   if(channel==='scene'&&message==='end-recording'){if(!over.neverDirty)dirty=true;return null;}
   if(channel==='scene'&&message==='cancel-recording')return null;
   if(channel==='scene'&&message==='create-node'){if(over.noCreate)return null;const uuid='new-'+(++made);(find(over.wrongParent??args[0].parent)?.node??tree).children.push({uuid,name:args[0].name??'Inst',type:'cc.Node',prefab:args[0].assetUuid&&!over.notInstance?{assetUuid:args[0].assetUuid}:null,children:[]});return over.createArray?[uuid]:uuid;}
   if(channel==='scene'&&message==='remove-node'){if(over.keepNode){if(over.keepNode==='dirty')dirty=true;}else{const hit=find(args[0].uuid);hit.parent.children.splice(hit.parent.children.indexOf(hit.node),1);}return undefined;}
   if(channel==='scene'&&message==='create-component'){if(!over.noComponent)node.__comps__.push({type:args[0].component,value:{uuid:dump('comp-new','String')}});return undefined;}
   if(channel==='scene'&&message==='remove-array-element'){if(over.refuseRemove)return false;if(!over.keepComponent)node.__comps__.splice(args[0].index,1);return over.falseOnSuccess?false:true;}
   // Creator answers true for a path the target does not have; only a node that is gone answers false.
   if(channel==='scene'&&message==='set-property'){if(over.refuseProperty)return false;if(!over.ignoreProperty)setAt(args[0].path,over.clampTo??args[0].dump.value);if(over.sideEffect)node.active.value=!node.active.value;return true;}
   if(channel==='scene'&&message==='save-scene'){if(!over.cancelSave)dirty=false;return true;}
   if(channel==='scene'&&message==='open-scene'){if(!over.refuseOpen)current=args[0];return true;}
   // Only prefab editing closes, back to the scene under it; a scene answers false and stays.
   if(channel==='scene'&&message==='close-scene'){if(current!==prefabId)return false;if(!over.refuseClose)current=sceneId;return true;}
   if(channel==='scene'&&message==='multi-scene-query')return over.tabs??[{uuid:current,name:'tab',dirty,type:current===prefabId?'prefab':'scene'}];
   if(channel==='asset-db'&&message==='query-asset-info')return byUuid[args[0]]||null;
   if(channel==='asset-db'&&message==='query-uuid')return Object.values(byUuid).find(a=>a.url===args[0])?.uuid??null;
   throw Error('unexpected '+channel+' '+message);},
  assertIdle:()=>{if(over.running)throw Error('Git 操作正在执行');},
  taskPaths:async id=>id==='task-1'?['assets/main.scene','assets/main.scene.meta']:id==='task-2'?['assets/other.scene']:id==='task-3'?['assets/hall/HallView.prefab']:null};
 return {tools:new SceneTools(host,tools,over.disk),calls,tree,node,set dirty(value){dirty=value;}};
}
test('the catalog carries every scene tool and CreatorTools delegates them',async()=>{
 for(const name of sceneToolNames)assert.ok(tools.some(t=>t.name===name),name+' is in the catalog');
 const creator=new CreatorTools({request:async(c,m)=>{if(m==='query-node-tree')return {uuid:'r',name:'Canvas',children:[]};if(m==='query-current-scene')return '';throw Error(m);},assertIdle:()=>{},taskPaths:async()=>null},tools);
 const out=await creator.call('creator_scene_tree',{});assert.equal(out.nodes[0].name,'Canvas');assert.equal(out.scene,null);
});
test('scene tree flattens with paths, depth and limit and reports truncation',async()=>{
 const f=fixture();
 const all=await f.tools.call('creator_scene_tree',{});
 assert.deepEqual(all.nodes.map(n=>n.path),['Canvas','Canvas/Label','Canvas/Label/Deep','Canvas/Bg']);assert.equal(all.nodes[1].active,false);assert.equal(all.nodes[1].prefab,true);assert.equal(all.nodes[1].prefabAsset,'p');assert.equal(all.nodes[3].prefab,false,'an empty prefab block is not an instance');assert.equal(all.nodes[0].prefab,false);assert.equal(all.nodes[0].childCount,2);assert.equal(all.truncated,false);assert.equal(all.scene.url,'db://assets/main.scene');
 const shallow=await f.tools.call('creator_scene_tree',{depth:1});assert.equal(shallow.nodes.length,3);assert.equal(shallow.truncated,true);
 const limited=await f.tools.call('creator_scene_tree',{limit:2});assert.equal(limited.nodes.length,2);assert.equal(limited.truncated,true);
 const sub=await f.tools.call('creator_scene_tree',{uuid:child});assert.equal(sub.nodes[0].name,'Label');assert.ok(f.calls.some(c=>c[1]==='query-node-tree'&&c[2]===child));
});
test('node inspect unwraps dumps, trims long values and exposes component property paths',async()=>{
 const f=fixture();
 const out=await f.tools.call('creator_node_inspect',{uuid:child});
 assert.equal(out.node.name,'Label');assert.equal(out.node.__type__,'cc.Node');assert.equal(out.node.active,false);assert.deepEqual(out.node.position,{x:1,y:2,z:0});assert.equal(out.node.parent,undefined);assert.deepEqual(out.prefab,{uuid:'p',fileId:'f'});
 assert.equal(out.components.length,1);const comp=out.components[0];assert.equal(comp.type,'cc.Label');assert.equal(comp.uuid,'comp-1');assert.equal(comp.enabled,true);assert.equal(comp.pathPrefix,'__comps__.0.');
 assert.equal(comp.properties.string.length,501);assert.deepEqual(comp.properties.font,{uuid:'55555555-5555-5555-5555-555555555555'});assert.equal(comp.properties.nested.deep.deeper.deepest,'[对象]');
 await assert.rejects(f.tools.call('creator_node_inspect',{uuid:'nope'}),/节点不存在/);
});
test('writes check the task when one is given, record an undo step and never save by themselves',async()=>{
 // 不带 taskId：不核对任务范围，照常写入；其余保护不变。
 const free=fixture();const made=await free.tools.call('creator_node_create',{parent:root,name:'X'});assert.equal(made.created,'new-1');assert.equal(made.taskScopeExtended,undefined);
 const f=fixture();
 await assert.rejects(f.tools.call('creator_node_create',{parent:root,name:'X',taskId:'task-9'}),/任务不存在/);
 await assert.rejects(f.tools.call('creator_node_create',{parent:root,name:'X',taskId:'task-2'}),/不在任务范围内/);
 const created=await f.tools.call('creator_node_create',{parent:root,name:'X',taskId:'task-1'});
 assert.equal(created.created,'new-1');assert.equal(created.dirty,true);assert.match(created.note,/creator_scene_save/);
 const order=f.calls.filter(c=>c[0]==='scene').map(c=>c[1]);assert.deepEqual(order.filter(m=>['begin-recording','create-node','end-recording'].includes(m)),['begin-recording','create-node','end-recording']);assert.ok(!order.includes('snapshot'));assert.deepEqual(f.calls.find(c=>c[1]==='begin-recording').slice(2),[[root],{auto:false}]);assert.deepEqual(f.calls.find(c=>c[1]==='create-node')[2],{parent:root,name:'X'});
 assert.ok(!f.calls.some(c=>c[1]==='save-scene'));
 const set=await f.tools.call('creator_property_set',{uuid:child,path:'__comps__.0.string',value:'hi',type:'String',taskId:'task-1'});
 assert.deepEqual(f.calls.find(c=>c[1]==='set-property')[2],{uuid:child,path:'__comps__.0.string',dump:{value:'hi',type:'String'}});assert.equal(set.result,true);
 await f.tools.call('creator_component_add',{uuid:child,component:'cc.Sprite',taskId:'task-1'});assert.deepEqual(f.calls.find(c=>c[1]==='create-component')[2],{uuid:child,component:'cc.Sprite'});
 const gone=await f.tools.call('creator_component_remove',{uuid:child,component:'comp-1',taskId:'task-1'});assert.deepEqual(f.calls.find(c=>c[1]==='remove-array-element')[2],{uuid:child,path:'__comps__',index:0});assert.equal(gone.removed,true);assert.ok(!f.calls.some(c=>c[1]==='remove-component'));
 const removed=await f.tools.call('creator_node_remove',{uuid:'dddd',taskId:'task-1'});assert.equal(removed.removed,'dddd');assert.equal(removed.parent,root);
 const busy=fixture({running:true});await assert.rejects(busy.tools.call('creator_node_remove',{uuid:'dddd',taskId:'task-1'}),/Git 操作正在执行/);
 const noScene=fixture({current:''});await assert.rejects(noScene.tools.call('creator_node_remove',{uuid:'dddd',taskId:'task-1'}),/没有打开的场景/);
});
test('prefab instantiation resolves the prefab by url or uuid and refuses other assets',async()=>{
 const f=fixture({createArray:true});
 const out=await f.tools.call('creator_prefab_instantiate',{parent:root,prefab:'db://assets/hall/HallView.prefab',name:'Hall',taskId:'task-1'});
 assert.equal(out.created,'new-1');assert.equal(out.prefab,'db://assets/hall/HallView.prefab');assert.deepEqual(f.calls.find(c=>c[1]==='create-node')[2],{parent:root,assetUuid:prefabId,type:'cc.Prefab',name:'Hall'},'without the type Creator unpacks the prefab into plain nodes');
 await f.tools.call('creator_prefab_instantiate',{parent:root,prefab:prefabId,taskId:'task-1'});
 await assert.rejects(f.tools.call('creator_prefab_instantiate',{parent:root,prefab:'55555555-5555-5555-5555-555555555555',taskId:'task-1'}),/不是 Prefab/);
 await assert.rejects(f.tools.call('creator_prefab_instantiate',{parent:root,prefab:'db://assets/missing.prefab',taskId:'task-1'}),/找不到 Prefab/);
});
test('in a scene a UI prefab goes under a Canvas, and elsewhere it is refused before anything happens',async()=>{
 const ui=JSON.stringify([{data:{__id__:1}},{_components:[{__id__:2}]},{__type__:'cc.UITransform'}]),bare=JSON.stringify([{data:{__id__:1}},{_components:[]}]),own=JSON.stringify([{data:{__id__:1}},{_components:[{__id__:2},{__id__:3}]},{__type__:'cc.UITransform'},{__type__:'cc.Canvas'}]);
 const disk=text=>({hash:async()=>'sha',mtime:async()=>null,exists:async()=>false,read:async()=>text});
 const call=(f,parent,taskId='task-1')=>f.tools.call('creator_prefab_instantiate',{parent,prefab:prefabId,taskId});
 const none=fixture({disk:disk(ui)});
 await assert.rejects(call(none,child),error=>{assert.equal(error.constructor.name,'RejectedBeforeWrite');assert.match(error.message,/还没有 Canvas/);return true;});assert.ok(!none.calls.some(c=>c[1]==='create-node'||c[1]==='begin-recording'),'nothing was started');
 const other=fixture({disk:disk(ui)});other.tree.children[1].components=[{type:'cc.UITransform'},{type:'cc.Canvas'}];
 await assert.rejects(call(other,child),/把 parent 换成 Canvas Bg（dddd）/);
 const under=fixture({disk:disk(ui)});under.tree.components=[{type:'cc.Canvas'}];assert.equal((await call(under,'cccc')).parent,'cccc');assert.equal((await call(under,root)).parent,root);
 assert.equal((await call(fixture({disk:disk(bare)}),child)).parent,child,'no UITransform on the root, no rule');
 assert.equal((await call(fixture({disk:disk(own)}),child)).parent,child,'it brings its own Canvas');
 assert.equal((await call(fixture({disk:disk('not json')}),child)).parent,child,'an unreadable file leaves it to Creator');
 await assert.rejects(call(fixture({disk:disk('not json'),wrongParent:'dddd'}),child),error=>{assert.equal(error.constructor.name,'Error');assert.match(error.message,/不在指定的父节点下/);return true;},'an instance Creator put somewhere else is never reported as placed');
 assert.equal((await call(fixture({disk:disk(ui),current:prefabId}),child,'task-3')).parent,child,'a prefab being edited has no such rule');
});
test('opening stays away from unsaved edits and does not reload what is already open',async()=>{
 const draft=fixture({dirty:true});
 await assert.rejects(draft.tools.call('creator_scene_open',{uuid:prefabId}),error=>{assert.equal(error.constructor.name,'ConflictBeforeWrite');assert.match(error.message,/未保存改动.*未切换/);return true;});assert.ok(!draft.calls.some(c=>c[1]==='open-scene'));
 const same=await draft.tools.call('creator_scene_open',{url:'db://assets/main.scene'});assert.equal(same.opened,true);assert.equal(same.alreadyOpen,true);assert.match(same.note,/没有重新加载/);assert.ok(!draft.calls.some(c=>c[1]==='open-scene'),'the open one is left as it is');
});
test('save reports clean scenes, cancelled saves and the meta reminder',async()=>{
 const clean=fixture();assert.equal((await clean.tools.call('creator_scene_save',{taskId:'task-1'})).saved,false);assert.ok(!clean.calls.some(c=>c[1]==='save-scene'));
 const f=fixture({dirty:true});const out=await f.tools.call('creator_scene_save',{taskId:'task-1'});assert.equal(out.saved,true);assert.match(out.note,/\.meta/);
 const cancelled=fixture({dirty:true,cancelSave:true});await assert.rejects(cancelled.tools.call('creator_scene_save',{taskId:'task-1'}),/未完成保存/);
 await assert.rejects(fixture({dirty:true}).tools.call('creator_scene_save',{taskId:'task-2'}),/不在任务范围内/);
});
test('open switches to scenes or prefabs and reports when Creator kept the current one',async()=>{
 const f=fixture();
 const out=await f.tools.call('creator_scene_open',{url:'db://assets/hall/HallView.prefab'});assert.equal(out.opened,true);assert.equal(out.alreadyOpen,undefined);assert.match(out.note,/节点 uuid 会变/);assert.equal(out.url,'db://assets/hall/HallView.prefab');assert.ok(f.calls.some(c=>c[1]==='open-scene'&&c[2]===prefabId));
 await assert.rejects(f.tools.call('creator_scene_open',{uuid:'55555555-5555-5555-5555-555555555555'}),/只能打开场景或 Prefab/);
 await assert.rejects(f.tools.call('creator_scene_open',{url:'db://assets/none.scene'}),/找不到资源/);
 const kept=fixture({refuseOpen:true});const stay=await kept.tools.call('creator_scene_open',{uuid:prefabId});assert.equal(stay.opened,false);assert.equal(stay.current,sceneId);assert.match(stay.note,/未保存/);
 const busy=fixture({running:true});await assert.rejects(busy.tools.call('creator_scene_open',{uuid:prefabId}),/Git 操作正在执行/);
});

test('property edits finish recording before querying dirty, including write failures',async()=>{
 const args={uuid:child,path:'position',value:{x:4,y:2,z:0},type:'cc.Vec3',taskId:'task-1'};
 const f=fixture();const out=await f.tools.call('creator_property_set',args);
 assert.equal(out.dirty,true);assert.equal(out.changed,true);
 const order=f.calls.filter(c=>c[0]==='scene').map(c=>c[1]),at=name=>order.lastIndexOf(name);
 assert.ok(at('begin-recording')<at('set-property')&&at('set-property')<at('end-recording')&&at('end-recording')<at('query-dirty'),order.join(' '));
 assert.deepEqual(f.calls.find(c=>c[1]==='begin-recording').slice(2),[[child]]);
 assert.equal(f.calls.find(c=>c[1]==='end-recording')[2],'record-1');
 const failed=fixture({fail:'set-property'});
 await assert.rejects(failed.tools.call('creator_property_set',args),/scene refused/);
 assert.ok(failed.calls.some(c=>c[1]==='end-recording'));
 const unavailable=fixture({noRecording:true});
 await assert.rejects(unavailable.tools.call('creator_property_set',args),/未开始/);
 assert.ok(!unavailable.calls.some(c=>c[1]==='set-property'));
});

// A scene whose tree really changes, so structural tools can be checked by what they read back.
function structure(over={}){
 const calls=[];let dirty=over.dirty??false;
 const prefabMode=over.prefabMode,state={};
 const n=(uuid,name,children=[],extra={})=>({uuid,name,type:'cc.Node',children,...extra});
 const content=[n('a','A',[n('a1','A1')]),n('b','B'),n('c','C')];
 const tree=prefabMode==='noHolder'?{uuid:'scene',name:'V-scene',type:'cc.Scene',children:[n('root','V',content)]}:prefabMode?{uuid:'scene',name:'V-scene',type:'cc.Scene',children:[n('holder','should_hide_in_hierarchy',[n('root','V',content)])]}:{uuid:'scene',name:'main',type:'cc.Scene',children:[n('canvas','Canvas',content,over.parentComponents?{components:over.parentComponents}:{}),n('other','Other')]};
 if(over.readonlyNode)content.find(x=>x.uuid===over.readonlyNode).readonly=true;
 const find=(uuid,node=tree,parent=null)=>{if(node.uuid===uuid)return {node,parent};for(const child of node.children){const hit=find(uuid,child,node);if(hit)return hit;}return null;};
 const url=prefabMode?'db://assets/V.prefab':'db://assets/main.scene',id=prefabMode?'22222222-2222-2222-2222-222222222222':sceneId;
 const host={request:async(channel,message,...args)=>{calls.push([channel,message,...args]);
   if(over.fail===message)throw Error('scene refused '+message);
   if(message==='query-current-scene')return state.current??id;
   if(message==='query-dirty')return dirty;
   if(message==='query-asset-info')return {uuid:args[0],url:args[0]===id?url:args[0]==='other-id'?'db://assets/other.scene':url,mtime:over.mtime};
   if(message==='query-node-tree')return args[0]?find(args[0]).node:tree;
   if(message==='begin-recording')return over.noRecording?null:'record-1';
   if(message==='end-recording'){if(!over.neverDirty)dirty=true;return over.endFails?false:null;}
   if(message==='cancel-recording')return null;
   if(message==='multi-scene-query')return over.tabs??[{uuid:state.current??id,name:'tab',dirty,type:prefabMode?'prefab':'scene'}];
   if(message==='set-parent'){if(over.filterParent)return [];const hit=find(args[0].uuids[0]);hit.parent.children.splice(hit.parent.children.indexOf(hit.node),1);find(args[0].parent).node.children.push(hit.node);return args[0].uuids;}
   if(message==='move-array-element'){if(over.refuseMove)return false;if(over.moveIgnored)return true;const list=find(args[0].uuid).node.children;const [item]=list.splice(args[0].target,1);list.splice(args[0].target+args[0].offset,0,item);return true;}
   if(message==='duplicate-node'){if(over.noCopy)return [];const hit=find(args[0][0]);const copy=n(hit.node.uuid+'-copy',hit.node.name+'-001',[n('child-copy','Child')]);hit.parent.children.push(copy);return [copy.uuid];}
   if(message==='save-scene'){dirty=false;over.onSave?.();return true;}
   if(message==='close-scene'){state.current=over.under??'';return true;}
   throw Error('unexpected '+channel+' '+message);},
  assertIdle:()=>{},taskPaths:async()=>[url.slice('db://'.length),'assets/other.scene']};
 return {tools:new SceneTools(host,tools,over.disk),calls,tree,find,set dirty(value){dirty=value;},get dirty(){return dirty;},set current(value){state.current=value;}};
}
const taskId='task-1';
test('node move reparents and orders inside one recording and confirms it from the tree',async()=>{
 const f=structure();
 const out=await f.tools.call('creator_node_move',{uuid:'c',parent:'a',siblingIndex:0,keepWorldTransform:true,taskId});
 assert.deepEqual({moved:out.moved,parent:out.parent,siblingIndex:out.siblingIndex,previous:out.previous},{moved:true,parent:'a',siblingIndex:0,previous:{parent:'canvas',siblingIndex:2}});
 assert.equal(out.warning,undefined,'ending a recording answers null, and that is no refusal');
 assert.deepEqual(f.find('a').node.children.map(c=>c.uuid),['c','a1']);assert.equal(out.dirty,true);
 const order=f.calls.map(c=>c[1]).filter(m=>['begin-recording','set-parent','move-array-element','end-recording'].includes(m));
 assert.deepEqual(order,['begin-recording','set-parent','move-array-element','end-recording']);
 assert.deepEqual(f.calls.find(c=>c[1]==='begin-recording').slice(2),[['c','canvas','a'],{auto:false}],'several steps need one recording that only the tool ends');
 assert.deepEqual(f.calls.find(c=>c[1]==='set-parent')[2],{parent:'a',uuids:['c'],keepWorldTransform:true});
 assert.deepEqual(f.calls.find(c=>c[1]==='move-array-element')[2],{uuid:'a',path:'children',target:1,offset:-1});
 const reorder=structure();const same=await reorder.tools.call('creator_node_move',{uuid:'a',siblingIndex:2,taskId});
 assert.deepEqual(reorder.calls.find(c=>c[1]==='begin-recording').slice(2),[['a','canvas'],{auto:false}]);
 assert.equal(same.moved,true);assert.deepEqual(reorder.find('canvas').node.children.map(c=>c.uuid),['b','c','a']);assert.ok(!reorder.calls.some(c=>c[1]==='set-parent'));
 const appended=structure();const last=await appended.tools.call('creator_node_move',{uuid:'b',parent:'other',keepWorldTransform:false,taskId});
 assert.equal(last.siblingIndex,0);assert.ok(!appended.calls.some(c=>c[1]==='move-array-element'));
});
test('node move refuses bad requests before recording anything',async()=>{
 const refused=async(args,pattern,over)=>{const f=structure(over);await assert.rejects(f.tools.call('creator_node_move',{taskId,...args}),error=>{assert.match(error.message,pattern);assert.match(error.constructor.name,/BeforeWrite$/);return true;});assert.ok(!f.calls.some(c=>c[1]==='begin-recording'),args.uuid);};
 await refused({uuid:'a'},/至少提供一个/);
 await refused({uuid:'nope',siblingIndex:0},/节点不存在/);
 await refused({uuid:'a',parent:'nope',keepWorldTransform:true},/目标父节点不存在/);
 await refused({uuid:'a',parent:'b'},/keepWorldTransform/);
 await refused({uuid:'a',parent:'a1',keepWorldTransform:true},/自己的子节点/);
 await refused({uuid:'a',parent:'a',keepWorldTransform:true},/自己的子节点/);
 await refused({uuid:'a',siblingIndex:3},/最大为 2/);
 await refused({uuid:'b',parent:'a',siblingIndex:2,keepWorldTransform:true},/最大为 1/);
 await refused({uuid:'scene',siblingIndex:0},/根节点/);
 await refused({uuid:'root',siblingIndex:0},/根节点/,{prefabMode:true});
 await refused({uuid:'holder',siblingIndex:0},/根节点/,{prefabMode:true});
 await refused({uuid:'a',parent:'holder',keepWorldTransform:true},/根节点之外/,{prefabMode:true});
 await refused({uuid:'a',siblingIndex:1},/只读/,{readonlyNode:'a'});
 await refused({uuid:'b',parent:'a',keepWorldTransform:true},/只读/,{readonlyNode:'a'});
 await refused({uuid:'a',siblingIndex:1},/隐藏的子节点/,{parentComponents:[{type:'cc.RichText'}]});
 await refused({uuid:'a',parent:'scene',keepWorldTransform:true},/根节点之外/,{prefabMode:true});
 await assert.rejects(structure().tools.call('creator_node_move',{uuid:'a',siblingIndex:0,taskId,expectedScene:'db://assets/other.scene'}),/不是 expectedScene/);
 const noop=structure();const same=await noop.tools.call('creator_node_move',{uuid:'a',siblingIndex:0,taskId});assert.equal(same.moved,false);assert.ok(!noop.calls.some(c=>c[1]==='begin-recording'));
 const toScene=structure();assert.equal((await toScene.tools.call('creator_node_move',{uuid:'a',parent:'scene',keepWorldTransform:true,taskId})).parent,'scene','a scene root is a valid parent outside prefab mode');
});
test('node move reports a result it cannot confirm and never claims success',async()=>{
 await assert.rejects(structure({filterParent:true}).tools.call('creator_node_move',{uuid:'b',parent:'a',keepWorldTransform:true,taskId}),/没有移动这个节点/);
 await assert.rejects(structure({refuseMove:true}).tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId}),/拒绝调整节点顺序/);
 await assert.rejects(structure({moveIgnored:true}).tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId}),/和预期不符/);
 await assert.rejects(structure({neverDirty:true}).tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId}),/标记为待保存/);
 await assert.rejects(structure({noRecording:true}).tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId}),/未开始改动录制/);
 const failed=structure({fail:'move-array-element'});await assert.rejects(failed.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId}),/scene refused/);assert.ok(failed.calls.some(c=>c[1]==='end-recording'),'a failed change still ends the recording');
});
test('node duplicate returns the copy and refuses roots',async()=>{
 const f=structure();
 const out=await f.tools.call('creator_node_duplicate',{uuid:'a',taskId});
 assert.equal(out.created,'a-copy');assert.equal(out.source,'a');assert.equal(out.parent,'canvas');assert.equal(out.siblingIndex,3);assert.deepEqual(out.nodes.map(item=>item.uuid),['a-copy','child-copy']);assert.equal(out.dirty,true);
 assert.deepEqual(f.calls.find(c=>c[1]==='duplicate-node')[2],['a']);assert.deepEqual(f.calls.find(c=>c[1]==='begin-recording')[2],['canvas','a']);
 await assert.rejects(structure().tools.call('creator_node_duplicate',{uuid:'scene',taskId}),/根节点/);
 await assert.rejects(structure({prefabMode:true}).tools.call('creator_node_duplicate',{uuid:'root',taskId}),/根节点/);
 await assert.rejects(structure({noCopy:true}).tools.call('creator_node_duplicate',{uuid:'a',taskId}),/没有复制这个节点/);
 await assert.rejects(structure({neverDirty:true}).tools.call('creator_node_duplicate',{uuid:'a',taskId}),/标记为待保存/);
});
test('component removal targets the component by uuid and confirms it is gone',async()=>{
 await assert.rejects(fixture().tools.call('creator_component_remove',{uuid:child,component:'cc.Label',taskId}),/没有组件 cc\.Label.*cc\.Label comp-1/);
 await assert.rejects(fixture().tools.call('creator_component_remove',{uuid:'nope',component:'comp-1',taskId}),/节点不存在/);
 await assert.rejects(fixture({refuseRemove:true}).tools.call('creator_component_remove',{uuid:child,component:'comp-1',taskId}),/没有移除这个组件/);
 await assert.rejects(fixture({keepComponent:true}).tools.call('creator_component_remove',{uuid:child,component:'comp-1',taskId}),/没有移除这个组件/);
 assert.equal((await fixture({falseOnSuccess:true}).tools.call('creator_component_remove',{uuid:child,component:'comp-1',taskId})).removed,true,'the component being gone is what tells, not what Creator answered');
});
test('a property write is confirmed from what Creator holds afterwards',async()=>{
 const args={uuid:child,path:'__comps__.0.color',value:{r:9,g:2,b:3,a:255},type:'cc.Color',taskId};
 const done=await fixture().tools.call('creator_property_set',args);assert.equal(done.changed,true);assert.equal(done.warning,undefined);assert.match(done.note,/creator_scene_save/);
 // Ending a recording marks a clean scene unsaved even when nothing changed, so a value that is already there is not written.
 const same=fixture(),kept=await same.tools.call('creator_property_set',{...args,value:{r:1,g:2,b:3,a:255}});
 assert.deepEqual([kept.changed,kept.dirty],[false,false]);assert.match(kept.note,/已经是这个值/);assert.ok(!same.calls.some(c=>['begin-recording','set-property','end-recording'].includes(c[1])));
 assert.equal((await fixture().tools.call('creator_property_set',{...args,value:{r:1,g:2,b:3}})).changed,true,'part of a value is not taken for all of it');
 // Creator answers success for a property the component does not have.
 const missing=await fixture().tools.call('creator_property_set',{uuid:child,path:'__comps__.0.sizeMode',value:0,type:'Enum',taskId});
 assert.equal(missing.changed,false);assert.match(missing.warning,/没有任何变化.*__comps__\.0\.sizeMode/);assert.equal(missing.note,undefined);
 const ignored=await fixture({ignoreProperty:true}).tools.call('creator_property_set',args);assert.equal(ignored.changed,false);assert.match(ignored.warning,/没有变，仍是 \{"r":1/);
 const clamped=await fixture({clampTo:{r:255,g:2,b:3,a:255}}).tools.call('creator_property_set',args);assert.equal(clamped.changed,true);assert.match(clamped.warning,/读回的值和请求的不一样，现在是 \{"r":255/);
 // A path Creator's dump does not carry cannot be confirmed either way; something else on the node changing is not held against it.
 const accessor=await fixture({sideEffect:true}).tools.call('creator_property_set',{uuid:child,path:'eulerAngles',value:{x:0,y:0,z:90},type:'cc.Vec3',taskId});
 assert.equal(accessor.changed,undefined);assert.equal(accessor.warning,undefined);assert.match(accessor.note,/creator_scene_save/);
 // A cleared reference reads back as an empty uuid.
 const blank=await fixture({clampTo:{uuid:''}}).tools.call('creator_property_set',{uuid:child,path:'__comps__.0.font',value:null,type:'cc.Font',taskId});assert.equal(blank.changed,true);assert.equal(blank.warning,undefined);
 const numbers=await fixture({clampTo:{x:4.00000001,y:2,z:0}}).tools.call('creator_property_set',{uuid:child,path:'position',value:{x:4,y:2,z:0},type:'cc.Vec3',taskId});assert.equal(numbers.warning,undefined,'rounding is not a different value');
});
test('the rows above the root of a prefab being edited are not in its file, so nothing is set on them',async()=>{
 const shell=error=>{assert.match(error.message,/外壳.*Prefab 根节点/);assert.equal(error.constructor.name,'RejectedBeforeWrite');return true;};
 const f=fixture({current:prefabId});
 await assert.rejects(f.tools.call('creator_property_set',{uuid:'wrapper',path:'active',value:false,type:'Boolean',taskId:'task-3'}),shell);
 await assert.rejects(f.tools.call('creator_component_add',{uuid:'wrapper',component:'cc.Sprite',taskId:'task-3'}),shell);
 await assert.rejects(f.tools.call('creator_component_remove',{uuid:'wrapper',component:'comp-1',taskId:'task-3'}),shell);
 assert.ok(!f.calls.some(c=>['begin-recording','set-property','create-component','remove-array-element'].includes(c[1])));
});
test('property_set refuses parent and children paths in favour of creator_node_move',async()=>{
 for(const path of ['parent','children','children.0','parent.uuid'])await assert.rejects(fixture().tools.call('creator_property_set',{uuid:child,path,value:{uuid:root},type:'cc.Node',taskId}),/creator_node_move/,path);
 await fixture().tools.call('creator_property_set',{uuid:child,path:'parentName',value:'x',type:'String',taskId});
});
test('expectedScene accepts the url, the relative path or the uuid of the open scene',async()=>{
 for(const expectedScene of ['db://assets/main.scene','assets/main.scene',sceneId])assert.equal((await fixture().tools.call('creator_node_create',{parent:root,name:'X',taskId,expectedScene})).created,'new-1');
 const f=fixture();await assert.rejects(f.tools.call('creator_node_create',{parent:root,name:'X',taskId,expectedScene:'db://assets/hall/HallView.prefab'}),/不是 expectedScene/);assert.ok(!f.calls.some(c=>c[1]==='create-node'));
});
const fakeDisk=(read,extra={})=>({hash:read,mtime:async()=>null,exists:async()=>false,...extra});
test('save refuses when the file changed on disk during the editing session',async()=>{
 let disk='sha-1',saves=0;const hash=async()=>disk;
 const f=structure({disk:fakeDisk(hash),onSave:()=>{disk='saved-'+(++saves);}});
 await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});
 disk='sha-2';
 await assert.rejects(f.tools.call('creator_scene_save',{taskId}),error=>{assert.match(error.message,/被改动/);assert.equal(error.constructor.name,'ConflictBeforeWrite');return true;});
 assert.ok(!f.calls.some(c=>c[1]==='save-scene'));
 disk='sha-1';const saved=await f.tools.call('creator_scene_save',{taskId});assert.equal(saved.saved,true);assert.match(saved.warning,/引用未检查/);assert.equal(saved.referenceCheck.status,'skipped');assert.equal(saved.unchanged,undefined);
 // A person saving in Creator clears dirty, so the next edit starts from the new file.
 await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:0,taskId});f.dirty=false;disk='sha-3';
 await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});
 assert.equal((await f.tools.call('creator_scene_save',{taskId})).saved,true);
});
test('save reports what it cannot vouch for',async()=>{
 const started=structure({mtime:100,disk:fakeDisk(async()=>'sha-1',{mtime:async()=>100})});
 await started.tools.recordCleanOpen(sceneId,'db://assets/main.scene','sha-1');started.dirty=true;
 await started.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});
 const saved=await started.tools.call('creator_scene_save',{taskId});assert.equal(saved.saved,true);assert.match(saved.warning,/已有未保存改动/);
 const outside=structure({dirty:true,disk:fakeDisk(async()=>'sha-1')});await assert.rejects(outside.tools.call('creator_scene_save',{taskId}),/无法确认/);
 const plain=structure({dirty:true});assert.equal((await plain.tools.call('creator_scene_save',{taskId})).referenceCheck.status,'skipped');
 const others=structure({dirty:true,tabs:[{uuid:'other-id',name:'Other',dirty:true}]});assert.deepEqual((await others.tools.call('creator_scene_save',{taskId})).otherUnsaved,['Other']);
});
test('an external change invalidates the remembered clean file even if disk later returns to the same bytes',async()=>{
 let hash='original';
 const f=structure({mtime:100,disk:fakeDisk(async()=>hash,{mtime:async()=>100})});
 await f.tools.recordCleanOpen(sceneId,'db://assets/main.scene',hash);
 hash='external';await f.tools.assetChanged(sceneId);
 hash='original';f.dirty=true;
 await assert.rejects(f.tools.call('creator_scene_save',{taskId}),/无法确认/);
 assert.ok(!f.calls.some(c=>c[1]==='save-scene'));
});
test('a clean save after edits says where the edits went, and a rejected call leaves no baseline',async()=>{
 let disk='sha-1';
 const undone=structure({disk:fakeDisk(async()=>disk)});await undone.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});undone.dirty=false;
 const gone=await undone.tools.call('creator_scene_save',{taskId});assert.equal(gone.saved,false);assert.match(gone.warning,/已不在内存/);
 assert.equal((await undone.tools.call('creator_scene_save',{taskId})).warning,undefined,'the baseline is gone after that');
 const saved=structure({disk:fakeDisk(async()=>disk)});await saved.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});saved.dirty=false;disk='sha-2';
 assert.match((await saved.tools.call('creator_scene_save',{taskId})).warning,/保存或替换/);
 disk='sha-1';const rejected=structure({disk:fakeDisk(async()=>disk)});await assert.rejects(rejected.tools.call('creator_node_move',{uuid:'nope',siblingIndex:0,taskId}));rejected.dirty=true;disk='sha-9';
 await assert.rejects(rejected.tools.call('creator_scene_save',{taskId}),/无法确认/,'a refused call must not count as the start of an edit');
});
test('a person saving or closing clears what the tools remembered',async()=>{
 let disk='sha-1';const f=structure({disk:fakeDisk(async()=>disk)});
 await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});
 disk='sha-2';f.dirty=false;await f.tools.assetChanged(sceneId);f.dirty=true;
 await assert.rejects(f.tools.call('creator_scene_save',{taskId}),/无法确认/,'the previous tool edit ended; a later draft with no verified starting hash is left to the person');
 const person=structure({disk:fakeDisk(async()=>disk)});await person.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});disk='sha-4';person.dirty=false;await person.tools.assetChanged(sceneId);
 const clean=await person.tools.call('creator_scene_save',{taskId});assert.equal(clean.saved,false);assert.equal(clean.warning,undefined,'nothing to report once Creator saved it');
 const pulled=structure({disk:fakeDisk(async()=>disk)});await pulled.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});disk='sha-5';await pulled.tools.assetChanged(sceneId);
 await assert.rejects(pulled.tools.call('creator_scene_save',{taskId}),/被改动/,'a file changing under pending edits is still an outside change');
 const other=structure({disk:fakeDisk(async()=>disk)});await other.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});disk='sha-6';await other.tools.assetChanged('another-asset');
 await assert.rejects(other.tools.call('creator_scene_save',{taskId}),/被改动/,'another asset says nothing about this one');
 const closed=structure({disk:fakeDisk(async()=>disk),tabs:[{uuid:'other-id',name:'other',dirty:false,type:'scene'}]});await closed.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});disk='sha-3';await closed.tools.sceneClosed();
 await assert.rejects(closed.tools.call('creator_scene_save',{taskId}),/无法确认/,'another scene took its place');
 // Creator lists only the prefab being edited: the scene under it is still loaded, with whatever it holds.
 const under=structure({disk:fakeDisk(async()=>disk),tabs:[{uuid:'prefab-id',name:'V',dirty:false,type:'prefab'}]});await under.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});disk='sha-7';await under.tools.sceneClosed();
 await assert.rejects(under.tools.call('creator_scene_save',{taskId}),/被改动/,'what is known of a scene under an open prefab stays');
 const prefabTab=structure({prefabMode:true,disk:fakeDisk(async()=>disk),tabs:[{uuid:sceneId,name:'main',dirty:false,type:'scene'}]});await prefabTab.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});disk='sha-8';await prefabTab.tools.sceneClosed();
 await assert.rejects(prefabTab.tools.call('creator_scene_save',{taskId}),/无法确认/,'a prefab that is not listed is closed');
});
test('save and edits refuse when the file is gone or Creator still holds an older file',async()=>{
 const gone=structure({disk:fakeDisk(async()=>null)});await assert.rejects(gone.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId}),/可能已被删除/);
 const file=Date.now(),stale=structure({mtime:file-60000,disk:fakeDisk(async()=>'sha-1',{mtime:async()=>file})});
 await assert.rejects(stale.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId}),error=>{assert.match(error.message,/creator_assets_refresh/);assert.equal(error.constructor.name,'ConflictBeforeWrite');return true;});
 await assert.rejects(stale.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId}),/creator_assets_refresh/,'running the script again does not get past it');
 stale.tools.refreshed('db://assets/unrelated');stale.tools.refreshed('db://assets/ma');
 await assert.rejects(stale.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId}),/creator_assets_refresh/,'refreshing another resource keeps the stale guard');
 stale.tools.refreshed('db://assets');assert.equal((await stale.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId})).moved,true,'a refresh always lets editing continue, so a wrong reading never blocks for good');
 const fresh=structure({mtime:file,disk:fakeDisk(async()=>'sha-1',{mtime:async()=>file+1000})});assert.equal((await fresh.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId})).moved,true);
 const unknown=structure({mtime:'later',disk:fakeDisk(async()=>'sha-1',{mtime:async()=>file})});assert.equal((await unknown.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId})).moved,true);
});
test('unsaved edits nobody saw the start of, over a file newer than Creator knows, are left to a person',async()=>{
 const file=Date.now(),move={uuid:'a',siblingIndex:1,taskId};
 const settle=error=>{assert.match(error.message,/由用户决定/);assert.equal(error.constructor.name,'ConflictBeforeWrite');return true;};
 const over={dirty:true,mtime:file-60000,disk:fakeDisk(async()=>'sha-1',{mtime:async()=>file})},f=structure(over);
 await assert.rejects(f.tools.call('creator_node_move',move),settle);
 await assert.rejects(f.tools.call('creator_scene_save',{taskId}),settle);assert.ok(!f.calls.some(c=>c[1]==='save-scene'||c[1]==='begin-recording'),'neither an edit nor a save goes out');
 f.tools.refreshed('db://assets');over.mtime=file;await assert.rejects(f.tools.call('creator_scene_save',{taskId}),settle,'a refresh brings the record up to date and still does not settle it');
 f.dirty=false;assert.equal((await f.tools.call('creator_node_move',move)).moved,true,'once the person saved or dropped the edits in Creator, work goes on');
 // Refreshing first would hide the sign, so it is noted before the refresh goes out.
 const first={dirty:true,mtime:file-60000,disk:fakeDisk(async()=>'sha-1',{mtime:async()=>file})},g=structure(first);
 await g.tools.refreshing('db://assets/unrelated');await g.tools.refreshing('db://assets');first.mtime=file;
 await assert.rejects(g.tools.call('creator_node_move',move),settle);
 const scoped={dirty:true,mtime:file-60000,disk:fakeDisk(async()=>'sha-1',{mtime:async()=>file})},h=structure(scoped);
 await h.tools.refreshing('db://assets/unrelated');scoped.mtime=file;await assert.rejects(h.tools.call('creator_node_move',move),/无法确认/,'an unrelated refresh does not establish a clean starting version');
 // Similar timestamps alone cannot establish a clean starting version.
 await assert.rejects(structure({dirty:true,mtime:file,disk:fakeDisk(async()=>'sha-1',{mtime:async()=>file+500})}).tools.call('creator_node_move',move),/无法确认/);
});
test('a file replaced after Creator and the tools agreed on it is stale whatever its date',async()=>{
 const file=Date.now();let sha='sha-1',at=file;
 const f=structure({mtime:file,disk:fakeDisk(async()=>sha,{mtime:async()=>at}),onSave:()=>{sha='saved';}});
 await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});await f.tools.call('creator_scene_save',{taskId});
 sha='pulled';at=file+1500;
 await assert.rejects(f.tools.call('creator_node_move',{uuid:'a',siblingIndex:0,taskId}),/比 Creator 记录的新.*creator_assets_refresh/,'two seconds of slack are for a file nothing is known about');
 at=file-60000;await assert.rejects(f.tools.call('creator_node_move',{uuid:'a',siblingIndex:0,taskId}),/比 Creator 记录的旧.*creator_assets_refresh/);
 f.tools.refreshed('db://assets/main.scene');assert.equal((await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:0,taskId})).moved,true);
 // A save in Creator leaves its record and the file with the same date, so that is no outside change.
 await f.tools.call('creator_scene_save',{taskId});sha='saved-in-creator';at=file+0.4;f.dirty=false;
 assert.equal((await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId})).moved,true);
});
test('edits refuse a tab other than the one last edited in the task unless it is named',async()=>{
 const f=structure();await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});
 f.current='other-id';
 await assert.rejects(f.tools.call('creator_scene_save',{taskId}),error=>{assert.match(error.message,/上次改的是 db:\/\/assets\/main\.scene/);assert.equal(error.constructor.name,'ConflictBeforeWrite');return true;});
 assert.ok((await f.tools.call('creator_scene_save',{taskId,expectedScene:'db://assets/other.scene'})));
 f.current=undefined;assert.ok((await f.tools.call('creator_scene_save',{taskId})));
 // With nothing to write there is nothing to protect: the reply says which tab the task last edited, and the task keeps it.
 const quiet=structure();await quiet.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});quiet.dirty=false;quiet.current='other-id';
 const idle=await quiet.tools.call('creator_scene_save',{taskId});assert.equal(idle.saved,false);assert.match(idle.note,/上次改的是 db:\/\/assets\/main\.scene/);
 quiet.dirty=true;await assert.rejects(quiet.tools.call('creator_scene_save',{taskId}),/上次改的是/);
});
test('guard and argument failures are classified as rejected before any write',async()=>{
 const rejected=async(promise)=>assert.rejects(promise,error=>{assert.equal(error.constructor.name,'RejectedBeforeWrite',error.message);return true;});
 await rejected(fixture().tools.call('creator_node_remove',{uuid:'dddd',taskId:''}));
 await rejected(fixture().tools.call('creator_node_remove',{uuid:'dddd',taskId:'task-9'}));
 await rejected(fixture({running:true}).tools.call('creator_node_remove',{uuid:'dddd',taskId}));
 await rejected(fixture().tools.call('creator_node_remove',{uuid:'dddd',taskId,unknown:1}));
 await rejected(fixture().tools.call('creator_node_inspect',{uuid:'nope'}));
 await assert.rejects(fixture({fail:'remove-node'}).tools.call('creator_node_remove',{uuid:'dddd',taskId}),error=>{assert.equal(error.constructor.name,'Error');return true;});
});
function prefabFixture(over={}){
 const calls=[];let dirty=false,unlinked=false,made=false,written=false;
 // As measured: Creator marks only the instance root as applicable and revertable, and does so with or without
 // overrides. Nodes inside the instance, and the plain nodes of a prefab being edited, read state 1 and false.
 const rootInfo={state:2,isApplicable:true,isRevertable:true,isUnwrappable:true,isNested:true,assetUuid:prefabId,...over.info},plainInfo={state:1,isApplicable:false,isRevertable:false,isUnwrappable:false};
 const host_={uuid:'host-asset',rootUuid:'host-root',prefabStateInfo:{...plainInfo,isNested:false}};
 const dumpOf=uuid=>uuid==='plain'?{__prefab__:over.prefabMode?host_:null}:uuid==='host-root'?{__prefab__:host_}
  :{__prefab__:{uuid:prefabId,rootUuid:over.noRoot?'':'root',prefabStateInfo:uuid==='root'?(unlinked?{...rootInfo,state:1,isNested:false}:rootInfo):{...plainInfo,isNested:true}}};
 const tree={uuid:'scene',name:'main',type:'cc.Scene',children:[{uuid:'canvas',name:'Canvas',type:'cc.Node',children:[{uuid:'root',name:'Inst',type:'cc.Node',children:[{uuid:'inner',name:'Inner',type:'cc.Node',children:[]}]},{uuid:'plain',name:'Plain',type:'cc.Node',children:[]}]}]};
 const urls={[sceneId]:{uuid:sceneId,url:'db://assets/main.scene'},[prefabId]:{uuid:prefabId,url:'db://assets/hall/HallView.prefab'}};
 const host={request:async(channel,message,...args)=>{calls.push([channel,message,...args]);
   if(message==='query-current-scene')return sceneId;if(message==='query-dirty')return dirty;
   if(message==='query-asset-info')return over.assetGone&&args[0]===prefabId?null:urls[args[0]]?{...urls[args[0]],...(args[0]===prefabId&&over.assetMtime?{mtime:over.assetMtime}:{})}:null;
   if(message==='query-node')return dumpOf(args[0]);
   // create-prefab renames the node to the file name and makes it an instance of the new asset.
   if(message==='query-node-tree')return made?{...tree,children:[{...tree.children[0],children:[tree.children[0].children[0],{uuid:over.replaced?'plain-2':'plain',name:'V',type:'cc.Node',prefab:over.notInstance?null:{state:2,isNested:true,assetUuid:'new-prefab'},children:[]}]}]}:tree;
   if(message==='multi-scene-query')return over.tabs??[{uuid:sceneId,name:'main',dirty,type:'scene'}];
   if(message==='query-uuid'){if(args[0]==='db://assets/new/V.prefab')return over.created===false?null:calls.some(c=>c[1]==='create-prefab')?'new-prefab':null;if(args[0]==='db://assets/new')return over.noFolder?null:'folder';if(args[0]==='db://assets/taken.prefab')return 'taken';return null;}
   // apply-prefab answers false even when it wrote the asset.
   if(['apply-prefab','restore-prefab','unlink-prefab'].includes(message)){dirty=true;if(message==='unlink-prefab'&&!over.stayLinked)unlinked=true;if(message==='apply-prefab')written=true;return 'result' in over?over.result:message==='apply-prefab'?false:undefined;}
   if(message==='create-prefab'){dirty=true;made=true;return 'new-prefab';}
   throw Error('unexpected '+channel+' '+message);},
  assertIdle:()=>{},taskPaths:async()=>['assets/main.scene',...(over.paths??[])]};
 // The asset file as apply leaves it: changed, unless the test says nothing was written.
 const disk=over.disk?over.disk(()=>written):over.noDisk?undefined:{hash:async()=>written?'after':'before',mtime:async()=>null,exists:async()=>false,read:async()=>null};
 return {tools:new SceneTools(host,tools,disk),calls};
}
const applyScope=['assets/hall/HallView.prefab','assets/hall/HallView.prefab.meta'];
test('prefab instance actions use the inspector messages and preconditions',async()=>{
 // Any node of the instance can be passed: the state of the instance root decides.
 const apply=prefabFixture({paths:applyScope});const out=await apply.tools.call('creator_prefab_instance',{uuid:'inner',action:'apply',taskId});
 assert.deepEqual(apply.calls.find(c=>c[1]==='apply-prefab').slice(2),['root']);assert.equal(out.prefab,'db://assets/hall/HallView.prefab');assert.equal(out.dirty,true);assert.equal(out.applied,true);assert.match(out.note,/影响所有引用它的地方/);
 assert.equal((await prefabFixture({paths:applyScope}).tools.call('creator_prefab_instance',{uuid:'root',action:'apply',taskId})).root,'root');
 const revert=prefabFixture();await revert.tools.call('creator_prefab_instance',{uuid:'inner',action:'revert',taskId});assert.deepEqual(revert.calls.find(c=>c[1]==='restore-prefab').slice(2),['root',prefabId]);
 const unlink=prefabFixture();await unlink.tools.call('creator_prefab_instance',{uuid:'root',action:'unlink',taskId});assert.deepEqual(unlink.calls.find(c=>c[1]==='unlink-prefab').slice(2),['root',false]);
 const refuse=async(args,over,pattern)=>{const f=prefabFixture(over);await assert.rejects(f.tools.call('creator_prefab_instance',{uuid:'inner',taskId,...args}),error=>{assert.match(error.message,pattern);assert.match(error.constructor.name,/BeforeWrite$/);return true;});assert.ok(!f.calls.some(c=>/-prefab$/.test(c[1])));};
 await refuse({uuid:'plain',action:'apply'},{},/不属于 Prefab 实例/);
 await refuse({action:'apply'},{noRoot:true},/不属于 Prefab 实例/);
 await refuse({action:'apply'},{paths:applyScope,info:{isApplicable:false}},/Creator 不允许把这个实例写回 Prefab（实例根 root）/);
 await refuse({action:'revert'},{info:{isRevertable:false}},/Creator 不允许还原这个实例（实例根 root）/);
 await refuse({action:'unlink'},{},/不能解除 Prefab 关联，要传实例根节点：root/);
 for(const action of ['apply','revert','unlink'])await refuse({uuid:'plain',action},{prefabMode:true,paths:applyScope},/不在 Prefab 实例里/);
 await refuse({action:'revert'},{info:{state:1}},/不在 Prefab 实例里/);
 await refuse({action:'apply'},{},/不在任务范围内/);
 await refuse({action:'apply'},{paths:applyScope,tabs:[{uuid:prefabId,dirty:true}]},/未保存改动/);
 await refuse({action:'revert'},{assetGone:true},/已不存在/);
 await assert.rejects(prefabFixture({paths:applyScope,noDisk:true}).tools.call('creator_prefab_instance',{uuid:'inner',action:'apply',taskId}),/拒绝了这个操作/);
 const gone=prefabFixture({assetGone:true});await gone.tools.call('creator_prefab_instance',{uuid:'root',action:'unlink',taskId});assert.ok(gone.calls.some(c=>c[1]==='unlink-prefab'),'a missing asset can still be unlinked');
});
test('prefab create needs the target in the task and refuses roots and existing files',async()=>{
 const scope=['assets/new/V.prefab','assets/new/V.prefab.meta'];
 const f=prefabFixture({paths:scope});const out=await f.tools.call('creator_prefab_create',{uuid:'plain',target:'db://assets/new/V.prefab',taskId});
 assert.deepEqual(f.calls.find(c=>c[1]==='create-prefab').slice(2),['plain','db://assets/new/V.prefab']);assert.equal(out.uuid,'new-prefab');assert.equal(out.dirty,true);assert.equal(out.name,'V','the node took the name of the file');assert.match(out.note,/引用.*清空/);
 const refuse=async(args,over,pattern)=>{const g=prefabFixture({paths:scope,...over});await assert.rejects(g.tools.call('creator_prefab_create',{uuid:'plain',target:'db://assets/new/V.prefab',taskId,...args}),pattern);assert.ok(!g.calls.some(c=>c[1]==='create-prefab'));};
 await refuse({},{paths:[]},/不在任务范围内/);
 await refuse({target:'db://assets/new/V.png'},{},/\.prefab/);
 await refuse({target:'assets/new/V.prefab'},{},/\.prefab/);
 await refuse({target:'db://assets/taken.prefab'},{paths:['assets/taken.prefab','assets/taken.prefab.meta']},/已存在/);
 await refuse({},{noFolder:true},/目录不存在/);
 await refuse({uuid:'scene'},{},/根节点/);
 await assert.rejects(prefabFixture({paths:scope,created:false}).tools.call('creator_prefab_create',{uuid:'plain',target:'db://assets/new/V.prefab',taskId}),/没有生成/);
});
test('remove, create and add report what Creator really did',async()=>{
 await assert.rejects(fixture({keepNode:true}).tools.call('creator_node_remove',{uuid:'dddd',taskId}),/没有删除这个节点/);
 const kept=fixture({keepNode:true});await assert.rejects(kept.tools.call('creator_node_remove',{uuid:'dddd',taskId}));assert.ok(kept.calls.some(c=>c[1]==='cancel-recording'),'nothing changed, so the recording is withdrawn');assert.ok(!kept.calls.some(c=>c[1]==='end-recording'));
 await assert.rejects(fixture().tools.call('creator_node_remove',{uuid:'nope',taskId}),/节点不存在/);
 // Creator leaving the node in place and still marking the scene is not "nothing changed".
 await assert.rejects(fixture({keepNode:'dirty'}).tools.call('creator_node_remove',{uuid:'dddd',taskId}),error=>{assert.equal(error.constructor.name,'Error');assert.match(error.message,/没有删除这个节点.*可能有变化/);assert.doesNotMatch(error.message,/什么都没变/);return true;});
 await assert.rejects(structure({prefabMode:true}).tools.call('creator_node_remove',{uuid:'root',taskId}),/根节点不能删除/);
 await assert.rejects(structure({prefabMode:'noHolder'}).tools.call('creator_node_remove',{uuid:'root',taskId}),/根节点不能删除/);
 await assert.rejects(structure({prefabMode:'noHolder'}).tools.call('creator_node_duplicate',{uuid:'root',taskId}),/根节点不能复制/);
 await assert.rejects(fixture({noCreate:true}).tools.call('creator_node_create',{parent:root,name:'X',taskId}),/没有创建新节点/);
 await assert.rejects(fixture().tools.call('creator_node_create',{parent:'gone',name:'X',taskId}),/目标父节点不存在/);
 await assert.rejects(fixture({wrongParent:'dddd'}).tools.call('creator_node_create',{parent:root,name:'X',taskId}),/不在指定的父节点下/);
 await assert.rejects(fixture({notInstance:true}).tools.call('creator_prefab_instantiate',{parent:root,prefab:prefabId,taskId}),/不是 .* 的实例/);
 await assert.rejects(fixture().tools.call('creator_prefab_instantiate',{parent:'gone',prefab:prefabId,taskId}),/目标父节点不存在/);
 await assert.rejects(fixture({noComponent:true}).tools.call('creator_component_add',{uuid:child,component:'cc.Nope',taskId}),/没有添加组件/);
 const added=await fixture().tools.call('creator_component_add',{uuid:child,component:'cc.Sprite',taskId});assert.deepEqual(added.added,[{type:'cc.Sprite',uuid:'comp-new'}]);
});
test('a property Creator refuses is reported, and one that did not reach the dirty flag warns',async()=>{
 const args={uuid:child,path:'active',value:true,type:'Boolean',taskId};
 const refused=fixture({refuseProperty:true});await assert.rejects(refused.tools.call('creator_property_set',args),error=>{assert.match(error.message,/拒绝了这次属性修改/);assert.equal(error.constructor.name,'RejectedBeforeWrite');return true;});assert.ok(refused.calls.some(c=>c[1]==='cancel-recording'));
 const unmarked=await fixture({neverDirty:true}).tools.call('creator_property_set',args);assert.equal(unmarked.dirty,false);assert.match(unmarked.warning,/不会写入/);assert.equal(unmarked.note,undefined);
 assert.match((await fixture().tools.call('creator_property_set',args)).note,/creator_scene_save/);
 assert.match((await structure({endFails:true}).tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId})).warning,/撤销可能不是一步/,'a recording the frame already ended is no failure');
 await assert.rejects(fixture().tools.call('creator_property_set',{...args,value:[1,2]}),/逐个元素/);
});
test('the tree marks what is needed to tell instances, nested roots and read-only nodes apart',async()=>{
 const f=structure();const row=f.find('a').node;row.prefab={state:2,isNested:true,isAddedChild:true,assetUuid:'asset'};row.readonly=true;
 const nodes=(await f.tools.call('creator_scene_tree',{})).nodes,a=nodes.find(n=>n.uuid==='a'),b=nodes.find(n=>n.uuid==='b');
 assert.deepEqual([a.prefab,a.prefabAsset,a.prefabState,a.isNested,a.isAddedChild,a.readonly],[true,'asset',2,true,true,true]);
 assert.deepEqual([b.prefabState,b.isNested,b.readonly],[undefined,undefined,undefined]);
});
test('close only ever closes a clean tab, and only prefab editing closes',async()=>{
 const clean=fixture({current:prefabId});const out=await clean.tools.call('creator_scene_close',{});assert.equal(out.closed,true);assert.equal(out.scene,'db://assets/hall/HallView.prefab');assert.equal(out.current,sceneId,'back in the scene under it');assert.ok(clean.calls.some(c=>c[1]==='close-scene'));
 const draft=fixture({current:prefabId,dirty:true});await assert.rejects(draft.tools.call('creator_scene_close',{}),error=>{assert.match(error.message,/不会替你丢弃/);assert.equal(error.constructor.name,'ConflictBeforeWrite');return true;});assert.ok(!draft.calls.some(c=>c[1]==='close-scene'));
 await assert.rejects(fixture().tools.call('creator_scene_close',{expectedScene:'db://assets/other.scene'}),/不是 expectedScene/);
 await assert.rejects(fixture({current:prefabId,refuseClose:true}).tools.call('creator_scene_close',{}),/没有关闭/);
 // A scene answers false and stays as it is: the way on is the scene tools, or another scene.
 await assert.rejects(fixture().tools.call('creator_scene_close',{}),error=>{assert.equal(error.constructor.name,'RejectedBeforeWrite');assert.match(error.message,/场景关不掉.*creator_node_\*.*creator_scene_open.*由用户决定/);return true;});
});
test('the scene the tools return to by closing a prefab is not a tab someone switched',async()=>{
 const f=structure({prefabMode:true,under:'other-id'});await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});
 // A person saved it in Creator; the tools then looked at another prefab and closed that.
 f.dirty=false;f.current='b-id';f.tools.opened('b-id');
 assert.equal((await f.tools.call('creator_scene_close',{})).current,'other-id');
 assert.equal((await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:0,taskId})).moved,true);
 const switched=structure({prefabMode:true});await switched.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});switched.current='other-id';
 await assert.rejects(switched.tools.call('creator_node_move',{uuid:'a',siblingIndex:0,taskId}),/可能有人切了标签/);
});
test('prefab tools confirm what happened and do not assume the node kept its uuid',async()=>{
 const scope=['assets/new/V.prefab','assets/new/V.prefab.meta'];
 const replaced=await prefabFixture({paths:scope,replaced:true}).tools.call('creator_prefab_create',{uuid:'plain',target:'db://assets/new/V.prefab',taskId});assert.equal(replaced.node,'plain-2');
 await assert.rejects(prefabFixture({paths:scope,notInstance:true}).tools.call('creator_prefab_create',{uuid:'plain',target:'db://assets/new/V.prefab',taskId}),/已写盘.*没有变成它的实例/);
 const leftover={disk:()=>({hash:async()=>'sha',mtime:async()=>null,exists:async url=>url.endsWith('.meta')})};
 await assert.rejects(prefabFixture({paths:scope,...leftover}).tools.call('creator_prefab_create',{uuid:'plain',target:'db://assets/new/V.prefab',taskId}),/已存在/);
 await assert.rejects(prefabFixture({stayLinked:true}).tools.call('creator_prefab_instance',{uuid:'root',action:'unlink',taskId}),/没有解除/);
 const same={disk:()=>({hash:async()=>'sha',mtime:async()=>null,exists:async()=>false})};
 const nothing=await prefabFixture({paths:applyScope,...same}).tools.call('creator_prefab_instance',{uuid:'inner',action:'apply',taskId});assert.match(nothing.warning,/没有变化/);assert.equal(nothing.applied,false);assert.doesNotMatch(nothing.note,/影响所有引用/);
 const changed={disk:written=>({hash:async()=>written()?'after':'before',mtime:async()=>null,exists:async()=>false})};
 assert.equal((await prefabFixture({paths:applyScope,...changed}).tools.call('creator_prefab_instance',{uuid:'inner',action:'apply',taskId})).warning,undefined);
 // apply-prefab answers false even when it wrote the asset; only the file tells.
 assert.equal((await prefabFixture({paths:applyScope,result:false,...changed}).tools.call('creator_prefab_instance',{uuid:'inner',action:'apply',taskId})).warning,undefined);
 assert.match((await prefabFixture({paths:applyScope,result:false,...same}).tools.call('creator_prefab_instance',{uuid:'inner',action:'apply',taskId})).warning,/没有变化/);
 await assert.rejects(prefabFixture({paths:applyScope,noDisk:true}).tools.call('creator_prefab_instance',{uuid:'inner',action:'apply',taskId}),/拒绝了这个操作/,'with no file to read the answer is all there is');
 await assert.rejects(prefabFixture({result:false}).tools.call('creator_prefab_instance',{uuid:'inner',action:'revert',taskId}),/拒绝了这个操作：revert/);
 await assert.rejects(prefabFixture().tools.call('creator_prefab_instance',{uuid:'inner',action:'unlink',taskId}),/要传实例根节点：root/,'a node inside the instance never unlinks more than was named');
 // Apply writes the asset at once, so an asset newer on disk than Creator knows is not written over.
 const file=Date.now(),behind={assetMtime:file-60000,disk:()=>({hash:async()=>'before',mtime:async()=>file,exists:async()=>false,read:async()=>null})};
 const pulled=prefabFixture({paths:applyScope,...behind});
 await assert.rejects(pulled.tools.call('creator_prefab_instance',{uuid:'root',action:'apply',taskId}),error=>{assert.equal(error.constructor.name,'ConflictBeforeWrite');assert.match(error.message,/creator_assets_refresh/);return true;});assert.ok(!pulled.calls.some(c=>c[1]==='apply-prefab'));
 // Whatever a prefab action did, the save afterwards still compares the file with what it was when the edit started.
 let sha='start';const edited=prefabFixture({disk:()=>({hash:async()=>sha,mtime:async()=>null,exists:async()=>false,read:async()=>null})});
 await edited.tools.call('creator_prefab_instance',{uuid:'root',action:'revert',taskId});sha='changed outside';
 await assert.rejects(edited.tools.call('creator_scene_save',{taskId}),/被改动/);
 assert.match((await prefabFixture().tools.call('creator_prefab_instance',{uuid:'inner',action:'revert',taskId})).note,/重新读取节点树.*creator_scene_save/);
});
test('a failing recording never hides the original error, and the edit is still remembered',async()=>{
 const host=(over)=>{const calls=[];let dirty=false;return {calls,set dirty(v){dirty=v;},request:async(channel,message,...args)=>{calls.push(message);
   if(over[message])throw Error(over[message]);
   if(message==='query-current-scene')return sceneId;if(message==='query-asset-info')return {uuid:sceneId,url:'db://assets/main.scene'};
   if(message==='query-dirty')return dirty;if(message==='begin-recording')return 'r';if(message==='end-recording')return true;if(message==='cancel-recording')return true;
   if(message==='query-node-tree')return {uuid:'scene',name:'main',type:'cc.Scene',children:[{uuid:'canvas',name:'Canvas',type:'cc.Node',children:[]}]};
   if(message==='create-node')return over.noUuid?null:'n';if(message==='set-property')return true;if(message==='query-node')return {__comps__:[]};
   throw Error('unexpected '+message);},assertIdle(){},taskPaths:async()=>['assets/main.scene']};};
 const rejected=host({noUuid:true,'cancel-recording':'ipc down'});
 await assert.rejects(new SceneTools(rejected,tools).call('creator_node_create',{parent:'canvas',name:'x',taskId}),error=>{assert.equal(error.constructor.name,'RejectedBeforeWrite');assert.match(error.message,/没有创建新节点.*录制没有正常结束.*ipc down/);return true;});
 const late=host({'end-recording':'ipc down'});
 await assert.rejects(new SceneTools(late,tools).call('creator_property_set',{uuid:'canvas',path:'active',value:true,type:'Boolean',taskId}),error=>{assert.equal(error.constructor.name,'Error');assert.match(error.message,/属性已修改.*录制没有正常结束/);return true;});
 const failing=host({'set-property':'scene gone','end-recording':'ipc down'});
 await assert.rejects(new SceneTools(failing,tools).call('creator_property_set',{uuid:'canvas',path:'active',value:true,type:'Boolean',taskId}),/scene gone.*录制没有正常结束/);
 // An edit that went through keeps its baseline even when the rest of the call failed, so the save check still works.
 let disk='sha-1';const partial=host({'end-recording':'ipc down'});const tool=new SceneTools(partial,tools,{hash:async()=>disk,mtime:async()=>null,exists:async()=>false});
 await assert.rejects(tool.call('creator_property_set',{uuid:'canvas',path:'active',value:true,type:'Boolean',taskId}));partial.dirty=true;disk='sha-2';
 await assert.rejects(tool.call('creator_scene_save',{taskId}),/被改动/);
});
test('tabs the tools opened themselves are not treated as switched, and closing keeps other tasks protected',async()=>{
 const f=structure();await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});
 f.current='other-id';f.tools.opened('other-id');
 assert.ok(await f.tools.call('creator_scene_save',{taskId}),'opened by the tools');
 const scoped=structure();await scoped.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});scoped.current='elsewhere';
 scoped.calls.length=0;
 await assert.rejects(scoped.tools.call('creator_scene_save',{taskId}),/切回去/,'a switched tab is reported before anything about the task scope');
});
test('a late change notice from a save keeps the baseline of the next edit',async()=>{
 let disk='sha-1';const f=structure({disk:{hash:async()=>disk,mtime:async()=>null,exists:async()=>false}});
 await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});
 await f.tools.call('creator_scene_save',{taskId});disk='sha-2';f.dirty=false;
 await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:0,taskId});
 await f.tools.assetChanged(sceneId);
 disk='sha-3';await assert.rejects(f.tools.call('creator_scene_save',{taskId}),/被改动/);
 // The same notice while the scene still reads clean: the file is the one the edit started from, so nothing is dropped.
 let file='sha-1';const g=structure({disk:{hash:async()=>file,mtime:async()=>null,exists:async()=>false}});
 await g.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});g.dirty=false;await g.tools.assetChanged(sceneId);g.dirty=true;
 file='sha-2';await assert.rejects(g.tools.call('creator_scene_save',{taskId}),/被改动/);
});
test('a long tree stops before the reply limit and says so',async()=>{
 const f=structure();f.find('a').node.children=Array.from({length:3000},(_,i)=>({uuid:'x'+i,name:'node-with-a-rather-long-name-'+i,type:'cc.Node',children:[]}));
 const out=await f.tools.call('creator_scene_tree',{limit:2000});assert.equal(out.truncated,true);assert.ok(JSON.stringify(out).length<256*1024);
});
test('an add refused with an error names the reason and what is there',async()=>{
 const f=fixture({fail:'create-component'});
 await assert.rejects(f.tools.call('creator_component_add',{uuid:child,component:'cc.Sprite',taskId}),error=>{assert.equal(error.constructor.name,'RejectedBeforeWrite');assert.match(error.message,/同类或互斥组件.*scene refused.*cc\.Label/);return true;});
});
test('a save says which references to nodes or components the file no longer holds, and when nothing was written',async()=>{
 const file=cleared=>JSON.stringify([{__type__:'cc.Prefab',data:{__id__:1}},{__type__:'cc.Node',_name:'Root',_parent:null,_children:[{__id__:2}],_components:[{__id__:3}]},{__type__:'cc.Node',_name:'Bg',_parent:{__id__:1},_children:[],_components:[]},{__type__:'Mail',node:{__id__:1},received:cleared?null:{__id__:2}}]);
 let text=file(false);const disk={hash:async()=>'sha-'+text.length,mtime:async()=>null,exists:async()=>true,read:async()=>text};
 const f=structure({disk,onSave:()=>{text=file(true);}});
 await f.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});
 const out=await f.tools.call('creator_scene_save',{taskId});
 assert.equal(out.saved,true);assert.match(out.warning,/1 个原来指向节点或组件的引用变成了空：Root 的 Mail\.received（原来是 node:Root\/Bg）.*creator_prefab_diff/);
 assert.deepEqual(out.referenceCheck,{status:'compared',scope:'samePathComponentNodeReferences',total:1,truncated:false,comparedComponents:1,unmatchedComponents:0});
 assert.deepEqual(out.clearedReferences,[{node:'Root',component:'Mail',property:'received',was:'node:Root/Bg'}]);
 // A file that cannot be compared never fails the save.
 let junk='[]';const odd=structure({disk:{hash:async()=>junk,mtime:async()=>null,exists:async()=>true,read:async()=>junk},onSave:()=>{junk='not json';}});
 await odd.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});
 const kept=await odd.tools.call('creator_scene_save',{taskId});assert.equal(kept.saved,true);assert.equal(kept.clearedReferences,undefined);
 assert.equal(kept.referenceCheck.status,'skipped');assert.match(kept.referenceCheck.reason,/JSON/);assert.match(kept.warning,/引用未检查/);
 for(const missingBefore of [true,false]){
  let saved=false;
  const missing=structure({disk:{hash:async()=>saved?'after':'before',mtime:async()=>null,exists:async()=>true,read:async()=>saved===missingBefore?file(saved):null},onSave:()=>{saved=true;}});
 await missing.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});
  const result=await missing.tools.call('creator_scene_save',{taskId});
  assert.equal(result.saved,true);assert.equal(result.referenceCheck.status,'skipped');
  assert.match(result.referenceCheck.reason,missingBefore?/保存前/:/保存后/);assert.equal(result.clearedReferences,undefined);
 }
 // Edits made through the tools that leave the file as it was are worth saying.
 const noop=structure({disk:fakeDisk(async()=>'same')});await noop.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});
 // Creator marks a scene unsaved for edits that change nothing, so a file left as it was is said, not warned about.
 const same=await noop.tools.call('creator_scene_save',{taskId});assert.equal(same.unchanged,true);assert.deepEqual(same.referenceCheck,{status:'unchanged'});assert.deepEqual((await noop.tools.call('creator_scene_save',{taskId})).referenceCheck,{status:'notSaved'});assert.equal(same.warning,undefined);assert.match(same.note,/文件内容和保存前一样/);
 let there='x';const lost=structure({disk:fakeDisk(async()=>there),onSave:()=>{there=null;}});
 await lost.tools.call('creator_node_move',{uuid:'a',siblingIndex:1,taskId});
 await assert.rejects(lost.tools.call('creator_scene_save',{taskId}),error=>{assert.match(error.message,/磁盘上读不到/);assert.equal(error.constructor.name,'Error');return true;});
});

test('an open scene outside the given task is added to it and the reply says so; the tab-switch guard still applies',async()=>{
 const f=fixture();const extended=[];
 f.tools.host.extendTask=async(id,paths)=>{extended.push({id,paths});return paths;};
 const created=await f.tools.call('creator_node_create',{parent:root,name:'X',taskId:'task-2'});
 assert.equal(created.created,'new-1');assert.equal(extended.length,1);assert.equal(extended[0].id,'task-2');
 assert.deepEqual(created.taskScopeExtended.added,extended[0].paths);assert.match(created.taskScopeExtended.note,/自动加入任务/);
 await assert.rejects(f.tools.call('creator_node_create',{parent:root,name:'Y',taskId:'task-9'}),/任务不存在/);
});
