import assert from 'node:assert/strict';
import test from 'node:test';
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { startConverseBridge } from '../src/bedrock-converse.mjs';

const model='us.amazon.nova-pro-v1:0';
const msg=(role,text)=>({type:'message',role,content:[{type:role==='assistant'?'output_text':'input_text',text}]});
const turn={model,stream:true,instructions:'Follow the assignment.',input:[msg('developer','Check the result.'),msg('user','Start')]};
const result=(content,stopReason='end_turn')=>({
  output:{message:{role:'assistant',content}},stopReason,
  usage:{inputTokens:10,outputTokens:20,cacheReadInputTokens:4,cacheWriteInputTokens:2,totalTokens:36},
});
const complete=result([{text:'Done'}]);
async function fixture(t, responder, options={}) {
  const calls=[];
  const client={async send(command,{abortSignal}) {
    assert.ok(command instanceof ConverseCommand);
    calls.push(command.input);
    return responder(command.input,abortSignal);
  }};
  const bridge=await startConverseBridge({model,region:'us-east-1',client,...options});
  t.after(()=>bridge.close());
  function post(body,headers={},signal) {
    return fetch(bridge.baseUrl+'/responses',{method:'POST',signal,body:JSON.stringify(body),
      headers:{'content-type':'application/json',authorization:'Bearer '+bridge.apiKey,'thread-id':'threadA',...headers}});
  }
  async function events(body,headers) {
    const response=await post(body,headers);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('content-type'),'text/event-stream');
    const events=(await response.text()).trim().split('\n\n').map((e,i)=>{
      const [name,data]=e.split('\n');
      const obj=JSON.parse(data.slice(6));
      assert.equal(name,'event: '+obj.type);
      assert.equal(obj.sequence_number,i);
      return obj;
    });
    assert.equal(events[0].type,'response.created');
    assert.equal(events.at(-1).type,'response.completed');
    const final=events.at(-1).response;
    assert.deepEqual(events.filter(e=>e.type==='response.output_item.done').map(e=>e.item),final.output);
    return final;
  }
  return {calls,bridge,post,events};
}

