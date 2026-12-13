import assert from 'node:assert/strict';
import test from 'node:test';
import { createEmployeeFactory } from '../src/factory.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

const scheduled = { source: 'aws.events', 'detail-type': 'Scheduled Event' };

function fixture(t, { count = 2, describe, publish } = {}) {
  process.env.PEROTTINO_TELEMETRY = 'logs';
  process.env.PEROTTINO_SERVICE = 'factory';
  const logs = [], original = process.stdout.write;
  t.mock.method(process.stdout, 'write', function (line, ...args) {
    if (typeof line !== 'string' || !line.startsWith('{"operation":')) return original.call(this, line, ...args);
    logs.push(JSON.parse(line));
    return true;
  });
  const records = makeSqliteRecords({ filename: ':memory:' });
  t.after(() => records.close());
  const ids = Array.from({ length: count }, (_, i) => i ? 'e-' + String(i).padStart(24, '0') : 'ceo');
  const company = { enabled: true, epoch: 1, deployment: { revision: 'current' } };
  const checked = [], unlocked = [], cursors = [];
  const state = {
    company: async () => ({ ...company }),
    lock: async id => ({ lease: 'test', run: { generation: 1, revision: 'current', epoch: 1,
      stage: 'started', arn: id, healthySince: 1 } }),
    unlock: async id => { unlocked.push(id); },
    advance: async (_, cursor) => { cursors.push(cursor); company.cursor = cursor; },
  };
  const store = {
    employee: async id => ({ id, generation: 1, taskArn: id, taskGeneration: 1, desiredState: 'active' }),
    employeePage: async ({ cursor, limit }) => {
      const remaining = ids.filter(id => !cursor || 'AGENT#' + id > cursor);
      const employees = remaining.slice(0, limit).map(id => ({ id }));
      return { employees, cursor: remaining.length > limit ? 'AGENT#' + employees.at(-1).id : undefined };
    },
  };
  const ecs = { async send(command) {
    assert.equal(command.constructor.name, 'DescribeTasksCommand');
    const [id] = command.input.tasks;
    checked.push(id);
    await describe?.(id);
    return { tasks: [{ taskArn:id,lastStatus: 'RUNNING', desiredStatus: 'RUNNING' }] };
  } };
  const factory = createEmployeeFactory({ store, state, ecs, config: { clusterArn: 'test' },
    recordsFor: () => records, adapters: { blobs: { publish } } });
  return { factory, records, ids, checked, unlocked, cursors, logs };
}

test('a failed ECS check preserves the launch and allows later pages to reconcile before retry', async t => {
  let failing = true;
  const f = fixture(t, { count: 14, describe(id) {
    if (id === 'ceo' && failing) throw Object.assign(new Error('private task details'), { $metadata: { httpStatusCode: 503 } });
  } });
  await assert.rejects(f.factory.handler(scheduled), /retry for 1 employee/);
  assert.deepEqual(f.checked, f.ids);
  assert.deepEqual(f.unlocked, f.ids);
  assert.deepEqual(f.cursors, ['AGENT#' + f.ids[11], undefined]);
  assert.ok(f.logs.some(row => row.operation === 'factory.reconcile' && row.agentId === 'ceo' &&
    row.Failures === 1 && row.httpStatus === 503));
  assert.doesNotMatch(JSON.stringify(f.logs), /private task details/);
  failing = false;
  await f.factory.handler(scheduled);
  assert.deepEqual(f.checked, [...f.ids, ...f.ids]);
});

test('a slow failed attempt advances the time-limited sweep and is retried after wraparound', async t => {
  let time = 100;
  t.mock.method(Date, 'now', () => time);
  const f = fixture(t, { describe(id) {
    if (id === 'ceo' && time === 100) { time += 20; throw new Error('slow lookup'); }
  } });
  await assert.rejects(f.factory.repair({ budgetMs: 10 }), /retry for 1 employee/);
  assert.deepEqual(f.cursors, ['AGENT#ceo']);
  await f.factory.handler(scheduled);
  assert.deepEqual(f.checked, f.ids);
  await f.factory.handler(scheduled);
  assert.deepEqual(f.checked, [...f.ids, ...f.ids]);
});

