import test from 'node:test';
import assert from 'node:assert/strict';
import { ListFoundationModelsCommand, ListInferenceProfilesCommand } from '@aws-sdk/client-bedrock';
import { createBedrockCatalog, buildCatalog } from '../src/bedrock-catalog.mjs';
import { validBedrockId, supportedEfforts } from '../src/bedrock-models.mjs';
import { createSettings, inferenceSettings } from '../src/company-settings.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

const defaultId='us.openai.gpt-6.2-sol', region='us-east-1', claude='global.anthropic.claude-sonnet-4-6';
const base='amazon.nova-lite-v1:0';
const model=(modelId,extra={})=>({modelId,modelName:'Test model',providerName:'Test provider',
  inputModalities:['TEXT'],outputModalities:['TEXT'],inferenceTypesSupported:['ON_DEMAND'],...extra});
const profile=(id,modelId,extra={})=>({inferenceProfileId:id,inferenceProfileName:'Profile '+id,
  models:[{modelArn:'arn:aws:bedrock:us-east-1::foundation-model/'+modelId}],status:'ACTIVE',...extra});
const foundations=[model(base),model(claude.slice(7),{inferenceTypesSupported:['INFERENCE_PROFILE']}),
  model('amazon.titan-embed-text-v2:0',{outputModalities:['EMBEDDING']}),model('test.rerank')];
const profiles=[profile(claude,claude.slice(7)),profile('us.test.rerank','test.rerank'),
  profile('abc123def456',base,{type:'APPLICATION'}),profile('us.test.old',base,{status:'INACTIVE'})];

test('catalog keeps all pages and explains non-invocable entries without inferring access',async()=>{
  let now=0;
  const calls=[];
  const catalog=createBedrockCatalog({region,defaultId,now:()=>now,client:{async send(cmd){
    calls.push(cmd);
    if(cmd instanceof ListFoundationModelsCommand)return {modelSummaries:foundations};
    assert.ok(cmd instanceof ListInferenceProfilesCommand);
    return cmd.input.nextToken ? {inferenceProfileSummaries:profiles.slice(1)}
      : {inferenceProfileSummaries:profiles.slice(0,1),nextToken:'second'};
  }}});
  const [a,b]=await Promise.all([catalog(),catalog()]);
  assert.equal(a,b);
  assert.equal(a.status,'ready');
  assert.equal(a.models.length,9);
  const items=new Map(a.models.map(m=>[m.id,m]));
  for(const id of [base,defaultId,claude,'abc123def456'])assert.ok(items.get(id).selectable);
  assert.equal(items.get('abc123def456').kind,'application');
  for(const id of [claude.slice(7),'amazon.titan-embed-text-v2:0','us.test.rerank','us.test.old'])
    assert.ok(!items.get(id).selectable && items.get(id).reason);
  assert.equal(calls.length,3);
  now=300_001;
  await catalog();
  assert.equal(calls.length,6);
});

test('failure of either Bedrock list API preserves usable results and does not leak errors',async()=>{
  let partial=true;
  const catalog=createBedrockCatalog({region,defaultId,client:{async send(cmd){
    if(partial && cmd instanceof ListFoundationModelsCommand)return {modelSummaries:foundations};
    throw Error('private');
  }},now:()=>partial?0:16000});
  const a=await catalog();
  assert.equal(a.status,'partial');
  assert.equal(a.models.find(x=>x.id===base).selectable,true);
  partial=false;
  const b=await catalog();
  assert.equal(b.status,'unavailable');
  assert.deepEqual(b.models.map(x=>x.id),[defaultId]);
  assert.doesNotMatch(JSON.stringify([a,b]),/private/);
});

test('IDs are regional Bedrock names and profile IDs only',()=>{
  for(const id of ['eu.anthropic.claude-sonnet-4-6','meta.llama3-70b-instruct-v1:0','abc123def456',base,defaultId])
    assert.equal(validBedrockId(id),true);
  for(const invalid of ['no','./model','https://endpoint','arn:aws:bedrock:us-east-1:123456789012:inference-profile/x',
    'us.openai.*','amazon.foo/bar','amazon.foo bar','a.'+'x'.repeat(127),null,{},'provider..model','x.x\n'])
    assert.equal(validBedrockId(invalid),false);
  assert.ok(supportedEfforts(claude).includes('high'));
  assert.ok(supportedEfforts(defaultId).includes('xhigh'));
  assert.deepEqual(supportedEfforts(base),[]);
  assert.deepEqual(supportedEfforts('us.anthropic.claude-opus-5-5'),['low','medium','high','xhigh','max']);
  assert.ok(!supportedEfforts(claude).includes('xhigh'));
});

