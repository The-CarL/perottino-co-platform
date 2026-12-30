import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openTurnMeter} from '../src/turn-meter.mjs';
import {observeNativeTurn} from '../src/native-activity.mjs';
import {publishModelUsage} from '../src/model-usage.mjs';

const model='us.openai.gpt-6.2-sol';
const parent=randomUUID(), child=randomUUID();
const turn=(threadId,input_tokens)=>({threadId,turnId:randomUUID(),model,reasoningEffort:'high',
  usage:{input_tokens,output_tokens:2,cached_input_tokens:1}});
const collab=(tool,id=child)=>({type:'collab_tool_call',id:randomUUID(),tool,status:'completed',receiver_thread_ids:[id]});
const meterFor=turns=>openTurnMeter({begin(){},async finish(){return {turns,partial:false};}});

test('fallback uses only the new parent tokens, never cumulative totals after a gap or reset',async()=>{
  const meter=await openTurnMeter({begin(){},async finish(){throw new Error('Telemetry unavailable');}});
  for (const [summary,want] of [[10,10],[15,5],[2,undefined],[null,undefined],[100,undefined],[110,10]]) {
    meter.begin();
    const row=await meter.finish(parent,summary===null?undefined:{input_tokens:summary,output_tokens:summary});
    assert.equal(row.partial,true);
    assert.equal(row.parent.usage?.input_tokens,want);
  }
});

test('missing helper and unlinked spans flag partial coverage and replayed child turns stay excluded',async()=>{
  const first=turn(parent,20),helper=turn(child,4);
  const batch=[first,helper,turn(randomUUID(),2000)];
  const meter=await meterFor(batch);
  meter.begin();
  meter.observe(collab('spawn_agent'));
  meter.observe(collab('spawn_agent',randomUUID()));
  const result=await meter.finish(parent,first.usage);
  assert.equal(result.partial,true);
  assert.equal(result.parent.usage.input_tokens,20);
  assert.deepEqual(result.children.map(x=>x.usage.input_tokens),[4]);
  batch.splice(0,batch.length,helper,turn(child,6),turn(parent,5));
  meter.begin();
  meter.observe(collab('send_input'));
  meter.observe(collab('wait'));
  const next=await meter.finish(parent,{input_tokens:25,output_tokens:4});
  assert.equal(next.partial,false);
  assert.equal(next.parent.usage.input_tokens,5);
  assert.deepEqual(next.children.map(x=>x.usage.input_tokens),[6]);
  assert.ok(!JSON.stringify([result,next]).includes(child));
});

test('a failed SDK turn drains the exporter, keeps completed helper tokens and reports a failed parent',async()=>{
  const batch=[], meter=await meterFor(batch);
  meter.begin();
  const stream={async runStreamed(){return {events:(async function*(){
    yield {type:'item.completed',item:collab('spawn_agent')};
    yield {type:'turn.failed',error:{message:'do not export'}};
    batch.push(turn(child,15));
    throw new Error('private CLI error');
  })()};}};
  await assert.rejects(observeNativeTurn(stream,'',{},()=>{},meter),{message:'Native model turn failed.'});
  const rows=[];
  await publishModelUsage(row=>rows.push(row),{model,context:{kind:'pulse'},measured:await meter.finish(parent)});
  assert.equal(rows.length,2);
  assert.equal(rows[0].inputTokens,15);
  assert.equal(rows[0].parentCallId,rows[1].callId);
  assert.equal(rows[1].status,'failed');
  assert.equal(rows[1].partial,true);
  assert.equal(rows[1].inputTokens,undefined);
});

test('sustained ledger failure preserves a separate attempt for the parent',async()=>{
  const meter=await meterFor([turn(parent,10),...Array.from({length:12},()=>turn(child,4))]);
  meter.begin();
  meter.observe(collab('spawn_agent'));
  const rows=[];
  await publishModelUsage(row=>{
    rows.push(row);
    if(row.usageKind==='subagent')throw new Error('offline');
  },{model,context:{kind:'pulse'},decision:{op:'pass'},measured:await meter.finish(parent)});
  assert.deepEqual(rows.map(x=>x.usageKind),['subagent','subagent','direct']);
  assert.equal(rows.at(-1).partial,true);
});

test('two dispatches to the same helper need two turns, repeated waits need none',async()=>{
  for (const complete of [false,true]) {
    const direct=turn(parent,20);
    const meter=await meterFor([direct,turn(child,4),...(complete?[turn(child,6)]:[])]);
    meter.begin();
    for (const op of ['spawn_agent','wait','wait','send_input','wait']) meter.observe(collab(op));
    const measured=await meter.finish(parent,direct.usage);
    assert.equal(measured.partial,!complete);
    assert.equal(measured.children.length,complete?2:1);
  }
});
