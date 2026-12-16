import assert from 'node:assert/strict';
import test from 'node:test';
import { getAgendaEntry } from '../src/company-agenda.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

function fixture(t) {
  const database = makeSqliteRecords({filename:':memory:'});
  t.after(() => database.close());
  const staff = new Map(['ceo','engineer'].map((id,index) => [id,{id,name:id,handle:id,role:index?'Engineer':'CEO',desiredState:'active'}]));
  const reads = [];
  const records = {...database,
    get(pk,sk) { reads.push(pk); return database.get(pk,sk); },
    list(pk,input) { reads.push(pk); return database.list(pk,input); },
  };
  const store = {employee:id => staff.get(id),listEmployees:() => [...staff.values()]};
  function connect() {
    const service = createCompanyService({records,store});
    return (actor,op,input={}) => service.execute(actor,op,input);
  }
  const run = connect();
  const pulse = actor => run(actor,'worker.pulse',{workerId:'worker-'+actor,leaseMs:120000});
  const save = (actor,input) => run(actor,'agenda.save',input);
  const post = async (sender,recipient) => {
    const {conversation} = await run(sender,'conversations.dm',{peerId:recipient});
    const {message} = await run(sender,'messages.post',{conversationId:conversation.id,requestId:'question',text:'What will you do next?'});
    return message;
  };
  return {run,save,pulse,post,reconnect:connect,records,reads,staff};
}
function turn(requestId,expectedRevision=0) {
  return {requestId,expectedRevision,focus:'Verify the preview',goals:['Release a working page'],tasks:['Check the page URL'],
    decision:'Check the preview',reason:'The deployment is ready for inspection.',evidence:['projects/site/preview.txt'],nextWakeAt:null};
}
const status = expected => error => error.status === expected;
function chatDelivery(pulse,reply) {
  const {conversationId,messageId,token} = pulse.inbox.delivery;
  return {channel:'chat',conversationId,messageId,token,...(reply && {reply})};
}

test('a hired employee can start, choose a future wake-up and recover its own agenda without company work records', async t => {
  const {run,save,pulse,reads,reconnect,records} = fixture(t);
  const empty = await pulse('engineer');
  assert.deepEqual(empty.agenda,{employeeId:'engineer',revision:0,focus:'',goals:[],tasks:[],nextWakeAt:null,updatedAt:null,
    state:'standby',acceptanceCriteria:[],standbyCount:0,signals:[]});
  assert.ok(empty.runtimeSettings.settings.pulseSeconds > 0);
  assert.ok(!reads.some(pk => pk.startsWith('work:')));
  const input = {...turn('first'),nextWakeAt:Date.now()+300000};
  const {agenda} = await save('engineer',input);
  assert.equal(agenda.revision,1);
  assert.deepEqual((await reconnect()('engineer','worker.pulse',{workerId:'replacement'})).agenda,agenda);
  await assert.rejects(run('ceo','agenda.get',{employeeId:'engineer'}),status(403));
  await assert.rejects(save('ceo',{...turn('forged'),employeeId:'engineer'}),status(403));
  await assert.rejects(run('ceo','agenda.summaries',{employeeIds:['ceo','engineer']}),status(403));
  await assert.rejects(save('owner',{...turn('override'),employeeId:'engineer'}),status(403));
  assert.deepEqual(await run('owner','agenda.get',{employeeId:'engineer'}),{agenda});
  assert.equal((await run('owner','agenda.summaries',{employeeIds:['engineer','engineer','missing','ceo']})).agendas[0].goalCount,1);
  const {entries} = await run('owner','agenda.history',{employeeId:'engineer'});
  assert.deepEqual(entries[0],{revision:1,at:agenda.updatedAt,decision:input.decision,reason:input.reason,evidence:input.evidence});
  assert.deepEqual(await getAgendaEntry(records,'engineer',1),entries[0]);
  assert.deepEqual((await run('owner','agenda.entry',{employeeId:'engineer',revision:1})).entry,entries[0]);
  await assert.rejects(run('ceo','agenda.entry',{employeeId:'engineer',revision:1}),status(403));
  await assert.rejects(run('engineer','agenda.entry',{revision:2}),status(404));
  const {items} = await records.list('work-events');
  assert.equal(items[0].kind,'agenda.saved');
  assert.doesNotMatch(JSON.stringify(items),/deployment is ready|preview.txt|working page/);
});

