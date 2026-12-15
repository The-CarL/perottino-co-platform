import assert from 'node:assert/strict';
import test from 'node:test';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { companySdkDecision } from '../src/company-decisions.mjs';

const models=['us.openai.gpt-6-sol','us.openai.gpt-6.2-sol'];
function fixture(t) {
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const employees=new Map(['ceo','engineer'].map((id,i)=>[id,{id,name:id,handle:id,role:i?'Engineer':'CEO',desiredState:'active',generation:1}]));
  const service=createCompanyService({records,adapters:{modelIds:models},store:{
    employee:id=>employees.get(id),listEmployees:()=>[...employees.values()],
  }});
  const run=service.execute;
  const publish=(requestId,settings,scope='company',target)=>run('owner','settings.update',{scope,target,settings,requestId});
  const preference=(requestId,expectedVersion,preferences)=>run('engineer','settings.prefer',{requestId,expectedVersion,preferences});
  return {records,run,publish,preference,employees};
}

test('owner instruction layers restore independently and self preferences stay within current owner limits', async t=>{
  const {records,run,publish,preference}=fixture(t);
  const denied={status:403};
  await assert.rejects(preference('default-deny',0,{modelId:models[1]}),denied);
  const limits={modelId:models,pulseSeconds:{min:10,max:50},reasoningEffort:['low','medium']};
  await publish('company',{instructions:'Company handbook',mandate:'Private mandate',preferenceLimits:limits});
  await publish('role',{instructions:'Role handbook'},'role','ENGINEER');
  await publish('employee',{instructions:'Employee handbook'},'employee','engineer');
  await assert.rejects(publish('bad-limits',{preferenceLimits:{pulseSeconds:{min:3,max:25}}}),{status:400});
  await assert.rejects(publish('role-limits',{preferenceLimits:limits},'role','engineer'),{status:400});
  for (const patch of [{networkAccess:true},{instructions:'unauthorized'},{mandate:'new mandate'},{maxSteps:3},{pulseSeconds:5},{modelId:'other'}])
    await assert.rejects(preference('outside-bounds',0,patch),denied);
  await assert.rejects(run('ceo','settings.prefer',{employeeId:'engineer',expectedVersion:0,requestId:'forge',preferences:{pulseSeconds:30}}),denied);
  await assert.rejects(run('owner','settings.prefer',{employeeId:'engineer',expectedVersion:0,requestId:'forge',preferences:{pulseSeconds:30}}),denied);
  const preferred={modelId:models[1],pulseSeconds:20,reasoningEffort:'low'};
  const saved=await preference('choice',0,preferred);
  assert.deepEqual(saved,{preferences:preferred,version:1});
  await assert.rejects(preference('overwrite',0,{pulseSeconds:22}),{status:409});
  assert.deepEqual(await preference('choice',0,preferred),saved);
  const effective=await run('engineer','settings.effective',{});
  assert.deepEqual(effective.instructions.map(i=>[i.scope,i.text]),[['company','Company handbook'],['role#engineer','Role handbook'],['employee#engineer','Employee handbook']]);
  assert.equal(effective.settings.modelId,models[1]);
  assert.equal(effective.origins.modelId,'preferences#engineer');
  await assert.rejects(run('ceo','settings.effective',{employeeId:'engineer'}),denied);
  await assert.rejects(run('ceo','settings.preferences',{employeeId:'engineer'}),denied);
  const {summary}=await run('ceo','settings.summary',{employeeId:'engineer'});
  assert.deepEqual(Object.keys(summary).sort(),['employeeId','modelId','pulseSeconds','initiativeSeconds','reasoningEffort','maxSteps','networkAccess','desiredVersion','desiredAt','appliedVersion','appliedAt'].sort());
  assert.equal(summary.desiredVersion,effective.version);
  assert.ok(Number.isFinite(Date.parse(summary.desiredAt)));
  assert.doesNotMatch(JSON.stringify(summary),/handbook|mandate/i);
  await publish('pin',{modelId:models[0]},'employee','engineer');
  assert.equal((await run('engineer','settings.effective',{})).origins.modelId,'employee#engineer');
  await publish('tighter',{preferenceLimits:{reasoningEffort:['medium']},instructions:'Company revision two'});
  assert.equal((await run('engineer','settings.effective',{})).settings.pulseSeconds,30);
  await run('owner','settings.restore',{scope:'company',requestId:'restore',revision:1,expectedVersion:2});
  const restored=await run('engineer','settings.effective',{});
  assert.equal(restored.instructions[0].text,'Company handbook');
  assert.equal(restored.settings.pulseSeconds,20);
  assert.deepEqual((await run('owner','settings.history',{})).revisions.map(r=>r.version),[3,2,1]);
  assert.deepEqual((await preference('remove',1,{pulseSeconds:null})).preferences,{modelId:models[1],reasoningEffort:'low'});
  const events=await records.list('company-events');
  assert.doesNotMatch(JSON.stringify(events),/handbook|Private mandate|Company revision two/);
});

