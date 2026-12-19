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
  t.mock.method(Date,'now',()=>Date.parse('2026-12-17T12:00Z'));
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
    {usageKind:'other'},{usageKind:'direct',parentCallId:randomUUID()},{usageKind:'direct',partial:'false'},
    {usageKind:'subagent'},{usageKind:'subagent',parentCallId:'private'},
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
  assert.equal(report.totals.estimatedUsd,2.3375);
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
  assert.equal(report.totals.estimatedUsd,4.5375);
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
  const first=call({usageKind:'direct'});
  const helper=call({usageKind:'subagent',parentCallId:first.callId});
  await costs.execute('user0','cost.record',first);
  await costs.execute('user0','cost.record',helper);
  stamp+=2000;
  await costs.execute('user0','cost.record',first);
  await costs.execute('user0','cost.record',helper);
  for (let i=0;i<15;i++) await costs.execute('user'+i,'cost.record',call());
  const january=await read({start:'2026-01-31',end:'2026-02-01'});
  assert.equal(january.totals.calls,1);
  assert.equal(january.totals.subagentTurns,1);
  const report=await read();
  assert.equal(report.totals.calls,15);
  assert.equal(report.totals.subagentTurns,0);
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

test('non-OpenAI receipts retain separate direct and helper usage without applying an unrelated rate',async t=>{
  const {run}=fixture(t);
  const record=row=>run('dev','cost.record',row);
  const direct='amazon.nova-lite-v1:0',helper='global.anthropic.claude-sonnet-4-6';
  const parent={model:direct,callId:randomUUID(),usage:{input_tokens:12,output_tokens:6,reasoning_output_tokens:0}};
  const child={model:helper,callId:randomUUID(),reasoningEffort:'high',usage:{input_tokens:50,output_tokens:10,reasoning_output_tokens:0}};
  await publishModelUsage(record,{model:direct,context:{kind:'message'},succeeded:true,measured:{parent,children:[child]}});
  const read=async groupBy=>(await run('owner','cost.usage',{groupBy})).report;
  const {rows,totals}=await read('model');
  assert.deepEqual(rows.map(row=>row.key),[direct,helper]);
  assert.equal(totals.unpricedCalls,1);
  assert.equal(totals.unpricedSubagentTurns,1);
  assert.equal(totals.missingUsageCalls,0);
  assert.equal(totals.missingSubagentTurns,0);
  assert.equal(totals.totalTokens,78);
  assert.equal(totals.estimatedUsd,null);
  assert.equal(rows[0].directEstimatedUsd,null);
  assert.equal(rows[1].subagentEstimatedUsd,null);
  assert.equal(totals.reasoningOutputTokens,null);
  const effort=await read('reasoningEffort');
  assert.deepEqual(effort.rows.map(r=>[r.key,r.totalTokens]),[['high',60],['unknown',18]]);
  await record(call({usageKind:'direct'}));
  const mixed=(await read('model')).totals;
  assert.equal(mixed.estimatedUsd,2.3375);
  assert.equal(mixed.pricedCalls,1);
  assert.equal(mixed.unpricedCalls,1);
  assert.equal(mixed.unpricedSubagentTurns,1);
});

test('model pagination accepts a versioned Bedrock ID cursor and rejects malformed model labels',async t=>{
  const {run}=fixture(t);
  for(let i=0;i<14;i++) await run('dev','cost.record',call({model:'amazon.nova-lite-v1:'+i}));
  const read=async after=>(await run('owner','cost.usage',{groupBy:'model',after})).report;
  const first=await read(),last=await read(first.nextAfter);
  assert.equal(first.rows.length,12);
  assert.equal(last.rows.length,2);
  assert.equal(last.totals.unpricedCalls,14);
  assert.equal(last.totals.estimatedUsd,null);
  await assert.rejects(read(first.nextAfter.slice(0,65)+'private'),{status:400});
});

