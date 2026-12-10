const test=require('node:test'),assert=require('node:assert/strict');
const {parseSerialized,diffSerialized,decompressUuid,collectReferences,clearedReferences}=require('../dist/prefab-diff');
const {compressUuid}=require('../dist/creator-tools');
const node=(name,parent,children,components,prefab,extra={})=>({__type__:'cc.Node',_name:name,_parent:parent,_children:children,_components:components,_prefab:prefab,_id:'',_active:true,...extra});
const info=(root,fileId,asset='pf-1')=>({__type__:'cc.PrefabInfo',root:{__id__:root},asset:{__uuid__:asset},fileId});
function left(){return [
 {__type__:'cc.Prefab',data:{__id__:1}},
 node('Root',null,[{__id__:2},{__id__:4}],[{__id__:6}],{__id__:7},{_lpos:{__type__:'cc.Vec3',x:0,y:0,z:0}}),
 node('Title',{__id__:1},[],[{__id__:3}],{__id__:8},{_lpos:{__type__:'cc.Vec3',x:10,y:20,z:0}}),
 {__type__:'cc.Label',node:{__id__:2},_string:'Hello',_fontSize:32,_color:{__type__:'cc.Color',r:255,g:255,b:255,a:255}},
 node('Icon',{__id__:1},[],[{__id__:5}],{__id__:9}),
 {__type__:'cc.Sprite',node:{__id__:4},_spriteFrame:{__uuid__:'aaaa',__expectedType__:'cc.SpriteFrame'}},
 {__type__:'6a3b2cRsAt1Yk3f8sdf9sK',node:{__id__:1},target:{__id__:2},speed:1},
 info(1,'rootfile'),info(2,'titlefile'),info(4,'iconfile')];}
function withoutIcon(){return [
 {__type__:'cc.Prefab',data:{__id__:1}},
 node('Root',null,[{__id__:2}],[{__id__:4}],{__id__:5},{_lpos:{__type__:'cc.Vec3',x:0,y:0,z:0}}),
 node('Title',{__id__:1},[],[{__id__:3}],{__id__:6},{_lpos:{__type__:'cc.Vec3',x:10,y:20,z:0}}),
 {__type__:'cc.Label',node:{__id__:2},_string:'Hello',_fontSize:32,_color:{__type__:'cc.Color',r:255,g:255,b:255,a:255}},
 {__type__:'6a3b2cRsAt1Yk3f8sdf9sK',node:{__id__:1},target:{__id__:2},speed:1},
 info(1,'rootfile'),info(2,'titlefile')];}
function right(){const r=left();
 r[1]._children=[{__id__:2},{__id__:10}];r[1]._active=false;
 r[2]._name='Header';r[2]._children=[{__id__:4}];
 r[3]._string='Hi';
 r[4]._parent={__id__:2};
 r[5]._spriteFrame={__uuid__:'bbbb',__expectedType__:'cc.SpriteFrame'};
 r[6].target={__id__:4};
 r.push(node('Extra',{__id__:1},[],[{__id__:11}],{__id__:12}),{__type__:'cc.UITransform',node:{__id__:10},_contentSize:{__type__:'cc.Size',width:100,height:50}},info(10,'extrafile'));
 return r;}
