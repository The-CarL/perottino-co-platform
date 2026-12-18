import assert from 'node:assert/strict';
import test from 'node:test';
import {createCompanyMail} from '../src/company-mail.mjs';
import {createLocalMailTransport} from '../src/company-mail-outbox.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {runCompanyPulse} from '../src/company-worker.mjs';
import {checkCompanyDecision,employeeToolHelp} from '../src/company-decisions.mjs';
import {replyAction} from '../src/employee-reply.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';

function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,1,1)});
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const staff=['ceo','lead','other'].map(id=>({id,name:id,handle:id,role:id,desiredState:'active'}));
  const store={employee:id=>staff.find(p=>p.id===id),listEmployees:()=>staff};
  const {execute}=createCompanyService({records,store,adapters:{mailTransport:r=>createLocalMailTransport({records:r})}});
  const pulse=(act,command=(op,input)=>execute('ceo',op,input))=>runCompanyPulse({
    actor:staff[0],execute:command,mode:'bedrock',signal:t.signal,nativeWorkspace:true,
    workspace:{path:'/tmp/ceo',bindCompanyTools(){return async()=>{};}},
    employeeSession:{run:(ctx,signal,sdk,{tool,input})=>act(tool,JSON.parse(input))},
  });
  return {records,store,execute,pulse};
}

test('native reply accepts only text and targets only a replyable delivery',()=>{
  assert.deepEqual(employeeToolHelp(['reply']).reply,{text:'string'});
  const text='Update';
  const decide=input=>checkCompanyDecision({op:'reply',input},{eventDriven:true});
  assert.deepEqual(decide({text}).input,{text});
  for (const extra of [{reason:'Done'},{directionResolved:true},{threadId:'other'},{peerId:'other'}])
    assert.throws(()=>decide({text,...extra}),/Invalid company decision/);
  const message={threadId:'thread',messageId:'anchor',canReply:true};
  assert.throws(()=>replyAction({kind:'pulse'},text),/No reply route/);
  assert.throws(()=>replyAction({kind:'mail',message,externalMail:true},text),/No reply route/);
  assert.throws(()=>replyAction({kind:'mail',trustedOwner:true,message:{...message,canReply:false}},text),/No reply route/);
  // The restricted/legacy decision protocol still closes through reply.
  const input={text,reason:'Done',directionResolved:true};
  assert.deepEqual(checkCompanyDecision({op:'reply',input}).input,input);
});

test('retrying a confirmed message without retired flags preserves the original receipt and distinct recipients',async t=>{
  const {execute,pulse}=fixture(t);
  const {conversation}=await execute('owner','conversations.dm',{peerId:'ceo'});
  await execute('owner','messages.post',{conversationId:conversation.id,text:'Share findings.',requestId:'start'});
  const group={title:'Findings',members:['lead','other'],text:'Ready for review.'};
  const direct={peerId:'lead',text:'I shared the findings.'};
  let initial,post,dm;
  await assert.rejects(pulse(async tool=>{
    initial=await tool('group.create',{...group,responders:[],informational:true});
    assert.ok(initial.conversationId);
    post=await tool('group.send',{conversationId:initial.conversationId,text:'See notes.',responders:[],informational:true});
    dm=await tool('dm.send',{...direct,informational:true});
    assert.ok(post.messageId && dm.messageId);
    throw Error('Interrupted after send');
  }),/Interrupted after send/);
  t.mock.timers.tick(61000);
  assert.equal(await pulse(async tool=>{
    assert.deepEqual(await tool('group.create',group),initial);
    const followup={conversationId:initial.conversationId,text:'See notes.'};
    assert.deepEqual(await tool('group.send',followup),post);
    assert.deepEqual(await tool('dm.send',direct),dm);
    const targeted=await tool('group.send',{...followup,responders:['other']});
    assert.ok(targeted.messageId && targeted.messageId!==post.messageId);
  }),'worked');
  const {messages}=await execute('ceo','messages.list',{conversationId:initial.conversationId});
  assert.deepEqual(messages.map(row=>row.responders),[[],[],['other']]);
});

for (const channel of ['dm','group']) for (const sender of ['owner','lead']) {
  test('native reply preserves the original '+channel+' from '+sender+' after losing a post receipt',async t=>{
    const {execute,pulse}=fixture(t);
    const {conversation}=channel==='dm'
      ? await execute(sender,'conversations.dm',{peerId:'ceo'})
      : await execute(sender,'conversations.group',{members:['ceo','other'],title:'Launch',requestId:'team'});
    const conversationId=conversation.id;
    const {message}=await execute(sender,'messages.post',{conversationId,text:'Build this.',responders:['ceo'],requestId:'start'});
    const update={text:'The build is ready for tests.'};
    const keys=[];
    const command=async(op,input)=>{
      const result=await execute('ceo',op,input);
      if (op==='messages.post') {
        keys.push(input.requestId);
        if (keys.length===1) throw Error('Lost post receipt');
      }
      return result;
    };
    await assert.rejects(pulse(tool=>tool('reply',update),command),/Lost post receipt/);
    t.mock.timers.tick(61_000);
    let response;
    assert.equal(await pulse(async(tool,event)=>{
      assert.ok(event.recovery);
      response=await tool('reply',update);
      assert.equal(response.messageId,event.confirmed[0].messageId);
      assert.equal(response.conversationId,conversationId);
      assert.ok((await tool('conversations.list')).conversations);
      await tool('pass');
    },command),'worked');
    assert.equal(keys.length,2);
    assert.equal(keys[0],keys[1]);
    const {messages}=await execute(sender,'messages.list',{conversationId});
    assert.equal(messages.length,2);
    assert.equal(messages[1].id,response.messageId);
    assert.equal(messages[1].text,update.text);
    assert.equal(messages[1].senderId,'ceo');
    assert.equal(messages[1].replyTo,message.id);
    assert.deepEqual(messages[1].responders,sender==='owner'?[]:[sender]);
    assert.equal((await execute('other','worker.peek',{})).messages.length,0);
  });
}

