import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createCompanyService} from '../src/company-service.mjs';
import {createStore} from '../src/store.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {repairRetirements} from '../src/retirement.mjs';
import {runCompanyPulse} from '../src/company-worker.mjs';
import {useCapability} from '../src/company-capabilities.mjs';

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'company-lifecycle-'));
  const store=createStore(dir);
  const records=makeSqliteRecords({filename:join(dir,'company.sqlite')});
  t.after(()=>{records.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const bytes=new Map();
  const service=createCompanyService({store,records,adapters:{blobs:{put:(k,v)=>bytes.set(k,v),get:k=>bytes.get(k)}},
    control:(actor,op,input,permit)=>{
      if(op==='employee.hire')return {employee:store.hireCompanyEmployee(actor,1,input,permit)};
      assert.equal(op,'employee.fire');
      return store.setEmployeeState({...input,operation:'fire',governancePermit:permit});
    }});
  const owner=(op,input={})=>service.execute('owner',op,input);
  const hire=async(role,requestId)=>(await owner('employee.hire',{role,requestId})).employee;
  return {store,records,owner,hire,employee:id=>(op,input={})=>service.execute(id,op,input)};
}

test('only workforce retirement can remove the current chief regardless of job titles',async t=>{
  const {store,owner,hire}=fixture(t);
  const other=await hire('CEO','other');
  const chief=store.ceoId();
  for(const expectedEmployeeIds of [undefined,[chief,other.id]])
    await assert.rejects(owner('employee.fire',{agentId:chief,requestId:'ordinary',expectedEmployeeIds}),{status:409});
  assert.equal(store.setEmployeeState({agentId:chief,requestId:'direct',operation:'fire'}).status,409);
  assert.equal(store.employee(chief).desiredState,'active');
  assert.equal(store.employee(other.id).desiredState,'active');
  await owner('employee.fire',{agentId:other.id,requestId:'remove'});
  assert.equal(store.employee(other.id).desiredState,'fired');
  assert.equal((await hire('Engineer','still-hiring')).managerId,chief);
});

test('dismissal survives interruption before event publication, with a single final outcome and retained history',async t=>{
  const {store,records,owner,hire}=fixture(t);
  const {id}=await hire('Engineer','eng');
  const {conversation}=await owner('conversations.dm',{peerId:id});
  const {message}=await owner('messages.post',{conversationId:conversation.id,requestId:'first',text:'Build a demo'});
  const transact=records.transact;
  records.transact=async changes=>{
    if(changes.some(c=>c.value?.kind==='employee.fired'))throw new Error('Simulated interruption');
    return transact(changes);
  };
  const request={agentId:id,requestId:'exit'};
  await assert.rejects(owner('employee.fire',request),/Simulated interruption/);
  assert.equal(store.employee(id).desiredState,'fired');
  records.transact=transact;
  await repairRetirements(records,store);
  await repairRetirements(records,store);
  await owner('employee.fire',request);
  await owner('employee.fire',{...request,requestId:'another'});
  assert.equal((await records.list('governance:retirements')).items.length,0);
  assert.equal((await owner('activity.timeline',{kind:'employee.fired'})).events.length,1);
  assert.equal((await owner('messages.status',{conversationId:conversation.id,messageId:message.id})).deliveries[0].status,'retired');
  assert.equal((await owner('messages.list',{conversationId:conversation.id})).messages[0].text,'Build a demo');
});

test('promotion requires attributable evidence, preserves the original file version, and expires after revocation',async t=>{
  const {owner,hire,employee}=fixture(t);
  const {id}=await hire('Engineer','eng');
  const command=employee(id);
  const propose=(revision,requestId)=>command('promotion.propose',{employeeId:id,projectId:'project',
    roles:['Tester'],maxDirectReports:1,firstHireCase:'Verify the latest release',requestId,evidenceAgendaRevisions:[revision]});
  await runCompanyPulse({actor:{id},execute:command,mode:'local',decide:()=>({op:'ask.manager',input:{question:'What do I deliver?'}})});
  await assert.rejects(propose(1,'ask'),{status:409});
  const path='projects/test/report.md';
  const save=(expectedRevision,extra={})=>command('agenda.save',{requestId:'save-'+expectedRevision,expectedRevision,
    decision:'Delivered a report',focus:'Report',reason:'Complete',evidence:[path],goals:[],tasks:[],nextWakeAt:null,...extra});
  await save(1);
  await assert.rejects(propose(2,'missing'),{status:409});
  await command('files.write',{path,text:'Verified version',requestId:'report'});
  await save(2,{deferral:{turnId:'a'.repeat(64),reasonCode:'retry_limit'}});
  await assert.rejects(propose(3,'defer'),{status:409});
  await save(3);
  const a=await propose(4,'first'),b=await propose(4,'second');
  assert.equal(a.proposal.artifacts[0].fileVersion,1);
  await owner('files.write',{path,expectedVersion:1,text:'Later edit',requestId:'edit'});
  await owner('promotion.approve',{proposalId:a.proposal.id,requestId:'approve'});
  await owner('grant.revoke',{employeeId:id,requestId:'revoke'});
  await assert.rejects(owner('promotion.approve',{proposalId:b.proposal.id,requestId:'stale'}),{status:409,message:/authority changed/});
  assert.equal((await owner('promotion.list')).proposals.find(p=>p.id===b.proposal.id).status,'expired');
  assert.equal((await command('promotion.list',{proposalId:b.proposal.id})).proposals[0].status,'expired');
  assert.equal((await owner('governance.get',{employeeId:id})).grant.active,false);
});

test('a lead can request a scoped grant and hire on the next turn after the chief reviews the shared proposal ID',async t=>{
  const {store,owner,hire,employee}=fixture(t);
  const chief=store.ceoId(),lead=(await hire('Research lead','lead')).id;
  let time=Date.now();
  const pulse=async (id,decide)=>assert.equal(await runCompanyPulse({actor:store.employee(id),mode:'local',execute:employee(id),decide,now:()=>time}),'worked');
  const path='projects/interviews/research-plan.md';
  assert.equal((await employee(chief)('directory.list')).hiringCapacity.canApprovePromotions,false);
  await owner('policy.set',{requestId:'policy',allowCeoPromotions:true,maxDirectReports:5});
  await pulse(lead,ctx=>{
    assert.ok(!ctx.allowed.includes('employee.hire'));
    if(!ctx.steps.length) return {op:'files.write',input:{path,text:'Recruit first-time users and observe onboarding.'}};
    return {op:'agenda.save',input:{decision:'Published research plan',reason:'Ready for trials',focus:'Recruit',goals:[],tasks:[],
      evidence:[path],nextWakeAt:time+10_000}};
  });
  time+=10_000;
  let proposalId;
  await pulse(lead,ctx=>{
    if(!ctx.steps.length) return {op:'promotion.propose',input:{employeeId:lead,evidenceAgendaRevisions:[ctx.agenda.revision],
      firstHireCase:'Run independent trials',projectId:'interviews',roles:['Facilitator'],maxDirectReports:1}};
    proposalId=ctx.steps[0].result.proposal.id;
    return ctx.steps.length===1 ? {op:'dm.send',input:{peerId:chief,text:proposalId}} : {op:'pass',input:{}};
  });
  await pulse(chief,ctx=>{
    assert.equal(ctx.hiringCapacity.canApprovePromotions,true);
    if(!ctx.steps.length) return {op:'promotion.list',input:{proposalId:ctx.message.text}};
    const [proposal]=ctx.steps[0].result.proposals;
    assert.equal(proposal.id,proposalId);
    assert.equal(proposal.artifacts[0].ref,path);
    if(ctx.steps.length===1) return {op:'promotion.approve',input:{proposalId:proposal.id}};
    assert.equal(ctx.steps[1].result.grant.projectId,'interviews');
    return {op:'reply',input:{text:'Approved. Staff the project.'}};
  });
  await pulse(lead,ctx=>{
    assert.equal(ctx.hiringCapacity.proposalId,proposalId);
    assert.equal(ctx.hiringCapacity.canApprovePromotions,undefined);
    assert.ok(!ctx.allowed.includes('promotion.approve'));
    const {roles,projectId}=ctx.hiringCapacity;
    return ctx.steps.length ? {op:'pass',input:{}} : {op:'employee.hire',input:{role:roles[0],projectId}};
  });
  assert.deepEqual(store.listEmployees().filter(row=>row.managerId===lead).map(row=>row.role),['facilitator']);
});

test('promotion retrieval returns every proposal and keeps case, grant scope and evidence readable within journal limits',async t=>{
  const {store,records,hire,employee}=fixture(t);
  const chief=store.ceoId(),lead=(await hire('Lead','lead')).id,peer=(await hire('CEO','peer')).id;
  const proposals=Array.from({length:42},(_,i)=>({id:'proposal-'+String(i).padStart(2,'0'),status:'pending',employeeId:lead,
    proposedBy:lead,roles:['Designer'],projectId:'site',maxDirectReports:2,firstHireCase:'体'.repeat(2000),
    artifacts:[{revision:2,ref:'site/brief.md',fileVersion:1}]}));
  await records.transact(proposals.map(value=>({pk:'governance:proposals',sk:value.id,expect:null,value})));
  const read=(id,input)=>useCapability('promotion.list',input,{execute:employee(id)});
  const collected=[];
  let after;
  do {
    const page=await read(chief,{after});
    assert.ok(Buffer.byteLength(JSON.stringify(page))<24_000);
    collected.push(...page.proposals);
    assert.notEqual(page.next??'end',after);
    after=page.next;
  } while(after);
  assert.deepEqual(collected,proposals);
  const proposalId=proposals.at(-1).id;
  const list=records.list;
  records.list=(pk,options)=>{assert.notEqual(pk,'governance:proposals');return list(pk,options);};
  assert.deepEqual(await read(chief,{proposalId}),{proposals:[proposals.at(-1)]});
  assert.deepEqual(await read(lead,{proposalId}),{proposals:[proposals.at(-1)]});
  assert.deepEqual(await read(peer,{proposalId}),{proposals:[]});
  assert.deepEqual(await read(peer,{proposalId:'missing'}),{proposals:[]});
  await assert.rejects(read(chief,{proposalId,after:'other'}),{status:400});
});

test('a single oversized proposal can be read across receipts even when its status changes',async t=>{
  const {store,records,hire,employee}=fixture(t);
  const execute=employee(store.ceoId()),lead=(await hire('Lead','lead')).id;
  const revisions=Array.from({length:12},(_,i)=>i+1);
  const details={firstHireCase:'案'.repeat(2000),roles:revisions.map(i=>i+'長'.repeat(118)),
    artifacts:revisions.map(revision=>({revision,ref:'files/'+revision+'-'+'"'.repeat(491),fileVersion:1}))};
  const value={id:'a'.repeat(64),status:'pending',employeeId:lead,proposedBy:lead,projectId:'p'.repeat(160),maxDirectReports:2,
    createdAt:new Date().toISOString(),evidenceAgendaRevisions:revisions,...details};
  const key={pk:'governance:proposals',sk:value.id};
  assert.ok(Buffer.byteLength(JSON.stringify(value))>23_000);
  await records.transact([{...key,expect:null,value}]);
  const grant={active:true,employeeId:lead,proposalId:value.id,roles:value.roles,projectId:value.projectId};
  const receipt=await useCapability('promotion.approve',{proposalId:value.id},{
    call:async()=>({proposal:{...value,status:'approved'},grant})});
  assert.deepEqual(receipt.grant,grant);
  assert.equal(receipt.proposal.id,value.id);
  assert.match(receipt.detail,/promotion\.list/);
  let input={},text='';
  do {
    const page=await useCapability('promotion.list',input,{execute});
    assert.ok(Buffer.byteLength(JSON.stringify(page))<24_000);
    const [proposal]=page.proposals;
    assert.equal(proposal.status,text ? 'approved' : 'pending');
    if(!text) await records.transact([{...key,expect:1,value:{...value,status:'approved'}}]);
    text+=proposal.details;
    input=proposal.next;
  } while(input);
  assert.deepEqual(JSON.parse(text),details);
});

test('one directory snapshot shares the chief and grant reads across a hundred employees',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const people=Array.from({length:100},(_,i)=>({id:'e'+i,handle:'person'+i,isCeo:i===0,desiredState:'active',generation:1}));
  await records.transact([{pk:'governance:grants',sk:'e2',expect:null,value:{active:true,proposalId:'approved'}}]);
  let chiefs=0,grants=0;
  const origList=records.list,origGet=records.get;
  records.list=async(pk,input)=>{if(pk==='governance:grants')grants++;return origList(pk,input);};
  records.get=async(pk,sk)=>{if(pk==='governance:grants')grants++;return origGet(pk,sk);};
  const store={employee:id=>people.find(p=>p.id===id),listEmployees:()=>people,ceoId:()=>{chiefs++;return 'e0';}};
  const {agents}=await createCompanyService({store,records}).execute('e0','directory.list',{});
  assert.deepEqual(agents.filter(p=>p.canHire).map(p=>p.id),['e0','e2']);
  assert.deepEqual({chiefs,grants},{chiefs:1,grants:1});
});

test('retirement repair passes repeatedly failing batches and reaches later employees',async t=>{
  const {store,records}=fixture(t);
  await records.transact(Array.from({length:5},(_,i)=>({pk:'governance:retirements',sk:'job-'+i,
    expect:null,value:{actor:'owner',root:null,requestId:'retire-'+i,affected:['retired-'+i],at:Date.now()}})));
  const transact=records.transact;
  records.transact=async changes=>{
    if(changes.some(c=>c.value?.kind==='employee.fired' && c.value.employeeId!=='retired-4')) throw new Error('Temporary outage');
    return transact(changes);
  };
  await repairRetirements(records,store);
  await repairRetirements(records,store);
  assert.equal((await records.list('governance:retirements')).items.length,4);
  assert.equal((await records.list('company-events')).items[0].employeeId,'retired-4');
});