test('two employee decisions and two parallel helper turns record 440 tokens once under the employee',async t=>{
  const {run,records}=fixture(t);
  const record=input=>run('dev','cost.record',input);
  const parent=call({usageKind:'direct',inputTokens:60,outputTokens:15,cachedInputTokens:10,cacheWriteInputTokens:5,reasoningOutputTokens:3});
  const child=call({usageKind:'subagent',parentCallId:parent.callId,inputTokens:100,outputTokens:20,
    cachedInputTokens:30,cacheWriteInputTokens:10,reasoningOutputTokens:5});
  const sibling={...child,callId:randomUUID(),inputTokens:200,outputTokens:30,cachedInputTokens:40,cacheWriteInputTokens:15,reasoningOutputTokens:7};
  const next=call({usageKind:'direct',inputTokens:10,outputTokens:5,cachedInputTokens:0,cacheWriteInputTokens:0,reasoningOutputTokens:0});
  await Promise.all([record(child),record(sibling),record(child)]);
  await record(parent);
  await record(next);
  await record(parent);
  await assert.rejects(record({...child,parentCallId:next.callId}),{status:409});
  await assert.rejects(record({...next,partial:true}),{status:409});
  assert.equal((await records.get('billing:usage-receipts#ceo#dev',child.callId)).parentCallId,parent.callId);
  const {report}=await run('owner','cost.usage');
  assert.deepEqual(report.rows,[{key:'dev',...report.totals}]);
  assert.doesNotMatch(JSON.stringify(report),/callId|parentCallId/);
  const expected={calls:2,pricedCalls:2,subagentTurns:2,pricedSubagentTurns:2,missingSubagentTurns:0,
    legacyCalls:0,partialCalls:0,directTokens:90,subagentTokens:350,totalTokens:440,
    inputTokens:370,outputTokens:70,cachedInputTokens:80,cacheWriteInputTokens:30,reasoningOutputTokens:15,
    directEstimatedUsd:0.00035585,subagentEstimatedUsd:0.00107745,estimatedUsd:0.0014333};
  for (const [field,value] of Object.entries(expected)) assert.equal(report.totals[field],value,field);
});

test('helper-only model groups distinguish missing counts, zero usage and unpriced tokens',async t=>{
  const {run}=fixture(t);
  const record=input=>run('dev','cost.record',input);
  const parentCallId=randomUUID(),unpriced='us.openai.gpt-6-astra';
  const helper={usageKind:'subagent',parentCallId,model,status:'failed',activity:'workspace',trigger:'message'};
  const read=async()=> (await run('owner','cost.usage',{groupBy:'model'})).report;
  await record({...helper,callId:randomUUID()});
  const missing=(await read()).totals;
  assert.equal(missing.missingSubagentTurns,1);
  assert.equal(missing.missingUsageCalls,0);
  assert.equal(missing.failedCalls,0);
  assert.equal(missing.totalTokens,null);
  assert.equal(missing.subagentTokens,null);
  assert.equal(missing.estimatedUsd,null);
  await record({...helper,callId:randomUUID(),inputTokens:0,outputTokens:0});
  await record(call({...helper,model:unpriced}));
  const {rows,totals}=await read();
  const zero=rows.find(row=>row.key===model),other=rows.find(row=>row.key===unpriced);
  assert.equal(zero.subagentEstimatedUsd,0);
  assert.equal(zero.estimatedUsd,0);
  assert.equal(zero.totalTokens,0);
  assert.equal(zero.missingCacheCalls,1);
  assert.equal(zero.cachedInputTokens,null);
  assert.equal(other.estimatedUsd,null);
  assert.equal(other.subagentTokens,1_100_000);
  assert.equal(other.inputTokens,1_000_000);
  assert.equal(other.cachedInputTokens,500_000);
  assert.equal(totals.calls,0);
  assert.equal(totals.subagentTurns,3);
  assert.equal(totals.pricedSubagentTurns,1);
  assert.equal(totals.directEstimatedUsd,null);
  assert.equal(totals.directTokens,null);
  assert.equal(totals.totalTokens,1_100_000);
  await record(call({usageKind:'direct',partial:true,callId:parentCallId,model:unpriced}));
  await record(call({...helper,status:'succeeded'}));
  const mixed=(await read()).totals;
  assert.equal(mixed.partialCalls,1);
  assert.equal(mixed.directEstimatedUsd,null);
  assert.equal(mixed.subagentEstimatedUsd,2.3375);
  assert.equal(mixed.estimatedUsd,2.3375);
  assert.equal(mixed.totalTokens,3_300_000);
});

