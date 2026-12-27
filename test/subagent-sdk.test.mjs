import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {Codex} from '@openai/codex-sdk';
import {createEmployeeSession} from '../src/agent.mjs';
import {startWorkspaceRuntime} from '../src/workspace-runtime.mjs';
import {companySdkDecision} from '../src/company-decisions.mjs';
import {createCompanyCosts} from '../src/company-costs.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';

function respond(res,model,number,child,item) {
  const [input,output]=child===0 ? [100,20] : child===1 ? [200,30] : [10,5];
  const response={id:'resp_'+number,object:'response',model,status:'completed',output:[item],
    usage:{input_tokens:input,output_tokens:output,total_tokens:input+output,
      input_tokens_details:{cached_tokens:input/2},output_tokens_details:{reasoning_tokens:1}}};
  const events=[
    {type:'response.created',response:{...response,output:[],status:'in_progress'}},
    {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress'}},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response},
  ];
  res.writeHead(200,{'Content-Type':'text/event-stream'}).end(events.map((event,sequence_number)=>
    'event: '+event.type+'\ndata: '+JSON.stringify({...event,sequence_number})+'\n\n').join(''));
}

function offlineProvider(endpoint,socket) {
  // Keep the deployed CLI, feature flags, model catalog and permission settings.
  // Route all model calls to the test process and supply only synthetic credentials.
  return class OfflineBedrock extends Codex {
    constructor(options) {
      options.config.model_providers['amazon-bedrock-runtime'].base_url='http://127.0.0.1:'+endpoint.address().port;
      if (socket) assert.equal(options.env.PEROTTINO_WORKSPACE_SOCKET,socket);
      for (const key of Object.keys(options.env))
        if (key.startsWith('AWS_CONTAINER_') || key.startsWith('PEROTTINO_') || key==='GH_TOKEN') delete options.env[key];
      if (socket) options.env.PEROTTINO_WORKSPACE_SOCKET=socket;
      Object.assign(options.env,{AWS_ACCESS_KEY_ID:'AKIAXXXXXXXXXXXXXXXX',AWS_SECRET_ACCESS_KEY:'offline-fixture',AWS_EC2_METADATA_DISABLED:'true'});
      super(options);
    }
  };
}

for (const mode of ['decision','employee'])
test('the native SDK meters two concurrent helpers and a resumed '+mode+' turn once each against local Bedrock', {timeout:60_000},async t=>{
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
  const answer=mode==='employee' ? 'Samples checked.' : JSON.stringify({decision});
  const running=new Set(),both=Promise.withResolvers();
  const threads=new Set();
  let requests=0,joined=false,resumed=false,failure;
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
      const child=prompts.findIndex(prompt=>body.input.some(m=>m.role==='user' && JSON.stringify(m.content).includes(prompt)));
      if (mode==='employee' && child<0) {
        assert.ok(body.input.some(m=>['system','developer'].includes(m.role)
          && JSON.stringify(m.content).includes('Check independent samples in parallel')));
        assert.equal(body.text?.format?.schema,undefined);
      }
      const thread=req.headers['thread-id'];
      assert.ok(thread);
      threads.add(thread);
      const call=(name,args)=>{
        const tool=tools.find(t=>t.name===name);
        assert.ok(tool,'Missing native tool '+name);
        respond(res,modelId,number,child,{type:'function_call',name,namespace:tool.namespace,status:'completed',
          arguments:JSON.stringify(args),call_id:'call_'+number,id:'fc_'+number});
      };
      const reply=text=>respond(res,modelId,number,child,{type:'message',id:'msg_'+number,role:'assistant',status:'completed',
        content:[{type:'output_text',text,annotations:[]}]});
      if (resumed) {
        assert.equal(child,-1);
        return reply(answer);
      }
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
      reply(answer);
    } catch (error) {
      failure??=error;
      both.resolve();
      res.writeHead(400,{'Content-Type':'application/json'}).end('{"error":{"message":"Offline fixture failed."}}');
    }
  });
  endpoint.listen(0,'127.0.0.1');
  await once(endpoint,'listening');
  t.after(()=>{both.resolve();endpoint.closeAllConnections();return new Promise(resolve=>endpoint.close(resolve));});

  const OfflineBedrock=offlineProvider(endpoint);
  const activity=[],usage=[],session=mode==='employee' ? createEmployeeSession() : {};
  t.after(()=>session.close?.());
  const decide=async()=>{
    const hooks={onNativeActivity:event=>activity.push(event),onModelUsage:row=>usage.push(row)};
    const signal=AbortSignal.timeout(25_000);
    try {
      if (mode==='employee') {
        await session.run(context,signal,OfflineBedrock,{...hooks,settings,
          instructions:'Check independent samples in parallel.',operatingInstructions:companyPrinciples,
          threadKey:'samples',input:resumed ? 'Confirm the results.' : 'Begin work.',
          employeeWorkspace:{name:context.agent.name,email:'ada@employees.invalid',path:path.join(workspace,'ada')}});
      } else {
        assert.deepEqual(await companySdkDecision(context,signal,{...hooks,session,CodexImplementation:OfflineBedrock}),decision);
      }
    } catch (error) { throw failure??error; }
  };
  await decide();
  assert.equal(running.size,2);
  assert.ok(joined);
  const firstDirectRequests=requests-2; // The CLI can join both children in one or two waits.
  resumed=true;
  await decide();
  assert.equal(threads.size,3,'The second decision must reuse the parent thread.');
  assert.equal(requests,firstDirectRequests+3);
  const completed=activity.filter(e=>e.kind==='native.subagent' && e.status==='succeeded');
  assert.equal(completed.filter(e=>e.action==='spawn_agent').length,2);
  assert.ok(completed.some(e=>e.action==='wait'));
  const exported=JSON.stringify({activity,usage});
  for (const sensitive of [...prompts,...findings,...threads,companyPrinciples,'offline-fixture'])
    assert.ok(!exported.includes(sensitive),'Only sanitized usage and activity should leave the worker.');

  const direct=usage.filter(r=>r.usageKind==='direct');
  const helpers=usage.filter(r=>r.usageKind==='subagent').sort((a,b)=>a.inputTokens-b.inputTokens);
  const counts=r=>[r.inputTokens,r.outputTokens,r.cachedInputTokens,r.reasoningOutputTokens];
  assert.deepEqual(direct.map(counts),[
    [10*firstDirectRequests,5*firstDirectRequests,5*firstDirectRequests,firstDirectRequests],
    [10,5,5,1], // The SDK parent summary includes all previous requests on resume.
  ]);
  assert.deepEqual(helpers.map(counts),[[100,20,50,1],[200,30,100,1]]);
  assert.ok(helpers.every(r=>r.parentCallId===direct[0].callId));
  const refs=completed.filter(e=>e.action==='spawn_agent').map(e=>e.helperRef);
  assert.equal(new Set(refs).size,2);
  assert.ok(helpers.every(r=>refs.includes(r.helperRef) && /^[a-f0-9]{24}$/.test(r.helperRef)));
  assert.ok(helpers.every(r=>Number.isSafeInteger(r.startedMs) && r.finishedMs>=r.startedMs));
  assert.equal(usage.length,4);
  assert.equal(new Set(usage.map(r=>r.callId)).size,4);
  assert.ok(usage.every(r=>r.model===modelId && !r.partial && r.status==='succeeded'));

  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const costs=createCompanyCosts({records,now:()=>Date.UTC(2026,1,1),getRun:async()=>({id:'ceo'})});
  for (const row of [...usage,...usage]) await costs.execute('ada','cost.record',row);
  const {report}=await costs.execute('owner','cost.usage',{groupBy:'employee'});
  assert.deepEqual(report.rows.map(row=>row.key),['ada']);
  const {calls,subagentTurns,directTokens,subagentTokens,totalTokens}=report.totals;
  assert.deepEqual([calls,subagentTurns],[2,2]);
  assert.equal(directTokens,(firstDirectRequests+1)*15);
  assert.equal(subagentTokens,350);
  assert.equal(totalTokens,directTokens+subagentTokens);
});

