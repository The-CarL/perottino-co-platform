import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, waitUntilTableExists } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createCloudStore } from '../src/cloud-store.mjs';
import { makeDynamoRecords } from '../src/foundation-records.mjs';
import { createFactoryState } from '../src/factory-state.mjs';
import { createEmployeeFactory } from '../src/factory.mjs';

const endpoint = process.env.PEROTTINO_DDB_TEST_ENDPOINT;
const stackId = 'arn:aws:cloudformation:us-east-1:111111111111:stack/test/' + randomUUID();
const config = { clusterArn:'fixture-cluster', taskDefinitionArn:'fixture-family:1', subnets:['fixture-subnet'],
  securityGroupId:'fixture-group', employeeLimit:2 };
const scheduled = { source:'aws.events', 'detail-type':'Scheduled Event' };

async function fixture(t, foundations = false, overrides = {}) {
  const url = new URL(endpoint);
  assert.ok(url.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname) && !url.username && !url.password);
  const tableName = 'factory-test-' + randomUUID();
  const raw = new DynamoDBClient({ endpoint, region:'us-east-1', credentials:{ accessKeyId:'test',secretAccessKey:'test' } });
  await raw.send(new CreateTableCommand({ TableName:tableName, BillingMode:'PAY_PER_REQUEST',
    AttributeDefinitions:['pk','sk'].map(AttributeName => ({ AttributeName, AttributeType:'S' })),
    KeySchema:[{ AttributeName:'pk',KeyType:'HASH' },{ AttributeName:'sk',KeyType:'RANGE' }] }));
  t.after(async () => { try { await raw.send(new DeleteTableCommand({ TableName:tableName })); } finally { raw.destroy(); } });
  await waitUntilTableExists({ client:raw,maxWaitTime:20,minDelay:1,maxDelay:2 },{ TableName:tableName });
  const client = DynamoDBDocumentClient.from(raw), tasks = new Map(), launches = [], responses = [];
  const clock = { time:Date.now() }, flags = { loseLaunch:false, rejectLaunch:false, afterSleep:null };
  const now = () => clock.time;
  const state = createFactoryState({ tableName,client }), store = createCloudStore({ tableName,client,now });
  const ecs = { async send(command) {
    const p = command.input;
    assert.equal(p.cluster, config.clusterArn);
    switch (command.constructor.name) {
      case 'RunTaskCommand': {
        launches.push(p);
        if (flags.transportFailure) throw Error('Transport response unavailable');
        if (flags.rejectLaunch) return { tasks:[], failures:[{ reason:'CAPACITY' }] };
        let task = [...tasks.values()].find(task => task.startedBy === p.clientToken);
        if (!task) {
          task = { taskArn:'task/'+randomUUID(), lastStatus:'RUNNING',desiredStatus:'RUNNING', startedBy:p.clientToken,
            taskDefinitionArn:p.taskDefinition,group:p.group, overrides:p.overrides };
          tasks.set(task.taskArn,task);
        }
        if (flags.loseLaunch) { flags.loseLaunch=false; throw new Error('Response lost after placement'); }
        return { tasks:[task] };
      }
      case 'StopTaskCommand':
        if (flags.failStop === p.task) throw new Error('synthetic StopTask outage');
        tasks.get(p.task).desiredStatus='STOPPED'; return {};
      case 'DescribeTasksCommand': {
        if (flags.failDescribe) throw new Error('temporary DescribeTasks failure');
        if (flags.partial) return {tasks:[]};
        const missing=arn=>!tasks.has(arn) || (p.tasks.length===1 && arn===flags.hidden);
        return { tasks:p.tasks.filter(arn=>!missing(arn)).map(arn=>tasks.get(arn)),
          failures:p.tasks.filter(missing).map(arn=>({arn,reason:'MISSING'})) };
      }
      case 'ListTasksCommand':
        if (p.startedBy && flags.failLookup) throw new Error('temporary ListTasks failure');
        if (p.startedBy) flags.lookup=p.startedBy;
        return { taskArns:[...tasks.values()].filter(task => task.desiredStatus === 'RUNNING' &&
          (!p.startedBy || task.startedBy === p.startedBy)).map(task => task.taskArn) };
      default: assert.fail(command.constructor.name);
    }
  } };
  const recordsFor = (binding,version) => makeDynamoRecords({client,tableName,conditions:binding ? store.foundationGuards(binding,version) : []});
  const launchConfig={...config,...overrides};
  const factory = createEmployeeFactory({ state, store, ecs, config:launchConfig, now, ...(foundations && {recordsFor}), respond:async(_,result)=>responses.push(result),
    sleep:async ms=>{ clock.time+=ms; flags.afterSleep?.(); } });
  const custom = async (RequestType, RequestId = randomUUID(), properties={}) => {
    await factory.handler({ RequestType,RequestId,StackId:stackId,LogicalResourceId:'Residents',
      ResourceProperties:{ TaskDefinitionArn:config.taskDefinitionArn,...properties } });
    return responses.at(-1);
  };
  const stopped = task => {
    task.lastStatus='STOPPED'; task.desiredStatus='STOPPED';
    return factory.handler({ source:'aws.ecs',detail:{ clusterArn:config.clusterArn,group:task.group,taskArn:task.taskArn,
      startedBy:task.startedBy,lastStatus:'STOPPED' } });
  };
  return { clock, flags, state, store, tasks, launches, launchConfig, factory, custom, stopped, client, tableName };
}

test('ambiguous ECS placement reuses identical input; confirmed capacity failures recover without operator intervention',
  {skip:!endpoint},async t=>{
    const f=await fixture(t,false,{employeeTaskLabel:'perottino-co-dev-employee'});
    await f.custom('Create');
    const ceo=await f.store.employee('ceo'), initial=f.tasks.get(ceo.taskArn);
    await f.stopped(initial);
    f.clock.time+=600_000;
    f.flags.loseLaunch=true;
    await f.factory.handler(scheduled);
    const uncertain=f.launches.at(-1);
    assert.deepEqual(uncertain.tags,[{key:'Name',value:'perottino-co-dev-employee-'+ceo.handle}]);
    assert.equal(uncertain.propagateTags,'TASK_DEFINITION');
    f.clock.time+=600_000;
    await f.factory.handler(scheduled);
    assert.deepEqual(f.launches.at(-1),uncertain);
    assert.equal(f.tasks.size,2);
    const current=await f.store.employee('ceo');
    await f.stopped(initial);
    assert.equal((await f.store.employee('ceo')).taskArn,current.taskArn);
    await f.stopped(f.tasks.get(current.taskArn));
    f.flags.rejectLaunch=true;
    for(let i=0;i<8;i++){ f.clock.time+=1_000_000; await f.factory.handler(scheduled); }
    assert.equal((await f.state.run('ceo')).stage,'backoff');
    assert.equal((await f.store.employee('ceo')).runtimeStatus,'Retrying employee task');
    const attempts=f.launches.length;
    await f.factory.handler(scheduled);
    assert.equal(f.launches.length,attempts);
    f.clock.time+=900_000;
    f.flags.rejectLaunch=false;
    await f.factory.handler(scheduled);
    assert.equal(f.launches.length,attempts+1);
    assert.ok((await f.store.employee('ceo')).taskArn);
    assert.equal((await f.store.employee('ceo')).runtimeStatus,undefined);
  });

