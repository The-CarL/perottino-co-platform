import assert from 'node:assert/strict';
import test from 'node:test';
import { createCompanyMail } from '../src/company-mail.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,0,1)});
  const records = makeSqliteRecords({filename:':memory:'});
  t.after(() => records.close());
  const actor = {id:'ceo',handle:'mara',name:'Mara',role:'CEO',desiredState:'active'};
  const engineer = {id:'eng',handle:'lee',name:'Lee',role:'Engineer',managerId:'ceo',desiredState:'active'};
  const staff = [actor,engineer];
  const store = {employee:id=>staff.find(person=>person.id===id),listEmployees:()=>staff};
  const connect = () => createCompanyService({records,store});
  const service = connect();
  const command = (op,input) => service.execute(actor.id,op,input);
  const owner = (op,input) => service.execute('owner',op,input);
  // Recreate the service between turns to exercise durable selection state.
  const pulse = (decide, options={}) => {
    const broker = connect();
    return runCompanyPulse({actor,mode:'local',decide,execute:(op,input)=>broker.execute(actor.id,op,input),...options});
  };
  const mail = requestId => service.execute(engineer.id,'mail.send',{
    requestId,to:'mara@company.invalid',subject:'Release',text:'Is the release approved?',
  });
  return {command,owner,pulse,mail,service,records,store,engineer};
}

const pass = () => ({op:'pass',input:{}});
const ask = question => ({op:'ask.manager',input:{question}});

test('manager clarifications replace answered waits and survive a lost posting receipt',async t=>{
  const {command,owner,pulse} = fixture(t);
  await pulse(()=>ask('What should I build?'));
  const waiting = async () => (await command('agenda.get',{})).agenda.waitingForDirection;
  const first = await waiting();
  const {conversationId} = first;
  const {message:answer} = await owner('messages.post',{
    conversationId,replyTo:first.messageId,text:'Build an issue tracker.',requestId:'answer',
  });
  await assert.rejects(pulse(()=>ask('Should it be public?'),{execute:async(op,input)=>{
    const result = await command(op,input);
    if (op === 'messages.post') throw new Error('Lost the posting receipt');
    return result;
  }}),/Lost the posting receipt/);
  t.mock.timers.tick(5000);
  await pulse(()=>assert.fail('Retry must use the staged clarification.'));
  const second = await waiting();
  assert.notEqual(second.messageId,first.messageId);
  const transcript = async () => (await owner('messages.list',{conversationId})).messages;
  const messages = await transcript();
  assert.equal(messages.length,3);
  assert.equal(messages.at(-1).id,second.messageId);
  assert.equal(messages.at(-1).replyTo,answer.id);
  assert.equal(messages.at(-1).text,'Should it be public?');

  await owner('messages.post',{conversationId,replyTo:second.messageId,text:'Checking.',requestId:'ack'});
  await pulse(()=>ask('Should it be public?'));
  assert.deepEqual(await waiting(),second);
  assert.equal((await transcript()).length,4);
  await owner('messages.post',{conversationId,text:'Keep it internal.',requestId:'visibility'});
  await pulse(()=>ask('Which team should have access?'));
  const third = await waiting();
  assert.notEqual(third.messageId,second.messageId);
  assert.equal((await transcript()).at(-1).text,'Which team should have access?');
  await owner('messages.post',{conversationId,replyTo:third.messageId,text:'Engineering.',requestId:'scope'});
  await pulse(pass);
  assert.equal(await waiting(),null);
});

test('slow inbound work and repeated due timers cannot starve either inbox',async t=>{
  const {owner,pulse,mail} = fixture(t);
  await owner('settings.update',{requestId:'cadence',settings:{initiativeSeconds:30}});
  await pulse(pass);
  const {conversation} = await owner('conversations.dm',{peerId:'ceo'});
  for (let i=0;i<4;i++) {
    await owner('messages.post',{conversationId:conversation.id,requestId:'chat-'+i,text:'Founder directive'});
    await mail('mail-'+i);
  }
  const turns = [];
  for (let i=0;i<8;i++) {
    await pulse(ctx=>{
      turns.push(ctx.kind);
      assert.ok(!('pollOrder' in ctx.agenda));
      if (ctx.kind !== 'pulse') t.mock.timers.tick(37000);
      return pass();
    });
    // The first round reproduces a slow delivery. In the second even the
    // timer's own reminder is overdue before the next poll starts.
    t.mock.timers.tick(i<4 ? 1000 : 31000);
  }
  assert.deepEqual(turns,['mail','pulse','message','pulse','mail','pulse','message','pulse']);
});

test('a replacement recognizes an interrupted first mail decision before any tool was staged',async t=>{
  const {mail,pulse} = fixture(t);
  await mail('start');
  const stop = new AbortController();
  let turnId;
  await assert.rejects(pulse(ctx=>{
    assert.equal(ctx.kind,'mail');
    assert.equal(ctx.resuming,false);
    turnId=ctx.turnId;
    stop.abort();
    throw new Error('Worker stopped');
  },{signal:stop.signal}),/Worker stopped/);
  t.mock.timers.tick(301000);
  await pulse(ctx=>{
    assert.equal(ctx.kind,'mail');
    assert.equal(ctx.turnId,turnId);
    assert.equal(ctx.resuming,true);
    return pass();
  },{workerId:'replacement'});
});

