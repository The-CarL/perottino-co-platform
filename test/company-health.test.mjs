import test from 'node:test';
import assert from 'node:assert/strict';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {createEmployeeFactory} from '../src/factory.mjs';
import {companyCommand} from '../src/resident.mjs';
import {runCompanyPulse} from '../src/company-worker.mjs';
import {createManagedBrowser} from '../src/company-browser.mjs';
import {checkCompanyDecision} from '../src/company-decisions.mjs';
import {pollChannel} from '../src/inbox-health.mjs';
import {useCapability} from '../src/company-capabilities.mjs';

function fixture(t) {
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const actor={id:'ceo',role:'CEO',handle:'mara',name:'Mara',desiredState:'active',taskArn:'test',taskGeneration:1,generation:1};
  const store={listEmployees:async()=>[actor],employee:async id=>id===actor.id?actor:null,
    getPulse:async()=>({at:Date.now(),generation:1,taskArn:'test',summary:'idle'})};
  const base={records,store};
  const company=createCompanyService(base);
  const owner=(op,input={})=>company.execute('owner',op,input);
  const health=async()=> (await owner('directory')).agents[0].health;
  return {...base,actor,health,owner,company};
}

test('owner directory distinguishes employee compute, interrupted inboxes and pending actions',async t=>{
  const {health,records,store,company,actor}=fixture(t);
  assert.deepEqual(await health(),{compute:'idle',chat:'unknown',mail:'unknown',unresolved:[]});
  const ok=async()=>({delivery:null});
  await pollChannel(records,actor.id,'inbox',ok);
  await pollChannel(records,actor.id,'mail',async()=>{throw Error('unavailable')});
  assert.deepEqual(await health(),{compute:'idle',chat:'available',mail:'delayed',unresolved:[]});
  await pollChannel(records,actor.id,'mail',ok);
  const v=(await records.get('inbox-health#mail',actor.id)).version;
  await pollChannel(records,actor.id,'mail',ok);
  assert.equal((await records.get('inbox-health#mail',actor.id)).version,v);
  assert.equal((await health()).mail,'available');
  assert.equal((await company.execute(actor.id,'directory.list')).agents[0].health,undefined);
  delete actor.taskArn;
  const pending=new Set(['ceo']);
  const paused=createCompanyService({records,store,loadStopPending:async()=>pending});
  const compute=async()=> (await paused.execute('owner','directory')).agents[0].health.compute;
  assert.equal(await compute(),'stop_pending');
  pending.clear();
  assert.equal(await compute(),'suspended');
  const list=records.list;
  records.list=(key,opts)=>{if(key==='browser-holds')throw Error('offline');return list(key,opts);};
  assert.equal((await health()).unresolved,null);
});

test('lost browser confirmation stays unknown through Lambda RPC, worker checkpoint and owner readback',async t=>{
  const {health,records,store,actor,owner}=fixture(t);
  const binding={agentId:actor.id,taskArn:actor.taskArn,generation:1};
  const capability='test-only';
  const state={company:async()=>({enabled:true,epoch:1,deployment:{revision:'test'}}),
    run:async()=>({capability,epoch:1,revision:'test',stage:'started',generation:1,arn:'test'})};
  let submissions=0;
  const provider={start:async()=> 'test-session',action:async()=>{
    submissions++;throw Error('lost provider response');
  }};
  const bytes=new Map();
  const factory=createEmployeeFactory({state,store,recordsFor:()=>records,adapters:{
    blobs:{put:(k,v)=>bytes.set(k,v),get:k=>bytes.get(k)},
    browser:opts=>createManagedBrowser({...opts,provider}),
  }});
  const connect=()=>companyCommand(binding,{capability,functionName:'test',
    InvokeCommand:class {constructor(input){this.input=input;}},
    client:{async send(command){
      const operation=JSON.parse(command.input.Payload);
      return {Payload:Buffer.from(JSON.stringify(await factory.manager(operation)))};
    }}});
  const execute=connect();
  const {session}=await execute('browser.start',{requestId:'fixture'});
  let turnId,unknown;
  const stateAfter=await runCompanyPulse({actor,execute,mode:'local',decide:ctx=>{
    turnId=ctx.turnId;
    if(!ctx.steps.length)return {op:'browser.input',input:{sessionId:session.id,kind:'click',x:1,y:2}};
    unknown=ctx.steps[0].result;
    return {op:'pass',input:{}};
  }});
  assert.equal(stateAfter,'worked');
  assert.equal(unknown.outcome,'unknown');
  assert.equal(unknown.sessionId,session.id);
  assert.ok(unknown.actionId);
  assert.doesNotMatch(unknown.error,/declined|lost provider response/);
  const actionId=unknown.actionId;
  const inspect=await useCapability('journal.inspect',{turnId},{execute});
  assert.equal(inspect.steps[0].status,'unknown');
  assert.equal(inspect.steps[0].result.actionId,actionId);
  assert.equal((await health()).unresolved[0].actionId,actionId);
  const events=(await owner('activity.timeline',{status:'unknown'})).events;
  assert.ok(events.some(e=>e.kind==='tool.executed'&&e.turnId===turnId));
  const recovered=connect();
  await assert.rejects(recovered('browser.input',{sessionId:session.id,kind:'click',x:1,y:2,requestId:'fresh'}),
    {code:'BROWSER_ACTION_UNCERTAIN',actionId});
  const resolve={sessionId:session.id,actionId,outcome:'succeeded',evidence:'Verified in order history'};
  checkCompanyDecision({op:'browser.resolve',input:resolve});
  assert.throws(()=>checkCompanyDecision({op:'browser.resolve',input:{...resolve,evidence:''}}));
  await recovered('browser.resolve',{...resolve,requestId:'evidence'});
  assert.deepEqual((await health()).unresolved,[]);
  assert.equal(submissions,1);
});