test('stale and concurrent agenda commits are fenced, and replay returns the originally committed revision', async t => {
  const {save,run} = fixture(t);
  const first = turn('initial');
  const [a,b] = await Promise.all([save('engineer',first),save('engineer',first)]);
  assert.deepEqual(a,b);
  const results = await Promise.allSettled([save('engineer',turn('left',1)),save('engineer',turn('right',1))]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.status,409);
  assert.deepEqual(await save('engineer',first),a);
  await assert.rejects(save('engineer',{...first,reason:'Another reason'}),status(409));
  const page = await run('engineer','agenda.history',{limit:1});
  assert.deepEqual(page.entries.map(e=>e.revision),[2]);
  assert.deepEqual((await run('engineer','agenda.history',{after:page.next})).entries.map(e=>e.revision),[1]);
  for (const invalid of [{goals:new Array(41).fill('x')},{nextWakeAt:undefined},{tasks:new Array(80).fill('x'.repeat(400))}]) {
    await assert.rejects(save('engineer',{...turn('invalid',2),...invalid}),status(400));
  }
});

test('a chat reply, agenda and decision history commit once and wake the employee who sent it', async t => {
  const {run,post,pulse,save,reconnect} = fixture(t);
  const message = await post('ceo','engineer');
  let delivery = chatDelivery(await pulse('engineer'),'The preview is ready.');
  const initialToken = delivery.token;
  for (let i=0;i<4;i++) {
    await run('engineer','deliveries.release',delivery);
    delivery = chatDelivery(await pulse('engineer'),delivery.reply);
  }
  assert.equal(delivery.messageId,message.id);
  assert.notEqual(delivery.token,initialToken);
  const args = {...turn('incoming-'+message.id),delivery};
  await assert.rejects(save('engineer',{...args,delivery:{...delivery,token:initialToken}}),status(409));
  assert.deepEqual((await run('engineer','agenda.history')).entries,[]);
  const accepted = await save('engineer',args);
  assert.deepEqual(await reconnect()('engineer','agenda.save',{...args,delivery:{...delivery,token:initialToken}}),accepted);
  await assert.rejects(save('engineer',{...args,delivery:{...delivery,reply:'duplicate with a changed body'}}),status(409));
  assert.equal((await run('engineer','messages.list',{conversationId:message.conversationId})).messages.length,2);
  assert.equal((await run('engineer','agenda.history')).entries.length,1);
  assert.equal((await pulse('engineer')).inbox,undefined);
  const reply = await pulse('ceo');
  assert.equal(reply.inbox.message.replyTo,message.id);
  await save('ceo',{...turn('saw-reply'),delivery:chatDelivery(reply)});
  assert.equal((await pulse('engineer')).inbox,undefined);
  assert.equal((await run('engineer','agenda.get')).agenda.revision,1);
});

test('mail wakes an employee across a future reminder and remains replay-safe through lease renewal', async t => {
  const {run,save,post,pulse,reconnect} = fixture(t);
  await save('engineer',{...turn('defer'),nextWakeAt:Date.now()+3600000});
  const sent = await run('ceo','mail.send',{requestId:'mail-task',to:'engineer@company.invalid',subject:'Preview',text:'Please verify the URL.'});
  await post('ceo','engineer');
  let incoming = await pulse('engineer');
  for (let i=0;i<4;i++) {
    const {id,token} = incoming.mail.delivery;
    await run('engineer','mail.release',{deliveryId:id,token});
    incoming = await pulse('engineer');
  }
  const {id:deliveryId,token} = incoming.mail.delivery;
  const delivery = {channel:'mail',deliveryId,token,reply:'I will verify it.'};
  const args = {...turn('consumed-mail',1),delivery};
  await assert.rejects(save('engineer',{...args,delivery:{...delivery,token:'old'}}),status(409));
  const accepted = await save('engineer',args);
  assert.deepEqual(await reconnect()('engineer','agenda.save',{...args,delivery:{...delivery,token:'replacement-token'}}),accepted);
  const thread = await run('ceo','mail.get',{threadId:sent.threadId});
  assert.deepEqual(thread.messages.map(m=>m.text),['Please verify the URL.','I will verify it.']);
  const next = await pulse('engineer');
  assert.ok(next.inbox.delivery);
  const reply = await pulse('ceo');
  assert.equal(reply.mail.delivery.text,'I will verify it.');
  await save('ceo',{...turn('read-mail'),delivery:{channel:'mail',deliveryId:reply.mail.delivery.id,token:reply.mail.delivery.token}});
  assert.equal((await pulse('ceo')).mail,undefined);
});

