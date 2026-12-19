import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createGovernance, employmentWrites } from '../src/company-governance.mjs';
import { createStore } from '../src/store.mjs';
import { createCloudStore } from '../src/cloud-store.mjs';
import { makeSqliteRecords,makeDynamoRecords } from '../src/foundation-records.mjs';

async function verify({records,store,hireNative,fireNative,bind}) {
  const service = createGovernance({records,store});
  const hire = (actor,input,hook) => service.hire(actor,input,async permit=>{
    await hook?.();
    return {employee:await hireNative(actor,input,permit)};
  });
  const retired = {employeeId:'ceo',availableCents:0,reservedCents:789,spentCents:20};
  await records.transact([
    {pk:'governance:budgets',sk:'ceo',expect:null,value:retired},
    {pk:'governance:policy',sk:'company',expect:null,value:{revision:0,allowCeoPromotions:false,maxDirectReports:4,totalBudgetCents:0,maxAllocationCents:0}},
  ]);
  const request = {role:'Engineer',requestId:'new-eng',projectId:'weather'};
  const {employee:eng} = await hire('ceo',request);
  await bind(eng.id);
  assert.equal((await hire('ceo',request)).employee.id,eng.id);
  await assert.rejects(hire('ceo',{...request,role:'Designer'}),{status:409});
  assert.equal(await records.get('governance:budgets',eng.id),null);
  const legacyRequest = {...request,requestId:'committed-before-upgrade'};
  const legacyInput = {...legacyRequest,allocationCents:55};
  const hash = value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const oldReceipt = {signature:hash(Object.fromEntries(Object.entries(legacyInput).sort(([a],[b])=>a<b?-1:a>b?1:0))),
    result:{employeeId:eng.id},audit:{amountCents:55}};
  await records.transact([{pk:'governance:actions:ceo',sk:hash(['employee.hire',legacyRequest.requestId]),expect:null,value:oldReceipt}]);
  assert.equal((await hire('ceo',legacyRequest)).employee.id,eng.id);
  await assert.rejects(hire('ceo',{...legacyRequest,role:'Different role'}),{status:409});
  const qa = {role:'QA',requestId:'hire-qa',projectId:'weather',taskId:'tested'};
  await records.transact([
    {pk:'governance:grants',sk:eng.id,expect:null,value:{active:false,roles:['Analyst'],projectId:'old',maxDirectReports:1}},
    {pk:'work:tasks',sk:'tested',expect:null,value:{id:'tested',assigneeId:eng.id,goalId:'weather-goal',status:'done',review:{decision:'accept'},evidence:['recorded test results']}},
  ]);
  // Stored grants never authorize or block a hire. Process-local permits still
  // bind the actor and exact command to the receipt being committed.
  await assert.rejects(service.hire(eng.id,qa,async permit=>({employee:await hireNative(eng.id,{...qa,role:'CFO'},permit)})),{status:403});
  const [{employee:child},{employee:peer}] = await Promise.all([
    hire(eng.id,qa),hire(eng.id,{role:'CEO',projectId:'other',requestId:'another'}),
  ]);
  for(const person of [child,peer]) {
    assert.equal(person.managerId,eng.id);
    assert.equal(person.canHire,true);
    assert.equal(person.isCeo,false);
    await bind(person.id);
  }
  const {employee:report}=await hire(child.id,{role:'Research partner',requestId:'handoff'});
  const target = {requestId:'terminate',agentId:child.id};
  const fire=actor=>service.fire(actor,target,async permit=>({employee:await fireNative(actor,target,permit)}));
  await assert.rejects(fire(peer.id),{status:403});
  await assert.rejects(fire('ceo'),{status:403});
  assert.deepEqual(new Set((await fire(eng.id)).affected),new Set([child.id,report.id]));
  assert.equal((await store.employee(report.id)).desiredState,'fired');
  assert.equal((await store.employee(peer.id)).desiredState,'active');
  await assert.rejects(hire(report.id,{role:'Artist',requestId:'invalid'}),{status:404});
  await assert.rejects(Promise.resolve().then(()=>hireNative('ceo',{role:'Unaudited',requestId:'raw'},undefined)));
  await assert.rejects(Promise.resolve().then(()=>hireNative(eng.id,{role:'QA',requestId:'fake'},{})));
  assert.equal((await store.listEmployees()).length,5);
  const auditable = (await records.list('company-events',{limit:100})).items;
  const event=auditable.find(e=>e.kind==='employee.hire' && e.employeeId===child.id);
  assert.equal(event.managerId,eng.id);
  assert.equal(event.taskId,'tested');
  assert.equal(event.projectId,'weather');
  assert.equal(event.grantId,undefined);
  assert.equal((await records.get('governance:grants',eng.id)).active,false);
  assert.equal((await records.get('governance:policy','company')).version,1);
  assert.deepEqual(await records.get('governance:budgets','ceo'),{pk:'governance:budgets',sk:'ceo',version:1,...retired});
  assert.doesNotMatch(JSON.stringify(auditable),/recorded test results/);
}

