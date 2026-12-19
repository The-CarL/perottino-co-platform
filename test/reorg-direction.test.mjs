import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgenda } from '../src/company-agenda.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { createConversations } from '../src/conversations.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { directionGuard, handoffDirection } from '../src/reorg-direction.mjs';

const changed = {status:409,code:'MANAGER_CHANGED'};
const actor='engineer', runId='chief';
const question='Which audience should see the preview?';

async function fixture(t) {
  const db=makeSqliteRecords({filename:':memory:'});
  t.after(()=>db.close());
  const records={...db};
  const staff=[{id:runId,isCeo:true},{id:actor,managerId:'lead'},{id:'lead',managerId:runId},{id:'director',managerId:runId}];
  const employee=id=>({desiredState:'active',handle:id,name:id,role:id,...staff.find(person=>person.id===id)});
  const store={employee,ceoId:()=>runId,listEmployees:()=>staff.map(p=>employee(p.id))};
  const conversations=createConversations({records,employee,getRun:()=>({id:runId})});
  const chat=conversations.execute;
  const agendas=createAgenda({records,employee});
  const current=()=>agendas.state(actor);
  const save=input=>agendas.execute(actor,'agenda.save',input);
  const handoff=agenda=>handoffDirection({records,employee,actor,agenda,conversations,runId});
  const {conversation:{id:conversationId}}=await chat(actor,'conversations.dm',{peerId:'lead'});
  const {message:history}=await chat('lead','messages.post',{conversationId,requestId:'note',text:'Old private context.',informational:true});
  const ask=()=>chat(actor,'messages.post',{conversationId,requestId:'ask',expectedManagerId:'lead',replyTo:history.id,text:question});
  const request=async()=>{
    const {message}=await ask();
    return {requestId:'agenda',expectedRevision:0,eventDriven:true,focus:'Ship',tasks:['Publish'],goals:['Reach readers'],
      decision:'Ask the lead.',reason:'We need an audience.',nextWakeAt:Date.now()+60_000,
      waitingForDirection:{managerId:'lead',messageId:message.id,conversationId,askedAt:Date.parse(message.createdAt),checkAt:Date.now()+90_000}};
  };
  async function move(managerId) {
    const pk='reorg:routes',sk=actor;
    const expect=(await db.get(pk,sk))?.version ?? null;
    const value={managerId,proposalId:'r-'+managerId,at:new Date().toISOString()};
    assert.ok(await db.transact([{pk,sk,expect,value}]));
    staff.find(person=>person.id===actor).managerId=managerId;
  }
  function beforeCommit(action) {
    records.transact=async changes=>{
      records.transact=db.transact;
      await action();
      return db.transact(changes);
    };
  }
  const events=async()=> (await db.list('work-events')).items.filter(row=>row.kind==='agenda.direction_handoff');
  return {db,records,store,employee,chat,agendas,current,save,handoff,ask,request,move,beforeCommit,events,history};
}

test('a direction check fences the first move and resolves the chief by office',async t=>{
  const {records,employee,move,ask}=await fixture(t);
  const initial=await directionGuard(records,employee,actor,'lead');
  assert.equal(initial.expect,null);
  assert.equal(initial.checkOnly,true);
  await directionGuard(records,employee,runId,'owner');
  await assert.rejects(directionGuard(records,employee,actor,'owner'),changed);
  await move('director');
  assert.equal(await records.transact([initial]),false);
  await assert.rejects(ask(),changed);
  const fresh=await directionGuard(records,employee,actor,'director');
  assert.equal(await records.transact([fresh]),true);
  await move('lead');
  await move('director');
  assert.equal(await records.transact([fresh]),false);
});

test('an in-flight stale ask cannot commit a wait or its decision history',async t=>{
  const {save,request,move,beforeCommit,current,db}=await fixture(t);
  const input=await request();
  beforeCommit(()=>move('director'));
  await assert.rejects(save(input),changed);
  await assert.rejects(save(input),changed);
  assert.equal((await current()).row,null);
  assert.deepEqual((await db.list('agenda-history#'+actor)).items,[]);
});

test('the open question moves exactly once without history, lease loss or an extra agenda revision',async t=>{
  const {save,request,move,current,db,handoff,chat,events}=await fixture(t);
  const input=await request();
  const {agenda}=await save(input);
  const {pk,sk,version,...prior}=(await current()).row;
  const pins={activeTurn:{channel:'mail',deliveryId:'delivery'},activeLease:{token:'lease',expiresAt:Date.now()+5000},
    activeTurnId:'active',activeRevision:1,parkedTurns:{chat:{turnId:'parked',retryAt:Date.now()+1000}}};
  assert.ok(await db.transact([{pk,sk,expect:version,value:{...prior,...pins}}]));
  await move('director');
  await Promise.all([handoff(agenda),handoff(agenda)]);
  await handoff(agenda);
  const {row}=await current();
  const wait=row.waitingForDirection;
  assert.equal(wait.managerId,'director');
  assert.equal(wait.checkAt,input.waitingForDirection.checkAt);
  assert.notEqual(wait.messageId,agenda.waitingForDirection.messageId);
  assert.deepEqual(row,{pk,sk,version:version+2,...prior,...pins,waitingForDirection:wait,waitOwner:'director',waitEvidence:wait.messageId});
  const {messages}=await chat('director','messages.list',{conversationId:wait.conversationId});
  assert.deepEqual(messages.map(x=>x.text),[question]);
  assert.equal(messages[0].senderId,actor);
  assert.equal(messages[0].id,wait.messageId);
  assert.equal(messages[0].replyTo,undefined);
  assert.equal(Date.parse(messages[0].createdAt),wait.askedAt);
  const {message}=await chat('director','deliveries.claim',{workerId:'manager'});
  assert.equal(message.id,wait.messageId);
  assert.equal((await events()).length,1);
  assert.equal((await events())[0].managerId,'director');
  assert.equal((await db.list('agenda-history#'+actor)).items.length,1);
  assert.deepEqual(await save(input),{agenda});
});

