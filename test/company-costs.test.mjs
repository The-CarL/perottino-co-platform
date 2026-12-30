import test from 'node:test';
import assert from 'node:assert/strict';
import { GetCostAndUsageCommand, ListCostAllocationTagsCommand } from '@aws-sdk/client-cost-explorer';
import { assessmentTag, costExplorerReport, localCostReport } from '../src/company-costs.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { capabilitiesFor, useCapability } from '../src/company-capabilities.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

const stamp=Date.parse('2026-11-04T14:00:00Z'), now=()=>stamp;
const scope='acme-assessment',account='123456789012';
const input={start:'2026-11-01',end:'2026-11-04'};
const tag={TagKey:assessmentTag,Status:'Active',LastUpdatedDate:'2026-10-30T11:34:00Z'};
const groups=(Start,End,Estimated,values)=>({TimePeriod:{Start,End},Estimated,Groups:Object.entries(values)
  .map(([name,amount])=>({Keys:[name],Metrics:{UnblendedCost:{Amount:amount,Unit:'USD'}}}))});
function reporter(read) {return costExplorerReport({scope,account,read,now});}
function withStatus(get) {return cmd=>cmd instanceof ListCostAllocationTagsCommand ? {CostAllocationTags:[tag]} : get(cmd);}
function err(name) {return Object.assign(new Error('Private diagnostic context'),{name});}

test('server fixes both filters and primary view on every page and preserves exact signed service totals',async ()=>{
  const got=[];
  const report=await reporter(cmd=>{
    got.push(cmd);
    if(cmd instanceof ListCostAllocationTagsCommand) {
      assert.deepEqual(cmd.input.TagKeys,[assessmentTag]);
      return cmd.input.NextToken ? {CostAllocationTags:[tag]} : {CostAllocationTags:[],NextToken:'tags2'};
    }
    assert.ok(cmd instanceof GetCostAndUsageCommand);
    assert.equal(cmd.input.BillingViewArn,'arn:aws:billing::123456789012:billingview/primary');
    assert.deepEqual(cmd.input.Filter,{And:[{Tags:{Key:assessmentTag,Values:[scope],MatchOptions:['EQUALS']}},
      {Dimensions:{Key:'LINKED_ACCOUNT',Values:[account]}}]});
    assert.deepEqual(cmd.input.GroupBy,[{Type:'DIMENSION',Key:'SERVICE'}]);
    assert.deepEqual(cmd.input.TimePeriod,{Start:input.start,End:input.end});
    assert.deepEqual(cmd.input.Metrics,['UnblendedCost']);
    if(!cmd.input.NextPageToken)return {ResultsByTime:[groups('2026-11-01','2026-11-02',false,{A:'0.1000000000000002',B:'-0.05'})],NextPageToken:'p2'};
    return {ResultsByTime:[groups('2026-11-01','2026-11-02',false,{A:'0.1000000000000002'}),
      groups('2026-11-02','2026-11-03',true,{A:'0.20'})]};
  })(input);
  assert.equal(got.length,4); assert.equal(report.amount,'0.2500000000000002');assert.equal(report.status,'estimated');
  assert.deepEqual(report.services,[{service:'A',amount:'0.3000000000000002'},{service:'B',amount:'-0.05'}]);
  assert.equal(report.tag.status,'active');assert.equal(report.tag.lastUpdated,tag.LastUpdatedDate);
  assert.deepEqual(report.coverage,{daysRequested:3,daysReturned:2,daysWithTaggedRows:2,estimatedDays:1,
    firstTaggedDay:'2026-11-01',lastTaggedDay:'2026-11-02'});
});

test('unknown, zero and provider estimates have distinct outcomes, including payer-only tag visibility',async()=>{
  const zero=await reporter(withStatus(()=>({ResultsByTime:[groups('2026-11-01','2026-11-02',false,{A:'0.000'})]})))(input);
  assert.equal(zero.status,'reported');assert.equal(zero.amount,'0');
  const noMatches=await reporter(cmd=>cmd instanceof ListCostAllocationTagsCommand
    ? {CostAllocationTags:[{...tag,Status:'Inactive'}]} : {ResultsByTime:[groups('2026-11-01','2026-11-02',false,{})]})(input);
  assert.equal(noMatches.status,'pending');assert.equal(noMatches.reason,'no_tagged_rows');
  assert.equal(noMatches.amount,null);assert.equal(noMatches.tag.status,'inactive');
  const partial=await reporter(cmd=>{
    if(cmd instanceof ListCostAllocationTagsCommand)throw err('AccessDeniedException');
    return {ResultsByTime:[groups('2026-11-01','2026-11-02',true,{A:'0'})]};
  })(input);
  assert.equal(partial.status,'estimated');assert.equal(partial.amount,'0');
  assert.equal(partial.tag.status,'unknown');assert.equal(partial.tag.reason,'access_denied');
});

