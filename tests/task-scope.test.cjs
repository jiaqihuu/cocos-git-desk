const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { GitDesk } = require('../dist/git');
const { AgentBridge } = require('../dist/agent');
const git = (cwd, ...args) => execFileSync('git', args, {cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
async function fixture(t) {
    const base=await fs.mkdtemp(path.resolve(__dirname,'../.cache/task-scope-')),repo=path.join(base,'repo');
    await fs.mkdir(repo);t.after(()=>fs.rm(base,{recursive:true,force:true}));
    git(repo,'init','-b','dev');git(repo,'config','user.name','Fixture');git(repo,'config','user.email','fixture@example.invalid');
    await fs.writeFile(path.join(repo,'existing.txt'),'base\n');git(repo,'add','.');git(repo,'commit','-m','base');
    const service=new GitDesk(repo,path.join(base,'cache'),{checkEditor:async()=>{},beforeWorktreeChange:async()=>{},afterWorktreeChange:async()=>{}});
    const agent=new AgentBridge(service,async()=>({}));
    const call=(op,args={})=>agent.handle('.',{kind:'agent',protocol:1,op,...args});
    return {base,repo,service,agent,call};
}
// Explicit settings override the release default.
async function strict(f){await fs.mkdir(path.join(f.base,'cache'),{recursive:true});await fs.writeFile(path.join(f.base,'cache','agent-settings.json'),JSON.stringify({reviewPolicy:'strict'}));}

async function tiered(f){await fs.mkdir(path.join(f.base,'cache'),{recursive:true});await fs.writeFile(path.join(f.base,'cache','agent-settings.json'),JSON.stringify({reviewPolicy:'tiered'}));}
test('task baseline survives reload; unchanged existing edits and mixed same-status bytes remain distinct',async t=>{
    const f=await fixture(t);await fs.writeFile(path.join(f.repo,'existing.txt'),'user edit\n');
    const task=await f.service.scopeStart('.','task',['own.txt']);
    await fs.writeFile(path.join(f.repo,'own.txt'),'new\n');
    let review=await f.service.scopeReview('.',task.id,[]);
    assert.equal(review.files.find(x=>x.path==='existing.txt').classification,'preExisting');
    assert.equal(review.files.find(x=>x.path==='own.txt').classification,'observedSinceStart');
    await fs.writeFile(path.join(f.repo,'existing.txt'),'user plus AI\n');
    review=await f.service.scopeReview('.',task.id,[]);
    assert.equal(review.files.find(x=>x.path==='existing.txt').classification,'mixed');
    const reloaded=new GitDesk(f.repo,path.join(f.base,'cache'),{checkEditor:async()=>{}});
    assert.equal((await reloaded.scopeList('.'))[0].id,task.id);
    assert.equal((await reloaded.scopeReview('.',task.id,[])).files.find(x=>x.path==='existing.txt').classification,'mixed');
});
test('commit check inspects entire index and rejects outside scope, related meta and baseline contamination without writes',async t=>{
    const f=await fixture(t);await strict(f);await fs.writeFile(path.join(f.repo,'existing.txt'),'user edit\n');
    const task=await f.service.scopeStart('.','task',['own.txt','own.txt.meta','existing.txt']);
    await fs.writeFile(path.join(f.repo,'own.txt'),'new');await fs.writeFile(path.join(f.repo,'own.txt.meta'),'meta');git(f.repo,'add','own.txt','existing.txt');
    const before=git(f.repo,'diff','--cached','--raw');
    let review=await f.service.scopeReview('.',task.id);
    assert(review.blockers.some(x=>x.code==='RELATED_PATH_MISSING'));
    assert(review.blockers.some(x=>x.code==='MIXED_CHANGES'));
    await fs.writeFile(path.join(f.repo,'outside.txt'),'other');git(f.repo,'add','outside.txt');
    review=await f.service.scopeReview('.',task.id);
    assert(review.blockers.some(x=>x.code==='OUTSIDE_SCOPE'));
    assert.notEqual(git(f.repo,'diff','--cached','--raw'),before);
    const checked=await f.call('commitCheck',{id:task.id});assert.equal(checked.ok,true);assert.equal(checked.data.result.canProceed,false);
    const status=(await f.service.snapshot(true)).repositories[0];
    const result=await f.call('prepare',{taskId:task.id,operation:{action:'commit',version:status.version,message:'scoped'}});
    assert.equal(result.ok,false);assert.equal(result.code,'SCOPE_BLOCKED');assert.equal(git(f.repo,'log','-1','--format=%s'),'base');
});
test('scoped prepare binds actual expanded paths and rejects byte changes before execute; valid scoped commit works',async t=>{
    const f=await fixture(t),task=await f.service.scopeStart('.','task',['own.txt']);await fs.writeFile(path.join(f.repo,'own.txt'),'new');
    let status=(await f.service.snapshot(true)).repositories[0];
    let prepared=await f.call('prepare',{taskId:task.id,operation:{action:'stage',version:status.version,paths:['own.txt']}});
    assert.equal(prepared.ok,true,JSON.stringify(prepared));
    await fs.writeFile(path.join(f.repo,'own.txt'),'changed after preview');
    let result=await f.call('execute',{token:prepared.data.result.plan.token,digest:prepared.data.result.digest});
    assert.equal(result.ok,false);assert.equal(result.code,'SCOPE_CHANGED');assert.equal(git(f.repo,'diff','--cached','--name-only'),'');
    git(f.repo,'add','own.txt');status=(await f.service.snapshot(true)).repositories[0];
    prepared=await f.call('prepare',{taskId:task.id,operation:{action:'commit',version:status.version,message:'scoped'}});
    assert.equal(prepared.ok,true,JSON.stringify(prepared));
    result=await f.call('execute',{token:prepared.data.result.plan.token,digest:prepared.data.result.digest});assert.equal(result.ok,true);
    for(let n=0;n<200&&f.service.task()?.status==='running';n++)await new Promise(r=>setTimeout(r,10));
    assert.equal(f.service.task().status,'success',f.service.task().log);assert.equal(git(f.repo,'log','-1','--format=%s'),'scoped');
    assert.equal((await f.service.scopeReview('.',task.id)).headChanged,true);
    assert.equal((await f.service.scopeReview('.',task.id)).canContinue,true);
});
test('task scopes reject traversal, missing IDs and wrong repository; submodule pointers require explicit permission',async t=>{
    const {TaskScopeStore}=require('../dist/task-scope');const f=await fixture(t);
    await assert.rejects(f.service.scopeStart('.','bad',['../escape']));
    const store=new TaskScopeStore(path.join(f.base,'scopes'),f.repo);
    const state={repo:'.',head:'a',branch:'dev',version:'v',files:[]};const task=await store.start(state,'pointer',['module']);
    const current={...state,files:[{path:'module',index:'M',worktree:' ',submodule:true,conflict:false,fingerprint:'a'.repeat(64)}]};
    assert((await store.review(current,task.id)).blockers.some(x=>x.code==='SUBMODULE_POINTER'));
    assert.equal((await store.review(current,task.id,undefined,true)).canProceed,true);
    await assert.rejects(store.review({...current,repo:'module'},task.id));
    await assert.rejects(store.review(current,'../escape'));
    const old={path:'old.txt',index:' ',worktree:'M',conflict:false,submodule:false,fingerprint:'b'.repeat(64)};
    const renameTask=await store.start({...state,files:[old]},'rename',['old.txt','new.txt']);
    const renamed={...old,path:'new.txt',oldPath:'old.txt',index:'R',fingerprint:'c'.repeat(64)};
    assert.equal((await store.review({...state,files:[renamed]},renameTask.id)).files[0].classification,'mixed');
});
test('backend-expanded meta scope is checked before any staging',async t=>{
    const f=await fixture(t),task=await f.service.scopeStart('.','asset',['own.txt']);
    await fs.writeFile(path.join(f.repo,'own.txt'),'new');await fs.writeFile(path.join(f.repo,'own.txt.meta'),'meta');
    const status=(await f.service.snapshot(true)).repositories[0];
    const plan=await f.call('prepare',{taskId:task.id,operation:{action:'stage',version:status.version,paths:['own.txt']}});
    assert.equal(plan.ok,false);assert.equal(plan.code,'SCOPE_BLOCKED');assert.match(plan.error,/own.txt.meta/);
    assert.equal(git(f.repo,'diff','--cached','--name-only'),'');
});

test('expired HEAD and branch baselines are archived intact and stop consuming repository capacity',async t=>{
    const {TaskScopeStore}=require('../dist/task-scope'),f=await fixture(t),cache=path.join(f.base,'capacity');
    const store=new TaskScopeStore(cache,f.repo),state={repo:'.',head:'old',branch:'dev',version:'v',files:[]};
    const old=[];
    for(let n=0;n<32;n++) old.push(await store.start(state,'old '+n,['own.txt']));
    const source=path.join(cache,'agent-tasks'),before=await fs.readFile(path.join(source,old[0].id+'.json'));
    const other=await store.start({...state,repo:'module'},'other repo',['own.txt']);
    assert.equal((await fs.readdir(source)).length,33);
    const current={...state,head:'new'};
    await store.start(current,'new HEAD',['own.txt']);
    assert.equal((await store.list('.',current)).length,1);
    assert.equal((await store.list('module',state))[0].id,other.id);
    const archived=path.join(cache,'agent-task-archives','expired');
    assert.equal((await fs.readdir(archived)).length,32);
    assert.deepEqual(await fs.readFile(path.join(archived,old[0].id+'.json')),before);
    await assert.rejects(store.review(current,old[0].id,[]),/ENOENT/);
    // 只在锚点提交上换分支：提交历史没变，任务照常延续，不归档；换分支同时 HEAD 也变了才过期。
    assert.equal((await store.list('.',{...current,branch:'feature'}))[0].canContinue,true);
    assert.equal((await store.list('.',{...current,branch:''}))[0].canContinue,false);
    const moved={...current,head:'newer',branch:'feature'};
    const branchTask=await store.start(moved,'new branch',['own.txt']);
    assert.equal((await store.list('.'))[0].id,branchTask.id);
    assert.equal((await fs.readdir(archived)).length,33);
    for(let n=1;n<32;n++) await store.start(moved,'current '+n,['own.txt']);
    // 满 32 项时不再报错：没有已完成的任务就归档范围内没有改动的最早任务，记录移到 expired。
    const full=await store.start(moved,'full',['own.txt']);
    assert.equal(full.archived.length,1);assert.match(full.archived[0].reason,/任务数已满/);
    assert.equal((await fs.readdir(archived)).length,34);
    assert.equal((await store.list('module')).length,1);
    const isolated=new TaskScopeStore(path.join(f.base,'isolated'),f.repo);
    await isolated.start({...current,branch:'feature'},'isolated context',['own.txt']);
    assert.equal((await isolated.list('.')).length,1);
});
test('scope list reports HEAD changes without moving compatible baselines; new tasks keep pre-existing edits protected',async t=>{
    const f=await fixture(t);await strict(f);const old=await f.service.scopeStart('.','old',['existing.txt']);
    git(f.repo,'commit','--allow-empty','-m','next HEAD');
    await fs.writeFile(path.join(f.repo,'existing.txt'),'unsubmitted user edit');
    const listed=await f.call('scopeList');
    assert.equal(listed.ok,true);
    assert.equal(listed.data.result[0].headChanged,true);
    assert.equal(listed.data.result[0].branch,'dev');
    assert.equal(typeof listed.data.result[0].head,'string');
    const record=path.join(f.base,'cache','agent-tasks',old.id+'.json'),before=await fs.readFile(record);
    assert.equal((await f.service.scopeReview('.',old.id,[])).headChanged,true);
    assert.deepEqual(await fs.readFile(record),before);
    const next=await f.service.scopeStart('.','next',['existing.txt']);
    const review=await f.service.scopeReview('.',next.id,['existing.txt']);
    assert(review.blockers.some(x=>x.code==='PREEXISTING_CHANGES'));
    assert.equal((await f.service.scopeList('.')).find(item=>item.id===next.id).headChanged,false);
    assert.equal((await f.service.scopeList('.')).find(item=>item.id===old.id).canContinue,true);
    assert.deepEqual(await fs.readFile(record),before);
    assert.equal(git(f.repo,'diff','--cached','--name-only'),'');
    assert.equal(await fs.readFile(path.join(f.repo,'existing.txt'),'utf8'),'unsubmitted user edit');
});
test('invalid paths and conflicting archive targets preserve original task evidence',async t=>{
    const {TaskScopeStore}=require('../dist/task-scope'),f=await fixture(t),cache=path.join(f.base,'archive-failure');
    const store=new TaskScopeStore(cache,f.repo),state={repo:'.',head:'old',branch:'dev',version:'v',files:[]};
    const old=await store.start(state,'old',['own.txt']),source=path.join(cache,'agent-tasks',old.id+'.json');
    const before=await fs.readFile(source),current={...state,head:'new'};
    await assert.rejects(store.start(current,'invalid',['../escape']));
    assert.deepEqual(await fs.readFile(source),before);
    const archive=path.join(cache,'agent-task-archives','expired');await fs.mkdir(archive,{recursive:true});
    const target=path.join(archive,old.id+'.json');await fs.writeFile(target,'existing evidence');
    await assert.rejects(store.start(current,'conflict',['own.txt']),/EEXIST/);
    assert.deepEqual(await fs.readFile(source),before);
    assert.equal(await fs.readFile(target,'utf8'),'existing evidence');
    assert.equal((await fs.readdir(path.dirname(source))).length,1);
});
test('damaged baseline identity stops creation instead of being archived as expired',async t=>{
    const {TaskScopeStore}=require('../dist/task-scope'),f=await fixture(t),cache=path.join(f.base,'damaged');
    const store=new TaskScopeStore(cache,f.repo),state={repo:'.',head:'old',branch:'dev',version:'v',files:[]};
    const old=await store.start(state,'old',['own.txt']),source=path.join(cache,'agent-tasks',old.id+'.json');
    const damaged=JSON.parse(await fs.readFile(source,'utf8'));delete damaged.baseline.head;
    await fs.writeFile(source,JSON.stringify(damaged));const before=await fs.readFile(source);
    await assert.rejects(store.start({...state,head:'new'},'new',['own.txt']),/已损坏/);
    assert.deepEqual(await fs.readFile(source),before);
});

test('unrelated fast-forward HEAD preserves the original task; overlapping commits and branch changes block it',async t=>{
    const f=await fixture(t),task=await f.service.scopeStart('.','continue',['own.txt']);
    const filename=path.join(f.base,'cache/agent-tasks',task.id+'.json'),original=JSON.parse(await fs.readFile(filename,'utf8')).baseline;
    await fs.writeFile(path.join(f.repo,'own.txt'),'task work');
    await fs.writeFile(path.join(f.repo,'other.txt'),'other work');git(f.repo,'add','other.txt');git(f.repo,'commit','-m','unrelated');
    let review=await f.service.scopeReview('.',task.id,['own.txt']);
    assert.equal(review.headChanged,true);assert.equal(review.canContinue,true);assert.equal(review.canProceed,true);
    const listed=await f.service.scopeList('.');assert.equal(listed[0].canContinue,true);
    await f.service.scopeStart('.','another',['another.txt']);await fs.stat(filename);
    assert.deepEqual(JSON.parse(await fs.readFile(filename,'utf8')).baseline,original);
    git(f.repo,'add','own.txt');git(f.repo,'commit','-m','external overlap');
    assert((await f.service.scopeReview('.',task.id,[])).blockers.some(b=>b.code==='HEAD_CHANGED'));
    git(f.repo,'switch','-c','different');assert.equal((await f.service.scopeReview('.',task.id,[])).canContinue,false);
});
test('one task supports multiple scoped commits and keeps uncommitted work classified against its original baseline',async t=>{
    const f=await fixture(t),task=await f.service.scopeStart('.','split delivery',['one.txt','two.txt']);
    const filename=path.join(f.base,'cache/agent-tasks',task.id+'.json'),baseline=JSON.parse(await fs.readFile(filename,'utf8')).baseline;
    await fs.writeFile(path.join(f.repo,'one.txt'),'one');await fs.writeFile(path.join(f.repo,'two.txt'),'two');
    const run=async(action,fields)=>{
        const status=(await f.service.snapshot(true)).repositories[0];
        const preview=await f.call('prepare',{taskId:task.id,operation:{action,version:status.version,...fields}});
        assert.equal(preview.ok,true,JSON.stringify(preview));
        const started=await f.call('execute',{token:preview.data.result.plan.token,digest:preview.data.result.digest});assert.equal(started.ok,true,JSON.stringify(started));
        for(let n=0;n<500&&f.service.task()?.status==='running';n++)await new Promise(r=>setTimeout(r,10));
        assert.equal(f.service.task().status,'success',f.service.task().log);
    };
    await run('stage',{paths:['one.txt']});await run('commit',{message:'first'});
    let review=await f.service.scopeReview('.',task.id,['two.txt']);assert.equal(review.canProceed,true,JSON.stringify(review.blockers));
    assert.equal(review.files.find(x=>x.path==='two.txt').classification,'observedSinceStart');
    await run('stage',{paths:['two.txt']});await run('commit',{message:'second'});
    const saved=JSON.parse(await fs.readFile(filename,'utf8'));assert.deepEqual(saved.baseline,baseline);assert.equal(saved.commits.length,2);
    assert.equal((await f.service.scopeReview('.',task.id,[])).canContinue,true);
    const reloaded=new GitDesk(f.repo,path.join(f.base,'cache'),{checkEditor:async()=>{}});
    assert.equal((await reloaded.scopeReview('.',task.id,[])).canContinue,true);
});
test('task extension snapshots only newly added paths and never rebaselines existing task edits',async t=>{
    const f=await fixture(t);await fs.writeFile(path.join(f.repo,'existing.txt'),'user work');
    const task=await f.service.scopeStart('.','extend',['own.txt']);
    await fs.writeFile(path.join(f.repo,'own.txt'),'task work');
    const filename=path.join(f.base,'cache/agent-tasks',task.id+'.json'),baseline=JSON.parse(await fs.readFile(filename,'utf8')).baseline;
    const extended=await f.call('scopeExtend',{id:task.id,paths:['own.txt','existing.txt','extra.txt','extra.txt.meta']});assert.equal(extended.ok,true,JSON.stringify(extended));
    assert.deepEqual(extended.data.result.added,['existing.txt','extra.txt','extra.txt.meta']);
    await fs.writeFile(path.join(f.repo,'extra.txt'),'new');await fs.writeFile(path.join(f.repo,'extra.txt.meta'),'meta');
    let review=await f.service.scopeReview('.',task.id,['own.txt','extra.txt','extra.txt.meta']);assert.equal(review.canProceed,true,JSON.stringify(review.blockers));
    assert.equal(review.files.find(x=>x.path==='own.txt').classification,'observedSinceStart');
    assert.equal(review.files.find(x=>x.path==='existing.txt').classification,'preExisting');
    await fs.writeFile(path.join(f.repo,'existing.txt'),'user plus more');
    await fs.writeFile(path.join(f.base, "cache", "agent-settings.json"), JSON.stringify({reviewPolicy:"warn"}));
    // warn 与 tiered 一样：未暂存的 mixed 文件在范围检查里不拦（整文件暂存时才拦或警告）；strict 仍报 MIXED_CHANGES。
    review=await f.service.scopeReview('.',task.id,['existing.txt']);assert.equal(review.reviewPolicy,'warn');assert(!review.blockers.some(b=>b.code==='MIXED_CHANGES'));
    await strict(f);review=await f.service.scopeReview('.',task.id,['existing.txt']);assert(review.blockers.some(b=>b.code==='MIXED_CHANGES'));
    assert.deepEqual(JSON.parse(await fs.readFile(filename,'utf8')).baseline,baseline);
    assert.equal((await f.call('scopeExtend',{id:task.id,paths:['../escape']})).ok,false);
});
test('unrelated same-status saves do not invalidate a scoped stage plan; additional staged content still does',async t=>{
    const f=await fixture(t);await fs.writeFile(path.join(f.repo,'existing.txt'),'before');
    const task=await f.service.scopeStart('.','narrow snapshot',['own.txt']);await fs.writeFile(path.join(f.repo,'own.txt'),'own');
    let status=(await f.service.snapshot(true)).repositories[0];
    let preview=await f.call('prepare',{taskId:task.id,operation:{action:'stage',version:status.version,paths:['own.txt']}});
    assert.equal(preview.ok,true,JSON.stringify(preview));await fs.writeFile(path.join(f.repo,'existing.txt'),'unrelated save with same status');
    let result=await f.call('execute',{token:preview.data.result.plan.token,digest:preview.data.result.digest});assert.equal(result.ok,true,JSON.stringify(result));
    for(let n=0;n<500&&f.service.task()?.status==='running';n++)await new Promise(r=>setTimeout(r,10));assert.equal(f.service.task().status,'success',f.service.task().log);
    status=(await f.service.snapshot(true)).repositories[0];
    preview=await f.call('prepare',{taskId:task.id,operation:{action:'commit',version:status.version,message:'own'}});
    assert.equal(preview.ok,true,JSON.stringify(preview));git(f.repo,'add','existing.txt');
    result=await f.call('execute',{token:preview.data.result.plan.token,digest:preview.data.result.digest});assert.equal(result.ok,false);
    assert.equal(git(f.repo,'log','-1','--format=%s'),'base');
});
test('unrelated oversized saved files do not block a small task but required oversized files still block',async t=>{
    const f=await fixture(t);await fs.writeFile(path.join(f.repo,'large.bin'),Buffer.alloc(17*1024*1024));
    const task=await f.service.scopeStart('.','small',['own.txt']);await fs.writeFile(path.join(f.repo,'own.txt'),'small');
    assert.equal((await f.service.scopeReview('.',task.id,['own.txt'])).canProceed,true);
    await assert.rejects(f.service.scopeStart('.','large',['large.bin']),/快照过大/);
    await assert.rejects(f.service.scopeExtend('.',task.id,['large.bin']),/快照过大/);
});
test('a commit hook changing the previewed tree reports an uncertain completed write without advancing task provenance',async t=>{
    const f=await fixture(t),task=await f.service.scopeStart('.','guard hooks',['own.txt']);await fs.writeFile(path.join(f.repo,'own.txt'),'own');git(f.repo,'add','own.txt');
    await fs.writeFile(path.join(f.repo,'.git/hooks/pre-commit'),'#!/bin/sh\nprintf hook > hook.txt\ngit add hook.txt\n',{mode:0o755});
    const status=(await f.service.snapshot(true)).repositories[0];
    const preview=await f.call('prepare',{taskId:task.id,operation:{action:'commit',version:status.version,message:'hook changed tree'}});assert.equal(preview.ok,true,JSON.stringify(preview));
    assert.equal((await f.call('execute',{token:preview.data.result.plan.token,digest:preview.data.result.digest})).ok,true);
    for(let n=0;n<500&&f.service.task()?.status==='running';n++)await new Promise(r=>setTimeout(r,10));
    assert.equal(f.service.task().status,'failed');assert.match(f.service.task().log,/提交可能已生成/);
    assert.equal(git(f.repo,'log','-1','--format=%s'),'hook changed tree');
    const saved=JSON.parse(await fs.readFile(path.join(f.base,'cache/agent-tasks',task.id+'.json'),'utf8'));assert.equal(saved.commits,undefined);
});

test('index changes during editor preparation stop commit before any new HEAD is created',async t=>{
    const f=await fixture(t),task=await f.service.scopeStart('.','editor race',['own.prefab']);
    await fs.writeFile(path.join(f.repo,'own.prefab'),'own');git(f.repo,'add','own.prefab');
    const status=(await f.service.snapshot(true)).repositories[0],head=git(f.repo,'rev-parse','HEAD');
    const preview=await f.call('prepare',{taskId:task.id,operation:{action:'commit',version:status.version,message:'must not commit'}});assert.equal(preview.ok,true,JSON.stringify(preview));
    f.service.host.checkEditor=async()=>{await fs.writeFile(path.join(f.repo,'other.txt'),'other');git(f.repo,'add','other.txt');};
    assert.equal((await f.call('execute',{token:preview.data.result.plan.token,digest:preview.data.result.digest})).ok,true);
    for(let n=0;n<500&&f.service.task()?.status==='running';n++)await new Promise(r=>setTimeout(r,10));
    assert.equal(f.service.task().status,'failed');assert.match(f.service.task().log,/重新预览提交/);assert.equal(git(f.repo,'rev-parse','HEAD'),head);
    assert.match(git(f.repo,'diff','--cached','--name-only'),/other.txt/);
});

test('pure script commits do not require saving unrelated scenes while serialized resource commits keep the editor guard',async t=>{
    const f=await fixture(t),task=await f.service.scopeStart('.','editor scope',['code.ts','view.prefab']);
    f.service.host.checkEditor=async()=>{throw new Error('unsaved scene');};
    await fs.writeFile(path.join(f.repo,'code.ts'),'export const value = 1;');git(f.repo,'add','code.ts');
    let status=(await f.service.snapshot(true)).repositories[0];
    let preview=await f.call('prepare',{taskId:task.id,operation:{action:'commit',version:status.version,message:'script only'}});
    assert.equal(preview.ok,true,JSON.stringify(preview));
    assert.equal((await f.call('execute',{token:preview.data.result.plan.token,digest:preview.data.result.digest})).ok,true);
    for(let n=0;n<500&&f.service.task()?.status==='running';n++)await new Promise(r=>setTimeout(r,10));assert.equal(f.service.task().status,'success',f.service.task().log);
    const head=git(f.repo,'rev-parse','HEAD');await fs.writeFile(path.join(f.repo,'view.prefab'),'serialized');git(f.repo,'add','view.prefab');
    status=(await f.service.snapshot(true)).repositories[0];
    preview=await f.call('prepare',{taskId:task.id,operation:{action:'commit',version:status.version,message:'resource'}});
    assert.equal(preview.ok,false);assert.match(preview.error,/unsaved scene/);assert.equal(git(f.repo,'rev-parse','HEAD'),head);
});

test('a commit for a task tells the editor check which files matter and carries its note about an unsaved tab outside them',async t=>{
    const f=await fixture(t),scope=['view.prefab','view.prefab.meta','new/code.ts','new/code.ts.meta','new.meta'],task=await f.service.scopeStart('.','editor scope',scope);
    const seen=[];f.service.host.checkEditor=async(change,relevant)=>{seen.push([change,relevant]);return 'assets/main.scene 在 Creator 里有未保存改动；它不在这次提交和任务的范围内，提交不包含这些改动。';};
    await fs.writeFile(path.join(f.repo,'view.prefab'),'serialized');
    let status=(await f.service.snapshot(true)).repositories[0];
    let preview=await f.call('prepare',{taskId:task.id,operation:{action:'commitSelected',version:status.version,paths:['view.prefab'],message:'resource'}});
    assert.equal(preview.ok,true,JSON.stringify(preview));
    assert.deepEqual(seen,[[false,scope]],'the files of the commit and of its task, relative to the project');
    assert.ok(preview.data.result.plan.warnings.some(text=>/main\.scene 在 Creator 里有未保存改动/.test(text)),JSON.stringify(preview.data.result.plan.warnings));
    assert.equal((await f.call('execute',{token:preview.data.result.plan.token,digest:preview.data.result.digest})).ok,true);
    assert.equal(f.service.task().editorFree,undefined,'a commit reads the files, so the editor waits for it');
    for(let n=0;n<500&&f.service.task()?.status==='running';n++)await new Promise(r=>setTimeout(r,10));assert.equal(f.service.task().status,'success',f.service.task().log);
    assert.deepEqual(seen[1],seen[0],'the same question again right before the commit');
    // A new script, its .meta and the .meta of its new folder hold nothing the scene editor could have unsaved.
    seen.length=0;await fs.mkdir(path.join(f.repo,'new'));for(const name of ['new/code.ts','new/code.ts.meta','new.meta'])await fs.writeFile(path.join(f.repo,name),'x');
    status=(await f.service.snapshot(true)).repositories[0];
    preview=await f.call('prepare',{taskId:task.id,operation:{action:'commitSelected',version:status.version,paths:['new/code.ts'],message:'script'}});
    assert.equal(preview.ok,true,JSON.stringify(preview));assert.deepEqual([...preview.data.result.plan.paths].sort(),['new.meta','new/code.ts','new/code.ts.meta']);assert.deepEqual(seen,[],'the editor is not asked');
    // Without a task nothing says which files matter, so any unsaved tab stops the commit as before.
    await fs.writeFile(path.join(f.repo,'other.png'),'image');status=(await f.service.snapshot(true)).repositories[0];
    await f.service.prepare({repo:'.',version:status.version,action:'commitSelected',paths:['other.png'],message:'image'});
    assert.deepEqual(seen,[[false,undefined]]);
    await assert.rejects(f.call('prepare',{operation:{action:'commitSelected',version:status.version,paths:['other.png'],message:'image',taskPaths:['x']}}).then(reply=>{if(!reply.ok)throw Error(reply.error);}),/taskPaths|未知|不支持|unknown/i,'the list of task files is never taken from a caller');
});
test('files of a submodule named in a task of the outer repository are pointed to the repository that can commit them',async t=>{
    const f=await fixture(t),child=path.join(f.base,'child');
    await fs.mkdir(child);git(child,'init','-b','dev');git(child,'config','user.name','Fixture');git(child,'config','user.email','fixture@example.invalid');
    await fs.writeFile(path.join(child,'x.prefab'),'serialized\n');git(child,'add','.');git(child,'commit','-m','child');
    git(f.repo,'-c','protocol.file.allow=always','submodule','add',child,'assets/sub');git(f.repo,'commit','-m','add submodule');
    await f.service.snapshot(true);
    // The editor tools need such a task to apply a prefab instance across repositories, so it is accepted, with the way to commit said at once.
    const task=await f.service.scopeStart('.','mixed',['existing.txt','assets/sub/x.prefab']);
    assert.match(task.warning,/1 个路径在子模块里.*assets\/sub\/x\.prefab 属于 assets\/sub.*repo:"assets\/sub".*如 x\.prefab/);
    assert.equal((await f.service.scopeStart('.','plain',['existing.txt'])).warning,undefined);
    assert.match((await f.service.scopeExtend('.',task.id,['assets/sub/y.prefab'])).warning,/assets\/sub\/y\.prefab 属于 assets\/sub/);
    await fs.writeFile(path.join(f.repo,'assets/sub/x.prefab'),'edited\n');
    const status=(await f.service.snapshot(true)).repositories.find(item=>item.id==='.');
    const refused=await f.call('prepare',{taskId:task.id,operation:{action:'commitSelected',version:status.version,paths:['assets/sub/x.prefab'],message:'x'}});
    assert.equal(refused.ok,false);assert.match(refused.error,/assets\/sub\/x\.prefab 在子模块 assets\/sub 里.*repo:"assets\/sub".*路径写 x\.prefab/);assert.doesNotMatch(refused.error,/文件状态变化/);
    const other=await f.agent.handle('assets/sub',{kind:'agent',protocol:1,op:'scopeChanges',id:task.id});
    assert.equal(other.ok,false);assert.match(other.error,/这个任务属于仓库 \.，不是 assets\/sub/);
    // The editor tools compare project-relative paths, so a task of the submodule answers with its prefix.
    const own=await f.service.scopeStart('assets/sub','child task',['x.prefab']);assert.equal(own.warning,undefined);
    assert.deepEqual(await f.service.scopeTaskPaths(own.id),{paths:['assets/sub/x.prefab'],canContinue:true,repo:'assets/sub'});
    assert.deepEqual((await f.service.scopeTaskPaths(task.id)).paths,['existing.txt','assets/sub/x.prefab','assets/sub/y.prefab']);
    await assert.rejects(f.service.scopeStart('assets/sub','wrong',['assets/sub/x.prefab']),/应写成 x\.prefab/);
    assert.equal(await f.service.scopeTaskPaths('00000000-0000-4000-8000-000000000000'),null);
});

async function finishTask(service) {
    for (let n=0;n<500 && service.task()?.status==='running';n++) await new Promise(r=>setTimeout(r,10));
    assert.equal(service.task()?.status,'success',service.task()?.log);
}
test('changes query with an empty index is informational; commit check still blocks',async t=>{
    const f=await fixture(t), task=await f.service.scopeStart('.','observe',['own.txt']);
    const changes=await f.call('scopeChanges',{id:task.id});
    assert.equal(changes.ok,true);assert.equal(changes.data.result.canProceed,true);
    assert.equal(changes.data.result.blockers.length,0);
    const check=await f.call('commitCheck',{id:task.id});
    assert.equal(check.data.result.canProceed,false);assert.equal(check.data.result.blockers[0].code,'EMPTY_SCOPE');
});
test('ordinary stage and commit ignore unrelated disk edits and retain complete index checks',async t=>{
    const f=await fixture(t),task=await f.service.scopeStart('.','local',['own.txt']);
    await fs.writeFile(path.join(f.repo,'own.txt'),'mine');
    let status=(await f.service.snapshot(true)).repositories[0];
    const scopes=[],scan=f.service.scan.bind(f.service);f.service.scan=(force,scope)=>{scopes.push(scope);return scan(force,scope);};
    let p=await f.call('prepare',{taskId:task.id,operation:{action:'stage',version:status.version,paths:['own.txt']}});
    assert.equal(p.ok,true,JSON.stringify(p));assert(scopes.length>0);assert(scopes.every(x=>x==='.'),'single-repo prepare must not rescan every submodule');
    await fs.writeFile(path.join(f.repo,'unrelated.txt'),'other work');
    let r=await f.call('execute',{token:p.data.result.plan.token,digest:p.data.result.digest});assert.equal(r.ok,true,JSON.stringify(r));await finishTask(f.service);
    assert.equal(git(f.repo,'diff','--cached','--name-only'),'own.txt');
    status=(await f.service.snapshot(true)).repositories[0];
    p=await f.call('prepare',{taskId:task.id,operation:{action:'commit',version:status.version,message:'local'}});assert.equal(p.ok,true,JSON.stringify(p));
    await fs.writeFile(path.join(f.repo,'unrelated.txt'),'changed again');
    r=await f.call('execute',{token:p.data.result.plan.token,digest:p.data.result.digest});assert.equal(r.ok,true,JSON.stringify(r));await finishTask(f.service);
    assert.equal(git(f.repo,'show','--format=','--name-only','HEAD'),'own.txt');assert.equal(await fs.readFile(path.join(f.repo,'unrelated.txt'),'utf8'),'changed again');
});
test('new related meta after stage preview remains a hard stop',async t=>{
    const f=await fixture(t),task=await f.service.scopeStart('.','local',['own.txt','own.txt.meta']);
    await fs.writeFile(path.join(f.repo,'own.txt'),'mine');const status=(await f.service.snapshot(true)).repositories[0];
    const p=await f.call('prepare',{taskId:task.id,operation:{action:'stage',version:status.version,paths:['own.txt']}});assert.equal(p.ok,true,JSON.stringify(p));
    await fs.writeFile(path.join(f.repo,'own.txt.meta'),'new meta');
    const r=await f.call('execute',{token:p.data.result.plan.token,digest:p.data.result.digest});
    if(r.ok){for(let n=0;n<500&&f.service.task()?.status==='running';n++)await new Promise(r=>setTimeout(r,10));assert.equal(f.service.task().status,'failed');}
    assert.equal(git(f.repo,'diff','--cached','--name-only'),'');
});

test('a selected gitlink binds the child HEAD, not merely parent status or directory mtime',async t=>{
    const f=await fixture(t),child=path.join(f.base,'child');await fs.mkdir(child);
    git(child,'init','-b','dev');git(child,'config','user.name','Fixture');git(child,'config','user.email','fixture@example.invalid');
    await fs.writeFile(path.join(child,'file.txt'),'one');git(child,'add','.');git(child,'commit','-m','one');
    git(f.repo,'-c','protocol.file.allow=always','submodule','add',child,'module');git(f.repo,'commit','-am','module');
    const mod=path.join(f.repo,'module');git(mod,'config','user.name','Fixture');git(mod,'config','user.email','fixture@example.invalid');
    await fs.writeFile(path.join(mod,'file.txt'),'two');git(mod,'commit','-am','two');
    let status=(await f.service.snapshot(true)).repositories.find(x=>x.id==='.');
    const p=await f.service.prepare({repo:'.',action:'stage',version:status.version,paths:['module'],includePointers:true});
    await fs.writeFile(path.join(mod,'file.txt'),'three');git(mod,'commit','-am','three');
    f.service.execute(p.token);for(let n=0;n<500&&f.service.task()?.status==='running';n++)await new Promise(r=>setTimeout(r,10));
    assert.equal(f.service.task().status,'failed');assert.equal(git(f.repo,'diff','--cached','--name-only'),'');
});

test('attribute changes affecting selected paths invalidate stage before filters run',async t=>{
    const f=await fixture(t);await fs.writeFile(path.join(f.repo,'own.txt'),'mine');
    const status=(await f.service.snapshot(true)).repositories[0];
    const plan=await f.service.prepare({repo:'.',action:'stage',version:status.version,paths:['own.txt']});
    await fs.writeFile(path.join(f.repo,'.gitattributes'),'*.txt text eol=crlf');f.service.execute(plan.token);
    for(let n=0;n<500&&f.service.task()?.status==='running';n++)await new Promise(r=>setTimeout(r,10));
    assert.equal(f.service.task().status,'failed');assert.equal(git(f.repo,'diff','--cached','--name-only'),'');
});

test('finished tasks are archived automatically when the capacity is reached',async t=>{
    const {TaskScopeStore}=require('../dist/task-scope'),f=await fixture(t),cache=path.join(f.base,'auto');
    const store=new TaskScopeStore(cache,f.repo),state={repo:'.',head:'old',branch:'dev',version:'v',files:[]};
    const tasks=[];for(let n=0;n<32;n++)tasks.push(await store.start(state,'task '+n,['own'+n+'.txt']));
    // Two tasks have recorded commits; one of them still carries an uncommitted edit inside its scope.
    await store.recordCommit(tasks[3].id,'.','old','old','dev',['own3.txt']);await store.recordCommit(tasks[5].id,'.','old','old','dev',['own5.txt']);
    const dirty={...state,files:[{path:'own5.txt',index:' ',worktree:'M',conflict:false,submodule:false,fingerprint:'a'.repeat(64)}]};
    const started=await store.start(dirty,'next',['next.txt']);
    assert.deepEqual(started.archived.map(item=>item.id),[tasks[3].id]);assert.match(started.archived[0].reason,/自动归档/);
    assert.deepEqual(await fs.readdir(path.join(cache,'agent-task-archives','completed')),[tasks[3].id+'.json']);
    assert.equal((await store.list('.',state)).length,32);assert.ok((await store.list('.',state)).some(item=>item.id===tasks[5].id),'a finished task with edits in scope stays');
    // 没有可归档的已完成任务时，归档范围内没有改动的最早任务（有改动的 tasks[5] 不动），不再报错。
    const overflow=await store.start(dirty,'overflow',['more.txt']);
    assert.equal(overflow.archived.length,1);assert.notEqual(overflow.archived[0].id,tasks[5].id);assert.match(overflow.archived[0].reason,/任务数已满/);
    assert.deepEqual(await fs.readdir(path.join(cache,'agent-task-archives','expired')),[overflow.archived[0].id+'.json']);
    assert.equal((await store.start(state,'after commit',['later.txt'])).archived.map(item=>item.id).join(),tasks[5].id,'once its scope is clean the other finished task goes too');
});

async function scopedAction(f, taskId, action, fields = {}) {
    const version = (await f.service.snapshot(true)).repositories[0].version;
    const prepared = await f.call('prepare', {taskId, operation: {action, version, ...fields}});
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const result = await f.call('execute', {token: prepared.data.result.plan.token, digest: prepared.data.result.digest});
    assert.equal(result.ok, true, JSON.stringify(result));
    for (let n = 0; n < 500 && f.service.task()?.status === 'running'; n++) await new Promise(r => setTimeout(r, 10));
    assert.equal(f.service.task().status, 'success', f.service.task().log);
    return prepared.data.result;
}
test('scoped content and message-only amendments preserve the original baseline and continue after reload', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.repo, 'existing.txt'), 'pre-existing user edit\n');
    const task = await f.service.scopeStart('.', 'amend own work', ['own.txt']);
    const filename = path.join(f.base, 'cache/agent-tasks', task.id + '.json');
    const baseline = JSON.parse(await fs.readFile(filename, 'utf8')).baseline;
    await fs.writeFile(path.join(f.repo, 'own.txt'), 'first\n');
    await scopedAction(f, task.id, 'stage', {paths: ['own.txt']});
    await scopedAction(f, task.id, 'commit', {message: 'original'});
    const old = git(f.repo, 'rev-parse', 'HEAD'), parent = git(f.repo, 'rev-parse', 'HEAD^');
    const author = git(f.repo, 'log', '-1', '--format=%an <%ae> %at');
    await fs.writeFile(path.join(f.repo, 'own.txt'), 'amended staged\n');
    await scopedAction(f, task.id, 'stage', {paths: ['own.txt']});
    await fs.writeFile(path.join(f.repo, 'own.txt'), 'later unstaged\n');
    const check = await f.call('commitCheck', {id: task.id, amendRevision: old});
    assert.equal(check.ok, true, JSON.stringify(check));
    assert.equal(check.data.result.canProceed, true, JSON.stringify(check));
    await scopedAction(f, task.id, 'amendCommit', {revision: old, message: '修订内容\n'});
    const next = git(f.repo, 'rev-parse', 'HEAD');
    assert.notEqual(next, old); assert.equal(git(f.repo, 'rev-parse', 'HEAD^'), parent);
    assert.equal(git(f.repo, 'log', '-1', '--format=%an <%ae> %at'), author);
    assert.equal(git(f.repo, 'show', 'HEAD:own.txt'), 'amended staged');
    assert.equal(await fs.readFile(path.join(f.repo, 'own.txt'), 'utf8'), 'later unstaged\n');
    assert.equal((await f.call('commitCheck', {id: task.id})).data.result.canProceed, false);
    const messageCheck = await f.call('commitCheck', {id: task.id, amendRevision: next});
    assert.equal(messageCheck.data.result.canProceed, true, JSON.stringify(messageCheck));
    const tree = git(f.repo, 'rev-parse', 'HEAD^{tree}');
    await scopedAction(f, task.id, 'amendCommit', {revision: next, message: '仅修订说明\n'});
    assert.equal(git(f.repo, 'rev-parse', 'HEAD^{tree}'), tree);
    const saved = JSON.parse(await fs.readFile(filename, 'utf8'));
    assert.deepEqual(saved.baseline, baseline);
    assert.deepEqual(saved.commits.map(entry => entry.kind), ['commit', 'amend', 'amend']);
    assert.equal(saved.commits[1].from, old); assert.equal(saved.commits[1].head, next);
    const reloaded = new GitDesk(f.repo, path.join(f.base, 'cache'), {checkEditor: async () => {}});
    const review = await reloaded.scopeReview('.', task.id, []);
    assert.equal(review.canContinue, true);
    assert.equal(review.files.find(file => file.path === 'existing.txt').classification, 'preExisting');
});
test('amend follows the active task policy, rejects paths and pins full current HEAD for empty-index scope checks', async t => {
    const f = await fixture(t), task = await f.service.scopeStart('.', 'message', ['existing.txt']);
    const version = (await f.service.snapshot(true)).repositories[0].version;
    const revision = git(f.repo, 'rev-parse', 'HEAD');
    const operation = {action: 'amendCommit', version, revision, message: 'changed'};
    const strictCapabilities = (await f.call('capabilities')).data.result;
    assert.equal(strictCapabilities.taskScopes.mcpRequiresTaskId, true);
    assert.equal(strictCapabilities.actionParameters.amendCommit.taskIdRequired, true);
    assert.equal(strictCapabilities.actionParameters.commitSelected.taskIdRequired, true);
    assert.equal((await f.call('prepare', {operation})).code, 'TASK_REQUIRED');
    // A message-only amend under tiered review has no files for an implicit task.
    await tiered(f);
    const free = await f.call('prepare', {operation});
    assert.equal(free.ok, true, JSON.stringify(free)); assert.equal(free.data.result.implicitTask, undefined); assert.equal(free.data.result.executed, false);
    assert.equal((await f.call('prepare', {taskId: task.id, operation: {...operation, paths: ['existing.txt']}})).ok, false);
    for (const amendRevision of ['HEAD', revision.slice(0, 8), '0'.repeat(40), 42]) {
        assert.equal((await f.call('commitCheck', {id: task.id, amendRevision})).ok, false);
    }
    const capabilities = (await f.call('capabilities')).data.result;
    assert.equal(capabilities.actionParameters.amendCommit.explainBeforeUse, true);
    assert.ok(capabilities.taskScopes.protectedActions.includes('amendCommit'));
    assert.match(capabilities.rules.join('\n'), /amendCommit only rewrites an unpushed HEAD/);
    assert.equal(capabilities.actionParameters.amendCommit.taskIdRequired, false);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), revision);
});
test('amend checks all staged paths, baseline contamination and missing related meta', async t => {
    for (const mode of ['outside', 'preExisting', 'mixed', 'meta']) {
        const f = await fixture(t);
        // tiered 下范围内的 preExisting 暂存内容放行（见 review-policy.test.cjs），这里按 strict 断言旧口径。
        if (mode === 'preExisting') await strict(f);
        if (mode === 'mixed') await tiered(f);
        if (mode === 'preExisting' || mode === 'mixed') {
            await fs.writeFile(path.join(f.repo, 'own.txt'), 'before task\n');
            git(f.repo, 'add', 'own.txt');
        }
        const task = await f.service.scopeStart('.', 'scope', ['own.txt', 'own.txt.meta']);
        if (mode === 'mixed') {
            await fs.writeFile(path.join(f.repo, 'own.txt'), 'mixed after task\n'); git(f.repo, 'add', 'own.txt');
        } else if (mode === 'outside') {
            await fs.writeFile(path.join(f.repo, 'outside.txt'), 'outside\n'); git(f.repo, 'add', 'outside.txt');
        } else if (mode === 'meta') {
            await fs.writeFile(path.join(f.repo, 'own.txt'), 'own\n'); git(f.repo, 'add', 'own.txt');
            await fs.writeFile(path.join(f.repo, 'own.txt.meta'), 'dirty related meta\n');
        }
        const revision = git(f.repo, 'rev-parse', 'HEAD');
        const check = await f.call('commitCheck', {id: task.id, amendRevision: revision});
        assert.equal(check.data.result.canProceed, false, mode);
        const version = (await f.service.snapshot(true)).repositories[0].version;
        const prepared = await f.call('prepare', {taskId: task.id, operation: {action: 'amendCommit', version, revision, message: 'blocked'}});
        assert.equal(prepared.ok, false, mode); assert.equal(prepared.code, 'SCOPE_BLOCKED', JSON.stringify(prepared));
        assert.equal(git(f.repo, 'rev-parse', 'HEAD'), revision);
    }
});
test('message-only amend refuses staged changes introduced after preview and external history changes', async t => {
    for (const mode of ['index', 'head']) {
        const f = await fixture(t), task = await f.service.scopeStart('.', 'stale', ['own.txt']);
        const revision = git(f.repo, 'rev-parse', 'HEAD'), version = (await f.service.snapshot(true)).repositories[0].version;
        const prepared = await f.call('prepare', {taskId: task.id, operation: {action: 'amendCommit', version, revision, message: 'planned'}});
        assert.equal(prepared.ok, true, JSON.stringify(prepared));
        if (mode === 'index') {
            await fs.writeFile(path.join(f.repo, 'outside.txt'), 'late staged\n'); git(f.repo, 'add', 'outside.txt');
        } else git(f.repo, 'commit', '--amend', '-m', 'external rewrite');
        const before = git(f.repo, 'rev-parse', 'HEAD'), index = git(f.repo, 'diff', '--cached', '--raw');
        const result = await f.call('execute', {token: prepared.data.result.plan.token, digest: prepared.data.result.digest});
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.equal(git(f.repo, 'rev-parse', 'HEAD'), before); assert.equal(git(f.repo, 'diff', '--cached', '--raw'), index);
        assert.equal(f.service.task(), null);
        if (mode === 'head') assert.equal((await f.service.scopeReview('.', task.id, [])).canContinue, false);
    }
});
test('amend failure never advances the task after a hook rejects or changes the committed result', async t => {
    for (const mode of ['reject', 'rewrite']) {
        const f = await fixture(t), task = await f.service.scopeStart('.', 'hook failure', ['existing.txt']);
        const filename = path.join(f.base, 'cache/agent-tasks', task.id + '.json');
        const before = JSON.parse(await fs.readFile(filename, 'utf8'));
        const hooks = path.join(f.base, 'hooks'); await fs.mkdir(hooks); git(f.repo, 'config', 'core.hooksPath', hooks);
        const hook = path.join(hooks, mode === 'reject' ? 'pre-commit' : 'commit-msg');
        await fs.writeFile(hook, '#!/bin/sh\n' + (mode === 'reject' ? 'exit 1\n' : 'printf "hook changed message\\n" > "$1"\n'));
        await fs.chmod(hook, 0o755);
        const revision = git(f.repo, 'rev-parse', 'HEAD'), version = (await f.service.snapshot(true)).repositories[0].version;
        const prepared = await f.call('prepare', {taskId: task.id, operation: {action: 'amendCommit', version, revision, message: 'expected message'}});
        assert.equal(prepared.ok, true, JSON.stringify(prepared));
        const result = await f.call('execute', {token: prepared.data.result.plan.token, digest: prepared.data.result.digest});
        assert.equal(result.ok, true, JSON.stringify(result));
        for (let n = 0; n < 500 && f.service.task()?.status === 'running'; n++) await new Promise(r => setTimeout(r, 10));
        assert.equal(f.service.task().status, 'failed', f.service.task().log);
        const saved = JSON.parse(await fs.readFile(filename, 'utf8')); assert.deepEqual(saved, before);
        assert.equal((await f.service.scopeReview('.', task.id, [])).canContinue, mode === 'reject');
        if (mode === 'reject') assert.equal(git(f.repo, 'rev-parse', 'HEAD'), revision);
        else assert.notEqual(git(f.repo, 'rev-parse', 'HEAD'), revision);
    }
});
test('MCP amend refuses a HEAD already contained in local remote tracking refs', async t => {
    const f = await fixture(t), task = await f.service.scopeStart('.', 'published', ['existing.txt']);
    const revision = git(f.repo, 'rev-parse', 'HEAD'); git(f.repo, 'update-ref', 'refs/remotes/origin/dev', revision);
    const version = (await f.service.snapshot(true)).repositories[0].version;
    const prepared = await f.call('prepare', {taskId: task.id, operation: {action: 'amendCommit', version, revision, message: 'blocked'}});
    assert.equal(prepared.ok, false); assert.match(prepared.error, /已共享历史/);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), revision); assert.equal(f.service.task(), null);
});

