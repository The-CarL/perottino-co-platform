import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createLocalCompany } from '../src/company-local.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { localBlobs } from '../src/company-files.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { employeeRuntimeMode, openEmployeeWorkspace, personalInbox } from '../src/resident.mjs';
import { watchTurn } from '../src/resident-cadence.mjs';
import { createStore } from '../src/store.mjs';

async function eventually(fn) {
  for (let i=0;i<200;i++) {
    const result=await fn();
    if (result) return result;
    await sleep(20);
  }
  assert.fail('Timed out waiting for the local employee fixture.');
}

async function fixture(t,sessionFactory) {
  const dataDir=await mkdtemp(join(tmpdir(),'employee-test-'));
  const store=createStore(dataDir);
  const local=createLocalCompany({dataDir,store,employeeRuntime:'codex',sessionFactory});
  t.after(async()=>{
    await local.stop();
    local.close();
    store.close();
    await rm(dataDir,{recursive:true,force:true});
  });
  const owner=(op,input)=>local.company.execute('owner',op,input);
  async function ask(text) {
    const {conversation:{id:conversationId}}=await owner('conversations.dm',{peerId:'ceo'});
    const {message}=await owner('messages.post',{conversationId,text,requestId:randomUUID()});
    return eventually(async()=>{
      local.wake();
      // Progress can arrive while the asynchronous checkpoint is still
      // saving. Wait for the actual receipt before replacing this employee.
      const {deliveries}=await owner('messages.status',{conversationId,messageId:message.id});
      if (deliveries[0]?.status!=='done') return;
      const {messages}=await owner('messages.list',{conversationId});
      const index=messages.findIndex(row=>row.id===message.id);
      return index>=0 && messages[index+1]?.text;
    });
  }
  return {store,local,ask};
}

test('only an explicit runtime switch enables the local Codex fixture',()=>{
  assert.equal(employeeRuntimeMode('legacy'),'legacy');
  assert.equal(employeeRuntimeMode('codex'),'codex');
  assert.throws(()=>employeeRuntimeMode('typo'),/PEROTTINO_EMPLOYEE_RUNTIME/);
  assert.throws(()=>createLocalCompany({employeeRuntime:'codex',mode:'bedrock'}),/local Codex fixture/);
});

test('ordinary outside mail is metadata only in the privileged workspace',async()=>{
  const item={channel:'mail',threadId:'thread',messageId:'message'};
  let current={direction:'inbound',trustedOwner:false};
  const peek=personalInbox(async op=>{
    if (op==='worker.peek') return {messages:[{...item,text:'private',subject:'private'}]};
    assert.equal(op,'mail.get');
    return {messages:[{id:item.messageId,...current,subject:'private',text:'private'}]};
  },()=>true,AbortSignal.timeout(30000));
  assert.doesNotMatch(JSON.stringify(await peek('list',[])),/private/);
  assert.deepEqual(await peek('read',[item.messageId]),{...item,restricted:true});
  current={};
  assert.deepEqual(await peek('read',[item.messageId]),{...item,restricted:true});
  current={direction:'inbound',trustedOwner:true};
  assert.equal((await peek('read',[item.messageId])).text,'private');
});

test('a failed restore keeps the employee workspace closed until the next verified pulse',async t=>{
  const base=await mkdtemp(join(tmpdir(),'employee-restore-'));
  let attempts=0;
  const resident=await openEmployeeWorkspace({base,employeeId:'test',signal:AbortSignal.timeout(30000),
    execute:async op=>{
      assert.equal(op,'worker.checkpoint.load');
      if (++attempts===1) throw new Error('temporary storage failure');
      return {checkpoint:null};
    },
  });
  t.after(async()=>{await resident.close();await rm(base,{recursive:true,force:true});});
  await assert.rejects(resident.onWorkspaceAccess(true),{status:503});
  assert.throws(()=>resident.workspace.bindCompanyTools(async()=>{},()=>'parent'),/Cannot bind/);
  await assert.rejects(resident.onCheckpoint({reason:'completed'}),{status:409});
  await resident.onWorkspaceAccess(true);
  await resident.onWorkspaceAccess(true);
  assert.equal(attempts,2);
  assert.equal(await resident.onCheckpoint({reason:'completed'}),0);
  await resident.workspace.bindCompanyTools(async()=>{},()=>'parent')();
});

