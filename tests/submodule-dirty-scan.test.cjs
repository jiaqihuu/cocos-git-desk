const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),{execFileSync}=require('node:child_process');
const {GitDesk,parseStatus}=require('../dist/git');
const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim();
// 父仓库 status 改用 --ignore-submodules=dirty，子模块内部改动按子模块自己的扫描补回父仓库；结果要和 Git 用 none 时一致。
async function fixture(t){
 const dir=path.resolve(__dirname,'../.cache');await fs.mkdir(dir,{recursive:true});const base=await fs.mkdtemp(path.join(dir,'submodule-dirty-'));t.after(()=>fs.rm(base,{recursive:true,force:true}));
 for(const name of ['main','seed']){const p=path.join(base,name);await fs.mkdir(p);git(p,'init','-b','dev');git(p,'config','user.name','Fixture');git(p,'config','user.email','fixture@example.invalid');await fs.writeFile(path.join(p,'file.txt'),'base\n');git(p,'add','file.txt');git(p,'commit','-m','base');}
 const repo=path.join(base,'main'),seed=path.join(base,'seed');
 for(const name of ['modules/child','other','third'])git(repo,'-c','protocol.file.allow=always','submodule','add',seed,name);
 for(const name of ['modules/child','other','third']){const p=path.join(repo,name);git(p,'config','user.name','Fixture');git(p,'config','user.email','fixture@example.invalid');}
 git(repo,'commit','-am','modules');
 const service=new GitDesk(repo,path.join(base,'cache'),{checkEditor:async()=>{}}),commands=[];const original=service.git.bind(service);service.git=async(cwd,args,opts)=>{commands.push({cwd,args});return original(cwd,args,opts);};
 const expected=()=>parseStatus(execFileSync('git',['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none'],{cwd:repo,encoding:'utf8'})).map(f=>[f.path,f.index+f.worktree]);
 const actual=s=>s.repositories[0].files.map(f=>[f.path,f.index+f.worktree]);
 return{repo,service,commands,expected,actual};
}
test('parent status skips submodule work trees and still matches Git with --ignore-submodules=none',async t=>{const f=await fixture(t);
 await fs.writeFile(path.join(f.repo,'modules/child/file.txt'),'dirty only\n');
 await fs.writeFile(path.join(f.repo,'other/new.txt'),'untracked only\n');
 const third=path.join(f.repo,'third');await fs.writeFile(path.join(third,'file.txt'),'moved\n');git(third,'commit','-qam','move pointer');git(f.repo,'add','third');await fs.writeFile(path.join(third,'file.txt'),'moved and dirty\n');
 await fs.writeFile(path.join(f.repo,'file.txt'),'parent edit\n');
 const snapshot=await f.service.snapshot(true);
 assert.deepEqual(f.actual(snapshot),f.expected());
 assert.deepEqual(f.actual(snapshot).map(r=>r[0]),['file.txt','modules/child','other','third']);
 assert(snapshot.repositories[0].files.filter(file=>file.path!=='file.txt').every(file=>file.submodule));
 const parentStatus=f.commands.filter(c=>c.cwd===f.repo&&c.args.includes('status'));
 assert.equal(parentStatus.length,1);assert(parentStatus[0].args.includes('--ignore-submodules=dirty'));
});
test('clean submodules leave the parent version as Git status alone would give it',async t=>{const f=await fixture(t);const clean=await f.service.snapshot(true);assert.deepEqual(f.actual(clean),[]);
 await fs.writeFile(path.join(f.repo,'modules/child/file.txt'),'dirty\n');const dirty=await f.service.snapshot(true);
 assert.notEqual(dirty.repositories[0].version,clean.repositories[0].version,'a submodule turning dirty changes the parent version');
 await fs.writeFile(path.join(f.repo,'modules/child/file.txt'),'base\n');const again=await f.service.snapshot(true);
 assert.equal(again.repositories[0].version,clean.repositories[0].version);
});
test('a scoped refresh of a submodule updates the parent mark from the fresh child',async t=>{const f=await fixture(t);await f.service.snapshot(true);
 await fs.writeFile(path.join(f.repo,'modules/child/file.txt'),'dirty\n');f.commands.length=0;
 const next=await f.service.snapshot(true,'modules/child');
 assert.deepEqual(next.repositories[0].files.map(file=>[file.path,file.index+file.worktree]),[['modules/child',' M']]);
 assert.deepEqual(f.commands.filter(c=>c.args[0]==='status').map(c=>path.relative(f.repo,c.cwd)||'.'),['modules/child','.']);
});
test('an unreadable submodule is asked about with Git none for its own path only',async t=>{const f=await fixture(t);const child=path.join(f.repo,'other');
 git(child,'config','extensions.partialClone','origin');await fs.writeFile(path.join(child,'file.txt'),'dirty but unreadable\n');
 const snapshot=await f.service.snapshot(true),other=snapshot.repositories.find(r=>r.id==='other');
 assert.match(other.error,/Partial clone/);
 assert.deepEqual(f.actual(snapshot),[['other',' M']]);
 const fallback=f.commands.filter(c=>c.cwd===f.repo&&c.args.includes('--ignore-submodules=none'));
 assert.equal(fallback.length,1);assert.deepEqual(fallback[0].args.slice(fallback[0].args.indexOf('--')+1),['other']);
});
