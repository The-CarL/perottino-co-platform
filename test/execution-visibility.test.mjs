import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { activityTimeline, recordNativeActivity } from '../src/company-activity.mjs';
import { eventRows, withEmployeeTurn } from '../src/company-events.mjs';
import { modelUsageReport, recordModelUsage } from '../src/company-usage.mjs';
import { commandName, shellDetail } from '../src/command-observation.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { helperRef } from '../src/turn-meter.mjs';

const actor='engineer',run={id:'ceo'},turnId='a'.repeat(64),at=Date.parse('2026-12-19T00:03:00Z');
function fixture(t) {
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  return {records,inspect:(input,actor='owner')=>activityTimeline({actor,input,records,getRun:()=>run})};
}

test('a worker replacement retains safe task generations, message and reply links, and owner audit',async t=>{
  const {records,inspect}=fixture(t);
  const messageId='m-'+'b'.repeat(40), other='m-'+'c'.repeat(40);
  const append=(kind,attrs,when)=>records.transact(eventRows(kind,attrs,randomUUID(),when));
  await append('message.posted',{messageId,actor:'owner',text:'synthetic-secret'},at);
  await withEmployeeTurn(actor,turnId,()=>append('inbox.presented',{messageId,actor,action:'list'},at+10),1);
  await withEmployeeTurn(actor,turnId,()=>append('message.posted',{actor,messageId:other,replyTo:messageId},at+20),2);
  await append('message.posted',{actor,messageId:'m-'+'d'.repeat(40)},at+30);
  await assert.rejects(inspect({messageId},actor),{status:403});
  await assert.rejects(inspect({messageId:'synthetic-secret'}),{status:400});
  const first=await inspect({messageId,limit:1});
  assert.equal(first.events[0].taskGeneration,2);
  assert.equal(first.events[0].replyTo,messageId);
  await assert.rejects(inspect({messageId:other,after:first.next}),{status:400});
  const second=await inspect({messageId,after:first.next});
  assert.deepEqual(second.events.map(e=>e.kind),['inbox.presented','message.posted']);
  assert.equal(second.events[0].taskGeneration,1);
  assert.equal((await inspect({turnId,messageId})).events.length,2);
  assert.equal((await inspect({kind:'admin.execution_read'})).events.length,2);
  assert.doesNotMatch(JSON.stringify([first,second]),/synthetic-secret/);
});

test('broker allows only bounded options and directory categories, withholding paths and command output',async t=>{
  const {records,inspect}=fixture(t);
  const raw='git push --force-with-lease origin synthetic-secret';
  const name=commandName(raw),detail=shellDetail(raw,name);
  assert.deepEqual(detail,{options:['--force-with-lease'],omitted:true,directory:'workspace'});
  assert.equal(shellDetail('cd /synthetic-secret && git push','git push').directory,'changed');
  const input={turnId,itemId:'a'.repeat(64),kind:'native.shell',commandName:name,status:'succeeded',shellDetail:detail};
  await withEmployeeTurn(actor,turnId,()=>recordNativeActivity({actor,input,records}),5);
  const page=await inspect({turnId});
  assert.deepEqual(page.events[0].shellDetail,detail);
  assert.equal(page.events[0].taskGeneration,5);
  assert.doesNotMatch(JSON.stringify(page),/synthetic-secret|origin/);
  for (const extra of [{directory:'/synthetic-secret'},{options:['--secret']},{output:'synthetic-secret'}])
    await assert.rejects(recordNativeActivity({actor,records,input:{...input,shellDetail:{...detail,...extra}}}),{status:400});
});

test('owner turn costs reconcile with daily totals across duplicate helper receipts and retain missing costs',async t=>{
  const {records,inspect}=fixture(t);
  const callId=randomUUID(), raw=randomUUID(), ref=helperRef(raw);
  const direct={callId,model:'us.openai.gpt-6.2-sol',trigger:'message',activity:'workspace',status:'succeeded',
    usageKind:'direct',inputTokens:10,cachedInputTokens:0,cacheWriteInputTokens:0,outputTokens:100};
  const child={...direct,callId:randomUUID(),parentCallId:callId,usageKind:'subagent',helperRef:ref,
    startedMs:at-250,finishedMs:at,inputTokens:3,outputTokens:4};
  const write=input=>withEmployeeTurn(actor,turnId,()=>recordModelUsage({actor,input,at,records,run}));
  await write(child);
  await write(child);
  assert.equal((await inspect({turnId})).usage.partial,true);
  await write(direct);
  const {usage}=await inspect({turnId});
  assert.equal(usage.calls.length,2);
  assert.equal(new Set(usage.calls.map(c=>c.decisionRef)).size,1);
  assert.equal(usage.partial,false);
  assert.equal(usage.calls.find(c=>c.helperRef===ref).startedMs,at-250);
  assert.equal(usage.totals.totalTokens,117);
  const report=await modelUsageReport({records,run,input:{},period:{Start:'2026-12-19',End:'2026-12-20'}});
  assert.equal(usage.totals.estimatedUsd,report.totals.estimatedUsd);
  assert.ok(usage.totals.estimatedUsd>0);
  assert.ok(![raw,callId].some(id=>JSON.stringify(usage).includes(id)));
  await assert.rejects(write({...child,helperRef:raw}),{status:400});
  await write({...direct,callId:randomUUID(),inputTokens:undefined,cachedInputTokens:undefined,
    cacheWriteInputTokens:undefined,outputTokens:undefined,status:'failed'});
  const partial=(await inspect({turnId})).usage;
  assert.equal(partial.partial,true);
  assert.equal(partial.totals.missingUsageCalls,1);
  assert.equal(partial.totals.estimatedUsd,usage.totals.estimatedUsd);
  assert.equal((await inspect({turnId:'f'.repeat(64)})).usage,null);
});