test('denials, malformed pages, repeat tokens and interrupted pagination never return a partial total',async()=>{
  for(const [name,reason] of [['AccessDeniedException','access_denied'],['DataUnavailableException','data_unavailable'],['ThrottlingException','provider_error']]) {
    const report=await reporter(withStatus(cmd=>{
      if(cmd.input.NextPageToken)throw err(name);
      return {ResultsByTime:[groups('2026-11-01','2026-11-02',false,{A:'6'})],NextPageToken:'next'};
    }))(input);
    assert.equal(report.reason,reason);assert.equal(report.amount,null);assert.deepEqual(report.services,[]);
    assert.ok(!JSON.stringify(report).includes('Private diagnostic context'));
  }
  const result=await reporter(withStatus(()=>({NextPageToken:'repeat'})))(input);
  assert.equal(result.reason,'page_limit'); assert.equal(result.amount,null);
  const invalid=await reporter(withStatus(()=>({ResultsByTime:[groups('2000-01-01','2000-01-02',false,{A:'1'})]})))(input);
  assert.equal(invalid.reason,'provider_error'); assert.equal(invalid.amount,null);
  let reads=0;
  const reader=reporter(()=>{reads++;return {};});
  for(const bad of [{start:'2026-02-29',end:'2026-03-02'},{start:'2026-09-01',end:'2026-11-01'},
    {start:'2026-11-05',end:'2026-11-06'},{start:'2026-11-01',end:'2026-11-01'},{start:'2024-01-01',end:'2024-01-20'}])
    await assert.rejects(reader(bad),{status:400});
  assert.equal(reads,0);
  assert.equal((await costExplorerReport({account,read:()=>{throw Error('must stay offline');},now})(input)).reason,'not_configured');
});

test('owner may grant a named employee, role names cannot authorize, revocation and lost-response retries are safe',async t=>{
  const records=makeSqliteRecords({filename:':memory:'}); t.after(()=>records.close());
  const people={cfo:{id:'cfo',role:'CFO',desiredState:'active'},analyst:{id:'analyst',role:'Analyst',desiredState:'active'}};
  const store={employee:async id=>people[id],listEmployees:async()=>Object.values(people)};
  let reads=0;
  const service=createCompanyService({records,store,adapters:{costReport:async args=>{reads++;return localCostReport({now})(args);}}});
  const run=(who,op,args={})=>service.execute(who,op,args);
  await assert.rejects(run('cfo','cost.report'),{status:403});
  await assert.rejects(run('analyst','cost.access.set',{employeeId:'analyst',allowed:true,requestId:'self'}),{status:403});
  assert.equal((await run('analyst','directory.list')).canReadAwsCosts,false);
  const set={employeeId:'analyst',allowed:true,requestId:'grant'};
  await run('owner','cost.access.set',set);
  assert.equal((await run('analyst','directory.list')).canReadAwsCosts,true);
  assert.equal(reads,0);
  for(const values of [{account},{tagValue:scope},{BillingViewArn:'other'},{filter:{}},{nextToken:'attack'}])
    await assert.rejects(run('analyst','cost.report',values),{status:400});
  assert.equal((await run('analyst','cost.report',input)).report.amount,'1.2345');
  assert.equal((await run('owner','cost.report')).report.source,'Local Cost Explorer fixture');
  const ctx={kind:'message',agent:{id:'analyst'},message:{senderId:'owner'},canReadAwsCosts:true};
  assert.ok(capabilitiesFor(ctx).includes('cost.report'));
  assert.ok(!capabilitiesFor({...ctx,canReadAwsCosts:false}).includes('cost.report'));
  assert.ok(!capabilitiesFor({...ctx,kind:'mail',trustedOwner:false}).includes('cost.report'));
  assert.equal((await useCapability('cost.report',input,{execute:(op,args)=>run('analyst',op,args)})).report.amount,'1.2345');
  people.analyst.desiredState='paused';await assert.rejects(run('analyst','cost.report'),{status:403});
  people.analyst.desiredState='active';await run('owner','cost.access.set',{...set,allowed:false,requestId:'revoke'});
  await run('owner','cost.access.set',set);
  assert.equal((await run('owner','cost.access',{employeeId:'analyst'})).allowed,false);
  await assert.rejects(run('analyst','cost.report'),{status:403});
  assert.equal(reads,3);
});

