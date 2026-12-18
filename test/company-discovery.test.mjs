import test from 'node:test';
import assert from 'node:assert/strict';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {runCompanyPulse} from '../src/company-worker.mjs';
import {checkCompanyDecision} from '../src/company-decisions.mjs';
import {useCapability} from '../src/company-capabilities.mjs';

function office(t) {
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const staff=[{id:'ceo',name:'Mina',handle:'mina',role:'Studio lead',isCeo:true,desiredState:'active'},
    {id:'dev',name:'Sam',handle:'sam',role:'Engineer',managerId:'ceo',desiredState:'active'}];
  const store={employee:id=>staff.find(p=>p.id===id),listEmployees:()=>staff};
  const data=new Map();
  const service=createCompanyService({store,records,adapters:{blobs:{put:async(k,v)=>data.set(k,v),get:async k=>data.get(k)}}});
  const as=id=>(op,input={})=>service.execute(id,op,input);
  const agent=as('ceo');
  const tool=(op,input={})=>{
    const decision=checkCompanyDecision({op,input});
    return useCapability(op,decision.input,{execute:agent,call:agent});
  };
  return {tool,agent,records,owner:as('owner'),peer:as('dev')};
}

async function all(tool,op,field,input={}) {
  const rows=[], cursors=new Set();
  let after;
  do {
    const page=await tool(op,{...input,...(after && {after})});
    assert.ok(Buffer.byteLength(JSON.stringify(page))<=10_000);
    rows.push(...page[field]);
    after=page.next;
    assert.ok(!cursors.has(after));
    cursors.add(after);
  } while(after);
  return rows;
}

test('knowledge ranks pinned and active notes across storage pages and serves the current head on a pulse',async t=>{
  const {owner,peer,agent,tool,records}=office(t);
  const ids=[];
  for(let i=0;i<125;i++) {
    ids.push((await owner('knowledge.save',{employeeId:'ceo',requestId:'memo-'+i,text:'Note '+i})).memoryId);
  }
  ids.sort();
  for(const id of ids.slice(0,10)) await agent('knowledge.forget',{memoryId:id,requestId:'forget-'+id});
  const id=ids.at(-1);
  const {revision}=await owner('knowledge.correct',{employeeId:'ceo',memoryId:id,pinned:true,text:'Pinned instruction',requestId:'pin'});
  const {memories,next}=await agent('knowledge.list',{limit:8});
  assert.equal(memories.length,8);
  assert.equal(memories[0].id,id);
  assert.equal(memories[0].text,'Pinned instruction');
  const list=records.list;
  let scans=0;
  records.list=async(pk,input)=>{if(pk==='knowledge-employee#ceo') scans++;return list(pk,input)};
  await runCompanyPulse({actor:{id:'ceo'},execute:agent,mode:'local',decide:ctx=>{
    assert.equal(ctx.memories[0].id,id);
    assert.equal(ctx.memories.length,8);
    return {op:'pass',input:{}};
  }});
  assert.equal(scans,0,'ordinary pulses must not rescan a large stable memory');
  const notes=await all(tool,'knowledge.list','memories');
  assert.equal(notes.length,115);
  assert.deepEqual(notes.map(n=>n.id).sort(),ids.slice(10));
  const search=await all(tool,'knowledge.list','memories',{query:'Pinned instruction'});
  assert.equal(search.length,1);
  await assert.rejects(agent('knowledge.list',{query:'other',after:next}),{status:400});
  await assert.rejects(peer('knowledge.read',{employeeId:'ceo',memoryId:id,revision}),{status:403});
  const {memoryId}=await agent('knowledge.save',{requestId:'added',text:'Other task'});
  const latest=(await agent('knowledge.list',{limit:8})).memories;
  assert.ok(latest.some(m=>m.id===memoryId));
  await agent('knowledge.forget',{memoryId:id,requestId:'unpin'});
  assert.ok(!(await agent('knowledge.list',{limit:8})).memories.some(m=>m.id===id));
  await assert.rejects(tool('knowledge.read',{memoryId:id,revision}),{status:404});
});