test('loopback is bound to the employee model and authenticated before dispatch',async t=>{
  const {calls,bridge,post}=await fixture(t,()=>complete);
  assert.match(bridge.baseUrl,/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.equal((await post(turn,{authorization:'Bearer invalid'})).status,401);
  assert.equal((await post(turn,{'content-type':'text/plain'})).status,415);
  assert.equal((await post({...turn,model:'other'})).status,400);
  assert.equal((await post({...turn,previous_response_id:'unknown'})).status,400);
  assert.equal(calls.length,0);
});

test('Converse preserves messages, parallel namespace and patch calls, tool results and usage through SSE',async t=>{
  const tools=[
    {type:'namespace',name:'workers',tools:[{type:'function',name:'start',description:'Start a helper',
      parameters:{type:'object',properties:{title:{type:'string'}}}}]},
    {type:'custom',name:'apply_patch',description:'Apply a patch'},
  ];
  const reasoningContent={reasoningText:{text:'private reasoning fixture',signature:'signed'}};
  const blocks=[{reasoningContent},{text:'Checking'},{toolUse:{name:'workers__start',toolUseId:'a1',input:{title:'sample'}}},
    {toolUse:{name:'apply_patch',toolUseId:'a2',input:{input:'raw patch'}}}];
  const {calls,events}=await fixture(t,request=>request.messages.length===1 ? result(blocks,'tool_use') : complete,{maxTokens:7231});
  const first=await events({...turn,tools});
  assert.equal(JSON.stringify(first).includes('private reasoning fixture'),false);
  assert.deepEqual(first.usage,{input_tokens:16,output_tokens:20,total_tokens:36,input_tokens_details:{cached_tokens:4,cache_write_tokens:2}});
  assert.equal(calls[0].modelId,model);
  assert.equal(calls[0].inferenceConfig.maxTokens,7231);
  assert.deepEqual(calls[0].system,[{text:'Follow the assignment.\n\nCheck the result.'}]);
  assert.deepEqual(calls[0].messages,[{role:'user',content:[{text:'Start'}]}]);
  assert.deepEqual(calls[0].toolConfig.tools[0].toolSpec.inputSchema.json,tools[0].tools[0].parameters);
  assert.equal(calls[0].toolConfig.tools[1].toolSpec.inputSchema.json.properties.input.type,'string');
  const [,helper,patch]=first.output;
  assert.equal(helper.namespace,'workers');
  assert.equal(helper.name,'start');
  assert.equal(helper.arguments,'{"title":"sample"}');
  assert.equal(patch.type,'custom_tool_call');
  assert.equal(patch.input,'raw patch');
  const input=[...turn.input,...first.output,
    {type:'function_call_output',call_id:'a1',output:'created'},
    {type:'custom_tool_call_output',call_id:'a2',output:[{type:'input_text',text:'patched'}]}];
  const second=await events({...turn,input,tools});
  assert.equal(second.output[0].content[0].text,'Done');
  assert.deepEqual(calls[1].messages[1],{role:'assistant',content:blocks});
  assert.deepEqual(calls[1].messages[2],{role:'user',content:[
    {toolResult:{toolUseId:'a1',content:[{text:'created'}]}},
    {toolResult:{toolUseId:'a2',content:[{text:'patched'}]}},
  ]});
  await events({...turn,input,tools},{'thread-id':'threadB'});
  assert.equal(JSON.stringify(calls[2]).includes('private reasoning fixture'),false);
});

test('tool-free decision keeps the schema and returns JSON for validation by the caller',async t=>{
  const {calls,post}=await fixture(t,()=>result([{text:'```json\n{"message":"ok"}\n```'}]));
  const schema={type:'object',required:['message'],properties:{message:{type:'string'}}};
  const reply=await post({...turn,text:{format:{type:'json_schema',schema}},stream:false});
  assert.equal(reply.status,200);
  assert.equal(calls[0].toolConfig,undefined);
  assert.ok(calls[0].system[0].text.endsWith(JSON.stringify(schema)));
  assert.equal((await reply.json()).output[0].content[0].text,'{"message":"ok"}');
});

test('rejects unknown calls, truncated output, provider errors and unsupported modalities without disclosing input',async t=>{
  const rejected=[
    result([{toolUse:{name:'exec_command',toolUseId:'b1',input:{cmd:'private sample'}}}],'tool_use'),
    result([{text:'private sample'}],'max_tokens'),
    Object.assign(new Error('tool private sample'),{name:'ValidationException'}),
    Object.assign(new Error('private sample'),{name:'AccessDeniedException'}),
  ];
  const {post,calls}=await fixture(t,()=>{
    const r=rejected.shift();
    if (r instanceof Error) throw r;
    return r;
  });
  const image={type:'message',role:'user',content:[{type:'input_image',image_url:'private sample'}]};
  assert.equal((await post({...turn,input:[image]})).status,400);
  assert.equal(calls.length,0);
  for (const [status,reason] of [[400,/tool call/],[400,/token limit/],[400,/tool use/],[403,/authorized/]]) {
    const response=await post(turn);
    const error=await response.text();
    assert.equal(response.status,status);
    assert.match(error,reason);
    assert.doesNotMatch(error,/private sample/);
  }
});

for (const mode of ['disconnect','shutdown']) test('cancels the AWS request on '+mode,{timeout:10_000},async t=>{
  const started=Promise.withResolvers(), cancelled=Promise.withResolvers();
  const {bridge,post}=await fixture(t,(_,signal)=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>{cancelled.resolve(); reject(signal.reason);},{once:true});
    started.resolve();
  }));
  const c=new AbortController();
  const pending=assert.rejects(post(turn,{},c.signal));
  await started.promise;
  if (mode==='disconnect') c.abort();
  else await bridge.close();
  await Promise.all([pending,cancelled.promise]);
  await bridge.close();
});

test('reasoning effort uses provider settings and Nova high omits unsupported output limits',async t=>{
  const nova='us.amazon.nova-2-lite-v1:0';
  const claude='us.anthropic.claude-sonnet-4-6';
  for (const [model,reasoningEffort,expected,limit] of [
    [nova,'high',{reasoningConfig:{type:'enabled',maxReasoningEffort:'high'}},undefined],
    [nova,'medium',{reasoningConfig:{type:'enabled',maxReasoningEffort:'medium'}},{maxTokens:3072}],
    [claude,'high',{thinking:{type:'adaptive'},output_config:{effort:'high'}},{maxTokens:3072}],
  ]) {
    const {events,calls}=await fixture(t,()=>complete,{model,reasoningEffort,maxTokens:3072});
    await events({...turn,model});
    assert.deepEqual(calls[0].additionalModelRequestFields,expected);
    assert.deepEqual(calls[0].inferenceConfig,limit);
  }
});

test('Nova receives only the supported root schema keys and unexpected tool arguments stay blocked',async t=>{
  const parameters={type:'object',properties:{title:{type:'string'}},required:['title'],additionalProperties:false};
  const tools=[{type:'function',name:'sample',parameters}];
  const {calls,post}=await fixture(t,()=>result([{toolUse:{name:'sample',toolUseId:'a1',input:{title:'sample',other:true}}}],'tool_use'));
  const r=await post({...turn,tools});
  assert.equal(r.status,400);
  assert.match((await r.json()).error.message,/Unexpected argument/);
  assert.deepEqual(Object.keys(calls[0].toolConfig.tools[0].toolSpec.inputSchema.json),['type','properties','required']);
});
