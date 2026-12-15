import test from 'node:test';
import assert from 'node:assert/strict';
import { createGitHubProjects, createRemoteProjectGit, runGitWorker } from '../src/project-git.mjs';
import { pathFor, repository, taskBranch } from '../src/project-source.mjs';

const sha = 'a'.repeat(40), baseSha = 'b'.repeat(40), mergeSha = 'c'.repeat(40);
const binding = {projectId:'p-'+'1'.repeat(32),taskId:'task-1',sha,prNumber:7};
const jobId = 'j-'+'2'.repeat(32);
const writer = 'test-writer', app = {token:'test-installation',actorId:59};
const decision = {reviewerId:'qa-1',decision:'approve',reviewId:'r-'+'d'.repeat(32)};
const github = 'https://github.com/'+repository+'/pull/7';
const root = '1'.repeat(40), apps = '2'.repeat(40), project = '3'.repeat(40), file = '4'.repeat(40);
function fixture() {
  const calls = [], reviews = [], branch = {name:'main',protected:true};
  const pull = {number:7,user:{id:41},state:'open',merged:false,
    head:{sha,ref:taskBranch(binding),repo:{full_name:repository}},
    base:{sha:baseSha,ref:'main',repo:{full_name:repository}}};
  const blobs = [{path:'public/index.html',mode:'100644',type:'blob',size:2,sha:file}];
  let failPost = false, advanceDuringPost = false;
  const settings = {full_name:repository,default_branch:'main',private:true};
  async function fetchImpl(raw,init) {
    const url = new URL(raw), prefix = '/repos/'+repository;
    assert.equal(url.origin,'https://api.github.com');
    assert.equal(init.redirect,'error');
    assert.ok(url.pathname === prefix || url.pathname.startsWith(prefix+'/'));
    const path = url.pathname.slice(prefix.length), body = init.body && JSON.parse(init.body);
    const token = init.headers.Authorization.slice(7);
    calls.push({method:init.method,path,body,token});
    const ok = x => Response.json(x);
    if (init.method === 'POST') {
      assert.equal(token,app.token);
      assert.equal(path,'/pulls/7/reviews');
      const id = 1000+reviews.length;
      const row = {id,html_url:github+'#pullrequestreview-'+id,body:body.body,user:{id:59},commit_id:body.commit_id,
        state:{APPROVE:'APPROVED',REQUEST_CHANGES:'CHANGES_REQUESTED'}[body.event]};
      reviews.push(row);
      if (advanceDuringPost) pull.head.sha = '5'.repeat(40);
      if (failPost) {failPost = false; throw Error('lost review response');}
      return ok(row);
    }
    assert.equal(init.method,'GET');
    if (!path) return ok(settings);
    if (path === '/pulls/7') return ok(pull);
    if (path === '/pulls/7/reviews') {
      assert.equal(token,app.token);
      const offset = (Number(url.searchParams.get('page'))-1)*100;
      return ok(reviews.slice(offset,offset+100));
    }
    assert.equal(token,writer);
    if (path === '/branches/main') return ok(branch);
    if (path === '/pulls/7/reviews/1000') return ok(reviews[0]);
    if (path === '/git/commits/'+sha) return ok({sha,tree:{sha:root}});
    if (path === '/git/trees/'+root) return ok({tree:[{type:'tree',mode:'040000',path:'apps',sha:apps}]});
    if (path === '/git/trees/'+apps) return ok({tree:[{type:'tree',mode:'040000',path:binding.projectId,sha:project}]});
    if (path === '/git/trees/'+project) {
      assert.equal(url.searchParams.get('recursive'),'1');
      return ok({tree:blobs,truncated:false});
    }
    if (path === '/git/blobs/'+file) return ok({sha:file,content:'SGk=',encoding:'base64'});
    assert.fail('Unexpected Git call '+path);
  }
  return {calls,reviews,pull,blobs,settings,branch,failPost:()=>{failPost=true;},advanceDuringPost:()=>{advanceDuringPost=true;},
    git:(credential=app)=>createGitHubProjects({getToken:()=>writer,getReviewerToken:()=>credential,fetchImpl})};
}
const handoff = {repo:repository,path:pathFor(binding.projectId),projectId:binding.projectId,
  jobId,taskId:binding.taskId,native:true,branch:taskBranch(binding),sha,pr:{number:7,url:github}};

