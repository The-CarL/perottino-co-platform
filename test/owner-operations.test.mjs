import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {createLocalCompany} from '../src/company-local.mjs';
import {createStore} from '../src/store.mjs';
import {recordMailReceipt} from '../src/company-mail-outbox.mjs';
import {rateCardFor} from '../src/model-rates.mjs';

const model='us.openai.gpt-6.2-sol',other='us.openai.gpt-6-astra';
function setup(t) {
  const people=[{id:'ceo',role:'CEO',desiredState:'active'},{id:'dev',role:'Engineer',desiredState:'active',managerId:'ceo'}];
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const state={enabled:true,suspended:true,release:'aaa',integrations:{reviewer:false,mail:true}};
  const {execute}=createCompanyService({records,employeeLimit:3,operations:{status:()=>state},
    store:{listEmployees:()=>people,employee:id=>people.find(p=>p.id===id)},adapters:{modelIds:[model,other]}});
  return {state,people,records,execute,owner:(op,input)=>execute('owner',op,input)};
}

test('owner gates local compute, keeps individual state, and survives a restart and stale commands',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'owner-controls-'));
  const store=createStore(dataDir);
  let local=createLocalCompany({dataDir,store});
  t.after(async()=>{await local.stop();local.close();store.close();await rm(dataDir,{recursive:true,force:true});});
  const owner=(op,input)=>local.company.execute('owner',op,input);
  const input={requestId:'hold',suspended:true,expectedVersion:0};
  await owner('operations.control',input);
  await owner('operations.control',input);
  await local.stop();local.close();
  local=createLocalCompany({dataDir,store});
  const {agents,operations}=await owner('directory');
  assert.equal(operations.suspended,true);
  assert.equal(operations.available,0);
  assert.equal(agents[0].health.compute,'suspended');
  assert.equal(agents[0].desiredState,'active');
  await assert.rejects(owner('employee.hire',{requestId:'new',role:'Analyst'}),{status:409});
  await assert.rejects(owner('operations.control',{...input,suspended:false,requestId:'stale'}),{status:409});
  await owner('operations.control',{requestId:'resume',expectedVersion:operations.version,suspended:false});
  assert.equal((await owner('directory')).operations.suspended,false);
});

test('owner data is private, paused seats count and verification belongs to an exact release',async t=>{
  const {state,people,owner,execute}=setup(t);
  for(const name of ['control','verify','exceptions','readiness','spend','allowance'])
    await assert.rejects(execute('dev','operations.'+name,{}),{status:403});
  assert.equal((await execute('dev','directory')).operations,undefined);
  people[1].desiredState='paused';
  const {operations}=await owner('directory');
  assert.deepEqual([operations.occupied,operations.paused,operations.remaining],[2,1,1]);
  const check=async k=>(await owner('operations.readiness')).rows.find(row=>row.key===k);
  const input={release:'aaa',requestId:'mail',expectedVersion:0,result:'tested',key:'mail'};
  assert.equal((await check('reviewer')).result,'unavailable');
  await assert.rejects(owner('operations.verify',{...input,key:'reviewer'}),{status:409});
  assert.equal((await check('mail')).result,'untested');
  await owner('operations.verify',input);
  assert.equal((await check('mail')).result,'tested');
  await assert.rejects(owner('operations.verify',{...input,requestId:'stale'}),{status:409});
  const lastPassedAt=(await check('mail')).at;
  await owner('operations.verify',{...input,expectedVersion:1,requestId:'failed',result:'unavailable'});
  assert.equal((await check('mail')).lastPassedAt,lastPassedAt);
  state.integrations.reviewer='slot';
  assert.equal((await check('reviewer')).result,'unavailable');
  assert.equal((await check('reviewer')).canVerify,true);
  state.release='bbb';
  assert.equal((await check('mail')).result,'untested');
  assert.ok((await check('mail')).previousRelease);
});

test('a failed pulse read isolates the affected person and recovers on the next snapshot',async t=>{
  const {records,people}=setup(t);
  let broken=true;
  const store={listEmployees:()=>people,employee:id=>people.find(p=>p.id===id),getPulse(id) {
    if(broken&&id==='dev')throw Error('Read failed');
    return {summary:'idle',at:Date.now()};
  }};
  const {execute}=createCompanyService({records,store,operations:{status:()=>({enabled:true})}});
  const report=await execute('owner','directory');
  assert.equal(report.operations.available,1);
  assert.deepEqual(report.agents[1].health.unavailable,['Pulse']);
  broken=false;
  assert.equal((await execute('owner','directory')).operations.available,2);
});

test('partial run estimates preserve raw usage and owner allowance, without inventing a second rate',async t=>{
  const {owner,execute}=setup(t);
  const plan={runId:'ceo',usd:80.25,expectedVersion:0,requestId:'plan'};
  await assert.rejects(owner('operations.allowance',{...plan,usd:0.001}),{status:400});
  await assert.rejects(owner('operations.allowance',{...plan,runId:'old'}),{status:409});
  await owner('operations.allowance',plan);
  const info=await owner('operations.readiness');
  assert.equal(info.allowance,80.25);
  assert.deepEqual(info.models.map(m=>m.priced),[true,false]);
  assert.deepEqual((await owner('settings.get')).unpriced,[other]);
  for(const id of [model,other])await execute('dev','cost.record',{callId:randomUUID(),model:id,
    inputTokens:1_000_000,cachedInputTokens:0,outputTokens:0,status:'succeeded',activity:'standby',trigger:'pulse'});
  const {totals}=await owner('operations.spend');
  assert.deepEqual([totals.inputTokens,totals.pricedCalls,totals.calls,totals.estimatedUsd],[2_000_000,1,2,2.2]);
  const rates={[other]:{input:2,cachedInput:0.5,output:7}};
  assert.equal(rateCardFor([model,other],rates).profiles[other].output,7);
  assert.throws(()=>rateCardFor([model],rates));
});

