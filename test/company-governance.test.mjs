import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createAgenda } from '../src/company-agenda.mjs';
import { createGovernance, employmentWrites } from '../src/company-governance.mjs';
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
  const agenda=createAgenda({records,employee:id=>store.employee(id)});
  const revisionProposal={...proposal,evidenceTaskIds:[],evidenceAgendaRevisions:[1],requestId:'personal-work'};
  await assert.rejects(command(eng.id,'promotion.propose',revisionProposal),{status:409});
  const update={requestId:'evidence',expectedRevision:0,focus:'Finished delivery.',goals:[],tasks:[],nextWakeAt:null,
    decision:'Delivered the requested change.',reason:'The tests passed.',evidence:['projects/weather/report.md']};
  const file={path:update.evidence[0],revision:1,authorId:eng.id,size:90,updatedAt:new Date().toISOString()};
  await records.transact([{pk:'file-index',sk:file.path,expect:null,value:file}]);
  await agenda.execute(eng.id,'agenda.save',update);
  assert.deepEqual((await command(eng.id,'promotion.propose',revisionProposal)).proposal.evidenceAgendaRevisions,[1]);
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
  await verifyDelegation({command,hire,service,records,store,bind});
}

async function verifyDelegation({command,hire,service,records,store,bind}) {
  const projectId='almanac',policy={maxDirectReports:5,allowCeoPromotions:false};
  const leader={requestId:'desk',projectId,role:'Bureau head',hiringRoles:['Field lead',' Reporter '],maxDirectReports:2,delegationDepth:1};
  const activate={...policy,allowHiringDelegation:true,requestId:'delegation-on'};
  await assert.rejects(hire('ceo',leader),{code:'HIRING_DELEGATION_DENIED'});
  await assert.rejects(command('ceo','policy.set',activate),{status:403});
  await assert.rejects(command('owner','policy.set',{...activate,allowHiringDelegation:'yes'}),{status:400});
  await command('owner','policy.set',activate);
  const {policy:updated}=await command('owner','policy.set',{requestId:'legacy-policy-form',...policy});
  assert.equal(updated.allowHiringDelegation,true);
  for (const invalid of [{projectId:undefined},{projectId:'*'},{hiringRoles:undefined},{maxDirectReports:undefined},{hiringRoles:['*']},{maxDirectReports:6}])
    await assert.rejects(hire('ceo',{...leader,...invalid}),{code:'HIRING_DELEGATION_LIMIT'});
  const {employee:head}=await hire('ceo',leader);
  await bind(head.id);
  assert.equal((await hire('ceo',leader)).employee.id,head.id);
  await assert.rejects(hire('ceo',{...leader,delegationDepth:2}),{status:409});
  const {grant}=await command(head.id,'governance.get');
  assert.deepEqual(grant.roles,['field lead','reporter']);
  assert.equal(grant.grantedBy,'ceo');
  assert.equal(grant.delegationDepth,1);
  const sub={requestId:'field',role:'Field lead',projectId,hiringRoles:['Reporter'],maxDirectReports:1};
  for (const invalid of [{hiringRoles:['Writer']},{delegationDepth:1},{maxDirectReports:3}])
    await assert.rejects(hire(head.id,{...sub,...invalid}),{code:'HIRING_DELEGATION_LIMIT'});
  await assert.rejects(hire(head.id,{...sub,projectId:'elsewhere'}),{code:'HIRING_GRANT_SCOPE'});
  const {employee:lead}=await hire(head.id,sub);
  await bind(lead.id);
  assert.equal((await command(lead.id,'governance.get')).grant.delegationDepth,0);
  await assert.rejects(hire(lead.id,{...sub,role:'Reporter'}),{code:'HIRING_DELEGATION_DENIED'});
  const {employee:reporter}=await hire(lead.id,{requestId:'press',role:'Reporter',projectId});
  assert.equal(await service.canHire(reporter.id),false);
  const events=(await records.list('company-events',{limit:100})).items;
  assert.equal(events.filter(e=>e.kind==='grant.delegated' && e.grantId===grant.grantId && e.employeeId===head.id).length,1);
  assert.equal(events.find(e=>e.kind==='employee.hire' && e.employeeId===lead.id).grantId,grant.grantId);

  // An owner opt-out between authorization and commit aborts both employee and grant.
  const before=await store.listEmployees();
  await assert.rejects(hire(head.id,{...sub,requestId:'second'},()=>command('owner','policy.set',
    {...policy,allowHiringDelegation:false,requestId:'delegation-off'})),{code:'HIRING_DELEGATION_DENIED'});
  assert.equal((await store.listEmployees()).length,before.length);
  assert.equal((await records.list('company-events',{limit:100})).items.filter(e=>e.kind==='grant.delegated').length,2);
  assert.equal(await service.canHire(head.id),true);
  await command(head.id,'grant.revoke',{employeeId:lead.id,requestId:'withdraw'});
  assert.equal(await service.canHire(lead.id),false);
  assert.equal((await store.employee(lead.id)).desiredState,'active');

  // Later evidence-based promotion cannot silently restore a retired delegation depth.
  await command('owner','grant.revoke',{employeeId:head.id,requestId:'revoke-head'});
  await command('owner','policy.set',{...activate,requestId:'delegation-restored'});
  await records.transact([{pk:'work:tasks',sk:'edited',expect:null,value:{assigneeId:head.id,status:'done',review:{decision:'accept'},evidence:['edition']}}]);
  const {proposal}=await command(head.id,'promotion.propose',{requestId:'evidence-case',employeeId:head.id,evidenceTaskIds:['edited'],
    firstHireCase:'Staff the second edition.',projectId,roles:leader.hiringRoles,maxDirectReports:2});
  const {grant:promoted}=await command('owner','promotion.approve',{requestId:'evidence-approval',proposalId:proposal.id});
  assert.deepEqual((await command(head.id,'governance.get')).grant,promoted);
  await assert.rejects(hire(head.id,{...sub,requestId:'retry-delegation'}),{code:'HIRING_DELEGATION_DENIED'});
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

test('a freshly commissioned executive can delegate a bounded hire without inheriting the previous executive’s grant',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const chief='e-new-chief', old='ceo', cto='e-cto', engineer='e-swe', impersonator='e-impostor';
  const roster=new Map();
  function add(id,role,managerId) {
    const employee={id,role,managerId,desiredState:'active'};
    roster.set(id,employee); return employee;
  }
  add(chief,'Chief Executive Officer',null);
  add(old,'CEO',null);
  add(impersonator,'CEO',null);
  const store={employee:async id=>roster.get(id),ceoId:async()=>chief,listEmployees:async()=>[...roster.values()]};
  const service=createGovernance({records,store});
  const cmd=service.execute;
  const hire=(actor,input,id)=>service.hire(actor,input,async permit=>{
    assert.equal(await records.transact(employmentWrites(permit,actor,'employee.hire',id,input,chief)),true);
    return {employee:add(id,input.role,actor==='owner' ? chief : actor)};
  });
  await records.transact([{pk:'governance:grants',sk:old,expect:null,value:{employeeId:old,active:true,roles:['*'],projectId:'*'}}]);
  const {grant}=await cmd('owner','governance.get');
  assert.equal(grant.employeeId,chief);
  assert.equal(grant.active,true);
  assert.equal(await service.canHire(old),false);
  assert.equal(await service.canHire(impersonator),false);
  const projectId='fresh-project', first={role:'CTO',projectId,requestId:'staff-cto'};
  for (const actor of [old,impersonator]) {
    await assert.rejects(hire(actor,first,cto),{status:403});
    assert.throws(()=>employmentWrites(undefined,actor,'employee.hire',cto,first,chief),{status:403});
  }
  assert.throws(()=>employmentWrites(undefined,chief,'employee.hire',cto,first,chief),{status:403});
  await cmd('owner','policy.set',{allowCeoPromotions:true,maxDirectReports:1,requestId:'mandate'});
  await assert.rejects(service.hire(chief,first,async permit=>{
    employmentWrites(permit,chief,'employee.hire',cto,first,'other-chief');
  }),{code:'GOVERNANCE_CHANGED'});
  assert.equal((await hire(chief,first,cto)).employee.managerId,chief);
  assert.equal(await service.canHire(cto),false);
  await records.transact([{pk:'work:tasks',sk:'spec',expect:null,value:{id:'spec',assigneeId:cto,status:'done',review:{decision:'accept'},evidence:['accepted specification']}}]);
  const {proposal}=await cmd(cto,'promotion.propose',{employeeId:cto,evidenceTaskIds:['spec'],firstHireCase:'Implement the accepted specification.',projectId,roles:['Software Engineer'],maxDirectReports:1,requestId:'proposal'});
  const approve={proposalId:proposal.id,requestId:'approve'};
  for (const actor of [old,impersonator,cto]) await assert.rejects(cmd(actor,'promotion.approve',approve),{status:403});
  await cmd(chief,'promotion.approve',approve);
  const next={role:'Software Engineer',projectId,requestId:'staff-swe'};
  await assert.rejects(hire(cto,{...next,projectId:'other'},engineer),{status:403});
  assert.equal((await hire(cto,next,engineer)).employee.managerId,cto);
  assert.equal(await service.canHire(engineer),false);
  await cmd('owner','grant.revoke',{employeeId:chief,requestId:'revoke'});
  assert.equal(await service.canHire(chief),false);
  await assert.rejects(cmd('owner','grant.restore',{employeeId:old,requestId:'restore-old'}),{status:403});
  await cmd('owner','grant.restore',{employeeId:chief,requestId:'restore'});
  assert.equal(await service.canHire(chief),true);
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
  const promote=async (actor,role)=>{
    const task='accepted-'+actor;
    await records.transact([{pk:'work:tasks',sk:task,expect:null,value:{id:task,assigneeId:actor,status:'done',review:{decision:'accept'},evidence:['test']}}]);
    const {proposal}=await service.execute(actor,'promotion.propose',{employeeId:actor,requestId:'propose',projectId:'demo',
      roles:[role],maxDirectReports:1,evidenceTaskIds:[task],firstHireCase:'Need a second reader.'});
    await service.execute('owner','promotion.approve',{requestId:'approve-'+actor,proposalId:proposal.id});
  };
  const head=await hire('ceo','Editor'), peer=await hire('ceo','Designer');
  await promote(head.id,'Lead');
  const lead=await hire(head.id,'Lead');
  await promote(lead.id,'Reader');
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
