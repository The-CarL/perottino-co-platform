import assert from 'node:assert/strict';
import test from 'node:test';
import { createConversations, reorgMessageWrites } from '../src/conversations.mjs';
import { companyCommunications } from '../src/company-communications.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

function fixture(t) {
  const records = makeSqliteRecords({filename:':memory:'});
  t.after(() => records.close());
  const getRun = async () => ({id:'chief',startedAt:'2024-01-01T00:00:00.000Z'});
  const paused = new Set();
  const employee = async id => ({id,desiredState:paused.has(id) ? 'paused' : 'active'});
  const conversations = createConversations({records,employee,getRun});
  const chat = conversations.execute;
  const build = fields => reorgMessageWrites(records,{
    actor:'lead',recipients:['chief'],proposalId:'r-abc',runId:'chief',
    requestId:'propose',event:'pending',text:'Please review the move.',at:new Date().toISOString(),...fields,
  });
  const claim = actor => chat(actor,'deliveries.claim',{workerId:'worker'});
  const feed = actor => companyCommunications({records,getRun,conversations,actor,input:{channel:'chat'}});
  return {records,build,chat,claim,feed,paused,conversations};
}

test('a proposal and its DM commit together and reach the manager through normal delivery', async t => {
  const {records,build,chat,claim,feed,conversations} = fixture(t);
  const {changes,conversationId,messageId} = await build();
  assert.equal(await records.transact([...changes,{pk:'proposal',sk:'r-abc',expect:1,value:{}}]),false);
  assert.deepEqual((await chat('lead','conversations.list')).conversations,[]);
  assert.equal((await claim('chief')).delivery,null);
  assert.equal(await records.transact([...changes,{pk:'proposal',sk:'r-abc',expect:null,value:{}}]),true);
  assert.equal((await chat('chief','conversations.dm',{peerId:'lead'})).conversation.id,conversationId);
  const [notice] = (await conversations.peek('chief',['dm'],5)).messages;
  assert.equal(notice.reorgId,'r-abc');
  assert.deepEqual(notice.automation,{source:'reorg',event:'pending',proposalId:'r-abc'});
  const {message} = await claim('chief');
  assert.equal(message.id,messageId);
  assert.equal(message.reorgId,'r-abc');
  assert.deepEqual(message.responders,['chief']);
  const [entry]=(await feed('owner')).messages;
  assert.equal(entry.reorgId,'r-abc');
  assert.deepEqual(entry.automation,notice.automation);
  assert.equal((await feed('lead')).messages[0].reorgId,'r-abc');
  await assert.rejects(chat('lead','messages.post',{
    conversationId,text:'Ordinary message',requestId:'post',reorgId:'r-abc',
  }),{status:400});
});

test('a declined reorg still delivers the decision to its single DM recipient', async t => {
  const {records,build,chat,claim} = fixture(t);
  for (const recipients of [[],['lead'],['chief','owner']])
    await assert.rejects(build({recipients}),{status:400});
  const {changes,conversationId} = await build({actor:'chief',recipients:['lead'],
    requestId:'decline',event:'declined',text:'Declined.',informational:true});
  assert.equal(await records.transact(changes),true);
  const {delivery}=await claim('lead');
  const [message] = (await chat('lead','messages.list',{conversationId})).messages;
  assert.equal(message.informational,true);
  assert.deepEqual(message.automation,{source:'reorg',event:'declined',proposalId:'r-abc'});
  assert.deepEqual(message.responders,['lead']);
  assert.equal(delivery.messageId,message.id);
  await chat('lead','deliveries.ack',delivery);
  assert.equal((await claim('lead')).delivery,null);
});

