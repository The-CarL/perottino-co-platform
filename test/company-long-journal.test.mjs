import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {dynamoRecordWrites,makeSqliteRecords} from '../src/foundation-records.mjs';
import {makeCompanyJournal,terminalReceiptWrites} from '../src/company-journal.mjs';
import {useCapability} from '../src/company-capabilities.mjs';

const actor='ada', id='b'.repeat(64), guidance={ownerVersion:'a'.repeat(64),soulVersion:4};
const requestId=index=>createHash('sha256').update(JSON.stringify([id,index])).digest('hex');
const decision={op:'files.read',input:{path:'report.txt'}};
function fixture(t) {
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const journal=makeCompanyJournal({records,decisionChecks:async()=>[],now:()=>1_000});
  const execute=(op,input)=>journal.execute(actor,op,input);
  const stage=(index,extra={})=>execute('journal.stage',{id,index,recentSteps:2,decision,expectedRevision:7,guidance,...extra});
  const confirm=(index,result)=>execute('journal.confirm',{id,index,result,recentSteps:2});
  const read=async(input={})=>(await execute('journal.get',{id,...input})).entry;
  return {records,journal,execute,stage,confirm,read};
}

test('500-step journal keeps the active window bounded and settles the final receipt with the agenda',async t=>{
  const {records,journal,stage,confirm,read}=fixture(t);
  for (let index=0;index<499;index++) {
    await stage(index);
    const {entry}=await confirm(index,{version:index,text:'x'.repeat(1000)});
    assert.equal(entry.count,index+1);
    assert.equal(entry.offset,Math.max(0,index-1));
    assert.equal(entry.steps.at(-1).result.version,index);
  }
  const {entry}=await stage(499,{decision:{op:'pass',input:{}}});
  assert.equal(entry.offset,498);
  assert.equal(entry.steps.at(-1).result,undefined);
  assert.equal((await read()).offset,480);
  assert.equal((await read({recentSteps:50})).offset,450);
  assert.equal((await read({recentSteps:1})).steps[0].decision.op,'pass');
  assert.equal((await records.get('JOURNAL#'+actor,id)).entry.steps.length,1);
  assert.equal((await journal.execute('another','journal.get',{id})).entry.count,0);
  await assert.rejects(journal.execute('owner','journal.get',{id}),{status:403});
  for (const invalid of [{recentSteps:0},{recentSteps:51},{offset:-1},{offset:0.1},{offset:500}])
    await assert.rejects(read(invalid),{status:400});
  await assert.rejects(stage(500),{status:400});

  // Replaying an old action cannot overwrite it or allocate a new tool ID.
  assert.equal((await stage(13,{decision:{op:'pass'}})).entry.steps[0].decision.op,'files.read');
  assert.equal((await confirm(13,{version:1000})).entry.steps[0].result.version,13);
  const result={revision:8,finished:true,nextWakeAt:123};
  const terminal=(key=requestId(499))=>terminalReceiptWrites(records,actor,key,{id,index:499},result);
  await assert.rejects(terminal(requestId(0)),{status:400});
  const writes=await terminal();
  assert.equal(dynamoRecordWrites('company',writes).length,writes.length);
  assert.equal(await records.transact([...writes,{pk:'agenda#ada',sk:'current',expect:1,value:{revision:8}}]),false);
  assert.equal((await read()).steps.at(-1).result,undefined);
  assert.ok(await records.transact([...await terminal(),{pk:'agenda#ada',sk:'current',expect:null,value:{revision:8}}]));
  assert.equal(await records.transact(writes),false);
  const resumed=await journal.execute(actor,'journal.fail',{id,attemptId:'lost-response'});
  assert.equal(resumed.entry.failures,0);
  assert.deepEqual(resumed.entry.steps.at(-1).result,result);
  const events=(await records.list('activity-turn#'+id,{limit:1100})).items;
  assert.equal(events.length,1000);
  assert.deepEqual(events.filter(e=>e.itemId===requestId(499)).map(e=>e.status).sort(),['started','succeeded']);
});

test('large decisions page both ways without putting file content in journal.inspect or skipping an index',async t=>{
  const {stage,confirm,execute,read}=fixture(t);
  const path='p'.repeat(1500), text='private-body'.repeat(1400);
  for (let index=0;index<21;index++) {
    await stage(index,{decision:{op:'files.write',input:{text,path}}});
    await confirm(index,{version:index,text});
  }
  const tail=await read({recentSteps:50});
  assert.ok(Buffer.byteLength(JSON.stringify(tail))<225_000);
  assert.ok(tail.offset>0);
  assert.equal(tail.steps[0].result.version,tail.offset);
  assert.equal(tail.steps.at(-1).result.version,20);
  let offset=0;
  do {
    const page=await useCapability('journal.inspect',{turnId:id,offset},{execute});
    assert.ok(page.steps.length);
    assert.ok(Buffer.byteLength(JSON.stringify(page))<24_000);
    assert.ok(!JSON.stringify(page).includes('private-body'));
    for (const step of page.steps) {
      assert.equal(step.index,offset);
      assert.equal(step.result.version,offset++);
    }
    assert.equal(page.next,offset<21 ? offset : undefined);
  } while (offset<21);
});

test('legacy journal migration preserves confirmed receipts, unresolved decisions and retry state',async t=>{
  const {records,execute,confirm,read,stage}=fixture(t);
  const done={decision,result:{messageId:'old'}}, pending={decision,guidance,agendaRevision:7};
  assert.ok(await records.transact([{pk:'JOURNAL#'+actor,sk:id,expect:null,
    value:{entry:{steps:[done,pending],failures:2,retryAt:100,lastAttempt:'previous'}}}]));
  assert.deepEqual((await read()).steps,[done,pending]);
  assert.deepEqual((await read({offset:1})).steps,[pending]);
  assert.deepEqual(await stage(1,{guidance:{...guidance,soulVersion:5}}),{stale:true});
  await assert.rejects(stage(2),{status:409});
  const fail=()=>execute('journal.fail',{id,attemptId:'third'});
  await fail();
  assert.equal((await fail()).entry.failures,3);
  assert.deepEqual((await read()).steps,[done,pending]);
  const result={outcome:'unknown'};
  const {entry}=await confirm(1,result);
  assert.equal(entry.failures,0);
  assert.equal(entry.retryAt,0);
  assert.deepEqual(entry.steps,[done,{...pending,result}]);
  const {items}=await records.list('activity-turn#'+id);
  assert.deepEqual(items.map(row=>[row.itemId,row.status]),[[requestId(1),'unknown']]);
  assert.equal((await stage(2)).entry.offset,1);
});

test('concurrent retries converge on one staged action and one receipt, and gaps fail closed',async t=>{
  const {records,stage,confirm,read}=fixture(t);
  const [first,repeated]=await Promise.all([stage(0),stage(0,{decision:{op:'pass',input:{}}})]);
  assert.deepEqual(first,repeated);
  const [confirmed,duplicate]=await Promise.all([confirm(0,{version:1}),confirm(0,{version:2})]);
  assert.deepEqual(confirmed,duplicate);
  assert.deepEqual((await read()).steps,confirmed.entry.steps);
  assert.equal((await records.list('activity-turn#'+id)).items.length,2);
  const {pk,sk,version}= (await records.list('JOURNAL-STEPS#'+actor+'#'+id)).items[0];
  assert.ok(await records.transact([{pk,sk,expect:version,value:null}]));
  await assert.rejects(read(),{status:503});
});