test('a replacement finishes an interrupted timer and its staged action before accepting newly arrived work', async t => {
  const {run,save,post,pulse,records,reconnect} = fixture(t);
  const id='a'.repeat(64);
  await records.transact([{pk:'work:goals',sk:'old-unit',expect:null,value:{status:'open',accountableId:'engineer'}}]);
  const initial=await pulse('engineer');
  await run('engineer','journal.get',{id,expectedRevision:initial.agenda.revision,source:{channel:'timer'}});
  await run('engineer','journal.stage',{id,index:0,expectedRevision:initial.agenda.revision,source:{channel:'timer'},
    guidance:{ownerVersion:initial.runtimeSettings.ownerVersion,soulVersion:null},
    decision:{op:'dm.send',input:{peerId:'ceo',text:'Work is ready.'}}});
  const message=await post('ceo','engineer');
  const resumed=await reconnect()('engineer','worker.pulse',{workerId:'replacement'});
  assert.equal(resumed.resume,true);
  assert.equal(resumed.inbox,undefined);
  assert.equal((await run('engineer','journal.get',{id})).entry.steps[0].decision.op,'dm.send');
  await save('engineer',turn('complete-timer'));
  const next=await pulse('engineer');
  assert.equal(next.inbox.message.id,message.id);
  const delivery=chatDelivery(next,'Acknowledged.');
  await run('engineer','journal.get',{id:'b'.repeat(64),expectedRevision:1,source:delivery});
  await run('ceo','mail.send',{requestId:'interleave-mail',to:'engineer@company.invalid',subject:'Follow-up',text:'Any update?'});
  const leaseHeld=await pulse('engineer');
  assert.equal(leaseHeld.waitingForDelivery,true);
  assert.equal(leaseHeld.mail,undefined);
  await assert.rejects(save('engineer',turn('unrelated-timer',1)),status(409));
  await run('engineer','deliveries.release',delivery);
  const recovered=await pulse('engineer');
  assert.equal(recovered.inbox.message.id,delivery.messageId);
  await save('engineer',{...turn('consume-pinned',1),delivery:chatDelivery(recovered)});
  const final=await pulse('engineer');
  assert.equal(final.mail.delivery.subject,'Follow-up');
  assert.equal(final.agenda.revision,2);
});

test('an overdue reminder runs even with a busy mailbox and the queued chat remains available', async t => {
  const {run,save,pulse,post} = fixture(t);
  await save('engineer',{...turn('working'),nextWakeAt:Date.now()-1});
  const m = await post('ceo','engineer');
  const reminder = await pulse('engineer');
  assert.equal(reminder.agenda.revision,1);
  assert.equal(reminder.inbox,undefined);
  await run('engineer','journal.get',{id:'c'.repeat(64),expectedRevision:1,source:{channel:'timer'}});
  await save('engineer',{...turn('worked',1),nextWakeAt:Date.now()+300000});
  assert.equal((await pulse('engineer')).inbox.message.id,m.id);
});

test('an employee with a full personal plan can record recovery evidence and reschedule',async t=>{
  const {save}=fixture(t);
  const tasks=Array(48).fill('x'.repeat(500));
  const first={...turn('full'),tasks,decision:'Saved plan.',reason:'Ready.',evidence:[]};
  const {agenda}=await save('engineer',first);
  const resumed={...first,expectedRevision:1,requestId:'resume-full',decision:'An external effect needs verification.',
    nextWakeAt:Date.now()+60000,evidence:['receipt:'.padEnd(500,'x'),'another reference'.padEnd(500,'y')]};
  assert.deepEqual((await save('engineer',resumed)).agenda.tasks,agenda.tasks);
});

test('an employee preserves the original brief across a wait, a replacement, a reply and resumed work',async t=>{
  const {post,save,pulse,run,reconnect,staff}=fixture(t);
  staff.get('engineer').managerId='ceo';
  const acceptanceCriteria=['A visitor can register.','A member can recover access.'];
  const input={...turn('first-check'),state:'waiting',nextActivity:'review',acceptanceCriteria,
    nextAction:'Verify the account in a separate session.',waitOwner:'Mail service',waitReason:'Verification mail pending.',
    waitEvidence:'receipt:sent',nextWakeAt:Date.now()+60_000};
  const {agenda:first}=await save('engineer',input);
  assert.deepEqual(await save('engineer',input),{agenda:first});
  await assert.rejects(save('engineer',{...input,nextAction:'Skip verification.'}),status(409));
  const snapshot=(await reconnect()('engineer','worker.pulse',{workerId:'replacement'})).agenda;
  assert.equal(snapshot.state,'waiting');
  assert.deepEqual(snapshot.acceptanceCriteria,acceptanceCriteria);
  assert.equal(snapshot.waitOwner,'Mail service');
  const report=async()=>(await run('ceo','agenda.summaries',{employeeIds:['engineer']})).agendas[0];
  const summary=await report();
  assert.equal(summary.nextAction,first.nextAction);
  assert.equal(summary.waitEvidence,'receipt:sent');
  assert.ok(!('goals' in summary || 'tasks' in summary || 'progress' in summary));
  await assert.rejects(run('ceo','agenda.get',{employeeId:'engineer'}),status(403));
  await assert.rejects(run('ceo','agenda.history',{employeeId:'engineer'}),status(403));
  await assert.rejects(run('engineer','agenda.summaries',{employeeIds:['ceo']}),status(403));
  await post('ceo','engineer');
  const delivery=chatDelivery(await pulse('engineer'),'I am waiting on a receipt.');
  const {agenda:reply}=await save('engineer',{...turn('reply',1),delivery,nextWakeAt:first.nextWakeAt});
  assert.equal(reply.nextActivity,'review');
  assert.equal(reply.state,'waiting');
  assert.deepEqual(reply.acceptanceCriteria,acceptanceCriteria);
  const {agenda:resumed}=await save('engineer',{...turn('resumed',2),state:'working',
    nextAction:'Test the verification link.',nextActivity:'engineering',nextWakeAt:Date.now()});
  assert.equal(resumed.waitOwner,undefined);
  assert.equal(resumed.nextActivity,'engineering');
  assert.deepEqual(resumed.acceptanceCriteria,acceptanceCriteria);
  staff.get('engineer').desiredState='paused';
  assert.equal((await report()).state,'paused');
  assert.equal((await run('owner','agenda.get',{employeeId:'engineer'})).agenda.state,'paused');
  staff.get('engineer').desiredState='active';
  assert.equal((await report()).state,'working');
  staff.get('engineer').managerId='other';
  await assert.rejects(report(),status(403));
});