test('an idle resident adopts a model and instruction revision before its next native SDK decision',async t=>{
  const {records,run,publish,employees}=fixture(t);
  const prior=process.env.PEROTTINO_BEDROCK_MODELS;
  process.env.PEROTTINO_BEDROCK_MODELS=models.join(',');
  t.after(()=>{if(prior===undefined) delete process.env.PEROTTINO_BEDROCK_MODELS; else process.env.PEROTTINO_BEDROCK_MODELS=prior;});
  const actor=employees.get('engineer');
  const command=(op,input)=>run(actor.id,op,input);
  const publicStatus=async()=>(await run('ceo','settings.summary',{employeeId:actor.id})).summary;
  const prompts=[];
  class CheckedCodex {
    constructor({config}) {this.config=config;}
    startThread(opts) {
      return {run:async prompt=>{
        prompts.push({model:this.config.model,instructions:this.config.developer_instructions,effort:opts.modelReasoningEffort,prompt});
        return {finalResponse:JSON.stringify({decision:{op:'pass',input:{reason:'No pending work.'}}})};
      }};
    }
  }
  const pulse=()=>runCompanyPulse({actor,workerId:'local-engineer',mode:'bedrock',execute:command,
    decide:(ctx,signal,settings)=>companySdkDecision(ctx,signal,{...settings,CodexImplementation:CheckedCodex})});
  await publish('v1',{instructions:'Compare source dates.'});
  assert.equal((await publicStatus()).appliedVersion,null);
  await command('worker.pulse',{workerId:'observe'});
  assert.equal((await publicStatus()).appliedVersion,null);
  assert.equal(await pulse(),'worked');
  assert.equal(prompts[0].model,models[0]);
  assert.match(prompts[0].instructions,/Compare source dates/);
  const first=await publicStatus();
  assert.equal(first.appliedVersion,first.desiredVersion);
  await publish('next',{modelId:models[1],reasoningEffort:'high',instructions:'Validate the release hash.'},'role','Engineer');
  const desired=await publicStatus();
  assert.notEqual(desired.desiredVersion,desired.appliedVersion);
  assert.equal(await pulse(),'idle');
  assert.equal(prompts.length,1);
  const adopted=await publicStatus();
  assert.equal(adopted.appliedVersion,desired.desiredVersion);
  assert.ok(Number.isFinite(Date.parse(adopted.appliedAt)));
  assert.equal(await pulse(),'idle');
  assert.equal((await publicStatus()).appliedAt,adopted.appliedAt);
  assert.equal((await records.list('company-events')).items.filter(e=>e.kind==='settings.applied').length,2);
  const {conversation}=await run('owner','conversations.dm',{peerId:actor.id});
  await run('owner','messages.post',{conversationId:conversation.id,text:'Check the release.',requestId:'new-mail'});
  assert.equal(await pulse(),'worked');
  assert.equal(prompts[1].model,models[1]);assert.equal(prompts[1].effort,'high');
  assert.match(prompts[1].instructions,/Compare source dates\.[\s\S]+Validate the release hash\./);
  assert.doesNotMatch(prompts[1].prompt,/Compare source dates|Validate the release hash/);
  actor.generation++;
  assert.equal((await publicStatus()).appliedAt,null);
  assert.equal(await pulse(),'idle');
  assert.equal((await publicStatus()).appliedVersion,desired.desiredVersion);
});

