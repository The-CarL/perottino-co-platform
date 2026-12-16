import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { capabilitiesFor, useCapability } from '../src/company-capabilities.mjs';
import { checkCompanyDecision, employeeToolHelp } from '../src/company-decisions.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { createStore } from '../src/store.mjs';

const commands=['reorg.propose','reorg.decide','reorg.apply','reorg.get','reorg.list'];
const proposalId='r-'+'1'.repeat(32);

test('reorg commands are discoverable without a hiring grant, with closed inputs and no external mail authority',()=>{
  const agent={id:'worker',canHire:false};
  const allowed=employeeToolHelp(capabilitiesFor({kind:'message',agent}));
  for (const op of commands) {
    assert.ok(allowed[op]);
    assert.ok(!capabilitiesFor({kind:'mail',agent,externalMail:true}).includes(op));
  }
  const proposal={employeeIds:['a','b'],newManagerId:'c',reason:'Share support coverage.'};
  for (const eventDriven of [false,true]) {
    const check=(op,input)=>checkCompanyDecision({op,input},{eventDriven}).input;
    assert.deepEqual(check('reorg.propose',{...proposal,replacesId:null}),proposal);
    assert.deepEqual(check('reorg.propose',{...proposal,replacesId:proposalId}),{...proposal,replacesId:proposalId});
    for (const extra of [{actor:'owner'},{requestId:'fake'},{approverId:'owner'},{employeeIds:[]},{employeeIds:['a','a']},
      {employeeIds:Array.from({length:13},(_,i)=>'id-'+i)},{reason:'x'.repeat(1501)}])
      assert.throws(()=>check('reorg.propose',{...proposal,...extra}));
    for (const decision of ['return','decline']) {
      assert.throws(()=>check('reorg.decide',{proposalId,decision}));
      assert.equal(check('reorg.decide',{proposalId,decision,note:'Explain coverage.'}).decision,decision);
    }
    assert.throws(()=>check('reorg.decide',{proposalId,decision:'apply'}));
    assert.throws(()=>check('reorg.decide',{proposalId,decision:'approve',note:'x'.repeat(1001)}));
    assert.throws(()=>check('reorg.apply',{proposalId,newManagerId:'someone-else'}));
  }
});

test('large reorg receipts preserve the exact moves, reason, decision and all affected employees across pages',async()=>{
  const ids=Array.from({length:100},(_,i)=>String(i).padStart(128,'a'));
  const proposal={id:proposalId,status:'approved',proposerId:ids[1],approverId:ids[0],newManagerId:ids[2],
    reason:'\u0001'.repeat(1500),note:'\u0002'.repeat(1000),affectedEmployeeIds:ids,
    moves:ids.slice(3,15).map(employeeId=>({employeeId,fromManagerId:ids[1],toManagerId:ids[2]}))};
  const execute=async(op,input)=>{
    if (op==='reorg.list') return {proposals:Array(input.limit).fill(proposal),next:'cursor'};
    assert.equal(op,'reorg.get');
    assert.deepEqual(input,{proposalId});
    return {proposal};
  };
  const list=await useCapability('reorg.list',{},{execute});
  assert.equal(list.next,'cursor');
  assert.equal(list.proposals[0].affectedCount,100);
  assert.ok(Buffer.byteLength(JSON.stringify(list))<=23_000);
  const seen=[];
  let page=await useCapability('reorg.decide',{proposalId,decision:'approve'},{call:async()=>({proposal})});
  assert.ok(page.next);
  while (page) {
    assert.ok(Buffer.byteLength(JSON.stringify(page))<=23_000);
    assert.deepEqual(page.proposal.moves,proposal.moves);
    assert.equal(page.proposal.reason,proposal.reason);
    assert.equal(page.proposal.note,proposal.note);
    seen.push(...page.proposal.affectedEmployeeIds);
    if (page.next) assert.equal(page.next.offset,seen.length);
    page=page.next && await useCapability('reorg.get',page.next,{execute});
  }
  assert.deepEqual(seen,ids);
});