test('a second move during handoff sends only to the final manager and preserves an unrelated dependency',async t=>{
  const {save,request,move,handoff,chat,current,beforeCommit}=await fixture(t);
  const independent={state:'waiting',waitReason:'Pending audit',waitOwner:'lead',waitEvidence:'report',nextAction:'Check review'};
  const {agenda}=await save({...await request(),...independent});
  await move('director');
  beforeCommit(()=>move(runId));
  await handoff(agenda);
  assert.equal((await chat('director','conversations.list')).conversations.length,0);
  const {row}=await current();
  assert.equal(row.waitingForDirection.managerId,runId);
  for (const [key,value] of Object.entries(independent)) assert.equal(row[key],value);
});

test('a concurrent resolution wins over a stale pulse without sending a question',async t=>{
  const {save,request,move,handoff,chat,current,beforeCommit}=await fixture(t);
  const input=await request();
  const {agenda}=await save(input);
  await move('director');
  beforeCommit(()=>save({...input,requestId:'resolve',expectedRevision:1,waitingForDirection:null}));
  await handoff(agenda);
  assert.equal((await current()).agenda.waitingForDirection,null);
  assert.equal((await chat('director','conversations.list')).conversations.length,0);
});

test('a chat outage during handoff still permits mail and the next pulse retries the question',async t=>{
  const {db,records,store,save,request,move,events}=await fixture(t);
  const run=createCompanyService({records,store}).execute;
  const pulse=()=>run(actor,'worker.pulse',{workerId:'worker',channels:['mail']});
  await save(await request());
  await move('director');
  await run('chief','mail.send',{to:'engineer@company.invalid',subject:'Launch',text:'A separate update.',requestId:'mail'});
  records.get=(pk,sk)=>{
    if (pk==='CONVERSATIONS') throw new Error('Temporary chat failure.');
    return db.get(pk,sk);
  };
  const {agenda,mail}=await pulse();
  assert.equal(agenda.waitingForDirection.managerId,'lead');
  assert.equal(mail.delivery.text,'A separate update.');
  assert.equal((await events()).length,0);
  await run(actor,'mail.release',{deliveryId:mail.delivery.id,token:mail.delivery.token});
  records.get=db.get;
  const retried=await pulse();
  assert.equal(retried.agenda.waitingForDirection.managerId,'director');
  assert.equal((await events()).length,1);
});

test('a reference to someone else’s words cannot be forwarded on the employee’s behalf',async t=>{
  const {save,request,move,handoff,chat,events,history,current}=await fixture(t);
  const input=await request();
  input.waitingForDirection.messageId=history.id;
  input.nextWakeAt=null;
  const {agenda}=await save(input);
  await move('director');
  await handoff(agenda);
  await handoff(agenda);
  assert.equal((await chat('director','conversations.list')).conversations.length,0);
  assert.deepEqual((await events()).map(e=>e.reasonCode),['question_unavailable']);
  const {row}=await current();
  assert.equal(row.waitingForDirection,null);
  assert.ok(Number.isInteger(row.nextWakeAt) && row.nextWakeAt<=Date.now());
  assert.equal(row.state,'working');
  const {conversation}=await chat(actor,'conversations.dm',{peerId:'director'});
  const {message}=await chat(actor,'messages.post',{conversationId:conversation.id,requestId:'fresh',expectedManagerId:'director',text:question});
  const {agenda:fresh}=await save({...input,requestId:'new-question',expectedRevision:1,
    waitingForDirection:{managerId:'director',messageId:message.id,conversationId:conversation.id,askedAt:Date.parse(message.createdAt)}});
  assert.equal(fresh.waitingForDirection.managerId,'director');
  assert.equal(fresh.nextWakeAt,null);
});

test('re-parking an interrupted delivery cannot restore the old manager from its original post receipt',async t=>{
  const {db,agendas,current,move,request,handoff,events}=await fixture(t);
  const turnId='a'.repeat(64);
  const {waitingForDirection}=await request();
  const record={employeeId:actor,revision:0,focus:'Ship',tasks:[],goals:[],state:'working',nextWakeAt:null,
    activeTurnId:turnId,activeRevision:0,activeTurn:{channel:'mail',deliveryId:'input'}};
  const decision={op:'ask.manager',eventDriven:true,nextCheckAt:null,input:{question}};
  assert.ok(await db.transact([
    {pk:'agenda#'+actor,sk:'current',expect:null,value:record},
    {pk:'JOURNAL#'+actor,sk:turnId,expect:null,value:{entry:{steps:[{decision,agendaRevision:0}]}}},
  ]));
  const park=async()=>agendas.park(actor,(await current()).row,Date.now(),async()=>({...waitingForDirection,index:0}));
  assert.ok(await park());
  await move('director');
  await handoff((await current()).agenda);
  const {row}=await current();
  assert.equal(row.waitingForDirection.managerId,'director');
  assert.ok(await db.transact([agendas.reserve(actor,row,'mail','expired',Date.now()-1)]));
  assert.ok(await park());
  assert.deepEqual((await current()).agenda.waitingForDirection,row.waitingForDirection);
  assert.equal((await events()).length,1);
});
