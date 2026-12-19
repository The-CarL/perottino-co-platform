import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {BedrockRuntimeClient,ConverseCommand} from '@aws-sdk/client-bedrock-runtime';
import {Codex} from '@openai/codex-sdk';
import {createEmployeeSession,sdkDecision} from '../src/agent.mjs';

const modelId='us.amazon.nova-pro-v1:0';
function env(t,name,value) {
  const prior=process.env[name];
  process.env[name]=value;
  t.after(()=>{if(prior===undefined) delete process.env[name];else process.env[name]=prior;});
}
function reply(block) {
  return {output:{message:{role:'assistant',content:[block]}},stopReason:block.toolUse?'tool_use':'end_turn',
    usage:{inputTokens:30,outputTokens:20}};
}

function offlineProvider(clients=[]) {
  return class Offline extends Codex {
    constructor(options) {
      const {env,config}=options;
      const provider=config.model_providers[config.model_provider];
      assert.equal(config.model_provider,'company-bedrock-converse');
      if (!config.features.shell_tool) assert.equal(config.shell_environment_policy.inherit,'none');
      assert.match(provider.base_url,/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
      assert.ok(env[provider.env_key]);
      assert.ok(!JSON.stringify(config).includes(env[provider.env_key]));
      for (const key of Object.keys(env))
        if (key.startsWith('AWS_CONTAINER_') || key==='GH_TOKEN') delete env[key];
      clients.push({env,provider});
      super(options);
    }
  };
}

async function fixture(t) {
  env(t,'PEROTTINO_BEDROCK_CATALOG','1');
  const path=await mkdtemp(join(tmpdir(),'employee-converse-'));
  const session=createEmployeeSession();
  t.after(async()=>{await session.close();await rm(path,{recursive:true,force:true});});
  const clients=[];
  return {path,session,usage:[],activity:[],clients,Offline:offlineProvider(clients)};
}

test('the pinned Codex CLI runs a workspace tool and resumes through Converse without passing the bridge key to tools',
  {timeout:60_000},async t=>{
  const {path,session,usage,activity,clients,Offline}=await fixture(t);
  const requests=[];
  // Replace only the AWS send. Keep the worker, CLI, tool execution, loopback
  // transport, history replay and metering in the test path.
  t.mock.method(BedrockRuntimeClient.prototype,'send',async command=>{
    assert.ok(command instanceof ConverseCommand);
    requests.push(command.input);
    if(requests.length===1) return reply({toolUse:{name:'exec_command',toolUseId:'local_action',
      input:{cmd:'test -z "$PEROTTINO_CONVERSE_KEY" && printf fixture-ready',yield_time_ms:10_000}}});
    return reply({text:'Work complete.'});
  });
  const context={kind:'message',agent:{id:'river',generation:1},nativeWorkspace:true,
    runtime:{version:1,settings:{networkAccess:true}},history:[{text:'Earlier message'}]};
  const protocol={settings:{modelId,reasoningEffort:'high'},operatingInstructions:'Check the current directory.',
    instructions:'Deliver the requested outcome.',threadKey:'dm',input:'Start the assignment.',
    employeeWorkspace:{name:'River',email:'river@employees.invalid',path},
    onModelUsage:row=>usage.push(row),onNativeActivity:e=>activity.push(e)};
  const run=()=>session.run(context,t.signal,Offline,protocol);
  await run();
  assert.equal(requests.length,2);
  assert.ok(requests[0].toolConfig.tools.some(tool=>tool.toolSpec.name==='exec_command'));
  assert.ok(requests[0].toolConfig.tools.some(tool=>tool.toolSpec.name.endsWith('spawn_agent')));
  assert.equal(requests[0].additionalModelRequestFields,undefined);
  assert.equal(requests[0].inferenceConfig.maxTokens,4096);
  const output=requests[1].messages.at(-1).content.find(b=>b.toolResult)?.toolResult;
  assert.equal(output?.toolUseId,'local_action');
  assert.match(JSON.stringify(output.content),/fixture-ready/);
  const shell=activity.find(e=>e.kind==='native.shell' && e.status==='succeeded');
  assert.equal(shell.commandName,'test');
  assert.equal(shell.exitCode,0);
  assert.ok(Number.isSafeInteger(shell.durationMs));
  assert.ok(activity.some(e=>e.itemId===shell.itemId && e.status==='started'));
  assert.doesNotMatch(JSON.stringify(activity),/PEROTTINO_CONVERSE_KEY|printf|fixture-ready/);
  protocol.input='Continue the assignment.';
  await run();
  assert.equal(clients.length,1);
  assert.match(JSON.stringify(requests[2].messages),/Work complete/);
  assert.ok(requests.every(input=>input.modelId===modelId));
  assert.deepEqual(usage.map(r=>[r.model,r.inputTokens,r.outputTokens,r.reasoningEffort]),
    [[modelId,60,40,undefined],[modelId,30,20,undefined]]);
  assert.ok(usage.every(row=>!row.partial));

  // A new provider selection starts a clean SDK session with durable context.
  protocol.settings.modelId='us.anthropic.claude-sonnet-4-6';
  protocol.settings.converseMaxTokens=8192;
  await run();
  assert.equal(clients.length,2);
  assert.equal(requests[3].modelId,protocol.settings.modelId);
  assert.equal(requests[3].inferenceConfig.maxTokens,8192);
  assert.equal(requests[3].additionalModelRequestFields.output_config.effort,'high');
  assert.equal(usage[2].reasoningEffort,'high');
  assert.match(JSON.stringify(requests[3].messages),/Earlier message/);
  assert.doesNotMatch(JSON.stringify(requests[3].messages),/fixture-ready/);
  // A profile's name contains no provider hints. The owner-selected adapter
  // must govern the CLI catalog, wire fields and tool schema together.
  protocol.settings.modelId='abc123def456';
  protocol.settings.capability={adapter:'nova-reasoning',efforts:['high']};
  await run();
  assert.equal(requests[4].modelId,protocol.settings.modelId);
  assert.deepEqual(requests[4].additionalModelRequestFields,{reasoningConfig:{type:'enabled',maxReasoningEffort:'high'}});
  assert.equal(requests[4].inferenceConfig,undefined);
  assert.ok(requests[4].toolConfig.tools.every(({toolSpec})=>!('additionalProperties' in toolSpec.inputSchema.json)));
  assert.equal(usage[3].reasoningEffort,'high');
  protocol.settings.capability={adapter:'converse',efforts:[]};
  await run();
  assert.equal(clients.length,4);
  assert.equal(requests[5].additionalModelRequestFields,undefined);
  assert.equal(requests[5].inferenceConfig.maxTokens,8192);
  assert.equal(usage[4].reasoningEffort,undefined);
  protocol.settings.capability={adapter:'unsupported',efforts:[]};
  await assert.rejects(run(),/Invalid Bedrock adapter/);
  await session.close();
  for (const {env,provider} of clients) {
    assert.equal(env[provider.env_key],undefined);
    assert.ok(!existsSync(env.CODEX_HOME));
    await assert.rejects(fetch(provider.base_url+'/responses',{signal:AbortSignal.timeout(2000)}),TypeError);
  }
});

test('the decision SDK permits an explicitly configured Converse ID with no shell or untrusted endpoint',{timeout:60_000},async t=>{
  env(t,'PEROTTINO_BEDROCK_CATALOG','0');
  env(t,'PEROTTINO_BEDROCK_MODELS',modelId);
  const protocol={settings:{modelId,reasoningEffort:'default'},schema:{type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false},
    instructions:'Return the result.',validate:value=>value};
  const calls=[],Offline=offlineProvider();
  t.mock.method(BedrockRuntimeClient.prototype,'send',async command=>{
    calls.push(command.input);
    return reply({text:'{"ok":true}'});
  });
  const run=()=>sdkDecision({message:'hello'},t.signal,Offline,protocol);
  assert.deepEqual(await run(),{ok:true});
  assert.equal(calls.length,1);
  assert.equal(calls[0].toolConfig,undefined);
  assert.match(JSON.stringify(calls[0].system),/additionalProperties/);
  protocol.settings.modelId='amazon.nova-lite-v1:0';
  await assert.rejects(run(),/outside the allowed deployment/);
  process.env.PEROTTINO_BEDROCK_CATALOG='1';
  protocol.settings.modelId='https://invalid.example/path';
  await assert.rejects(run(),/Invalid Bedrock/);
  assert.equal(calls.length,1);
});

test('Converse namespace tools spawn and join a Codex helper with separately attributed usage',{timeout:60_000},async t=>{
  const {path,session,usage,activity,Offline}=await fixture(t);
  let joined=false,failure,requests=0;
  t.mock.method(BedrockRuntimeClient.prototype,'send',async ({input})=>{
    try {
      assert.equal(input.modelId,modelId);
      assert.ok(++requests<=6);
      if (input.messages.some(m=>m.role==='user' && m.content.some(block=>block.text?.includes('Inspect sample'))))
        return reply({text:'Sample confirmed.'});
      const result=input.messages.at(-1).content.find(b=>b.toolResult)?.toolResult;
      function tool(name,args) {
        const match=input.toolConfig.tools.find(tool=>tool.toolSpec.name.endsWith('__'+name));
        assert.ok(match,'Missing namespace tool '+name);
        return reply({toolUse:{name:match.toolSpec.name,toolUseId:'call_'+requests,input:args}});
      }
      if (!result) return tool('spawn_agent',{message:'Inspect sample'});
      const output=JSON.parse(result.content[0].text);
      if (output.agent_id) return tool('wait_agent',{targets:[output.agent_id],timeout_ms:10_000});
      assert.equal(Object.values(output.status)[0].completed,'Sample confirmed.');
      joined=true;
      return reply({text:'Complete.'});
    } catch (error) { failure??=error;throw error; }
  });
  try {
    await session.run({kind:'message',agent:{id:'river'},nativeWorkspace:true},t.signal,Offline,{
      settings:{modelId},instructions:'Inspect the supplied input.',threadKey:'sample',input:'Start the assignment.',
      employeeWorkspace:{name:'River',email:'river@employees.invalid',path},
      onModelUsage:row=>usage.push(row),onNativeActivity:e=>activity.push(e),
    });
  } catch (error) { throw failure??error; }
  assert.ok(joined);
  assert.ok(activity.some(e=>e.action==='spawn_agent' && e.status==='succeeded'));
  const parent=usage.find(row=>row.usageKind==='direct');
  const helper=usage.find(row=>row.usageKind==='subagent');
  assert.equal(usage.length,2);
  assert.equal(helper.parentCallId,parent.callId);
  assert.equal(helper.inputTokens,30);
  assert.equal(parent.inputTokens,90);
  assert.ok(usage.every(row=>!row.partial && row.model===modelId && row.reasoningEffort===undefined));
});

test('owner adapter selects native Responses and constrains reasoning for an otherwise unknown model',async t=>{
  env(t,'PEROTTINO_BEDROCK_CATALOG','1');
  const modelId='global.example.next-model';
  const protocol={settings:{modelId,reasoningEffort:'high',capability:{adapter:'responses',efforts:['high']}},
    instructions:'Return the result.',validate:value=>value};
  class Native {
    constructor({config}) {
      assert.equal(config.model_provider,'amazon-bedrock-runtime');
      assert.equal(config.model,modelId);
    }
    startThread(options) {
      assert.equal(options.modelReasoningEffort,'high');
      return {run:async()=>({finalResponse:'{"ok":true}'})};
    }
  }
  assert.deepEqual(await sdkDecision({},t.signal,Native,protocol),{ok:true});
});