async function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'reorg-commands-'));
  const store=createStore(root);
  const records=makeSqliteRecords({filename:join(root,'company.sqlite')});
  t.after(()=>{records.close();store.close();rmSync(root,{recursive:true,force:true});});
  const {execute}=createCompanyService({store,records,control:(actor,op,input,permit)=>({
    employee:store.hireCompanyEmployee(actor,1,input,permit),
  })});
  await execute('owner','policy.set',{requestId:'policy',allowHiringDelegation:true,maxDirectReports:5,allowCeoPromotions:false});
  const projectId='support';
  const {employee:{id:manager}}=await execute('ceo','employee.hire',{requestId:'desk',projectId,role:'Lead',
    hiringRoles:['Engineer'],maxDirectReports:4});
  const hire=async requestId=>(await execute(manager,'employee.hire',{requestId,projectId,role:'Engineer'})).employee.id;
  const employee=await hire('first'), destination=await hire('second');
  const proposal={employeeIds:[employee],newManagerId:destination,reason:'Keep incident response together.'};
  const approve=async()=>{
    const {proposal:{id}}=await execute(manager,'reorg.propose',{...proposal,requestId:'propose'});
    await execute('ceo','reorg.decide',{proposalId:id,decision:'approve',requestId:'approve'});
    return ()=>execute(manager,'reorg.apply',{proposalId:id,requestId:'apply'});
  };
  const send=async peerId=>{
    const {conversation}=await execute('owner','conversations.dm',{peerId});
    await execute('owner','messages.post',{conversationId:conversation.id,text:'Please review coverage.',requestId:peerId});
  };
  const run=(id,decide,options={})=>runCompanyPulse({actor:store.employee(id),signal:t.signal,mode:'local',decide,
    execute:(op,input)=>execute(id,op,input),...options});
  const native=(id,respond,options={})=>run(id,()=>assert.fail('Expected a native turn'),{
    mode:'bedrock',nativeWorkspace:true,workspace:{path:join(root,id),bindCompanyTools(){return async()=>{};}},
    employeeSession:{async run(ctx,signal,impl,{input,tool,instructions}) {
      assert.match(instructions,/reorg\.decide/);
      await respond(JSON.parse(input),tool);
    }},...options,
  });
  return {store,execute,send,run,native,manager,employee,destination,proposal,approve};
}

test('two employee runtimes propose, review and apply through actual deliveries and close without duplicate requests',async t=>{
  const {store,execute,send,run,native,manager,employee,destination,proposal}=await fixture(t);
  await send(manager);
  let id;
  const writes=[];
  const options={execute:(op,input)=>{
    if (op.startsWith('reorg.') && op!=='reorg.get' && op!=='reorg.list') writes.push(input.requestId);
    return execute(manager,op,input);
  }};
  assert.equal(await native(manager,async(_,tool)=>{
    assert.ok((await tool('help')).commands['reorg.propose']);
    const result=await tool('reorg.propose',proposal);
    assert.equal(result.proposal.status,'pending');
    id=result.proposal.id;
    assert.deepEqual(await tool('reorg.propose',proposal),result);
    await tool('pass');
  },options),'worked');
  assert.equal(await run('ceo',ctx=>{
    assert.equal(ctx.message.reorgId,id);
    assert.ok(ctx.message.text.includes(id));
    if (!ctx.steps.length) return {op:'reorg.get',input:{proposalId:id}};
    if (ctx.steps.length===1) {
      assert.equal(ctx.steps[0].result.proposal.approverId,'ceo');
      return {op:'reorg.decide',input:{proposalId:id,decision:'approve'}};
    }
    assert.equal(ctx.steps.at(-1).result.proposal.status,'approved');
    return {op:'pass',input:{}};
  }),'worked');
  assert.equal(store.employee(employee).managerId,manager);
  assert.equal(await native(manager,async({message},tool)=>{
    assert.equal(message.reorgId,id);
    const result=await tool('reorg.apply',{proposalId:id});
    assert.equal(result.proposal.status,'applied');
    assert.deepEqual(await tool('reorg.apply',{proposalId:id}),result);
    assert.equal((await tool('directory.team',{employeeId:employee})).manager.id,destination);
    await tool('pass');
  },options),'worked');
  assert.equal(store.employee(employee).managerId,destination);
  assert.equal(writes.length,2);
  assert.notEqual(writes[0],writes[1]);
  for (const key of writes) assert.match(key,/^[a-f0-9]{64}$/);
  for (const who of ['ceo',manager,employee,destination])
    assert.equal((await execute(who,'deliveries.claim',{workerId:who})).delivery,null);
});

