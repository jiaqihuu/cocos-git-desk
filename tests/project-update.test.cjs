const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { previewProjectUpdate, executeProjectUpdate } = require('../dist/project-update');
function git(cwd, ...args) { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim(); }
async function fixture(t) {
    const parent=path.resolve(__dirname,'../.cache/test-project-update');await fs.mkdir(parent,{recursive:true});
    const base=await fs.mkdtemp(path.join(parent,'case-')),remote=path.join(base,'remote.git'),seed=path.join(base,'seed'),repo=path.join(base,'project'),cache=path.join(base,'cache');
    t.after(()=>fs.rm(base,{recursive:true,force:true}));
    await fs.mkdir(seed);git(base,'init','--bare',remote);git(seed,'init','-b','main');
    git(seed,'config','user.name','Git Desk Test');git(seed,'config','user.email','test@example.invalid');
    await fs.writeFile(path.join(seed,'file.txt'),'base\n');git(seed,'add','.');git(seed,'commit','-m','initial');git(seed,'remote','add','origin',remote);git(seed,'push','-u','origin','main');git(base,'clone','--branch','main',remote,repo);
    git(repo,'config','user.name','Git Desk Test');git(repo,'config','user.email','test@example.invalid');
    return {base,seed,repo,cache};
}
async function advance(f, name='other.txt') {
    await fs.mkdir(path.dirname(path.join(f.seed,name)),{recursive:true});await fs.writeFile(path.join(f.seed,name),'upstream change\n');git(f.seed,'add','.');git(f.seed,'commit','-m','upstream');git(f.seed,'push');return git(f.seed,'rev-parse','HEAD');
}
// The tests below that exercise a restore conflict after the fast-forward switch off the pre-check that would
// otherwise leave such a repository untouched; the recovery path still matters for conflicts it cannot predict.
function legacyRestore(t){const before=process.env.GIT_DESK_RESTORE_PRECHECK;process.env.GIT_DESK_RESTORE_PRECHECK='off';t.after(()=>{if(before===undefined)delete process.env.GIT_DESK_RESTORE_PRECHECK;else process.env.GIT_DESK_RESTORE_PRECHECK=before;});}
test('local preview does not fetch or mutate refs, index, files or stash',async t=>{
    const f=await fixture(t),before=git(f.repo,'rev-parse','refs/remotes/origin/main');await advance(f);
    const index=await fs.readFile(path.join(f.repo,'.git/index'));const plan=await previewProjectUpdate(f.repo,f.cache);
    assert.equal(plan.entries[0].id,'.');assert.equal(plan.entries[0].branch,'main');
    assert.equal(git(f.repo,'rev-parse','refs/remotes/origin/main'),before);assert.deepEqual(await fs.readFile(path.join(f.repo,'.git/index')),index);
    assert.equal(git(f.repo,'stash','list'),'');assert.equal(await fs.readFile(path.join(f.repo,'file.txt'),'utf8'),'base\n');
});
test('execute emits per-repository progress, fast-forwards and preserves unrelated edits',async t=>{
    const f=await fixture(t),target=await advance(f);await fs.writeFile(path.join(f.repo,'file.txt'),'local edit\n');
    const plan=await previewProjectUpdate(f.repo,f.cache),rows=[];await executeProjectUpdate(plan,f.cache,row=>rows.push(row),()=>{});
    assert.ok(rows.some(row=>row.status==='running'));assert.equal(rows.at(-1).status,'success');assert.equal(rows.at(-1).head,target);
    assert.equal(await fs.readFile(path.join(f.repo,'file.txt'),'utf8'),'local edit\n');assert.equal(git(f.repo,'rev-parse','HEAD'),target);
});
test('unchanged upstream skips the fetch and reports the repository as already up to date',async t=>{
    const f=await fixture(t),head=git(f.repo,'rev-parse','HEAD'),logs=[];
    // A fetch would rewrite FETCH_HEAD; the probe path must leave it untouched.
    const fetchHead=path.join(f.repo,'.git/FETCH_HEAD');await fs.rm(fetchHead,{force:true});
    const plan=await previewProjectUpdate(f.repo,f.cache),rows=[];await executeProjectUpdate(plan,f.cache,row=>rows.push(row),text=>logs.push(text));
    assert.equal(rows.at(-1).status,'success');assert.match(rows.at(-1).detail,/已是最新（远端无变化，未获取）/);
    assert.equal(git(f.repo,'rev-parse','HEAD'),head);assert.match(logs.join(''),/\[跳过获取\]/);
    await assert.rejects(fs.access(fetchHead));
});
test('tracking ref already fetched ahead fast-forwards without fetching again',async t=>{
    const f=await fixture(t),target=await advance(f);git(f.repo,'fetch','origin');
    const fetchHead=path.join(f.repo,'.git/FETCH_HEAD');await fs.rm(fetchHead,{force:true});
    const plan=await previewProjectUpdate(f.repo,f.cache),rows=[];await executeProjectUpdate(plan,f.cache,row=>rows.push(row),()=>{});
    assert.equal(rows.at(-1).status,'success');assert.match(rows.at(-1).detail,/已快进（远端无变化，未获取）/);
    assert.equal(git(f.repo,'rev-parse','HEAD'),target);await assert.rejects(fs.access(fetchHead));
});
test('moved upstream is still fetched after the parallel probe',async t=>{
    const f=await fixture(t),target=await advance(f),logs=[];
    const plan=await previewProjectUpdate(f.repo,f.cache),rows=[];await executeProjectUpdate(plan,f.cache,row=>rows.push(row),text=>logs.push(text));
    assert.equal(rows.at(-1).detail,'已快进');assert.equal(git(f.repo,'rev-parse','refs/remotes/origin/main'),target);
    assert.doesNotMatch(logs.join(''),/\[跳过获取\]/);
});
test('LFS objects of a pending fast-forward are prefetched before the sequential merge',async t=>{
    try{git(__dirname,'lfs','version');}catch{t.skip('git-lfs not installed');return;}
    const f=await fixture(t),logs=[];
    // The bare remote is a local path, so git-lfs serves it through its standalone file transfer.
    for(const repo of [f.seed,f.repo])git(repo,'lfs','install','--local');
    await fs.writeFile(path.join(f.seed,'.gitattributes'),'*.bin filter=lfs diff=lfs merge=lfs -text\n');
    await fs.writeFile(path.join(f.seed,'asset.bin'),'binary payload v1\n');git(f.seed,'add','.');git(f.seed,'commit','-m','lfs asset');git(f.seed,'push');
    git(f.repo,'pull','--ff-only');
    await fs.writeFile(path.join(f.seed,'asset.bin'),'binary payload v2\n');git(f.seed,'add','.');git(f.seed,'commit','-m','lfs update');git(f.seed,'push');
    const target=git(f.seed,'rev-parse','HEAD'),plan=await previewProjectUpdate(f.repo,f.cache),rows=[];
    await executeProjectUpdate(plan,f.cache,row=>rows.push(row),text=>logs.push(text));
    const lfs=rows.findIndex(row=>row.phase==='并行下载 LFS'),moving=rows.findIndex(row=>row.phase==='快进更新');
    assert.ok(lfs>=0&&lfs<moving);assert.match(rows[lfs].detail,/1 个 LFS 文件/);assert.match(logs.join(''),/\[LFS 预取\] \.: 已下载/);
    assert.equal(rows.at(-1).status,'success');assert.equal(git(f.repo,'rev-parse','HEAD'),target);
    assert.equal(await fs.readFile(path.join(f.repo,'asset.bin'),'utf8'),'binary payload v2\n');
});
test('fast-forward without LFS changes skips the prefetch',async t=>{
    const f=await fixture(t),logs=[];await advance(f);
    const plan=await previewProjectUpdate(f.repo,f.cache),rows=[];await executeProjectUpdate(plan,f.cache,row=>rows.push(row),text=>logs.push(text));
    assert.ok(!rows.some(row=>row.phase==='并行下载 LFS'));assert.doesNotMatch(logs.join(''),/LFS 预取/);assert.equal(rows.at(-1).detail,'已快进');
});
test('command-line entry used by Fork shares the parallel probe, fetch and fast-forward',async t=>{
    const f=await fixture(t),target=await advance(f),script=path.resolve(__dirname,'../scripts/update_all_current_branches.py');
    const out=execFileSync('python3',['-B',script,'--repo',f.repo,'--apply'],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
    assert.match(out,/\[检查远端\] 并行查询 1 个仓库，1 个远端可用/);assert.match(out,/\[获取\] \.: origin\/main/);assert.match(out,/\[完成\] \./);
    assert.equal(git(f.repo,'rev-parse','HEAD'),target);
    const again=execFileSync('python3',['-B',script,'--repo',f.repo,'--apply'],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
    assert.match(again,/\[跳过获取\] \.: origin\/main 远端未变化/);assert.doesNotMatch(again,/\[获取\]/);
});
test('editing the same dirty path after preview stops the entire operation before fetch',async t=>{
    const f=await fixture(t);await fs.writeFile(path.join(f.repo,'file.txt'),'first edit\n');const plan=await previewProjectUpdate(f.repo,f.cache);
    const before=git(f.repo,'rev-parse','refs/remotes/origin/main');await advance(f);await fs.writeFile(path.join(f.repo,'file.txt'),'later edit\n');
    await assert.rejects(executeProjectUpdate(plan,f.cache,()=>{},()=>{}),/状态变化/);
    assert.equal(git(f.repo,'rev-parse','refs/remotes/origin/main'),before);assert.equal(await fs.readFile(path.join(f.repo,'file.txt'),'utf8'),'later edit\n');
});
test('overlapping divergence is reported as failed without rewriting local commits',async t=>{
    const f=await fixture(t);await advance(f);await fs.writeFile(path.join(f.repo,'other.txt'),'local\n');git(f.repo,'add','.');git(f.repo,'commit','-m','local');
    const before=git(f.repo,'rev-parse','HEAD'),plan=await previewProjectUpdate(f.repo,f.cache),rows=[];
    await assert.rejects(executeProjectUpdate(plan,f.cache,row=>rows.push(row),()=>{}),/未全部完成/);
    assert.ok(rows.some(row=>row.status==='failed'&&row.detail.includes('分叉')));assert.equal(git(f.repo,'rev-parse','HEAD'),before);
});
test('initialized submodules each receive an independent final progress result',async t=>{
    const f=await fixture(t),child=path.join(f.repo,'deps/lib'),remote=path.join(f.base,'remote.git');
    const childRemote=path.join(f.base,'child-remote.git'),childSeed=path.join(f.base,'child-seed');
    git(f.base,'clone','--bare',remote,childRemote);git(f.base,'clone','--branch','main',childRemote,childSeed);
    git(childSeed,'config','user.name','Git Desk Test');git(childSeed,'config','user.email','test@example.invalid');
    git(f.repo,'-c','protocol.file.allow=always','submodule','add','-b','main',childRemote,'deps/lib');
    git(f.repo,'commit','-m','add module');git(f.repo,'push','origin','main');git(f.seed,'pull','--ff-only');
    await advance(f);const target=await advance({seed:childSeed}),plan=await previewProjectUpdate(f.repo,f.cache),rows=[];
    assert.deepEqual(plan.entries.map(row=>row.id),['.','deps/lib']);
    await executeProjectUpdate(plan,f.cache,row=>rows.push(row),()=>{});
    for(const id of ['.','deps/lib'])assert.ok(rows.some(row=>row.id===id&&row.status==='success'&&row.detail==='已快进'));
    // Both moved upstreams are fetched together before any repository fast-forwards.
    const fetching=rows.map((row,i)=>row.phase==='并行获取'?i:-1).filter(i=>i>=0),moving=rows.findIndex(row=>row.phase==='快进更新');
    assert.deepEqual(fetching.map(i=>rows[i].id),['.','deps/lib']);assert.ok(Math.max(...fetching)<moving);
    assert.equal(git(child,'rev-parse','HEAD'),target);assert.equal(git(f.repo,'diff','--cached','--name-only'),'');
});

test('a parent leaves its children\'s worktrees to them; an edit inside a child after preview still stops the run', async t => {
    const f = await fixture(t), child = path.join(f.repo, 'deps/lib'), remote = path.join(f.base, 'remote.git');
    const childRemote = path.join(f.base, 'child-remote.git'), childSeed = path.join(f.base, 'child-seed');
    git(f.base, 'clone', '--bare', remote, childRemote); git(f.base, 'clone', '--branch', 'main', childRemote, childSeed);
    git(childSeed, 'config', 'user.name', 'Git Desk Test'); git(childSeed, 'config', 'user.email', 'test@example.invalid');
    git(f.repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-b', 'main', childRemote, 'deps/lib');
    git(f.repo, 'commit', '-m', 'add module'); git(f.repo, 'push', 'origin', 'main'); git(f.seed, 'pull', '--ff-only');
    const clean = await previewProjectUpdate(f.repo, f.cache);
    await fs.writeFile(path.join(child, 'file.txt'), 'child edit\n');
    const plan = await previewProjectUpdate(f.repo, f.cache);
    // The parent no longer scans the child's files: its own state is the same, the child's state records the edit.
    assert.equal(plan.entries[0].state, clean.entries[0].state);
    assert.notEqual(plan.entries[1].state, clean.entries[1].state);
    await advance({ seed: childSeed }); await fs.writeFile(path.join(child, 'file.txt'), 'later child edit\n');
    await assert.rejects(executeProjectUpdate(plan, f.cache, () => {}, () => {}), /deps\/lib.*状态变化/);
    assert.equal(await fs.readFile(path.join(child, 'file.txt'), 'utf8'), 'later child edit\n');
    // A child replaced by a file is the parent's own change and still counts.
    await fs.rm(child, { recursive: true, force: true }); await fs.writeFile(child, 'not a module\n');
    const replaced = await previewProjectUpdate(f.repo, f.cache);
    assert.notEqual(replaced.entries[0].state, clean.entries[0].state);
});

test('missing remote branch is skipped without failing or rewriting the local branch',async t=>{
    const f=await fixture(t),before=git(f.repo,'rev-parse','HEAD');
    git(f.repo,'switch','-c','local-only');
    const plan=await previewProjectUpdate(f.repo,f.cache),rows=[];
    await executeProjectUpdate(plan,f.cache,row=>rows.push(row),()=>{});
    assert.equal(rows.at(-1).status,'skipped');
    assert.equal(git(f.repo,'rev-parse','HEAD'),before);
    assert.ok(!rows.some(row=>row.status==='failed'));
});

test('uninitialized module is skipped without failing the initialized repositories',async t=>{
    const f=await fixture(t);
    git(f.repo,'-c','protocol.file.allow=always','submodule','add','-b','main',path.join(f.base,'remote.git'),'deps/lib');
    git(f.repo,'commit','-m','add module');git(f.repo,'submodule','deinit','-f','deps/lib');
    const plan=await previewProjectUpdate(f.repo,f.cache),rows=[];
    await executeProjectUpdate(plan,f.cache,row=>rows.push(row),()=>{});
    assert.ok(rows.some(row=>row.id==='deps/lib'&&row.status==='skipped'));
    assert.ok(rows.some(row=>row.id==='.'&&row.status==='success'));
    assert.ok(!rows.some(row=>row.status==='failed'));
});

async function finishDeskUpdate(desk, plan) {
    desk.execute(plan.token);
    const started = Date.now();
    while (desk.task().status === 'running') {
        if (Date.now() - started > 30000) throw new Error('update test timeout');
        await new Promise(resolve => setTimeout(resolve, 15));
    }
    return desk.task();
}
async function deskUpdateFixture(t) {
    const f = await fixture(t);
    const { GitDesk } = require('../dist/git');
    f.desk = new GitDesk(f.repo, f.cache, { async checkEditor() {}, async beforeWorktreeChange() {}, async afterWorktreeChange() {} });
    const state = await f.desk.snapshot(true);
    f.plan = await f.desk.prepare({ repo: '.', action: 'updateAll', version: state.repositories[0].version });
    return f;
}
test('index cache refresh does not reject a semantically unchanged project update', async t => {
    const f = await deskUpdateFixture(t), index = path.join(f.repo, '.git/index');
    const before = await fs.readFile(index), future = new Date(Date.now() + 5000);
    await fs.utimes(path.join(f.repo, 'file.txt'), future, future);
    git(f.repo, 'update-index', '--refresh');
    assert.notDeepEqual(await fs.readFile(index), before, 'the raw index must actually change');
    const result = await finishDeskUpdate(f.desk, f.plan);
    assert.equal(result.status, 'success', result.log);
    assert.equal(result.repositories[0].status, 'success');
    assert.equal(await fs.readFile(path.join(f.repo, 'file.txt'), 'utf8'), 'base\n');
});
test('project update reports repository and staged changes without fetching or failing unstarted rows', async t => {
    const f = await deskUpdateFixture(t), remote = git(f.repo, 'rev-parse', 'refs/remotes/origin/main');
    await advance(f);
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'staged\n'); git(f.repo, 'add', 'file.txt');
    const result = await finishDeskUpdate(f.desk, f.plan);
    assert.equal(result.status, 'failed'); assert.equal(result.recovery, 'repreview');
    assert.match(result.log, /仓库 \./); assert.match(result.log, /暂存区条目/);
    assert.equal(result.repositories[0].status, 'skipped'); assert.equal(result.repositories[0].phase, '未执行');
    assert.equal(git(f.repo, 'rev-parse', 'refs/remotes/origin/main'), remote);
    assert.equal(git(f.repo, 'show', ':file.txt'), 'staged');
    assert.throws(() => f.desk.execute(f.plan.token), /过期/);
});
test('same-status dirty bytes and index flags remain protected by project update validation', async t => {
    // The upstream moves, so this repository will be written and must still look exactly as previewed.
    const f = await fixture(t); await advance(f); await fs.writeFile(path.join(f.repo, 'file.txt'), 'first\n');
    let plan = await previewProjectUpdate(f.repo, f.cache);
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'later\n');
    await assert.rejects(executeProjectUpdate(plan, f.cache, () => {}, () => {}), /仓库 \..*文件内容/);
    plan = await previewProjectUpdate(f.repo, f.cache);
    git(f.repo, 'update-index', '--assume-unchanged', 'file.txt');
    await assert.rejects(executeProjectUpdate(plan, f.cache, () => {}, () => {}), /索引标记/);
});

test('fast-forward with conflicting local edits reports the moved HEAD and exact retained stash',async t=>{
    legacyRestore(t);const f=await fixture(t);
    const tip=await advance(f,'file.txt');
    await fs.writeFile(path.join(f.repo,'file.txt'),'local edit\n');
    const rows=[],plan=await previewProjectUpdate(f.repo,f.cache);
    await assert.rejects(executeProjectUpdate(plan,f.cache,r=>rows.push(r),()=>{}), /未全部完成/);
    const row=rows.at(-1);
    assert.equal(row.phase,'已快进，待恢复本地改动');assert.equal(row.head,tip);
    assert.equal(row.stashOid,git(f.repo,'rev-parse','refs/stash'));
    assert.equal(git(f.repo,'rev-parse','HEAD'),tip);assert.ok(git(f.repo,'ls-files','-u'));
    assert.equal(git(f.repo,'show',row.stashOid+':file.txt'),'local edit');
});

test('restore conflict in an executable script names the file with conflict markers and how to resolve it',async t=>{
    legacyRestore(t);const f=await fixture(t);
    await fs.writeFile(path.join(f.seed,'launcher.py'),'print("upstream")\n');git(f.seed,'add','.');git(f.seed,'commit','-m','add launcher');git(f.seed,'push');
    git(f.repo,'pull','--ff-only');
    await fs.writeFile(path.join(f.seed,'launcher.py'),'print("upstream 2")\n');git(f.seed,'commit','-am','change launcher');git(f.seed,'push');
    await fs.writeFile(path.join(f.repo,'launcher.py'),'print("local")\n');
    const rows=[],plan=await previewProjectUpdate(f.repo,f.cache);
    await assert.rejects(executeProjectUpdate(plan,f.cache,r=>rows.push(r),()=>{}), /未全部完成/);
    const row=rows.at(-1);
    assert.equal(row.status,'failed');assert.equal(row.stashOid,git(f.repo,'rev-parse','refs/stash'));
    assert.match(row.detail,/1 个文件留有冲突标记：launcher\.py/);
    assert.match(row.detail,/launcher\.py 是脚本，解决前运行会报语法错误/);
    assert.match(row.detail,/删除冲突标记/);
    assert.match(await fs.readFile(path.join(f.repo,'launcher.py'),'utf8'),/^<<<<<<< /m);
});
test('incoming staged change is already incorporated; restore only the separate working edit',async t=>{
    const f=await fixture(t);
    await fs.writeFile(path.join(f.repo,'file.txt'),'upstream change\n');git(f.repo,'add','file.txt');
    await fs.writeFile(path.join(f.repo,'file.txt'),'my remaining work\n');
    const tip=await advance(f,'file.txt');
    const rows=[],plan=await previewProjectUpdate(f.repo,f.cache);
    await executeProjectUpdate(plan,f.cache,r=>rows.push(r),()=>{});
    assert.equal(rows.at(-1).status,'success');assert.equal(git(f.repo,'rev-parse','HEAD'),tip);
    assert.equal(git(f.repo,'diff','--cached','--name-only'),'');
    assert.equal(await fs.readFile(path.join(f.repo,'file.txt'),'utf8'),'my remaining work\n');
    assert.equal(git(f.repo,'stash','list'),'');
});

test('retained update stash is identified by index objects; guided editing resolves and permits a new update preview',async t=>{
 legacyRestore(t);const f=await deskUpdateFixture(t),tip=await advance(f,'file.txt');
 await fs.writeFile(path.join(f.repo,'file.txt'),'local edit\n');
 let state=await f.desk.snapshot(true);
 let plan=await f.desk.prepare({repo:'.',action:'updateAll',version:state.repositories[0].version});
 const failed=await finishDeskUpdate(f.desk,plan); assert.equal(failed.status,'failed');
 const row=failed.repositories[0]; const original=git(f.repo,'show',row.stashOid+':file.txt');
 const conflict=(await f.desk.diff({repo:'.',path:'file.txt',area:'conflict'})).conflict;
 assert.deepEqual(conflict.recovery,{stashOid:row.stashOid,head:tip});
 state=await f.desk.snapshot(true);
 plan=await f.desk.prepare({repo:'.',action:'resolveConflict',version:state.repositories[0].version,resolution:{path:'file.txt',version:conflict.version,mode:'edited',text:'upstream change\nlocal edit\n'}});
 assert.equal((await finishDeskUpdate(f.desk,plan)).status,'success');
 const saved=(await f.desk.diff({repo:'.',path:'file.txt',area:'conflict'})).conflict;
 assert.equal(saved.resolution,'content');
 state=await f.desk.snapshot(true);
 plan=await f.desk.prepare({repo:'.',action:'resolveConflict',version:state.repositories[0].version,resolution:{path:'file.txt',version:saved.version,mode:'content'}});
 assert.equal((await finishDeskUpdate(f.desk,plan)).status,'success');
 assert.equal(git(f.repo,'ls-files','-u'),''); assert.equal(git(f.repo,'show',row.stashOid+':file.txt'),original);
 state=await f.desk.snapshot(true);
 plan=await f.desk.prepare({repo:'.',action:'updateAll',version:state.repositories[0].version});
 assert.equal((await finishDeskUpdate(f.desk,plan)).status,'success');
 assert.equal(git(f.repo,'rev-parse','HEAD'),tip); assert.equal(git(f.repo,'rev-parse','refs/stash'),row.stashOid);
 assert.equal(await fs.readFile(path.join(f.repo,'file.txt'),'utf8'),'upstream change\nlocal edit\n');
});

test('an up-to-date repository edited after preview is left alone and not re-checked', async t => {
    const f = await fixture(t), head = git(f.repo, 'rev-parse', 'HEAD'); await fs.writeFile(path.join(f.repo, 'file.txt'), 'first\n');
    const plan = await previewProjectUpdate(f.repo, f.cache);
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'later\n'); git(f.repo, 'update-index', '--assume-unchanged', 'file.txt');
    const rows = [], writes = { complete: false, files: ['stale'] };
    await executeProjectUpdate(plan, f.cache, row => rows.push(row), () => {}, undefined, writes);
    assert.equal(rows.at(-1).status, 'success'); assert.match(rows.at(-1).detail, /已是最新（远端无变化，未获取）/);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head); assert.equal(git(f.repo, 'stash', 'list'), '');
    assert.equal(await fs.readFile(path.join(f.repo, 'file.txt'), 'utf8'), 'later\n');
    assert.deepEqual(writes, { complete: true, files: [] });
});
test('an unfinished Git operation started after preview still stops a repository that will be written', async t => {
    const f = await fixture(t); await advance(f);
    const plan = await previewProjectUpdate(f.repo, f.cache);
    await fs.writeFile(path.join(f.repo, '.git/BISECT_LOG'), 'git bisect start\n');
    await assert.rejects(executeProjectUpdate(plan, f.cache, () => {}, () => {}), /未完成 Git 操作/);
});
test('a fast-forward reports exactly the files it changed', async t => {
    const f = await fixture(t), target = await advance(f, 'assets/new.txt');
    const plan = await previewProjectUpdate(f.repo, f.cache), writes = { complete: false, files: [] };
    await executeProjectUpdate(plan, f.cache, () => {}, () => {}, undefined, writes);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), target);
    assert.deepEqual(writes, { complete: true, files: [path.join(f.repo, 'assets/new.txt')] });
});
test('a failed restore after a fast-forward leaves the changed-file list incomplete', async t => {
    legacyRestore(t); const f = await fixture(t); await advance(f, 'file.txt'); await fs.writeFile(path.join(f.repo, 'file.txt'), 'local edit\n');
    const plan = await previewProjectUpdate(f.repo, f.cache), writes = { complete: true, files: [] };
    await assert.rejects(executeProjectUpdate(plan, f.cache, () => {}, () => {}, undefined, writes), /未全部完成/);
    assert.equal(writes.complete, false);
});
async function recordingDesk(t) {
    const f = await fixture(t), calls = [];
    const { GitDesk } = require('../dist/git');
    f.editor = [];
    f.desk = new GitDesk(f.repo, f.cache, { async checkEditor(requireScene, relevant) { f.editor.push(['check', relevant]); },
        async beforeWorktreeChange(relevant) { f.editor.push(['pause', relevant]); }, async afterWorktreeChange(relevant, written) { calls.push(written); } });
    f.calls = calls;
    f.prepare = async () => f.desk.prepare({ repo: '.', action: 'updateAll', version: (await f.desk.snapshot(true)).repositories[0].version });
    return f;
}
test('Git Desk skips the Creator asset refresh when the project update changed nothing', async t => {
    const f = await recordingDesk(t);
    const result = await finishDeskUpdate(f.desk, await f.prepare());
    assert.equal(result.status, 'success', result.log);
    // Nothing to write: Creator is neither paused nor refreshed.
    assert.deepEqual(f.calls, []); assert.match(result.log, /跳过资源刷新与场景重新加载/); assert.match(result.log, /不暂停 Creator 资源导入/);
    assert.deepEqual(f.editor, [['check', []]]);
});
test('Git Desk hands Creator only the files the project update changed', async t => {
    const f = await recordingDesk(t); await advance(f, 'assets/ui/panel.prefab');
    const result = await finishDeskUpdate(f.desk, await f.prepare());
    assert.equal(result.status, 'success', result.log);
    assert.deepEqual(f.calls, [[path.join(f.repo, 'assets/ui/panel.prefab')]]);
});
test('Git Desk falls back to a full asset refresh when a repository may hold unlisted writes', async t => {
    legacyRestore(t); const f = await recordingDesk(t); await advance(f, 'file.txt'); await fs.writeFile(path.join(f.repo, 'file.txt'), 'local edit\n');
    const result = await finishDeskUpdate(f.desk, await f.prepare());
    assert.equal(result.status, 'failed');
    assert.deepEqual(f.calls, [undefined]);
});

