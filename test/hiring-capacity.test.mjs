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
  async function pulse(actor,decide) {
    const {conversation}=await run('owner','conversations.dm',{peerId:actor});
    await run('owner','messages.post',{conversationId:conversation.id,text:'Staff the project.'});
    const result=await runCompanyPulse({actor:store.employee(actor),mode:'local',decide,
      execute:(op,input)=>service.execute(actor,op,input)});
    assert.equal(result,'worked');
  }
  return {run,pulse,store,records};
}

test('obsolete promotion operations and per-manager limits are retired, including on upgrade', async t=>{
  const {run,records}=company(t,100);
  await records.transact([{pk:'governance:policy',sk:'company',expect:null,value:{maxDirectReports:1,allowCeoPromotions:true}}]);
  for(const op of ['policy.get','policy.set','governance.get','promotion.list','promotion.propose','promotion.approve','grant.revoke','grant.restore'])
    await assert.rejects(run('owner',op),{status:404});
  for (let n=0;n<4;n++) await run('ceo','employee.hire',{role:'Engineer'});
  const {hiringCapacity}=await run('ceo','directory.list');
  assert.deepEqual(hiringCapacity,{headcount:5,employeeLimit:100,directReports:4,remainingHires:95});
  await assert.rejects(run('ceo','employee.hire',{role:'Lead',hiringRoles:['Engineer']}),{status:400});
});

test('the employee sees updated headcount after each hire and can replan when the company is full',async t=>{
  const {pulse,store}=company(t,3);
  const states=[];
  await pulse('ceo',ctx=>{
    states.push(ctx);
    if(ctx.steps.length===1) assert.equal(ctx.directory[1].id,ctx.steps[0].result.employee.id);
    return ctx.steps.length<3 ? {op:'employee.hire',input:{role:'Engineer'}} : {op:'pass',input:{}};
  });
  assert.deepEqual(states[0].hiringCapacity,{headcount:1,employeeLimit:3,directReports:0,remainingHires:2});
  assert.equal(states[1].hiringCapacity.remainingHires,1);
  assert.equal(states[2].hiringCapacity.remainingHires,0);
  assert.equal(states[3].steps[2].result.code,'EMPLOYEE_LIMIT');
  assert.equal(store.listEmployees().length,3);
});

test('each new report can recruit on its first pulse without approval, project or title restrictions',async t=>{
  const {pulse}=company(t,10);
  let actor='ceo';
  for (const role of ['New starter','Chief executive','Archivist','Team lead']) {
    const manager=actor;
    await pulse(manager,ctx=>{
      assert.ok(ctx.allowed.includes('employee.hire'));
      assert.equal(ctx.allowed.includes('employee.fire'),ctx.steps.length>0);
      assert.ok(!ctx.allowed.some(op=>/^(grant|promotion|governance|policy)[.]/.test(op)));
      if(!ctx.steps.length) return {op:'employee.hire',input:{role}};
      const hire=ctx.steps[0].result.employee;
      assert.equal(hire.managerId,manager);
      assert.equal(hire.canHire,true);
      assert.equal(hire.isCeo,false);
      actor=hire.id;
      return {op:'pass',input:{}};
    });
  }
});

test('paused staff count toward the company limit, dismissal frees capacity',async t=>{
  const {run,store}=company(t,3);
  const {employee:lead}=await run('ceo','employee.hire',{role:'Reporter'});
  const {employee:writer}=await run(lead.id,'employee.hire',{role:'Writer'});
  const state=operation=>store.setEmployeeState({operation,agentId:writer.id,requestId:randomUUID()});
  assert.equal(state('pause').employee.canHire,false);
  assert.deepEqual((await run(lead.id,'directory.list')).hiringCapacity,{headcount:3,employeeLimit:3,directReports:1,remainingHires:0});
  await assert.rejects(run(writer.id,'employee.hire',{role:'Associate'}),{status:403});
  await assert.rejects(run('owner','employee.hire',{role:'Associate'}),{code:'EMPLOYEE_LIMIT'});
  assert.equal(state('fire').ok,true);
  assert.equal((await run(lead.id,'directory.list')).hiringCapacity.remainingHires,1);
  assert.equal((await run(lead.id,'employee.hire',{role:'Associate'})).employee.managerId,lead.id);
});

test('the hosted broker reports the current company limit',async t=>{
  const {records,store,run}=company(t,8);
  await run('ceo','employee.hire',{role:'Coordinator'});
  const capability='test-only';
  const state={company:async()=>({enabled:true,epoch:1,employeeLimit:2,deployment:{revision:'test'}}),
    run:async()=>({capability,epoch:1,revision:'test',stage:'started',generation:1,arn:'test'})};
  const factory=createEmployeeFactory({state,recordsFor:()=>records,config:{employeeLimit:100},
    store:{...store,employee:id=>({...store.employee(id),taskArn:'test',taskGeneration:1})}});
  const invoke=(op,input={})=>factory.manager({callerId:'ceo',taskArn:'test',generation:1,capability,
    operation:'company',requestId:randomUUID(),command:{op,input}});
  const {ok,result}=await invoke('directory.list');
  assert.equal(ok,true);
  assert.equal(result.hiringCapacity.employeeLimit,2);
  assert.equal(result.hiringCapacity.remainingHires,0);

});