test('a lost response with no ECS placement is verified twice before automatic recovery', {skip:!endpoint}, async t=>{
  const f=await fixture(t);
  await f.custom('Create');
  await f.stopped(f.tasks.get((await f.store.employee('ceo')).taskArn));
  f.clock.time+=600_000;
  f.flags.transportFailure=true;
  await f.factory.handler(scheduled);
  const uncertain=f.launches.at(-1).clientToken;
  f.clock.time+=600_000;
  await f.factory.handler(scheduled);
  assert.equal(f.launches.at(-1).clientToken,uncertain);
  f.flags.transportFailure=false;
  f.clock.time+=45*60_000;
  await f.factory.handler(scheduled);
  assert.equal((await f.state.run('ceo')).stage,'blocked');
  const attempts=f.launches.length;
  await f.factory.handler(scheduled);
  assert.equal(f.launches.length,attempts);
  f.clock.time+=120_000;
  await f.factory.handler(scheduled);
  assert.equal((await f.state.run('ceo')).stage,'backoff');
  f.clock.time+=900_000;
  await f.factory.handler(scheduled);
  assert.notEqual(f.launches.at(-1).clientToken,uncertain);
  assert.ok((await f.store.employee('ceo')).taskArn);
});

test('an ambiguous DynamoDB launch-intent write survives lock cleanup', {skip:!endpoint}, async t=>{
  const f=await fixture(t);
  await f.custom('Create');
  const company=await f.state.company();
  const employee=await f.store.employee('ceo');
  const lock=await f.state.lock(employee.id,f.clock.time);
  assert.equal(await f.state.recordLaunch(employee.id,lock.lease,{...lock.run,generation:employee.generation+1},company),false);
  const original=lock.run;
  assert.equal(await f.state.recordLaunch(employee.id,lock.lease,original,company),true);
  // Simulate a caller whose transaction response was lost before it marked the intent as durable.
  await f.state.unlock(employee.id,lock.lease,true);
  assert.deepEqual(await f.state.run(employee.id),original);
});

test('an ambiguous launch from before task labels keeps its original ECS request when retried', {skip:!endpoint},async t=>{
  const f=await fixture(t);
  await f.custom('Create');
  const ceo=await f.store.employee('ceo');
  await f.stopped(f.tasks.get(ceo.taskArn));
  f.clock.time+=600_000;
  f.flags.loseLaunch=true;
  await f.factory.handler(scheduled);
  const previous=f.launches.at(-1);
  assert.equal(previous.tags,undefined);
  f.launchConfig.employeeTaskLabel='perottino-co-dev-employee';
  f.clock.time+=600_000;
  await f.factory.handler(scheduled);
  assert.deepEqual(f.launches.at(-1),previous);
});

test('a draining employee does not delay a new hire and stale stop events cannot affect the new worker',
  {skip:!endpoint},async t=>{
    const f=await fixture(t);
    assert.equal((await f.custom('Create')).Status,'SUCCESS');
    const ceo=await f.store.employee('ceo');
    const capability=f.tasks.get(ceo.taskArn).overrides.containerOverrides[0].environment
      .find(variable=>variable.name==='PEROTTINO_EMPLOYEE_CAPABILITY').value;
    const hiring = { operation:'hire',callerId:'ceo',generation:ceo.generation,taskArn:ceo.taskArn,capability,role:'Engineer',assignment:'Prepare a report' };
    assert.equal((await f.factory.manager({...hiring,capability:'invalid',requestId:'bad'})).status,403);
    const hire=await f.factory.manager({...hiring,requestId:'first'});
    assert.equal(hire.ok,true);
    assert.equal((await f.factory.manager({...hiring,requestId:'first'})).employee.id,hire.employee.id);
    const first=f.tasks.get((await f.store.employee(hire.employee.id)).taskArn);
    assert.equal((await f.factory.owner({operation:'fire',agentId:hire.employee.id,requestId:'fire'})).ok,true);
    const second=await f.factory.manager({...hiring,requestId:'replacement'});
    assert.equal(second.ok,true);
    assert.ok((await f.store.employee(second.employee.id)).taskArn);
    assert.equal(f.launches.length,3);
    await f.stopped(first);
    await f.factory.handler(scheduled);
    assert.ok((await f.store.employee(second.employee.id)).taskArn);
    assert.equal(f.launches.length,3);
  });

test('company pause drains a worker whose private binding outlived its directory profile',
  {skip:!endpoint}, async t=>{
    const f=await fixture(t);
    await f.custom('Create');
    const run=await f.state.run('ceo');
    const worker=f.tasks.get(run.arn);
    await f.client.send(new DeleteCommand({TableName:f.tableName,Key:{pk:'DIRECTORY',sk:'AGENT#ceo'}}));
    const pause = {operation:'pause-company',requestId:'drain-orphan'};
    assert.deepEqual((await f.factory.owner(pause)).unconfirmed,['ceo']);
    assert.equal(worker.desiredStatus,'STOPPED');
    await f.stopped(worker);
    assert.equal(await f.state.run('ceo'),undefined);
    assert.equal((await f.factory.owner(pause)).ok,true);
    await f.factory.handler(scheduled);
    assert.equal(f.launches.length,1);
  });