test('an employee can inspect a colleague and set one of its own permitted preferences through a normal turn',async t=>{
  const {run,publish,employees}=fixture(t);
  await publish('enable',{preferenceLimits:{pulseSeconds:{min:10,max:40}}});
  const actor=employees.get('engineer');
  const call=(op,input)=>run(actor.id,op,input);
  const {conversation}=await run('owner','conversations.dm',{peerId:actor.id});
  await run('owner','messages.post',{conversationId:conversation.id,requestId:'adjust',text:'Check the CEO’s current cadence and pick your own.'});
  const decide=ctx=>{
    const index=ctx.steps.length;
    if(index===0) return {op:'settings.summary',input:{employeeId:'ceo'}};
    if(index===1) {
      assert.equal(ctx.steps[0].result.summary.pulseSeconds,30);
      return {op:'settings.preferences',input:{}};
    }
    if(index===2) {
      assert.deepEqual(ctx.steps[1].result.limits.pulseSeconds,{min:10,max:40});
      return {op:'settings.prefer',input:{field:'pulseSeconds',value:'20',expectedVersion:ctx.steps[1].result.version}};
    }
    assert.equal(ctx.steps[2].result.preferences.pulseSeconds,20);
    return {op:'reply',input:{text:'My next polling interval is 20 seconds.'}};
  };
  assert.equal(await runCompanyPulse({actor,execute:call,decide,mode:'local'}),'worked');
  const own=(await call('settings.effective',{}));
  assert.equal(own.settings.pulseSeconds,20);assert.notEqual(own.appliedVersion,own.desiredVersion);
  assert.equal(await runCompanyPulse({actor,execute:call,decide:()=>assert.fail('Idle adoption must not infer.'),mode:'local'}),'idle');
  assert.equal((await call('settings.effective',{})).appliedVersion,own.desiredVersion);
  assert.equal((await call('settings.summary',{employeeId:'ceo'})).summary.pulseSeconds,30);
});

test('the owner can publish principles and route work by source while preserving employee pins',async t=>{
  const {run,publish,preference}=fixture(t);
  const {inferenceSettings}=await import('../src/company-worker.mjs');
  const current=()=>run('engineer','settings.effective',{});
  assert.match((await current()).settings.companyPrinciples,/Delegate decision rights/);
  const companyPrinciples='Agree on success, staff the work and publish evidence.';
  await publish('company-routes',{companyPrinciples,chatModelId:models[1],mailModelId:models[1]});
  const first=await current();
  assert.equal(first.settings.companyPrinciples,companyPrinciples);
  assert.equal(inferenceSettings(first,'message').modelId,models[1]);
  assert.equal(inferenceSettings(first,'mail').modelId,models[1]);
  assert.equal(inferenceSettings(first,'pulse').modelId,models[0]);
  await assert.rejects(publish('cross-scope',{companyPrinciples},'employee','engineer'),{status:400});
  await assert.rejects(publish('unauthorized-model',{chatModelId:'other'}),{status:400});
  await assert.rejects(preference('unauthorized-route',0,{mailModelId:models[0]}),{status:403});
  await publish('employee-pin',{modelId:models[0],initiativeModelId:models[1]},'employee','engineer');
  const pinned=await current();
  assert.notEqual(pinned.version,first.version);
  assert.equal(inferenceSettings(pinned,'mail').modelId,models[0]);
  assert.equal(inferenceSettings(pinned,'pulse').modelId,models[1]);
  await publish('clear-overrides',{companyPrinciples:null,mailModelId:null});
  assert.match((await current()).settings.companyPrinciples,/Delegate decision rights/);
});