test('the real CLI parent can check its inbox and reply while a helper is blocked, then resume with exclusive company access',{timeout:60_000},async t=>{
  const base=await mkdtemp(path.join(tmpdir(),'employee-parent-'));
  const helperPending=Promise.withResolvers(),acknowledged=Promise.withResolvers();
  const messageId='m-'+'1'.repeat(40),actions=[];
  const workspace=await startWorkspaceRuntime({base,employeeId:'ada',signal:t.signal,inbox:async(name,args)=>{
    actions.push(name);
    if (name==='list') return {messages:[{messageId,senderId:'owner'}]};
    assert.equal(name,'read');
    assert.deepEqual(args,[messageId]);
    return {messageId,senderId:'owner',text:'Switch to the copper sample.'};
  }});
  const session=createEmployeeSession();
  t.after(async()=>{await session.close();await workspace.close();await rm(base,{recursive:true,force:true});});
  await workspace.setEnabled(true);
  const modelId=process.env.PEROTTINO_BEDROCK_MODEL||'us.openai.gpt-6-sol';
  const settings={modelId,networkAccess:true,reasoningEffort:'high'};
  const context={kind:'pulse',nativeWorkspace:true,agent:{id:'ada',name:'Ada Reed'},runtime:{settings},allowed:['pass']};
  const calls=[];
  let parent,number=0,resumed=false,failure,helperFinished=false;
  const endpoint=createServer(async(req,res)=>{
    try {
      const n=++number;
      assert.ok(n<=10);
      const chunks=[];
      for await (const chunk of req) chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks));
      const call=(name,args)=>{
        const tools=body.tools.flatMap(tool=>tool.type==='namespace' ? tool.tools.map(t=>({...t,namespace:tool.name})) : [tool]);
        const tool=tools.find(t=>t.name===name);
        assert.ok(tool,'Missing native tool '+name);
        respond(res,modelId,n,-1,{type:'function_call',name,namespace:tool.namespace,status:'completed',
          arguments:JSON.stringify(args),call_id:'call_'+n,id:'fc_'+n});
      };
      const done=()=>respond(res,modelId,n,-1,{type:'message',id:'msg_'+n,role:'assistant',status:'completed',
        content:[{type:'output_text',text:'Done',annotations:[]}]});
      const outputs=body.input.filter(item=>item.type==='function_call_output').map(item=>item.output);
      const helper=body.input.some(m=>m.role==='user' && JSON.stringify(m.content).includes('Inspect sample'));
      if (helper) {
        if (!outputs.length) {
          // Causal barrier: withhold the helper's first response until the parent
          // receives the successful acknowledgement through the workspace socket.
          actions.push('helper pending');
          helperPending.resolve();
          await acknowledged.promise;
          actions.push('helper released');
          return call('exec_command',{cmd:'employee pass; employee reply; employee agenda.save',yield_time_ms:10_000});
        }
        assert.equal(outputs.at(-1).match(/parent thread/g)?.length,3);
        helperFinished=true;
        return done();
      }
      if (!resumed) {
        if (!outputs.length) return call('spawn_agent',{message:'Inspect sample'});
        if (outputs.length===1) {
          await helperPending.promise;
          return call('exec_command',{cmd:'employee-inbox list && employee-inbox read '+messageId,yield_time_ms:10_000});
        }
        if (outputs.length===2) {
          assert.match(outputs.at(-1),/Switch to the copper sample/);
          const reply=JSON.stringify({peerId:'owner',replyTo:messageId,text:'Switching to copper.'});
          return call('exec_command',{cmd:"employee dm.send '"+reply+"'",yield_time_ms:10_000});
        }
        if (outputs.length===3) {
          assert.match(outputs.at(-1),/parent command accepted/);
          assert.equal(helperFinished,false);
          acknowledged.resolve();
          return call('wait_agent',{targets:[JSON.parse(outputs[0]).agent_id],timeout_ms:10_000});
        }
        assert.ok(helperFinished);
      }
      if (calls.length<(resumed?3:2)) return call('exec_command',{cmd:'employee pass',yield_time_ms:10_000});
      assert.match(outputs.at(-1),/parent command accepted/);
      done();
    } catch (error) {
      failure??=error;
      helperPending.resolve();acknowledged.resolve();
      res.writeHead(400,{'Content-Type':'application/json'}).end('{"error":{"message":"Offline fixture failed."}}');
    }
  });
  endpoint.listen(0,'127.0.0.1');
  await once(endpoint,'listening');
  t.after(()=>{helperPending.resolve();acknowledged.resolve();endpoint.closeAllConnections();return new Promise(resolve=>endpoint.close(resolve));});
  const OfflineBedrock=offlineProvider(endpoint,workspace.socket);
  for (const prompt of ['Begin','Resume']) {
    parent=undefined;
    const unbind=workspace.bindCompanyTools(async(op,input)=>{
      if (op==='dm.send') {
        assert.deepEqual(input,{peerId:'owner',replyTo:messageId,text:'Switching to copper.'});
        actions.push('parent acknowledged');
      }
      calls.push(op);
      return {message:'parent command accepted'};
    },()=>parent);
    try {
      await session.run(context,AbortSignal.timeout(25_000),OfflineBedrock,{settings,
        instructions:'Process the sample.',threadKey:'sample',input:prompt,onParentThread:id=>{parent=id;},
        employeeWorkspace:{name:context.agent.name,email:'ada@employees.invalid',path:workspace.path,
          socket:workspace.socket,companyTurn:unbind.binding}});
    } catch (error) { throw failure??error; }
    finally {await unbind();}
    assert.ifError(failure);
    resumed=true;
  }
  assert.deepEqual(calls,['dm.send','pass','pass']);
  assert.deepEqual(actions,['helper pending','list','read','parent acknowledged','helper released']);
});