test('adopting a worker-opened PR verifies same-repo branches, current SHA and open state using only reads',async()=>{
  const f = fixture(), git = f.git();
  assert.deepEqual(await git.inspectPull(binding),{repo:repository,path:handoff.path,baseSha,branch:handoff.branch,
    sha,pr:{number:7,url:github}});
  assert.deepEqual(f.calls.map(call=>call.path),['','/pulls/7']);
  assert.ok(f.calls.every(call=>call.token===writer && call.method==='GET'));
  for (const [obj,key,value] of [[f.pull.head,'sha',baseSha],[f.pull.head.repo,'full_name','another/repo'],
    [f.pull.base.repo,'full_name','another/repo'],[f.pull.base,'ref','release'],[f.pull.head,'ref','another-job'],
    [f.pull,'number',2],[f.pull,'state','closed']]) {
    const old = obj[key]; obj[key] = value;
    await assert.rejects(git.inspectPull(binding),{status:409});
    obj[key] = old;
  }
  await assert.rejects(git.inspectPull({...binding,taskId:'bad..ref'}),{status:400});
  f.settings.archived=true;
  await assert.rejects(git.inspectPull(binding),{status:403});
});
test('preview reads immutable exact-SHA project blobs; oversized or nonregular sources can still be adopted',async()=>{
  const f=fixture(), git=f.git();
  assert.deepEqual(await git.readSnapshot(handoff),[{path:'public/index.html',content:'Hi'}]);
  for (const change of [{mode:'120000'},{size:99999}]) {
    const old = {...f.blobs[0]};
    Object.assign(f.blobs[0],change);
    assert.equal((await git.inspectPull(binding)).sha,sha);
    const before=f.calls.filter(c=>c.path.startsWith('/git/blobs/')).length;
    await assert.rejects(git.readSnapshot(handoff),{status:400});
    assert.equal(f.calls.filter(c=>c.path.startsWith('/git/blobs/')).length,before);
    Object.assign(f.blobs[0],old);
  }
});
test('the reviewer App publishes the employee decision on an exact SHA and reconciles its own receipt after a lost reply', async()=>{
  const f=fixture(), git=f.git();
  f.failPost();
  await assert.rejects(git.publishReview(handoff,decision),/lost review response/);
  const original=f.reviews[0];
  const call = f.calls.find(c=>c.method==='POST');
  assert.equal(call.body.event,'APPROVE');assert.equal(call.body.commit_id,sha);
  assert.match(original.body,/qa-1/);assert.ok(original.body.includes(sha));
  const imposter={...original,id:999,user:{id:41},html_url:github+'#pullrequestreview-999'};
  f.reviews.unshift(imposter,...Array.from({length:99},()=>({})));
  assert.deepEqual(await git.publishReview(handoff,decision),{id:original.id,url:original.html_url,sha,prNumber:7,state:'APPROVED'});
  assert.equal(f.calls.filter(c=>c.method==='POST').length,1);
  original.state='DISMISSED';
  await assert.rejects(git.publishReview(handoff,decision),{status:409});
  const changes=await git.publishReview(handoff,{...decision,decision:'changes',reviewId:'r-'+'e'.repeat(32)});
  assert.equal(changes.state,'CHANGES_REQUESTED');
  assert.ok(f.calls.every(c=>c.token===app.token));
});
test('a missing App, writer PAT, author identity, and stale commit cannot count as independent approval',async()=>{
  const f=fixture();
  for (const credential of [null,writer,{token:'',actorId:59}]) {
    await assert.rejects(f.git(credential).publishReview(handoff,decision),{status:503});
  }
  await assert.rejects(f.git({...app,actorId:41}).publishReview(handoff,decision),{status:409});
  assert.equal(f.reviews.length,0);
  f.advanceDuringPost();
  await assert.rejects(f.git().publishReview(handoff,decision),{status:409});
  assert.equal(f.reviews[0].commit_id,sha);
});
test('merge confirmation reads a closed, merged PR on the original head without performing a merge',async()=>{
  const f=fixture(),git=f.git();
  await assert.rejects(git.confirmMerge(handoff),{status:409});
  f.pull.state='closed';
  await assert.rejects(git.confirmMerge(handoff),{status:409});
  f.pull.merged=true;f.pull.merge_commit_sha=mergeSha;
  assert.deepEqual(await git.confirmMerge(handoff),{sha,mergeSha,prNumber:7});
  f.pull.head.sha=baseSha;
  await assert.rejects(git.confirmMerge(handoff),{status:409});
  assert.ok(f.calls.every(c=>c.method==='GET'));
});
test('the remote boundary strips unrelated fields, drops private review notes, and retires Git writes',async()=>{
  const messages = [];
  const remote=createRemoteProjectGit({functionName:'fake',client:{send:async command=>{
    messages.push(JSON.parse(Buffer.from(command.input.Payload)));
    return {StatusCode:200,Payload:Buffer.from('{"ok":true,"result":{}}')};
  }}});
  await remote.inspectPull({...binding,token:'private'});
  await remote.publishReview({...handoff,target:'private'},{...decision,note:'private'});
  await remote.confirmMerge(handoff);
  await remote.reviewReadiness(handoff,{...decision,publication:{id:123},note:'private'});
  assert.deepEqual(messages[3].actors,{...decision,publication:{id:123}});
  assert.deepEqual(messages.map(m=>m.operation),['inspectPull','publishReview','confirmMerge','reviewReadiness']);
  assert.deepEqual(messages[0].job,binding);
  assert.deepEqual(messages[1].actors,decision);
  assert.ok(!JSON.stringify(messages).includes('private'));
  for (const operation of ['head','deliver','merge','shell']) {
    assert.deepEqual(await runGitWorker({operation},assert.fail),{ok:false,status:400});
  }
});

