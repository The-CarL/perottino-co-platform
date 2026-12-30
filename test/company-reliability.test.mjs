import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createCompanyService} from '../src/company-service.mjs';
import {createStore} from '../src/store.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {repairRetirements} from '../src/retirement.mjs';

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

test('the directory derives hiring eligibility from active status without fetching grants',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const people=Array.from({length:100},(_,i)=>({id:'e'+i,handle:'person'+i,isCeo:i===0,desiredState:'active',generation:1}));
  await records.transact([{pk:'governance:grants',sk:'e2',expect:null,value:{active:false,proposalId:'obsolete'}}]);
  people[1].desiredState='paused';
  people[3].desiredState='fired';
  let grants=0;
  const origList=records.list,origGet=records.get;
  records.list=async(pk,input)=>{if(pk==='governance:grants')grants++;return origList(pk,input);};
  records.get=async(pk,sk)=>{if(pk==='governance:grants')grants++;return origGet(pk,sk);};
  const store={employee:id=>people.find(p=>p.id===id),listEmployees:()=>people,ceoId:()=>'e0'};
  const {agents}=await createCompanyService({store,records}).execute('e0','directory.list',{});
  assert.equal(agents.filter(p=>p.canHire).length,98);
  for(const person of agents) assert.equal(person.canHire,person.desiredState==='active');
  assert.equal(grants,0);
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
