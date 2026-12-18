import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {createCompanyService} from '../src/company-service.mjs';
import {createCompanyMail} from '../src/company-mail.mjs';
import {runCompanyPulse} from '../src/company-worker.mjs';
import {eventRows} from '../src/company-events.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';

function fixture(t) {
  let at = Date.now(), chief = 'ceo';
  t.mock.method(Date,'now',() => at);
  const records = makeSqliteRecords({filename:':memory:'});
  t.after(() => records.close());
  const people = ['ceo','kai','noor','lea'].map(id => ({
    id,handle:id,name:id,role:id === 'ceo' ? 'CEO' : 'Engineer',desiredState:'active',
  }));
  const store = {ceoId:async() => chief,employee:async id => people.find(p => p.id === id),listEmployees:async() => people};
  const adapters = {mail:{domain:'company.test',externalEnabled:true}};
  const {execute} = createCompanyService({records,store,adapters});
  const mail = createCompanyMail({records,store,...adapters.mail});
  return {execute,mail,records,tick:() => at++,appoint() {
    chief='successor';people.push({id:chief,name:'Alex',handle:'alex',role:'CEO',desiredState:'active',createdAt:new Date(++at).toISOString()});
  },retire() {people.find(p=>p.id === chief).desiredState='fired';}};
}

test('mail turns link the exact incoming message from Activity and the agenda, including replies and a pre-upgrade staged delivery',async t=>{
  const {execute,mail,records}=fixture(t);
  const owner=(op,input)=>execute('owner',op,input);
  const pulse=(id,decide)=>runCompanyPulse({actor:{id},workerId:'replacement-'+id,mode:'local',
    execute:(op,input)=>execute(id,op,input),decide});
  async function check(id,reference,body,legacy=false) {
    const {events}=await owner('activity.timeline',{employeeId:id});
    const saved=events.find(e=>e.kind===(legacy?'turn.deferred':'agenda.saved'));
    const rows=(await owner('activity.timeline',{turnId:saved.turnId})).events;
    const source={threadId:reference.threadId,messageId:reference.messageId};
    for(const kind of legacy ? ['turn.deferred'] : ['turn.started','agenda.saved']) {
      const row=rows.find(e=>e.kind===kind);
      assert.deepEqual({threadId:row.threadId,messageId:row.messageId},source);
      assert.doesNotMatch(JSON.stringify(row),/company\.test|example\.org|private subject|private body/);
      const {message}=await owner('communications.read',{channel:'email',threadId:row.threadId,messageId:row.messageId});
      assert.equal(message.text,body);
    }
    const {entry}=await owner('agenda.entry',{employeeId:id,revision:1});
    assert.deepEqual(entry.source,source);
    if (legacy) assert.equal(entry.deferral.reasonCode,'guidance_changed');
    const feed=await owner('admin.communications',{channel:'email',threadId:source.threadId});
    const original=feed.messages.find(m=>m.id===source.messageId);
    assert.equal(original.text,body);
    const [receipt]=original.deliveries;
    assert.equal(receipt.recipientId,id);
    assert.equal(receipt.status,legacy?'deferred':'done');
    assert.ok(receipt.queuedAt && receipt.claimedAt && receipt.finishedAt);
    assert.doesNotMatch(JSON.stringify(receipt),/token|requestHash|capability/);
  }
  const original=await execute('ceo','mail.send',{to:'kai@company.test',subject:'private subject',text:'First private body.',requestId:'brief'});
  await pulse('kai',()=>({op:'reply',input:{text:'Second private body.'}}));
  await check('kai',original,'First private body.');
  const {messages}=await execute('ceo','mail.get',{threadId:original.threadId});
  assert.equal(messages.length,2);
  await pulse('ceo',()=>({op:'pass',input:{}}));
  await check('ceo',{threadId:original.threadId,messageId:messages[1].id},'Second private body.');

  const received=await mail.receive({employeeId:'noor',providerId:'external-source',from:'reader@example.org',to:'noor@company.test',
    subject:'private subject',text:'External private body.'});
  const leased=await execute('noor','agenda.get');
  const {delivery:{id:deliveryId,token}}=await mail.claimForPulse('noor',{workerId:'original'});
  // Old residents persisted only the local inbox key, then staged their decision.
  const id=createHash('sha256').update(JSON.stringify(['employee-turn-v2','noor','mail',received.messageId])).digest('hex');
  assert.ok(await records.transact([{pk:'agenda#noor',sk:'current',expect:null,
    value:{...leased.agenda,activeTurn:{channel:'mail',deliveryId}}}]));
  const decision={op:'pass',input:{},nextWakeAt:Date.now()+60_000};
  assert.ok(await records.transact([{pk:'JOURNAL#noor',sk:id,expect:null,
    value:{entry:{steps:[{decision}],failures:0,retryAt:0}}}]));
  await execute('noor','mail.release',{deliveryId,token});
  // The source still resolves, but the old resident never recorded which
  // owner instructions that unconfirmed decision was made under.
  assert.equal(await pulse('noor',()=>assert.fail('Preserve the original decision for reconciliation.')),'deferred');
  await check('noor',received,'External private body.',true);
});

