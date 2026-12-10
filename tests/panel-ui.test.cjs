const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{createRequire}=require('node:module');
const {tooltipTitle,setTooltipTitle,TOOLTIP_DELAY_MS}=require('../dist/panel-tooltips');
function fixtureFrom(name){const file=path.join(__dirname,name),context={exports:{},require:name=>name==='node:test'?()=>{}:createRequire(file)(name),__dirname};vm.runInNewContext(fs.readFileSync(file,'utf8')+'\nexports.fixture=fixture;',context);return context.exports.fixture();}
test('whole-project update hint names the repositories with updates and their incoming commits, nothing else',()=>{
 const {c,get}=fixtureFrom('control-updates.test.cjs');
 const now=Date.now(),iso=minutes=>new Date(now-minutes*60000).toISOString();
 const main={id:'.',name:'DemoProject',branch:'dev',upstream:'origin/dev',initialized:true,behind:1,ahead:0,
  incoming:[{sha:'abc1234',subject:'修复切换页面后计时停止',author:'lin',date:iso(5)}]};
 const sub={...main,id:'assets/shared',name:'subGame',behind:7,ahead:2,incoming:Array.from({length:5},(_,i)=>({sha:'s'+i,subject:'子游戏改动 '+i,author:'wu',date:iso(120)}))};
 c.snapshot={repositories:[main,sub,{...main,id:'broken',name:'broken',error:'failed'},{...main,id:'uninitialized',name:'uninitialized',initialized:false},{...main,id:'untracked',name:'untracked',upstream:''}],
  fetchedAt:{'.':iso(3),'assets/shared':iso(12)}};
 c.updateButtons();const button=get('update-all'),hint=tooltipTitle(button);
 assert.equal(button.getAttribute('data-count'),'2');
 assert.match(hint,/2 个仓库有更新/);
 assert.match(hint,/\nDemoProject · dev：1 个新提交\n· 修复切换页面后计时停止（lin，5 分钟前）/);
 assert.match(hint,/\nsubGame · dev：7 个新提交，本地另有 2 个未推送\n· 子游戏改动 0（wu，2 小时前）/);
 assert.match(hint,/子游戏改动 4[^\n]*\n· 还有 2 个/);
 assert.match(hint,/broken：读取失败/);assert.doesNotMatch(hint,/获取/,'fresh data needs no fetch line');
 assert.doesNotMatch(hint,/uninitialized|untracked|本地远端缓存|并行检查|保护规则|角标|origin\/dev|abc1234/);
 c.snapshot.fetchedAt={'.':iso(150),'assets/shared':iso(30)};c.updateButtons();assert.match(tooltipTitle(button),/2 小时前获取，点刷新看最新/);c.snapshot.fetchedAt={'.':iso(3),'assets/shared':iso(12)};
 delete main.incoming;c.updateButtons();assert.match(tooltipTitle(button),/DemoProject · dev：1 个新提交\n· 提交标题没读到，点刷新重试/);
 main.behind=0;sub.behind=0;c.snapshot.repositories=[main,sub];c.updateButtons();assert.equal(button.getAttribute('data-count'),'');
 assert.match(tooltipTitle(button),/没有发现更新/);assert.doesNotMatch(tooltipTitle(button),/获取/);
 c.snapshot.fetchedAt={};c.updateButtons();assert.match(tooltipTitle(button),/还没从远端获取过/);
 c.snapshot.repositories=[{...main,behind:1,incoming:[]},{...main,id:'other/DemoProject',behind:1,incoming:[]}];c.updateButtons();assert.match(tooltipTitle(button),/DemoProject（other\/DemoProject）/);
 c.snapshot.repositories=Array.from({length:101},(_,i)=>({...main,id:String(i),behind:1}));c.updateButtons();assert.equal(button.getAttribute('data-count'),'99+');assert.match(tooltipTitle(button),/101 个仓库/);
 c.snapshot=undefined;c.updateButtons();assert.equal(button.getAttribute('data-count'),'');assert.doesNotMatch(tooltipTitle(button),/101 个仓库/);
});
test('pull and push use numeric badges with no duplicate sync button',()=>{
 const {c,get}=fixtureFrom('control-updates.test.cjs'),repo=c.details.repo,pull=get('pull'),push=get('push');
 Object.assign(repo,{upstream:'origin/dev',ahead:3,behind:2});c.updateButtons();
 assert.equal(pull.getAttribute('data-count'),'2');assert.equal(push.getAttribute('data-count'),'3');assert.equal(pull.disabled,false);assert.equal(push.disabled,false);
 assert.match(tooltipTitle(pull),/待拉取 2 个提交/);assert.match(tooltipTitle(push),/待推送 3 个提交/);
 repo.ahead=0;repo.behind=0;c.updateButtons();
 assert.equal(pull.getAttribute('data-count'),'');assert.equal(push.getAttribute('data-count'),'');assert.equal(pull.disabled,true);assert.equal(push.disabled,true);assert.equal(get('refresh').disabled,false);
 repo.ahead=120;repo.behind=1;c.updateButtons();assert.equal(push.getAttribute('data-count'),'99+');assert.match(tooltipTitle(push),/120 个提交/);
 repo.ahead=0;c.updateButtons();assert.equal(push.disabled,true);assert.equal(pull.disabled,false);
 repo.ahead=1;repo.behind=0;c.updateButtons();assert.equal(push.disabled,false);assert.equal(pull.disabled,true);
 c.busy=true;c.updateButtons();assert.equal(push.disabled,true);c.busy=false;
 repo.upstream='';c.updateButtons();assert.equal(push.disabled,false);assert.equal(pull.disabled,true);assert.equal(push.getAttribute('data-count'),'');assert.match(tooltipTitle(push),/首次发布/);
 repo.upstream='origin/dev';repo.ahead=undefined;repo.behind=undefined;c.updateButtons();assert.equal(push.disabled,false);assert.equal(push.getAttribute('data-count'),'');assert.match(tooltipTitle(push),/数量不可用/);
 repo.error='read failed';repo.ahead=9;c.updateButtons();assert.equal(push.disabled,true);assert.equal(push.getAttribute('data-count'),'');
 assert.doesNotMatch(fs.readFileSync(path.resolve(__dirname,'../static/panel.html'),'utf8'),/id="sync-push"/);
});
test('diff views and no-op selection/filter buttons are hidden only without applicable content',()=>{
 const {c,get}=fixtureFrom('control-updates.test.cjs');c.updateButtons();assert.equal(get('patch-tab').hidden,true);assert.equal(get('sides-tab').hidden,true);assert.equal(get('working-filter-clear').hidden,true);assert.equal(get('lines-clear').hidden,true);
 c.currentFile={area:'worktree'};c.currentDiff={before:{text:'a'},after:{text:'b'},partial:{hunks:[]}};c.selectedLines.add('line');c.workingFilter.text='a';c.updateButtons();assert.equal(get('patch-tab').hidden,false);assert.equal(get('sides-tab').hidden,false);assert.equal(get('lines-clear').hidden,false);assert.equal(get('working-filter-clear').hidden,false);
 c.busy=true;c.updateButtons();assert.equal(get('patch-tab').hidden,false);assert.equal(get('line-action').disabled,true);c.busy=false;c.currentFile={area:'tree'};c.updateButtons();assert.equal(get('patch-tab').hidden,true);
});
test('history displays seconds and timezone and invalidates same-day time edits',()=>{
 const {c}=fixtureFrom('detail-refresh.test.cjs');c.commits[0].date='2026-10-25T10:02:03+08:00';c.renderHistory();const row=c.el('commit-list').children[0];assert.match(row.children[1].children[1].textContent,/10:02:03\+08:00/);assert.match(tooltipTitle(row),/10:02:03/);c.commits[0].date='2026-10-25T11:02:03+08:00';c.renderHistory();assert.notEqual(c.el('commit-list').children[0],row);
});
test('custom tooltip titles retain context without restoring native browser titles',()=>{
 const e={title:'',dataset:{gdTooltip:'old'}};setTooltipTitle(e,'new\ncontext');assert.equal(tooltipTitle(e),'new\ncontext');assert.equal(e.title,'');e.title='external title';assert.equal(tooltipTitle(e),'external title');assert.equal(TOOLTIP_DELAY_MS,150);
});
test('empty panes yield space while drafts, staged files, errors and selected details stay accessible',()=>{
 const {c,get,app}=fixtureFrom('control-updates.test.cjs');for(const id of ['viewer-tools','file-title','commit-box','log','toggle-log','message'])get(id);for(const id of ['merge-tools','commit-inspector','file-compare-tools'])get(id).hidden=true;c.drafts=new Map();c.renderContextualRegions();assert(app.classList.contains('viewer-empty'));assert.equal(get('commit-box').hidden,true);
 c.drafts.set('.', {message:'keep my draft'});get('message').value='keep my draft';c.renderContextualRegions();assert.equal(get('commit-box').hidden,false);assert.equal(get('message').value,'keep my draft');c.drafts.set('.',{message:'',error:'save failed'});c.renderContextualRegions();assert.equal(get('commit-box').hidden,false);
 c.drafts.clear();c.details.repo.files=[{index:'M',worktree:' ',path:'a'}];c.renderContextualRegions();assert.equal(get('commit-box').hidden,false);c.details.repo.files=[];c.currentFile={path:'a',area:'worktree'};c.currentDiff={};c.renderContextualRegions();assert.equal(app.classList.contains('viewer-empty'),false);assert.equal(get('viewer-tools').hidden,false);
 c.currentDiff=undefined;c.currentFile=undefined;get('commit-inspector').hidden=false;c.renderContextualRegions();assert.equal(app.classList.contains('viewer-empty'),false);assert.equal(get('viewer-tools').hidden,true);
});
test('modal dismissal cancels only idle confirmations and never grants approval',()=>{
 const {c,get}=fixtureFrom('control-updates.test.cjs');let canceled=0,logs=0,results=0;c.cancelDialog=()=>canceled++;c.toggleLog=()=>logs++;c.closeProjectUpdate=()=>results++;c.updateButtons=()=>{};c.scopeReviewRequests=[];c.scopeReviewEpoch=0;get('scope-reviews-open').focus=()=>{};get('scope-review-modal').hidden=false;c.scopeReview={id:'pending'};
 c.busy=true;c.dismissModal('modal');assert.equal(canceled,0);c.busy=false;c.planning=true;c.dismissModal('amend-modal');assert.equal(canceled,0);c.planning=false;c.dismissModal('modal');assert.equal(canceled,1);
 c.dismissModal('scope-review-modal');assert.equal(c.scopeReview,undefined);assert.equal(get('scope-review-modal').hidden,true);assert.equal(c.scopeReviewEpoch,1);c.dismissModal('log-dialog');assert.equal(logs,1);c.dismissModal('project-update-progress');assert.equal(results,1);
});
test('update-all bubble is laid out as repository header, commit titles, then faint author and time; no title or footer lines',()=>{
 const {projectUpdateView}=require('../dist/update-hint');
 class E{constructor(tag){this.tagName=tag;this.className='';this.children=[];this._text='';}append(...nodes){this.children.push(...nodes);}set textContent(v){this._text=v;}get textContent(){return this._text+this.children.map(c=>c.textContent).join('');}}
 const doc={createElement:tag=>new E(tag)},now=Date.now(),iso=m=>new Date(now-m*60000).toISOString();
 const find=(node,cls,out=[])=>{if(node.className===cls)out.push(node);for(const c of node.children)find(c,cls,out);return out;};
 const main={id:'.',name:'DemoProject',branch:'dev',upstream:'origin/dev',initialized:true,behind:1,ahead:0,incoming:[{sha:'a',subject:'清理旧版资源接口',author:'demo-author',date:iso(8)}]};
 let root=projectUpdateView(doc,[main],[main],{'.':iso(1)},now);
 assert.equal(find(root,'gd-update-tip-summary').length,0,'one repository needs no count line');
 assert.equal(find(root,'gd-update-tip-name')[0].textContent,'DemoProject');assert.equal(find(root,'gd-update-tip-branch')[0].textContent,'dev');
 assert.equal(find(root,'gd-update-tip-count')[0].textContent,'1 个新提交');
 assert.equal(find(root,'gd-update-tip-subject')[0].textContent,'清理旧版资源接口');assert.equal(find(root,'gd-update-tip-meta')[0].textContent,'demo-author · 8 分钟前');
 assert.equal(find(root,'gd-update-tip-foot').length,0);assert.doesNotMatch(root.textContent,/整体更新项目|预览后确认执行|获取/);
 const sub={...main,id:'assets/sub',name:'sub',behind:8,ahead:2,incoming:Array.from({length:5},(_,i)=>({sha:String(i),subject:'改动 '+i,author:'wu',date:iso(90)}))};
 root=projectUpdateView(doc,[main,sub,{...main,id:'x',name:'broken',error:'e'}],[main,sub],{'.':iso(1),'assets/sub':iso(200)},now);
 assert.equal(find(root,'gd-update-tip-summary')[0].textContent,'2 个仓库有更新');assert.equal(find(root,'gd-update-tip-repo').length,2);
 assert.equal(find(root,'gd-update-tip-warn')[0].textContent,'本地另有 2 个未推送');assert.equal(find(root,'gd-update-tip-more')[0].textContent,'还有 3 个');
 assert.equal(find(root,'gd-update-tip-error')[0].textContent,'读取失败');assert.match(find(root,'gd-update-tip-foot')[0].textContent,/3 小时前获取/);
 root=projectUpdateView(doc,[{...main,behind:0}],[],{},now);assert.equal(find(root,'gd-update-tip-empty')[0].textContent,'没有发现更新');assert.match(find(root,'gd-update-tip-foot')[0].textContent,/还没从远端获取过/);
});
