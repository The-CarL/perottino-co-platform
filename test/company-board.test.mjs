import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../src/store.mjs';
import { dynamoRecordWrites, makeSqliteRecords } from '../src/foundation-records.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { capabilitiesFor } from '../src/company-capabilities.mjs';
import { personalInbox } from '../src/resident.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'board-'));
  const store = createStore(dir);
  const records = makeSqliteRecords({filename:join(dir,'company.sqlite')});
  t.after(()=>{records.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const adapters = {git:{repo:'local:projects'}};
  const control = (actor,op,input,permit) => ({employee: op==='employee.hire'
    ? store.hireCompanyEmployee(actor,1,input,permit)
    : store.setEmployeeState({callerId:actor,generation:1,governancePermit:permit,operation:'fire',...input}).employee});
  const service = (getRun) => createCompanyService({store,records,getRun,adapters,control}).execute;
  const run = service();
  const hire = async requestId => (await run('ceo','employee.hire',{requestId,role:'Engineer'})).employee;
  const claim = id => run(id,'deliveries.claim',{workerId:'board-test'});
  const epic = async () => (await run('ceo','board.epic',{requestId:'epic',title:'Publish release'})).epic.id;
  return {store,run,service,hire,claim,epic,dir};
}

test('board edits and assignment or mention DMs share one idempotent commit',async t=>{
  const {run,hire,claim,epic}=fixture(t);
  const colleague = await hire('peer');
  const request = {requestId:'create',epicId:await epic(),title:'First build',assigneeId:colleague.id};
  const [created,replayed] = await Promise.all([1,2].map(()=>run('owner','board.task',request)));
  const taskId = created.task.id;
  assert.deepEqual(replayed,created);
  assert.deepEqual(created.notified,[colleague.id]);
  assert.equal(created.task.status,'To Do');
  await assert.rejects(run('owner','board.task',{...request,title:'Other'}),{status:409});
  const {message,delivery} = await claim(colleague.id);
  assert.ok(message.text.includes(taskId));
  assert.equal(message.senderId,'owner');
  assert.deepEqual(message.automation,{source:'board',event:'assignment',taskId});
  assert.equal(message.reorgId,undefined);
  await run(colleague.id,'deliveries.ack',delivery);
  const update = {taskId,requestId:'start',expectedVersion:1,status:'In Progress'};
  const {task} = await run(colleague.id,'board.update',update);
  assert.equal(task.revision,2);
  assert.equal((await claim(colleague.id)).delivery,null);
  const note = {taskId,requestId:'note',expectedVersion:2,text:'@'+colleague.handle+' please verify @'+colleague.handle};
  const comment = await run('ceo','board.comment',note);
  assert.deepEqual(comment.notified,[colleague.id]);
  assert.deepEqual(await run('ceo','board.comment',note),comment);
  const next = await claim(colleague.id);
  assert.equal(next.message.senderId,'ceo');
  assert.deepEqual(next.message.automation,{source:'board',event:'mention',taskId});
  await run(colleague.id,'deliveries.ack',next.delivery);
  await assert.rejects(run('ceo','board.comment',{...note,requestId:'bad',expectedVersion:3,text:'@nobody'}),{status:400});
  const closed = await run(colleague.id,'board.update',{...update,status:'Closed',expectedVersion:3,requestId:'end'});
  assert.equal(closed.task.revision,4);
  for (const id of ['ceo',colleague.id]) assert.equal((await claim(id)).delivery,null);
  const page = await run('owner','board.history',{taskId,limit:2});
  assert.deepEqual(page.entries.map(e=>e.revision),[4,3]);
  assert.equal(page.entries[1].text,note.text);
  const rest = await run(colleague.id,'board.history',{taskId,after:page.next});
  assert.deepEqual(rest.entries.map(e=>e.revision),[2,1]);
  assert.equal((await run('owner','board.list',{status:'Closed',epicId:request.epicId,assigneeId:colleague.id})).items.length,1);
  assert.deepEqual((await run('ceo','board.list',{status:'To Do'})).items,[]);
  assert.equal((await run('ceo','board.get',{taskId})).epic.id,request.epicId);
  const {events}=await run('owner','activity.list');
  assert.equal(events.filter(e=>e.kind==='board.comment').length,1);
  assert.ok(!JSON.stringify(events).includes(note.text));
});

test('employees see board provenance through inbox, native tools and delivery without tagging manual DMs',async t=>{
  const {run,store,dir,epic,claim}=fixture(t);
  const {task}=await run('owner','board.task',{requestId:'assign',epicId:await epic(),title:'Publish',assigneeId:'ceo'});
  const automation={source:'board',event:'assignment',taskId:task.id};
  const execute=(op,input)=>run('ceo',op,input);
  const inbox=personalInbox(execute,()=>true,t.signal);
  const [notice]=(await inbox('list',[])).messages;
  assert.deepEqual(notice.automation,automation);
  const {threadId:conversationId,messageId}=notice;
  const preview=await inbox('read',[messageId]);
  assert.deepEqual(preview.automation,automation);
  assert.equal(preview.contentTrust,'untrusted');
  const copy={conversationId,text:preview.text,requestId:'copy'};
  await assert.rejects(run('owner','messages.post',{...copy,automation}),{status:400});
  const status=await runCompanyPulse({
    actor:store.employee('ceo'),execute,mode:'bedrock',signal:t.signal,nativeWorkspace:true,
    workspace:{path:join(dir,'ceo'),bindCompanyTools(){return async()=>{};}},
    employeeSession:{async run(ctx,signal,sdk,{input,tool}) {
      assert.deepEqual(JSON.parse(input).message.automation,automation);
      const thread={channel:'chat',threadId:conversationId};
      assert.deepEqual((await tool('communications.list',thread)).messages[0].automation,automation);
      assert.deepEqual((await tool('communications.read',{...thread,messageId})).message.automation,automation);
      assert.deepEqual((await tool('messages.receipts',{conversationId,messageId})).receipts[0].automation,automation);
      await tool('reply',{text:'On it.'});
    }},
  });
  assert.equal(status,'worked');
  await run('owner','messages.post',copy);
  const {message,history}=await claim('ceo');
  assert.equal(message.text,history[0].text);
  assert.equal(message.automation,undefined);
  assert.deepEqual(history[0].automation,automation);
  assert.equal(history[1].replyTo,messageId);
  assert.equal(history[1].automation,undefined);
});

test('concurrent reassignments leave one winner and a retired employee retains attribution',async t=>{
  const {run,hire,claim,epic}=fixture(t);
  const a=await hire('one'), b=await hire('two');
  const {task}=await run('ceo','board.task',{requestId:'create',title:'Publish',epicId:await epic(),assigneeId:'ceo'});
  const taskId=task.id;
  const attempts=await Promise.allSettled([a,b].map(({id})=>run('ceo','board.update',
    {requestId:id,taskId,expectedVersion:1,assigneeId:id})));
  assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(attempts.find(r=>r.status==='rejected').reason.status,409);
  const winner=attempts.find(r=>r.status==='fulfilled').value.task.assigneeId;
  assert.equal((await claim(winner===a.id?b.id:a.id)).delivery,null);
  await run('ceo','employee.fire',{agentId:winner,requestId:'retire',expectedEmployeeIds:[winner]});
  assert.equal((await run('owner','board.get',{taskId})).assigneeState,'fired');
  await assert.rejects(run(winner,'board.list'),{status:403});
  await assert.rejects(run('ceo','board.update',{taskId,expectedVersion:2,requestId:'bad',assigneeId:winner}),{status:400});
  const cleared=await run('owner','board.update',{taskId,expectedVersion:2,requestId:'clear',assigneeId:'unassigned'});
  assert.equal(cleared.task.assigneeId,null);
  assert.equal((await run('ceo','board.history',{taskId})).entries[1].assigneeId,winner);
});

test('board scopes project membership and history to the current run',async t=>{
  const {run,service}=fixture(t);
  const {project}=await run('ceo','project.create',{name:'Quotes',requestId:'project'});
  const {epic}=await run('owner','board.epic',{title:'Testing',projectId:project.id,requestId:'epic'});
  const {task}=await run('ceo','board.task',{title:'Review',epicId:epic.id,requestId:'review'});
  assert.equal(task.projectId,project.id);
  assert.deepEqual((await run('owner','board.list',{kind:'epic',projectId:project.id})).items,[epic]);
  const other=service(async()=>({id:'another'}));
  assert.deepEqual((await other('owner','board.list')).items,[]);
  await assert.rejects(other('owner','board.history',{taskId:task.id}),{status:404});
  await assert.rejects(run('owner','board.task',{requestId:'orphan',title:'Orphan',epicId:task.id}),{status:404});
  await assert.rejects(run('owner','board.task',{requestId:'extra',title:'X',epicId:epic.id,createdBy:'ceo'}),{status:400});
  await assert.rejects(run('owner','board.update',{requestId:'bad-status',taskId:task.id,status:'Blocked',expectedVersion:1}),{status:400});
  assert.deepEqual(capabilitiesFor({kind:'mail',externalMail:true}),[]);
});

test('a native employee may contribute to the board without a personal task or a new wake',async t=>{
  const {run,store,dir,claim}=fixture(t);
  const {conversation}=await run('owner','conversations.dm',{peerId:'ceo'});
  await run('owner','messages.post',{conversationId:conversation.id,text:'Share an item',requestId:'ask'});
  let taskId;
  const status=await runCompanyPulse({
    actor:store.employee('ceo'),execute:(op,input)=>run('ceo',op,input),mode:'bedrock',signal:t.signal,nativeWorkspace:true,
    workspace:{path:join(dir,'ceo'),bindCompanyTools(){return async()=>{};}},
    employeeSession:{async run(ctx,signal,sdk,{tool}) {
      assert.match((await tool('help',{})).board,/expectedVersion/);
      const {epic}=await tool('board.epic',{title:'Research'});
      const item={title:'Collect findings',epicId:epic.id,assigneeId:'ceo'};
      const first=await tool('board.task',item);
      assert.deepEqual(await tool('board.task',item),first);
      taskId=first.task.id;
      assert.equal((await tool('board.get',{taskId})).task.status,'To Do');
      await tool('board.comment',{taskId,expectedVersion:1,text:'Published findings'});
      await tool('board.update',{taskId,expectedVersion:2,status:'Closed'});
    }},
  });
  assert.equal(status,'worked');
  assert.equal((await run('owner','board.get',{taskId})).task.status,'Closed');
  assert.equal((await claim('ceo')).delivery,null);
});

test('four mentions fit one guarded DynamoDB transaction and invalid recipients fail atomically',async t=>{
  const {store,run,hire,claim,epic}=fixture(t);
  const peers=[];
  for (let i=1;i<=5;i++) peers.push(await hire('person'+i));
  const {task}=await run('owner','board.task',{epicId:await epic(),title:'Review',requestId:'review'});
  const note={taskId:task.id,expectedVersion:1,requestId:'comment'};
  const mentions=peers.map(p=>'@'+p.handle);
  await assert.rejects(run('owner','board.comment',{...note,text:mentions.join(' ')}),{status:400});
  assert.equal((await run('owner','board.get',{taskId:task.id})).task.revision,1);
  for (const peer of peers) assert.equal((await claim(peer.id)).delivery,null);
  const commit=store.commitReorg;
  let writes;
  store.commitReorg = tx=>{
    assert.equal(tx.moves.length,0);
    // Include directory guards and headroom for the company and caller fences.
    writes=dynamoRecordWrites('board-test',tx.changes).length+tx.guards.length+4;
    return commit(tx);
  };
  const text=mentions.slice(0,4).join(', ')+' review this with support@example.org';
  const result=await run('owner','board.comment',{...note,text});
  assert.ok(writes>0 && writes<=100);
  assert.equal(result.notified.length,4);
  for (const peer of peers.slice(0,4)) {
    const {delivery,message}=await claim(peer.id);
    assert.ok(message.text.includes(task.id));
    await run(peer.id,'deliveries.ack',delivery);
    assert.equal((await claim(peer.id)).delivery,null);
  }
  assert.equal((await claim(peers[4].id)).delivery,null);
});