test('the hosted template grants cost reads only to the broker and fixes its linked account',async t=>{
  const {mkdtemp,readFile,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {synthHosted}=await import('../infra/hosted.mjs');
  const fixture=async name=>JSON.parse(await readFile(new URL('../infra/'+name,import.meta.url),'utf8'));
  const config=await fixture('example-hosted.json');
  const dir=await mkdtemp(join(tmpdir(),'cost-synth-')); t.after(()=>rm(dir,{recursive:true,force:true}));
  const {Resources:r}=synthHosted(config,await fixture('example-provenance.json'),dir).template;
  for(const name of ['WorkerTask','State','CorporateFiles','FactoryFn','Logs','WorkerRole','ProjectRuntimeRole']) {
    assert.equal(r[name].Properties.Tags.find(row=>row.Key===assessmentTag).Value,
      '11111111-1111-4111-8111-111111111111-example');
  }
  for(const [name,role] of Object.entries(r).filter(([,item])=>item.Type==='AWS::IAM::Role')) {
    const grants=role.Properties.Policies.flatMap(p=>p.PolicyDocument.Statement).filter(row=>row.Effect==='Allow' && [row.Action].flat().some(a=>a.startsWith('ce:')));
    assert.deepEqual(grants,['OwnerRole','ManagerRole'].includes(name)?[{Effect:'Allow',Action:'ce:GetCostAndUsage',Resource:[
      'arn:aws:billing::'+config.account+':billingview/primary','arn:aws:ce:us-east-1:'+config.account+':/GetCostAndUsage']},
      {Effect:'Allow',Action:'ce:ListCostAllocationTags',Resource:'*'}]:[]);
  }
  const {projectManagedPolicies}=await import('../infra/project-permissions.mjs');
  const {decisionFor}=await import('../scripts/employee-policy-eval.mjs');
  const policies=projectManagedPolicies({...config,scope:'11111111-1111-4111-8111-111111111111-example'});
  assert.deepEqual(policies.map(p=>p.arn),r.WorkerRole.Properties.ManagedPolicyArns);
  for (const op of ['ce:GetCostAndUsage','ce:ListCostAllocationTags'])
    assert.equal(decisionFor(policies.flatMap(p=>p.document.Statement),op,'*',{}),'explicitDeny');
  for(const name of ['OwnerFn','ManagerFn']) assert.equal(r[name].Properties.Environment.Variables.PEROTTINO_COST_ACCOUNT,config.account);
});

test('a grant lookup outage hides the tool, preserves normal work and cannot authorize a report',async t=>{
  const data=makeSqliteRecords({filename:':memory:'});
  t.after(()=>data.close());
  const employee={id:'ceo',handle:'mara',name:'Mara',role:'CEO',desiredState:'active'};
  const store={employee:id=>id===employee.id ? employee : null,listEmployees:()=>[employee]};
  let grantUnavailable=false, reportCalls=0;
  const records={...data,get(pk,sk){
    if(grantUnavailable && pk==='billing:readers') throw Error('Billing grant storage unavailable.');
    return data.get(pk,sk);
  }};
  const service=createCompanyService({records,store,adapters:{costReport:async()=>{reportCalls++;return {};}}});
  const owner=(op,args)=>service.execute('owner',op,args);
  const execute=(op,args)=>service.execute(employee.id,op,args);
  await owner('cost.access.set',{employeeId:employee.id,allowed:true,requestId:'grant-before-outage'});
  assert.equal((await execute('directory.list',{})).canReadAwsCosts,true);
  grantUnavailable=true;
  const roster=await execute('directory.list',{});
  assert.deepEqual(roster.agents.map(row=>row.id),[employee.id]);
  assert.equal(roster.canReadAwsCosts,false);
  await assert.rejects(execute('cost.report',{}),/Billing grant storage unavailable/);
  const {conversation}=await owner('conversations.dm',{peerId:employee.id});
  await owner('messages.post',{conversationId:conversation.id,text:'Confirm you received the design.',requestId:'owner-brief'});
  assert.equal(await runCompanyPulse({actor:employee,execute,mode:'local',workerId:'local-worker',decide:async ctx=>{
    assert.equal(ctx.canReadAwsCosts,false);
    assert.ok(!ctx.allowed.includes('cost.report'));
    return {op:'reply',input:{text:'Design received.'}};
  }}),'worked');
  const {messages}=await owner('messages.list',{conversationId:conversation.id});
  assert.equal(messages.at(-1).text,'Design received.');
  assert.equal(reportCalls,0);
});
