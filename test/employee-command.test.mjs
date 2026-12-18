import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { activeEmployeeTurn, withEmployeeTurn } from '../src/company-events.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { startWorkspaceRuntime } from '../src/workspace-runtime.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../scripts/employee.mjs',import.meta.url));
const inbox = fileURLToPath(new URL('../scripts/employee-inbox.mjs',import.meta.url));

async function setup(t) {
  const base = await mkdtemp(join(tmpdir(),'company-command-'));
  const runtime = await startWorkspaceRuntime({base,employeeId:'tester',inbox:async op => ({op})});
  t.after(async () => {await runtime.close(); await rm(base,{recursive:true,force:true});});
  assert.equal(runtime.path,join(runtime.base,'tester'));
  assert.throws(() => runtime.bindCompanyTools(async () => {}),/Cannot bind/);
  await runtime.setEnabled(true);
  function shell(turn,args,{entry=cli,cwd=runtime.path,stdin,thread='parent'}={}) {
    const env = {
      PATH:dirname(process.execPath) + ':/usr/bin:/bin',
      PEROTTINO_WORKSPACE_SOCKET:runtime.socket,
      PEROTTINO_COMPANY_TURN:turn?.binding,
      ...(thread && {CODEX_THREAD_ID:thread}),
    };
    const result = run(entry,args,{env,cwd,timeout:10_000});
    result.child.stdin.end(stdin);
    return result;
  }
  return {runtime,shell};
}

test('employee uses named operations with shell JSON, stdin, no-argument and help inputs',async t => {
  const {runtime,shell}=await setup(t);
  const calls=[];
  const turnId='a'.repeat(64);
  const unbind=withEmployeeTurn('tester',turnId,() => runtime.bindCompanyTools(async (op,input) => {
    await Promise.resolve();
    assert.deepEqual(activeEmployeeTurn(),{employeeId:'tester',turnId});
    calls.push([op,input]);
    return op==='help' ? 'directory.team | files.write' : {ok:true};
  },()=>'parent'));
  assert.equal(activeEmployeeTurn(),undefined);
  assert.equal((await shell(unbind,['help'])).stdout.trim(),'directory.team | files.write');
  assert.equal((await shell(unbind,['directory.team'])).stdout.trim(),'{"ok":true}');
  await shell(unbind,['directory.team','{"employeeId":"peer"}']);
  const file={path:'shared/notes.txt',text:'Proof\n'+'ë'.repeat(10_000)};
  await shell(unbind,['files.write','-'],{stdin:JSON.stringify(file)});
  assert.deepEqual(calls,[
    ['help',{}],['directory.team',{}],['directory.team',{employeeId:'peer'}],['files.write',file],
  ]);
  assert.equal((await shell(unbind,['summary'],{entry:inbox})).stdout.trim(),'{"op":"summary"}');
  await unbind();
});

test('only the current parent thread may use the employee command channel',async t=>{
  const {runtime,shell}=await setup(t);
  const calls=[];
  const handler=async op=>{calls.push(op);return {ok:true};};
  let parent;
  const turn=runtime.bindCompanyTools(handler,()=>parent);
  await assert.rejects(shell(turn,['pass']),/parent thread/);
  parent='parent';
  for (const thread of [null,'','helper']) {
    await assert.rejects(shell(turn,['agenda.save','{"threadId":"parent"}'],{thread}),/parent thread/);
  }
  await shell(turn,['pass']);
  assert.deepEqual(calls,['pass']);
  await turn();
  assert.throws(()=>runtime.bindCompanyTools(handler),/Cannot bind/);
});

test('an employee works directly from their own AWS role without a company infrastructure command',async t=>{
  const {runtime,shell}=await setup(t);
  const actor={id:'tester',handle:'tester',role:'Engineer',name:'Tester',desiredState:'active',createdAt:'2020-01-01T00:00:00Z'};
  const store={employee:id=>id===actor.id ? actor : undefined,listEmployees:()=>[actor],ceoId:()=>actor.id};
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const {execute}=createCompanyService({records,store});
  const {conversation}=await execute('owner','conversations.dm',{peerId:actor.id});
  await execute('owner','messages.post',{conversationId:conversation.id,requestId:'deploy',text:'Deploy the service.'});
  const employeeSession={async run(ctx,signal,impl,{tool,employeeWorkspace,onParentThread,instructions}) {
    onParentThread('parent');
    const turn={binding:employeeWorkspace.companyTurn};
    assert.match(instructions,/standing authority.*AWS CLI, SDK or infrastructure as code directly/);
    assert.match(instructions,/delegated application zone.*PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS.*inspect current records/);
    assert.match(instructions,/task role.*workload IAM roles, ECS services and Lambda event sources/);
    assert.doesNotMatch(instructions,/application\.(?:ecs|role|mapping)|publish-site/);
    const help=JSON.parse((await shell(turn,['help'])).stdout);
    assert.ok(Object.hasOwn(help.commands,'files.fromWorkspace'));
    for(const op of ['application.ecs','application.role','application.mapping']) {
      assert.ok(!Object.hasOwn(help.commands,op));
      assert.ok(!Object.hasOwn(help,op.split('.')[1]));
      assert.match((await tool(op,{})).error,/Unavailable operation/);
    }
    assert.ok(help.commands.remind);
    const reminder={nextWakeAt:Date.now()+120000};
    const result=await shell(turn,['remind',JSON.stringify(reminder)]);
    assert.deepEqual(JSON.parse(result.stdout),{pending:true});
  }};
  assert.equal(await runCompanyPulse({actor,nativeWorkspace:true,workspace:runtime,employeeSession,
    execute:(op,input)=>execute(actor.id,op,input)}),'worked');
});