test('only the owner sees worker delivery evidence for mail and inspection does not consume it',async t=>{
  const {execute,mail,tick}=fixture(t);
  const {threadId,messageId}=await execute('ceo','mail.send',{to:'kai@company.test',subject:'Release',text:'QA passed.',requestId:'brief'});
  const read=async(actor='owner')=>(await execute(actor,'communications.read',{channel:'email',threadId,messageId})).message;
  const queued=(await read()).deliveries[0];
  assert.equal(queued.status,'queued');
  assert.equal(queued.attempts,0);
  assert.equal(queued.claimedAt,undefined);
  tick();
  const {delivery}=await mail.execute('kai','mail.claim');
  const claimed=(await read()).deliveries[0];
  assert.equal(claimed.status,'working');
  assert.ok(claimed.claimedAt>queued.queuedAt);
  assert.equal(claimed.turnInputAt,undefined);
  const turnInputAt=new Date(tick()).toISOString();
  await mail.finishWithAgenda('kai',{deliveryId:delivery.id,token:delivery.token,turnInputAt},()=>[]);
  const done=(await read()).deliveries[0];
  assert.deepEqual(done,{...claimed,status:'done',turnInputAt,finishedAt:new Date(Date.now()).toISOString()});
  assert.equal((await read('kai')).deliveries,undefined);
  assert.equal((await read('noor')).deliveries,undefined);
});