test('failed S3 projections leave employees running and do not starve later files', async t => {
  const published = [];
  let failing = true;
  const f = fixture(t, { publish(row) {
    if (failing && row.path !== 'file-13') throw new Error('private file details');
    published.push(row.path);
    return true;
  } });
  const paths = Array.from({ length: 13 }, (_, i) => 'file-' + String(i + 1).padStart(2, '0'));
  await f.records.transact(paths.flatMap(path => [
    { pk: 'file-index', sk: path, expect: null, value: { path, revision: 1 } },
    { pk: 'file-publish', sk: path, expect: null, value: { revision: 1 } },
  ]));
  await f.factory.handler(scheduled);
  assert.deepEqual(f.checked, f.ids);
  assert.equal((await f.records.list('file-publish')).items.length, 13);
  assert.ok(f.logs.some(row => row.operation === 'factory.reconcile' && row.reason === 'store' && row.Failures === 1));
  assert.doesNotMatch(JSON.stringify(f.logs), /private file details/);
  await f.factory.handler(scheduled);
  assert.deepEqual(published, ['file-13']);
  failing = false;
  await f.factory.handler(scheduled);
  assert.deepEqual(published.sort(), paths);
  assert.deepEqual((await f.records.list('file-publish')).items, []);
});

test('heartbeat display uses task identity, cadence, announced sleep, startup and suspension', async()=>{
  const {pulseStatus,currentPulse}=await import('../src/employee-pulse.mjs');
  const profile={generation:2,taskArn:'task/2',taskBoundAt:1000,desiredState:'active'};
  const pulse={generation:2,taskArn:'task/2',at:2000,nextPulseAt:32_000,summary:'busy'};
  assert.equal(currentPulse(profile,pulse),true);
  assert.equal(currentPulse(profile,{...pulse,generation:1}),false);
  assert.equal(currentPulse(profile,{...pulse,taskArn:'task/other'}),false);
  assert.equal(pulseStatus(profile,null,600_000),'starting');
  assert.equal(pulseStatus(profile,null,602_000),'overdue');
  assert.equal(pulseStatus(profile,pulse,121_000),'busy');
  assert.equal(pulseStatus(profile,pulse,483_000),'overdue');
  assert.equal(pulseStatus(profile,{...pulse,summary:'idle',nextPulseAt:3_600_000},600_000),'sleeping');
  assert.equal(pulseStatus(profile,{...pulse,nextPulseAt:Number.MAX_SAFE_INTEGER},4_000_000),'overdue');
  assert.equal(pulseStatus({...profile,desiredState:'paused'},pulse,130_000),'inactive');
  assert.equal(pulseStatus({...profile,desiredState:'fired'},pulse,130_000),'inactive');
  const local={generation:1,desiredState:'active'};
  assert.equal(pulseStatus(local,{generation:1,at:1,summary:'idle'},10_000),'idle');
});

test('the independent inventory drain continues across lookup errors, task failures and multiple pages',async()=>{
  const company={enabled:true,suspended:true};
  const tasks=['a','b','c','d','outside'].map(id=>({taskArn:'task/'+id,group:'employee-'+id,
    lastStatus:'RUNNING',desiredStatus:'RUNNING',taskDefinitionArn:'worker:1'}));
  const stops=[];
  const state={
    suspend:async()=>company,company:async()=>company,
    runPage:async()=>{throw new Error('unavailable directory partition');},
    run:async id=>{
      if (id==='a') throw new Error('temporary lookup failure');
      if (id==='outside') return undefined;
      return {arn:'task/'+id};
    },
  };
  const ecs={send:async command=>{
    const {nextToken,task,tasks:arns}=command.input;
    switch(command.constructor.name) {
      case 'ListTasksCommand':
        return {taskArns:(nextToken ? tasks.slice(3) : tasks.slice(0,3)).map(t=>t.taskArn),
          nextToken:nextToken ? undefined : 'page-2'};
      case 'DescribeTasksCommand': return {tasks:tasks.filter(t=>arns.includes(t.taskArn))};
      case 'StopTaskCommand':
        stops.push(task);
        if (task==='task/b') throw new Error('temporary stop failure');
        return {};
      default:assert.fail(command.constructor.name);
    }
  }};
  const factory=createEmployeeFactory({state,store:{},ecs,config:{clusterArn:'test',taskDefinitionArn:'worker:2'}});
  const result=await factory.owner({operation:'pause-company',requestId:'pause'});
  assert.equal(result.status,503);
  assert.equal(result.suspended,true);
  assert.deepEqual(result.unconfirmed,['a','b','c','d']);
  assert.deepEqual(stops.sort(),['task/b','task/c','task/d']);
});