test('CEO bootstrap retries a first creation and cannot repopulate an established empty workforce',
  {skip:!endpoint},async t=>{
    const f=await fixture(t),initialId=randomUUID(),original=f.store.ensureCEO;
    // Simulate an interrupted initial callback after company ownership was recorded.
    f.store.ensureCEO=async()=>{throw new Error('interrupted');};
    assert.equal((await f.custom('Create',initialId)).Status,'FAILED');
    assert.equal((await f.state.company()).bootstrapRequestId,initialId);
    f.store.ensureCEO=original;
    assert.equal((await f.custom('Create',initialId)).Status,'SUCCESS');
    assert.equal((await f.state.company()).bootstrapRequestId,undefined);
    const ceo=await f.store.employee('ceo');
    assert.equal(ceo.id,'ceo');
    assert.equal((await f.custom('Create',initialId)).Status,'SUCCESS');
    assert.equal(f.launches.length,1);

    assert.equal((await f.factory.owner({operation:'pause-company',requestId:'pause-before-removal'})).suspended,true);
    await f.stopped(f.tasks.get(ceo.taskArn));
    // Simulate a completed operator reset on the legacy table, before tombstones
    // were available. Its retained deployment and receipt still fence the roster.
    for(const Key of [{pk:'DIRECTORY',sk:'AGENT#ceo'},{pk:'FACTORY#ROSTER',sk:'COUNT'}])
      await f.client.send(new DeleteCommand({TableName:f.tableName,Key}));
    assert.equal((await f.custom('Update',randomUUID(),{BootstrapCEO:'true'})).Status,'SUCCESS');
    assert.equal((await f.factory.owner({operation:'resume-company',requestId:'resume-empty'})).suspended,false);
    for(const [type,id] of [['Update',randomUUID()],['Create',initialId],['Create',randomUUID()]])
      assert.equal((await f.custom(type,id,{BootstrapCEO:'true'})).Status,'SUCCESS');
    await f.factory.handler(scheduled);
    assert.deepEqual(await f.store.listEmployees(),[]);
    assert.equal(f.launches.length,1);
    const legacy=createCloudStore({client:f.client,tableName:f.tableName,resident:false});
    assert.deepEqual(await legacy.directory(),[]);
    assert.equal(await legacy.ensureCEO(),null);
    assert.deepEqual(await f.store.listEmployees(),[]);
  });

test('a retained company can rebind its lifecycle callback while the existing CEO task rolls', {skip:!endpoint},async t=>{
  const f=await fixture(t);
  assert.equal((await f.custom('Create')).Status,'SUCCESS');
  const ceo=await f.store.employee('ceo'),task=f.tasks.get(ceo.taskArn);
  // Simulate a previous task revision during a change of lifecycle provider.
  await f.client.send(new UpdateCommand({TableName:f.tableName,Key:{pk:'FACTORY#CONTROL',sk:'RUN#'+ceo.id},
    UpdateExpression:'SET #run.revision=:old',ExpressionAttributeNames:{'#run':'run'},
    ExpressionAttributeValues:{':old':'previous-revision'}}));
  assert.equal((await f.custom('Create')).Status,'SUCCESS');
  assert.equal(task.desiredStatus,'STOPPED');
  await f.stopped(task);
  assert.deepEqual((await f.store.listEmployees()).map(employee=>employee.id),[ceo.id]);
  assert.notEqual((await f.store.employee(ceo.id)).taskArn,ceo.taskArn);
});

test('an empty installation and a retained workforce retirement both prevent automatic CEO recruitment',
  {skip:!endpoint},async t=>{
    const empty=await fixture(t),id=randomUUID();
    assert.equal((await empty.custom('Create',id,{BootstrapCEO:'false'})).Status,'SUCCESS');
    assert.equal((await empty.custom('Update',randomUUID(),{BootstrapCEO:'true'})).Status,'SUCCESS');
    await empty.custom('Create',id,{BootstrapCEO:'true'});
    await empty.factory.handler(scheduled);
    assert.deepEqual(await empty.store.listEmployees(),[]);assert.equal(empty.launches.length,0);

    const retired=await fixture(t);
    await retired.client.send(new PutCommand({TableName:retired.tableName,Item:{pk:'FACTORY#CONTROL',sk:'WORKFORCE_RETIRED'}}));
    assert.equal((await retired.custom('Create')).Status,'SUCCESS');
    assert.equal((await retired.state.company()).bootstrapRequestId,undefined);
    assert.deepEqual(await retired.store.listEmployees(),[]);assert.equal(retired.launches.length,0);
  });

test('stack shutdown waits for confirmed stops and rejects old creation events after deletion',
  {skip:!endpoint},async t=>{
    const f=await fixture(t), createId=randomUUID();
    assert.equal((await f.custom('Create',createId)).Status,'SUCCESS');
    const ceo=await f.store.employee('ceo'), task=f.tasks.get(ceo.taskArn);
    let waits=0;
    f.flags.afterSleep=()=>{
      if (++waits===2) task.lastStatus='STOPPED';
    };
    assert.equal((await f.custom('Delete')).Status,'SUCCESS');
    assert.equal(waits,2);
    assert.equal((await f.store.employee('ceo')).taskArn,null);
    assert.equal((await f.state.company()).enabled,false);
    await f.custom('Create',createId);
    assert.equal((await f.custom('Create')).Status,'FAILED');
    await f.factory.handler(scheduled);
    assert.equal(f.launches.length,1);
    const fresh=await fixture(t);
    assert.equal((await fresh.custom('Delete')).Status,'SUCCESS');
    assert.equal((await fresh.custom('Create')).Status,'FAILED');
    assert.equal(fresh.launches.length,0);
  });

test('a manager from before a company pause cannot hire after a rapid resume, even while its task is still bound',
  {skip:!endpoint},async t=>{
    const f=await fixture(t);
    assert.equal((await f.custom('Create')).Status,'SUCCESS');
    const ceo=await f.store.employee('ceo'), run=await f.state.run('ceo');
    await f.state.suspend('pause',true);
    await f.state.suspend('resume',false);
    assert.equal((await f.store.employee('ceo')).taskArn,ceo.taskArn);
    const response=await f.factory.manager({operation:'hire',callerId:'ceo',taskArn:ceo.taskArn,generation:ceo.generation,
      capability:run.capability,requestId:'old-manager',role:'Engineer'});
    assert.equal(response.status,403);
    assert.equal((await f.store.listEmployees()).length,1);
  });