test('the audited owner feed shows complete correspondence while personal chats and mailbox actions stay membership-scoped', async t=>{
  const {execute,records,mail,tick}=fixture(t);
  const privateDm=(await execute('kai','conversations.dm',{peerId:'noor'})).conversation;
  const msg=(await execute('kai','messages.post',{conversationId:privateDm.id,text:'A private draft <p> 그대로',requestId:'p1'})).message;
  tick();
  const internal=await execute('noor','mail.send',{to:'lea@company.test',subject:'Design feedback',text:'A\nB',requestId:'q1'});
  await execute('noor','mail.send',{to:'lea@company.test',subject:'Design feedback',text:'A\nB',requestId:'q1'});
  tick();
  const outside=await execute('lea','mail.send',{to:'reader@example.org',subject:'Public work',text:'Release ready',requestId:'q2'});
  tick();
  const incoming=await mail.receive({employeeId:'ceo',providerId:'incoming-1',from:'reader@example.org',to:'ceo@company.test',
    subject:'Feedback',text:'This works.'});
  tick();
  const group=(await execute('noor','conversations.group',{title:'Engineering',members:['lea','ceo'],requestId:'g1'})).conversation;
  const posted=(await execute('lea','messages.post',{conversationId:group.id,text:'Reviewed by me',requestId:'gpost'})).message;
  tick();
  const operation='admin.communications';
  await assert.rejects(execute('lea',operation,{}),{status:403});
  await assert.rejects(execute('owner','messages.list',{conversationId:privateDm.id}),{status:404});
  await assert.rejects(execute('kai','mail.get',{threadId:internal.threadId}),{status:404});
  const one=await execute('owner',operation,{limit:2});
  assert.deepEqual(one.messages.map(m=>[m.channel,m.id]),[['chat',posted.id],['email',incoming.messageId]]);
  assert.deepEqual(one.messages[0].members,['ceo','lea','noor']);
  assert.equal(one.messages[0].title,'Engineering');
  assert.equal(one.messages[0].conversationType,'group');
  assert.deepEqual([one.messages[1].direction,one.messages[1].from,one.messages[1].to,one.messages[1].senderId],
    ['inbound','reader@example.org','ceo@company.test',null]);
  // A later delivery between page reads must not move or duplicate existing entries.
  tick();
  await execute('lea','messages.post',{conversationId:group.id,text:'New activity',requestId:'later'});
  const two=await execute('owner',operation,{limit:2,after:one.next});
  assert.deepEqual(two.messages.map(m=>[m.id,m.direction,m.senderId]),[
    [outside.messageId,'outbound','lea'],[internal.messageId,'internal','noor']]);
  const three=await execute('owner',operation,{limit:2,after:two.next});
  assert.deepEqual(three.messages.map(({id,text,members})=>({id,text,members})),[{id:msg.id,text:msg.text,members:['kai','noor']}]);
  assert.equal(three.next,undefined);
  const email=await execute('owner',operation,{channel:'email'});
  assert.deepEqual(email.messages.map(m=>m.id),[incoming.messageId,outside.messageId,internal.messageId]);
  await assert.rejects(execute('owner',operation,{channel:'email',after:one.next}),{status:400});
  await assert.rejects(execute('owner',operation,{channel:'bogus'}),{status:400});
  const audit=(await records.list('company-events')).items.filter(e=>e.kind==='admin.communications.read');
  assert.equal(audit.length,4);
  assert.ok(audit.every(e=>e.actor==='owner'));
  assert.doesNotMatch(JSON.stringify(audit),/A private draft|Design feedback|reader@example.org/);
});

test('commissioning a new company clears chat and mail discovery and invalidates old feed cursors',async t=>{
  const {execute,appoint,retire,tick}=fixture(t);
  const old=(await execute('owner','conversations.dm',{peerId:'kai'})).conversation;
  await execute('kai','messages.post',{conversationId:old.id,text:'Earlier work',requestId:'before'});
  const oldMail=await execute('ceo','mail.send',{to:'kai@company.test',subject:'Old subject',text:'Old body',requestId:'oldmail'});
  const page=await execute('owner','admin.communications',{limit:1});
  assert.ok(page.next);
  appoint();tick();
  const recent=(await execute('owner','conversations.dm',{peerId:'successor'})).conversation;
  const delivery=(await execute('owner','messages.post',{conversationId:recent.id,text:'New discussion',requestId:'after'})).message;
  assert.deepEqual((await execute('owner','admin.communications',{})).messages.map(m=>m.id),[delivery.id]);
  assert.deepEqual((await execute('owner','admin.conversations',{})).conversations.map(t=>t.id),[recent.id]);
  assert.deepEqual((await execute('owner','conversations.list',{})).conversations.map(t=>t.id),[recent.id]);
  await assert.rejects(execute('owner','messages.list',{conversationId:old.id}),{status:404});
  assert.deepEqual((await execute('owner','mail.list',{})).threads,[]);
  // Old thread audit links remain addressable explicitly to the owner.
  assert.equal((await execute('owner','mail.get',{threadId:oldMail.threadId})).messages.length,1);
  await assert.rejects(execute('owner','admin.communications',{after:page.next}),{status:400});
  retire();
  assert.deepEqual((await execute('owner','admin.communications',{})).messages,[]);
});

