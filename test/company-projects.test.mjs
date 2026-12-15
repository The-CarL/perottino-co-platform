import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { createWork } from '../src/company-work.mjs';
import { createProjects } from '../src/company-projects.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { eventRows } from '../src/company-events.mjs';
import { createLocalProjectGit } from '../src/project-git-local.mjs';
import { sourceFiles } from '../src/project-source.mjs';

async function fixture(t,ceoId=()=>'ceo') {
  const directory=await mkdtemp(join(tmpdir(),'company-project-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const repo=join(directory,'projects.git'),db=join(directory,'state.sqlite');
  const people={ceo:{id:'ceo',managerId:null},engineer:{id:'engineer',managerId:'ceo'},unrelated:{id:'unrelated',managerId:'ceo'}};
  const store={employee:async id=>people[id],ceoId};
  let count=0,clock=Date.now();
  const time=()=>clock;
  function open(git=createLocalProjectGit({directory:repo})) {
    const records=makeSqliteRecords({filename:db});t.after(()=>records.close());
    const work=createWork({records,employee:store.employee,ceoId,now:time});
    return {...createProjects({records,work,store,git,now:time}),work};
  }
  const service=open();
  async function assign() {
    const {goal}=await service.work.execute('owner','goal.create',{accountableId:'ceo',outcome:'An app',successCriteria:'It works',requestId:'g'+(++count)});
    const {task}=await service.work.execute('ceo','task.create',{goalId:goal.id,assigneeId:'engineer',title:'Implement',acceptance:'Code and tests',requestId:'t'+count});
    const {claimToken}=await service.work.execute('engineer','task.claim',{taskId:task.id,requestId:'c'+count});
    return {goalId:goal.id,taskId:task.id,claimToken};
  }
  const first=await assign();
  const {project}=await service.execute('engineer','project.create',{...first,name:'Tides',requestId:'create-tides'});
  return {repo,open,assign,service,people,advance:ms=>{clock+=ms;},projectId:project.id,...first};
}
const files=[{path:'public/index.html',content:'Tide table'},{path:'test/app.test.mjs',content:'export {}'}];
const rejects=(promise,status)=>assert.rejects(promise,e=>e.status===status);
const runGit=promisify(execFile);
async function inspect(repo,...args) {return (await runGit('git',['--git-dir',repo,...args])).stdout.trimEnd();}

test('company project access follows the current chief while earlier project and task ownership stay with their employees',async t=>{
  let chiefId='ceo';
  const f=await fixture(t,()=>chiefId);
  const successor='e-successor';
  f.people[successor]={id:successor,managerId:null};
  f.people.ceo.role='CEO';
  f.people.engineer.managerId=successor;
  f.people.unrelated.role='CEO';
  chiefId=successor;

  const {project:prior}=await f.service.execute(successor,'project.get',{projectId:f.projectId});
  assert.equal(prior.ownerId,'ceo');
  assert.equal(prior.createdBy,'engineer');
  assert.deepEqual((await f.service.execute(successor,'project.list')).projects,[]);
  // Active employees see the current company's shared catalog, not the chief's historical catalog.
  assert.deepEqual((await f.service.execute('ceo','project.list')).projects,[]);
  assert.deepEqual((await f.service.execute('unrelated','project.list')).projects,[]);
  const {project:shared}=await f.service.execute('engineer','project.create',{name:'Team project',requestId:'shared'});
  assert.deepEqual((await f.service.execute('unrelated','project.list')).projects.map(p=>p.id),[shared.id]);
  await rejects(f.service.execute(successor,'project.commit',{projectId:prior.id,taskId:f.taskId,files,requestId:'old-task'}),404);

  const {goal}=await f.service.work.execute('owner','goal.create',{accountableId:'engineer',outcome:'Future app',successCriteria:'It works',requestId:'future-goal'});
  const {project}=await f.service.execute(successor,'project.create',{goalId:goal.id,name:'New project',requestId:'future-project'});
  assert.equal(project.createdBy,successor);
  assert.equal(project.ownerId,'engineer');
  const {project:attached}=await f.service.execute(successor,'project.attach',{projectId:prior.id,goalId:goal.id,requestId:'attach-future'});
  assert.deepEqual(attached.goalIds,[f.goalId,goal.id]);
  assert.deepEqual((await f.service.execute(successor,'project.list')).projects.map(p=>p.id).sort(),[project.id,prior.id,shared.id].sort());
  chiefId=null;
  await rejects(f.service.execute(successor,'project.list'),403);
  await rejects(f.service.execute('ceo','project.list'),403);
});

test('immutable code, task ownership, repeat PR delivery and a future goal recover through fresh workers',async t=>{
  const f=await fixture(t),write={projectId:f.projectId,taskId:f.taskId,files,requestId:'write'};
  const first=await f.service.execute('engineer','project.commit',write),h=first.handoff;
  assert.equal(h.agentId,'engineer'); assert.equal(h.taskId,f.taskId);assert.equal(h.pr.local,true);
  assert.equal(await inspect(f.repo,'rev-parse','refs/heads/'+h.branch),h.sha);
  assert.equal(await inspect(f.repo,'rev-parse','refs/perottino/reviews/'+h.jobId),h.sha);
  assert.equal(await inspect(f.repo,'show',h.sha+':'+h.path+'/public/index.html'),'Tide table');
  assert.equal(await inspect(f.repo,'rev-parse','main'),h.baseSha);
  const second=f.open();
  assert.deepEqual((await second.execute('engineer','project.commit',write)).handoff,h);
  await rejects(second.execute('engineer','project.commit',{...write,files:[{path:'a',content:'other'}]}),409);
  await rejects(second.execute('unrelated','project.get',{projectId:f.projectId}),404);
  assert.deepEqual((await second.getSnapshot('owner',{...write,commitSha:h.sha})).files,files);
  f.advance(7*24*3600_000);
  const next=await f.assign();
  await rejects(second.execute('engineer','project.commit',{...write,taskId:next.taskId,requestId:'change',baseSha:h.sha}),403);
  await second.execute('ceo','project.attach',{projectId:f.projectId,goalId:next.goalId,requestId:'attach'});
  const change={...write,taskId:next.taskId,requestId:'change',files:[{path:'public/index.html',content:'New tides'}]};
  await rejects(second.execute('engineer','project.commit',change),409);
  const follow=(await second.execute('engineer','project.commit',{...change,baseSha:h.sha})).handoff;
  assert.equal(await inspect(f.repo,'rev-parse',follow.sha+'^'),h.sha);
  assert.equal(await inspect(f.repo,'show',follow.sha+':'+h.path+'/public/index.html'),'New tides');
  assert.equal(await inspect(f.repo,'ls-tree','-r','--name-only',follow.sha),h.path+'/public/index.html');
  const history=await f.open().execute('ceo','project.history',{projectId:f.projectId});
  assert.deepEqual(history.handoffs.map(x=>x.sha),[h.sha,follow.sha]);
  assert.equal((await second.execute('ceo','project.list',{goalId:next.goalId})).projects[0].latestSha,follow.sha);
});
test('retiring project hosting and provisioning commands preserves historical company activity', async t => {
  const records = makeSqliteRecords({filename:':memory:'});
  t.after(() => records.close());
  const store = {employee:async id => ({id, desiredState:'active'})};
  const service = createCompanyService({records,store});
  const event = eventRows('delivery.released',{actor:'ceo',status:'released'},'historical-release');
  assert.ok(await records.transact(event));

  for (const actor of ['owner','ceo']) {
    for (const op of ['delivery.build','delivery.preview','delivery.release','infra.provision','infra.remove']) {
      await rejects(service.execute(actor,op,{}),404);
    }
  }
  const {events} = await service.execute('owner','activity.list');
  assert.deepEqual(events.map(({kind,status}) => ({kind,status})),[{kind:'delivery.released',status:'released'}]);
});

test('a lost Git response can be reconciled across processes without duplicating the commit or PR',async t=>{
  const f=await fixture(t),git=createLocalProjectGit({directory:f.repo});
  let landed;
  const unreliable={...git,deliver:async job=>{ landed=await git.deliver(job);throw new Error('response lost'); }};
  const command={projectId:f.projectId,taskId:f.taskId,files,requestId:'lost'};
  await assert.rejects(f.open(unreliable).execute('engineer','project.commit',command),/response lost/);
  const recovered=await f.open().execute('engineer','project.commit',command);
  assert.equal(recovered.handoff.sha,landed.sha); assert.equal(recovered.handoff.pr.number,landed.pr.number);
  assert.equal((await f.open().execute('ceo','project.history',{projectId:f.projectId})).handoffs.length,1);
  assert.equal((await inspect(f.repo,'for-each-ref','--format=%(refname)','refs/heads/jobs')).split('\n').length,1);
});
test('only a live, assigned task can create a work branch and path inputs cannot escape its project',async t=>{
  const f=await fixture(t),job={projectId:f.projectId,taskId:f.taskId,files,requestId:'protected'};
  await rejects(f.service.execute('ceo','project.commit',job),403);
  await rejects(f.service.execute('owner','project.commit',job),403);
  f.advance(24*3600_000);
  await rejects(f.service.execute('engineer','project.commit',job),409);
  f.people.engineer.desiredState='fired';
  await rejects(f.service.execute('engineer','project.get',{projectId:f.projectId}),403);
  for(const path of ['../secrets','/index','x/.github/workflows/y','.git/config','p\\..\\q','node_modules/a','/','constructor/f'])
    assert.throws(()=>sourceFiles([{path,content:'x'}]),e=>e.status===400);
  assert.throws(()=>sourceFiles([{path:'dir',content:'a'},{path:'dir/file',content:'b'}]),e=>e.status===400);
  assert.throws(()=>sourceFiles([{path:'big',content:'a'.repeat(65536)}]),e=>e.status===400);
});

async function reviewFixture(t) {
  const f=await fixture(t);
  const write={projectId:f.projectId,taskId:f.taskId,files,requestId:'write'};
  const {handoff}=await f.service.execute('engineer','project.commit',write);
  const target={projectId:f.projectId,taskId:f.taskId,commitSha:handoff.sha};
  const approve={...target,decision:'approve',note:'I checked the source and the tests.',requestId:'approved'};
  const merge={...target,requestId:'merge'};
  const result={sha:handoff.sha,mergeSha:'e'.repeat(40),prNumber:handoff.pr.number};
  const git={...createLocalProjectGit({directory:f.repo}),merge:async()=>result};
  const service=f.open(git);
  async function submit() {
    await f.service.work.execute('engineer','task.submit',{taskId:f.taskId,claimToken:f.claimToken,
      evidence:['Project handoff '+handoff.sha],requestId:'submit'});
  }
  return {...f,write,handoff,target,approve,merge,git,service,result,submit};
}

test('only an independent, assigned peer or designated reviewer can review and merge a project change',async t=>{
  const f=await reviewFixture(t);
  await f.submit();
  const {service,target,approve,merge}=f;
  await rejects(service.execute('engineer','project.review',approve),403);
  await assert.rejects(service.execute('unrelated','project.review',approve),e=>e.status===403||e.status===404);
  await rejects(service.execute('ceo','project.merge',merge),409);

  const {task:qa}=await service.work.execute('ceo','task.create',{goalId:f.goalId,assigneeId:'unrelated',
    title:'Review app code',acceptance:'Inspect the implementation and test results.',requestId:'qa'});
  const peerApproval={...approve,reviewTaskId:qa.id};
  await assert.rejects(service.execute('unrelated','project.review',peerApproval),e=>e.status===403||e.status===409);
  await service.work.execute('unrelated','task.claim',{taskId:qa.id,requestId:'claim-qa'});
  const other=await f.assign();
  const {task:otherTask}=await service.work.execute('ceo','task.create',{goalId:other.goalId,assigneeId:'unrelated',
    title:'Review another project',acceptance:'Review its changes.',requestId:'other-qa'});
  await service.work.execute('unrelated','task.claim',{taskId:otherTask.id,requestId:'claim-other'});
  await rejects(service.execute('unrelated','project.review',{...peerApproval,reviewTaskId:otherTask.id}),403);
  await rejects(service.work.execute('unrelated','task.get',{taskId:f.taskId}),403);
  const {review}=await service.execute('unrelated','project.review',peerApproval);
  assert.equal(review.decision,'approve');
  assert.equal(review.reviewerId,'unrelated');
  assert.deepEqual((await service.execute('unrelated','project.review',peerApproval)).review,review);
  await rejects(service.execute('engineer','project.merge',{...merge,reviewTaskId:qa.id}),403);

  const change={...target,decision:'changes',note:'Improve the empty state.',requestId:'request-changes'};
  const requested=(await service.execute('ceo','project.review',change)).review;
  await rejects(service.execute('unrelated','project.merge',{...merge,reviewTaskId:qa.id}),409);
  await service.execute('unrelated','project.review',peerApproval);
  assert.deepEqual((await service.execute('ceo','project.review.status',target)).review,requested);
  await service.execute('ceo','project.review',{...approve,requestId:'approved-after-fix'});
  f.people.unrelated.desiredState='paused';
  await rejects(service.execute('unrelated','project.merge',{...merge,reviewTaskId:qa.id}),403);
  f.people.unrelated.desiredState='active';
  f.advance(24*3600_000);
  await rejects(service.execute('unrelated','project.merge',{...merge,reviewTaskId:qa.id}),409);
  await service.work.execute('unrelated','task.claim',{taskId:qa.id,requestId:'reclaim-qa'});
  const {merge:receipt}=await service.execute('unrelated','project.merge',{...merge,reviewTaskId:qa.id});
  assert.equal(receipt.status,'merged');
  assert.equal(receipt.mergedBy,'unrelated');
  assert.equal(receipt.sha,f.handoff.sha);
  assert.equal(receipt.mergeSha,f.result.mergeSha);
  assert.equal(receipt.prNumber,f.handoff.pr.number);
  assert.deepEqual((await f.open(f.git).execute('owner','project.review.status',target)).merge,receipt);
});

test('a peer approval does not carry forward to another Git head',async t=>{
  const f=await reviewFixture(t);
  let dispatches=0;
  const service=f.open({...f.git,merge:async()=>{dispatches++;return f.result;}});
  await service.execute('ceo','project.review',f.approve);
  const {handoff:updated}=await service.execute('engineer','project.commit',{...f.write,baseSha:f.handoff.sha,
    files:[{path:'public/index.html',content:'New tide forecast.'}],requestId:'update'});
  await rejects(service.execute('ceo','project.merge',f.merge),409);
  await rejects(service.execute('ceo','project.merge',{...f.merge,commitSha:updated.sha,requestId:'merge-updated'}),409);
  assert.equal(dispatches,0);
});

test('a definite branch-rule refusal releases the pending merge for a fresh review',async t=>{
  const f=await reviewFixture(t);
  const service=f.open({...f.git,merge:async()=>{throw Object.assign(new Error('Branch protection requires additional checks.'),{status:409});}});
  await service.execute('ceo','project.review',f.approve);
  await rejects(service.execute('ceo','project.merge',f.merge),409);
  const {review}=await service.execute('ceo','project.review',{...f.approve,decision:'changes',note:'Fix the required check.',requestId:'review-rejection'});
  assert.equal(review.decision,'changes');
  await rejects(service.execute('ceo','project.merge',{...f.merge,requestId:'retry-merge'}),409);
});

test('a pending external merge fences changes; a fresh broker reconciles an ambiguous response',async t=>{
  const f=await reviewFixture(t);
  const {task:peer}=await f.service.work.execute('ceo','task.create',{goalId:f.goalId,assigneeId:'unrelated',
    title:'Review app code',acceptance:'Inspect the proposed change.',requestId:'peer-merge'});
  await f.service.work.execute('unrelated','task.claim',{taskId:peer.id,requestId:'claim-peer'});
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const attempts=[];
  const service=f.open({...f.git,merge:async(handoff,actors)=>{
    attempts.push({sha:handoff.sha,...actors});
    entered.resolve();await release.promise;
    throw new Error('Response lost after provider applied the merge.');
  }});
  await service.execute('ceo','project.review',f.approve);
  const pending=service.execute('ceo','project.merge',f.merge);
  await Promise.race([entered.promise,pending]);
  try {
    await rejects(service.execute('unrelated','project.merge',{...f.merge,reviewTaskId:peer.id,requestId:'concurrent'}),409);
    await rejects(service.execute('ceo','project.review',{...f.approve,decision:'changes',requestId:'too-late'}),409);
    await rejects(service.execute('engineer','project.commit',{...f.write,baseSha:f.handoff.sha,requestId:'during-merge'}),409);
  } finally {
    release.resolve();
  }
  await assert.rejects(pending);
  await rejects(service.execute('ceo','project.review',{...f.approve,decision:'changes',requestId:'after-lost'}),409);
  const recovered=f.open({...f.git,merge:async(handoff,actors)=>{
    attempts.push({sha:handoff.sha,...actors});
    return f.result;
  }});
  const first=await recovered.execute('unrelated','project.merge',{...f.merge,reviewTaskId:peer.id,requestId:'recover'});
  assert.equal(first.merge.mergedBy,'ceo');
  assert.equal(first.merge.mergeSha,f.result.mergeSha);
  assert.deepEqual(await recovered.execute('ceo','project.merge',f.merge),first);
  const originalAttribution={sha:f.handoff.sha,reviewerId:'ceo',mergedBy:'ceo'};
  assert.deepEqual(attempts,[originalAttribution,originalAttribution]);
});

test('a review is bound to its provider receipt before it can authorize a merge',async t=>{
  const f=await reviewFixture(t);
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),attempts=[];
  const unreliable=f.open({...f.git,publishReview:async(h,metadata)=>{
    attempts.push(metadata);
    await f.git.publishReview(h,metadata);
    entered.resolve();
    await release.promise;
    throw new Error('Lost provider review response');
  }});
  const first=unreliable.execute('ceo','project.review',f.approve);
  await Promise.race([entered.promise,first]);
  try {
    const {review}=await unreliable.execute('owner','project.review.status',f.target);
    assert.equal(review.decision,'approve');
    assert.equal(review.publicationStatus,'pending');
    assert.equal(review.publication,null);
    await rejects(unreliable.execute('ceo','project.merge',f.merge),409);
    await rejects(unreliable.execute('ceo','project.review',{...f.approve,requestId:'concurrent'}),409);
  } finally { release.resolve(); }
  await assert.rejects(first,/Lost provider review response/);
  const recovered=f.open({...f.git,publishReview:async(h,metadata)=>{
    attempts.push(metadata);
    return f.git.publishReview(h,metadata);
  }});
  const {review}=await recovered.execute('ceo','project.review',f.approve);
  assert.equal(review.publicationStatus,'published');
  assert.deepEqual(review.publication,{id:review.reviewId,url:null,sha:f.target.commitSha,prNumber:f.handoff.pr.number,state:'APPROVED'});
  const publicMetadata={reviewId:review.reviewId,reviewerId:'ceo',decision:'approve'};
  assert.deepEqual(attempts,[publicMetadata,publicMetadata]);
  assert.equal((await recovered.execute('ceo','project.merge',f.merge)).merge.sha,f.target.commitSha);
});

test('a public review refusal keeps a change request effective and a later decision can replace it',async t=>{
  const f=await reviewFixture(t);
  await f.service.execute('ceo','project.review',f.approve);
  const denied=f.open({...f.git,publishReview:async()=>{throw Object.assign(new Error('Protected review.'),{status:403});}});
  const change={...f.approve,decision:'changes',requestId:'changes-rejected'};
  await rejects(denied.execute('ceo','project.review',change),403);
  const rejected=(await denied.execute('owner','project.review.status',f.target)).review;
  assert.equal(rejected.publicationStatus,'refused');
  assert.equal(rejected.decision,'changes');
  await rejects(denied.execute('ceo','project.merge',f.merge),409);
  const fresh=await f.service.execute('ceo','project.review',{...f.approve,requestId:'updated-approval'});
  assert.equal(fresh.review.publicationStatus,'published');
  await rejects(f.service.execute('ceo','project.review',change),409);
});

test('enrolling a separate reviewer allows a fresh native review and preserves the original comment receipt',async t=>{
  const f=await fixture(t), local=createLocalProjectGit({directory:f.repo});
  const repo='company/products';
  let providerState='COMMENTED',reviewNumber=0;
  const git={...local,repo,deliver:async job=>{
    const result=await local.deliver(job);
    return {...result,repo,pr:{number:result.pr.number,url:'https://github.com/'+repo+'/pull/'+result.pr.number}};
  },publishReview:async h=>{
    const id=++reviewNumber;
    return {id,url:h.pr.url+'#pullrequestreview-'+id,sha:h.sha,prNumber:h.pr.number,state:providerState};
  }};
  const service=f.open(git);
  const {project}=await service.execute('engineer','project.create',{goalId:f.goalId,taskId:f.taskId,name:'Native review',requestId:'new'});
  const {handoff}=await service.execute('engineer','project.commit',{projectId:project.id,taskId:f.taskId,files,requestId:'native-commit'});
  const input={projectId:project.id,taskId:f.taskId,commitSha:handoff.sha,decision:'approve',note:'Tested.',requestId:'comment'};
  const original=(await service.execute('ceo','project.review',input)).review;
  assert.equal(original.publication.state,'COMMENTED');
  providerState='APPROVED';
  const native=(await service.execute('ceo','project.review',{...input,requestId:'native'})).review;
  assert.equal(native.publication.state,'APPROVED');
  assert.notEqual(native.publication.id,original.publication.id);
  assert.deepEqual((await service.execute('ceo','project.review',input)).review,original);
  assert.deepEqual((await service.execute('engineer','project.review.status',input)).review,native);
  providerState='CHANGES_REQUESTED';
  await rejects(service.execute('ceo','project.review',{...input,requestId:'wrong-provider-state'}),502);
});

test('native PR handoffs retain task ownership, retry receipts and immutable snapshots across updates',async t=>{
  const f=await fixture(t);
  let reads=0,lookups=0;
  const service=f.open({
    repo:'local:projects',
    async inspectPull({projectId,taskId,prNumber,sha}) {
      lookups++;
      return {repo:this.repo,path:'apps/'+projectId,branch:'jobs/'+projectId+'/'+taskId,baseSha:'0'.repeat(40),
        sha,pr:{local:true,url:null,number:prNumber}};
    },
    async readSnapshot() { reads++;return files; },
  });
  const op='project.handoff';
  const first={projectId:f.projectId,taskId:f.taskId,prNumber:7,commitSha:'a'.repeat(40),requestId:'one'};
  const next={...first,commitSha:'b'.repeat(40),requestId:'two',previousSha:first.commitSha};
  await rejects(service.execute('ceo',op,first),403);
  assert.equal(lookups,0);
  const [a,b]=await Promise.all([service.execute('engineer',op,first),service.execute('engineer',op,first)]);
  assert.deepEqual(a.handoff,b.handoff);
  assert.equal(a.handoff.agentId,'engineer');
  assert.equal(a.handoff.native,true);
  assert.equal(reads,0);
  await rejects(service.execute('engineer',op,{...next,requestId:'one'}),409);
  await rejects(service.execute('engineer',op,{...next,previousSha:null}),409);
  await rejects(service.execute('engineer',op,{...first,requestId:'other-pr',prNumber:99}),409);
  const follow=await service.execute('engineer',op,next);
  assert.equal(follow.handoff.sha,next.commitSha);
  assert.equal(follow.handoff.pr.number,a.handoff.pr.number);
  const recovered=await service.execute('engineer',op,{...first,requestId:'alias'});
  assert.deepEqual(recovered.handoff,a.handoff);
  assert.equal(recovered.project.latestSha,next.commitSha);
  await rejects(service.execute('engineer',op,{...next,requestId:'alias'}),409);
  const history=await service.execute('ceo','project.history',{projectId:f.projectId});
  assert.equal(history.handoffs.length,2);
  assert.equal((await service.getSnapshot('ceo',first,{source:false})).commitSha,first.commitSha);
  assert.equal(reads,0);
  for(let i=0;i<2;i++) assert.deepEqual((await service.getSnapshot('ceo',first)).files,files);
  assert.equal(reads,1);
  f.advance(24*3600_000);
  assert.deepEqual((await service.execute('engineer',op,first)).handoff,a.handoff);
  await rejects(service.execute('engineer',op,{...next,commitSha:'c'.repeat(40),requestId:'expired'}),409);
});

test('a missing reviewer App produces an actionable unapproved receipt until a later enrollment',async t=>{
  const f=await reviewFixture(t);
  const unavailable=f.open({...f.git,publishReview:async()=>{
    throw Object.assign(new Error('App enrollment required'),{status:503,reason:'reviewer_unconfigured'});
  }});
  const {review}=await unavailable.execute('ceo','project.review',f.approve);
  assert.equal(review.reason,'reviewer_unconfigured');
  assert.equal(review.publicationStatus,'refused');
  assert.equal(review.publication,null);
  await rejects(unavailable.execute('ceo','project.merge.confirm',{...f.target,requestId:'blocked'}),409);
  assert.deepEqual((await unavailable.execute('owner','project.review.status',f.target)).review,review);
  const {review:after}=await f.service.execute('ceo','project.review',f.approve);
  assert.equal(after.publication.state,'APPROVED');
  assert.equal(after.reason,undefined);
});

test('employee handoffs can advance, review and confirm independent PRs on the same project',async t=>{
  const f=await fixture(t);
  const heads=new Map(),published=[];
  const git={
    repo:'local:projects',
    async inspectPull({projectId,prNumber,branch,sha}) {
      if (heads.get(prNumber)!==sha) throw Object.assign(Error('Replaced head'),{status:409});
      return {repo:this.repo,path:'apps/'+projectId,branch,baseSha:'0'.repeat(40),
        sha,pr:{local:true,url:null,number:prNumber}};
    },
    async publishReview(h,r) {
      published.push(r);
      return {id:r.reviewId,url:null,sha:h.sha,prNumber:h.pr.number,state:r.decision==='approve'?'APPROVED':'CHANGES_REQUESTED'};
    },
    async confirmMerge(h,r) {
      assert.equal(r.publication.sha,h.sha);
      return {sha:h.sha,prNumber:h.pr.number,mergeSha:'e'.repeat(40)};
    },
  };
  const {execute}=f.open(git);
  const {project}=await execute('engineer','project.create',{name:'Parallel work',requestId:'new'});
  function head(prNumber,letter,previousSha) {
    const commitSha=letter.repeat(40);
    heads.set(prNumber,commitSha);
    return {projectId:project.id,prNumber,branch:'pr-'+prNumber,commitSha,previousSha,requestId:'publish-'+letter};
  }
  const a=head(1,'a'),b=head(2,'b');
  const submit=(actor,h)=>execute(actor,'project.handoff',h);
  await Promise.all([submit('engineer',a),submit('unrelated',b)]);
  const status=h=>execute('owner','project.review.status',h);
  const review=(h,extra={})=>execute('ceo','project.review',{...h,decision:'approve',note:'internal',
    requestId:'review-'+h.requestId,publicSummary:'tests-passed, accessibility',...extra});
  const confirm=h=>execute('ceo','project.merge.confirm',{...h,requestId:'confirm-'+h.requestId});
  await rejects(review(a,{publicSummary:'internal text'}),400);
  await rejects(review(a,{publicSummary:'tests-failed'}),400);
  await rejects(execute('engineer','project.review',{...a,decision:'approve',note:'self'}),403);
  await Promise.all([review(a),review(b)]);
  assert.equal(published.length,2);
  assert.ok(published.every(r=>r.publicSummary==='tests-passed,accessibility' && !('note' in r)));
  await rejects(review(a,{publicSummary:'tests-passed'}),409);
  assert.equal((await status(a)).approved,true);
  assert.equal((await status(b)).approved,true);

  const revised=head(2,'c',b.commitSha);
  assert.equal((await status(b)).approved,false); // Git advanced before a new catalog entry
  await rejects(submit('engineer',revised),409);
  await rejects(submit('unrelated',{...revised,previousSha:a.commitSha}),409);
  await submit('unrelated',revised);
  assert.equal((await status(b)).current,false);
  assert.equal((await status(revised)).approved,false);
  await rejects(review(b,{requestId:'stale-review'}),409);
  await rejects(confirm(b),409);
  await rejects(confirm(revised),409);
  assert.equal((await status(a)).approved,true);
  await review(revised);
  const receipts=await Promise.all([confirm(a),confirm(revised)]);
  assert.deepEqual(receipts.map(r=>r.merge.sha),[a.commitSha,revised.commitSha]);
  assert.equal((await status(a)).approved,false);
  assert.deepEqual(await confirm(revised),receipts[1]);
});
