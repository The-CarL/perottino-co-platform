import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createCompanyService } from '../src/company-service.mjs';
import { companySdkDecision } from '../src/company-decisions.mjs';
import { capabilitiesFor, useCapability } from '../src/company-capabilities.mjs';
import { createCompanyCosts } from '../src/company-costs.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { publishModelUsage } from '../src/model-usage.mjs';

const model='us.openai.gpt-6.2-sol';
const projectId='p-'+'a'.repeat(32);
const otherProject='p-'+'b'.repeat(32);
const call=(extra={})=>({callId:randomUUID(),model,status:'succeeded',activity:'workspace',trigger:'message',
  inputTokens:1_000_000,cachedInputTokens:500_000,cacheWriteInputTokens:150_000,
  outputTokens:100_000,reasoningOutputTokens:20_000,...extra});
function fixture(t) {
  const records = makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const people = ['ceo','finance','dev'].map(id=>({id,name:id,handle:id,desiredState:'active',role:id==='finance'?'CFO':'Team member'}));
  const store = {employee:id=>people.find(p=>p.id===id),listEmployees:()=>people};
  let queried = false;
  const service = createCompanyService({records,store,adapters:{costReport:()=>{queried=true;}}});
  t.after(()=>assert.equal(queried,false));
  return {records,store,run:(actor,op,args)=>service.execute(actor,op,args)};
}

test('resident SDK usage reaches the owner via the broker and never requires a reader grant to write',async t=>{
  const {run,store}=fixture(t);
  const {conversation}=await run('owner','conversations.dm',{peerId:'ceo'});
  await run('owner','messages.post',{conversationId:conversation.id,text:'Private message',requestId:randomUUID()});
  class FakeCodex {
    startThread() {
      return {run:async()=>({finalResponse:JSON.stringify({decision:{op:'reply',input:{text:'Private result'}}}),
        usage:{input_tokens:100,output_tokens:15,cached_input_tokens:65,cache_write_input_tokens:11,reasoning_output_tokens:3}})};
    }
  }
  await runCompanyPulse({actor:store.employee('ceo'),mode:'local',execute:(op,input)=>run('ceo',op,input),
    decide:(ctx,signal,options)=>companySdkDecision(ctx,signal,{...options,CodexImplementation:FakeCodex})});
  const {report}=await run('owner','cost.usage',{groupBy:'activity'});
  assert.equal(report.rows[0].key,'chat');
  assert.equal(report.totals.calls,1);
  assert.equal(report.totals.inputTokens,100);
  assert.equal(report.totals.cachedInputTokens,65);
  assert.equal(report.totals.cacheWriteInputTokens,11);
  assert.equal(report.totals.reasoningOutputTokens,3);
  assert.equal(report.totals.outputTokens,15);
  assert.doesNotMatch(JSON.stringify(report),/Private|callId/);
});

test('broker gates usage separately from worker-only recording and excludes invalid or private metadata',async t=>{
  const {run,store}=fixture(t);
  const input=call();
  await assert.rejects(run('owner','cost.record',input),{status:403});
  for (const bad of [{actor:'dev'},{employeeId:'dev'},{model:'private'},{trigger:'user text'},{activity:'command string'},
    {reasoningEffort:'raw context'},{inferenceActivity:'raw context'},
    {cachedInputTokens:1_000_001},{cacheWriteInputTokens:-1},{reasoningOutputTokens:100_001},
    {inputTokens:1.2},{outputTokens:-3},{projectId:'private'},{callId:'fake'},{comment:'private'}])
    await assert.rejects(run('dev','cost.record',{...input,...bad}),{status:400});
  await run('dev','cost.record',input);
  await assert.rejects(run('finance','cost.usage'),{status:403});
  await run('owner','cost.access.set',{employeeId:'finance',allowed:true,requestId:'grant'});
  const ctx={kind:'message',agent:store.employee('finance'),canReadAwsCosts:true};
  assert.ok(capabilitiesFor(ctx).includes('cost.usage'));
  assert.ok(!capabilitiesFor(ctx).includes('cost.record'));
  assert.ok(!capabilitiesFor({...ctx,kind:'mail',trustedOwner:false}).includes('cost.usage'));
  assert.ok(!capabilitiesFor({...ctx,canReadAwsCosts:false}).includes('cost.usage'));
  const {report}=await useCapability('cost.usage',{groupBy:'employee'},{execute:(op,args)=>run('finance',op,args)});
  assert.equal(report.rows[0].key,'dev');
  assert.equal(report.totals.calls,1);
  for (const bad of [{groupBy:'secret'},{after:'private'},{rateCard:{}},{start:'2026-02-31'},{account:'another'}])
    await assert.rejects(run('finance','cost.usage',bad),{status:400});
  store.employee('finance').desiredState='paused';
  await assert.rejects(run('finance','cost.usage'),{status:403});
  store.employee('finance').desiredState='active';
  await run('owner','cost.access.set',{employeeId:'finance',allowed:false,requestId:'revoke'});
  await assert.rejects(run('finance','cost.usage'),{status:403});
});