test('a bound employee runs its own pulse, owns its agenda and loses tool access when paused',{skip:!endpoint},async t=>{
  const f=await fixture(t,true);
  assert.equal((await f.custom('Create')).Status,'SUCCESS');
  const owner = (op,input={}) => f.factory.owner({operation:'company',command:{op,input},requestId:randomUUID()});
  const created = await owner('employee.hire',{role:'Engineer',requestId:'engineer'});
  assert.equal(created.ok,true);
  const employee = await f.store.employee(created.result.employee.id);
  const run=await f.state.run(employee.id);
  const invoke = (op,input={}) => f.factory.manager({operation:'company',callerId:employee.id,taskArn:employee.taskArn,
    generation:employee.generation,capability:run.capability,requestId:randomUUID(),command:{op,input}});
  assert.equal((await invoke('directory.self')).result.employee.id,employee.id);
  assert.equal((await invoke('admin.conversations')).status,403);
  assert.equal((await invoke('employee.hire',{role:'QA',requestId:'no-authority'})).status,403);
  assert.equal((await invoke('directory',{callerId:'ceo'})).status,400);
  const {agenda}= (await invoke('worker.pulse',{workerId:'resident-fixture'})).result;
  assert.equal(agenda.employeeId,employee.id);
  assert.deepEqual(agenda.tasks,[]);
  const change={expectedRevision:agenda.revision,focus:'Verify arithmetic',goals:['Answer the founder'],
    tasks:['Send the result'],nextWakeAt:Date.now()+1000,decision:'Computed the sum',
    reason:'The owner needs the answer',evidence:['2+3=5'],requestId:'write-own-agenda'};
  assert.equal((await invoke('agenda.save',change)).result.agenda.revision,1);
  assert.equal((await owner('agenda.get',{employeeId:employee.id})).result.agenda.focus,change.focus);
  assert.equal((await owner('agenda.save',{...change,employeeId:employee.id})).status,403);
  assert.equal((await invoke('worker.heartbeat',{nextPulseAt:Date.now()+10000,summary:'worked'})).result.active,true);
  assert.match((await owner('company.overview')).result.agents.find(a=>a.id===employee.id).lastPulseAt,/Z$/);
  assert.equal((await owner('employee.pause',{agentId:employee.id,requestId:'pause-employee'})).ok,true);
  assert.equal((await invoke('directory.self')).code,'MANAGER_DENIED');
});

test('a promoted manager retires one reporting tree, stops its tasks and preserves correspondence on replay',
  {skip:!endpoint},async t=>{
    const f=await fixture(t,true,{employeeLimit:8});
    assert.equal((await f.custom('Create')).Status,'SUCCESS');
    const projectId='fixture-project';
    const invoke=(actor,op,input={})=>{
      const event={operation:'company',requestId:randomUUID(),command:{op,input}};
      return actor==='owner' ? f.factory.owner(event) : f.factory.manager({...event,...actor.binding});
    };
    async function run(actor,op,input) {
      const result=await invoke(actor,op,input);
      assert.equal(result.ok,true,op+' '+result.status+' '+result.code);
      return result.result;
    }
    async function hire(manager,role) {
      const {employee:{id}}=await run(manager,'employee.hire',{role,projectId,requestId:randomUUID()});
      const {generation,arn,capability}=await f.state.run(id);
      return {id,task:f.tasks.get(arn),binding:{callerId:id,generation,taskArn:arn,capability}};
    }
    async function promote(person,roles) {
      const path=person.id+'/plan.md';
      const file={path,authorId:person.id,revision:1,size:10,updatedAt:new Date().toISOString()};
      await makeDynamoRecords({client:f.client,tableName:f.tableName}).transact([
        {pk:'file-index',sk:path,expect:null,value:file},
        {pk:'file-history#'+path,sk:'000000000001',expect:null,value:file}]);
      await run(person,'agenda.save',{requestId:randomUUID(),expectedRevision:0,focus:'Plan delivery',
        goals:[],tasks:[],nextWakeAt:null,decision:'Completed the plan',reason:'Ready to build',evidence:[path]});
      const {proposal}=await run(person,'promotion.propose',{requestId:randomUUID(),employeeId:person.id,
        projectId,roles,maxDirectReports:2,evidenceAgendaRevisions:[1],firstHireCase:'Implement the plan.'});
      await run('owner','promotion.approve',{requestId:randomUUID(),proposalId:proposal.id});
    }
    const cto=await hire('owner','CTO');
    await promote(cto,['Lead','Designer']);
    const lead=await hire(cto,'Lead'),peer=await hire(cto,'Designer');
    await promote(lead,['Engineer']);
    const engineer=await hire(lead,'Engineer');
    await promote(engineer,['QA']);
    const qa=await hire(engineer,'QA');
    const {conversation}=await run('owner','conversations.dm',{peerId:engineer.id});
    const {message}=await run(engineer,'messages.post',{requestId:randomUUID(),conversationId:conversation.id,text:'Saved the plan.'});
    await run('owner','employee.pause',{requestId:randomUUID(),agentId:qa.id});
    await f.stopped(qa.task);
    assert.equal((await f.store.employee(qa.id)).desiredState,'paused');
    assert.equal((await invoke(cto,'employee.fire',{requestId:randomUUID(),agentId:engineer.id})).status,403);
    const stale={requestId:randomUUID(),agentId:lead.id,expectedEmployeeIds:[lead.id,engineer.id]};
    assert.equal((await invoke('owner','employee.fire',stale)).status,409);
    assert.equal(lead.task.desiredStatus,'RUNNING');
    assert.equal(engineer.task.desiredStatus,'RUNNING');

    const request={requestId:randomUUID(),agentId:lead.id};
    const launches=f.launches.length;
    const team=[lead,engineer,qa];
    const before=await Promise.all(team.map(person=>f.store.employee(person.id)));
    for(let attempt=0;attempt<2;attempt++) {
      const result=await run(cto,'employee.fire',request);
      assert.equal(result.employee.desiredState,'fired');
      for(const [index,person] of team.entries()) {
        const row=await f.store.employee(person.id);
        assert.equal(row.desiredState,'fired');
        assert.equal(row.generation,before[index].generation+1);
        // The manager command must initiate stops before the next scheduled sweep.
        assert.equal(person.task.desiredStatus,'STOPPED');
        assert.equal((await invoke(person,'directory.self')).code,'MANAGER_DENIED');
      }
    }
    const {events}=await run('owner','activity.timeline',{kind:'employee.fired'});
    assert.deepEqual(events.filter(e=>e.kind==='employee.fired').map(e=>e.employeeId).sort(),team.map(p=>p.id).sort());
    await f.stopped(engineer.task);
    await f.stopped(lead.task);
    await f.factory.handler(scheduled);
    assert.equal(f.launches.length,launches);
    for(const person of [cto,peer]) {
      assert.equal(person.task.desiredStatus,'RUNNING');
      assert.equal((await run(person,'directory.self')).employee.desiredState,'active');
    }
    const thread=await run('owner','messages.list',{conversationId:conversation.id});
    assert.deepEqual(thread.messages,[message]);
    assert.equal((await run('owner','agenda.get',{employeeId:engineer.id})).agenda.focus,'Plan delivery');
  });