test('a feed page bounds sparse journal reads and its continuation reaches older messages',async t=>{
  const {execute,records,tick}=fixture(t);
  const {conversation}=await execute('kai','conversations.dm',{peerId:'lea'});
  const {message}=await execute('kai','messages.post',{conversationId:conversation.id,text:'Further back',requestId:'older'});
  for (let i=0;i<510;i++){
    tick();
    await records.transact(eventRows('admin.activity_read',{actor:'owner'},'noise-'+i));
  }
  const page=await execute('owner','admin.communications',{});
  assert.deepEqual(page.messages,[]);
  assert.ok(page.next);
  const older=await execute('owner','admin.communications',{after:page.next});
  assert.deepEqual(older.messages.map(m=>m.id),[message.id]);
  assert.equal(older.next,undefined);
});

test('failure to record the owner inspection prevents any message reads',async()=>{
  const records={
    transact:async()=>false,
    list:()=>assert.fail('No message index may be read before the inspection is audited.'),
    get:()=>assert.fail('No content may be read before the inspection is audited.'),
  };
  const store={employee:async()=>({id:'ceo',desiredState:'active'})};
  const company=createCompanyService({records,store});
  await assert.rejects(company.execute('owner','admin.communications',{}),{status:503});
});

test('an employee can find and read a different team’s chat and mail without being addressed, subscribed or authorized to speak for them',async t=>{
  const {execute,records,mail,tick,appoint}=fixture(t);
  const dm=(await execute('kai','conversations.dm',{peerId:'noor'})).conversation;
  const address='owner-'+ 'b'.repeat(52)+'@company.test';
  const {message}=await execute('kai','messages.post',{conversationId:dm.id,text:'Invoice reference '+address,requestId:'peer'});
  tick();
  const received=await mail.receive({employeeId:'ceo',providerId:'outside',from:'reader@example.org',to:'ceo@company.test',
    subject:'Invoice copy',text:'Attachment reference saved.'});
  tick();
  const internal=await execute('kai','mail.send',{to:'noor@company.test',subject:'invoice',text:'Company update',requestId:'inside'});
  const read=(op,input)=>execute('lea',op,input);
  const first=await read('communications.list',{query:'InVoicE',limit:1});
  assert.deepEqual(first.messages.map(m=>m.id),[internal.messageId]);
  const next=await read('communications.list',{query:'invoice',limit:2,after:first.next});
  assert.deepEqual(next.messages.map(m=>m.id),[received.messageId,message.id]);
  assert.doesNotMatch(JSON.stringify(next),/owner-b{52}/);
  await assert.rejects(read('communications.list',{query:'different',after:first.next}),{status:400});
  const group=await read('communications.list',{channel:'email',employeeId:'noor',threadId:internal.threadId});
  assert.deepEqual(group.messages.map(m=>m.id),[internal.messageId]);
  const ref={channel:'chat',threadId:dm.id,messageId:message.id};
  assert.equal((await read('communications.read',ref)).message.text,'Invoice reference [private owner address]');
  assert.equal((await read('communications.read',{channel:'email',threadId:received.threadId,messageId:received.messageId})).message.text,'Attachment reference saved.');
  await assert.rejects(read('communications.read',{channel:'email',threadId:internal.threadId,messageId:received.messageId}),{status:404});
  await assert.rejects(read('messages.post',{conversationId:dm.id,text:'Intrusion',requestId:'no-post'}),{status:404});
  await assert.rejects(read('mail.reply',{threadId:received.threadId,messageId:received.messageId,text:'Reply as CEO',requestId:'no-mail'}),{status:404});
  await assert.rejects(read('mail.send',{employeeId:'kai',to:'recipient@example.com',text:'Forged',subject:'Forged',requestId:'forge'}),{status:403});
  assert.equal((await read('worker.pulse',{workerId:'lea-test'})).inbox,undefined);
  assert.equal((await read('conversations.list',{})).conversations.length,0);
  const audit=(await records.list('company-events',{limit:100})).items.filter(e=>e.kind==='communications.read');
  assert.ok(audit.length>=6 && audit.every(e=>e.actor==='lea'));
  assert.doesNotMatch(JSON.stringify(audit),/Invoice|Attachment|reader@example|owner-b{52}/i);
  appoint();
  await assert.rejects(read('communications.read',ref),{status:404});
  await assert.rejects(read('communications.read',{channel:'email',threadId:received.threadId,messageId:received.messageId}),{status:404});
  await assert.rejects(read('communications.list',{query:'invoice',after:first.next}),{status:400});
});