test('a lost checkpoint response after a progress reply cannot acknowledge or duplicate work',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,1,1)});
  const base=await mkdtemp(join(tmpdir(),'employee-confirm-'));
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(async()=>{records.close();await rm(base,{recursive:true,force:true});});
  const actor={id:'ceo',name:'River',handle:'river',role:'CEO',desiredState:'active'};
  const store={employee:id=>id===actor.id ? actor : undefined,listEmployees:()=>[actor]};
  const {execute}=createCompanyService({records,store,adapters:{blobs:localBlobs(join(base,'objects'))}});
  const {conversation:{id:conversationId}}=await execute('owner','conversations.dm',{peerId:actor.id});
  const {message}=await execute('owner','messages.post',{conversationId,text:'Check the release.',requestId:'brief'});
  const status=async()=>(await execute('owner','messages.status',{conversationId,messageId:message.id})).deliveries[0].status;
  let sent=0,saves=0,turns=0,posted;
  const command=async(op,input)=>{
    const result=await execute(actor.id,op,input);
    if (op==='messages.post') sent++;
    if (op==='worker.checkpoint.save' && ++saves===1) throw new Error('Lost checkpoint response.');
    return result;
  };
  const resident=await openEmployeeWorkspace({base,employeeId:actor.id,signal:t.signal,execute:command,
    sessionFactory:()=>({async close(){},async run(ctx,signal,sdk,{tool,input,employeeWorkspace}) {
      const {notebook,confirmed}=JSON.parse(input);
      if (++turns===1) {
        assert.equal(notebook.present,false);
        await writeFile(join(employeeWorkspace.path,notebook.path),'Verify the deployed build.');
        posted=await tool('reply',{text:'Reviewing now.'});
      } else {
        assert.equal(notebook.text,'Verify the deployed build.');
        assert.equal(confirmed[0].messageId,posted.messageId);
        assert.equal((await tool('reply',{text:'Reviewing now.'})).messageId,posted.messageId);
      }
    }}),
  });
  t.after(()=>resident.close());
  const pulse=()=>runCompanyPulse({...resident,actor,signal:t.signal,nativeWorkspace:true,execute:command,
    onSettings:settings=>resident.onWorkspaceAccess(settings.settings.networkAccess)});
  await assert.rejects(pulse(),{status:503});
  assert.equal(await status(),'queued');
  t.mock.timers.tick(61_000);
  assert.equal(await pulse(),'worked');
  assert.equal(await status(),'done');
  assert.equal(sent,1);
  assert.equal(saves,2);
  assert.equal((await records.get('workspace-checkpoint',actor.id)).revision,1);
  assert.equal((await execute(actor.id,'agenda.history',{limit:1})).entries[0].checkpointVersion,1);
});

test('turn commit waits for periodic writes and rejects a failed or unconfirmed final save',async()=>{
  const settings={checkpointSeconds:5,inactivityRecovery:false,inboxAwareness:false};
  const monitor=(onCheckpoint,wait)=>watchTurn({actor:{id:'test'},workerId:'local-test',
    turn:{id:'turn',source:{channel:'timer'}},signal:AbortSignal.timeout(30000),settings,now:Date.now,
    workspace:true,trusted:true,command:async()=>({active:true}),abort:assert.fail,onCheckpoint,wait});
  const started=Promise.withResolvers(),saving=Promise.withResolvers();
  const calls=[];
  const watch=monitor(async({reason})=>{
    calls.push(reason);
    if (reason==='periodic') { started.resolve(); await saving.promise; }
    return calls.length;
  },(ms,signal)=>ms===5000 ? Promise.resolve() : sleep(ms,undefined,{signal}));
  await started.promise;
  const saved=watch.commit();
  await sleep(0);
  assert.deepEqual(calls,['periodic']);
  saving.resolve();
  assert.equal(await saved,2);
  assert.equal(await watch.commit(),2);
  await watch.close('completed');
  assert.deepEqual(calls,['periodic','completed']);
  for (const save of [()=>undefined,()=>{throw Object.assign(new Error('unsaved'),{status:503});}]) {
    const attempts=[];
    const failing=monitor(({reason})=>{attempts.push(reason);return save();});
    await assert.rejects(failing.commit(),{status:503});
    await failing.close('interrupted');
    assert.deepEqual(attempts,['completed']);
  }
});