test('an in-flight manager question is reconsidered after a reporting change and never posted to the old lead',async t=>{
  const {execute,send,native,manager,employee,destination,approve}=await fixture(t);
  const apply=await approve();
  await send(employee);
  const question='Which colleague covers the weekend?';
  const posted=[];
  assert.equal(await native(employee,async({managerId},tool)=>{
    assert.equal(managerId,manager);
    await apply();
    const conflict=await tool('ask.manager',{question});
    assert.equal(conflict.code,'MANAGER_CHANGED');
    assert.equal(conflict.managerId,destination);
    assert.ok((await tool('ask.manager',{question})).finished);
  },{execute:async(op,input)=>{
    const result=await execute(employee,op,input);
    if (op==='messages.post') posted.push(input.expectedManagerId);
    return result;
  }}),'worked');
  assert.deepEqual(posted,[destination]);
  assert.equal((await execute(destination,'deliveries.claim',{workerId:destination})).message.text,question);
});

test('a replaced worker reconsiders its staged question instead of posting a draft to a different manager',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {execute,run,employee,destination,approve}=await fixture(t);
  const apply=await approve();
  await assert.rejects(run(employee,()=>({op:'ask.manager',input:{question:'Draft for my first manager.'}}),{
    execute:(op,input)=>{
      if (op==='messages.post') throw new Error('Interrupted before posting');
      return execute(employee,op,input);
    },
  }),/Interrupted/);
  await apply();
  t.mock.timers.tick(60_000);
  const question='Which queue should I prioritize?';
  assert.equal(await run(employee,ctx=>{
    assert.equal(ctx.agent.managerId,destination);
    assert.equal(ctx.steps.at(-1).result.code,'MANAGER_CHANGED');
    return {op:'ask.manager',input:{question}};
  },{workerId:'replacement'}),'worked');
  assert.equal((await execute(destination,'deliveries.claim',{workerId:destination})).message.text,question);
});

test('a reporting change during a direction timer leaves the question available for handoff on the next pulse',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {execute,run,employee,destination,approve}=await fixture(t);
  const apply=await approve();
  const question='Which shift should I cover?';
  await run(employee,()=>({op:'ask.manager',input:{question,nextWakeAt:Date.now()+600_000}}));
  const agenda=async()=>(await execute(employee,'agenda.get',{})).agenda;
  const wait=(await agenda()).waitingForDirection;
  t.mock.timers.tick(wait.checkAt-Date.now());
  let decisions=0;
  assert.equal(await run(employee,async ctx=>{
    assert.equal(ctx.timer,'direction');
    if (++decisions===1) await apply();
    else {
      assert.equal(decisions,2);
      assert.equal(ctx.agent.managerId,destination);
      assert.equal(ctx.steps.at(-1).result.code,'MANAGER_CHANGED');
    }
    return {op:'pass',input:{}};
  }),'worked');
  assert.equal(decisions,2);
  assert.equal((await agenda()).waitingForDirection.messageId,wait.messageId);
  await run(employee,ctx=>{
    assert.equal(ctx.agenda.waitingForDirection.managerId,destination);
    return {op:'pass',input:{}};
  });
  assert.equal((await agenda()).waitingForDirection.managerId,destination);
  assert.equal((await execute(destination,'deliveries.claim',{workerId:destination})).message.text,question);
});