test('an employee’s own pulse can discover correspondence and read the complete immutable Unicode message in parts',async t=>{
  const {execute}=fixture(t);
  const {conversation}=await execute('kai','conversations.dm',{peerId:'noor'});
  const body='Release '+'🔵'.repeat(1650);
  const {message}=await execute('kai','messages.post',{conversationId:conversation.id,text:body,requestId:'unicode'});
  let reconstructed='';
  const command=(op,input)=>execute('lea',op,input);
  const result=await runCompanyPulse({actor:{id:'lea'},workerId:'observer',execute:command,mode:'local',decide:async ctx=>{
    assert.equal(ctx.kind,'pulse');
    if (!ctx.steps.length) return {op:'communications.list',input:{query:'release',channel:'chat'}};
    if (ctx.steps.length===1) {
      const [row]=ctx.steps[0].result.messages;
      assert.equal(row.messageId,message.id);
      assert.equal(row.threadId,conversation.id);
      assert.ok(row.excerpt.length<body.length);
      return {op:'communications.read',input:{channel:row.channel,threadId:row.threadId,messageId:row.messageId}};
    }
    const {message:chunk,next}=ctx.steps.at(-1).result;
    reconstructed+=chunk.text;
    if (next) return {op:'communications.read',input:next};
    return {op:'pass',input:{}};
  }});
  assert.equal(result,'worked');
  assert.equal(reconstructed,body);
});

test('sender receipts and owner inspection expose failed processing without allowing nonmembers to see the lease',async t=>{
  const {execute,records}=fixture(t);
  const {conversation:{id:conversationId}}=await execute('kai','conversations.dm',{peerId:'noor'});
  const {message:{id:messageId}}=await execute('kai','messages.post',{conversationId,text:'Please review',requestId:'review'});
  const source={conversationId,messageId};
  const {delivery}=await execute('noor','deliveries.claim',{workerId:'private-worker'});
  await execute('noor','deliveries.release',{...delivery,terminal:true});
  const expected=[{recipientId:'noor',status:'failed',attempts:1}];
  const {receipts}=await execute('kai','messages.receipts',source);
  assert.deepEqual(receipts[0].deliveries,expected);
  const owner=await execute('owner','messages.status',source);
  const [{queuedAt,claimedAt,finishedAt,...outcome}]=owner.deliveries;
  assert.deepEqual([outcome],expected);
  assert.ok(queuedAt<=claimedAt && claimedAt<=finishedAt);
  assert.equal((await records.list('company-events')).items.filter(row=>row.kind==='admin.messages.read').length,1);
  await assert.rejects(execute('lea','messages.status',source),{status:404});
  const feed=await execute('owner','admin.communications',{channel:'chat'});
  assert.deepEqual(feed.messages[0].deliveries,owner.deliveries);
  assert.doesNotMatch(JSON.stringify(feed),/private-worker|token|expiresAt/);
  const colleague=await execute('lea','communications.read',{channel:'chat',threadId:conversationId,messageId});
  assert.equal(colleague.message.deliveries,undefined);
});
