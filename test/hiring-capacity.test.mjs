import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCompanyService } from '../src/company-service.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { createEmployeeFactory } from '../src/factory.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { createStore } from '../src/store.mjs';

function company(t,employeeLimit) {
  const dir=mkdtempSync(join(tmpdir(),'hiring-'));
  const store=createStore(dir,{employeeLimit});
  const records=makeSqliteRecords({filename:join(dir,'company.sqlite')});
  t.after(()=>{records.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const service=createCompanyService({store,records,control(actor,op,input,permit) {
    assert.equal(op,'employee.hire');
    return {employee:store.hireCompanyEmployee(actor,1,input,permit)};
  }});
  const run=(actor,op,input={})=>service.execute(actor,op,{requestId:randomUUID(),...input});
  const policy=maxDirectReports=>run('owner','policy.set',{maxDirectReports,allowCeoPromotions:true});
  async function pulse(actor,decide) {
    const {conversation}=await run('owner','conversations.dm',{peerId:actor});
    await run('owner','messages.post',{conversationId:conversation.id,text:'Staff the project.'});
    const result=await runCompanyPulse({actor:store.employee(actor),mode:'local',decide,
      execute:(op,input)=>service.execute(actor,op,input)});
    assert.equal(result,'worked');
  }
  return {run,pulse,policy,store,records};
}

test('a saved three-report policy can be lifted without rebooting or replacing the chief', async t=>{
  const {run,policy}=company(t,100);
  await policy(3);
  const hire=() => run('ceo','employee.hire',{role:'Engineer'});
  for (let n=0;n<3;n++) await hire();
  await assert.rejects(hire(),{code:'DIRECT_REPORT_LIMIT'});
  await policy(100);
  await hire();
  const {hiringCapacity}=await run('ceo','directory.list');
  assert.deepEqual(hiringCapacity,{headcount:5,employeeLimit:100,directReports:4,directReportLimit:100,remainingHires:95,canApprovePromotions:true});
  assert.equal((await run('owner','policy.get')).policy.allowCeoPromotions,true);
});

test('a single turn sees updated staff and distinguishes a direct-report rejection from full headcount',async t=>{
  const {pulse,policy,store}=company(t,3);
  await policy(1);
  const states=[];
  await pulse('ceo',ctx=>{
    states.push(ctx);
    if(ctx.steps.length===1) assert.equal(ctx.directory[1].id,ctx.steps[0].result.employee.id);
    return ctx.steps.length<2 ? {op:'employee.hire',input:{role:'Engineer'}} : {op:'pass',input:{}};
  });
  assert.deepEqual(states[0].hiringCapacity,{headcount:1,employeeLimit:3,directReports:0,directReportLimit:1,remainingHires:1,canApprovePromotions:true});
  assert.equal(states[1].hiringCapacity.remainingHires,0);
  assert.equal(states[2].steps[1].result.code,'DIRECT_REPORT_LIMIT');
  await policy(100);
  const next=[];
  await pulse('ceo',ctx=>{
    next.push(ctx);
    return ctx.steps.length<2 ? {op:'employee.hire',input:{role:'Designer'}} : {op:'pass',input:{}};
  });
  assert.deepEqual(next[0].hiringCapacity,{headcount:2,employeeLimit:3,directReports:1,directReportLimit:100,remainingHires:1,canApprovePromotions:true});
  assert.equal(next[1].hiringCapacity.remainingHires,0);
  assert.equal(next[2].steps[1].result.code,'EMPLOYEE_LIMIT');
  assert.equal(store.listEmployees().length,3);
});

test('a resident leader sees and can use a delegated grant immediately without a promotion or role convention',async t=>{
  const {run,pulse}=company(t,10);
  await run('owner','policy.set',{maxDirectReports:5,allowCeoPromotions:false,allowHiringDelegation:true});
  const projectId='journal';
  let head,lead;
  await pulse('ceo',ctx=>{
    assert.equal(ctx.hiringCapacity.canDelegateHiring,true);
    assert.equal(ctx.hiringCapacity.canApprovePromotions,false);
    if (!ctx.steps.length) return {op:'employee.hire',input:{role:'Bureau head',projectId,
      hiringRoles:['Field lead','Reporter'],maxDirectReports:3,delegationDepth:1}};
    head=ctx.steps[0].result.employee;
    assert.equal(ctx.directory.find(p=>p.id===head.id).canHire,true);
    return {op:'pass',input:{}};
  });
  await pulse(head.id,ctx=>{
    assert.equal(ctx.hiringCapacity.canDelegateHiring,true);
    assert.equal(ctx.hiringCapacity.delegationDepth,1);
    assert.equal(ctx.hiringCapacity.projectId,projectId);
    assert.deepEqual(ctx.hiringCapacity.roles,['field lead','reporter']);
    assert.ok(ctx.allowed.includes('grant.revoke'));
    assert.ok(!ctx.allowed.includes('promotion.approve'));
    const input={role:'Field lead',projectId,hiringRoles:['Reporter'],maxDirectReports:1};
    if(!ctx.steps.length) return {op:'employee.hire',input:{...input,delegationDepth:1}};
    assert.equal(ctx.steps[0].result.code,'HIRING_DELEGATION_LIMIT');
    if(ctx.steps.length===1) return {op:'employee.hire',input};
    lead=ctx.steps[1].result.employee;
    assert.equal(ctx.hiringCapacity.remainingHires,2);
    return {op:'pass',input:{}};
  });
  await pulse(lead.id,ctx=>{
    assert.equal(ctx.hiringCapacity.canDelegateHiring,undefined);
    assert.equal(ctx.hiringCapacity.delegationDepth,0);
    const input={role:'Reporter',projectId};
    if(!ctx.steps.length) return {op:'employee.hire',input:{...input,hiringRoles:['Reporter'],maxDirectReports:1}};
    assert.equal(ctx.steps[0].result.code,'HIRING_DELEGATION_DENIED');
    if(ctx.steps.length===1) return {op:'employee.hire',input};
    const employeeId=ctx.steps[1].result.employee.id;
    assert.equal(ctx.directory.find(p=>p.id===employeeId).canHire,false);
    assert.equal(ctx.hiringCapacity.remainingHires,0);
    return {op:'pass',input:{}};
  });
});

test('capacity follows the narrower grant or policy and counts paused staff until dismissed',async t=>{
  const {run,store,records,policy,pulse}=company(t,10);
  const {employee:lead}=await run('ceo','employee.hire',{role:'Coordinator'});
  const roster=actor=>run(actor,'directory.list');
  assert.equal((await roster(lead.id)).hiringCapacity,undefined);
  await records.transact([{pk:'governance:grants',sk:lead.id,expect:null,value:{
    proposalId:'approved',employeeId:lead.id,active:true,roles:['editor'],projectId:'journal',maxDirectReports:2,
  }}]);
  const capacity=async()=> (await roster(lead.id)).hiringCapacity;
  assert.deepEqual(await capacity(),{projectId:'journal',roles:['editor'],proposalId:'approved',directReports:0,directReportLimit:2,
    headcount:2,employeeLimit:10,remainingHires:2});
  const outside=[];
  await pulse(lead.id,ctx=>{
    if(!ctx.steps.length) return {op:'employee.hire',input:{projectId:'other',role:'Editor'}};
    outside.push(ctx.steps[0].result);
    return {op:'pass',input:{}};
  });
  assert.equal(outside[0].code,'HIRING_GRANT_SCOPE');
  const {employee:editor}=await run(lead.id,'employee.hire',{projectId:'journal',role:'Editor'});
  const state=operation=>store.setEmployeeState({operation,agentId:editor.id,requestId:randomUUID()});
  assert.equal(state('pause').ok,true);
  await policy(1);
  assert.deepEqual(await capacity(),{projectId:'journal',roles:['editor'],proposalId:'approved',directReports:1,directReportLimit:1,
    headcount:3,employeeLimit:10,remainingHires:0});
  assert.equal(state('fire').ok,true);
  assert.equal((await capacity()).remainingHires,1);
  await run('ceo','grant.revoke',{employeeId:lead.id});
  assert.equal(await capacity(),undefined);
  await assert.rejects(run(lead.id,'employee.hire',{projectId:'journal',role:'Editor'}),{code:'HIRING_GRANT_INACTIVE'});
});

test('the hosted broker reports the current company limit and preserves the reason for a rejected hire',async t=>{
  const {records,store,run,policy}=company(t,8);
  await policy(1);
  await run('ceo','employee.hire',{role:'Coordinator'});
  const capability='test-only';
  const state={company:async()=>({enabled:true,epoch:1,employeeLimit:6,deployment:{revision:'test'}}),
    run:async()=>({capability,epoch:1,revision:'test',stage:'started',generation:1,arn:'test'})};
  const factory=createEmployeeFactory({state,recordsFor:()=>records,config:{employeeLimit:100},
    store:{...store,employee:id=>({...store.employee(id),taskArn:'test',taskGeneration:1})}});
  const invoke=(op,input={})=>factory.manager({callerId:'ceo',taskArn:'test',generation:1,capability,
    operation:'company',requestId:randomUUID(),command:{op,input}});
  const {ok,result}=await invoke('directory.list');
  assert.equal(ok,true);
  assert.equal(result.hiringCapacity.employeeLimit,6);
  assert.equal(result.hiringCapacity.remainingHires,0);
  const denied=await invoke('employee.hire',{requestId:randomUUID(),role:'Editor'});
  assert.equal(denied.code,'DIRECT_REPORT_LIMIT');
});
