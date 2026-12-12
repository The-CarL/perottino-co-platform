import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {createCompanyService} from '../src/company-service.mjs';
import {currentCompanyRun} from '../src/company-run.mjs';
import {createWork} from '../src/company-work.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';

const created = {requestId:'owner-brief',outcome:'Ship the release',successCriteria:'Reviewed and deployed'};
const taskInput = {requestId:'staff-work',title:'Publish artifacts',acceptance:'Link the release'};
function fixture(t) {
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const roster=new Map();
  let chief='ceo';
  function appoint(id,at) {
    chief=id;
    roster.clear();
    if (id) roster.set(id,{id,name:id,role:'CEO',managerId:null,isCeo:true,desiredState:'active',createdAt:at});
  }
  const store={ceoId:()=>chief,employee:id=>roster.get(id),listEmployees:()=>[...roster.values()]};
  appoint(chief,'2026-01-01T00:00:00.000Z');
  return {records,store,appoint,roster};
}

test('a commissioned workforce gets a clean work queue and can reuse owner requests across retirement and ordinary broker restarts',async t=>{
  const f=fixture(t);
  const service=()=>createCompanyService({store:f.store,records:f.records});
  const writeHistorical=createWork({records:f.records,employee:f.store.employee,ceoId:f.store.ceoId,getRun:()=>currentCompanyRun(f.store)}).execute;
  let api=service().execute;
  const {goal:old}=await writeHistorical('owner','goal.create',{...created,accountableId:'ceo'});
  const {task}=await writeHistorical('owner','task.create',{...taskInput,goalId:old.id,assigneeId:'ceo'});
  const {claimToken}=await writeHistorical('ceo','task.claim',{requestId:'claim',taskId:task.id});
  await writeHistorical('ceo','task.block',{requestId:'stalled',claimToken,taskId:task.id,note:'Account setup required'});
  f.appoint(null);
  assert.deepEqual((await api('owner','company.overview')).tasks,[]);
  assert.deepEqual((await api('owner','goal.list')).goals,[]);
  const at=new Date().toISOString();
  f.appoint('fresh-chief',at);
  f.roster.get('fresh-chief').workIndexVersion=1;
  api=service().execute;
  for(const [op,input] of [['goal.get',{goalId:old.id}],['task.get',{taskId:task.id}],
      ['task.history',{taskId:task.id}]]) {
    await assert.rejects(api('owner',op,input),{status:404});
  }
  const {goal}=await writeHistorical('owner','goal.create',{...created,accountableId:'fresh-chief'});
  assert.notEqual(goal.id,old.id);
  const {task:newTask}=await writeHistorical('owner','task.create',{...taskInput,goalId:goal.id,assigneeId:'fresh-chief'});
  assert.deepEqual((await api('owner','goal.list')).goals.map(x=>x.id),[goal.id]);
  assert.deepEqual((await api('owner','task.list')).tasks.map(x=>x.id),[newTask.id]);
  assert.deepEqual((await api('fresh-chief','task.list',{available:true})).tasks.map(x=>x.id),[newTask.id]);
  await assert.rejects(service().execute('owner','goal.create',{...created,accountableId:'fresh-chief'}),{status:410});
  await assert.rejects(api('owner','task.resume',{taskId:task.id,requestId:'resume-old'}),{status:410});
  await assert.rejects(api('fresh-chief','worker.poll',{workerId:'former-scheduler'}),{status:404});
  assert.equal((await f.records.get('work:tasks',task.id)).status,'blocked');
});

test('legacy work and original receipts are classified by creation during a live release',async t=>{
  const f=fixture(t);
  const at='2026-01-01T00:00:00.000Z';
  f.appoint('successor',at);
  const input={...created,accountableId:'successor'};
  const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const id=hash(['owner','goal.create',input.requestId]);
  const goal={id,createdAt:at,updatedAt:at,accountableId:'successor',createdBy:'owner',status:'active',
    taskCount:0,openTaskCount:0,outcome:input.outcome,successCriteria:input.successCriteria};
  const older={...goal,id:'prior-goal',createdAt:'2025-12-01T00:00:00.000Z',accountableId:'former'};
  const signature=hash(Object.fromEntries(Object.entries(input).sort(([a],[b])=>a.localeCompare(b))));
  const event=(key,when,goalId)=>({pk:'work-events',sk:key,expect:null,value:{kind:'goal.created',at:when,goalId}});
  assert.equal(await f.records.transact([
    {pk:'work:goals',sk:id,expect:null,value:goal},{pk:'work:goals',sk:older.id,expect:null,value:older},
    {pk:'work:requests:owner',sk:id,expect:null,value:{signature,result:{goal}}},
    event('1',at,id),event('2',at,older.id),event('3',older.createdAt,older.id),
  ]),true);
  const cli=createCompanyService({store:f.store,records:f.records}).execute;
  const overview=await cli('owner','company.overview');
  assert.deepEqual(overview.goals.map(g=>g.id),[id]);
  assert.deepEqual(overview.events.map(e=>e.at),[at]);
  await assert.rejects(cli('owner','goal.create',input),{status:410});
  await assert.rejects(cli('owner','goal.get',{goalId:older.id}),{status:404});
  f.appoint('ceo','2026-02-01T00:00:00.000Z');
  // Original installations did not record a cutover. A bootstrap profile update
  // with a newer createdAt must not hide pre-existing legacy work.
  const original=createWork({records:f.records,employee:f.store.employee,ceoId:f.store.ceoId});
  assert.equal((await original.execute('owner','goal.get',{goalId:older.id})).goal.id,older.id);
});
