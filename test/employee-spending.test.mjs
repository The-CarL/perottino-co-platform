import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {localBlobs} from '../src/company-files.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {runCompanyPulse} from '../src/company-worker.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {createStore} from '../src/store.mjs';

// Exercise real hiring, inboxes and reply routing with scripted decisions.
// No model, card, merchant or checkout participates in this test.
for (const channel of ['DM','internal email']) test('scripted spending via '+channel+' uses one finance hire and direct decisions',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'employee-spending-'));
  const store=createStore(dir);
  const records=makeSqliteRecords({filename:join(dir,'company.sqlite')});
  t.after(()=>{records.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const {execute}=createCompanyService({store,records,adapters:{blobs:localBlobs(join(dir,'files'))},control(actor,op,input,permit){
    assert.equal(op,'employee.hire');
    return {employee:store.hireCompanyEmployee(actor,1,input,permit)};
  }});
  async function turn(id,sender,text,act) {
    const status=await runCompanyPulse({
      actor:store.employee(id),execute:(op,input)=>execute(id,op,input),signal:t.signal,mode:'bedrock',
      nativeWorkspace:true,workspace:{path:join(dir,id),bindCompanyTools(){return async()=>{};}},
      decide:()=>assert.fail('Unexpected legacy decision'),
      employeeSession:{async run(ctx,signal,impl,{input,tool}){
        const {message}=JSON.parse(input);
        assert.equal(message.senderId,sender);
        assert.equal(message.text,text);
        await act?.(tool,message);
      }},
    });
    assert.equal(status,'worked');
  }

  const brief='Prepare a print proof for the launch.';
  const {employee:{id:buyer}}=await execute('ceo','employee.hire',{role:'Designer',assignment:brief,requestId:'design'});
  const request='One proof from Sample Press for USD 8 including tax. Please approve.';
  const mandate='Own purchase reviews as CFO. Verify costs and purpose, reply directly and organize shared receipts.';
  let finance,appointment;
  await turn(buyer,'ceo',brief,async tool=>{
    const {employees}=await tool('directory.list');
    assert.deepEqual(employees.map(p=>p.id).sort(),['ceo',buyer].sort());
    await tool('dm.send',{peerId:employees.find(p=>p.isCeo).id,text:request});
  });
  await turn('ceo',buyer,request,async tool=>{
    const {employee}=await tool('employee.hire',{role:'Finance lead',assignment:mandate});
    finance=employee.id;
    appointment='I appointed '+finance+' to review purchases. Contact them directly.';
    await tool('reply',{text:appointment});
  });
  await turn(finance,'ceo',mandate);
  let threadId;
  async function ask(tool,text) {
    if (channel==='DM') return tool('dm.send',{peerId:finance,text});
    const {employees}=await tool('directory.list');
    const {handle}=employees.find(p=>p.id===finance);
    const {domain}=await tool('mail.list');
    const sent=await tool('mail.send',{to:handle+'@'+domain,subject:'Print proof',text});
    assert.ok(sent.threadId,sent.error);
    threadId=sent.threadId;
  }
  const respond=text=>(tool,message)=>channel==='DM' ? tool('reply',{text})
    : tool('mail.reply',{threadId:message.threadId,messageId:message.messageId,text});
  await turn(buyer,'ceo',appointment,tool=>ask(tool,request));
  const approval='Approved once for one proof from Sample Press up to USD 8.';
  const receipt='Sample Press receipt PROOF-A\n2026-12-30\nOne print proof\nPaid USD 8';
  const path='projects/launch/receipts/proof-a.txt';
  const outcome='Sample Press, 2026-12-30, paid USD 8. Receipt: '+path+' version 1';
  const index='finance/2026-12/receipts.md';
  await turn(finance,buyer,request,respond(approval));
  await turn(buyer,finance,approval,async (tool,message)=>{
    const {file}=await tool('files.write',{path,text:receipt,expectedVersion:0});
    await respond('Sample Press, 2026-12-30, paid USD 8. Receipt: '+file.path+' version '+file.version)(tool,message);
  });
  // A later edit must not change the evidence that finance opens.
  await execute(buyer,'files.write',{path,text:'Later revision',expectedVersion:1,requestId:'revise'});
  await turn(finance,buyer,outcome,async (tool,message)=>{
    const [,shared,version]=message.text.match(/Receipt: (.+) version (\d+)$/);
    const {file}=await tool('files.read',{path:shared,version:Number(version)});
    assert.equal(file.text,receipt);
    await tool('files.write',{path:index,text:'PROOF-A | '+approval+' | '+message.text,expectedVersion:0});
  });
  const {file:ledger}=await execute('owner','files.read',{path:index});
  assert.equal(ledger.authorId,finance);
  assert.equal(ledger.text,'PROOF-A | '+approval+' | '+outcome);

  if (channel==='internal email') {
    const {messages}=await execute(buyer,'mail.get',{threadId});
    assert.deepEqual(messages.map(m=>m.text),[request,approval,outcome]);
    assert.ok(messages.every(m=>m.direction==='internal'));
  }
  const extra='One additional Sample Press proof for USD 8. Please approve.';
  const decline='Declined. Use the existing proof.';
  const {conversation:followUp}=await execute('owner','conversations.dm',{peerId:buyer});
  const nextBrief='Check a second proof.';
  await execute('owner','messages.post',{conversationId:followUp.id,text:nextBrief,requestId:'follow-up'});
  await turn(buyer,'owner',nextBrief,tool=>ask(tool,extra));
  await turn(finance,buyer,extra,respond(decline));
  await turn(buyer,finance,decline);
  assert.equal(store.listEmployees().length,3);
  assert.equal((await execute('owner','files.read',{path:index})).file.version,1);
  if (channel==='internal email') {
    const {messages}=await execute(buyer,'mail.get',{threadId});
    assert.deepEqual(messages.map(m=>m.text),[extra,decline]);
    return;
  }
  const {conversation}=await execute(buyer,'conversations.dm',{peerId:finance});
  const {messages}=await execute(buyer,'messages.list',{conversationId:conversation.id});
  assert.deepEqual(messages.map(m=>m.text),[request,approval,outcome,extra,decline]);
  for (const [reply,source] of [[1,0],[2,1],[4,3]]) assert.equal(messages[reply].replyTo,messages[source].id);
});