test('native founder reply stays on its thread and deduplicates an explicit mail.reply on recovery',async t=>{
  const {execute,pulse,records,store}=fixture(t);
  const mail=createCompanyMail({records,store});
  const parent='<brief@example.org>';
  const {threadId,messageId}=await mail.receive({employeeId:'ceo',from:'founder@example.org',
    to:'ceo@company.invalid',subject:'Launch',text:'Send a build update.',trustedOwner:true,
    providerId:'request-1',rfcMessageId:parent});
  const text='The build is ready for tests.';
  let sent;
  await assert.rejects(pulse(async tool=>{
    assert.ok((await tool('reply',{text,to:'unexpected@example.org'})).error);
    sent=await tool('reply',{text:text+'\n'});
    assert.equal(sent.threadId,threadId);
    assert.ok(sent.messageId);
    assert.ok((await tool('mail.list')).threads);
    throw Error('Interrupted after reply');
  }),/Interrupted after reply/);
  t.mock.timers.tick(61_000);
  assert.equal(await pulse(async tool=>{
    const replay=await tool('mail.reply',{threadId,messageId,text,attachments:[]});
    assert.equal(replay.messageId,sent.messageId);
    await tool('agenda.save',{state:'standby',focus:'Build',goals:[],tasks:[],
      decision:'Sent update',reason:'Requested update',reply:text});
  }),'worked');
  const {messages}=await execute('owner','mail.get',{threadId});
  assert.equal(messages.length,2);
  assert.equal(messages[1].from,'ceo@company.invalid');
  assert.equal(messages[1].to,'founder@example.org');
  assert.equal(messages[1].inReplyTo,parent);
  assert.equal(messages[1].text,text);
  assert.equal((await records.get('mail-messages',sent.messageId)).ownerReplyRoute,true);
  const captures=await records.list('mail-capture');
  assert.equal(captures.items.length,1);
  assert.deepEqual(captures.items[0].references,[parent]);
});

test('a reply to an employee email keeps the internal thread and alerts the sender once',async t=>{
  const {execute,pulse,records}=fixture(t);
  const {threadId,messageId}=await execute('lead','mail.send',{to:'ceo@company.invalid',
    subject:'Review',text:'Please review the changes.',requestId:'review'});
  const text='Review in progress.';
  assert.equal(await pulse(async tool=>{
    const sent=await tool('mail.reply',{threadId,messageId,text});
    assert.ok(sent.messageId);
    assert.equal((await tool('reply',{text})).messageId,sent.messageId);
    await tool('pass');
  }),'worked');
  const {messages}=await execute('lead','mail.get',{threadId});
  assert.equal(messages.length,2);
  assert.equal(messages[1].to,'lead@company.invalid');
  assert.equal(messages[1].direction,'internal');
  assert.equal(messages[1].inReplyTo,'<'+messageId+'@company.invalid>');
  assert.equal((await execute('lead','worker.peek',{})).unread.mail,1);
  assert.equal((await records.list('mail-capture')).items.length,0);
});

test('a different open question is reported while the parent can still choose another action',async t=>{
  const {execute,pulse}=fixture(t);
  const post=async(sender,text)=>{
    const {conversation}=await execute(sender,'conversations.dm',{peerId:'ceo'});
    await execute(sender,'messages.post',{conversationId:conversation.id,text,requestId:sender,responders:['ceo']});
  };
  await post('owner','Prepare the budget.');
  assert.equal(await pulse(async tool=>{
    assert.ok((await tool('ask.manager',{question:'Approve the first quote?'})).pending);
  }),'worked');
  const currentWait=async()=>(await execute('ceo','agenda.get',{})).agenda.waitingForDirection;
  const wait=await currentWait();
  assert.ok(wait?.messageId);
  await post('lead','What about tomorrow’s meeting?');
  assert.equal(await pulse(async tool=>{
    const result=await tool('ask.manager',{question:'Confirm Friday?'});
    assert.match(result.error,/different question is still open/);
    assert.ok((await tool('dm.send',{peerId:'lead',text:'Please pick a time.'})).messageId);
    assert.ok((await tool('pass')).pending);
  }),'worked');
  assert.deepEqual(await currentWait(),wait);
});
