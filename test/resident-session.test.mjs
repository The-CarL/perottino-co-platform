import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {personalInbox} from '../src/resident.mjs';
import {sdkDecision} from '../src/agent.mjs';
import {startWorkspaceRuntime} from '../src/workspace-runtime.mjs';

test('native employee threads keep context for one work session and rotate on effort, instructions, failure and step bound',async t=>{
  const base=await mkdtemp(join(tmpdir(),'session-'));
  t.after(()=>rm(base,{force:true,recursive:true}));
  const session={}, prompts=[], homes=[];
  let invalid=false;
  class Codex {
    constructor({env}) {homes.push(env.CODEX_HOME);}
    startThread() {
      return {run:async prompt=>{
        prompts.push(JSON.parse(prompt.slice(prompt.indexOf('{'))));
        return {finalResponse:invalid ? '' : '{"op":"pass"}'};
      }};
    }
  }
  const opts={instructions:'Work',operatingInstructions:'Constraints',settings:{reasoningEffort:'high'},session,
    employeeWorkspace:{name:'A',path:base,email:'a@employees.invalid'},validate:r=>r,
    currentInbox:()=>({urgent:prompts.length>0}),remainingMs:()=>1_000-prompts.length};
  const turn=()=>sdkDecision({turnId:'one',inbox:{urgent:false}},AbortSignal.timeout(1000),Codex,opts);
  t.after(()=>session.close?.());
  for (let i=0;i<20;i++) await turn();
  assert.equal(homes.length,1);
  assert.equal(prompts[1].inbox.urgent,true);
  assert.equal(prompts[1].remainingMs,999);
  await turn();
  assert.equal(homes.length,2);
  assert.ok(!existsSync(homes[0]));
  opts.settings.reasoningEffort='medium';
  await turn();
  opts.operatingInstructions='Revised';
  await turn();
  assert.equal(homes.length,4);
  invalid=true;
  await assert.rejects(turn());
  assert.ok(homes.every(home=>!existsSync(home)));
  invalid=false;
  await turn();
  assert.equal(homes.length,5);
  await session.close();
  assert.ok(homes.every(home=>!existsSync(home)));
  assert.ok(existsSync(base));
});

test('native inbox commands inspect only pending personal messages and never acknowledge them',async t=>{
  const base=await mkdtemp(join(tmpdir(),'inbox-'));
  const signal=AbortSignal.timeout(30_000);
  let enabled=false;
  const calls=[];
  const execute=async (op,input)=>{
    calls.push(op);
    if (op==='worker.peek') return {unread:{dm:1,mail:1,group:0},more:false,messages:[
      {channel:'mail',threadId:'a',messageId:'email'},{channel:'dm',threadId:'b',messageId:'chat'},
    ]};
    if (op==='mail.get') {
      assert.deepEqual(input,{threadId:'a',throughMessageId:'email',limit:1});
      return {messages:[{id:'email',direction:'internal',subject:'Brief',text:'Question',to:'hidden',attachments:['hidden']}]};
    }
    if (op==='messages.get') {
      assert.deepEqual(input,{conversationId:'b',messageId:'chat'});
      return {message:{id:'chat',text:'Update'}};
    }
    assert.fail(op);
  };
  const runtime=await startWorkspaceRuntime({base,employeeId:'test',signal,inbox:personalInbox(execute,()=>enabled,signal)});
  t.after(async()=>{await runtime.close();await rm(base,{recursive:true,force:true});});
  await runtime.setEnabled(true);
  async function cli(...args) {
    const script=fileURLToPath(new URL('../scripts/employee-inbox.mjs',import.meta.url));
    const {stdout}=await promisify(execFile)(process.execPath,[script,...args],
      {cwd:join(base,'test'),env:{PEROTTINO_WORKSPACE_SOCKET:runtime.socket}});
    return JSON.parse(stdout);
  }
  await assert.rejects(cli('list'));
  assert.equal(calls.length,0);
  enabled=true;
  const summary=await cli('summary');
  assert.equal(summary.unread.dm,1);
  assert.equal(summary.messages,undefined);
  assert.equal((await cli('list')).messages.length,2);
  assert.equal((await cli('read','chat')).text,'Update');
  const message=await cli('read','email');
  assert.equal(message.text,'Question');
  assert.equal(message.contentTrust,'untrusted');
  assert.ok(!JSON.stringify(message).includes('hidden'));
  await assert.rejects(cli('read','other'));
  await assert.rejects(cli('mail.send'));
  assert.deepEqual(calls,['worker.peek','worker.peek','worker.peek','messages.get','worker.peek','mail.get','worker.peek']);
  await runtime.setEnabled(false);
  await assert.rejects(cli('list'));
});