test('MCP amend prepare blocks invalid, duplicate and missing asset metadata without relying on commitCheck', async t => {
    const {mcpQuery} = require('../dist/mcp-bridge');
    for (const mode of ['invalid', 'duplicate', 'missing']) {
        const f = await fixture(t);
        await fs.mkdir(path.join(f.repo, 'assets'));
        const uuid = '12345678-1234-1234-1234-123456789abc';
        await fs.writeFile(path.join(f.repo, 'assets/base.txt'), 'base');
        await fs.writeFile(path.join(f.repo, 'assets/base.txt.meta'), JSON.stringify({uuid}));
        git(f.repo, 'add', 'assets'); git(f.repo, 'commit', '-m', 'asset baseline');
        const task = await f.service.scopeStart('.', 'asset amend', ['assets/new.txt', 'assets/new.txt.meta']);
        await fs.writeFile(path.join(f.repo, 'assets/new.txt'), 'new');
        if (mode !== 'missing') await fs.writeFile(path.join(f.repo, 'assets/new.txt.meta'), JSON.stringify({uuid:mode === 'duplicate' ? uuid : 'invalid-uuid'}));
        git(f.repo, 'add', 'assets');
        const before = git(f.repo, 'rev-parse', 'HEAD'), index = git(f.repo, 'diff', '--cached', '--raw');
        const version = (await f.service.snapshot(true)).repositories[0].version;
        const mapped = mcpQuery('git_desk_prepare', {taskId:task.id, operation:{action:'amendCommit',version,revision:before,message:'blocked'}});
        const result = await f.agent.handle(mapped.repo, mapped.query);
        assert.equal(result.ok,false,JSON.stringify(result));assert.equal(result.code,'META_BLOCKED',JSON.stringify(result));
        assert.equal(git(f.repo,'rev-parse','HEAD'),before);assert.equal(git(f.repo,'diff','--cached','--raw'),index);assert.equal(f.service.task(),null);
    }
});