test('pre-upgrade receipts replay unchanged and legacy counters retain unknown helper coverage',async t=>{
  const {records}=fixture(t);
  const costs=createCompanyCosts({records,now:()=>Date.parse('2026-01-15T12:00Z'),getRun:async()=>({id:'ceo'})});
  const old=call();
  // Receipt and counters in the format written before subagent tracking.
  await records.transact([
    {pk:'billing:usage-receipts#ceo#dev',sk:old.callId,expect:null,
      value:{signature:'a6b39338bd0f3b901929d814fcbe535cfa26286b32b6b95b29aca8cab56bf939'}},
    {pk:'billing:usage#ceo',sk:'2026-01-15#f7083bbc1b2cb1c716638c8d1a50099ac3a4a11bc51115cdacbae5ce53009d8f',expect:null,
      value:{employee:'dev',model,activity:'workspace',trigger:'message',project:'unallocated',
        totals:{calls:1,failedCalls:0,missingUsageCalls:0,missingCacheCalls:0,missingWriteCalls:0,missingReasoningCalls:0,
          inputTokens:1_000_000,cachedInputTokens:500_000,cacheWriteInputTokens:150_000,
          outputTokens:100_000,reasoningOutputTokens:20_000,unallocatedCalls:1}}}
  ]);
  await costs.execute('dev','cost.record',old);
  await costs.execute('dev','cost.record',call({usageKind:'direct'}));
  const {report:{totals}}=await costs.execute('owner','cost.usage');
  assert.equal(totals.calls,2);
  assert.equal(totals.legacyCalls,1);
  assert.equal(totals.partialCalls,0);
  assert.equal(totals.directTokens,2_200_000);
  assert.equal(totals.directEstimatedUsd,4.51);
  assert.equal(totals.subagentTurns,0);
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

test('one failed helper callback leaves the sibling and parent counted with partial coverage',async t=>{
  const {run}=fixture(t);
  const turn=input=>({callId:randomUUID(),model,reasoningEffort:'high',usage:{input_tokens:input,output_tokens:5}});
  const parent=turn(10),lost=turn(100),saved=turn(20);
  await publishModelUsage(async row=>{
    if (row.callId===lost.callId) throw new Error('Temporary recording failure');
    await run('dev','cost.record',row);
  },{model,reasoningEffort:'high',context:{kind:'pulse'},decision:{op:'pass'},
    measured:{parent,children:[lost,saved],partial:false}});
  const {report:{totals}}=await run('owner','cost.usage');
  assert.equal(totals.calls,1);
  assert.equal(totals.failedCalls,0);
  assert.equal(totals.partialCalls,1);
  assert.equal(totals.subagentTurns,1);
  assert.equal(totals.directTokens,15);
  assert.equal(totals.subagentTokens,25);
  assert.equal(totals.totalTokens,40);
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

test('the owner can trace an interrupted decision even if the request has already closed',async t=>{
  const {run}=fixture(t);
  const input={callId:randomUUID(),model,activity:'workspace',trigger:'mail',usageKind:'direct',status:'failed'};
  await run('dev','cost.record',input);
  await run('dev','cost.record',input);
  const {events}=await run('owner','activity.timeline',{kind:'model.failed',status:'failed',employeeId:'dev'});
  assert.equal(events.length,1);
  assert.doesNotMatch(JSON.stringify(events),new RegExp(input.callId));
});

test('owner price changes take effect on the specified UTC date for employee and helper turns',async t=>{
  const {records,store,run}=fixture(t);
  const id='us.openai.gpt-6.3-astra';
  const args={modelId:id,effectiveFrom:'2026-12-18',input:1,cachedInput:0.0125,cacheWrite:2,output:5,
    source:'Assessment rate sheet',provisional:false,expectedVersion:0,requestId:'price-day'};
  const owner=(op,input)=>run('owner',op,input);
  const catalog=await owner('cost.rates');
  assert.ok(catalog.rates.some(r=>r.modelId===id && r.effectiveFrom==='2026-12-17' && r.cacheWrite===11));
  assert.ok(catalog.rates.some(r=>r.modelId==='global.openai.gpt-6.2-sol' && r.cacheWrite===2.5));
  await assert.rejects(run('dev','cost.rates',{}),{status:403});
  await run('owner','cost.access.set',{employeeId:'dev',allowed:true,requestId:'read'});
  await assert.rejects(run('dev','cost.rates.set',args),{status:403});
  const {rate}=await owner('cost.rates.set',args);
  assert.equal(rate.version,1);
  assert.deepEqual((await owner('cost.rates.set',args)).rate,rate);
  await assert.rejects(owner('cost.rates.set',{...args,source:'different'}),{status:409});
  await assert.rejects(owner('cost.rates.set',{...args,requestId:'changed'}),{status:409});
  for(const bad of [{expectedVersion:-1},{input:-4},{effectiveFrom:'2026-02-31'},{cacheWrite:'2.2'},{modelId:'invalid model'}])
    await assert.rejects(owner('cost.rates.set',{...args,...bad,requestId:randomUUID()}),{status:400});

  let at=Date.parse('2026-12-16T12:00Z');
  const costs=createCompanyCosts({records,employee:store.employee,getRun:()=>({id:'ceo'}),now:()=>at});
  const record=(who,extra)=>costs.execute(who,'cost.record',call({model:id,usageKind:'direct',...extra}));
  const read=async(input={})=>(await costs.execute('dev','cost.usage',{groupBy:'employee',...input})).report;
  await record('ceo',{});
  at+=86400000;
  await record('dev',{});
  at+=86400000;
  await record('dev',{usageKind:'subagent',parentCallId:randomUUID()});
  // 350k ordinary, 500k cached, 150k writes and 100k output per call.
  const report=await read(),dev=report.rows.find(r=>r.key==='dev'),ceo=report.rows.find(r=>r.key==='ceo');
  assert.equal(ceo.pricingStatus,'unpriced');
  assert.equal(ceo.estimatedUsd,null);
  assert.equal(ceo.unpricedTokens,1_100_000);
  assert.equal(dev.pricingStatus,'complete');
  assert.equal(dev.directUsage.estimatedUsd,9.35);
  assert.equal(dev.subagentUsage.estimatedUsd,1.15625);
  assert.equal(dev.subagentUsage.cacheWriteInputTokens,150_000);
  assert.equal(dev.directUsage.uncachedInputTokens,350_000);
  assert.equal(report.totals.estimatedUsd,10.50625);
  assert.equal(report.totals.pricingStatus,'partial');
  assert.equal(report.totals.directUsage.pricingStatus,'partial');
  assert.equal(report.totals.subagentUsage.pricingStatus,'complete');
  // Correcting the effective date's record reprices this day only.
  const partial={...args,cacheWrite:null,source:'Unknown write price',expectedVersion:1,requestId:'partial'};
  await owner('cost.rates.set',partial);
  const after=await read();
  assert.equal(after.totals.directUsage.estimatedUsd,9.35);
  assert.equal(after.totals.subagentUsage.estimatedUsd,0.85625);
  assert.equal(after.totals.subagentUsage.unpricedTokens,150_000);
  assert.equal(after.totals.subagentUsage.pricingStatus,'partial');
  assert.equal(after.rateCard.profiles[id].version,2);
  const previous=(await read({start:'2026-12-17',end:'2026-12-18'})).totals;
  assert.equal(previous.estimatedUsd,9.35);
  assert.equal(previous.pricingStatus,'complete');
  assert.equal(previous.subagentUsage.pricingStatus,'no_usage');
});

test('older counters without breakdown fields remain explicit about missing coverage',async t=>{
  const {records,run}=fixture(t);
  const value={employee:'dev',model,activity:'workspace',trigger:'message',project:'unallocated',
    totals:{calls:1,inputTokens:100,outputTokens:10}};
  await records.transact([{pk:'billing:usage#ceo',sk:'2026-12-17#old',expect:null,value},
    {pk:'billing:usage#ceo',sk:'2026-12-17#missing',expect:null,value:{...value,totals:{calls:1}}}]);
  const {report:{totals}}=await run('owner','cost.usage');
  assert.equal(totals.legacyCalls,2);
  assert.equal(totals.missingUsageCalls,1);
  assert.equal(totals.missingCacheCalls,1);
  assert.equal(totals.uncachedInputTokens,null);
  assert.equal(totals.cacheWriteInputTokens,null);
  assert.equal(totals.reasoningOutputTokens,null);
  assert.equal(totals.estimatedUsd,0.00033);
  assert.equal(totals.pricingStatus,'partial');
});