test('all five active employees launch dedicated tasks under the company headcount limit',
  {skip:!endpoint}, async t=>{
    const f=await fixture(t,true,{employeeLimit:100});
    assert.equal((await f.custom('Create')).Status,'SUCCESS');
    const owner=async (op,input={})=>{
      const response=await f.factory.owner({operation:'company',requestId:randomUUID(),command:{op,input}});
      assert.equal(response.ok,true,op+' '+JSON.stringify(response));
      return response.result;
    };
    // A retained installation may still contain counters from an earlier release.
    // New hires launch independently even when the former counter was full.
    await f.client.send(new UpdateCommand({TableName:f.tableName,Key:{pk:'FACTORY#CONTROL',sk:'COMPANY'},
      UpdateExpression:'SET residentLimit=:old',ExpressionAttributeValues:{':old':3}}));
    await f.client.send(new PutCommand({TableName:f.tableName,Item:{pk:'FACTORY#CONTROL',sk:'SEATS',occupied:3}}));
    assert.equal((await f.custom('Update')).Status,'SUCCESS');
    assert.equal((await f.state.company()).residentLimit,undefined);
    const hire=async key=>(await owner('employee.hire',{role:'Engineer',requestId:key})).employee;
    await hire('engineer-a');
    const [second,third]=await Promise.all([hire('engineer-b'),hire('engineer-c')]);
    const fourth=await hire('engineer-d');
    assert.equal((await hire('engineer-d')).id,fourth.id);
    assert.notEqual(second.id,third.id);
    const roster=(await owner('directory')).agents;
    assert.equal(roster.length,5);
    assert.equal(f.launches.length,5);
    const runs=await Promise.all(roster.map(person=>f.state.run(person.id)));
    assert.equal(new Set(runs.map(run=>run.arn)).size,5);
    assert.equal(new Set(runs.map(run=>run.capability)).size,5);
    for(const person of roster) {
      const employee=await f.store.employee(person.id);
      const run=await f.state.run(person.id);
      assert.equal(employee.taskArn,run.arn);
      assert.equal(f.tasks.get(run.arn).group,'employee-'+person.id);
      const response=await f.factory.manager({operation:'company',callerId:person.id,generation:employee.generation,
        taskArn:run.arn,capability:run.capability,requestId:randomUUID(),command:{op:'directory.self'}});
      assert.equal(response.ok,true);
    }
    await f.factory.handler(scheduled);
    assert.equal(f.launches.length,5);
    await owner('employee.pause',{agentId:fourth.id,requestId:'pause-fourth'});
    const old=f.tasks.get((await f.state.run(fourth.id)).arn);
    await f.stopped(old);
    assert.equal(await f.state.run(fourth.id),undefined);
    await owner('employee.resume',{agentId:fourth.id,requestId:'resume-fourth'});
    assert.notEqual((await f.store.employee(fourth.id)).taskArn,old.taskArn);
    assert.equal(f.launches.length,6);
  });

test('one repair visits the full retained roster and rolls each employee to the new task definition',
  {skip:!endpoint}, async t=>{
    const f=await fixture(t,false,{employeeLimit:100});
    await f.custom('Create');
    for(let n=0;n<14;n++) {
      const id='retained-'+n;
      await f.client.send(new PutCommand({TableName:f.tableName,Item:{pk:'DIRECTORY',sk:'AGENT#'+id,
        id,handle:id,desiredState:'active',generation:1}}));
    }
    await f.factory.handler(scheduled);
    assert.equal(f.launches.length,15);
    const oldWorkers=[...f.tasks.values()];
    f.launchConfig.taskDefinitionArn='fixture-family:2';
    assert.equal((await f.custom('Update',randomUUID(),{TaskDefinitionArn:f.launchConfig.taskDefinitionArn})).Status,'SUCCESS');
    assert.ok(oldWorkers.every(task=>task.desiredStatus==='STOPPED'));
    for(const task of oldWorkers) await f.stopped(task);
    assert.equal(f.launches.length,30);
    await f.factory.handler(scheduled);
    assert.equal(f.launches.length,30);
    const live=[...f.tasks.values()].filter(task=>task.lastStatus==='RUNNING');
    assert.equal(new Set(live.map(task=>task.group)).size,15);
    assert.ok(live.every(task=>task.taskDefinitionArn==='fixture-family:2'));
  });

