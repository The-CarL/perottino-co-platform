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
import { createEmployeeSession } from '../src/agent.mjs';
import { activeEmployeeTurn, withEmployeeTurn } from '../src/company-events.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { runEmployeeTurn } from '../src/employee-turn.mjs';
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

const placement='PEROTTINO_PROJECT_ECS_PLACEMENT';
function placementFixture(t) {
  const previous=process.env[placement];
  const set=value=>{if(value===undefined) delete process.env[placement]; else process.env[placement]=value;};
  t.after(()=>set(previous));
  set(undefined);
  return set;
}

test('only an opted-in worker advertises direct Fargate placement, independently of the employee API',async t=>{
  const base=await mkdtemp(join(tmpdir(),'employee-placement-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const setPlacement=placementFixture(t);
  for (const [mode,hasCommand] of [['direct',true],['direct',false],['unknown',true],[undefined,true]]) {
    setPlacement(mode);
    const direct=mode==='direct';
    const session=createEmployeeSession();
    let help;
    class Codex {
      constructor({env,config}) {
        assert.equal(env[placement],direct ? 'direct' : undefined);
        assert.equal(config.shell_environment_policy.include_only.includes(placement),direct);
      }
      startThread() {
        return {id:'thread',runStreamed:async()=>({events:[{type:'turn.completed',usage:{input_tokens:2,output_tokens:1}}]})};
      }
    }
    try {
      await runEmployeeTurn({
        workspace:{path:join(base,'tester'),bindCompanyTools:()=>()=>{}},
        ctx:{agent:{id:'tester'},nativeWorkspace:true,kind:'message',conversation:{id:'dm'},runtime:{settings:{}},
          allowed:hasCommand ? ['pass','application.ecs'] : ['pass']},
        options:{remainingMs:()=>1000},signal:t.signal,now:Date.now,remaining:()=>2,finish:()=>({finished:true}),
        session:{async run(ctx,signal,_,protocol) {
          help=await protocol.tool('help');
          await protocol.tool('pass');
          await session.run(ctx,signal,Codex,protocol);
        }},
      });
      if (direct) {
        assert.match(help.ecs,/CloudFormation directly.*CreateService.*UpdateService.*RunTask/);
        assert.match(help.ecs,/ownership tags.*cluster, roles, network.*unrelated.*deregistration remains restricted/);
        assert.doesNotMatch(help.ecs,/restricts direct service placement|RunTask is unavailable/);
      } else assert.match(help.ecs,/restricts direct service placement.*RunTask is unavailable/);
      assert.equal(help.ecs.includes('optional employee API'),hasCommand);
      assert.equal(Object.hasOwn(help.commands,'application.ecs'),hasCommand);
    } finally { await session.close(); }
  }
});

test('employee application.ecs journals create and update submissions and identifies uncertain results',async t=>{
  placementFixture(t);
  const {runtime,shell}=await setup(t);
  const actor={id:'tester',handle:'tester',role:'Engineer',name:'Tester',desiredState:'active',createdAt:'2020-01-01T00:00:00Z'};
  const store={employee:id=>id===actor.id ? actor : undefined,listEmployees:()=>[actor],ceoId:()=>actor.id};
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const calls=[];
  const {execute}=createCompanyService({records,store,adapters:{projectEcs:async input=>{
    calls.push(input);
    if (input.operation==='create' && !input.author) throw Object.assign(Error('private'),{status:400,code:'ECS_INPUT'});
    if (input.desiredCount===2) throw Object.assign(Error('private'),{status:409,code:'ECS_UNKNOWN'});
    if (input.operation==='deregister') return {state:'inactive',taskDefinitionArn:input.taskDefinitionArn};
    return {state:'submitted',desiredCount:input.desiredCount};
  }}});
  const {conversation}=await execute('owner','conversations.dm',{peerId:actor.id});
  await execute('owner','messages.post',{conversationId:conversation.id,requestId:'deploy',text:'Deploy the service.'});
  const common={cluster:'fixture-app-cluster',service:'fixture-app-api',subnets:['subnet-01234567'],
    securityGroups:['sg-01234567'],taskDefinitionArn:'arn:aws:ecs:us-east-1:111111111111:task-definition/fixture-app-api:3'};
  const create={...common,operation:'create',desiredCount:1,commit:'a'.repeat(40),branch:'topic',author:'Tester',
    targetGroupArn:'arn:aws:elasticloadbalancing:us-east-1:111111111111:targetgroup/fixture/1111111111111111',
    containerName:'api',containerPort:8080};
  const update={...common,operation:'update',desiredCount:0};
  const employeeSession={async run(ctx,signal,impl,{tool,employeeWorkspace,onParentThread,instructions}) {
    onParentThread('parent');
    const turn={binding:employeeWorkspace.companyTurn};
    assert.match(instructions,/standing authority.*AWS CLI, SDK or infrastructure as code directly/);
    assert.doesNotMatch(instructions,/application\.(?:ecs|role|mapping)/);
    const help=JSON.parse((await shell(turn,['help'])).stdout);
    assert.match(help.role,/Pass the supplied service role directly/);
    assert.match(help.ecs,/register revisions.*directly through AWS.*restricts direct service placement/);
    assert.match(help.mapping,/Direct creation is restricted/);
    assert.equal(help.commands['application.ecs'].desiredCount,'integer');
    assert.equal(help.commands['application.mapping'].queue,'string');
    assert.match(help.mapping,/operation inspect/);
    assert.match(help.ecs,/create or update.*targetGroupArn, containerName and containerPort/);
    for (const extra of [{agentId:'owner'},{requestId:'spoofed'},{subnets:'subnet-12345678'},{desiredCount:1.5}])
      assert.match((await tool('application.ecs',{...create,...extra})).error,/Invalid fields/);
    const invalid={...create,author:null};
    assert.equal((await tool('application.ecs',invalid)).code,'ECS_INPUT');
    assert.match((await tool('application.ecs',invalid)).error,/Same invalid request/);
    const response=await shell(turn,['application.ecs','-'],{stdin:JSON.stringify(create)});
    assert.deepEqual(JSON.parse(response.stdout),{state:'submitted',desiredCount:1});
    const scaled=await shell(turn,['application.ecs',JSON.stringify(update)]);
    assert.deepEqual(JSON.parse(scaled.stdout),{state:'submitted',desiredCount:0});
    const retire={operation:'deregister',taskDefinitionArn:common.taskDefinitionArn.replace(':3',':2')};
    for(const bad of [{...retire,cluster:common.cluster},{...retire,agentId:'owner'},
      {operation:'deregister'},{...retire,operation:'create'},{...retire,operation:'update'}])
      assert.match((await tool('application.ecs',bad)).error,/Invalid fields/);
    assert.match(help.ecs,/deregister/);
    const retired=await shell(turn,['application.ecs','-'],{stdin:JSON.stringify(retire)});
    assert.deepEqual(JSON.parse(retired.stdout),{state:'inactive',taskDefinitionArn:retire.taskDefinitionArn});
    const uncertain=await tool('application.ecs',{...update,desiredCount:2});
    assert.equal(uncertain.outcome,'unknown');
    assert.match(uncertain.error,/DescribeServices/);
    assert.doesNotMatch(uncertain.error,/private/);
    const {steps}=await tool('journal.inspect',{turnId:ctx.turnId});
    const deployment=steps.findLast(step=>step.op==='application.ecs');
    assert.equal(deployment.status,'unknown');
    assert.equal(deployment.input.service,common.service);
    assert.doesNotMatch(JSON.stringify(steps),/arn:aws|subnet-|sg-/);
    await tool('pass');
  }};
  assert.equal(await runCompanyPulse({actor,nativeWorkspace:true,workspace:runtime,employeeSession,
    execute:(op,input)=>execute(actor.id,op,input)}),'worked');
  assert.equal(calls.length,5);
  assert.equal(new Set(calls.map(c=>c.requestId)).size,5);
  assert.ok(calls.every(c=>c.agentId===actor.id && /^[a-f0-9]{64}$/.test(c.requestId)));
  assert.deepEqual(calls[1],{...create,requestId:calls[1].requestId,agentId:actor.id});
  const {events}=await execute('owner','activity.timeline',{kind:'tool.executed'});
  const service=events.filter(e=>e.action==='application.ecs');
  assert.equal(service.filter(e=>e.status==='succeeded').length,3);
  assert.equal(service.filter(e=>e.status==='unknown').length,1);
  assert.doesNotMatch(JSON.stringify(service),/private|fixture-app|arn:aws/);
});

test('employee application.mapping can reconcile a lost create receipt from the command channel',async t=>{
  const {runtime,shell}=await setup(t);
  const actor={id:'tester',handle:'tester',role:'Engineer',name:'Tester',desiredState:'active',createdAt:'2020-01-01T00:00:00Z'};
  const store={employee:id=>id===actor.id?actor:undefined,listEmployees:()=>[actor],ceoId:()=>actor.id};
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const calls=[], op='application.mapping';
  const {execute}=createCompanyService({records,store,adapters:{projectMapping:async input=>{
    calls.push(input);
    if(input.operation==='create') throw Object.assign(Error('private'),{status:409,code:'MAPPING_UNKNOWN'});
    return {state:'Disabled',mappingId:'verified-id'};
  }}});
  const {conversation}=await execute('owner','conversations.dm',{peerId:actor.id});
  await execute('owner','messages.post',{conversationId:conversation.id,requestId:'queue',text:'Connect the queue.'});
  const pair={functionName:'fixture-app-fn',queue:'fixture-app-jobs'};
  const create={...pair,operation:'create',enabled:false,batchSize:2,commit:'a'.repeat(40),branch:'jobs',author:'Tester'};
  const employeeSession={async run(ctx,signal,impl,{tool,employeeWorkspace,onParentThread}) {
    onParentThread('parent');
    assert.match((await tool(op,{...create,agentId:'other'})).error,/Invalid fields/);
    const uncertain=await tool(op,create);
    assert.equal(uncertain.outcome,'unknown');
    assert.match(uncertain.error,/inspect/);
    assert.doesNotMatch(uncertain.error,/private/);
    const turn={binding:employeeWorkspace.companyTurn};
    const response=await shell(turn,[op,JSON.stringify({...pair,operation:'inspect'})]);
    assert.deepEqual(JSON.parse(response.stdout),{state:'Disabled',mappingId:'verified-id'});
    const {steps}=await tool('journal.inspect',{turnId:ctx.turnId});
    assert.equal(steps.findLast(step=>step.op===op).result.mappingId,'verified-id');
    await tool('pass');
  }};
  assert.equal(await runCompanyPulse({actor,nativeWorkspace:true,workspace:runtime,employeeSession,
    execute:(op,input)=>execute(actor.id,op,input)}),'worked');
  assert.deepEqual(calls.map(call=>call.operation),['create','inspect']);
  assert.deepEqual(calls[0],{...create,requestId:calls[0].requestId,agentId:actor.id});
  const {events}=await execute('owner','activity.timeline',{kind:'tool.executed'});
  assert.deepEqual(events.filter(e=>e.action===op).map(e=>e.status).sort(),['started','started','succeeded','unknown']);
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