test('an implicit task does not vouch for changes that already existed: tiered blocks whole-file inclusion, warn warns, a later preview reuses it',async t=>{
    const f=await fixture(t);await tiered(f);
    // 他人（或来历不明）的未提交改动已经在磁盘上，代理没建任务就直接预览整文件提交。
    await fs.writeFile(path.join(f.repo,'existing.txt'),'colleague edit\n');
    const version=async()=>(await f.service.snapshot(true)).repositories[0].version;
    const blocked=await f.call('prepare',{operation:{action:'commitSelected',version:await version(),paths:['existing.txt'],message:'夹带'}});
    assert.equal(blocked.ok,false,JSON.stringify(blocked));assert.equal(blocked.code,'SCOPE_BLOCKED');
    assert.ok(blocked.blockers.some(item=>item.code==='MIXED_WHOLE_FILE'&&item.path==='existing.txt'&&/归属无法确认/.test(item.message)),JSON.stringify(blocked.blockers));
    const id=blocked.implicitTask.id;
    const review=await f.service.scopeReview('.',id,['existing.txt']);
    const file=review.files.find(item=>item.path==='existing.txt');
    assert.equal(file.classification,'mixed');assert.equal(file.unattributed,true);
    assert.equal((await f.service.scopeList('.')).find(item=>item.id===id).implicit,true);
    // 换成 warn：不拦，但逐个出警告；同一批路径复用刚才的隐式任务，不再新建。
    await fs.writeFile(path.join(f.base,'cache','agent-settings.json'),JSON.stringify({reviewPolicy:'warn'}));
    const warned=await f.call('prepare',{operation:{action:'commitSelected',version:await version(),paths:['existing.txt'],message:'看过警告'}});
    assert.equal(warned.ok,true,JSON.stringify(warned));
    assert.equal(warned.data.result.implicitTask.id,id);assert.equal(warned.data.result.implicitTask.reused,true);assert.equal(warned.data.result.implicitTask.created,false);
    assert.ok(warned.data.result.reviewWarnings.some(item=>item.path==='existing.txt'&&item.code==='MIXED_WHOLE_FILE'),JSON.stringify(warned.data.result));
    assert.equal((await f.service.scopeList('.')).length,1);
    // 事先建的显式任务照旧：任务前就有、范围内没再动的改动在 tiered 下放行。
    await tiered(f);
    const explicit=await f.service.scopeStart('.','explicit',['existing.txt']);
    const plain=await f.service.scopeReview('.',explicit.id,['existing.txt']);
    assert.equal(plain.files.find(item=>item.path==='existing.txt').classification,'preExisting');assert.equal(plain.canProceed,true,JSON.stringify(plain.blockers));
});

