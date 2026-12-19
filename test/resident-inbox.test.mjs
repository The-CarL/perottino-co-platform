import assert from 'node:assert/strict';
import test from 'node:test';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {createCompanyMail} from '../src/company-mail.mjs';

function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,1,1)});
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const staff=['ceo','eng','sales'].map(id=>({id,name:id,handle:id,role:id,desiredState:'active'}));
  const store={employee:id=>staff.find(person=>person.id===id),listEmployees:()=>staff};
  const command=(actor,op,input)=>createCompanyService({records,store}).execute(actor,op,input);
  const run=(op,input)=>command('eng',op,input);
  const pulse=channels=>run('worker.pulse',{channels,workerId:'worker',leaseMs:300000});
  const send=async(sender='owner',recipient='eng',requestId='sample')=>{
    const {conversation}=await command(sender,'conversations.dm',{peerId:recipient});
    return (await command(sender,'messages.post',{conversationId:conversation.id,requestId,text:'Check the private release.'})).message;
  };
  const mail=(requestId='letter')=>command('ceo','mail.send',{requestId,to:'eng@company.invalid',subject:'New release',text:'Send draft'});
  return {run,command,records,store,pulse,send,mail};
}

test('mid-turn inbox reads cover only personal deliveries and do not claim, expose content or consume them',async t=>{
  const {run,command,records,store,send,mail,pulse}=fixture(t);
  const dm=await send();
  const other=await send('ceo','sales');
  const {conversation}=await command('ceo','conversations.group',{members:['eng','sales'],title:'Launch',requestId:'team'});
  const post=(id,responders)=>command('ceo','messages.post',{conversationId:conversation.id,requestId:id,text:'Check the release',responders});
  const {message:addressed}=await post('urgent',['eng','sales']);
  await post('other',['sales']);
  await post('unaddressed',[]);
  await mail();
  const inbound=createCompanyMail({records,store});
  await inbound.receive({employeeId:'eng',from:'private@external.invalid',to:'eng@company.invalid',
    subject:'Personal',text:'Untrusted body',providerId:'external-1'});
  await inbound.receive({employeeId:'eng',from:'founder@external.invalid',to:'eng@company.invalid',
    subject:'New request',text:'Sensitive',providerId:'founder-1',trustedOwner:true});
  const readKeys=[];
  const oldList=records.list;
  records.list=(pk,options)=>{readKeys.push(pk);return oldList(pk,options);};
  const peek=await run('worker.peek');
  assert.deepEqual(peek,await run('worker.peek'));
  assert.ok(readKeys.every(key=>key==='mail-inbox#eng'||/^QUEUE#[a-f0-9]$/.test(key)));
  assert.deepEqual(peek.unread,{dm:1,group:1,mail:3});
  assert.equal(peek.more,false);
  assert.deepEqual(peek.unavailable,[]);
  assert.equal(peek.messages.find(m=>m.channel==='group').messageId,addressed.id);
  assert.equal(peek.messages.find(m=>m.channel==='dm').messageId,dm.id);
  assert.equal(peek.messages.some(m=>m.messageId===other.id),false);
  assert.equal(peek.messages.filter(m=>m.urgent).length,2);
  assert.equal(peek.messages.find(m=>m.senderId==='owner').urgent,true);
  assert.equal(peek.messages.filter(m=>m.channel==='mail' && m.urgent).length,1);
  assert.equal(peek.urgent,true);
  assert.doesNotMatch(JSON.stringify(peek),/company.invalid|external.invalid|Sensitive|Check the|Untrusted|token|subject/);
  assert.equal(await records.get('agenda#eng','current'),null);
  assert.equal(await records.get('INBOX#eng','DELIVERY#'+dm.id),null);
  assert.equal((await pulse(['dm'])).inbox.delivery.attempts,1);
  assert.deepEqual((await run('worker.peek')).unread,{dm:0,group:1,mail:3});
  assert.equal((await run('worker.peek',{channels:['group']})).urgent,false);
  await assert.rejects(run('worker.peek',{employeeId:'ceo'}),{status:400});
  await assert.rejects(command('owner','worker.peek'),{status:403});
});

test('each due channel polls independently, including group after skipped DM and mail',async t=>{
  const {run,command,pulse,send,mail,records}=fixture(t);
  const dm=await send();
  await mail();
  t.mock.timers.tick(1000);
  const {conversation}=await command('ceo','conversations.group',{members:['eng'],title:'Draft',requestId:'group'});
  const {message}=await command('ceo','messages.post',{conversationId:conversation.id,responders:['eng'],requestId:'first',text:'Please review'});
  const list=records.list;
  const queries=[];
  records.list=(pk,options)=>{queries.push(pk);return list(pk,options);};
  const empty=await pulse([]);
  assert.ok(!empty.inbox && !empty.mail);
  assert.ok(!queries.some(key=>/^(?:QUEUE#|mail-inbox#)/.test(key)));
  const group=await pulse(['group']);
  assert.equal(group.inbox.message.id,message.id);
  assert.ok(!queries.includes('mail-inbox#eng'));
  await run('deliveries.release',group.inbox.delivery);
  const direct=await pulse(['dm']);
  assert.equal(direct.inbox.message.id,dm.id);
  await run('deliveries.release',direct.inbox.delivery);
  queries.length=0;
  const letter=await pulse(['mail']);
  assert.equal(letter.mail.delivery.subject,'New release');
  assert.ok(!queries.some(key=>key.startsWith('QUEUE#')));
  assert.deepEqual((await run('worker.peek')).unread,{dm:1,group:1,mail:0});
  await assert.rejects(pulse(['chat']),{status:400});
  await assert.rejects(run('worker.peek',{channels:['dm','dm']}),{status:400});
});

test('unread summaries are bounded, owner-only and distinguish a failed channel from an empty one',async t=>{
  const {run,command,records,send}=fixture(t);
  for (let i=0;i<12;i++) await send('ceo','eng','msg-'+i);
  const list=records.list;
  records.list=(pk,options)=>{
    if (pk==='mail-inbox#eng') throw new Error('Temporary outage');
    return list(pk,options);
  };
  const result=await run('worker.peek');
  assert.deepEqual(result.unavailable,['mail']);
  assert.equal(result.messages.length,10);
  assert.equal(result.more,true);
  const employees={employeeIds:['eng','ceo']};
  const {unread}=await command('owner','admin.unread',employees);
  assert.deepEqual(unread,[{employeeId:'eng',dm:10,group:0,mail:0,more:true,unavailable:['mail']},
    {employeeId:'ceo',dm:0,group:0,mail:0,more:false,unavailable:[]}]);
  await assert.rejects(run('admin.unread',employees),{status:403});
  await assert.rejects(command('owner','admin.unread',{employeeIds:Array.from({length:13},(_,i)=>'id-'+i)}),{status:400});
});

for (const channel of ['chat','mail']) {
  test(channel+' delivery renews atomically with the pinned agenda and cannot be reused after completion',async t=>{
    const {run,command,pulse,send,mail,records}=fixture(t);
    if (channel==='mail') await mail(); else await send();
    const first=await pulse();
    const {messageId,conversationId,token,id:deliveryId}=(first.mail ?? first.inbox).delivery;
    const source=channel==='chat'?{channel,conversationId,messageId,token}:{channel,deliveryId,token};
    const id='a'.repeat(64), request={id,source,leaseMs:300000};
    await assert.rejects(run('worker.renew',request),{status:409});
    await run('journal.get',{id,expectedRevision:0,source});
    await assert.rejects(run('worker.renew',{...request,id:'b'.repeat(64)}),{status:409});
    await assert.rejects(run('worker.renew',{...request,source:{...source,token:'stale'}}),{status:409});
    await assert.rejects(run('worker.renew',{...request,leaseMs:300001}),{status:400});
    await assert.rejects(command('ceo','worker.renew',request),{status:409});
    t.mock.timers.tick(250000);
    const expires=Date.now()+300000;
    assert.deepEqual(await run('worker.renew',request),{expiresAt:expires});
    const agenda=await records.get('agenda#eng','current');
    assert.equal(agenda.revision,0);
    assert.deepEqual(agenda.activeLease,{token,expiresAt:expires});
    const delivery=channel==='mail'?await records.get('mail-inbox#eng',deliveryId):await records.get('INBOX#eng','DELIVERY#'+messageId);
    assert.equal(delivery.until ?? delivery.expiresAt,expires);
    assert.equal(delivery.attempts,1);
    t.mock.timers.tick(100000);
    assert.equal((await pulse()).retryAt,expires);
    assert.equal((await run('worker.peek')).messages.length,0);
    await run('agenda.save',{requestId:'finish',expectedRevision:0,focus:'Check release',goals:[],tasks:[],
      decision:'Finish',reason:'Work complete',evidence:[],nextWakeAt:null,delivery:source});
    await assert.rejects(run('worker.renew',request),{status:409});
    assert.equal((await run('worker.peek')).messages.length,0);
  });
}

test('a concurrent release fences renewal and an expired lease cannot be revived',async t=>{
  const {run,records,pulse,send}=fixture(t);
  await send();
  const {messageId,conversationId,token}=(await pulse()).inbox.delivery;
  const source={channel:'chat',conversationId,messageId,token};
  const id='c'.repeat(64);
  await run('journal.get',{id,expectedRevision:0,source});
  t.mock.timers.tick(300001);
  await assert.rejects(run('worker.renew',{id,source}),{status:409});
  const second=await pulse();
  assert.equal(second.resume,true);
  source.token=second.inbox.delivery.token;
  assert.notEqual(source.token,token);
  await assert.rejects(run('worker.renew',{id,source:{...source,token}}),{status:409});
  const commit=records.transact;
  records.transact=async changes=>{
    records.transact=commit;
    await run('deliveries.release',source);
    return commit(changes);
  };
  await assert.rejects(run('worker.renew',{id,source}),{status:409});
  assert.equal((await records.get('agenda#eng','current')).activeLease,undefined);
  assert.equal((await records.get('INBOX#eng','DELIVERY#'+messageId)).status,'queued');
});

test('owner interruptions remain visible in a bounded preview without changing FIFO claims',async t=>{
  const {run,send,mail,pulse,records,store}=fixture(t);
  const first=await send('ceo','eng','original');
  for (let i=0;i<12;i++) {await send('ceo','eng','backlog-'+i);await mail('backlog-'+i);}
  t.mock.timers.tick(1000);
  const dm=await send();
  const inbound=createCompanyMail({records,store});
  await inbound.receive({employeeId:'eng',from:'founder@external.invalid',to:'eng@company.invalid',
    subject:'New request',text:'Sensitive',providerId:'urgent-1',trustedOwner:true});
  const result=await run('worker.peek');
  assert.equal(result.urgent,true);
  assert.equal(result.more,true);
  assert.deepEqual(result.unread,{dm:10,group:0,mail:10});
  assert.equal(result.messages.filter(item=>item.urgent).length,2);
  assert.equal(result.messages.find(item=>item.senderId==='owner').messageId,dm.id);
  assert.equal((await pulse(['dm'])).inbox.message.id,first.id);
});

test('lease acknowledgments lost after commit are verified, authorization failures still stop the worker',async t=>{
  const {run,send,pulse,records}=fixture(t);
  await send();
  const {conversationId,messageId,token}=(await pulse()).inbox.delivery;
  const source={channel:'chat',conversationId,messageId,token};
  const id='f'.repeat(64);
  await run('journal.get',{id,expectedRevision:0,source});
  t.mock.timers.tick(90000);
  const commit=records.transact;
  records.transact=async changes=>{await commit(changes);throw new Error('Acknowledgment lost');};
  assert.deepEqual(await run('worker.renew',{id,source}),{expiresAt:Date.now()+300000});
  t.mock.timers.tick(1000);
  records.transact=async()=>{throw new Error('Never committed');};
  await assert.rejects(run('worker.renew',{id,source}),/Never committed/);
  const denied=()=>{throw Object.assign(new Error('Revoked'),{code:'MANAGER_DENIED'});};
  records.transact=denied;
  records.list=denied;
  await assert.rejects(run('worker.renew',{id,source}),{code:'MANAGER_DENIED'});
  await assert.rejects(run('worker.peek'),{code:'MANAGER_DENIED'});
});