test('work signals reflect repeated personal checkpoints and clear when new evidence arrives',async t=>{
  const {save,run}=fixture(t);
  let revision=0;
  const step=async update=>(await save('engineer',{...turn('step-'+revision,revision++),...update})).agenda;
  const work={state:'working',acceptanceCriteria:['The release has passed independent tests.'],
    nextAction:'Run the release tests.',nextWakeAt:Date.now()};
  await step(work);
  assert.deepEqual((await step(work)).signals,[]);
  assert.deepEqual((await step(work)).signals,['unchanged_work']);
  assert.deepEqual((await step({...work,evidence:['run:successful']})).signals,[]);
  const waiting={...work,state:'waiting',waitOwner:'Build service',waitReason:'Build in progress.',
    waitEvidence:'build:45',nextWakeAt:Date.now()-65_000};
  await step(waiting);
  await step(waiting);
  assert.deepEqual((await step(waiting)).signals,['repeated_wait']);
  const summary=await run('owner','agenda.summaries',{employeeIds:['engineer']});
  assert.deepEqual(summary.agendas[0].signals,['repeated_wait','overdue_check']);
  const standby={state:'standby',acceptanceCriteria:[],tasks:[],goals:[],evidence:[]};
  assert.deepEqual((await step(standby)).signals,['missing_evidence']);
  const receipt=await step({...standby,evidence:['build:45:passed']});
  assert.deepEqual(receipt.signals,[]);
  assert.equal(receipt.standbyCount,2);
  assert.equal((await step(work)).standbyCount,0);
  for (let i=0;i<3;i++) {
    const agenda=await step({...work,deferral:{reasonCode:'retry_limit',turnId:String(i).repeat(64)}});
    assert.equal(agenda.signals.includes('repeated_failure'),i===2);
  }
  assert.deepEqual((await step({...work,evidence:['corrected build']})).signals,[]);
});

test('the broker rejects invented states and incomplete dependency waits before committing',async t=>{
  const {save,run}=fixture(t);
  const waiting={...turn('invalid'),state:'waiting',waitOwner:'Vendor',waitReason:'Pending',
    waitEvidence:'case:1',nextAction:'Check status',nextWakeAt:Date.now()+1000};
  for (const change of [{state:'paused'},{state:'working'},{state:'standby'},{waitOwner:''},{waitReason:null},
    {waitEvidence:null},{nextAction:''},{nextWakeAt:null},{acceptanceCriteria:['']},{nextActivity:'invalid'}]) {
    await assert.rejects(save('engineer',{...waiting,...change}),status(400));
  }
  assert.equal((await run('engineer','agenda.get')).agenda.revision,0);
});

test('pre-upgrade plans expose a state without rewriting stored agenda revisions',async t=>{
  const {records,run}=fixture(t);
  const value={employeeId:'engineer',focus:'Test',goals:['Release'],tasks:['Recheck the URL'],
    revision:2,nextWakeAt:1234,updatedAt:new Date(0).toISOString()};
  await records.transact([{pk:'agenda#engineer',sk:'current',expect:null,value}]);
  const {agenda}=await run('engineer','agenda.get');
  assert.equal(agenda.state,'working');
  assert.equal(agenda.nextAction,'Recheck the URL');
  assert.equal(agenda.revision,2);
  assert.equal((await records.get('agenda#engineer','current')).state,undefined);
});