test('only the owner commissions one fresh chief after retirement without adopting the archived identity', {skip:!endpoint},async t=>{
  const f=await fixture(t,true,{employeeLimit:3});
  const req={operation:'commission-ceo',requestId:'succession-a'};
  const put=Item=>f.client.send(new PutCommand({TableName:f.tableName,Item}));
  const del=(pk,sk)=>f.client.send(new DeleteCommand({TableName:f.tableName,Key:{pk,sk}}));
  const get=async(pk,sk)=>(await f.client.send(new GetCommand({TableName:f.tableName,Key:{pk,sk},ConsistentRead:true}))).Item;
  const retirement={pk:'FACTORY#CONTROL',sk:'WORKFORCE_RETIRED',stackId,planDigest:'a'.repeat(64),retiredAt:'2026-01-01T00:00:00Z'};
  const privateRecord={pk:'AGENT#ceo',sk:'NOTE#retired',text:'Private material from the former employee.'};
  await f.custom('Create',randomUUID(),{BootstrapCEO:'false'});
  assert.equal((await f.factory.manager({...req,callerId:'ceo'})).ok,false);
  assert.equal((await f.factory.owner(req)).code,'SUCCESSION_REQUIRES_EMPTY_RETIREMENT');
  await f.factory.owner({operation:'pause-company',requestId:'pause-original'});
  assert.equal((await f.factory.owner(req)).code,'SUCCESSION_REQUIRES_EMPTY_RETIREMENT');
  await put(retirement);await put(privateRecord);
  await put({pk:'FACTORY#CONTROL',sk:'RUN#unresolved',run:{stage:'launching'}});
  assert.equal((await f.factory.owner(req)).code,'SUCCESSION_REQUIRES_EMPTY_RETIREMENT');
  await del('FACTORY#CONTROL','RUN#unresolved');
  await put({pk:'DIRECTORY',sk:'AGENT#archived-person',id:'archived-person'});
  assert.equal((await f.factory.owner(req)).code,'SUCCESSION_REQUIRES_EMPTY_RETIREMENT');
  await del('DIRECTORY','AGENT#archived-person');
  const before=await f.state.company();
  const [first,other]=await Promise.all([f.factory.owner(req),f.factory.owner({...req,requestId:'succession-b'})]);
  assert.equal([first,other].filter(r=>r.ok).length,1);
  const winner=first.ok?req:{...req,requestId:'succession-b'};
  const chief=(first.ok?first:other).employee;
  assert.match(chief.id,/^e-[a-f0-9]{24}$/);assert.equal(chief.handle,chief.name.toLowerCase().replace(' ','-')+'-'+chief.id.slice(2,10));
  assert.match(chief.name,/^[A-Z][a-z]+ [A-Z][a-z]+$/);assert.equal(chief.role,'CEO');assert.equal(chief.isCeo,true);
  assert.equal((await f.store.ensureCEO()).id,chief.id);assert.equal(await f.store.ceoId(),chief.id);
  assert.equal(await f.store.employee('ceo'),null);assert.deepEqual(await get('AGENT#ceo','NOTE#retired'),privateRecord);
  assert.equal(await get('AGENT#'+chief.id,'NOTE#retired'),undefined);
  assert.equal((await f.store.listEmployees()).length,1);assert.equal(f.launches.length,1);
  assert.equal((await f.state.company()).epoch,before.epoch+1);
  assert.equal((await get('COMPANY#GATE','STATE')).running,true);
  assert.equal((await get('FACTORY#CONTROL','WORKFORCE_RETIRED')).commissionedEmployeeId,chief.id);
  assert.equal((await get('FACTORY#CONTROL','WORKFORCE_RETIRED')).retiredAt,retirement.retiredAt);
  const replay=await f.factory.owner(winner); assert.equal(replay.employee.id,chief.id);assert.equal(f.launches.length,1);
  const events=await makeDynamoRecords({tableName:f.tableName,client:f.client}).list('work-events');
  const elected=events.items.filter(item=>item.kind==='employee.commissioned');
  assert.equal(elected.length,1);assert.equal(elected[0].employeeId,chief.id);assert.equal(elected[0].actor,'owner');
  const run=await f.state.run(chief.id);
  const binding={callerId:chief.id,generation:1,taskArn:run.arn,capability:run.capability};
  const governed={operation:'company',requestId:'hire',command:{op:'employee.hire',input:{role:'Engineer',requestId:'first-engineer'}}};
  assert.equal((await f.factory.manager({...governed,...binding,callerId:'ceo'})).status,403);
  const firstHire=await f.factory.manager({...governed,...binding});
  assert.equal(firstHire.ok,true);assert.equal(firstHire.result.employee.managerId,chief.id);assert.equal(firstHire.result.employee.isCeo,false);
  const ownerHire=await f.factory.owner({...governed,requestId:'second-hire',command:{op:'employee.hire',input:{role:'Analyst',requestId:'first-analyst'}}});
  assert.equal(ownerHire.ok,true);assert.equal(ownerHire.result.employee.managerId,chief.id);assert.equal(f.launches.length,3);
  assert.equal((await f.factory.owner({operation:'fire',agentId:chief.id,requestId:'retire-chief'})).status,409);
  assert.equal((await f.store.employee(chief.id)).desiredState,'active');
  await f.factory.owner({operation:'pause-company',requestId:'pause-successor'});
  assert.equal((await f.factory.owner(winner)).suspended,true);assert.equal(f.launches.length,3);
  await put({...retirement,planDigest:'b'.repeat(64)});
  assert.equal((await f.factory.owner(winner)).code,'COMMISSION_RETIRED');
});

test('pause attempts every task despite an ECS error and retries suspended runs on the next sweep',
  {skip:!endpoint},async t=>{
    const f=await fixture(t,true,{employeeLimit:3});
    await f.custom('Create');
    const chief=await f.store.employee('ceo');
    for (const role of ['Engineer','Designer']) {
      const requestId=randomUUID();
      assert.equal((await f.factory.owner({operation:'company',requestId,
        command:{op:'employee.hire',input:{requestId,role}}})).ok,true);
    }
    f.flags.failStop=chief.taskArn;
    const result=await f.factory.owner({operation:'pause-company',requestId:'stop-all'});
    const ids=(await f.store.listEmployees()).map(e=>e.id).sort();
    assert.deepEqual(result,{ok:false,status:503,code:'COMPANY_STOPS_PENDING',suspended:true,unconfirmed:ids});
    assert.equal((await f.state.company()).suspended,true);
    const active=()=>[...f.tasks.values()].filter(task=>task.desiredStatus==='RUNNING').map(task=>task.taskArn);
    assert.equal(f.tasks.size,3);
    assert.deepEqual(active(),[chief.taskArn]);
    f.flags.failStop=null;
    await f.factory.handler(scheduled);
    assert.deepEqual(active(),[]);
    assert.equal(f.launches.length,3);
  });

test('absence and stale heartbeats require two checks, fence the old binding and await confirmed stop',
  {skip:!endpoint},async t=>{
    const f=await fixture(t,true);
    await f.custom('Create');
    const id='ceo', run=await f.state.run(id), task=f.tasks.get(run.arn);
    const binding={agentId:id,generation:run.generation,taskArn:run.arn};
    const heartbeat=async (summary,wake)=>f.store.recordPulse(binding,{summary,nextPulseAt:wake},(await f.state.company()).version);
    const sweep=async advance=>{
      f.clock.time+=advance;
      await f.factory.handler(scheduled);
      return f.state.run(id);
    };
    assert.equal((await sweep(60_000)).healthySince,undefined);
    assert.equal((await sweep(10*60_000)).overdueSince,f.clock.time);
    assert.equal(task.desiredStatus,'RUNNING');
    // A heartbeat racing the decision to fence must keep the process alive.
    const fence=f.state.fenceExpired;
    f.state.fenceExpired=async (...args)=>{
      assert.equal(await heartbeat('busy',f.clock.time+120_000),true);
      return fence(...args);
    };
    assert.equal((await sweep(120_000)).stage,'started');
    f.state.fenceExpired=fence;
    assert.equal((await sweep(1000)).healthySince,f.clock.time);
    assert.equal((await f.state.run(id)).overdueSince,undefined);
    // Long intentional sleeps must not trigger a replacement.
    assert.equal(await heartbeat('idle',f.clock.time+3_600_000),true);
    assert.equal((await sweep(3_600_000)).overdueSince,undefined);
    const stale=await sweep(7*60_000);
    assert.equal(stale.overdueSince,f.clock.time);
    assert.equal(stale.healthySince,undefined);
    assert.equal((await sweep(119_000)).stage,'started');
    f.flags.failStop=run.arn;
    await assert.rejects(sweep(1000),/retry for 1 employee/);
    const stopping=await f.state.run(id);
    assert.equal(stopping.stage,'stopping');
    assert.equal(stopping.capability,undefined);
    assert.equal((await f.store.employee(id)).taskArn,null);
    assert.equal(await heartbeat('busy',f.clock.time+120_000),false);
    assert.equal(f.launches.length,1);
    f.flags.failStop=null;
    await sweep(120_000);
    assert.equal(task.desiredStatus,'STOPPED');
    assert.equal(f.launches.length,1);
    await f.stopped(task);
    assert.equal((await f.state.run(id)).stage,'backoff');
    assert.equal(f.launches.length,1);
    const fresh=await sweep(16_000);
    assert.equal(f.launches.length,2);
    assert.notEqual(fresh.arn,run.arn);
    // A pulse retained under the same employee generation belongs to the old task.
    assert.equal((await sweep(60_000)).healthySince,undefined);
    assert.equal(await f.store.recordPulse({...binding,taskArn:fresh.arn},
      {summary:'busy',nextPulseAt:f.clock.time+120_000},(await f.state.company()).version),true);
    assert.equal((await sweep(1000)).healthySince,f.clock.time);
    assert.equal(f.launches.length,2);
  });

