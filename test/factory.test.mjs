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
  const stateClient = {async send(command) {
    try {return await client.send(command);}
    catch (error) {
      if(flags.omitSeatReasons && command.input.TransactItems?.some(item=>item.Update?.Key?.sk==='SEATS')) delete error.CancellationReasons;
      throw error;
    }
  }};
  const state = createFactoryState({ tableName,client:stateClient }), store = createCloudStore({ tableName,client,now });
  const ecs = { async send(command) {
    const p = command.input;
    assert.equal(p.cluster, config.clusterArn);
    switch (command.constructor.name) {
      case 'RunTaskCommand': {
        launches.push(p);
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
        tasks.get(p.task).desiredStatus='STOPPED'; return {};
      case 'DescribeTasksCommand':
        return { tasks:p.tasks.map(arn=>tasks.get(arn)).filter(Boolean) };
      case 'ListTasksCommand':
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
    return factory.handler({ source:'aws.ecs',detail:{ clusterArn:config.clusterArn,group:task.group,taskArn:task.taskArn,lastStatus:'STOPPED' } });
  };
  return { clock, flags, state, store, tasks, launches, launchConfig, factory, custom, stopped, client, tableName };
}

test('ambiguous ECS placement reuses identical input; repeated definite failures stop consuming launches',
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
    assert.equal((await f.state.run('ceo')).stage,'blocked');
    const attempts=f.launches.length;
    f.clock.time+=3_600_000;
    await f.factory.handler(scheduled);
    assert.equal(f.launches.length,attempts);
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

test('a fired employee retains its compute seat until its exact ECS task stops',
  {skip:!endpoint},async t=>{
    const f=await fixture(t);
    assert.equal((await f.custom('Create')).Status,'SUCCESS');
    assert.equal((await f.state.company()).residentLimit,config.employeeLimit);
    // Upgrades can read company records created before residentLimit existed.
    await f.client.send(new UpdateCommand({TableName:f.tableName,Key:{pk:'FACTORY#CONTROL',sk:'COMPANY'},UpdateExpression:'REMOVE residentLimit'}));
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
    assert.equal((await f.store.employee(second.employee.id)).taskArn,null);
    assert.equal(f.launches.length,2);
    await f.stopped(first);
    await f.factory.handler(scheduled);
    assert.ok((await f.store.employee(second.employee.id)).taskArn);
    assert.equal(f.launches.length,3);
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

test('bound IC can consume and submit work through the broker and has no administrative authority',{skip:!endpoint},async t=>{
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
  const goal = await owner('goal.create',{accountableId:'ceo',outcome:'Compute the sample',successCriteria:'Show sum',requestId:'sample'});
  const task = await owner('task.create',{goalId:goal.result.goal.id,assigneeId:employee.id,title:'Add 2 and 3',acceptance:'Show operands and sum',requestId:'sum'});
  const taskId = task.result.task.id;
  assert.equal((await invoke('worker.poll',{workerId:'resident-fixture'})).result.readyTasks[0].id,taskId);
  const {claimToken} = (await invoke('task.claim',{taskId,requestId:'claim'})).result;
  assert.ok(claimToken);
  assert.equal((await invoke('task.submit',{taskId,claimToken,evidence:['2+3=5'],requestId:'submit'})).result.task.status,'submitted');
  assert.equal((await invoke('worker.heartbeat',{nextPulseAt:Date.now()+10000,summary:'worked'})).result.active,true);
  assert.match((await owner('company.overview')).result.agents.find(a=>a.id===employee.id).lastPulseAt,/Z$/);
  assert.equal((await owner('employee.pause',{agentId:employee.id,requestId:'pause-employee'})).ok,true);
  assert.equal((await invoke('directory.self')).code,'MANAGER_DENIED');
});

test('a 100-person roster defers excess Fargate residents and preserves their work until a confirmed stop',
  {skip:!endpoint}, async t=>{
    const f=await fixture(t,true,{employeeLimit:100,residentLimit:3});
    assert.equal((await f.custom('Create')).Status,'SUCCESS');
    const owner=async (op,input={})=>{
      const response=await f.factory.owner({operation:'company',requestId:randomUUID(),command:{op,input}});
      assert.equal(response.ok,true,op+' '+JSON.stringify(response));
      return response.result;
    };
    const hire=async key=>(await owner('employee.hire',{role:'Engineer',requestId:key})).employee;
    await hire('initial-engineer');
    const competitors=await Promise.all([hire('competing-a'),hire('competing-b')]);
    const roster=(await owner('directory')).agents;
    assert.equal(roster.length,4);
    assert.equal(f.launches.length,3);
    const waiter=roster.find(person=>person.runtimeStatus==='Waiting for a Fargate task');
    assert.ok(competitors.some(person=>person.id===waiter.id));
    assert.equal((await f.store.employee(waiter.id)).taskArn,null);
    assert.equal(await f.state.run(waiter.id),undefined);
    assert.deepEqual(await f.state.waiters(12),[{id:waiter.id,generation:1}]);
    assert.equal((await f.state.company()).residentLimit,3);

    await assert.rejects(f.state.configure({stackId,requestId:randomUUID(),enabled:true,employeeLimit:100,residentLimit:2}),
      /Release occupied Fargate slots/);
    assert.equal((await f.state.company()).residentLimit,3);
    const {conversation}=await owner('conversations.dm',{peerId:waiter.id});
    const {message}=await owner('messages.post',{conversationId:conversation.id,text:'Check this when a seat opens.',requestId:'held-dm'});
    for(let i=0;i<2;i++)await f.factory.handler(scheduled);
    assert.equal(f.launches.length,3);
    const denied=await f.factory.manager({operation:'company',callerId:waiter.id,generation:1,taskArn:'unbound',
      capability:'unbound',requestId:randomUUID(),command:{op:'settings.effective',input:{}}});
    assert.equal(denied.code,'MANAGER_DENIED');
    assert.equal((await owner('governance.get',{employeeId:waiter.id})).grant,null);

    const incumbent=roster.find(person=>person.id!=='ceo'&&person.id!==waiter.id);
    const oldTask=f.tasks.get((await f.store.employee(incumbent.id)).taskArn);
    await owner('employee.pause',{agentId:incumbent.id,requestId:'free-one-slot'});
    await f.factory.handler(scheduled);
    assert.equal(f.launches.length,3,'A stop request alone cannot release a seat.');
    await f.stopped(oldTask);
    assert.equal(f.launches.length,4,'The released seat admits a waiter directly from the STOPPED event.');
    const run=await f.state.run(waiter.id), newEmployee=await f.store.employee(waiter.id);
    assert.ok(run.arn);
    assert.equal(newEmployee.taskArn,run.arn);
    await f.factory.handler(scheduled);
    assert.equal(f.launches.length,4);
    assert.deepEqual(await f.state.waiters(12),[]);
    assert.equal(f.launches.filter(p=>p.group==='employee-'+waiter.id).length,1);
    const work=await f.factory.manager({operation:'company',callerId:waiter.id,generation:newEmployee.generation,
      taskArn:run.arn,capability:run.capability,requestId:randomUUID(),command:{op:'worker.poll',input:{workerId:run.arn}}});
    assert.equal(work.result.inbox.message.id,message.id);
    f.flags.omitSeatReasons=true;
    const next=await hire('fifth-person');
    assert.equal((await f.store.employee(next.id)).taskArn,null);
    assert.equal((await owner('directory')).agents.length,5);
    assert.equal((await f.store.employee(incumbent.id)).desiredState,'paused');
    assert.deepEqual(await f.state.waiters(12),[{id:next.id,generation:1}]);
    await owner('employee.pause',{agentId:waiter.id,requestId:'free-another-seat'});
    await f.stopped(f.tasks.get(run.arn));
    assert.ok((await f.store.employee(next.id)).taskArn);
    assert.deepEqual(await f.state.waiters(12),[]);
    const last=await hire('queued-and-paused');
    await owner('employee.pause',{agentId:last.id,requestId:'pause-waiter'});
    assert.deepEqual(await f.state.waiters(12),[]);
    assert.equal(f.launches.length,5);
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
  await put({pk:'FACTORY#CONTROL',sk:'SEATS',occupied:1});
  assert.equal((await f.factory.owner(req)).code,'SUCCESSION_REQUIRES_EMPTY_RETIREMENT');
  await del('FACTORY#CONTROL','SEATS');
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
  await f.factory.owner({operation:'pause-company',requestId:'pause-successor'});
  assert.equal((await f.factory.owner(winner)).suspended,true);assert.equal(f.launches.length,3);
  await put({...retirement,planDigest:'b'.repeat(64)});
  assert.equal((await f.factory.owner(winner)).code,'COMMISSION_RETIRED');
});