test('a stalled task missing from ECS must stay absent across two sweeps before replacement',async()=>{
  let time=1_000_000;
  let run={generation:1,revision:'release',epoch:2,startedAt:1,stage:'stopping',arn:'old',overdueSince:700_000};
  const company={enabled:true,suspended:false,epoch:2,deployment:{revision:'release'}};
  const state={
    company:async()=>company,lock:async()=>({lease:'test',run}),
    save:async(_,lease,value)=>{run=value;},unlock:async()=>{},advance:async()=>{},
    fenceMissing:async(_,lease,prior,profile,pulse,next)=>{run=next;return true;},
  };
  const employee={id:'employee',desiredState:'active',generation:1};
  const store={employee:async()=>employee,employeePage:async()=>({employees:[employee]}),recordPlacementStatus:async()=>true};
  const ecs={send:async command=>{
    if(command.constructor.name==='ListTasksCommand') return {taskArns:[]};
    assert.equal(command.constructor.name,'DescribeTasksCommand');
    return {failures:[{reason:'MISSING',arn:'old'}]};
  }};
  const factory=createEmployeeFactory({state,store,ecs,now:()=>time,config:{clusterArn:'test'}});
  await factory.handler(scheduled);
  assert.equal(run.absentSince,time);
  time+=119_000;
  await factory.handler(scheduled);
  assert.equal(run.stage,'stopping');
  time+=1000;
  await factory.handler(scheduled);
  assert.equal(run.stage,'backoff');
  assert.equal(run.arn,undefined);
  assert.ok(run.retryAt>time);
});

for(const unseen of [true,false]) test('a pause reports an unresolved '+(unseen?'missing':'unverified')+' task without stopping an unknown worker',async()=>{
  const company={enabled:true,suspended:true};
  const state={suspend:async()=>company,company:async()=>company,runPage:async()=>({ids:[]}),run:async()=>null};
  const ecs={send:async cmd=>{
    if(cmd.constructor.name==='ListTasksCommand')return {taskArns:['unknown']};
    assert.equal(cmd.constructor.name,'DescribeTasksCommand');
    return unseen ? {failures:[{arn:'unknown',reason:'MISSING'}]} : {tasks:[{
      taskArn:'unknown',lastStatus:'RUNNING',group:'employee-unknown',taskDefinitionArn:'worker:1'}]};
  }};
  const factory=createEmployeeFactory({state,store:{},ecs,config:{clusterArn:'test',taskDefinitionArn:'worker:2'}});
  const result=await factory.owner({operation:'pause-company',requestId:'pause'});
  assert.equal(result.suspended,true);
  assert.equal(result.code,'COMPANY_STOPS_PENDING');
  assert.deepEqual(result.unconfirmed,[]);
});

test('a transient ECS miss while a running employee is overdue keeps the binding and resets both checks',async()=>{
  let time=1_000_000;
  let run={generation:1,revision:'release',epoch:2,startedAt:1,stage:'started',arn:'old',token:'launch'};
  const company={enabled:true,suspended:false,epoch:2,deployment:{revision:'release'}};
  const state={company:async()=>company,lock:async()=>({lease:'test',run}),
    save:async(_,lease,value)=>{run=value;},unlock:async()=>{},advance:async()=>{}};
  const employee={id:'employee',desiredState:'active',generation:1,taskGeneration:1,taskArn:'old',taskBoundAt:1};
  const store={employee:async()=>employee,employeePage:async()=>({employees:[employee]})};
  let reads=0;
  const ecs={send:async cmd=>{
    assert.equal(cmd.constructor.name,'DescribeTasksCommand');
    return ++reads===2 ? {failures:[{arn:'old',reason:'MISSING'}]} :
      {tasks:[{taskArn:'old',lastStatus:'RUNNING',desiredStatus:'RUNNING'}]};
  }};
  const factory=createEmployeeFactory({state,store,ecs,now:()=>time,config:{clusterArn:'test'}});
  await factory.repair();
  assert.equal(run.overdueSince,time);
  time+=300_000;
  await factory.repair();
  assert.equal(run.absentSince,time);
  assert.equal(run.token,'launch');
  assert.equal(run.arn,employee.taskArn);
  time+=300_000;
  await factory.repair();
  assert.equal(run.absentSince,undefined);
  assert.equal(run.overdueSince,time);
  assert.equal(run.stage,'started');
  assert.equal(reads,3);
});