test('owner can route across providers or enter a new ID, workers resolve without rediscovery',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  let lists=0;
  const person={id:'a',role:'Product engineer',generation:1};
  const {execute}=createSettings({records,employee:()=>person,modelIds:[defaultId],
    modelCatalog:async()=>{lists++;return buildCatalog({region,defaultId,foundations,profiles});}});
  const publish=(requestId,settings,extra={})=>execute('owner','settings.update',{requestId,settings,...extra});
  await assert.rejects(execute('a','settings.get',{}),{status:403});
  assert.equal(lists,0);
  await publish('first',{reasoningEffort:'xhigh',engineeringModelId:claude,engineeringReasoningEffort:'high',
    mailModelId:base,chatModelId:'newvendor.next-model:0',converseMaxTokens:5151,sessionSeconds:70000,
    pulseSeconds:1,emailPollSeconds:2,instructions:'X'.repeat(15500)});
  const before=lists;
  const runtime=await execute('a','settings.effective',{});
  assert.equal(runtime.instructions[0].text.length,15500);
  assert.equal(inferenceSettings(runtime,'pulse').reasoningEffort,'xhigh');
  assert.equal(inferenceSettings(runtime,'mail').reasoningEffort,undefined);
  assert.equal(inferenceSettings(runtime,'message').modelId,'newvendor.next-model:0');
  assert.deepEqual(inferenceSettings(runtime,'message','engineering'),
    {modelId:claude,reasoningEffort:'high',inferenceActivity:'engineering',converseMaxTokens:5151});
  assert.equal(lists,before);
  await assert.rejects(publish('wrong-model',{modelId:'amazon.titan-embed-text-v2:0',reasoningEffort:'default'}),{status:400});
  await assert.rejects(publish('wrong-effort',{modelId:base,reasoningEffort:'high'}),{status:400});
  await assert.rejects(publish('wrong-url',{modelId:'https://test.invalid'}),{status:400});
  await assert.rejects(publish('wrong-limit',{converseMaxTokens:0}),{status:400});
  await publish('second',{modelId:base},{scope:'role',target:person.role});
  const scope={scope:'employee',target:person.id};
  const cfg=await execute('owner','settings.get',scope);
  assert.equal(cfg.inheritedModelId,base);
  assert.equal((await execute('a','settings.effective',{})).inference.reasoningEffort,'default');
  await publish('third',{modelId:claude,reasoningEffort:'high'},scope);
  const {previews}=await execute('owner','settings.preview',{...scope,expectedVersion:1,employeeIds:['a'],
    settings:{modelId:base,reasoningEffort:null}});
  const route=previews[0].routes.find(r=>r.source==='pulse' && !r.activity);
  assert.deepEqual(route.next,{modelId:base,reasoningEffort:'default',fallback:true});
  assert.equal(route.previous.reasoningEffort,'high');
  const later=await execute('a','settings.effective',{});
  assert.notEqual(runtime.version,later.version);
  assert.equal(inferenceSettings(later,'message').modelId,claude);
  assert.equal((await execute('owner','settings.summary',{employeeId:person.id})).summary.reasoningEffort,'high');
});

test('adapter contracts are exact and profiles use underlying models, including when the foundation list is unavailable',()=>{
  const nova='amazon.nova-2-lite-v1:0', opaque='abc123def456';
  const app=profile(opaque,nova,{type:'APPLICATION'});
  app.models.push({modelArn:'arn:aws:bedrock:us-west-2::foundation-model/'+nova});
  const group=buildCatalog({region,defaultId,profiles:[
    app,profile('us.openai.gpt-6.3-astra',base),profile('def456abc123','openai.gpt-6.3-astra',{type:'APPLICATION'}),
    profile('xyz456abc123',base,{models:[...app.models,...profile('other',base).models]}),
  ]});
  const byId=id=>group.models.find(row=>row.id===id);
  assert.equal(byId(opaque).foundationId,nova);
  assert.equal(byId(opaque).adapter,'nova-reasoning');
  assert.deepEqual(byId(opaque).efforts,['low','medium','high']);
  assert.equal(byId('us.openai.gpt-6.3-astra').adapter,'nova');
  assert.equal(byId('def456abc123').selectable,false);
  assert.equal(byId('xyz456abc123').selectable,false);
  assert.doesNotMatch(JSON.stringify(group),/arn:aws/);
  for(const id of ['us.openai.gpt-6.3-astra','us.openai.gpt-6-sol',defaultId])
    assert.ok(supportedEfforts(id).includes('xhigh'));
  for(const id of ['us.openai.gpt-9001','us.anthropic.claude-opus-5-unknown','amazon.nova-2-lite-future','vendor.model'])
    assert.deepEqual(supportedEfforts(id),[]);
});

