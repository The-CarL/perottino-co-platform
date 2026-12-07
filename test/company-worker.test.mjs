import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localBlobs } from '../src/company-files.mjs';
import test from 'node:test';
import { createCompanyService } from '../src/company-service.mjs';
import { createEmployeeFactory } from '../src/factory.mjs';
import { brokerDocumentReader } from '../src/agentcore-browser.mjs';
import { employmentWrites } from '../src/company-governance.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { companyCommand } from '../src/resident.mjs';
import { runCompanyPulse,runCompanyResident } from '../src/company-worker.mjs';
import { capabilitiesFor, useCapability } from '../src/company-capabilities.mjs';
import { checkCompanyDecision } from '../src/company-decisions.mjs';
import { createDecisionServer, requestCompanyDecision } from '../src/agent.mjs';
import { once } from 'node:events';

function fixture(t,adapters = {}) {
  const records = makeSqliteRecords({ filename:':memory:' });
  t.after(() => records.close());
  const staff = new Map([['ceo',{ id:'ceo',handle:'mara',name:'Mara',role:'CEO',desiredState:'active',canHire:true }]]);
  const hires = new Map();
  const service = createCompanyService({ records,adapters,store:{ employee:id => staff.get(id),listEmployees:() => [...staff.values()] },
    async control(actor,op,input,permit) {
      assert.equal(actor,'ceo'); assert.equal(op,'employee.hire');
      if (!hires.has(input.requestId)) {
        const id = 'e-' + (hires.size + 1);
        const person = {id,handle:'kai-'+id,name:'Kai',role:input.role,desiredState:'active',managerId:actor,canHire:false};
        assert.equal(await records.transact(employmentWrites(permit,actor,op,id,input)),true);
        staff.set(id,person); hires.set(input.requestId,person);
      }
      return { employee:hires.get(input.requestId) };
    } });
  const exec = (id,op,input) => service.execute(id,op,input);
  const pulse = (id,decide,options = {}) => runCompanyPulse({ actor:staff.get(id), mode:'local',decide,
    execute:(op,input) => exec(id,op,input), ...options });
  const send = async (text, to='ceo') => {
    const { conversation } = await exec('owner','conversations.dm',{peerId:to});
    await exec('owner','messages.post',{conversationId:conversation.id,text,requestId:randomUUID()});
    return conversation;
  };
  return { pulse,exec,send,staff,hires,records };
}
const choice = (op,input={}) => ({op,input});