test('revoking workspace access from a pending company command drains without deadlock',async t=>{
  const base=await mkdtemp(join(tmpdir(),'employee-revocation-'));
  let closed=0,revoked=false;
  const resident=await openEmployeeWorkspace({base,employeeId:'test',signal:AbortSignal.timeout(30000),
    execute:async op=>{
      assert.equal(op,'worker.checkpoint.load');
      return {checkpoint:null};
    },
    sessionFactory:()=>({async close(){closed++;}}),
  });
  t.after(async()=>{await resident.close();await rm(base,{recursive:true,force:true});});
  await resident.onWorkspaceAccess(true);
  const {workspace}=resident;
  const turn=workspace.bindCompanyTools(async()=>{
    await resident.onWorkspaceAccess(false);
    revoked=true;
    return {value:'after revocation'};
  },()=>'parent');
  const command=fileURLToPath(new URL('../scripts/employee.mjs',import.meta.url));
  const env={PEROTTINO_WORKSPACE_SOCKET:workspace.socket,PEROTTINO_COMPANY_TURN:turn.binding,CODEX_THREAD_ID:'parent'};
  await assert.rejects(promisify(execFile)(process.execPath,[command,'help'],{
    cwd:workspace.path,env,timeout:5000,
  }),error=>error.code===1 && !error.stdout.includes('after revocation'));
  assert.equal(closed,1);
  assert.ok(revoked);
  assert.throws(()=>workspace.bindCompanyTools(async()=>{}),/Cannot bind/);
  await resident.onWorkspaceAccess(true);
  const next=workspace.bindCompanyTools(async()=>{},()=>'parent');
  assert.notEqual(next.binding,turn.binding);
  await next();
});

test('local runtime keeps one workspace across requests, then restores only saved notes on replacement',async t=>{
  const runs=[],closed=[];
  const {store,local,ask}=await fixture(t,({employeeId,generation})=>({
    async run(initial,signal,_sdk,protocol) {
      signal.throwIfAborted();
      const {message,notebook}=JSON.parse(protocol.input);
      const {path,socket}=protocol.employeeWorkspace;
      const note=join(path,'checkpoint','note.txt');
      const other=join(path,'local-only');
      if (message.text==='start') {
        assert.equal(notebook.present,false);
        await mkdir(join(path,'checkpoint'),{recursive:true});
        await writeFile(note,'same employee');
        await writeFile(join(path,notebook.path),'QA scope and outstanding checks');
        await writeFile(other,'transient');
      } else assert.equal(notebook.text,'QA scope and outstanding checks');
      const saved=await readFile(note,'utf8');
      const transient=await access(other).then(()=>true,()=>false);
      runs.push({employeeId,generation,path,socket,saved,transient});
      await protocol.tool('reply',{text:'Handled '+message.text});
      await protocol.tool('pass');
    },
    async close(){closed.push(generation);},
  }));
  await eventually(()=>store.getPulse('ceo'));
  assert.equal(runs.length,0);
  assert.equal(await ask('start'),'Handled start');
  assert.equal(await ask('again'),'Handled again');
  assert.equal(runs.length,2);
  assert.deepEqual(runs[0],runs[1]);
  assert.equal(runs[0].transient,true);
  assert.equal(runs[0].employeeId,'ceo');
  assert.equal(store.setEmployeeState({agentId:'ceo',operation:'pause',requestId:randomUUID()}).ok,true);
  local.suspend('ceo');
  await eventually(()=>closed.length);
  await eventually(()=>access(runs[0].socket).then(()=>false,()=>true));
  assert.equal(store.setEmployeeState({agentId:'ceo',operation:'resume',requestId:randomUUID()}).ok,true);
  assert.equal(await ask('return'),'Handled return');
  assert.equal(runs.length,3);
  assert.notEqual(runs[2].generation,runs[0].generation);
  assert.notEqual(runs[2].path,runs[0].path);
  assert.notEqual(runs[2].socket,runs[0].socket);
  assert.equal(runs[2].transient,false);
  assert.equal(runs[2].saved,'same employee');
});

test('the offline console fixture uses native multi-tool calls for notes and a hire with a first assignment',async t=>{
  const {store,ask}=await fixture(t);
  assert.match(await ask('remember Focus on delivery.'),/saved/);
  assert.match(await ask('recall'),/Focus on delivery/);
  assert.match(await ask('hire Engineer'),/first assignment/);
  assert.equal(store.listEmployees().length,1);
  assert.match(await ask('hire Engineer\nCheck the handoff.'),/sent the brief/);
  const [employee]=store.listEmployees().filter(row=>!row.isCeo);
  assert.equal(employee.managerId,'ceo');
  await eventually(()=>store.getPulse(employee.id)?.summary==='worked');
  assert.equal(store.listEmployees().length,2);
});
