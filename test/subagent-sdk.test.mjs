import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {Codex} from '@openai/codex-sdk';
import {companySdkDecision} from '../src/company-decisions.mjs';

function respond(res,model,number,item) {
  const response={id:'resp_'+number,object:'response',model,status:'completed',output:[item],
    usage:{input_tokens:1,output_tokens:1,total_tokens:2}};
  const events=[
    {type:'response.created',response:{...response,output:[],status:'in_progress'}},
    {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress'}},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response},
  ];
  res.writeHead(200,{'Content-Type':'text/event-stream'}).end(events.map((event,sequence_number)=>
    'event: '+event.type+'\ndata: '+JSON.stringify({...event,sequence_number})+'\n\n').join(''));
}

test('the native employee SDK runs two helpers concurrently and collects both results through a local Bedrock fixture', {timeout:60_000},async t=>{
  const workspace=await mkdtemp(path.join(tmpdir(),'employee-parallel-'));
  t.after(()=>rm(workspace,{recursive:true,force:true}));
  for (const [key,value] of Object.entries({PEROTTINO_WORKSPACE:workspace,AGENT_ID:'ada'})) {
    const prior=process.env[key];
    process.env[key]=value;
    t.after(()=>{if(prior===undefined) delete process.env[key]; else process.env[key]=prior;});
  }
  const modelId=process.env.PEROTTINO_BEDROCK_MODEL||'us.openai.gpt-6-sol';
  const companyPrinciples='Check only the supplied offline samples.';
  const settings={modelId,networkAccess:true,reasoningEffort:'high',companyPrinciples};
  const context={kind:'pulse',nativeWorkspace:true,agent:{id:'ada',name:'Ada Reed'},runtime:{settings},allowed:['pass']};
  const prompts=['Check sample alpha','Check sample beta'];
  const findings=['Alpha confirmed 4871','Beta confirmed 5678'];
  const decision={op:'pass',input:{}};
  const running=new Set(),both=Promise.withResolvers();
  let requests=0,joined=false,failure;
  const endpoint=createServer(async(req,res)=>{
    try {
      const number=++requests;
      assert.ok(number<=9,'The worker must finish after collecting both results.');
      assert.equal(req.url,'/responses');
      assert.match(req.headers.authorization,/^AWS4-HMAC-SHA256 /);
      const chunks=[];
      for await (const chunk of req) chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks));
      assert.equal(body.model,modelId);
      assert.equal(body.reasoning?.effort,'high');
      assert.ok(body.input.some(m=>m.role==='developer' && JSON.stringify(m.content).includes(companyPrinciples)));
      const tools=body.tools.flatMap(tool=>tool.type==='namespace' ? tool.tools.map(t=>({...t,namespace:tool.name})) : [tool]);
      assert.ok(tools.some(tool=>tool.name==='exec_command'));
      const call=(name,args)=>{
        const tool=tools.find(t=>t.name===name);
        assert.ok(tool,'Missing native tool '+name);
        respond(res,modelId,number,{type:'function_call',name,namespace:tool.namespace,status:'completed',
          arguments:JSON.stringify(args),call_id:'call_'+number,id:'fc_'+number});
      };
      const reply=text=>respond(res,modelId,number,{type:'message',id:'msg_'+number,role:'assistant',status:'completed',
        content:[{type:'output_text',text,annotations:[]}]});
      const child=prompts.findIndex(prompt=>body.input.some(m=>m.role==='user' && JSON.stringify(m.content).includes(prompt)));
      if (child>=0) {
        assert.ok(!tools.some(tool=>tool.name==='spawn_agent'),'A helper cannot recursively fan out.');
        assert.ok(!running.has(child));
        running.add(child);
        // Neither request can complete until both native children have arrived.
        if (running.size===2) both.resolve();
        await both.promise;
        return reply(findings[child]);
      }
      const outputs=body.input.filter(item=>item.type==='function_call_output').map(item=>JSON.parse(item.output));
      const ids=outputs.flatMap(result=>result.agent_id ? [result.agent_id] : []);
      if (ids.length<2) return call('spawn_agent',{message:prompts[ids.length]});
      assert.equal(new Set(ids).size,2);
      // wait_agent may return the first completed child. Join the other one too.
      const pending=ids.filter((id,i)=>!outputs.some(result=>result.status?.[id]?.completed===findings[i]));
      if (pending.length) return call('wait_agent',{targets:pending,timeout_ms:10_000});
      joined=true;
      reply(JSON.stringify({decision}));
    } catch (error) {
      failure??=error;
      both.resolve();
      res.writeHead(400,{'Content-Type':'application/json'}).end('{"error":{"message":"Offline fixture failed."}}');
    }
  });
  endpoint.listen(0,'127.0.0.1');
  await once(endpoint,'listening');
  t.after(()=>{both.resolve();endpoint.closeAllConnections();return new Promise(resolve=>endpoint.close(resolve));});

  // Keep the deployed CLI, feature flags, model catalog and permission settings.
  // Route all model calls to the test process and supply only synthetic credentials.
  class OfflineBedrock extends Codex {
    constructor(options) {
      options.config.model_providers['amazon-bedrock-runtime'].base_url='http://127.0.0.1:'+endpoint.address().port;
      for (const key of Object.keys(options.env))
        if (key.startsWith('AWS_CONTAINER_') || key.startsWith('PEROTTINO_') || key==='GH_TOKEN') delete options.env[key];
      Object.assign(options.env,{AWS_ACCESS_KEY_ID:'AKIAXXXXXXXXXXXXXXXX',AWS_SECRET_ACCESS_KEY:'offline-fixture',AWS_EC2_METADATA_DISABLED:'true'});
      super(options);
    }
  }
  const activity=[];
  try {
    assert.deepEqual(await companySdkDecision(context,AbortSignal.timeout(45_000),{
      CodexImplementation:OfflineBedrock,onNativeActivity:event=>activity.push(event),
    }),decision);
  } catch (error) { throw failure??error; }
  assert.equal(running.size,2);
  assert.ok(joined);
  const completed=activity.filter(e=>e.kind==='native.subagent' && e.status==='succeeded');
  assert.equal(completed.filter(e=>e.action==='spawn_agent').length,2);
  assert.ok(completed.some(e=>e.action==='wait'));
  for (const sensitive of [...prompts,...findings]) assert.ok(!JSON.stringify(activity).includes(sensitive));
});