test('nodes are paired by path then by stable id, so renames and moves are not reported as remove plus add',()=>{
 const diff=diffSerialized(left(),right(),{labelType:type=>type.startsWith('cc.')?undefined:'Mover',labelAsset:uuid=>({aaaa:'icon_old.png',bbbb:'icon_new.png'})[uuid]});
 assert.deepEqual(diff.nodes,[{kind:'renamed',path:'Root/Header',from:'Root/Title'},{kind:'moved',path:'Root/Header/Icon',from:'Root/Icon'},{kind:'added',path:'Root/Extra'}]);
 assert.deepEqual(diff.components,[{kind:'added',node:'Root/Extra',type:'cc.UITransform'}]);
 const props=diff.properties.map(p=>[p.node,p.component??'',p.property,p.before,p.after]);
 assert.deepEqual(props,[
  ['Root','','_active',true,false],
  ['Root','Mover','target','node:Root/Title','node:Root/Header/Icon'],
  ['Root/Header','','_name','Title','Header'],
  ['Root/Header','cc.Label','_string','Hello','Hi'],
  ['Root/Header/Icon','cc.Sprite','_spriteFrame','asset:icon_old.png','asset:icon_new.png'],
 ]);
 assert.deepEqual(diff.assets.map(a=>[a.uuid,a.label??null,a.before,a.after]),[['aaaa','icon_old.png',1,0],['bbbb','icon_new.png',0,1],['pf-1',null,3,4]]);
 assert.equal(diff.left.nodes,3);assert.equal(diff.right.nodes,4);assert.equal(diff.right.components,4);assert.equal(diff.truncated,false);
 assert.equal(diff.summary,'节点 +1 −0 移动 1 改名 1；组件 +1 −0；属性改动 5；资源引用变化 3');
});
test('removed nodes, limits, prefab overrides and parsing errors',()=>{
 const removed=diffSerialized(left(),withoutIcon());
 assert.deepEqual(removed.nodes,[{kind:'removed',path:'Root/Icon'}]);assert.deepEqual(removed.components,[{kind:'removed',node:'Root/Icon',type:'cc.Sprite'}]);
 assert.deepEqual(removed.properties,[]);assert.deepEqual(removed.assets,[{uuid:'aaaa',before:1,after:0},{uuid:'pf-1',before:3,after:2}]);
 const cut=diffSerialized(left(),right(),{limit:2});assert.equal(cut.properties.length,2);assert.equal(cut.truncated,true);assert.match(cut.summary,/属性改动 2\+/);
 // A prefab instance override is reported as one property per target and path.
 const c=left(),d=left();
 for(const side of [c,d]){side[8].instance={__id__:side.length};side.push({__type__:'cc.PrefabInstance',propertyOverrides:[{__id__:side.length+1}],mountedChildren:[]},{__type__:'cc.PropertyOverrideInfo',targetInfo:{__id__:side.length+2},propertyPath:['_string'],value:'A'},{__type__:'cc.TargetInfo',localID:['label1']});}
 d[d.length-2].value='B';
 const override=diffSerialized(c,d);
 assert.deepEqual(override.properties,[{node:'Root/Title',property:'override:label1:_string',before:'A',after:'B'}]);
 assert.throws(()=>parseSerialized('{'),/不是合法的 JSON/);assert.throws(()=>parseSerialized('{"a":1}'),/序列化数组/);
 assert.deepEqual(collectReferences([left(),right()]),{uuids:['aaaa','pf-1','bbbb'],types:['6a3b2cRsAt1Yk3f8sdf9sK']});
});
test('compressed script class ids decompress back to the asset uuid',()=>{
 const uuid='a073e4f2-9c57-41c5-a3bd-89862760784e';
 assert.equal(compressUuid(uuid).length,23);assert.equal(compressUuid(uuid,true).length,22);assert.equal(decompressUuid(compressUuid(uuid)),uuid);assert.equal(decompressUuid(compressUuid(uuid,true)),uuid);
 assert.equal(compressUuid(uuid,true),'a0'+Buffer.from('73e4f29c5741c5a3bd89862760784e','hex').toString('base64'),'the short form is plain base64 of the remaining bytes');
 assert.equal(decompressUuid('cc.Sprite'),null);assert.equal(decompressUuid('zz'),null);assert.equal(decompressUuid('86cefAWukVE77lEwgfFdYeD'),'86cef016-ba45-44ef-b944-c207c5758783','a real component class id from TournamentDetailsView.prefab (UIButton.ts)');
});

// A scene with a prefab instance whose root has no _name (the name lives in the prefab asset) and two components
// mounted on the instance: one on the instance root, one on a node inside the prefab.
function sceneWithInstance({speed=20,extra=true}={}){
 const o=[
  {__type__:'cc.SceneAsset',scene:{__id__:1}},
  {__type__:'cc.Scene',_name:'main',_parent:null,_children:[{__id__:2}],_components:[],_prefab:null,_id:'scene'},
  {__type__:'cc.Node',_parent:{__id__:1},_children:[],_components:[],_prefab:{__id__:3},_id:''},
  {__type__:'cc.PrefabInfo',root:{__id__:2},asset:{__uuid__:'pf-islands'},fileId:'rootfile',instance:{__id__:4}},
  {__type__:'cc.PrefabInstance',fileId:'inst',propertyOverrides:[],mountedChildren:[],mountedComponents:[{__id__:5}]},
  {__type__:'cc.MountedComponentsInfo',targetInfo:{__id__:6},components:[{__id__:7}]},
  {__type__:'cc.TargetInfo',localID:['rootfile']},
  {__type__:'625844CvzxKWaRjNjPuFJ84',node:{__id__:2},_enabled:true,__prefab:null,speed,paused:false,_id:'spin'}];
 if(extra){o[4].mountedComponents.push({__id__:8});o.push({__type__:'cc.MountedComponentsInfo',targetInfo:{__id__:9},components:[{__id__:10}]},{__type__:'cc.TargetInfo',localID:['childfile']},{__type__:'cc.Label',node:{__id__:2},_string:'Hi',_id:'label'});}
 return o;}