test('one missing result, failed checks and renewed visibility preserve the same active launch',
  {skip:!endpoint}, async t=>{
    const f=await fixture(t);
    await f.custom('Create');
    const initial=await f.state.run('ceo'), task=f.tasks.get(initial.arn);
    const sweep=async advance=>{
      f.clock.time+=advance;
      await f.factory.handler(scheduled);
      return f.state.run('ceo');
    };
    assert.ok((await sweep(660_000)).overdueSince);
    for (const error of ['failDescribe','partial']) {
      f.flags[error]=true;
      await assert.rejects(sweep(120_000),/retry for 1 employee/);
      f.flags[error]=false;
      assert.equal((await f.state.run('ceo')).absentSince,undefined);
    }
    f.flags.hidden=initial.arn;
    const missing=await sweep(300_000);
    assert.equal(missing.absentSince,f.clock.time);
    assert.equal(missing.arn,initial.arn);
    assert.equal(missing.token,initial.token);
    assert.equal(missing.capability,initial.capability);
    assert.equal(missing.generation,initial.generation);
    assert.equal((await f.store.employee('ceo')).taskArn,initial.arn);
    f.flags.hidden=null;
    assert.equal((await sweep(300_000)).absentSince,undefined);
    assert.equal(task.desiredStatus,'RUNNING');
    f.flags.hidden=initial.arn;
    await sweep(1);
    await sweep(119_999);
    assert.equal(f.flags.lookup,undefined);
    f.flags.failLookup=true;
    await assert.rejects(sweep(1),/retry for 1 employee/);
    assert.equal((await f.state.run('ceo')).arn,initial.arn);
    f.flags.failLookup=false;
    assert.equal((await sweep(1)).absentSince,undefined);
    assert.equal(f.flags.lookup,initial.token);
    assert.equal((await f.store.employee('ceo')).taskArn,initial.arn);
    assert.equal(f.launches.length,1);
  });

test('a matching heartbeat clears an absence and a racing heartbeat defeats a missing-task fence',
  {skip:!endpoint},async t=>{
    const f=await fixture(t);
    await f.custom('Create');
    const run=await f.state.run('ceo');
    const heartbeat=async()=>f.store.recordPulse({agentId:'ceo',generation:run.generation,taskArn:run.arn},
      {summary:'busy',nextPulseAt:f.clock.time+30_000},(await f.state.company()).version);
    f.tasks.delete(run.arn);
    await f.factory.repair();
    f.clock.time+=120_000;
    assert.equal(await heartbeat(),true);
    await f.factory.repair();
    assert.equal((await f.state.run('ceo')).absentSince,undefined);
    f.clock.time+=600_000;
    await f.factory.repair();
    assert.equal((await f.state.run('ceo')).absentSince,f.clock.time);
    const fence=f.state.fenceMissing;
    let raced=false;
    f.state.fenceMissing=async(...args)=>{
      assert.equal(await heartbeat(),true);
      raced=true;
      return fence(...args);
    };
    f.clock.time+=120_000;
    await f.factory.repair();
    assert.equal(raced,true);
    await f.factory.repair();
    assert.equal((await f.state.run('ceo')).absentSince,undefined);
    assert.equal((await f.store.employee('ceo')).taskArn,run.arn);
    assert.equal((await f.state.lostPage()).items.length,0);
    assert.equal(f.launches.length,1);
  });

test('confirmed loss fences the old binding before one replacement and stops a returning worker',
  {skip:!endpoint},async t=>{
    const f=await fixture(t,true);
    await f.custom('Create');
    const run=await f.state.run('ceo'), task=f.tasks.get(run.arn);
    const binding={agentId:'ceo',generation:run.generation,taskArn:run.arn};
    const version=(await f.state.company()).version;
    // A fresh heartbeat from a superseded generation cannot rescue this launch.
    await f.client.send(new PutCommand({TableName:f.tableName,Item:{pk:'AGENT#ceo',sk:'PULSE',
      taskArn:run.arn,generation:run.generation-1,at:f.clock.time,summary:'busy'}}));
    f.tasks.delete(run.arn);
    await f.factory.repair();
    f.clock.time+=120_000;
    await f.factory.repair();
    const backoff=await f.state.run('ceo');
    assert.equal(backoff.stage,'backoff');
    assert.equal(backoff.capability,undefined);
    assert.equal((await f.store.employee('ceo')).taskArn,null);
    assert.equal(await f.store.bindEmployeeTask({...binding,lease:'superseded'}),false);
    assert.equal(await f.store.recordPulse(binding,{nextPulseAt:f.clock.time+30_000},version),false);
    const lost=await f.state.lost(run.arn);
    assert.equal(lost.generation,run.generation);
    assert.equal(lost.token,run.token);
    assert.equal(lost.capability,undefined);
    assert.equal(f.launches.length,1);
    f.clock.time=backoff.retryAt;
    await Promise.all([f.factory.repair(),f.factory.repair()]);
    const fresh=await f.state.run('ceo');
    assert.equal(f.launches.length,2);
    assert.notEqual(fresh.arn,run.arn);
    assert.notEqual(fresh.capability,run.capability);
    assert.equal((await f.factory.manager({operation:'company',requestId:'stale',callerId:'ceo',generation:run.generation,
      taskArn:run.arn,capability:run.capability,command:{op:'directory.self'}})).code,'MANAGER_DENIED');
    f.tasks.set(run.arn,task);
    await f.factory.repair();
    assert.equal(task.desiredStatus,'STOPPED');
    assert.equal(f.tasks.get(fresh.arn).desiredStatus,'RUNNING');
    await f.stopped(task);
    assert.equal(await f.state.lost(run.arn),null);
    assert.equal((await f.store.employee('ceo')).taskArn,fresh.arn);
    assert.equal(f.launches.length,2);
  });

