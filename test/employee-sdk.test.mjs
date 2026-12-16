import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {mkdir, mkdtemp, rm, truncate, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createEmployeeSession} from '../src/agent.mjs';

async function fixture(t) {
  const path=await mkdtemp(join(tmpdir(),'employee-sdk-'));
  const session=createEmployeeSession();
  const clients=[], threads=[], turns=[], usage=[], activity=[];
  const context={kind:'message',agent:{id:'river',generation:1},nativeWorkspace:true,
    runtime:{version:1,settings:{networkAccess:true}},soul:{version:'v1',text:'Check your work.'}};
  const protocol={settings:{reasoningEffort:'high'},operatingInstructions:'Work autonomously.',
    instructions:'Deliver the requested outcome.',threadKey:'dm-1',input:'Start the assignment.',
    employeeWorkspace:{name:'River',email:'river@employees.invalid',path,socket:join(path,'local.sock')},
    onModelUsage:row=>usage.push(row),onNativeActivity:e=>activity.push(e)};
  const paused=Promise.withResolvers();
  class Codex {
    constructor({env,config}) {
      clients.push({env,config,catalog:JSON.parse(readFileSync(config.model_catalog_json,'utf8'))});
      this.env=env;
    }
    startThread(options) {
      const id='thread-'+threads.length;
      const {env}=this;
      threads.push({id,options});
      let total=0;
      return {id,async runStreamed(prompt,options) {
        turns.push({id,prompt,options,nonce:env.PEROTTINO_COMPANY_TURN});
        return {events:(async function*(){
          const item={id:'private',type:'command_execution',command:'git push origin secret-branch'};
          yield {type:'item.started',item};
          if (prompt==='Pause') {
            paused.resolve();
            await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));
            options.signal.throwIfAborted();
          }
          if (prompt==='Fail') {yield {type:'turn.failed'};return;}
          if (prompt==='Incomplete') return;
          yield {type:'item.completed',item:{...item,status:'completed',exit_code:0}};
          yield {type:'item.completed',item:{type:'agent_message',text:'Private note, no JSON or outbound delivery.'}};
          total+=5;
          yield {type:'turn.completed',usage:{input_tokens:total,output_tokens:total}};
        })()};
      }};
    }
  }
  t.after(async()=>{await session.close();await rm(path,{recursive:true,force:true});});
  function run(input,threadKey='dm-1',signal=t.signal) {
    return session.run({...context,turnId:'wake-'+turns.length},signal,Codex,{...protocol,input,threadKey,
      employeeWorkspace:{...protocol.employeeWorkspace,companyTurn:'nonce-'+turns.length}});
  }
  return {context,protocol,clients,threads,turns,session,run,paused,usage,activity};
}

test('related wake events resume one SDK thread using only deltas and fresh tool bindings',async t=>{
  const {run,clients,threads,turns,usage,activity,session,protocol}=await fixture(t);
  await run('Start');
  await run('Different request','dm-2');
  for(let i=0;i<22;i++) assert.equal(await run('Delta '+i),undefined);
  assert.equal(clients.length,1);
  assert.equal(threads.length,2);
  const {config,catalog,env}=clients[0];
  assert.equal(catalog.models[0].base_instructions,protocol.instructions);
  assert.equal(config.developer_instructions,protocol.operatingInstructions);
  assert.equal(config.features.multi_agent,true);
  assert.equal(config.allow_login_shell,false);
  assert.equal(env.PEROTTINO_WORKSPACE_SOCKET,protocol.employeeWorkspace.socket);
  assert.equal(env.PEROTTINO_COMPANY_TURN,undefined);
  assert.ok(config.shell_environment_policy.include_only.includes('PEROTTINO_COMPANY_TURN'));
  assert.ok(!JSON.stringify(config).includes('nonce-'));
  assert.ok(threads.every(r=>r.options.workingDirectory===protocol.employeeWorkspace.path));
  assert.ok(turns.every((r,i)=>r.nonce==='nonce-'+i && !('outputSchema' in r.options) && !r.prompt.includes('nonce-')));
  assert.match(turns[0].prompt,/Check your work/);
  assert.match(turns[1].prompt,/Different request/);
  assert.ok(turns.slice(2).every((r,i)=>r.id===turns[0].id && r.prompt==='Delta '+i));
  assert.equal(usage.length,turns.length);
  assert.ok(usage.every(u=>u.status==='succeeded' && u.inputTokens===5 && u.outputTokens===5));
  assert.equal(new Set(usage.map(u=>u.callId)).size,turns.length);
  assert.equal(activity.filter(e=>e.action==='git.push' && e.status==='succeeded').length,turns.length);
  assert.doesNotMatch(JSON.stringify({activity,usage}),/nonce-|secret-branch|Private note/);
  await session.close();
  assert.equal(existsSync(env.CODEX_HOME),false);
  assert.equal(existsSync(protocol.employeeWorkspace.path),true);
});

