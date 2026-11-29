import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createGovernance } from '../src/company-governance.mjs';
import { createStore } from '../src/store.mjs';
import { createCloudStore } from '../src/cloud-store.mjs';
import { makeSqliteRecords,makeDynamoRecords } from '../src/foundation-records.mjs';

async function verify({records,store,hireNative,fireNative,bind}) {
  const service = createGovernance({records,store});
  const command = (actor,op,input={})=>service.execute(actor,op,input);
  const hire = (actor,input,hook) => service.hire(actor,input,async permit=>{
    await hook?.();
    return {employee:await hireNative(actor,input,permit)};
  });
  const policy = {maxDirectReports:4,allowCeoPromotions:true};
  const initial = await command('owner','governance.get');
  assert.deepEqual(Object.keys(initial).sort(),['grant','policy']);
  assert.equal(initial.grant.active,true);
  await assert.rejects(command('ceo','policy.set',{requestId:'elevate'}),{status:403});
  const retired = {employeeId:'ceo',availableCents:0,reservedCents:789,spentCents:20};
  await records.transact([
    {pk:'governance:budgets',sk:'ceo',expect:null,value:retired},
    {pk:'governance:policy',sk:'company',expect:null,value:{revision:0,allowCeoPromotions:false,maxDirectReports:4,totalBudgetCents:0,maxAllocationCents:0}},
  ]);
  const saved=await command('owner','policy.set',{requestId:'mandate',...policy});
  assert.deepEqual(saved.policy,{revision:1,...policy});
  assert.equal((await records.get('governance:policy','company')).totalBudgetCents,0);
  for (const op of ['budget.get','budget.allocate','budget.reclaim','budget.reserve','budget.settle','budget.release'])
    await assert.rejects(command('owner',op,{requestId:'removed-route'}),{status:404});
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
  await assert.rejects(hire(eng.id,qa),{status:403});
  const proposal = {requestId:'qa-case',employeeId:eng.id,evidenceTaskIds:['tested'],firstHireCase:'Verify weekly weather deployments against the published acceptance criteria.',
    projectId:'weather',roles:['QA'],maxDirectReports:1};
  await assert.rejects(command(eng.id,'promotion.propose',proposal),{status:409});
  await records.transact([{pk:'work:tasks',sk:'tested',expect:null,value:{id:'tested',assigneeId:eng.id,goalId:'weather-goal',status:'done',review:{decision:'accept'},evidence:['recorded test results']}}]);
  const proposed = await command(eng.id,'promotion.propose',proposal);
  await assert.rejects(command(eng.id,'promotion.approve',{requestId:'self',proposalId:proposed.proposal.id}),{status:403});
  const approved = await command('ceo','promotion.approve',{requestId:'within-policy',proposalId:proposed.proposal.id,taskId:'tested'});
  assert.deepEqual(approved.grant,{employeeId:eng.id,active:true,projectId:'weather',roles:['qa'],maxDirectReports:1,proposalId:proposed.proposal.id});
  assert.equal(await service.canHire(eng.id),true);
  await assert.rejects(hire(eng.id,{...qa,projectId:'salaries'}),{status:403});
  await assert.rejects(hire(eng.id,{...qa,role:'CFO'}),{status:403});
  await assert.rejects(service.hire(eng.id,qa,async permit=>({employee:await hireNative(eng.id,{...qa,role:'CFO'},permit)})),{status:403});
  const attempts = await Promise.allSettled([hire(eng.id,qa),hire(eng.id,{...qa,requestId:'racing-qa'})]);
  assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1);
  const child = attempts.find(r=>r.status==='fulfilled').value.employee;
  await bind(child.id);
  assert.equal(child.managerId,eng.id);
  assert.equal(await service.canHire(child.id),false);
  assert.equal(await records.get('governance:budgets',child.id),null);
  const history = await records.get('governance:budgets','ceo');
  assert.deepEqual(history,{pk:'governance:budgets',sk:'ceo',version:1,...retired});
  const target = {requestId:'terminate',agentId:child.id};
  await service.fire(eng.id,target,async permit=>({employee:await fireNative(eng.id,target,permit)}));
  let revoked = false;
  await assert.rejects(hire(eng.id,{...qa,requestId:'revocation-race'},async()=>{
    if (!revoked) { revoked=true; await command('owner','grant.revoke',{requestId:'revoke',employeeId:eng.id}); }
  }),{status:403});
  assert.equal((await store.employee(eng.id)).desiredState,'active');
  assert.equal(await service.canHire(eng.id),false);
  assert.equal((await store.listEmployees()).length,3);
  await assert.rejects(Promise.resolve().then(()=>hireNative('ceo',{role:'Unmetered',requestId:'raw'},undefined)));
  await assert.rejects(Promise.resolve().then(()=>hireNative(eng.id,{role:'QA',requestId:'fake'},{})));
  assert.equal((await store.listEmployees()).length,3);
  await command('owner','policy.set',{requestId:'restrict',maxDirectReports:1,allowCeoPromotions:false});
  await command('owner','grant.revoke',{requestId:'stop-ceo',employeeId:'ceo'});
  await assert.rejects(hire('ceo',{...request,requestId:'while-revoked'}),{status:403});
  await command('owner','grant.restore',{requestId:'restore-ceo',employeeId:'ceo'});
  assert.equal(await service.canHire('ceo'),true);
  const auditable = (await records.list('company-events',{limit:100})).items;
  const approval = auditable.find(e=>e.kind==='promotion.approve'), grantedHire=auditable.find(e=>e.kind==='employee.hire' && e.actor===eng.id);
  for (const event of [approval,grantedHire]) {
    assert.equal(event.grantId,proposed.proposal.id); assert.equal(event.projectId,'weather');
    assert.equal(event.policyVersion,1); assert.equal(event.taskId,'tested');
  }
  assert.equal(grantedHire.managerId,eng.id);
  assert.ok(auditable.every(event=>!event.kind.startsWith('budget.') && event.amountCents===undefined));
  assert.equal((await command('owner','policy.get')).policy.revision,2);
  assert.doesNotMatch(JSON.stringify(auditable),/Verify weekly weather deployments|recorded test results/);
}

test('SQLite directory and governance commit promotion, hiring and revocation independently of retired balances',async()=>{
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
test('DynamoDB directory, binding and grant commit in the same transaction',{skip:!endpoint},async()=>{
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