test('a local edit that would conflict with the update leaves that repository untouched and names the file', async t => {
    const f = await fixture(t), head = git(f.repo, 'rev-parse', 'HEAD'); await advance(f, 'file.txt');
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'local edit\n');
    const plan = await previewProjectUpdate(f.repo, f.cache), rows = [], writes = { complete: false, files: [] };
    await assert.rejects(executeProjectUpdate(plan, f.cache, row => rows.push(row), () => {}, undefined, writes), /未全部完成/);
    const row = rows.at(-1);
    assert.equal(row.status, 'failed'); assert.match(row.detail, /本地未提交改动和这次更新改到同一处：file\.txt/); assert.match(row.detail, /此仓库没有更新/);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head); assert.equal(await fs.readFile(path.join(f.repo, 'file.txt'), 'utf8'), 'local edit\n');
    assert.equal(git(f.repo, 'stash', 'list'), ''); assert.equal(git(f.repo, 'ls-files', '-u'), '');
    assert.deepEqual(writes, { complete: true, files: [] });
});
test('local and upstream edits to different lines of one file still update and merge', async t => {
    const f = await fixture(t), lines = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
    await fs.writeFile(path.join(f.seed, 'file.txt'), lines.join('\n') + '\n'); git(f.seed, 'commit', '-am', 'lines'); git(f.seed, 'push'); git(f.repo, 'pull', '--ff-only');
    await fs.writeFile(path.join(f.seed, 'file.txt'), ['ONE', ...lines.slice(1)].join('\n') + '\n'); git(f.seed, 'commit', '-am', 'upstream'); git(f.seed, 'push');
    const tip = git(f.seed, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(f.repo, 'file.txt'), [...lines.slice(0, 6), 'SEVEN'].join('\n') + '\n');
    const plan = await previewProjectUpdate(f.repo, f.cache), rows = [];
    await executeProjectUpdate(plan, f.cache, row => rows.push(row), () => {});
    assert.equal(rows.at(-1).status, 'success'); assert.equal(git(f.repo, 'rev-parse', 'HEAD'), tip);
    assert.equal(await fs.readFile(path.join(f.repo, 'file.txt'), 'utf8'), ['ONE', ...lines.slice(1, 6), 'SEVEN'].join('\n') + '\n');
});
test('a local deletion of a file the update changes counts as a conflict', async t => {
    const f = await fixture(t), head = git(f.repo, 'rev-parse', 'HEAD'); await advance(f, 'file.txt');
    await fs.rm(path.join(f.repo, 'file.txt'));
    const plan = await previewProjectUpdate(f.repo, f.cache), rows = [];
    await assert.rejects(executeProjectUpdate(plan, f.cache, row => rows.push(row), () => {}), /未全部完成/);
    assert.match(rows.at(-1).detail, /file\.txt/); assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
});
test('the runner reports the exact paths it will write before writing, and stops untouched when told to', async t => {
    const f = await fixture(t), head = git(f.repo, 'rev-parse', 'HEAD'); await advance(f, 'assets/a.prefab');
    const plan = await previewProjectUpdate(f.repo, f.cache), seen = [];
    await assert.rejects(executeProjectUpdate(plan, f.cache, () => {}, () => {}, undefined, undefined, async touched => { seen.push(touched); throw new Error('unsaved prefab'); }), /unsaved prefab/);
    assert.deepEqual(seen, [['assets/a.prefab']]); assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
    await assert.rejects(fs.access(path.join(f.repo, 'assets/a.prefab')));
    await executeProjectUpdate(await previewProjectUpdate(f.repo, f.cache), f.cache, () => {}, () => {}, undefined, undefined, async touched => { seen.push(touched); });
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), git(f.seed, 'rev-parse', 'HEAD'));
    await executeProjectUpdate(await previewProjectUpdate(f.repo, f.cache), f.cache, () => {}, () => {}, undefined, undefined, async touched => { seen.push(touched); });
    assert.deepEqual(seen, [['assets/a.prefab'], ['assets/a.prefab'], []]);
});
test('the preview estimates touched paths from remote refs on disk without fetching', async t => {
    const f = await fixture(t);
    assert.deepEqual((await previewProjectUpdate(f.repo, f.cache)).touched, []);
    await advance(f, 'assets/scene/main.scene'); git(f.repo, 'fetch', 'origin');
    assert.deepEqual((await previewProjectUpdate(f.repo, f.cache)).touched, ['assets/scene/main.scene']);
});
test('Git Desk checks Creator only against the files the update will write and pauses only then', async t => {
    const f = await recordingDesk(t); await advance(f, 'assets/ui/panel.prefab');
    const result = await finishDeskUpdate(f.desk, await f.prepare());
    assert.equal(result.status, 'success', result.log);
    // Preview has not fetched yet, so its estimate is empty; execution checks the exact list after fetching.
    assert.deepEqual(f.editor, [['check', []], ['check', ['assets/ui/panel.prefab']], ['pause', ['assets/ui/panel.prefab']]]);
});
test('an LFS file edited both locally and upstream is predicted as a conflict without touching the repository', async t => {
    try { git(__dirname, 'lfs', 'version'); } catch { t.skip('git-lfs not installed'); return; }
    const f = await fixture(t);
    for (const repo of [f.seed, f.repo]) git(repo, 'lfs', 'install', '--local');
    await fs.writeFile(path.join(f.seed, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    await fs.writeFile(path.join(f.seed, 'asset.bin'), 'binary payload v1\n'); git(f.seed, 'add', '.'); git(f.seed, 'commit', '-m', 'lfs asset'); git(f.seed, 'push');
    git(f.repo, 'pull', '--ff-only'); const head = git(f.repo, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(f.seed, 'asset.bin'), 'binary payload v2\n'); git(f.seed, 'add', '.'); git(f.seed, 'commit', '-m', 'lfs update'); git(f.seed, 'push');
    await fs.writeFile(path.join(f.repo, 'asset.bin'), 'local payload\n');
    const plan = await previewProjectUpdate(f.repo, f.cache), rows = [];
    await assert.rejects(executeProjectUpdate(plan, f.cache, row => rows.push(row), () => {}), /未全部完成/);
    assert.match(rows.at(-1).detail, /asset\.bin/); assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head);
    assert.equal(await fs.readFile(path.join(f.repo, 'asset.bin'), 'utf8'), 'local payload\n');
});
async function conflictRow(f) {
    const plan = await previewProjectUpdate(f.repo, f.cache), rows = [];
    await assert.rejects(executeProjectUpdate(plan, f.cache, row => rows.push(row), () => {}), /未全部完成/);
    return rows.at(-1);
}
async function chooseAndUpdate(f, choice) {
    const plan = await previewProjectUpdate(f.repo, f.cache), rows = [], writes = { complete: false, files: [] };
    let error;
    try { await executeProjectUpdate({ ...plan, resolve: [choice] }, f.cache, row => rows.push(row), () => {}, undefined, writes); } catch (caught) { error = caught; }
    return { row: rows.at(-1), writes, error };
}
test('a predicted conflict row carries the files, HEAD and target commit a one-click choice binds to', async t => {
    const f = await fixture(t), head = git(f.repo, 'rev-parse', 'HEAD'), tip = await advance(f, 'file.txt');
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'local edit\n');
    const row = await conflictRow(f);
    assert.deepEqual(row.conflicts, { files: ['file.txt'], head, upstream: tip });
    assert.match(row.detail, /保留我的.*用远端的/);
});
test('use remote: the conflicting file takes the update and the local edit stays in a kept backup Stash', async t => {
    const f = await fixture(t), tip = await advance(f, 'file.txt');
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'local edit\n'); await fs.writeFile(path.join(f.repo, 'notes.txt'), 'untracked note\n');
    const conflicts = (await conflictRow(f)).conflicts;
    const { row, writes, error } = await chooseAndUpdate(f, { id: '.', side: 'remote', ...conflicts });
    assert.equal(error, undefined); assert.equal(row.status, 'success'); assert.match(row.detail, /冲突文件改用远端版本：file\.txt/);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), tip);
    assert.equal(await fs.readFile(path.join(f.repo, 'file.txt'), 'utf8'), 'upstream change\n');
    assert.equal(await fs.readFile(path.join(f.repo, 'notes.txt'), 'utf8'), 'untracked note\n');
    assert.equal(git(f.repo, 'status', '--porcelain', '--untracked-files=no'), '');
    const stashes = git(f.repo, 'stash', 'list').split('\n');
    assert.equal(stashes.length, 1); assert.match(stashes[0], /Git Desk 冲突备份（用远端的）/);
    assert.equal(git(f.repo, 'show', 'stash@{0}:file.txt'), 'local edit');
    assert.ok(writes.complete && writes.files.some(name => name.endsWith('file.txt')));
});
test('keep mine: HEAD moves, the conflicting file keeps the local bytes and shows as a local edit', async t => {
    const f = await fixture(t), tip = await advance(f, 'file.txt');
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'local edit\n'); git(f.repo, 'add', 'file.txt');
    const conflicts = (await conflictRow(f)).conflicts;
    const { row, error } = await chooseAndUpdate(f, { id: '.', side: 'mine', ...conflicts });
    assert.equal(error, undefined); assert.equal(row.status, 'success'); assert.match(row.detail, /冲突文件保留你的版本：file\.txt/);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), tip);
    assert.equal(await fs.readFile(path.join(f.repo, 'file.txt'), 'utf8'), 'local edit\n');
    assert.equal(git(f.repo, 'status', '--porcelain'), 'M file.txt'); assert.equal(git(f.repo, 'diff', '--cached', '--name-only'), '');
    assert.match(git(f.repo, 'stash', 'list'), /Git Desk 冲突备份（保留我的）/);
});
test('keep mine on a local deletion removes the file again after the update', async t => {
    const f = await fixture(t), tip = await advance(f, 'file.txt');
    await fs.rm(path.join(f.repo, 'file.txt'));
    const conflicts = (await conflictRow(f)).conflicts;
    const { row } = await chooseAndUpdate(f, { id: '.', side: 'mine', ...conflicts });
    assert.equal(row.status, 'success'); assert.equal(git(f.repo, 'rev-parse', 'HEAD'), tip);
    await assert.rejects(fs.stat(path.join(f.repo, 'file.txt')));
    assert.equal(git(f.repo, 'status', '--porcelain'), 'D file.txt'); assert.equal(git(f.repo, 'diff', '--cached', '--name-only'), '');
});
test('a choice made for other files, another HEAD or another target leaves the repository untouched and lists the conflict again', async t => {
    const f = await fixture(t), head = git(f.repo, 'rev-parse', 'HEAD'); await advance(f, 'file.txt');
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'local edit\n');
    const conflicts = (await conflictRow(f)).conflicts;
    for (const choice of [{ ...conflicts, files: ['other.txt'] }, { ...conflicts, upstream: head }]) {
        const { row, error } = await chooseAndUpdate(f, { id: '.', side: 'remote', ...choice });
        assert.ok(error); assert.equal(row.status, 'failed'); assert.match(row.detail, /没有按上次的选择处理/);
        assert.deepEqual(row.conflicts, conflicts);
        assert.equal(git(f.repo, 'rev-parse', 'HEAD'), head); assert.equal(await fs.readFile(path.join(f.repo, 'file.txt'), 'utf8'), 'local edit\n');
        assert.equal(git(f.repo, 'stash', 'list'), '');
    }
});
test('Git Desk asks for confirmation every time for a conflict choice and passes it to the runner', async t => {
    const f = await fixture(t), tip = await advance(f, 'file.txt');
    await fs.writeFile(path.join(f.repo, 'file.txt'), 'local edit\n');
    const conflicts = (await conflictRow(f)).conflicts;
    const { GitDesk } = require('../dist/git');
    const desk = new GitDesk(f.repo, f.cache, { async checkEditor() {}, async beforeWorktreeChange() {}, async afterWorktreeChange() {} });
    const version = (await desk.snapshot(true)).repositories[0].version;
    await assert.rejects(desk.prepare({ repo: '.', action: 'updateAll', version, conflictChoice: { repo: '.', side: 'theirs', ...conflicts } }), /无效的冲突处理选择/);
    const plain = await desk.prepare({ repo: '.', action: 'updateAll', version });
    assert.ok(plain.repeatConfirmationKey);
    const plan = await desk.prepare({ repo: '.', action: 'updateAll', version, conflictChoice: { repo: '.', side: 'remote', ...conflicts } });
    assert.equal(plan.repeatConfirmationKey, undefined);
    assert.ok(plan.warnings.some(text => /用远端的：file\.txt/.test(text) && /Stash/.test(text)));
    const task = await finishDeskUpdate(desk, plan);
    assert.equal(task.status, 'success', task.log);
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), tip); assert.equal(await fs.readFile(path.join(f.repo, 'file.txt'), 'utf8'), 'upstream change\n');
    assert.match(git(f.repo, 'stash', 'list'), /Git Desk 冲突备份（用远端的）/);
});
test('a saved update result keeps the conflict choice and the help names both choices', async t => {
    const { UpdateResultStore } = require('../dist/update-results'), { updateFailureHelp } = require('../dist/update-help');
    const f = await fixture(t), hash = 'a'.repeat(40);
    const row = { id: '.', status: 'failed', phase: '未更新', detail: 'x', conflicts: { files: ['file.txt'], head: hash, upstream: hash } };
    const store = new UpdateResultStore(f.cache, f.repo), now = new Date().toISOString();
    assert.equal(store.save({ id: '1', title: '快进更新全部仓库', status: 'failed', log: '', startedAt: now, finishedAt: now, repositories: [row] }), true);
    assert.deepEqual(store.read().repositories[0].conflicts, row.conflicts);
    assert.equal(store.save({ id: '1', title: '快进更新全部仓库', status: 'failed', log: '', startedAt: now, finishedAt: now, repositories: [{ ...row, conflicts: { files: [], head: hash, upstream: hash } }] }), false);
    assert.match(updateFailureHelp(row).title, /选择保留哪一边/);
});
