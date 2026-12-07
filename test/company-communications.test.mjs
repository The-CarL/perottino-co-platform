import assert from 'node:assert/strict';
import test from 'node:test';
import {createCompanyService} from '../src/company-service.mjs';
import {createCompanyMail} from '../src/company-mail.mjs';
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

test('owner sees a chronological company feed of complete private messages while the employee API stays membership-scoped', async t=>{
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