test('components mounted on a prefab instance are compared, added and removed like ordinary components',()=>{
 const options={labelAsset:uuid=>uuid==='pf-islands'?'models/islands.prefab':undefined,labelType:type=>type==='625844CvzxKWaRjNjPuFJ84'?'Spin':undefined};
 const changed=diffSerialized(sceneWithInstance(),sceneWithInstance({speed:45}),options);
 assert.deepEqual(changed.properties,[{node:'main/islands',component:'Spin',property:'speed',before:20,after:45}],'a mounted script field change is a property change on the instance');
 assert.deepEqual(changed.nodes,[]);assert.deepEqual(changed.components,[]);assert.equal(changed.right.components,2,'mounted components count as components');
 const removed=diffSerialized(sceneWithInstance(),sceneWithInstance({extra:false}),options);
 assert.deepEqual(removed.components,[{kind:'removed',node:'main/islands/[childfile]',type:'cc.Label'}],'a target inside the prefab is shown by its local id');
 const added=diffSerialized(sceneWithInstance({extra:false}),sceneWithInstance(),options);
 assert.deepEqual(added.components,[{kind:'added',node:'main/islands/[childfile]',type:'cc.Label'}]);
 const unnamed=diffSerialized(sceneWithInstance(),sceneWithInstance({speed:45}));
 assert.deepEqual(unnamed.properties.map(p=>[p.node,p.component]),[['main/','625844CvzxKWaRjNjPuFJ84']],'without asset labels the path and type stay raw but the change is still found');
});
// Instance roots as Creator writes them: no _name and no _id, one PrefabInfo fileId for every instance of a prefab (it
// is the fileId of that prefab's root), and a PrefabInstance fileId of their own.
function hostWith(places,plain=[]){
 const o=[{__type__:'cc.Prefab',data:{__id__:1}},{__type__:'cc.Node',_name:'Host',_parent:null,_children:[],_components:[],_prefab:{__id__:2},_id:''},{__type__:'cc.PrefabInfo',root:{__id__:1},asset:{__id__:0},fileId:'hostfile',instance:null}];
 const parents={},add=(name,parent,fileId)=>{const id=o.length;o.push({__type__:'cc.Node',_name:name,_parent:{__id__:parent},_children:[],_components:[],_prefab:{__id__:id+1},_id:''},{__type__:'cc.PrefabInfo',root:{__id__:1},asset:{__id__:0},fileId,instance:null});o[parent]._children.push({__id__:id});return id;};
 for(const name of ['A','B','C','D'])parents[name]=add(name,1,'file'+name);
 for(const {where,name,fileId} of plain)add(name,parents[where],fileId);
 for(const {where,inst,x=0,asset='q-uuid',shared='qroot'} of places){
  const id=o.length;
  o.push({__type__:'cc.Node',_objFlags:0,_parent:{__id__:parents[where]},_prefab:{__id__:id+1},__editorExtras__:{}},
   {__type__:'cc.PrefabInfo',root:{__id__:id},asset:{__uuid__:asset,__expectedType__:'cc.Prefab'},fileId:shared,instance:{__id__:id+2},targetOverrides:null},
   {__type__:'cc.PrefabInstance',fileId:inst,prefabRootNode:{__id__:1},mountedChildren:[],mountedComponents:[],propertyOverrides:[{__id__:id+3}],removedComponents:[]},
   {__type__:'CCPropertyOverrideInfo',targetInfo:{__id__:id+4},propertyPath:['position'],value:{__type__:'cc.Vec3',x,y:0,z:0}},
   {__type__:'cc.TargetInfo',localID:[shared]});
  o[parents[where]]._children.push({__id__:id});
 }
 return o;
}
const named={labelAsset:uuid=>({'q-uuid':'x/Q.prefab'})[uuid]};
test('instances of one prefab are told apart by their own instance id, not by the id they share',()=>{
 const replaced=diffSerialized(hostWith([{where:'A',inst:'i1',x:1},{where:'B',inst:'i2',x:2}]),hostWith([{where:'B',inst:'i2',x:2},{where:'C',inst:'i3',x:9}]),named);
 assert.deepEqual(replaced.nodes,[{kind:'added',path:'Host/C/Q'},{kind:'removed',path:'Host/A/Q'}],'one instance deleted and another added is not a move');assert.deepEqual(replaced.properties,[]);
 const moved=diffSerialized(hostWith([{where:'A',inst:'i1',x:1},{where:'B',inst:'i2',x:2}]),hostWith([{where:'C',inst:'i1',x:1},{where:'D',inst:'i2',x:2}]),named);
 assert.deepEqual(moved.nodes,[{kind:'moved',path:'Host/C/Q',from:'Host/A/Q'},{kind:'moved',path:'Host/D/Q',from:'Host/B/Q'}]);assert.deepEqual(moved.properties,[],'each instance is compared with itself');
});
test('a node made into a prefab is still the same node',()=>{
 const made=diffSerialized(hostWith([],[{where:'A',name:'gold',fileId:'goldfile'}]),hostWith([{where:'A',inst:'i9',shared:'goldfile'}]),named);
 assert.deepEqual(made.nodes,[{kind:'renamed',path:'Host/A/Q',from:'Host/A/gold'}]);
 const other=diffSerialized(hostWith([],[{where:'A',name:'gold',fileId:'goldfile'}]),hostWith([{where:'B',inst:'i9',shared:'elsewhere'}]),named);
 assert.deepEqual(other.nodes,[{kind:'added',path:'Host/B/Q'},{kind:'removed',path:'Host/A/gold'}]);
});
function referring(){return [
 {__type__:'cc.Prefab',data:{__id__:1}},
 node('Root',null,[{__id__:2}],[{__id__:4}],{__id__:6}),
 node('Bg',{__id__:1},[],[{__id__:3}],{__id__:7}),
 {__type__:'cc.Sprite',node:{__id__:2}},
 {__type__:'Mail',node:{__id__:1},received:{__id__:2},icon:{__id__:3},items:[{__id__:2},{__id__:3}],events:[{__id__:5}],unset:null,frame:{__uuid__:'aaaa'},count:3},
 {__type__:'cc.ClickEvent',target:{__id__:2},handler:'go'},
 info(1,'rootfile'),info(2,'bgfile')];}