test('owner mappings apply to exact profiles before foundation defaults and are durable without worker discovery',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const person={id:'a',role:'Builder',generation:1};
  const opaque='abc123def456', nova='amazon.nova-2-lite-v1:0', future='future.next';
  const catalog=buildCatalog({region,defaultId,foundations:[model(nova)],
    profiles:[profile(opaque,nova,{type:'APPLICATION'})]});
  let lists=0,offline=false;
  const {execute}=createSettings({records,employee:()=>person,modelIds:[defaultId],
    modelCatalog:async()=>{lists++;return offline ? buildCatalog({region,defaultId}) : catalog;}});
  const publish=(requestId,settings,extra={})=>execute('owner','settings.update',{requestId,settings,...extra});
  const effective=async()=>inferenceSettings(await execute('a','settings.effective',{}));
  await publish('profile',{modelId:opaque,reasoningEffort:'high'},{scope:'role',target:person.role});
  await publish('other',{instructions:'Keep working.'},{scope:'role',target:person.role});
  const before=lists;
  assert.deepEqual((await effective()).capability,{adapter:'nova-reasoning',efforts:['low','medium','high']});
  assert.equal(lists,before);
  const foundation={adapter:'nova-reasoning',efforts:['medium']},responses={adapter:'responses',efforts:['high']};
  await publish('limited',{modelCapabilities:{[nova]:foundation,[future]:responses},mailModelId:future});
  assert.equal((await effective()).reasoningEffort,undefined);
  const owner=await execute('owner','settings.get',{scope:'role',target:person.role});
  assert.deepEqual(owner.catalog.models.find(m=>m.id===opaque).efforts,['medium']);
  assert.ok(owner.modelIds.includes(future));
  assert.equal(catalog.models.some(m=>m.id===future),false);
  const direct=inferenceSettings(await execute('owner','settings.effective',{}),'mail');
  assert.deepEqual(direct.capability,responses);
  assert.equal(direct.converseMaxTokens,undefined);
  const exact={adapter:'claude-effort',efforts:['high']};
  const patch={modelCapabilities:{[nova]:foundation,[opaque]:exact}};
  const {previews}=await execute('owner','settings.preview',{settings:patch,expectedVersion:1,employeeIds:['a']});
  assert.ok(previews[0].routes.some(r=>r.different && r.next.adapter===exact.adapter));
  await publish('override',patch);
  assert.equal((await effective()).reasoningEffort,'high');
  assert.deepEqual((await effective()).capability,exact);
  await execute('owner','settings.restore',{requestId:'restore',revision:1});
  assert.deepEqual((await effective()).capability,foundation);
  await publish('clear',{modelCapabilities:null});
  assert.equal((await effective()).capability.adapter,'nova-reasoning');
  offline=true;
  const scope={scope:'employee',target:person.id};
  const offlineSettings=await execute('owner','settings.get',scope);
  assert.equal(offlineSettings.catalog.models.find(m=>m.id===opaque).adapter,'nova-reasoning');
  await publish('offline',{reasoningEffort:'medium'},scope);
  assert.equal((await effective()).reasoningEffort,'medium');
  await assert.rejects(execute('a','settings.update',{requestId:'agent',settings:patch}),{status:403});
  await assert.rejects(execute('a','settings.prefer',{requestId:'pref',expectedVersion:0,preferences:patch}),{status:403});
  await assert.rejects(publish('role',patch,{scope:'role',target:person.role}),{status:400});
  for(const [index,bad] of [
    {[future]:{...responses,adapter:'unknown'}},{[future]:{...responses,efforts:['high','high']}},
    {[future]:{...foundation,efforts:['xhigh']}},{[future]:{...foundation,endpoint:'https://example.invalid'}},
    {[opaque]:responses},{'https://example.invalid':exact},{[future]:{'adapter':'toString',efforts:[]}},
  ].entries()) await assert.rejects(publish('bad-'+index,{modelCapabilities:bad}),{status:400});
});
