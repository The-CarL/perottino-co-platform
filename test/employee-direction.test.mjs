import assert from 'node:assert/strict';
import test from 'node:test';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {runCompanyPulse} from '../src/company-worker.mjs';
import {personalInbox} from '../src/resident.mjs';

function setup(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,1,1)});
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const staff=['ceo','eng','peer'].map(id=>({id,name:id,handle:id,role:id,desiredState:'active',...(id!=='ceo' && {managerId:'ceo'})}));
  const store={employee:id=>staff.find(person=>person.id===id),listEmployees:()=>staff};
  const company=createCompanyService({records,store});
  const run=(op,input)=>company.execute('eng',op,input);
  const send=async(sender,text,peerId='eng')=>{
    t.mock.timers.tick(50);
    const {conversation}=await company.execute(sender,'conversations.dm',{peerId});
    const {message}=await company.execute(sender,'messages.post',{conversationId:conversation.id,requestId:'chat-'+Date.now(),text});
    return {messageId:message.id,conversationId:conversation.id};
  };
  const receipt=async(ref,actor='owner')=>(await company.execute(actor,'messages.status',ref)).deliveries[0];
  let turn;
  const inbox=personalInbox(run,()=>turn,t.signal);
  const pulse=async callback=>{
    let failure;
    const result=await runCompanyPulse({actor:staff[1],execute:run,mode:'bedrock',signal:t.signal,
      maintenanceWait:(ms,s)=>new Promise(resolve=>s.addEventListener('abort',resolve,{once:true})),
      nativeWorkspace:true,workspace:{path:'/tmp/eng',bindCompanyTools(){return async()=>{};}},
      onInbox:value=>{turn=value?.turnId;},employeeSession:{async run(ctx,signal,_,{tool,input}) {
        try { await callback(JSON.parse(input),tool); } catch(error) { failure=error;throw error; }
      }}});
    if (failure) throw failure;
    assert.equal(result,'worked');
  };
  return {records,send,receipt,pulse,run,inbox,company};
}

test('the parent can read a changed request during work. The preview, reply and eventual delivery are separate',async t=>{
  const {records,send,receipt,pulse,run,inbox}=setup(t);
  await send('owner','Prepare the release.');
  let first,change,preview,processed;
  await pulse(async({turnId},tool)=>{
    preview=turnId;
    const foreign=await send('ceo','Unrelated','peer');
    for(let i=0;i<33;i++) {
      const ref=await send('peer','Pending '+i);
      first??=ref;
    }
    change=await send('ceo','Hold publication until review.');
    assert.ok((await run('worker.presented',{turnId,action:'detect',messageId:change.messageId})).recorded);
    assert.ok((await receipt(change)).detectedAt);
    const pending=await inbox('list',[]);
    assert.ok(pending.messages.some(m=>m.messageId===change.messageId && m.urgent));
    assert.equal((await receipt(change)).presentedAt,undefined);
    assert.deepEqual(await run('worker.presented',{turnId,action:'read',messageId:foreign.messageId}),{recorded:false});
    const read=()=>inbox('read',[change.messageId]);
    assert.equal((await read()).text,'Hold publication until review.');
    const seen=await receipt(change);
    assert.equal(seen.status,'queued');
    assert.equal(seen.previewTurnId,preview);
    assert.ok(seen.presentedAt);
    t.mock.timers.tick(500);
    await read();
    assert.equal((await receipt(change)).presentedAt,seen.presentedAt);
    assert.equal((await receipt(change,'ceo')).presentedAt,undefined);
    const ack=await tool('dm.send',{peerId:'ceo',replyTo:change.messageId,text:'Holding publication for your review.'});
    assert.ok(ack.messageId);
  });
  await assert.rejects(run('worker.presented',{turnId:preview,action:'read',messageId:change.messageId}),e=>e.status===409);
  await pulse(async({turnId,message,linkedReplies})=>{
    assert.equal(linkedReplies.length,1);
    assert.equal(linkedReplies[0].kind,'message.posted');
    processed=turnId;
    assert.equal(message.id,change.messageId);
  });
  const outcome=await receipt(change);
  assert.equal(outcome.status,'done');
  assert.equal(outcome.turnId,processed);
  assert.notEqual(outcome.turnId,outcome.previewTurnId);
  const events=(await records.list('company-events',{limit:200})).items;
  assert.equal(events.filter(e=>e.kind==='inbox.presented' && e.action==='read' && e.messageId===change.messageId).length,1);
  assert.ok(!JSON.stringify(events).includes('Hold publication'));
  await send('owner','An additional question.');
  await pulse(async({message,newerDirection})=>{
    assert.equal(message.id,first.messageId,'return to oldest after skipping the backlog once');
    assert.equal(newerDirection.messageId,change.messageId);
    assert.equal(newerDirection.text,undefined);
  });
});

test('a manager letter remains visible over backlog, without granting owner status to an internal sender',async t=>{
  const {company,run}=setup(t);
  for(let i=0;i<20;i++) {
    t.mock.timers.tick(50);
    await company.execute(i===19?'ceo':'peer','mail.send',{requestId:'test-'+i,to:'eng@company.invalid',subject:'News',text:'Mail '+i});
  }
  const {messages}=await run('worker.peek',{channels:['mail']});
  assert.equal(messages.length,10);
  assert.ok(messages.some(m=>m.senderId==='ceo' && m.urgent));
  const {mail:{delivery}}=await run('worker.pulse',{workerId:'worker',channels:['mail'],prioritizeDirection:true});
  assert.equal(delivery.text,'Mail 19');
  assert.ok(!delivery.trustedOwner);
});