test('a resident continues a shared text file at a UTF-8 boundary on the original revision', async t => {
  const dir = await mkdtemp(join(tmpdir(),'company-file-pages-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const {exec,pulse,send,staff} = fixture(t,{blobs:localBlobs(dir)});
  staff.set('reader',{id:'reader',handle:'reader',name:'Reader',role:'Engineer',managerId:'ceo',desiredState:'active'});
  const path = 'projects/team/plan.md';
  const prefix = 'a'.repeat(5999);
  const text = prefix + '🌍' + '\u0001'.repeat(700) + 'fin';
  const hash = createHash('sha256').update(text).digest('hex');
  await exec('ceo','files.write',{path,text,expectedVersion:0,requestId:'original'});
  await send('Read the current shared delivery plan.','reader');
  let next;
  await pulse('reader',async ({steps}) => {
    switch (steps.length) {
      case 0: return choice('files.read',{path});
      case 1: {
        const first = steps[0].result;
        assert.equal(first.file.text,prefix);
        assert.equal(first.file.sha256,hash);
        next = first.next;
        assert.deepEqual(next,{path,version:1,offset:5999});
        await exec('ceo','files.write',{path,text:'Updated plan',expectedVersion:1,requestId:'updated'});
        return choice('files.read',next);
      }
      case 2: {
        const last = steps[1].result;
        assert.equal(last.file.version,1);
        assert.equal(last.next,undefined);
        assert.equal(prefix + last.file.text,text);
        return choice('files.read',{path,offset:next.offset});
      }
      case 3:
        assert.match(steps[2].result.error,/version/);
        return choice('files.read',{...next,offset:next.offset+1});
      case 4:
        assert.match(steps[3].result.error,/boundary/);
        return choice('files.read',{path});
      case 5:
        assert.equal(steps[4].result.file.text,'Updated plan');
        assert.equal(steps[4].result.file.version,2);
        assert.equal(steps[4].result.next,undefined);
        return choice('reply',{text:'Read both versions.'});
      default: assert.fail('Unexpected file-read decision');
    }
  });
});

test('a reviewer changes document sources after a definitive broker refusal and completes the review',async t=>{
  const {pulse,exec,staff,records}=fixture(t);
  const paths=[];
  const server=createServer((req,res)=>{
    paths.push(req.url);
    if (req.url==='/api/pr') res.writeHead(415,{'content-type':'application/json'}).end('private upstream diagnostic');
    else if (req.url==='/unavailable') res.writeHead(503).end();
    else res.writeHead(200,{'content-type':'text/plain'}).end('Reviewed change from fixture');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:'+server.address().port;
  const binding={agentId:'ceo',taskArn:'task/ceo',generation:1},capability='test-reader';
  Object.assign(staff.get('ceo'),{generation:1,taskGeneration:1,taskArn:binding.taskArn});
  const factory=createEmployeeFactory({
    store:{employee:id=>staff.get(id)},recordsFor:()=>records,
    state:{company:()=>({enabled:true,version:1,epoch:1,deployment:{revision:'test'}}),
      run:()=>({capability,stage:'started',arn:binding.taskArn,epoch:1,revision:'test',generation:1})},
    adapters:{browser:()=>({execute:(actor,op,input)=>{
      assert.equal(op,'browser.document');
      return brokerDocumentReader({records,actor,input,fixtureOrigin:origin,
        control:async()=>({start:async()=>'session',connect:async()=>({close:async()=>{}}),stop:async()=>{},close(){}}),
        read:async(_browser,doc)=>({title:'PR files',text:doc.body.toString('utf8')})});
    }})},
  });
  const command=companyCommand(binding,{functionName:'broker',capability,InvokeCommand:class{constructor(input){this.input=input;}},
    client:{async send({input}) {
      return {Payload:Buffer.from(JSON.stringify(await factory.manager(JSON.parse(input.Payload))))};
    }}});
  const browse=(url,{requestId,signal})=>command('browser.document',{url,requestId},signal);
  await assert.rejects(browse(origin+'/unavailable',{requestId:'transient'}),{status:503});
  staff.set('engineer',{id:'engineer',handle:'eng',role:'Engineer',managerId:'ceo',desiredState:'active'});
  const {goal}=await exec('owner','goal.create',{accountableId:'ceo',outcome:'Review the change',successCriteria:'Read the source',requestId:'goal'});
  const {task}=await exec('ceo','task.create',{goalId:goal.id,assigneeId:'engineer',title:'Change',acceptance:'Source reviewed',requestId:'assign'});
  await pulse('engineer',()=>choice('task.submit',{note:'Ready for review',evidence:['Pull request']}));
  await pulse('ceo',ctx=>{
    assert.equal(ctx.kind,'review');
    if (!ctx.steps.length) return choice('browse',{url:origin+'/api/pr'});
    if (ctx.steps.length===1) {
      assert.match(ctx.steps[0].result.error,/plain-text page.*\/files.*checkout.*exact SHA/);
      assert.doesNotMatch(ctx.steps[0].result.error,/private upstream diagnostic/);
      return choice('browse',{url:origin+'/pr/files'});
    }
    assert.equal(ctx.steps[1].result.text,'Reviewed change from fixture');
    return choice('task.review',{decision:'accept',note:'Verified the changed source.'});
  },{browse});
  assert.deepEqual(paths,['/unavailable','/api/pr','/pr/files']);
  assert.equal((await exec('owner','task.get',{taskId:task.id})).task.status,'done');
});

test('a report can ask its manager for help on a task in a private goal and receive a scoped clarification',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'company-guidance-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {exec,pulse,staff}=fixture(t,{blobs:localBlobs(dir)});
  for (const [id,managerId] of [['lead','ceo'],['engineer','lead'],['peer','ceo']]) {
    staff.set(id,{id,handle:id,name:id,role:id,managerId,desiredState:'active'});
  }
  const {goal}=await exec('owner','goal.create',{accountableId:'ceo',outcome:'Executive-only goal details',
    successCriteria:'Reviewed app',requestId:'goal'});
  const assign=async title=>(await exec('ceo','task.create',{requestId:title,goalId:goal.id,assigneeId:'engineer',
    title,acceptance:'Passing tests'})).task.id;
  const taskId=await assign('Build'), other=await assign('Other');
  const hold=async (id,op,note)=>{
    const {claimToken}=await exec('engineer','task.claim',{taskId:id,requestId:randomUUID()});
    return (await exec('engineer',op,{taskId:id,claimToken,note,requestId:randomUUID()})).task;
  };
  await hold(other,'task.wait','Waiting on someone else.');
  const blocked=await hold(taskId,'task.block','The project has no documented build command.');
  await assert.rejects(exec('lead','goal.get',{goalId:goal.id}),{status:403});
  const queue=async actor=>(await exec(actor,'worker.poll',{workerId:actor,leaseMs:150000})).blockedTasks;
  assert.deepEqual((await queue('lead')).map(row=>row.id),[taskId]);
  for (const actor of ['peer','ceo','engineer']) assert.deepEqual(await queue(actor),[]);
  await assert.rejects(exec('peer','task.list',{blockedFor:'lead'}),{status:403});
  // A queue entry alone cannot authorize a former manager to read the blocker.
  staff.get('engineer').managerId='ceo';
  assert.deepEqual(await queue('lead'),[]);
  staff.get('engineer').managerId='lead';
  const guide={path:'guidance/building.md',text:'Use the test command in the project README.'};
  await exec('peer','files.write',{...guide,expectedVersion:0,requestId:'share-guidance'});
  const oneStep={execute:async (op,input)=>{
    if (op==='task.resume') {
      assert.equal(input.taskId,taskId);
      assert.equal(input.ifWorkStep,blocked.workStep);
    }
    const result=await exec('lead',op,input);
    if (op==='worker.poll') result.runtimeSettings.settings.maxSteps=1;
    return result;
  }};
  await pulse('lead',ctx=>{
    assert.equal(ctx.kind,'blocker');
    assert.deepEqual(ctx.allowed.slice().sort(),['files.list','files.read','pass','task.resume']);
    assert.equal(ctx.task.progress,blocked.progress);
    assert.equal(JSON.stringify(ctx).includes(goal.outcome),false);
    return choice('files.read',{path:guide.path});
  },oneStep);
  await pulse('lead',ctx=>{
    assert.equal(ctx.steps[0].result.file.text,guide.text);
    return choice('task.resume',{taskId:other,clarification:'Act on a different task.'});
  },oneStep);
  const clarification='Follow the shared build instructions and run the project tests.';
  await pulse('lead',ctx=>{
    assert.match(ctx.steps[1].result.error,/this notice/);
    return choice('task.resume',{taskId,clarification});
  },oneStep);
  assert.deepEqual(await queue('lead'),[]);
  assert.equal((await exec('owner','task.get',{taskId:other})).task.status,'waiting');
  await pulse('engineer',ctx=>{
    assert.equal(ctx.task.id,taskId);
    assert.equal(ctx.task.clarification.text,clarification);
    assert.equal(ctx.task.clarification.by,'lead');
    return choice('task.block',{note:'A different blocker now requires attention.'});
  });
  await assert.rejects(exec('lead','task.resume',{taskId,clarification,ifWorkStep:blocked.workStep,requestId:'stale'}),{status:409});
  await pulse('lead',ctx=>{
    assert.deepEqual(ctx.steps,[]);
    assert.ok(ctx.task.workStep>blocked.workStep);
    return choice('pass');
  });
  assert.equal(await pulse('lead',()=>assert.fail('passed revision must be idle')),'idle');
  assert.equal((await exec('owner','task.get',{taskId})).task.status,'blocked');
});

test('a manager who repeatedly targets the wrong task spends five decisions and leaves the task blocked',async t=>{
  const {exec,pulse,staff}=fixture(t);
  staff.set('engineer',{id:'engineer',handle:'eng',name:'Eng',role:'Engineer',managerId:'ceo',desiredState:'active'});
  const {goal}=await exec('owner','goal.create',{accountableId:'ceo',outcome:'Resolve a blocker',successCriteria:'Reviewed',requestId:'goal'});
  const {task}=await exec('ceo','task.create',{goalId:goal.id,assigneeId:'engineer',title:'Build',acceptance:'Test',requestId:'assign'});
  await pulse('engineer',()=>choice('task.block',{note:'More information needed.'}));
  let decisions=0;
  await pulse('ceo',()=>{decisions++;return choice('task.resume',{taskId:'unrelated',clarification:'Retry.'});});
  assert.equal(decisions,5);
  assert.equal(await pulse('ceo',()=>assert.fail('exhausted blocker must be idle')),'idle');
  assert.equal((await exec('owner','task.get',{taskId:task.id})).task.status,'blocked');
});

test('the current CEO receives executive context and promotion tools independently of job titles',async t=>{
  const {pulse,exec,send,staff}=fixture(t);
  const current={id:'e-successor',name:'New executive',handle:'executive',role:'Founder',desiredState:'active',isCeo:true};
  const titled={id:'e-titled',name:'Role only',handle:'role-only',role:'CEO',managerId:current.id,desiredState:'active'};
  staff.set(current.id,current);staff.set(titled.id,titled);
  const retired={...staff.get('ceo'),isCeo:false};staff.set(retired.id,retired);
  for(const [actor,isCeo] of [[current,true],[titled,false],[retired,false]]){
    await send('What authority do you have?',actor.id);
    await pulse(actor.id,ctx=>{
      assert.equal(ctx.agent.isCeo,isCeo);
      assert.deepEqual(ctx.directory.filter(row=>row.isCeo).map(row=>row.id),[current.id]);
      for(const op of ['promotion.approve','grant.revoke'])assert.equal(ctx.allowed.includes(op),isCeo);
      return choice('reply',{text:'Confirmed.'});
    });
  }
  assert.equal(capabilitiesFor({kind:'plan',agent:{id:'ceo'}}).includes('promotion.approve'),true);
  await send('Is my executive position current?',current.id);
  await pulse(current.id,ctx=>{
    assert.equal(ctx.agent.isCeo,false);
    assert.equal(ctx.allowed.includes('promotion.approve'),false);
    return choice('pass');
  },{execute:async(op,input)=>{
    const data=await exec(current.id,op,input);
    if(op==='directory.list')data.agents=data.agents.filter(a=>a.id!==current.id);
    return data;
  }});
});

test('conversation decisions survive a lost hire response and persist one delegated task until reviewed', async t => {
  const {pulse,exec,send,hires} = fixture(t);
  const dm = await send('Please investigate the sample dataset and report the number of records.');
  let plannedHires = 0;
  const plan = ctx => {
    assert.equal(ctx.kind,'message');
    if (!ctx.steps.length) return choice('goal.create',{outcome:'Count sample rows',successCriteria:'A cited public result'});
    if (ctx.steps.length === 1) {
      plannedHires++;
      return choice('employee.hire',{role:'Engineer',goalId:ctx.steps[0].result.goal.id,
        title:'Count the sample rows.',acceptance:'Cite the source and row count.'});
    }
    return choice('reply',{text:'Kai is checking the sample and will bring back a count.'});
  };
  let lost = false;
  await assert.rejects(pulse('ceo',plan,{execute:async (op,input) => {
    if (op === 'goal.create') {
      assert.equal(input.source.conversationId,dm.id);
      assert.ok(input.source.messageId.startsWith('m-'));
    }
    const value = await exec('ceo',op,input);
    if (op === 'employee.hire' && !lost) { lost = true; throw new Error('Response lost after committed hire.'); }
    return value;
  }}),/Response lost/);
  assert.equal(await pulse('ceo',plan),'worked');
  assert.equal(plannedHires,1); assert.equal(hires.size,1);
  const engineer = [...hires.values()][0];
  const roster = await exec('owner','company.overview',{});
  assert.equal(roster.goals.length,1); assert.equal(roster.tasks.length,1);
  const taskId = roster.tasks[0].id, goalId = roster.goals[0].id;
  assert.equal(roster.tasks[0].assigneeId,engineer.id);
  const {messages} = await exec('owner','messages.list',{conversationId:dm.id});
  assert.equal(messages.length,2);assert.equal(messages[1].text,'Kai is checking the sample and will bring back a count.');
  assert.equal(await pulse(engineer.id,ctx => {
    assert.equal(ctx.history,undefined); assert.equal(ctx.kind,'task');
    if (!ctx.steps.length) return choice('browse',{url:'https://example.test/sample'});
    assert.match(ctx.steps[0].result.text,/three rows/);
    return choice('task.submit',{note:'The sample contains three rows.',evidence:['https://example.test/sample','Three rows were present.']});
  },{browse:async url => ({url,title:'Sample',text:'The sample contains three rows.'})}),'worked');
  await pulse('ceo',ctx => {
    assert.equal(ctx.kind,'review'); assert.equal(ctx.task.evidence[0],'https://example.test/sample');
    return choice('task.review',{decision:'accept',note:'Count and citation match the criteria.'});
  });
  assert.equal((await exec('owner','task.get',{taskId})).task.status,'done');
  await pulse('ceo',ctx => { assert.equal(ctx.kind,'close'); assert.equal(ctx.results[0].status,'done'); return choice('goal.close'); });
  assert.equal((await exec('owner','goal.get',{goalId})).goal.status,'done');
  assert.equal(await pulse('ceo',() => assert.fail('idle inference')),'idle');
});

test('employees can page through their own conversations when more than thirty are discoverable', async t => {
  const {pulse,exec,send,staff} = fixture(t);
  staff.set('peer',{id:'peer',name:'Peer',handle:'peer',role:'Engineer',desiredState:'active'});
  const hidden = (await exec('owner','conversations.dm',{peerId:'peer'})).conversation.id;
  const expected = new Set();
  for (let n=0;n<31;n++) {
    const {conversation} = await exec('ceo','conversations.group',{members:['peer'],title:'Team '+n,requestId:'team-'+n});
    expected.add(conversation.id);
  }
  expected.add((await send('Which team rooms can you see?')).id);
  await pulse('ceo',ctx => {
    if (!ctx.steps.length) return choice('conversations.list');
    const first = ctx.steps[0].result;
    assert.equal(first.conversations.length,30);
    if (ctx.steps.length===1) return choice('conversations.list',{after:first.next});
    const last=ctx.steps[1].result;
    assert.equal(last.next,undefined);
    const found=new Set([...first.conversations,...last.conversations].map(row => row.id));
    assert.deepEqual(found,expected);
    assert.ok(!found.has(hidden));
    return choice('reply',{text:'Found my rooms.'});
  });
});

test('local commands use the shared runtime; private chat is absent from independent group decisions', async t => {
  const {pulse,exec,send,hires} = fixture(t);
  const dm = await send('remember Private milestone');
  await pulse('ceo'); await send('recall'); await pulse('ceo');
  const saved = await exec('owner','messages.list',{conversationId:dm.id});
  assert.equal(saved.messages.at(-1).text,'Private milestone');
  await send('hire Engineer'); await pulse('ceo');
  const kai = [...hires.values()][0];
  assert.equal(kai.role,'Engineer');
  const { conversation } = await exec('owner','conversations.group',{title:'Project',members:['ceo',kai.id],requestId:randomUUID()});
  await exec('owner','messages.post',{conversationId:conversation.id,text:'What should we measure first?',responders:['ceo'],requestId:randomUUID()});
  await pulse('ceo',ctx => {
    assert.equal(ctx.conversation.id,conversation.id); assert.deepEqual(ctx.history,[]);
    assert.equal(JSON.stringify(ctx).includes('Private milestone'),false);
    return choice('reply',{text:'I would measure the current error rate first.'});
  });
  assert.equal((await exec('owner','messages.list',{conversationId:conversation.id})).messages.at(-1).text,'I would measure the current error rate first.');
  const overview = await exec('owner','company.overview',{});
  assert.equal(overview.tasks.length,0); assert.equal(overview.goals.length,0);
  await send('Ask Kai to check the sample in this private brief.');
  let assignee;
  await pulse('ceo',ctx => ctx.steps.length ? choice('reply',{text:'Kai has the sample-checking goal.'})
    : choice('goal.create',{accountableId:kai.id,outcome:'Check the sample',successCriteria:'Referenced summary'}),{
    execute:(op,input) => {
      if (op === 'goal.create') { assignee=input.accountableId; assert.equal(input.source,undefined); }
      return exec('ceo',op,input);
    },
  });
  assert.equal(assignee,kai.id);
});

test('hosted command wraps business input with the bound identity and propagates broker revocation', async () => {
  const binding = {agentId:'ceo',generation:2,taskArn:'fixture-task'};
  const received = [];
  const execute = companyCommand(binding,{ client:{async send(command) {
    received.push(JSON.parse(command.input.Payload)); return {Payload:Buffer.from('{"ok":false,"status":403,"code":"MANAGER_DENIED"}')};
  }},InvokeCommand:class { constructor(input) { this.input=input; } },functionName:'broker',capability:'fixture' });
  await assert.rejects(execute('directory.self',{}),{code:'MANAGER_DENIED',status:403});
  const [{requestId,...event}] = received;
  assert.match(requestId,/^[\w-]{36}$/);
  assert.deepEqual(event,{operation:'company',callerId:'ceo',generation:2,taskArn:'fixture-task',capability:'fixture',
    command:{op:'directory.self',input:{}}});
});

test('a hosted pulse uses the configured model and journals a decision for a new employee without funding', async t => {
  const { pulse, exec, send } = fixture(t, { modelIds:['us.openai.gpt-6.2-sol'] });
  const conversation = await send('Please confirm receipt.');
  let decisions = 0;
  await pulse('ceo', (context, signal, options) => {
    assert.equal(context.message.text, 'Please confirm receipt.');
    signal.throwIfAborted();
    assert.deepEqual(options.settings,{modelId:'us.openai.gpt-6.2-sol',reasoningEffort:'medium'});
    decisions++;
    return choice('reply', {text:'Received.'});
  }, {mode:'bedrock', execute:(op,input) => {
    assert.ok(!op.startsWith('budget.'), 'A model decision must not invoke the old spending service.');
    return exec('ceo',op,input);
  }});
  assert.equal(decisions,1);
  const {messages} = await exec('owner','messages.list',{conversationId:conversation.id});
  assert.equal(messages.at(-1).text,'Received.');
});

test('isolated company sidecar authenticates and validates the company decision protocol', async t => {
  const settings = ['PEROTTINO_BEDROCK_WORKER_TOKEN','PEROTTINO_BEDROCK_WORKER_SOCKET','PEROTTINO_BEDROCK_WORKER_URL'];
  const previous = settings.map(key => process.env[key]);
  t.after(() => settings.forEach((key,i) => {
    if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i];
  }));
  delete process.env.PEROTTINO_BEDROCK_WORKER_SOCKET;
  process.env.PEROTTINO_BEDROCK_WORKER_TOKEN = randomUUID();
  const server = createDecisionServer(() => assert.fail('Legacy decision route invoked'), ctx =>
    ctx.kind==='blocker' ? choice('task.resume',{taskId:ctx.task.id,clarification:'Use the pure renderer.'}) :
      choice('reply',{text:'I received ' + ctx.message.text}));
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  process.env.PEROTTINO_BEDROCK_WORKER_URL = 'http://127.0.0.1:' + server.address().port;
  const context = {kind:'message',agent:{id:'ceo'},message:{text:'the brief'},allowed:['reply']};
  assert.deepEqual(await requestCompanyDecision(context),choice('reply',{text:'I received the brief'}));
  const {exec,pulse,staff}=fixture(t);
  staff.set('engineer',{id:'engineer',handle:'eng',name:'Eng',role:'Engineer',managerId:'ceo',desiredState:'active'});
  const {goal}=await exec('owner','goal.create',{accountableId:'ceo',outcome:'Build the app',successCriteria:'Pass tests',requestId:'goal'});
  const {task}=await exec('ceo','task.create',{goalId:goal.id,assigneeId:'engineer',title:'Build',acceptance:'Test',requestId:'assign'});
  await pulse('engineer',()=>choice('task.block',{note:'The renderer test failed.'}));
  await pulse('ceo',requestCompanyDecision,{actor:{id:'ceo'},mode:'bedrock'});
  const repaired=(await exec('owner','task.get',{taskId:task.id})).task;
  assert.equal(repaired.status,'ready');
  assert.equal(repaired.clarification.text,'Use the pure renderer.');
  process.env.PEROTTINO_BEDROCK_WORKER_TOKEN = randomUUID();
  await assert.rejects(requestCompanyDecision(context),/worker could not complete/);
});

test('hosted resident tolerates an unpublished binding only at startup and exits on subsequent revocation', async () => {
  let time = 10_000, polls = 0;
  const waits = [];
  await runCompanyResident({ actor:{id:'ceo'},workerId:'fixture',signal:new AbortController().signal,
    now:() => time,wait:async ms => { waits.push(ms); time += ms; },execute:async op => {
      if (op === 'worker.heartbeat') return {active:true};
      assert.equal(op,'worker.poll');
      if (++polls === 2) return {readyTasks:[],unplanned:[],reviews:[],closable:[]};
      throw Object.assign(new Error('Revoked'),{status:403,code:'MANAGER_DENIED'});
    } });
  assert.equal(polls,3); assert.deepEqual(waits,[2000,30000]);
});

test('a held planning page and a task claimed by another worker do not hide the next available item', async t => {
  const {pulse,exec} = fixture(t);
  const g = (await exec('owner','goal.create',{accountableId:'ceo',outcome:'Find the available work',
    successCriteria:'A first task exists',requestId:randomUUID()})).goal;
  const pages = [];
  const state = await pulse('ceo',ctx => {
    assert.equal(ctx.goal.id,g.id); return choice('task.create',{goalId:g.id,assigneeId:'ceo',title:'Trace work',acceptance:'A record'});
  }, {execute:async (op,input) => {
    if (op === 'worker.poll') {
      pages.push(input);
      if (!input.continuation) return {unplanned:[{id:'held'}],readyTasks:[{id:'taken'}],next:{plan:'page-2'}};
      return {unplanned:[g]};
    }
    if (op === 'task.claim' && input.taskId === 'taken') throw Object.assign(new Error('Already claimed'),{status:409});
    if (op === 'journal.get' && pages.length === 1 && !pages[0].testedHold) {
      pages[0].testedHold = true;return {entry:{steps:[],failures:0,retryAt:Date.now()+60_000}};
    }
    return exec('ceo',op,input);
  }});
  assert.equal(state,'worked'); assert.equal(pages.length,2); assert.deepEqual(pages[1].after,{plan:'page-2'});
});

test('a manager resumes a blocked task and its assignee sees the authenticated clarification on the next pulse',async t=>{
  const {exec,pulse,send,staff}=fixture(t);
  staff.set('ada',{id:'ada',name:'Ada',role:'Engineer',managerId:'ceo',desiredState:'active'});
  const {goal}=await exec('owner','goal.create',{requestId:randomUUID(),accountableId:'ceo',outcome:'Demo',successCriteria:'Working app'});
  const {task}=await exec('ceo','task.create',{requestId:randomUUID(),goalId:goal.id,assigneeId:'ada',title:'Implement',acceptance:'Inspect existing files'});
  await pulse('ada',()=>choice('task.block',{note:'No prior handoff.'}));
  await send('Clarify the original task and resume it.');
  await pulse('ceo',ctx=>ctx.steps.length ? choice('reply',{text:'Resumed the task.'}) :
    choice('task.resume',{taskId:task.id,clarification:'The project is new. Submit the first files.'}));
  await pulse('ada',ctx=>{
    assert.equal(ctx.task.id,task.id);
    assert.equal(ctx.task.acceptance,'Inspect existing files');
    assert.equal(ctx.task.progress,'No prior handoff.');
    assert.equal(ctx.task.clarification.by,'ceo');
    assert.equal(ctx.task.clarification.text,'The project is new. Submit the first files.');
    return choice('task.submit',{note:'Completed the first tree.',evidence:['Example delivery']});
  });
  assert.equal((await exec('owner','task.get',{taskId:task.id})).task.status,'submitted');
});

test('an engineer recovers the existing DM receipt after changes and the reviewer verifies it without resending',async t=>{
  const {pulse,exec,staff}=fixture(t);
  staff.set('ada',{id:'ada',handle:'ada',name:'Ada',role:'Engineer',managerId:'ceo',desiredState:'active'});
  const {goal}=await exec('owner','goal.create',{accountableId:'ceo',outcome:'Verify a handoff',successCriteria:'Verify the existing submission',requestId:'receipt-goal'});
  const {task}=await exec('ceo','task.create',{goalId:goal.id,assigneeId:'ada',title:'Confirm by DM',acceptance:'Send a private marker to Mara.',requestId:'receipt-task'});
  const expectedText='Private handoff marker';
  await pulse('ada',ctx=>ctx.steps.length
    ? choice('task.submit',{note:'Sent the confirmation.',evidence:['Reported a DM.']})
    : choice('dm.send',{peerId:'ceo',text:expectedText,requestReply:false}));
  await pulse('ceo',()=>choice('task.review',{decision:'changes',note:'Supply the original message reference.'}));
  let original;
  await pulse('ada',ctx=>{
    if(!ctx.steps.length)return choice('messages.receipts',{peerId:'ceo',expectedText});
    const result=ctx.steps[0].result;
    assert.equal(result.receipts.length,1);
    const [receipt]=result.receipts;
    assert.equal(receipt.textMatches,true);
    assert.equal(receipt.senderId,'ada');
    assert.equal(receipt.text,undefined);
    original={conversationId:result.conversationId,messageId:receipt.messageId};
    return choice('task.submit',{note:'Verified the posted confirmation.',evidence:[receipt.messageId]});
  });
  await pulse('ceo',ctx=>{
    if(!ctx.steps.length)return choice('messages.receipts',{...original,expectedText});
    assert.equal(ctx.steps[0].result.receipts[0].textMatches,true);
    return choice('task.review',{decision:'accept',note:'Verified the cited receipt.'});
  });
  assert.equal((await exec('owner','task.get',{taskId:task.id})).task.status,'done');
  await assert.rejects(exec('owner','messages.receipts',original),{status:404});
  assert.equal((await exec('ada','messages.list',{conversationId:original.conversationId})).messages.length,1);
});

test('project review tools bind the peer assignment and the submitted work to their respective task IDs',async () => {
  const agent = {id:'peer',managerId:'ceo'};
  const target = {projectId:'p-'+'1'.repeat(32),taskId:'implementation',commitSha:'a'.repeat(40)};
  const note = {decision:'approve',note:'Verified the filter tests against the shipped module.'};
  const actions = [
    choice('project.review',{...target,...note}),
    choice('project.merge.confirm',target),
  ];
  for (const action of actions) {
    assert.deepEqual(checkCompanyDecision(action),action);
    assert.throws(() => checkCompanyDecision(choice(action.op,{...action.input,reviewTaskId:'forged'})));

    for (const kind of ['plan','close','mail','message']) {
      assert.ok(!capabilitiesFor({kind,agent,trustedOwner:true,message:{senderId:'owner'}}).includes(action.op));
    }
    const calls = [];
    const call = async (op,input) => { calls.push({op,input}); return {}; };
    const assigned = {ctx:{kind:'task',agent},unit:{task:{id:'peer-review'}},call};
    assert.ok(capabilitiesFor(assigned.ctx).includes(action.op));
    await useCapability(action.op,action.input,assigned);
    assert.deepEqual(calls.pop(),choice(action.op,{...action.input,reviewTaskId:'peer-review'}));

    const designated = {ctx:{kind:'review',agent},unit:{task:{id:target.taskId}},call};
    assert.ok(capabilitiesFor(designated.ctx).includes(action.op));
    const wrongTask = await useCapability(action.op,{...action.input,taskId:'other'},designated);
    assert.ok(wrongTask.error);
    assert.equal(calls.length,0);
    await useCapability(action.op,action.input,designated);
    assert.deepEqual(calls.pop(),action);
  }
  assert.throws(() => checkCompanyDecision(choice('project.review',{...target,...note,decision:'accept'})));
});

for (const legacy of [false,true]) test(`a submitted review resumes six confirmed decisions after ${legacy?'a legacy retry limit':'a normal pulse'}`,async t=>{
  const {pulse,exec,staff}=fixture(t);
  staff.set('ada',{id:'ada',name:'Ada',role:'Engineer',managerId:'ceo',desiredState:'active'});
  const {goal}=await exec('owner','goal.create',{requestId:'goal',accountableId:'ceo',outcome:'Deliver an app',successCriteria:'Inspect the submission'});
  const {task}=await exec('ceo','task.create',{requestId:'task',goalId:goal.id,assigneeId:'ada',title:'Build the app',acceptance:'Source and tests'});
  const sha='1'.repeat(40), target={projectId:'example',taskId:task.id,commitSha:sha};
  await pulse('ada',()=>choice('task.submit',{note:'Submitted',evidence:[sha]}));
  const codeDecision=legacy?'changes':'approve', taskDecision=legacy?'changes':'accept';
  const ops=[], files=['index.html','app.js','app.test.js','README.md'];
  let journalId;
  const issuedMerges=new Set();
  const execute=async (op,input)=>{
    if (op==='journal.get' && !journalId) journalId=input.id;
    if (op==='files.read') {
      ops.push(op); return {file:{path:input.path,text:'source body '+input.path,version:1}};
    }
    if (op==='project.get') {ops.push(op);return {project:{id:target.projectId}};}
    if (op==='project.merge.confirm') {
      ops.push(op);
      if (!issuedMerges.has(input.requestId)) {
        issuedMerges.add(input.requestId);throw new Error('Response lost after merge');
      }
      return {merge:{...target,sha,status:'merged',mergeSha:'2'.repeat(40)}};
    }
    if (op==='project.review') {
      ops.push(op);
      return {review:{...target,reviewerId:'ceo',decision:codeDecision,note:'Reviewed the exact head.',publicationStatus:'published',
        publication:{id:42,sha,prNumber:5,state:'COMMENTED',url:null}}};
    }
    return exec('ceo',op,input);
  };
  const prepare=({steps})=>{
    if(steps.length<4)return choice('files.read',{path:files[steps.length]});
    if(steps.length===4)return choice('project.get',{projectId:target.projectId});
    assert.equal(steps.length,5);
    return choice('project.review',{...target,decision:codeDecision,note:'Reviewed the exact head.'});
  };
  assert.equal(await pulse('ceo',prepare,{execute}),'worked');
  if(legacy) {
    for(let n=0;n<3;n++)await exec('ceo','journal.fail',{id:journalId,attemptId:'legacy-'+n,kind:'review',workId:task.id});
    assert.equal((await exec('ceo','journal.get',{id:journalId})).entry.failures,3);
  }
  const finish=({task:submitted,steps})=>{
    assert.equal(submitted.id,task.id);
    assert.deepEqual(steps.slice(0,6).map(s=>s.op),[...files.map(()=>'files.read'),'project.get','project.review']);
    assert.equal(steps[0].input.path,files[0]);
    assert.equal(JSON.stringify(steps).includes('source body'),false);
    assert.equal(steps[5].result.review.decision,codeDecision);
    assert.equal(steps[5].result.review.commitSha,sha);
    assert.equal(steps[5].result.review.publication.state,'COMMENTED');
    if (!legacy) {
      if(steps.length===6)return choice('project.merge.confirm',target);
      assert.equal(steps[6].result.merge.sha,sha);
    }
    return choice('task.review',{decision:taskDecision,note:'Evaluated the recorded result'});
  };
  if (!legacy) await assert.rejects(pulse('ceo',finish,{execute}),/Response lost after merge/);
  assert.equal(await pulse('ceo',finish,{execute,now:()=>Date.now()+300_000}),'worked');
  assert.equal(issuedMerges.size,legacy?0:1);
  assert.equal((await exec('owner','task.get',{taskId:task.id})).task.status,legacy?'ready':'done');
  assert.equal(ops.filter(op=>op==='project.review').length,1);
});

test('review decisions stay bounded across pulses and later changes require the current submission',async t=>{
  const {pulse,exec,staff}=fixture(t);
  staff.set('ada',{id:'ada',name:'Ada',role:'Engineer',managerId:'ceo',desiredState:'active'});
  const {goal}=await exec('owner','goal.create',{requestId:'goal',accountableId:'ceo',outcome:'A reviewed report',successCriteria:'Independent evidence'});
  const {task}=await exec('ceo','task.create',{requestId:'task',goalId:goal.id,assigneeId:'ada',title:'Submit a report',acceptance:'A source'});
  const submit=()=>pulse('ada',()=>choice('task.submit',{note:'Report',evidence:['A source']}));
  await submit();
  const options={now:()=>Date.now()+300_000,browse:async url=>({url,title:'Evidence',text:'Source body'}),execute:async(op,input)=>{
    const data=await exec('ceo',op,input);
    if (op==='worker.poll') data.runtimeSettings={version:1,settings:{maxSteps:2}};
    return data;
  }};
  let count=0;
  const decide=ctx=>{
    assert.equal(ctx.reviewDecisionsRemaining,18-count);
    assert.equal(ctx.remainingDecisions,2-count%2);
    count++;
    return choice('browse',{url:'https://example.test/evidence'});
  };
  for (let pulseNo=1;pulseNo<9;pulseNo++) {
    assert.equal(await pulse('ceo',decide,options),'worked');assert.equal(count,pulseNo*2);
  }
  for(let n=0;n<3;n++) await assert.rejects(pulse('ceo',decide,options),/step limit/);
  assert.equal(await pulse('ceo',()=>assert.fail('spent review must be idle'),options),'idle');
  assert.equal(count,18);
  const {task:submitted}=await exec('owner','task.get',{taskId:task.id});
  assert.equal(submitted.status,'submitted');
  await exec('owner','task.review',{taskId:task.id,decision:'changes',note:'Revise the report',requestId:'changes'});
  await submit();
  await assert.rejects(exec('ceo','task.review',{taskId:task.id,decision:'accept',note:'Old report',ifWorkStep:submitted.workStep,requestId:'stale'}),{status:409});
  assert.equal(await pulse('ceo',ctx=>{
    assert.deepEqual(ctx.steps,[]);assert.equal(ctx.task.workStep,submitted.workStep+2);
    return choice('task.review',{decision:'accept',note:'Revised report passes'});
  }),'worked');
});

test('a native employee gets a checkout and a busy heartbeat only for assigned work', async t => {
  const {exec,pulse} = fixture(t);
  const {goal} = await exec('owner','goal.create',{requestId:randomUUID(),accountableId:'ceo',outcome:'Build',successCriteria:'Test passes'});
  const {task} = await exec('owner','task.create',{requestId:randomUUID(),goalId:goal.id,assigneeId:'ceo',title:'Build',acceptance:'Run tests'});
  const leases = [], heartbeats = [];
  const options = { nativeWorkspace: true, execute: async (op,input) => {
    if (op === 'worker.heartbeat') heartbeats.push(input.summary);
    const result = await exec('ceo',op,input);
    if (op === 'task.claim') leases.push(result.task.leaseUntil - Date.now());
    return result;
  } };
  await pulse('ceo',ctx => {
    assert.equal(ctx.task.id,task.id);
    assert.equal(ctx.nativeWorkspace,true);
    assert.ok(ctx.allowed.includes('project.handoff'));
    assert.ok(ctx.allowed.includes('project.merge.confirm'));
    assert.ok(!ctx.allowed.some(op => op.startsWith('delivery.') || op.startsWith('infra.')));
    for (const retired of ['project.commit','project.snapshot','project.merge']) assert.ok(!ctx.allowed.includes(retired));
    return choice('task.progress',{note:'Tested checkout'});
  },options);
  assert.deepEqual(heartbeats,['busy']);
  assert.ok(leases[0] > 650_000 && leases[0] <= 660_000);
  await exec('owner','settings.update',{scope:'company',settings:{networkAccess:false},requestId:randomUUID()});
  await pulse('ceo',() => choice('task.block',{note:'Access disabled'}),options);
  assert.deepEqual(heartbeats,['busy']);
  assert.ok(leases[1] > 140_000 && leases[1] <= 150_000);
});

test('a direct report independently reviews CEO-created evidence with access limited to the submitted task', async t => {
  const {exec,pulse,staff} = fixture(t);
  const {goal} = await exec('owner','goal.create',{accountableId:'ceo',outcome:'Open a delivery project',
    successCriteria:'Provide the project receipt',requestId:'mandate'});
  const make = async (actor,title) => (await exec(actor,'task.create',{goalId:goal.id,assigneeId:'ceo',title,
    acceptance:'Evidence of completion',requestId:title})).task;
  const task = await make('ceo','Record project creation');
  const reserved = await make('owner','Owner-assigned review');
  const submit = async (work,evidence) => {
    const {claimToken} = await exec('ceo','task.claim',{taskId:work.id,requestId:'claim-'+work.id});
    return exec('ceo','task.submit',{taskId:work.id,claimToken,evidence:[evidence],requestId:'submit-'+work.id});
  };
  // The reviewer can be hired after the CEO creates the task and before it submits.
  for (const [id,managerId,desiredState] of [['cto','ceo','active'],['alumni','ceo','fired'],['paused','ceo','paused'],['eng','cto','active']])
    staff.set(id,{id,managerId,desiredState,role:'Employee',handle:id,name:id});
  assert.equal((await submit(task,'Verified project receipt')).task.reviewerId,'cto');
  assert.equal((await submit(reserved,'A second receipt')).task.reviewerId,'owner');
  await assert.rejects(exec('cto','goal.get',{goalId:goal.id}),{status:403});
  await assert.rejects(exec('eng','goal.get',{goalId:goal.id,reviewTaskId:task.id}),{status:403});
  await assert.rejects(exec('cto','task.get',{taskId:reserved.id}),{status:403});
  await assert.rejects(exec('ceo','task.review',{taskId:task.id,decision:'accept',note:'Self review',requestId:'self'}),{status:403});
  await assert.rejects(exec('cto','task.review',{taskId:reserved.id,decision:'accept',note:'Owner only',requestId:'extra'}),{status:403});
  assert.equal((await exec('cto','task.list',{reviewerId:'cto'})).tasks.length,1);
  // Reporting-line changes invalidate previously recorded review authority.
  staff.get('cto').managerId = null;
  assert.deepEqual((await exec('cto','task.list',{reviewerId:'cto'})).tasks,[]);
  await assert.rejects(exec('cto','task.review',{taskId:task.id,decision:'accept',note:'Stale reviewer',requestId:'stale'}),{status:403});
  staff.get('cto').managerId = 'ceo';
  assert.equal(await pulse('cto',ctx=>{
    assert.equal(ctx.kind,'review');
    assert.equal(ctx.goal.id,goal.id);
    assert.deepEqual(ctx.task.evidence,['Verified project receipt']);
    assert.ok(!ctx.allowed.includes('promotion.approve'));
    return choice('task.review',{decision:'accept',note:'Inspected the project receipt'});
  }),'worked');
  assert.equal((await exec('owner','task.get',{taskId:task.id})).task.review.by,'cto');
  assert.equal((await exec('owner','task.get',{taskId:reserved.id})).task.status,'submitted');
  await assert.rejects(exec('cto','goal.get',{goalId:goal.id,reviewTaskId:task.id}),{status:403});
  staff.get('cto').desiredState = 'paused';
  assert.equal((await submit(await make('ceo','No active report'),'Receipt')).task.reviewerId,'owner');
});