test('GitHub review checks distinguish approval, stale heads, branch protection and pending CI',async()=>{
  const f=fixture(),git=f.git();
  const assessment={...decision,publicSummary:'tests-passed,correctness',note:'private discussion'};
  const publication=await git.publishReview(handoff,assessment);
  assert.match(f.reviews[0].body,/Review findings: tests passed, correctness\./);
  assert.ok(!JSON.stringify(f.calls).includes('private discussion'));
  await assert.rejects(git.publishReview(handoff,{...decision,publicSummary:'private discussion'}),{status:400});
  const review={...assessment,publication};
  const inspect=()=>git.reviewReadiness(handoff,review);
  f.pull.mergeable_state='blocked';
  assert.deepEqual(await inspect(),{approvalValid:true,protectedBranch:true,mergeableState:'blocked'});
  f.pull.mergeable_state='clean';
  f.pull.draft=true;
  assert.equal((await inspect()).mergeableState,'draft');
  f.pull.draft=false;
  f.pull.head.sha=mergeSha;
  await assert.rejects(inspect(),{status:409});
  f.pull.head.sha=sha;
  f.branch.protected=false;
  assert.equal((await inspect()).protectedBranch,false);
  f.pull.merged=true;
  f.pull.state='closed';
  f.pull.merge_commit_sha=mergeSha;
  await assert.rejects(git.confirmMerge(handoff,review),{status:409});
  f.branch.protected=true;
  f.reviews[0].state='DISMISSED';
  await assert.rejects(git.confirmMerge(handoff,review),{status:409});
  f.pull.merged=false;
  f.pull.state='open';
  assert.equal((await inspect()).approvalValid,false);
  assert.equal(f.calls.filter(c=>c.method==='POST').length,1);
});
