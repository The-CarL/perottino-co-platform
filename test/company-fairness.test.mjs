import assert from 'node:assert/strict';
import test from 'node:test';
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
  return {command,owner,pulse,mail};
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