test('malformed, oversized and out-of-workspace requests never reach the handler',async t => {
  const {runtime,shell}=await setup(t);
  let calls=0;
  const unbind=runtime.bindCompanyTools(async () => {calls++;return {};},()=>'parent');
  for (const bad of ['[]','null','"private value"','{"private value":']) {
    await assert.rejects(shell(unbind,['files.write','-'],{stdin:bad}),error=>
      error.code===1 && /JSON_OBJECT/.test(error.stderr) && !error.stderr.includes('private value'));
  }
  await assert.rejects(shell(unbind,['files.write','-'],{stdin:JSON.stringify({text:'é'.repeat(66_000)})}),/128 KiB/);
  await assert.rejects(shell(unbind,['directory.team'],{cwd:runtime.base}),/unavailable/);
  await assert.rejects(shell(undefined,['directory.team']),/active work turn/);
  assert.equal(calls,0);
  await unbind();
});

test('CLI reports safe structured tool failures and never echoes provider errors or huge responses',async t => {
  const {runtime,shell}=await setup(t);
  const unbind=runtime.bindCompanyTools(async op => {
    if (op==='mail.send') throw Object.assign(new Error('private response'),{code:'private code'});
    if (op==='files.read') return {text:'private response'.repeat(20_000)};
    return {ok:false,reason:'Missing peerId'};
  },()=>'parent');
  for (const op of ['mail.send','files.read']) {
    await assert.rejects(shell(unbind,[op]),error=>
      error.code===1 && !error.stdout && !error.stderr.includes('private') && /Check receipts/.test(error.stderr));
  }
  await assert.rejects(shell(unbind,['dm.send']),error=>
    error.code===1 && JSON.parse(error.stdout).reason==='Missing peerId');
  await unbind();
});

test('old shells and existing connections cannot borrow a new work turn',async t => {
  const {runtime,shell}=await setup(t);
  const calls=[];
  const handler=async op=>{calls.push(op);return {};};
  const old=runtime.bindCompanyTools(handler,()=>'parent');
  assert.throws(()=>runtime.bindCompanyTools(handler,()=>'parent'),/Cannot bind/);
  const client=createConnection(runtime.socket);
  await once(client,'connect');
  // Wait for the resident to receive the beginning of a request on the old binding.
  client.write('{"op":"help","threadId":"parent",');
  await shell(old,['directory.team']);
  await old();
  await assert.rejects(shell(undefined,['summary'],{entry:inbox}),/unavailable/);
  const current=runtime.bindCompanyTools(handler,()=>'parent');
  assert.notEqual(current.binding,old.binding);
  const response=once(client,'data');
  client.write('"input":{},"cwd":'+JSON.stringify(runtime.path)+',"turn":'+JSON.stringify(current.binding)+'}\n');
  const [packet]=await response;
  assert.match(JSON.parse(packet).error,/unavailable/);
  await assert.rejects(shell(old,['dm.send']),/unavailable/);
  await assert.rejects(shell(old,['summary'],{entry:inbox}),/unavailable/);
  await old();
  await shell(current,['files.list']);
  assert.deepEqual(calls,['directory.team','files.list']);
  await runtime.setEnabled(false);
  await runtime.setEnabled(true);
  await assert.rejects(shell(current,['dm.send']),/unavailable/);
});

test('turn close drains a started effect and discards its reply before accepting another turn',async t=>{
  const {runtime,shell}=await setup(t);
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  let finished=false;
  const unbind=runtime.bindCompanyTools(async () => {
    started.resolve();
    await release.promise;
    finished=true;
    return {private:'old result'};
  },()=>'parent');
  const reply=assert.rejects(shell(unbind,['mail.send']),error=>
    error.code===1 && !error.stdout && /unavailable/.test(error.stderr));
  await started.promise;
  const closing=unbind().then(()=>assert.ok(finished));
  try {
    assert.throws(()=>runtime.bindCompanyTools(async()=>({})),/Cannot bind/);
    await assert.rejects(shell(unbind,['files.list']),/unavailable/);
  } finally {release.resolve();}
  await Promise.all([closing,reply]);
  const next=runtime.bindCompanyTools(async()=>({ok:true}),()=>'parent');
  await shell(next,['help']);
  await next();
});