test('dry runs preserve employee pins, explain fallback and save only a recoverable retained baseline',async t=>{
  const {records,owner}=setup(t);
  const settings={modelId:model,xhighModelIds:[model],reasoningEffort:'xhigh'};
  await records.transact([{pk:'settings',sk:'company',expect:null,value:{revision:3,settings}}]);
  await owner('settings.update',{scope:'employee',target:'dev',settings:{modelId:model},requestId:'pin'});
  const input={scope:'company',settings:{modelId:other},expectedVersion:3};
  const {previews:[chief,dev]}=await owner('settings.preview',{...input,employeeIds:['ceo','dev']});
  assert.ok(chief.routes.every(r=>r.next.fallback&&r.next.reasoningEffort==='high'&&r.different));
  assert.ok(dev.routes.every(r=>r.next.modelId===model&&!r.different));
  assert.deepEqual(dev.changed,[]);
  assert.equal((await owner('settings.get')).version,3);
  assert.deepEqual((await owner('settings.history')).revisions,[]);
  await owner('settings.update',{...input,requestId:'publish'});
  assert.deepEqual((await owner('settings.history')).revisions.map(r=>[r.version,!!r.baseline]),[[4,false],[3,true]]);
  await assert.rejects(owner('settings.preview',{...input,employeeIds:['dev']}),{status:409});
  assert.deepEqual((await owner('settings.restore',{expectedVersion:4,revision:3,requestId:'rollback'})).settings,settings);
});

test('mail exceptions are current, body-free and reconciled by a late provider receipt',async t=>{
  const {records,owner}=setup(t);
  const createdAt=new Date().toISOString(),threadId='a'.repeat(64),sender='ceo',from='a@example.test',to='b@example.test';
  const states=['failed','bounced','complained','uncertain','delivered'];
  const rows=states.map((status,i)=>{
    const id=String(i).repeat(64);
    return {pk:'mail-messages',sk:id,expect:null,value:{id,sender,threadId,createdAt,from,to,
      text:'private body',direction:'outbound',status,attempts:1,lastAttemptAt:createdAt}};
  });
  await records.transact([{pk:'mail-threads',sk:threadId,expect:null,value:{createdAt,runId:'ceo'}},...rows]);
  const current=async()=>(await owner('operations.exceptions')).messages;
  const items=await current();
  assert.deepEqual(items.map(row=>row.status),states.slice(0,4));
  assert.ok(items.every(m=>!m.text&&!m.to&&m.lastAttemptAt===createdAt));
  assert.ok(await recordMailReceipt({records,id:rows[3].sk,provider:'test-provider',status:'delivered',from,to}));
  assert.deepEqual((await current()).map(row=>row.status),states.slice(0,3));
  assert.equal((await records.get('mail-messages',rows[3].sk)).attempts,1);
});

test('readiness prices the active roster’s model routes and preferences without rediscovering Bedrock',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-17T12:00Z')});
  const {records}=setup(t);
  const people=[{id:'ceo',role:'CEO',desiredState:'active'},{id:'kai',role:'Engineer',desiredState:'paused'},
    {id:'retired',role:'Advisor',desiredState:'fired'}];
  const astra='us.openai.gpt-6.3-astra',review='amazon.nova-lite-v1:0',chat='global.openai.gpt-6.2-sol',
    preferred='global.openai.gpt-6.3-astra',old='anthropic.claude-haiku-4-5';
  let discovery=0;
  const {execute}=createCompanyService({records,store:{listEmployees:()=>people,employee:id=>people.find(p=>p.id===id)},
    adapters:{modelIds:[model],modelCatalog:async()=>{discovery++;return {models:[]};}}});
  const publish=(scope,target,settings)=>execute('owner','settings.update',{requestId:randomUUID(),scope,target,settings});
  await publish('company',undefined,{chatModelId:chat,preferenceLimits:{modelId:[preferred]}});
  await publish('employee','kai',{modelId:astra,reasoningEffort:'xhigh',reviewModelId:review});
  await publish('employee','retired',{modelId:old});
  await execute('ceo','settings.prefer',{requestId:randomUUID(),expectedVersion:0,preferences:{modelId:preferred}});
  const before=discovery,read=async()=>(await execute('owner','operations.readiness',{})).models;
  const rows=await read();
  assert.deepEqual(rows.map(r=>r.id).sort(),[model,chat,preferred,astra,review].sort());
  assert.equal(rows.find(r=>r.id===review).pricingStatus,'unpriced');
  assert.equal(rows.find(r=>r.id===astra).pricingStatus,'complete');
  assert.equal(discovery,before);
  const args={modelId:review,effectiveFrom:'2020-01-01',input:1,cachedInput:0,cacheWrite:null,output:5,
    source:'Test source',provisional:false,expectedVersion:0,requestId:'new-price'};
  await execute('owner','cost.rates.set',args);
  assert.equal((await read()).find(r=>r.id===review).pricingStatus,'partial');
  await execute('owner','cost.rates.set',{...args,cacheWrite:2,expectedVersion:1,requestId:'add-write-rate'});
  assert.deepEqual((await read()).find(r=>r.id===review),{id:review,pricingStatus:'complete',priced:true});
});