test('old conversation handles expire and oversized transcripts rotate without losing working files',async t=>{
  const {run,clients,threads,turns,protocol}=await fixture(t);
  for (let i=0;i<9;i++) await run('Start','thread-'+i);
  await run('Continue','thread-0');
  assert.equal(threads.length,10);
  assert.match(turns.at(-1).prompt,/Check your work/);
  const note=join(protocol.employeeWorkspace.path,'note');
  await writeFile(note,'persistent');
  const home=clients[0].env.CODEX_HOME;
  const dir=join(home,'sessions','day');
  await mkdir(dir,{recursive:true});
  const file=join(dir,'transcript');
  await writeFile(file,'');
  await truncate(file,65*1024*1024);
  await run('Continue','thread-0');
  assert.equal(clients.length,2);
  assert.ok(!existsSync(home));
  assert.equal(readFileSync(note,'utf8'),'persistent');
});

test('a session rotates on settings, SOUL and binding changes and rejects untrusted mail',async t=>{
  const {run,clients,context,protocol,turns}=await fixture(t);
  await run('Start');
  for (const change of [
    ()=>context.runtime.version++,
    ()=>context.soul.version='v2',
    ()=>context.agent.generation++,
    ()=>protocol.operatingInstructions='Updated',
    ()=>protocol.settings.reasoningEffort='medium',
  ]) {
    const home=clients.at(-1).env.CODEX_HOME;
    change();
    await run('Continue');
    assert.ok(!existsSync(home));
    assert.match(turns.at(-1).prompt,/Check your work/);
  }
  context.kind='mail';
  context.externalMail=true;
  await assert.rejects(run('Private mail'),/Trusted employee/);
  assert.equal(clients.length,6);
  assert.ok(clients.every(c=>!existsSync(c.env.CODEX_HOME)));
  context.trustedOwner=true;
  await run('Founder message');
  assert.equal(clients.length,7);
  context.runtime.settings.networkAccess=false;
  await assert.rejects(run('Disabled'),/Trusted employee/);
  context.runtime.settings.networkAccess=true;
  protocol.settings.modelId='unknown.model';
  await assert.rejects(run('Unsupported'),/outside the allowed/);
  assert.equal(clients.length,7);
});

test('failed or truncated turns record a failure, discard local context and allow a fresh attempt',async t=>{
  const {run,clients,turns,usage}=await fixture(t);
  for(const input of ['Fail','Incomplete']) {
    await run('Start');
    const home=clients.at(-1).env.CODEX_HOME;
    assert.match(turns.at(-1).prompt,/Check your work/);
    await assert.rejects(run(input),/Native model/);
    assert.ok(!existsSync(home));
    assert.equal(usage.at(-1).status,'failed');
  }
  assert.equal(usage.length,4);
});

test('model prose without an explicit delivery result discards the session but counts the spend',async t=>{
  const {run,clients,protocol,usage,turns}=await fixture(t);
  let handled=false;
  protocol.isHandled=()=>handled;
  await assert.rejects(run('Start'),/without handling/);
  assert.equal(usage[0].status,'failed');
  assert.equal(usage[0].inputTokens,5);
  assert.ok(!existsSync(clients[0].env.CODEX_HOME));
  handled=true;
  await run('Retry');
  assert.equal(usage[1].status,'succeeded');
  assert.match(turns[1].prompt,/Check your work/);
});

test('simultaneous work is rejected and shutdown cancels the sole active turn before disposal',async t=>{
  const {run,clients,paused,session,usage}=await fixture(t);
  await run('Start');
  const pending=run('Pause');
  await paused.promise;
  await assert.rejects(run('Busy'),/already active/);
  const failure=assert.rejects(pending,{name:'AbortError'});
  await Promise.all([failure,session.close(),session.close()]);
  assert.deepEqual(usage.map(u=>u.status),['succeeded','failed']);
  assert.ok(!existsSync(clients[0].env.CODEX_HOME));
});