test('at the task limit implicit tasks go before idle ones; explicit tasks with uncommitted changes in scope are never archived',async t=>{
    const {TaskScopeStore}=require('../dist/task-scope'),f=await fixture(t),cache=path.join(f.base,'limit');
    const store=new TaskScopeStore(cache,f.repo),state={repo:'.',head:'h',branch:'dev',version:'v',files:[]};
    const touched=[];for(let n=0;n<31;n++)touched.push(await store.start(state,'busy '+n,['busy'+n+'.txt']));
    const implicitTask=await store.start(state,'隐式任务：x',['busy0.txt'],{implicit:true});
    // 同一路径集合再预览：复用这个隐式任务，不占新名额（显式任务不复用）。
    const reused=await store.start(state,'隐式任务：x again',['busy0.txt'],{implicit:true});
    assert.equal(reused.id,implicitTask.id);assert.equal(reused.reused,true);
    assert.equal((await store.list('.',state)).length,32);
    // 31 个显式任务范围内都有未提交改动，再加 1 个隐式任务，正好 32。
    const dirty={...state,files:touched.map((_,n)=>({path:'busy'+n+'.txt',index:' ',worktree:'M',conflict:false,submodule:false,fingerprint:'b'.repeat(64)}))};
    const next=await store.start(dirty,'next',['next.txt']);
    assert.deepEqual(next.archived.map(item=>item.id),[implicitTask.id]);assert.match(next.archived[0].reason,/隐式任务/);
    // 现在 32 个都是范围内有改动的显式任务：不再挤掉任何一个，新建失败并提示复用。
    const dirtyAll={...dirty,files:[...dirty.files,{path:'next.txt',index:'?',worktree:'?',conflict:false,submodule:false,fingerprint:'c'.repeat(64)}]};
    await assert.rejects(store.start(dirtyAll,'one more',['more.txt']),/32 项有效任务.*不能自动归档/);
    assert.equal((await store.list('.',state)).length,32);
    for(const task of touched)assert.ok((await store.list('.',state)).some(item=>item.id===task.id));
    // 隐式任务也一样：没有可复用、可归档的，就报错，不挤掉别人的任务。
    await assert.rejects(store.start(dirtyAll,'隐式任务：y',['more.txt'],{implicit:true}),/32 项有效任务/);
});
test('an unregistered nested repository does not block tasks for other files in the same repository',async t=>{
    const f=await fixture(t),nested=path.join(f.repo,'vendor-plugin');
    await fs.mkdir(nested);git(nested,'init','-b','main');git(nested,'config','user.name','Fixture');git(nested,'config','user.email','fixture@example.invalid');
    await fs.writeFile(path.join(nested,'a.txt'),'a\n');git(nested,'add','.');git(nested,'commit','-m','nested');
    const task=await f.service.scopeStart('.','own file',['own.txt']);
    await fs.writeFile(path.join(f.repo,'own.txt'),'mine\n');
    const review=await f.service.scopeReview('.',task.id,['own.txt']);
    assert.equal(review.canProceed,true);
    assert.ok(!review.files.some(file=>file.path.endsWith('/')),JSON.stringify(review.files));
    await fs.mkdir(path.join(f.repo,'plain-dir'));await fs.writeFile(path.join(f.repo,'plain-dir','b.txt'),'b\n');
    assert.equal((await f.service.scopeReview('.',task.id,['own.txt'])).canProceed,true);
});