test('raw counts, partial coverage and provisional estimates distinguish missing data, zero, cache and reasoning',async t=>{
  const {run,records}=fixture(t);
  assert.equal((await run('owner','cost.usage')).report.totals.estimatedUsd,null);
  await records.transact([{pk:'projects:catalog',sk:projectId,expect:null,value:{id:projectId,runId:'ceo'}},
    {pk:'projects:catalog',sk:otherProject,expect:null,value:{id:otherProject,runId:'previous'}}]);
  const input=call({projectId});
  await Promise.all([run('dev','cost.record',input),run('dev','cost.record',input)]);
  await assert.rejects(run('dev','cost.record',{...input,outputTokens:180_000}),{status:409});
  let {report}=await run('owner','cost.usage',{groupBy:'project'});
  assert.equal(report.totals.calls,1);
  assert.equal(report.totals.estimatedUsd,2.255);
  assert.equal(report.rateCard.provisional,true);
  assert.equal(report.rows[0].key,projectId);
  const unpriced='us.openai.gpt-6-astra';
  await run('dev','cost.record',call({projectId:otherProject,model:unpriced}));
  await run('dev','cost.record',{model,callId:randomUUID(),status:'failed',activity:'other',trigger:'pulse'});
  await run('ceo','cost.record',{model,callId:randomUUID(),status:'succeeded',activity:'standby',trigger:'pulse',
    inputTokens:1_000_000,outputTokens:0});
  report=(await run('owner','cost.usage',{groupBy:'model'})).report;
  const unpricedRow=report.rows.find(row=>row.key===unpriced);
  assert.equal(unpricedRow.estimatedUsd,null);
  assert.equal(unpricedRow.cachedInputTokens,500_000);
  assert.equal(report.totals.estimatedUsd,4.455);
  assert.equal(report.totals.unallocatedCalls,3);
  assert.equal(report.totals.failedCalls,1);
  assert.equal(report.totals.missingUsageCalls,1);
  assert.equal(report.totals.missingCacheCalls,1);
  assert.equal(report.totals.pricedCalls,2);
  assert.equal(report.totals.calls,4);
  const byTrigger=(await run('owner','cost.usage',{groupBy:'trigger'})).report;
  assert.equal(byTrigger.rows.find(row=>row.key==='pulse').cachedInputTokens,null);
  assert.equal(byTrigger.rows.find(row=>row.key==='pulse').outputTokens,0);
  assert.deepEqual(byTrigger.totals,report.totals);
  const byProject=(await run('owner','cost.usage',{groupBy:'project'})).report;
  assert.equal(byProject.rows.find(row=>row.key==='unallocated').calls,3);
  assert.equal(byProject.rows.length,2);
});