test('late cache publication cannot resurrect a forgotten note, including legacy notes',async t=>{
  const {agent,records}=office(t);
  const memoryId='a'.repeat(64);
  const value={employeeId:'ceo',authorId:'ceo',source:{type:'direct'},createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),
    status:'active',text:'Old content',pinned:true};
  await records.transact([{pk:'knowledge-employee#ceo',sk:memoryId,expect:null,value}]);
  const transact=records.transact.bind(records);
  let changed=false;
  records.transact=async rows=>{
    if (!changed && rows[0].pk==='knowledge-head') {
      changed=true;
      await agent('knowledge.forget',{memoryId,requestId:'remove'});
    }
    return transact(rows);
  };
  await agent('knowledge.list',{limit:8});
  assert.equal(changed,true);
  assert.deepEqual((await agent('knowledge.list',{limit:8})).memories,[]);
});

test('long notes remain readable through a versioned, bounded cursor on character boundaries',async t=>{
  const {agent,tool}=office(t);
  const text=('文🌅'+String.fromCharCode(1)).repeat(990);
  for(let i=0;i<9;i++) await agent('knowledge.save',{text,requestId:'memo-'+i});
  const notes=await all(tool,'knowledge.list','memories');
  assert.equal(notes.length,9);
  const {id:memoryId,revision,truncated}=notes[0];
  assert.ok(truncated);
  let input={memoryId,revision},content='';
  while(input) {
    const result=await tool('knowledge.read',input);
    assert.ok(result.memory.text.isWellFormed());
    assert.ok(Buffer.byteLength(JSON.stringify(result))<10_000);
    content+=result.memory.text;
    input=result.next;
  }
  assert.equal(content,text);
  await agent('knowledge.correct',{memoryId,text:'Changed',requestId:'changed'});
  await assert.rejects(tool('knowledge.read',{memoryId,revision,offset:6000}),{status:409});
});

test('tool pages cover every matching file and version, including long escaped paths',async t=>{
  const {agent,tool}=office(t);
  const prefix='shared/', paths=[];
  for (let i=0;i<50;i++) {
    const path=prefix+'"'.repeat(470)+String(i).padStart(2,'0');
    await agent('files.write',{path,text:'demo',requestId:'file-'+i});
    paths.push(path);
  }
  for(let i=2;i<=36;i++) await agent('files.write',{path:paths[0],text:'revision '+i,requestId:'v'+i});
  const files=await all(tool,'files.list','files',{prefix});
  assert.deepEqual(files.map(f=>f.path),paths);
  const versions=await all(tool,'files.versions','versions',{path:paths[0]});
  assert.deepEqual(versions.map(v=>v.version),Array.from({length:36},(_,i)=>i+1));
});

test('receipt results retain failed outcomes for large groups and allow exact message lookup',async()=>{
  const deliveries=Array.from({length:100},(_,i)=>({recipientId:'x'.repeat(123)+i,status:i===99?'deferred':'done',attempts:3}));
  const receipts=Array.from({length:12},(_,i)=>({messageId:'m-'+i,postedAt:new Date().toISOString(),senderId:'ceo',deliveries}));
  const call=async(_,input)=>({conversationId:'dm',receipts:input.messageId?receipts.slice(-1):receipts});
  const page=await useCapability('messages.receipts',{conversationId:'dm'},{call});
  assert.deepEqual(page.receipts[0].deliveryCounts,{done:99,deferred:1});
  const detail=await useCapability('messages.receipts',{conversationId:'dm',messageId:'m-11'},{call});
  assert.equal(detail.receipts[0].deliveries[99].status,'deferred');
  assert.ok(Buffer.byteLength(JSON.stringify(detail))<24_000);
});