test('appending after a concurrent DM retries at the next sequence and refreshes the owner inbox once', async t => {
  const {records,build,chat,claim} = fixture(t);
  const input = {actor:'chief',recipients:['owner']};
  const {conversation} = await chat('owner','conversations.dm',{peerId:'chief'});
  const first = await build(input);
  assert.equal(first.conversationId,conversation.id);
  await chat('owner','messages.post',{conversationId:conversation.id,requestId:'aside',text:'Update',informational:true});
  assert.equal(await records.transact(first.changes),false);
  const retried = await build(input);
  assert.equal(retried.messageId,first.messageId);
  assert.equal(await records.transact(retried.changes),true);
  assert.equal(await records.transact((await build(input)).changes),false);
  const {messages} = await chat('owner','messages.list',{conversationId:conversation.id});
  assert.deepEqual(messages.map(x=>x.seq),[1,2]);
  assert.equal(messages[1].reorgId,'r-abc');
  assert.equal(messages[1].createdAt,retried.createdAt);
  assert.deepEqual(messages[1].responders,[]);
  const [index] = (await chat('owner','conversations.list')).conversations;
  assert.equal(index.lastSeq,2);
  assert.equal(index.lastSenderId,'chief');
  assert.equal(index.lastMessageAt,messages[1].createdAt);
  const decision = await build({actor:'owner',recipients:['chief'],requestId:'decide',event:'approved',text:'Approved.'});
  assert.equal(await records.transact(decision.changes),true);
  const {delivery}=await claim('chief');
  assert.equal(delivery.messageId,messages[0].id);
  await chat('chief','deliveries.ack',delivery);
  const {message,history} = await claim('chief');
  assert.equal(message.senderId,'owner');
  assert.equal(message.seq,3);
  assert.deepEqual(history,messages);
  await assert.rejects(build({...input,runId:'successor'}),{status:409});
});

test('a quiet group announcement reaches the entire company and preserves a paused employee’s question', async t => {
  const {records,build,chat,claim,paused} = fixture(t);
  paused.add('employee');
  const recipients = ['owner','employee','chief',...Array.from({length:97},(_,i)=>'coworker-'+i)];
  const input = {recipients,groupTitle:'Team changes',text:'Employee now reports to Chief.',requestId:'apply',event:'applied'};
  const group = await build(input);
  const handoff = await build({actor:'employee',text:'Which option should we use?',requestId:'handoff',event:'handoff'});
  assert.equal(await records.transact([...group.changes,...handoff.changes]),true);
  assert.equal(await records.transact((await build(input)).changes),false);
  const [index] = (await chat('owner','conversations.list')).conversations;
  assert.equal(index.id,group.conversationId);
  assert.equal(index.type,'group');
  assert.equal(index.members.length,101);
  assert.equal(index.lastSeq,1);
  assert.equal(index.lastSenderId,'lead');
  paused.clear();
  const {messages} = await chat('employee','messages.list',{conversationId:index.id});
  assert.equal(messages.length,1);
  assert.equal(messages[0].informational,true);
  assert.deepEqual(messages[0].responders,[]);
  assert.equal(messages[0].reorgId,'r-abc');
  assert.equal((await claim('employee')).delivery,null);
  assert.equal((await claim('coworker-47')).delivery,null);
  const {message} = await claim('chief');
  assert.equal(message.id,handoff.messageId);
  assert.equal(message.createdAt,handoff.createdAt);
  assert.equal(message.senderId,'employee');
  assert.equal(message.text,'Which option should we use?');
  assert.equal(message.reorgId,'r-abc');
  assert.notEqual(message.conversationId,group.conversationId);
});

test('a concurrent manager change prevents delivery to the former manager and requires an explicit new DM', async t => {
  const {records} = fixture(t);
  let managerId = 'before';
  const employee = async id => ({id,managerId,desiredState:'active'});
  const guarded = {...records,async transact(changes) {
    if (managerId==='before' && changes.some(change=>change.value?.kind==='message.posted')) {
      managerId = 'after';
      assert.equal(await records.transact([{pk:'reorg:routes',sk:'report',expect:null,value:{managerId}}]),true);
    }
    return records.transact(changes);
  }};
  const {execute} = createConversations({records:guarded,employee});
  const direct = async (actor,peerId) => (await execute(actor,'conversations.dm',{peerId})).conversation.id;
  const ask = (actor,conversationId,expectedManagerId) => execute(actor,'messages.post',{
    conversationId,expectedManagerId,text:'Should we proceed?',requestId:'direction',
  });
  const first = await direct('report','before');
  await assert.rejects(ask('report',first,'before'),{status:409,code:'MANAGER_CHANGED'});
  assert.deepEqual((await execute('before','messages.list',{conversationId:first})).messages,[]);
  assert.equal((await execute('before','deliveries.claim',{workerId:'worker'})).delivery,null);
  await assert.rejects(ask('report',first,'after'),{status:400});
  const {conversation} = await execute('report','conversations.group',{
    members:['after','before'],title:'Managers',requestId:'create',
  });
  await assert.rejects(ask('report',conversation.id,'after'),{status:400});
  const {message} = await ask('report',await direct('report','after'),'after');
  assert.equal((await execute('after','deliveries.claim',{workerId:'worker'})).message.id,message.id);
  assert.equal((await records.get('reorg:routes','report')).version,1);
  const chief = await ask('ceo',await direct('ceo','owner'),'owner');
  assert.deepEqual(chief.message.responders,[]);
});
