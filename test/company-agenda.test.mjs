import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgenda, earliestWake, getAgendaEntry } from '../src/company-agenda.mjs';
import { nativePulseDue, nativeReminders } from '../src/resident-cadence.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

function fixture(t) {
  const database = makeSqliteRecords({filename:':memory:'});
  t.after(() => database.close());
  const staff = new Map(['ceo','engineer'].map((id,index) => [id,{id,name:id,handle:id,managerId:index?'ceo':null,role:index?'Engineer':'CEO',desiredState:'active'}]));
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

test('delivery closes against the saved notebook version, even across a concurrent snapshot or lost response',async t=>{
  const {run,post,pulse,save,records,reconnect}=fixture(t);
  await post('ceo','engineer');
  const incoming=await pulse('engineer');
  const args={...turn('review'),eventDriven:true,turnInputAt:new Date().toISOString(),checkpointVersion:0,
    delivery:chatDelivery(incoming)};
  const transact=records.transact.bind(records);
  const pk='workspace-checkpoint',sk='engineer';
  let raced=false;
  records.transact=async changes=>{
    if (!raced && changes.some(c=>c.pk===pk && c.checkOnly)) {
      raced=true;
      assert.equal(await transact([{pk,sk,expect:null,value:{revision:1}}]),true);
    }
    return transact(changes);
  };
  await assert.rejects(save(sk,args),status(409));
  assert.ok(raced);
  assert.equal((await run('owner','agenda.get',{employeeId:sk})).agenda.revision,0);
  await assert.rejects(save(sk,{...args,checkpointVersion:-1}),status(400));
  await assert.rejects(save(sk,{...args,checkpointVersion:2}),status(409));
  const receipt={...args,checkpointVersion:1};
  const saved=await save(sk,receipt);
  assert.equal(saved.agenda.checkpointVersion,1);
  const version=(await records.get(pk,sk)).version;
  assert.ok(await transact([{pk,sk,expect:version,value:{revision:2}}]));
  assert.deepEqual(await reconnect()(sk,'agenda.save',receipt),saved);
  const entry=await getAgendaEntry(records,sk,1);
  assert.equal(entry.turnInputAt,args.turnInputAt);
  assert.equal(entry.checkpointVersion,1);
  assert.equal((await pulse(sk)).inbox,undefined);
  assert.equal((await save(sk,{...turn('later',1),eventDriven:true})).agenda.checkpointVersion,1);
});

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

test('a native dependency can wait for a delivery indefinitely across replacement',async t=>{
  const {run,save,pulse,post,reconnect}=fixture(t);
  const input={...turn('wait'),eventDriven:true,state:'waiting',waitOwner:'ceo',waitReason:'Needs approval',
    waitEvidence:'preview:42',nextAction:'Publish the approved preview.'};
  for (const change of [{eventDriven:'true'},{waitOwner:''},{waitReason:null},{waitEvidence:''},{nextAction:''}])
    await assert.rejects(save('engineer',{...input,...change}),status(400));
  const {agenda:first}=await save('engineer',input);
  assert.equal(first.nextWakeAt,null);
  assert.equal(first.eventDriven,true);
  assert.deepEqual((await reconnect()('engineer','worker.pulse',{workerId:'replacement'})).agenda,first);
  assert.equal(nativePulseDue(first,Date.now()+86_400_000),false);
  const note=await post('ceo','engineer');
  const incoming=await pulse('engineer');
  assert.equal(incoming.inbox.message.id,note.id);
  await save('engineer',{...turn('read',1),delivery:chatDelivery(incoming),eventDriven:true});
  const {agenda}=await run('engineer','agenda.get');
  assert.equal(agenda.state,'waiting');
  assert.equal(agenda.waitEvidence,'preview:42');
  assert.equal(agenda.nextWakeAt,null);
});

test('an outstanding native question wakes on an answer and survives unrelated personal deadlines',async t=>{
  const {save,run,pulse,reconnect}=fixture(t);
  for (const [actor,managerId] of [['ceo','owner'],['engineer','ceo']]) {
    const {conversation}=await run(actor,'conversations.dm',{peerId:managerId});
    const {message}=await run(actor,'messages.post',{conversationId:conversation.id,text:'Which region?',
      requestId:'region',responders:managerId==='owner' ? [] : [managerId]});
    const question={managerId,conversationId:conversation.id,messageId:message.id,askedAt:Date.parse(message.createdAt)};
    const first={...turn('asked'),eventDriven:true,waitingForDirection:question};
    const {agenda}=await save(actor,first);
    assert.deepEqual(agenda.waitingForDirection,{...question,checkAt:null});
    assert.equal(agenda.state,'waiting');
    assert.equal(agenda.nextWakeAt,null);
    assert.deepEqual(await save(actor,first),{agenda});
    const due=Date.now()+220_000;
    const {agenda:scheduled}=await save(actor,{...turn('separate',1),eventDriven:true,nextWakeAt:due});
    assert.equal(scheduled.waitingForDirection.checkAt,null);
    assert.equal(scheduled.nextWakeAt,due);
    assert.equal(scheduled.personalWakeAt,due);
    const {message:answer}=await run(managerId,'messages.post',{conversationId:conversation.id,
      replyTo:message.id,text:'East.',requestId:'answer'});
    const incoming=await reconnect()(actor,'worker.pulse',{workerId:'replacement'});
    assert.equal(incoming.inbox.message.id,answer.id);
    const {agenda:done}=await save(actor,{...turn('answered',2),eventDriven:true,nextWakeAt:due,
      waitingForDirection:null,delivery:chatDelivery(incoming)});
    assert.equal(done.waitingForDirection,null);
    assert.equal(done.personalWakeAt,due);
    assert.equal((await pulse(actor)).agenda.nextWakeAt,due);
  }
});

test('native deadlines are one-shot and an incoming message never consumes either timer',()=>{
  const now=100_000;
  const noop={op:'pass',input:{}};
  const agenda={personalWakeAt:now+5_000,waitingForDirection:{checkAt:now},nextWakeAt:now};
  assert.equal(nativePulseDue(agenda,now-1),false);
  assert.equal(nativePulseDue(agenda,now),true);
  assert.deepEqual(nativeReminders({agenda},noop,now+1),{nextWakeAt:now+5_000,nextCheckAt:now});
  const first=nativeReminders({agenda,timer:'direction'},noop,now);
  assert.deepEqual(first,{nextWakeAt:now+5_000,nextCheckAt:null});
  const wait={checkAt:first.nextCheckAt};
  const after={personalWakeAt:first.nextWakeAt,waitingForDirection:wait,nextWakeAt:earliestWake(first.nextWakeAt,wait)};
  assert.equal(nativePulseDue(after,now),false);
  assert.equal(nativePulseDue(after,now+5_000),true);
  assert.deepEqual(nativeReminders({agenda:after,timer:'personal'},noop,now+5_000),{nextWakeAt:null,nextCheckAt:null});
  const ask={op:'ask.manager',input:{question:'Where?',nextWakeAt:now+80_000}};
  assert.deepEqual(nativeReminders({agenda,timer:'direction'},ask,now),{nextWakeAt:now+5_000,nextCheckAt:now+80_000});
  const clarify={op:'ask.manager',input:{question:'Does that include the API?'}};
  assert.deepEqual(nativeReminders({agenda},clarify,now-1),{nextWakeAt:now+5_000,nextCheckAt:null});
  assert.equal(earliestWake(null,{checkAt:now}),now);
  assert.equal(earliestWake(null,{checkAt:null}),null);
  assert.equal(earliestWake(now+1,{checkAt:now}),now);
});

test('switching back to the legacy worker restores the original manager check policy',async t=>{
  const {save}=fixture(t);
  const wait={managerId:'ceo',askedAt:Date.now(),conversationId:'dm',messageId:'original'};
  const {agenda:first}=await save('engineer',{...turn('native'),eventDriven:true,waitingForDirection:wait});
  assert.equal(first.waitingForDirection.checkAt,null);
  const {agenda:legacy}=await save('engineer',turn('legacy',1));
  assert.deepEqual(legacy.waitingForDirection,{...wait,checkAt:wait.askedAt+120_000});
  assert.equal(legacy.nextWakeAt,wait.askedAt+120_000);
  assert.equal(legacy.eventDriven,undefined);
});

test('a legacy standby deadline is honored once without periodic native inference',async t=>{
  const {save,pulse}=fixture(t);
  const standby={state:'standby',goals:[],tasks:[]};
  const now=Date.now();
  await save('engineer',{...turn('legacy'),...standby,nextWakeAt:now});
  const {agenda}=await pulse('engineer');
  assert.equal(nativePulseDue(agenda,now),true);
  const unit={agenda,timer:'personal'};
  const finish={op:'agenda.save',input:standby};
  const {nextWakeAt}=nativeReminders(unit,finish,now);
  const {agenda:quiet}=await save('engineer',{...turn('quiet',1),...standby,eventDriven:true,nextWakeAt});
  for (let at=now;at<=now+86_400_000;at+=15_000) assert.equal(nativePulseDue(quiet,at),false);
  for (const invalid of [now,now-1,Infinity,'later',now+0.5])
    assert.throws(()=>nativeReminders(unit,{...finish,input:{...standby,nextWakeAt:invalid}},now),status(400));
});

test('parking a lost manager post keeps the native wait silent until an answer arrives',async t=>{
  const {records,staff}=fixture(t);
  const store=createAgenda({records,employee:id=>staff.get(id)});
  const turnId='d'.repeat(64);
  const record={employeeId:'engineer',revision:1,nextWakeAt:null,state:'standby',focus:'',goals:[],tasks:[],
    activeTurnId:turnId,activeRevision:1,activeTurn:{channel:'mail',deliveryId:'mail'}};
  const decision={op:'ask.manager',eventDriven:true,nextCheckAt:null,input:{question:'Which branch?'}};
  await records.transact([
    {pk:'agenda#engineer',sk:'current',expect:null,value:record},
    {pk:'JOURNAL#engineer',sk:turnId,expect:null,value:{entry:{steps:[{decision,agendaRevision:1}]}}},
  ]);
  const receipt={managerId:'ceo',messageId:'question',conversationId:'dm',askedAt:Date.now()};
  assert.equal(await store.park('engineer',(await store.state('engineer')).row,Date.now()+30_000,async()=>receipt),true);
  const {agenda}=await store.state('engineer');
  assert.deepEqual(agenda.waitingForDirection,{...receipt,checkAt:null});
  assert.equal(agenda.nextWakeAt,null);
  assert.equal(agenda.eventDriven,true);
});

test('owner sees overdue or unscheduled native work, while standby, active timers and event-only waits stay quiet',async t=>{
  const {run,save}=fixture(t);
  const inspect=async()=>(await run('owner','agenda.summaries',{employeeIds:['engineer']})).agendas[0].signals;
  const work={state:'working',eventDriven:true,nextAction:'Confirm the URL.'};
  assert.deepEqual(await inspect(),[]);
  await save('engineer',{...turn('missing'),...work});
  assert.deepEqual(await inspect(),['missing_reminder']);
  await save('engineer',{...turn('late',1),...work,nextWakeAt:Date.now()-65_000});
  assert.deepEqual(await inspect(),['overdue_check']);
  await run('engineer','journal.get',{id:'e'.repeat(64),expectedRevision:2,source:{channel:'timer'}});
  assert.deepEqual(await inspect(),[]);
  await save('engineer',{...turn('wait',2),...work,state:'waiting',waitOwner:'Team',
    waitReason:'Needs a decision',waitEvidence:'Asked on chat'});
  assert.deepEqual(await inspect(),[]);
});