test('SQLite hires and dismissals use current employment and reporting lines regardless of former grants',async()=>{
  const dir = mkdtempSync(join(tmpdir(),'governance-')), store = createStore(dir);
  const records = makeSqliteRecords({filename:join(dir,'company.sqlite')});
  try {
    await verify({store,records,bind:async()=>{},
      hireNative:(actor,input,permit)=>store.hireCompanyEmployee(actor,1,input,permit),
      fireNative:(actor,input,permit)=>store.setEmployeeState({agentId:input.agentId,operation:'fire',requestId:input.requestId,
        callerId:actor,generation:1,governancePermit:permit}).employee});
  } finally { records.close(); store.close(); rmSync(dir,{recursive:true,force:true}); }
});

const endpoint = process.env.PEROTTINO_DDB_TEST_ENDPOINT;
if (endpoint && !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/?$/.test(endpoint)) throw Error('Local DynamoDB endpoint required.');
test('DynamoDB hiring and dismissal commit with binding, directory and audit evidence',{skip:!endpoint},async()=>{
  const raw = new DynamoDBClient({endpoint,region:'us-east-1',credentials:{accessKeyId:'test',secretAccessKey:'test'}});
  const client = DynamoDBDocumentClient.from(raw), tableName = 'governance-'+randomUUID();
  await raw.send(new CreateTableCommand({TableName:tableName,BillingMode:'PAY_PER_REQUEST',
    AttributeDefinitions:['pk','sk'].map(AttributeName=>({AttributeName,AttributeType:'S'})),
    KeySchema:[{AttributeName:'pk',KeyType:'HASH'},{AttributeName:'sk',KeyType:'RANGE'}]}));
  const store = createCloudStore({tableName,client}), records = makeDynamoRecords({tableName,client});
  const binding = id=>({agentId:id,generation:1,taskArn:'arn:test:'+id});
  const bind = async id=>assert.equal(await store.bindEmployeeTask(binding(id)),true);
  try {
    await store.ensureCEO(); await bind('ceo');
    await verify({records,store,bind,hireNative:(actor,input,governancePermit)=>store.hireEmployee({
      callerId:actor,binding:binding(actor),companyGate:false,governancePermit,role:input.role,requestId:input.requestId,
      name:'Employee '+input.requestId,handle:'staff-'+input.requestId,generatedIdentity:true}),
      fireNative:(actor,input,governancePermit)=>store.setEmployeeState({callerId:actor,binding:binding(actor),companyGate:false,
        governancePermit,desiredState:'fired',requestId:input.requestId,agentId:input.agentId})});
  } finally { await raw.send(new DeleteTableCommand({TableName:tableName})); raw.destroy(); }
});

