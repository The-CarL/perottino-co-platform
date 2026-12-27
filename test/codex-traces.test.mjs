import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request, Server } from 'node:http';
import test from 'node:test';
import { openCodexTraces } from '../src/codex-traces.mjs';

const model='us.openai.gpt-6.2-sol', reasoningEffort='high';
const usage={input_tokens:103,output_tokens:13,cached_input_tokens:2,cache_write_input_tokens:1,reasoning_output_tokens:3};
const turn=()=>({threadId:randomUUID(),turnId:randomUUID(),model,reasoningEffort,usage});
const string=(key,stringValue)=>({key,value:{stringValue}});
const integer=(key,intValue)=>({key,value:{intValue}});
function span(row) {
  return {name:'session_task.turn',attributes:[
    string('thread.id',row.threadId),integer('thread.id',123),string('turn.id',row.turnId),
    string('model',row.model),string('codex.turn.reasoning_effort',row.reasoningEffort),
    ...Object.entries(row.usage).map(([field,n])=>integer('codex.turn.token_usage.'+field,field==='output_tokens'? String(n):n)),
    string('prompt','private input'),string('file.path','private workspace'),
  ]};
}
const batch=(...spans)=>JSON.stringify({resourceSpans:[{scopeSpans:[{spans}]}]});
async function post(url,body) {
  const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body});
  await response.text();
  return response.status;
}

async function fixture(t) {
  const traces=await openCodexTraces();
  t.after(()=>traces.close());
  const {endpoint,protocol}=traces.config.trace_exporter['otlp-http'];
  assert.equal(protocol,'json');
  assert.equal(traces.config.log_user_prompt,false);
  assert.equal(traces.config.exporter,undefined);
  assert.match(endpoint,/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f-]{36}$/);
  traces.begin();
  return {traces,endpoint};
}

test('loopback OTLP keeps only turn accounting, handles multi-MiB batches and deduplicates replayed spans',async t=>{
  const {traces,endpoint}=await fixture(t);
  const first=turn(), followup={...turn(),threadId:first.threadId}, peer={...turn(),turnId:first.turnId};
  const requestSpan={name:'handle_responses',attributes:[string('tool.output','x'.repeat(2*1024*1024))]};
  assert.equal(await post(endpoint,batch(requestSpan,span(first))),200);
  assert.equal(await post(endpoint,batch(span(first),span(followup),span(peer))),200);
  assert.deepEqual(await traces.finish(),{turns:[first,followup,peer],partial:false});
  assert.equal(await post(endpoint,batch(span(first))),404);
  traces.begin();
  assert.equal(await post(new URL('/other',endpoint),batch(span(first))),404);
  assert.deepEqual(await traces.finish(),{turns:[],partial:false});
});

test('rejects malformed, ambiguous and conflicting accounting while retaining other valid turns',async t=>{
  const {traces,endpoint}=await fixture(t), good=turn();
  const ambiguous=span(turn());
  ambiguous.attributes.push(string('thread.id',randomUUID()));
  const malformed=[null,{},'1.5',-1,'1e4',true,1_000_000_001].map(input_tokens=>span({...turn(),usage:{...usage,input_tokens}}));
  const invalid=[
    ...malformed,ambiguous,span({...turn(),threadId:'arbitrary'}),span({...turn(),turnId:'arbitrary'}),
    span({...turn(),model:'user supplied'}),span({...turn(),reasoningEffort:'unrecognized'}),
    span({...turn(),usage:{...usage,cache_write_input_tokens:104}}),
    span({...turn(),usage:{...usage,cached_input_tokens:104}}),
    span({...turn(),usage:{...usage,reasoning_output_tokens:14}}),
  ];
  assert.equal(await post(endpoint,batch(...invalid,span(good))),200);
  assert.deepEqual(await traces.finish(),{turns:[good],partial:true});
  traces.begin();
  assert.equal(await post(endpoint,batch(span(good),span({...good,usage:{...usage,input_tokens:42}}))),200);
  assert.deepEqual(await traces.finish(),{turns:[good],partial:true});
  traces.begin();
  assert.equal(await post(endpoint,'{'),400);
  assert.deepEqual(await traces.finish(),{turns:[],partial:true});
});

test('a provider without adjustable reasoning retains usage and omits synthetic effort and missing counters',async t=>{
  const {traces,endpoint}=await fixture(t);
  const minimal={threadId:randomUUID(),turnId:randomUUID(),model:'amazon.nova-lite-v1:0',
    usage:{input_tokens:100,output_tokens:10}};
  const missing=span(minimal);
  missing.attributes=missing.attributes.filter(row=>row.key!=='codex.turn.reasoning_effort');
  const helper={...minimal,threadId:randomUUID(),usage:{...minimal.usage,cached_input_tokens:0}};
  const adaptive={...turn(),model:'global.anthropic.claude-sonnet-4-6'};
  assert.equal(await post(endpoint,batch(missing,span({...helper,reasoningEffort:'default'}),
    span({...helper,reasoningEffort:'medium'}),span(adaptive))),200);
  assert.deepEqual(await traces.finish(),{turns:[minimal,helper,adaptive],partial:false});

  traces.begin();
  const invalid=span({...turn(),usage:{output_tokens:2}});
  const invalidCache=span({...turn(),usage:{...usage,cached_input_tokens:'not a count'}});
  assert.equal(await post(endpoint,batch(invalid,invalidCache)),200);
  assert.deepEqual(await traces.finish(),{turns:[],partial:true});
});

test('bounds per-request bytes and per-invocation turn count, then recovers on the next invocation',async t=>{
  const {traces,endpoint}=await fixture(t);
  const status=await new Promise((resolve,reject)=>{
    const req=request(endpoint,{method:'POST',headers:{'content-type':'application/json','content-length':4*1024*1024+1}},
      res=>{res.resume();resolve(res.statusCode);});
    req.once('error',reject);
    req.end();
  });
  assert.equal(status,413);
  assert.deepEqual(await traces.finish(),{turns:[],partial:true});
  traces.begin();
  const rows=Array.from({length:1025},turn);
  assert.equal(await post(endpoint,batch(...rows.map(span))),200);
  const {turns,partial}=await traces.finish();
  assert.equal(partial,true);
  assert.equal(turns.length,1024);
  traces.begin();
  assert.equal(await post(endpoint,batch(span(rows[1024]))),200);
  assert.deepEqual(await traces.finish(),{turns:[rows[1024]],partial:false});
});

test('a listener failure allows the employee to proceed with incomplete usage',async t=>{
  t.mock.method(Server.prototype,'listen',()=>{throw new Error('test bind unavailable');});
  const traces=await openCodexTraces();
  assert.equal(traces.config,undefined);
  traces.begin();
  assert.deepEqual(await traces.finish(),{turns:[],partial:true});
  await traces.close();
});

test('only valid OTLP span boundaries survive, without losing counters to clock issues',async t=>{
  const {traces,endpoint}=await fixture(t);
  const first=turn(), second=turn();
  const startTimeUnixNano='1790012345000123456',endTimeUnixNano='1790012345321123456';
  await post(endpoint,batch({...span(first),startTimeUnixNano,endTimeUnixNano},
    {...span(second),startTimeUnixNano:endTimeUnixNano,endTimeUnixNano:startTimeUnixNano}));
  assert.deepEqual(await traces.finish(),{turns:[{...first,startedMs:1790012345000,finishedMs:1790012345321},second],partial:false});
});