test('usage reports partition by CEO, page by group and honor the exclusive UTC date range',async t=>{
  const {records}=fixture(t);
  let chief='one',stamp=Date.parse('2026-01-31T23:59:59Z');
  const costs=createCompanyCosts({records,now:()=>stamp,getRun:async()=>({id:chief})});
  const read=async args=>(await costs.execute('owner','cost.usage',args)).report;
  const first=call();
  await costs.execute('user0','cost.record',first);
  stamp+=2000;
  await costs.execute('user0','cost.record',first);
  for (let i=0;i<15;i++) await costs.execute('user'+i,'cost.record',call());
  const january=await read({start:'2026-01-31',end:'2026-02-01'});
  assert.equal(january.totals.calls,1);
  const report=await read();
  assert.equal(report.totals.calls,15);
  assert.equal(report.groupCount,15);
  assert.equal(report.rows.length,12);
  const next=await read({after:report.nextAfter});
  assert.equal(next.rows.length,3);
  assert.deepEqual(next.totals,report.totals);
  assert.equal(new Set([...report.rows,...next.rows].map(row=>row.key)).size,15);
  await assert.rejects(read({after:report.nextAfter,groupBy:'activity'}),{status:400});
  chief='two';
  await assert.rejects(read({after:report.nextAfter}),{status:400});
  assert.equal((await read()).totals.calls,0);
});

test('provider and format failures preserve original errors and any token counts even with a failed reporting callback',async()=>{
  const results=[];
  const decide=fn=>companySdkDecision({kind:'message',agent:{id:'dev'},allowed:['reply'],steps:[]},AbortSignal.timeout(1000),{
    onModelUsage:async row=>{results.push(row);throw new Error('Recording offline');},
    CodexImplementation:class { startThread(){return {run:fn};} },
  });
  await assert.rejects(decide(async()=>{throw new Error('Original provider failure');}),/Original provider failure/);
  await assert.rejects(decide(async()=>({finalResponse:'private invalid JSON',usage:{input_tokens:14,output_tokens:7}})),SyntaxError);
  const reply={op:'reply',input:{text:'Private response'}};
  assert.deepEqual(await decide(async()=>({finalResponse:JSON.stringify({decision:reply})})),reply);
  assert.deepEqual(results.map(r=>r.status),['failed','failed','succeeded']);
  assert.equal(results[0].inputTokens,undefined);
  assert.equal(results[1].inputTokens,14);
  assert.doesNotMatch(JSON.stringify(results),/private/i);
});

test('workspace attribution uses explicit, unambiguous project references only',async()=>{
  const results=[];
  for (const steps of [[],[{result:{project:{id:projectId}}}],[{input:{projectId}},{input:{projectId:otherProject}}]]) {
    await publishModelUsage(input=>results.push(input),{model,context:{steps,kind:'pulse',message:{text:projectId}},
      result:{items:[{type:'command_execution',command:'sensitive shell input'}]},decision:{op:'pass'}});
  }
  assert.deepEqual(results.map(row=>row.projectId),[undefined,projectId,undefined]);
  assert.ok(results.every(row=>row.activity==='workspace'));
  assert.doesNotMatch(JSON.stringify(results),/sensitive/);
});

test('model, requested reasoning effort, planned activity and observed activity are separate usage dimensions',async t=>{
  const {run}=fixture(t);
  const rows=[];
  await publishModelUsage(input=>rows.push(input),{model,reasoningEffort:'xhigh',inferenceActivity:'review',
    context:{kind:'pulse',steps:[]},result:{items:[{type:'command_execution'}],usage:{input_tokens:250,output_tokens:30}},
    decision:{op:'agenda.save'}});
  const [row]=rows;
  assert.equal(row.reasoningEffort,'xhigh');
  assert.equal(row.inferenceActivity,'review');
  assert.equal(row.activity,'workspace');
  const record=event=>run('dev','cost.record',event);
  await record(row);
  await record(row);
  await assert.rejects(record({...row,reasoningEffort:'medium'}),{status:409});
  await assert.rejects(record({...row,inferenceActivity:'strategy'}),{status:409});
  await record(call()); // prior format, no inference route or effort reported
  await record(call({reasoningEffort:'high',inferenceActivity:'strategy'}));
  const report=async groupBy=>(await run('owner','cost.usage',{groupBy})).report;
  const grouped=await report('reasoningEffort');
  assert.deepEqual(grouped.rows.map(r=>r.key),['high','unknown','xhigh']);
  assert.equal(grouped.rows[2].inputTokens,250);
  assert.deepEqual((await report('inferenceActivity')).rows.map(r=>r.key),['review','strategy','unknown']);
  assert.equal((await report('activity')).rows[0].calls,3);
  assert.equal((await report('model')).rows[0].calls,3);
});