for (const channel of ['chat','mail']) {
  test('deferring unrelated '+channel+' keeps an earlier personal reminder',async t=>{
    const {command,owner,pulse,mail}=fixture(t);
    const due=Date.now()+60_000;
    await pulse(()=>({op:'agenda.save',input:{focus:'Review',tasks:['Check draft'],goals:[],
      decision:'Review the draft',reason:'Scheduled deadline',nextWakeAt:due}}));
    if(channel==='chat') {
      const {conversation}=await owner('conversations.dm',{peerId:'ceo'});
      await owner('messages.post',{conversationId:conversation.id,text:'A different request',requestId:'other'});
    } else await mail('other');
    const fail=()=>{throw Error('Provider unavailable');};
    for (let i=0;i<2;i++) {
      await assert.rejects(pulse(fail),/Provider unavailable/);
      t.mock.timers.tick(10_000);
    }
    assert.equal(await pulse(fail),'deferred');
    assert.equal((await command('agenda.get',{})).agenda.nextWakeAt,due);
    t.mock.timers.tick(41_000);
    assert.equal(await pulse(ctx=>{
      assert.equal(ctx.kind,'pulse');
      assert.equal(ctx.agenda.tasks[0],'Check draft');
      return pass();
    }),'worked');
  });
}

test('verified founder mail can prompt a new clarification in the original DM once',async t=>{
  const {pulse,owner,command,records,store,mail}=fixture(t);
  await pulse(()=>ask('What should I build?'));
  const wait=async()=>(await command('agenda.get',{})).agenda.waitingForDirection;
  const first=await wait();
  const question='Should it be public?';
  await mail('unrelated');
  await pulse(()=>ask(question));
  assert.deepEqual(await wait(),first);
  const incoming=createCompanyMail({records,store,domain:'company.invalid'});
  await incoming.receive({employeeId:'ceo',to:'mara@company.invalid',from:'owner@example.net',
    subject:'Decision',text:'Build a tracker.',rfcMessageId:'<one@example.net>',providerId:'answer',trustedOwner:true});
  await pulse(ctx=>{assert.equal(ctx.trustedOwner,true);return ask(question);});
  const second=await wait();
  assert.notEqual(second.messageId,first.messageId);
  assert.equal(second.conversationId,first.conversationId);
  t.mock.timers.tick(121000);
  await pulse(()=>ask(question));
  assert.deepEqual((await owner('messages.list',{conversationId:first.conversationId})).messages.map(m=>m.text),
    ['What should I build?',question]);
});

test('a manager can answer by internal email and receive the follow-up in chat',async t=>{
  const {service,engineer,command}=fixture(t);
  const execute=(op,input)=>service.execute(engineer.id,op,input);
  const pulse=decide=>runCompanyPulse({actor:engineer,mode:'local',execute,decide});
  await pulse(()=>ask('What do we ship first?'));
  const {conversationId}=(await execute('agenda.get',{})).agenda.waitingForDirection;
  await command('mail.send',{requestId:'answer',to:'lee@company.invalid',subject:'Priorities',text:'The issue board.'});
  await pulse(ctx=>{assert.equal(ctx.message.senderId,'ceo');return ask('Who is the reviewer?');});
  const {messages}=await command('messages.list',{conversationId});
  assert.deepEqual(messages.map(m=>m.text),['What do we ship first?','Who is the reviewer?']);
});

for(const broken of ['mail','chat']) test('a failed '+broken+' read leaves the healthy inbox and due reminders usable',async t=>{
  const {owner,pulse,records,mail}=fixture(t);
  const {conversation}=await owner('conversations.dm',{peerId:'ceo'});
  const send=requestId=>owner('messages.post',{conversationId:conversation.id,text:'Review?',requestId});
  // Last inbound determines the next preferred channel.
  if (broken==='mail') await send('first'); else await mail('first');
  await pulse(pass);
  const scope=await send('second');
  await mail('second');
  const original=records.list;
  records.list=async(pk,opts)=>{
    if (broken==='mail'?pk==='mail-inbox#ceo':pk.startsWith('QUEUE#')) throw new Error('Isolated storage error');
    return original(pk,opts);
  };
  const seen=[];
  const decide=ctx=>{seen.push(ctx.kind);return pass();};
  await pulse(decide);
  t.mock.timers.tick(905000);
  await pulse(decide);
  t.mock.timers.tick(905000);
  await pulse(decide);
  assert.deepEqual(seen,[broken==='mail'?'message':'mail','pulse','pulse']);
  assert.ok((await owner('activity.timeline',{status:'failed'})).events.some(row=>row.kind==='inbox.unavailable'));
  records.list=original;
  await pulse(decide);
  assert.equal(seen.at(-1),broken==='mail'?'mail':'message');
  assert.equal((await owner('messages.status',{conversationId:conversation.id,messageId:scope.message.id})).deliveries[0].status,'done');
});

test('recover the same claimed DM after losing its transaction response',async t=>{
  const {records,pulse,owner}=fixture(t);
  const {conversation}=await owner('conversations.dm',{peerId:'ceo'});
  const {message}=await owner('messages.post',{conversationId:conversation.id,text:'Deliver once',requestId:'msg'});
  const transact=records.transact;
  let lost=false;
  records.transact=async changes=>{
    const ok=await transact(changes);
    if(ok && !lost && changes.some(change=>change.value?.token)){
      lost=true;
      throw new Error('Lost response');
    }
    return ok;
  };
  let count=0;
  await pulse(ctx=>{assert.equal(ctx.message.id,message.id);count++;return pass();});
  assert.equal(lost,true);
  assert.equal(count,1);
  assert.equal((await owner('messages.status',{conversationId:conversation.id,messageId:message.id})).deliveries[0].attempts,1);
});