test('references a newer version of the file holds as null are found, unless a target override carries them',()=>{
 const before=referring(),after=referring();
 after[4].received=null;after[4].icon=null;after[4].items=[null,{__id__:3}];after[5].target=null;after[4].frame=null;after[4].count=0;
 const found=clearedReferences(before,after);
 assert.equal(found.total,4,'asset references and plain values are not node references');
 assert.deepEqual(found.items,[{node:'Root',component:'Mail',property:'received',was:'node:Root/Bg'},{node:'Root',component:'Mail',property:'icon',was:'component:Root/Bg#cc.Sprite'},{node:'Root',component:'Mail',property:'items.0',was:'node:Root/Bg'},{node:'Root',component:'Mail',property:'events.0.target',was:'node:Root/Bg'}]);
 // A reference into a nested prefab instance is stored as a target override, with the property itself null.
 const carried=[...after,{__type__:'cc.TargetOverrideInfo',source:{__id__:4},sourceInfo:null,propertyPath:['received'],target:{__id__:2},targetInfo:null},{__type__:'cc.TargetOverrideInfo',source:{__id__:4},sourceInfo:null,propertyPath:['items','0'],target:{__id__:2},targetInfo:null}];
 assert.deepEqual(clearedReferences(before,carried).items.map(item=>item.property),['icon','events.0.target']);
 assert.equal(clearedReferences(before,referring()).total,0);
 const few=clearedReferences(before,after,2);assert.equal(few.items.length,2);assert.equal(few.total,4);
 const renamed=referring();renamed[1]._name='Other';renamed[4].received=null;const moved=clearedReferences(before,renamed);assert.equal(moved.total,0);assert.equal(moved.comparedComponents,0);assert.equal(moved.unmatchedComponents,2,'the moved owners were not compared');
});
