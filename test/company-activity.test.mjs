import assert from 'node:assert/strict';
import test from 'node:test';
import { createCompanyService } from '../src/company-service.mjs';
import { eventRows, withEmployeeTurn } from '../src/company-events.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { observeNativeTurn } from '../src/native-activity.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';

const turnId='a'.repeat(64);
function fixture(t) {
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const employee={id:'chief',role:'CEO',handle:'chief',name:'Chief',createdAt:'2020-01-01T00:00:00Z',desiredState:'active'};
  const store={employee:id=>id==='chief'?employee:undefined,listEmployees:()=>[employee],ceoId:()=>employee.id};
  const {execute}=createCompanyService({records,store});
  return {records,command:(op,input={})=>execute('chief',op,input),
    query:(input={})=>execute('owner','activity.timeline',input),execute,employee};
}
function stream(items,interrupt=false) {
  return {async runStreamed(){return {events:(async function*(){
    for(const item of items) yield item;
    if(interrupt) throw Error('Interrupted');
    yield {type:'item.completed',item:{id:'answer',type:'agent_message',text:'final private answer'}};
    yield {type:'turn.completed',usage:{input_tokens:5}};
  })()};}};
}

test('runtime streams native lifecycle into durable activity, filters by turn and never persists command text or output',async t=>{
  const {command,query,records,execute}=fixture(t);
  const native={id:'item-1',type:'command_execution',command:'/bin/bash -lc \'git push origin worker/private-secret\'',
    aggregated_output:'password-from-stdout'};
  const options={outputSchema:{type:'object'}};
  const publish=async event=>{
    await command('activity.record',{turnId,...event});
    await command('activity.record',{turnId,...event});
  };
  const result=await observeNativeTurn(stream([
    {type:'item.started',item:native},{type:'item.completed',item:{...native,status:'completed',exit_code:0}},
    {type:'item.completed',item:{id:'other',type:'command_execution',command:'npm test && echo unknown',status:'failed',exit_code:1}},
    {type:'item.completed',item:{id:'edit',type:'file_change',status:'completed',changes:[{path:'confidential-path',kind:'add'}]}},
  ]),'prompt',options,publish);
  assert.equal(result.finalResponse,'final private answer');
  assert.equal(result.usage.input_tokens,5);
  const {events}=await query({employeeId:'chief',turnId});
  assert.equal(events.length,4);
  assert.ok(events.every(event=>event.actor==='chief' && event.turnId===turnId));
  const push=events.filter(e=>e.action==='git.push');
  assert.equal(push.length,2);
  assert.equal(push[0].itemId,push[1].itemId);
  assert.deepEqual(push.map(e=>e.status).sort(),['started','succeeded']);
  assert.equal(events.find(e=>e.exitCode===1).action,undefined);
  assert.equal(events.find(e=>e.kind==='native.file').fileCount,1);
  assert.doesNotMatch(JSON.stringify(events),/private-secret|password-from-stdout|confidential-path|private answer|npm test/);
  assert.equal((await query({employeeId:'other'})).events.length,0);
  assert.equal((await query({turnId,kind:'native.shell',status:'failed'})).events.length,1);
  const first=await query({turnId,limit:1});
  const second=await query({turnId,after:first.next});
  assert.equal(new Set([...first.events,...second.events].map(e=>e.id)).size,4);
  await assert.rejects(query({turnId,kind:'native.shell',after:first.next}),{status:400});
  await assert.rejects(execute('chief','activity.timeline',{}),{status:403});
  await assert.rejects(execute('owner','activity.record',{}),{status:403});
  await assert.rejects(command('activity.record',{turnId,kind:'native.shell',itemId:turnId,status:'started',command:'forbidden'}),{status:400});
  await assert.rejects(command('activity.record',{turnId,kind:'native.shell',itemId:turnId,status:'started',
    guidance:{ownerVersion:'a'.repeat(64),soulVersion:1,instructions:'private text'}}),{status:400});
  assert.equal((await records.list('activity-turn#'+turnId)).items.length,4);
  await observeNativeTurn(stream([{type:'item.started',item:{...native,command:'node --test'}}],true),'',{},publish)
    .then(()=>assert.fail('Expected interruption'),e=>assert.match(e.message,/Interrupted/));
  assert.equal((await query({kind:'native.shell',status:'unknown'})).events[0].action,'tests.run');
});

test('a normal personal turn connects brokered tool receipts, domain effects and later reads to its observer timeline',async t=>{
  const {command,query,employee,records}=fixture(t);
  const state=await runCompanyPulse({actor:employee,workerId:'test-worker',execute:command,mode:'local',
    decide:async ctx=>!ctx.steps.length ? {op:'settings.effective',input:{}} :
      {op:'agenda.save',input:{goals:[],tasks:[],focus:'private-plan',decision:'private-decision',reason:'private-reason'}}});
  assert.equal(state,'worked');
  const {events}=await query({employeeId:'chief',kind:'turn.started'});
  assert.equal(events.length,1);
  const turn=events[0].turnId;
  const rows=(await query({turnId:turn})).events;
  assert.ok(rows.some(e=>e.kind==='agenda.saved'));
  assert.ok(rows.some(e=>e.kind==='tool.executed' && e.action==='settings.effective' && e.status==='succeeded'));
  assert.ok(rows.some(e=>e.kind==='tool.executed' && e.action==='agenda.save' && e.status==='started'));
  assert.doesNotMatch(JSON.stringify(rows),/private-plan|private-decision|private-reason/);
  await withEmployeeTurn('chief',turn,()=>records.transact(eventRows('file.written',{actor:'chief'},'receipt')));
  assert.equal((await query({turnId:turn,kind:'file.written'})).events.length,1);
  assert.equal((await query({since:'2100-01-01T00:00:00Z'})).events.length,0);
  assert.equal((await query({until:'2000-01-01T00:00:00Z'})).events.length,0);
});