test('a commissioned executive has a stable identity regardless of titles or legacy grants',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const chief='e-new-chief', old='ceo', cto='e-cto', engineer='e-swe', impersonator='e-impostor';
  const roster=new Map();
  function add(id,role,managerId) {
    const employee={id,role,managerId,desiredState:'active'};
    roster.set(id,employee); return employee;
  }
  add(chief,'Chief Executive Officer',null);
  add(old,'CEO',null).desiredState='fired';
  add(impersonator,'CEO',chief);
  const store={employee:async id=>roster.get(id),ceoId:async()=>chief,listEmployees:async()=>[...roster.values()]};
  const service=createGovernance({records,store});
  const hire=(actor,input,id)=>service.hire(actor,input,async permit=>{
    assert.equal(await records.transact(employmentWrites(permit,actor,'employee.hire',id,input,chief)),true);
    return {employee:add(id,input.role,actor==='owner' ? chief : actor)};
  });
  await records.transact([{pk:'governance:grants',sk:old,expect:null,value:{employeeId:old,active:true,roles:['*'],projectId:'*'}}]);
  const first={role:'CTO',projectId:'fresh-project',requestId:'staff-cto'};
  await assert.rejects(hire(old,first,cto),{status:404});
  assert.throws(()=>employmentWrites(undefined,chief,'employee.hire',cto,first,chief),{status:403});
  await assert.rejects(service.hire(chief,first,async permit=>{
    employmentWrites(permit,chief,'employee.hire',cto,first,'other-chief');
  }),{code:'GOVERNANCE_CHANGED'});
  assert.equal((await hire(chief,first,cto)).employee.managerId,chief);
  const next={role:'Software Engineer',projectId:'other',requestId:'staff-swe'};
  assert.equal((await hire(cto,next,engineer)).employee.managerId,cto);
  await assert.rejects(service.fire(impersonator,{requestId:'fire',agentId:cto},()=>assert.fail('unauthorized')),{status:403});
  await assert.rejects(service.fire('owner',{requestId:'chief',agentId:chief},()=>assert.fail('unauthorized')),{status:409});
  assert.equal((await hire('owner',{requestId:'assistant',role:'Assistant'},'e-assistant')).employee.managerId,chief);
  assert.equal((await records.get('governance:grants',old)).version,1);
});

test('SQLite firing retires exactly the confirmed subtree, including paused descendants, and preserves history',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'manager-retirement-')), store=createStore(dir);
  const records=makeSqliteRecords({filename:join(dir,'company.sqlite')});
  t.after(()=>{ records.close(); store.close(); rmSync(dir,{recursive:true,force:true}); });
  const service=createGovernance({records,store});
  const hire=async (actor,role)=>{
    const input={requestId:'hire-'+role,role,projectId:'demo'};
    return (await service.hire(actor,input,permit=>({employee:store.hireCompanyEmployee(actor,1,input,permit)}))).employee;
  };
  const head=await hire('ceo','Editor'), peer=await hire('ceo','Designer');
  const lead=await hire(head.id,'Lead');
  const last=await hire(lead.id,'Reader');
  store.setEmployeeState({agentId:lead.id,requestId:'pause',operation:'pause'});
  const end=async (actor,ids)=>{
    const input={agentId:head.id,requestId:'end',expectedEmployeeIds:ids};
    return service.fire(actor,input,permit=>store.setEmployeeState({...input,operation:'fire',
      ...(actor!=='owner' && {callerId:actor,generation:1}),governancePermit:permit}));
  };
  const ids=[head.id,lead.id,last.id];
  await assert.rejects(end(peer.id,ids),{status:403});
  await assert.rejects(end('owner',ids.slice(0,2)),{status:409});
  assert.equal(store.employee(head.id).desiredState,'active');
  assert.equal(store.employee(lead.id).desiredState,'paused');
  await end('owner',ids);
  await end('owner',ids);
  assert.deepEqual(ids.map(id=>store.employee(id).generation),[2,3,2]);
  assert.ok(ids.every(id=>store.employee(id).desiredState==='fired'));
  assert.equal(store.employee(last.id).managerId,lead.id);
  assert.equal(store.employee(peer.id).desiredState,'active');
  assert.equal(store.employee('ceo').desiredState,'active');
  assert.equal(store.setEmployeeState({agentId:last.id,requestId:'revive',operation:'resume'}).status,409);
  await assert.rejects(hire(head.id,'Replacement'),{status:404});
});
