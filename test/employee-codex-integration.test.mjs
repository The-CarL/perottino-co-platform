import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Codex} from '@openai/codex-sdk';
import {createEmployeeSession} from '../src/agent.mjs';
import {localBlobs} from '../src/company-files.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {runCompanyPulse} from '../src/company-worker.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {personalInbox} from '../src/resident.mjs';
import {startWorkspaceRuntime} from '../src/workspace-runtime.mjs';

const model=process.env.PEROTTINO_BEDROCK_MODEL||'us.openai.gpt-6-sol';
function respond(res,index,item) {
  const response={id:'resp_'+index,object:'response',model,status:'completed',output:[item],
    usage:{input_tokens:10,output_tokens:5,total_tokens:15,
      input_tokens_details:{cached_tokens:5},output_tokens_details:{reasoning_tokens:1}}};
  const events=[
    {type:'response.created',response:{...response,output:[],status:'in_progress'}},
    {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress'}},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response},
  ];
  res.writeHead(200,{'Content-Type':'text/event-stream'}).end(events.map((event,sequence_number)=>
    'event: '+event.type+'\ndata: '+JSON.stringify({...event,sequence_number})+'\n\n').join(''));
}

test('native Codex builds and shares, handles a subsequent DM, then recovers a failed turn without repeating its reply',
  {timeout:60_000},async t=>{
  const base=await mkdtemp(join(tmpdir(),'employee-session-'));
  const actor={id:'engineer',handle:'river',name:'River',role:'Product engineer',managerId:'ceo',desiredState:'active'};
  const staff=[{id:'ceo',handle:'leah',name:'Leah',role:'CEO',desiredState:'active'},actor];
  const store={employee:id=>staff.find(p=>p.id===id),listEmployees:()=>staff};
  const records=makeSqliteRecords({filename:':memory:'});
  const company=createCompanyService({records,store,adapters:{blobs:localBlobs(join(base,'drive')),modelIds:[model]}});
  const owner=(op,input)=>company.execute('owner',op,input);
  const execute=(op,input)=>company.execute(actor.id,op,input);
  const {signal}=t;
  let inboxActive=false;
  const workspace=await startWorkspaceRuntime({base,employeeId:actor.id,signal,
    inbox:personalInbox(execute,()=>inboxActive,signal)});
  const session=createEmployeeSession();
  t.after(async()=>{
    await session.close();
    await workspace.close();
    records.close();
    await rm(base,{recursive:true,force:true});
  });
  await workspace.setEnabled(true);
  const {conversation}=await owner('conversations.dm',{peerId:actor.id});
  const post=text=>owner('messages.post',{conversationId:conversation.id,text,requestId:randomUUID()});
  const brief='Write a tested square function and share it with me.';
  const followup='What does it return for twelve?';
  const shared='projects/sample/square.mjs';
  const source='export const square = n => n * n;';
  const last='Did you check the output?';
  const ack='Yes, I checked the output.';
  const firstReply='I tested square and shared '+shared+'.';
  const secondReply='The result is 144.';
  const threads=new Set();
  let requests=0,turns=0,failure;
  // Only the provider is scripted. The SDK, its native shell, both employee
  // commands, inbox claims, journal, storage and messaging are real.
  const endpoint=createServer(async(req,res)=>{
    try {
      const index=++requests;
      assert.equal(req.url,'/responses');
      assert.match(req.headers.authorization,/^AWS4-HMAC-SHA256 /);
      const chunks=[];
      for await (const chunk of req) chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks));
      assert.equal(body.model,model);
      assert.ok(req.headers['thread-id']);
      threads.add(req.headers['thread-id']);
      const shell=cmd=>{
        const tool=body.tools.flatMap(tool=>tool.type==='namespace'
          ? tool.tools.map(t=>({...t,namespace:tool.name})) : [tool]).find(t=>t.name==='exec_command');
        assert.ok(tool,'No shell available.');
        respond(res,index,{type:'function_call',name:tool.name,namespace:tool.namespace,status:'completed',
          arguments:JSON.stringify({cmd,yield_time_ms:10_000}),call_id:'call_'+index,id:'fc_'+index});
      };
      const finish=()=>respond(res,index,{type:'message',id:'msg_'+index,role:'assistant',status:'completed',
        content:[{type:'output_text',text:'Local summary only.',annotations:[]}]});
      const previous=body.input.find(i=>i.type==='function_call_output' && i.call_id==='call_'+(index-1));
      const output=String(previous?.output);
      const prompt=JSON.stringify(body.input.findLast(i=>i.role==='user')?.content);
      switch (index) {
        case 1:
          assert.ok(prompt.includes(brief));
          return shell(`printf '%s\\n' '${source}' > square.mjs && node --input-type=module -e 'import {square} from "./square.mjs"; import assert from "node:assert/strict"; assert.equal(square(7),49); console.log("square passed");'`);
        case 2:
          assert.match(output,/square passed/);
          await post(followup);
          return shell('employee-inbox summary');
        case 3:
          assert.match(output,/"dm":\s*1/);
          return shell(`employee files.fromWorkspace '{"localPath":"square.mjs","path":"${shared}"}'`);
        case 4:
          assert.ok(output.includes(shared),output);
          return shell(`employee reply '{"text":"${firstReply}"}'`);
        case 5:
          assert.match(output,/messageId/);
          return shell('employee agenda.history');
        case 6:
          assert.match(output,/entries/);
          return shell("mkdir -p checkpoint && echo 'I own square verification.' > checkpoint/WORKSPACE.md && echo notebook-written");
        case 7:
          assert.match(output,/notebook-written/);
          return finish();
        case 8:
          assert.ok(prompt.includes(followup));
          assert.ok(prompt.includes('I own square verification.'));
          return shell(`node --input-type=module -e 'import {square} from "./square.mjs"; console.log(square(12));'`);
        case 9:
          assert.match(output,/144/);
          return shell(`employee reply '{"text":"${secondReply}"}'`);
        case 10:
          assert.match(output,/messageId/);
          return shell('employee pass');
        case 11:
          assert.match(output,/pending/);
          return finish();
        case 12:
          assert.ok(prompt.includes(last));
          return shell(`employee reply '{"text":"${ack}"}'`);
        case 13:
          assert.match(output,/messageId/);
          return shell('employee pass');
        case 14:
          assert.match(output,/pending/);
          return res.writeHead(400,{'Content-Type':'application/json'}).end('{"error":{"message":"Simulated post-ack provider error"}}');
        case 15:
          assert.ok(prompt.includes(last) && prompt.includes('recovery') && prompt.includes('dm.send'));
          return shell(`employee reply '{"text":"${ack}"}'`);
        case 16:
          assert.match(output,/messageId/);
          return shell('employee pass');
        case 17:
          assert.match(output,/pending/);
          return finish();
        default: assert.fail('Unexpected inference.');
      }
    } catch (error) {
      failure??=error;
      res.writeHead(400,{'Content-Type':'application/json'}).end('{"error":{"message":"Offline fixture failed."}}');
    }
  });
  endpoint.listen(0,'127.0.0.1');
  await once(endpoint,'listening');
  t.after(()=>{endpoint.closeAllConnections();return new Promise(resolve=>endpoint.close(resolve));});

  class OfflineBedrock extends Codex {
    constructor(options) {
      options.config.model_providers['amazon-bedrock-runtime'].base_url='http://127.0.0.1:'+endpoint.address().port;
      for (const key of Object.keys(options.env)) {
        if (key.startsWith('AWS_CONTAINER_') || key==='GH_TOKEN' || key.startsWith('PEROTTINO_PROJECT')) delete options.env[key];
      }
      Object.assign(options.env,{AWS_ACCESS_KEY_ID:'AKIAXXXXXXXXXXXXXXXX',AWS_SECRET_ACCESS_KEY:'offline-fixture',AWS_EC2_METADATA_DISABLED:'true'});
      super(options);
    }
  }
  const employeeSession={run(context,signal,_impl,protocol,modelId) {
    turns++;
    return session.run(context,signal,OfflineBedrock,protocol,modelId);
  }};
  async function pulse() {
    try {
      const result=await runCompanyPulse({actor,execute,mode:'bedrock',signal,workspace,nativeWorkspace:true,employeeSession,
        onInbox:value=>{inboxActive=value?.turnId;workspace.noticeInbox(value);},decide:()=>assert.fail('Unexpected legacy decision.')});
      if (failure) throw failure;
      return result;
    } catch(error) {throw failure??error;}
  }
  assert.equal(await pulse(),'idle');
  assert.equal(turns,0);
  await post(brief);
  assert.equal(await pulse(),'worked');
  assert.equal(turns,1);
  assert.equal(requests,7);
  assert.equal(await readFile(join(workspace.path,'square.mjs'),'utf8'),source+'\n');
  const {file}=await owner('files.read',{path:shared,version:1,part:0});
  assert.equal(Buffer.from(file.contentBase64,'base64').toString(),source+'\n');
  assert.equal(file.authorId,actor.id);
  const {events}=await owner('activity.timeline',{employeeId:actor.id});
  const turn=events.find(e=>e.kind==='turn.started');
  assert.ok(turn?.turnId);
  for (const kind of ['native.shell','file.written','agenda.saved']) {
    assert.ok(events.some(e=>e.kind===kind && e.turnId===turn.turnId),'Missing attribution for '+kind);
  }
  assert.ok(!JSON.stringify(events).includes(shared),'Activity metadata must omit raw command contents.');
  assert.ok(!JSON.stringify(events).includes('I own square verification.'));
  assert.equal((await execute('worker.peek',{})).unread.dm,1,'Reading the inbox must not complete the follow-up.');
  assert.equal(await pulse(),'worked');
  assert.equal(await pulse(),'idle');
  assert.equal(turns,2);
  assert.equal(requests,11);
  assert.equal(threads.size,1,'Related DMs should use the same local thread.');
  const {messages}=await owner('messages.list',{conversationId:conversation.id});
  assert.deepEqual(messages.map(m=>m.text),[brief,followup,firstReply,secondReply]);
  const {report}=await owner('cost.usage',{groupBy:'employee'});
  assert.equal(report.totals.calls,2);
  assert.equal(report.totals.failedCalls,0);
  assert.equal(report.totals.directTokens,15*requests);

  // The provider fails after the reply and the pending close. Simulate only
  // the passage of the retry delay. A fresh SDK thread must see the receipt.
  await post(last);
  await assert.rejects(pulse());
  assert.equal(requests,14);
  assert.equal((await owner('cost.usage',{groupBy:'employee'})).report.totals.failedCalls,1);
  const summary=async()=>(await owner('agenda.summaries',{employeeIds:[actor.id]})).agendas[0];
  const pending=await summary();
  assert.equal(pending.recoveries[0].failures,1);
  const recordsBefore=(await owner('activity.timeline',{employeeId:actor.id})).events;
  assert.ok(recordsBefore.some(e=>e.kind==='turn.interrupted'));
  assert.ok(recordsBefore.some(e=>e.kind==='model.failed'));
  t.mock.timers.enable({apis:['Date'],now:pending.recoveries[0].retryAt+1000});
  assert.equal(await pulse(),'worked');
  assert.equal(await pulse(),'idle');
  assert.equal(requests,17);
  assert.equal(threads.size,2);
  assert.equal((await summary()).recoveries,undefined);
  const list=(await owner('messages.list',{conversationId:conversation.id})).messages;
  assert.deepEqual(list.map(m=>m.text),[brief,followup,firstReply,secondReply,last,ack]);
});