test('pause retains a missing launch, reports it until stopped and drains a late reappearance',
  {skip:!endpoint},async t=>{
    const f=await fixture(t,true);
    await f.custom('Create');
    const run=await f.state.run('ceo'), task=f.tasks.get(run.arn);
    const pause=()=>f.factory.owner({operation:'pause-company',requestId:'pause'});
    const health=async()=>{
      const overview=await f.factory.owner({operation:'company',requestId:randomUUID(),command:{op:'company.overview'}});
      return overview.result.agents.find(a=>a.id==='ceo').health.compute;
    };
    f.tasks.delete(run.arn);
    assert.deepEqual((await pause()).unconfirmed,['ceo']);
    assert.equal((await f.state.run('ceo')).arn,run.arn);
    assert.equal(await health(),'stop_pending');
    f.tasks.set(run.arn,task);
    f.clock.time+=120_000;
    assert.equal((await pause()).code,'COMPANY_STOPS_PENDING');
    assert.equal(task.desiredStatus,'STOPPED');
    assert.equal((await f.state.run('ceo')).absentSince,undefined);
    f.tasks.delete(run.arn);
    assert.deepEqual((await pause()).unconfirmed,['ceo']);
    f.clock.time+=120_000;
    assert.equal((await pause()).ok,true);
    assert.equal((await f.store.employee('ceo')).taskArn,null);
    assert.equal(await health(),'suspended');
    task.desiredStatus='RUNNING';
    f.tasks.set(run.arn,task);
    assert.deepEqual((await pause()).unconfirmed,['ceo']);
    assert.equal(task.desiredStatus,'STOPPED');
    assert.equal(await health(),'stop_pending');
    assert.equal((await pause()).code,'COMPANY_STOPS_PENDING');
    await f.stopped(task);
    assert.equal((await pause()).ok,true);
    assert.equal(await health(),'suspended');
    assert.equal(f.launches.length,1);
  });

test('pause inventory overrides a direct absence and ownership expires after a day of confirmed absence',
  {skip:!endpoint},async t=>{
    const f=await fixture(t,true);
    await f.custom('Create');
    const {result:{employee}}=await f.factory.owner({operation:'company',requestId:'hire',
      command:{op:'employee.hire',input:{requestId:'engineer',role:'Engineer'}}});
    const initial=await f.state.run('ceo');
    const engineer=f.tasks.get((await f.state.run(employee.id)).arn);
    const pause=()=>f.factory.owner({operation:'pause-company',requestId:'pause'});
    // The single-task response is missing, while both tasks appear in inventory.
    f.flags.hidden=initial.arn;
    assert.equal((await pause()).code,'COMPANY_STOPS_PENDING');
    assert.equal(f.tasks.get(initial.arn).desiredStatus,'STOPPED');
    assert.equal((await f.state.run('ceo')).absentSince,undefined);
    await f.stopped(engineer);
    f.tasks.delete(initial.arn);
    f.clock.time+=120_000;
    assert.deepEqual((await pause()).unconfirmed,['ceo']);
    f.clock.time+=120_000;
    assert.equal((await pause()).ok,true);
    assert.ok(await f.state.lost(initial.arn));
    f.clock.time+=24*60*60_000;
    await f.factory.repair();
    assert.deepEqual((await f.state.lostPage()).items,[]);
    assert.equal(f.launches.length,2);
  });

test('a pause never replays an ambiguous launch and still stops a task which appears by token',
  {skip:!endpoint},async t=>{
    const f=await fixture(t);
    await f.custom('Create');
    await f.stopped(f.tasks.get((await f.state.run('ceo')).arn));
    f.clock.time+=120_000;
    f.flags.loseLaunch=true;
    await f.factory.repair();
    const initial=await f.state.run('ceo'), task=[...f.tasks.values()].find(t=>t.startedBy===initial.token);
    assert.equal(initial.arn,undefined);
    f.tasks.delete(task.taskArn);
    const pause=()=>f.factory.owner({operation:'pause-company',requestId:'pause'});
    assert.deepEqual((await pause()).unconfirmed,['ceo']);
    assert.deepEqual([...await f.state.loadStopPending()],['ceo']);
    f.clock.time+=120_000;
    assert.equal((await pause()).ok,true);
    assert.deepEqual([...await f.state.loadStopPending()],[]);
    f.tasks.set(task.taskArn,task);
    f.flags.hidden=task.taskArn; // ListTasks sees the token before DescribeTasks sees the task.
    assert.deepEqual((await pause()).unconfirmed,['ceo']);
    assert.equal(task.desiredStatus,'STOPPED');
    await f.stopped(task);
    assert.equal((await pause()).ok,true);
    assert.deepEqual((await f.state.lostPage()).items,[]);
    assert.equal(f.launches.length,2);
  });

test('owner portal fences stale requests and waits for shutdown before resuming the workforce',{skip:!endpoint},async t=>{
  const f=await fixture(t,true);
  assert.equal((await f.custom('Create')).Status,'SUCCESS');
  const owner=(op,input={})=>f.factory.owner({operation:'company',command:{op,input},requestId:randomUUID()});
  const snapshot=async()=>(await owner('directory')).result.operations;
  const before=await snapshot(),task=f.tasks.get((await f.state.run('ceo')).arn);
  assert.equal(before.enabled,true);
  const control=(suspended,expectedVersion,requestId)=>owner('operations.control',{suspended,expectedVersion,requestId});
  assert.equal((await control(true,before.version,'portal-hold')).result.suspended,true);
  assert.equal(task.desiredStatus,'STOPPED');
  const held=await snapshot();
  assert.equal(held.available,0);
  assert.equal(held.suspended,true);
  assert.equal((await control(false,held.version,'too-early')).status,409);
  await f.stopped(task);
  assert.equal((await control(false,before.version,'stale-resume')).status,409);
  assert.ok((await snapshot()).suspended);
  assert.equal((await control(false,held.version,'resume')).result.suspended,false);
  assert.equal((await snapshot()).suspended,false);
  assert.equal(f.launches.length,2);
});
