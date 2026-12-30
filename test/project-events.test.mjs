import assert from 'node:assert/strict';
import test from 'node:test';
import { projectEventStatements, projectEventRuntimeStatements } from '../infra/project-events.mjs';

const account = '111111111111', region = 'us-east-1', scope = '11111111-1111-4111-8111-111111111111-dev';
const prefix = 'factory-' + scope + '-r-work-';
const tags = { 'factory:s': scope, 'perottino:assessment': scope, 'perottino:purpose': 'project-workload' };
const options = { account, region, scope, prefix, tags };
const worker = projectEventStatements(options);
const runtime = projectEventRuntimeStatements(options);
const arn = (service, name) => 'arn:aws:' + service + ':' + region + ':' + account + ':' + name;
const bus = arn('events', 'event-bus/' + prefix + 'bus');
const rule = arn('events', 'rule/' + prefix + 'bus/' + prefix + 'orders');
const tagContext = kind => Object.fromEntries(Object.entries(tags).map(([k, v]) => ['aws:' + kind + 'Tag/' + k, v]));
const request = tagContext('Request'), owned = tagContext('Resource');

function matches(pattern, value) {
  return new RegExp('^' + pattern.split('*').map(RegExp.escape).join('.*') + '$').test(value);
}
function allowed(statements, action, resource, context) {
  const applicable = statements.filter(s => [s.Action].flat().some(a => matches(a, action)) &&
    [s.Resource].flat().some(r => matches(r, resource)) &&
    Object.entries(s.Condition ?? {}).every(([op, checks]) => Object.entries(checks).every(([key, expected]) => {
      const actual = context[key];
      if (op === 'Null') return (actual === undefined || (Array.isArray(actual) && !actual.length)) === (expected === 'true');
      if (op === 'StringEqualsIfExists' && actual === undefined) return true;
      if (op === 'ArnLike') return typeof actual === 'string' && matches(expected, actual);
      if (op === 'ForAllValues:ArnLike') return (actual ?? []).every(v => expected.some(p => matches(p, v)));
      assert.ok(['StringEquals', 'StringEqualsIfExists'].includes(op));
      return expected === actual;
    })));
  return applicable.some(s => s.Effect === 'Allow') && !applicable.some(s => s.Effect === 'Deny');
}

test('custom buses and rules require both the project prefix and ownership tags', () => {
  assert.ok(worker.some(s => s.Effect === 'Allow' && s.Action === 'events:*'));
  for (const bad of [{ account: '*' }, { region: '*' }, { scope: '*' }, { prefix: 'other-*-' },
    { prefix: 'another-work-' }, { tags: {} }, { tags: { ...tags, extra: 'optional' } }]) {
    assert.throws(() => projectEventStatements({ ...options, ...bad }));
    assert.throws(() => projectEventRuntimeStatements({ ...options, ...bad }));
  }
  for (const [resource, create, remove] of [[bus, 'CreateEventBus', 'DeleteEventBus'], [rule, 'PutRule', 'DeleteRule']]) {
    assert.ok(allowed(worker, 'events:' + create, resource, request));
    assert.ok(allowed(worker, 'events:TagResource', resource, request));
    assert.ok(allowed(worker, 'events:' + remove, resource, owned));
    for (const key of Object.keys(tags)) {
      const missing = { ...request, ['aws:RequestTag/' + key]: undefined };
      const foreign = { ...owned, ['aws:ResourceTag/' + key]: 'other-project' };
      assert.ok(!allowed(worker, 'events:' + create, resource, missing));
      assert.ok(!allowed(worker, 'events:TagResource', resource, { ...request, ...foreign }));
      assert.ok(!allowed(worker, 'events:' + remove, resource, foreign));
    }
  }
  for (const name of [prefix + 'default-rule', 'unrelated/' + prefix + 'orders', prefix + 'bus/unrelated']) {
    assert.ok(!allowed(worker, 'events:PutRule', arn('events', 'rule/' + name), request));
  }
  for (const op of ['PutPermission', 'RemovePermission', 'UntagResource']) {
    assert.ok(!allowed(worker, 'events:' + op, bus, { ...owned, ...request }));
  }
  const connection = arn('events', 'connection/' + prefix + 'partner/generated');
  assert.ok(!allowed(worker, 'events:CreateConnection', connection, { ...owned, ...request }));
  // ListRules has no resource type. A bus ARN would simulate a false allow.
  for (const action of ['events:ListRules', 'events:ListEventBuses', 'lambda:ListEventSourceMappings']) {
    assert.ok(allowed(worker, action, '*', { 'aws:RequestedRegion': region }));
    assert.ok(!allowed(worker, action, '*', { 'aws:RequestedRegion': 'us-west-2' }));
    assert.ok(!allowed(runtime, action, '*', { 'aws:RequestedRegion': region }));
  }
  for (const op of ['DescribeRule', 'ListTargetsByRule']) {
    assert.ok(allowed(worker, 'events:' + op, rule, owned));
    assert.ok(!allowed(worker, 'events:' + op, rule.replace(prefix, 'foreign-'), owned));
  }
  assert.ok(!allowed(worker, 'events:DeleteRule', rule.replace(account, '222222222222'), owned));
  assert.ok(!allowed(worker, 'events:DeleteEventBus', bus.replace(region, 'eu-central-1'), owned));
  assert.ok(!allowed(worker, 'events:TagResource', bus, { ...owned, 'aws:RequestTag/factory:s': 'foreign' }));
});

test('existing rules can change without tag replacement and each target must be a local queue, topic or function', () => {
  assert.ok(allowed(worker, 'events:PutRule', rule, owned));
  assert.ok(!allowed(worker, 'events:PutRule', rule, {...owned, 'aws:RequestTag/factory:s':'foreign'}));
  assert.ok(allowed(worker, 'events:UpdateEventBus', bus, owned));
  assert.ok(!allowed(worker, 'events:UpdateEventBus', bus, request));
  const ok = targets => allowed(worker, 'events:PutTargets', rule, { ...owned, 'events:TargetArn': targets });
  const queue = arn('sqs', prefix + 'orders');
  assert.ok(ok([queue, arn('sns', prefix + 'notify'), arn('lambda','function:'+prefix+'api')]));
  assert.ok(!ok(undefined));
  assert.ok(!ok([]));
  for (const foreign of [arn('sqs', 'existing'), arn('sns', 'existing'), arn('lambda', 'function:owner-api'),
    queue.replace(account, '222222222222'), queue.replace(region, 'us-west-2'), bus]) {
    assert.ok(!ok([foreign]));
    assert.ok(!ok([queue, foreign]));
  }
  assert.ok(!allowed(worker, 'events:PutTargets', rule, { ...request, 'events:TargetArn': [queue] }));
});

test('worker mapping operations require a project function and ownership', () => {
  const mapping = arn('lambda','event-source-mapping:example');
  const fn = arn('lambda','function:'+prefix+'consumer');
  const context = { ...owned, 'aws:ResourceTag/perottino:integration':'sqs-lambda', 'lambda:FunctionArn':fn };
  assert.ok(allowed(worker,'lambda:ListTags',mapping,{...owned,'aws:ResourceTag/perottino:integration':'sqs-lambda'}));
  assert.ok(!allowed(worker,'lambda:ListTags',mapping,owned));
  for (const op of ['Get', 'Update', 'Delete']) {
    const check = (resource, context) => allowed(worker, 'lambda:' + op + 'EventSourceMapping', resource, context);
    assert.ok(check(mapping, context));
    assert.ok(!check(mapping.replace(region, 'us-west-2'), context));
    assert.ok(!check(mapping.replace(account, '222222222222'), context));
    for (const key of Object.keys(context)) {
      assert.ok(!check(mapping, { ...context, [key]: undefined }));
      assert.ok(!check(mapping, { ...context, [key]: 'foreign' }));
    }
  }
});

test('the worker creates mappings with a project function, regional scope and mandatory tags', () => {
  const policy=worker;
  const mapping=arn('lambda','event-source-mapping:*'), target=arn('lambda','function:'+prefix+'*');
  const find=action=>policy.find(s=>[s.Action].flat().includes('lambda:'+action));
  const create=find('CreateEventSourceMapping');
  assert.deepEqual(create.Condition,{StringEquals:{...request,'aws:RequestedRegion':region,
    'aws:RequestTag/perottino:integration':'sqs-lambda'},ArnLike:{'lambda:FunctionArn':target}});
  assert.equal(create.Resource,'*');
  assert.equal(find('TagResource').Resource,mapping);
  const integration={...owned,'aws:ResourceTag/perottino:integration':'sqs-lambda'};
  const proposed={...request,'aws:RequestTag/perottino:integration':'sqs-lambda'};
  const tag=context=>allowed(worker,'lambda:TagResource',arn('lambda','event-source-mapping:example'),context);
  assert.ok(tag({...proposed,...integration}));
  assert.ok(!tag(proposed));
  for (const key of Object.keys(integration)) {
    assert.ok(!tag({...proposed,...integration,[key]:undefined}));
    assert.ok(!tag({...proposed,...integration,[key]:'unrelated'}));
  }
  assert.ok(policy.every(s=>!Object.keys(s.Condition ?? {}).includes('ArnLike') || !('lambda:EventSourceArn' in s.Condition.ArnLike)));
  for (const action of ['UpdateEventSourceMapping','DeleteEventSourceMapping']) {
    assert.equal(find(action).Resource,mapping);
    assert.deepEqual(find(action).Condition,{StringEquals:integration,
      ArnLike:{'lambda:FunctionArn':target}});
  }
  assert.deepEqual(policy.filter(s=>s.Resource==='*').flatMap(s=>s.Action).filter(a=>a.startsWith('lambda:')),
    ['lambda:ListEventSourceMappings','lambda:CreateEventSourceMapping']);
  assert.throws(()=>projectEventStatements({...options,prefix:'*'}));
});

test('app runtimes can publish to owned custom buses and emit regional traces only', () => {
  for (const policy of [worker, runtime]) {
    assert.ok(allowed(policy, 'events:PutEvents', bus, owned));
    assert.ok(!allowed(policy, 'events:PutEvents', bus, request));
    assert.ok(!allowed(policy, 'events:PutEvents', arn('events', 'event-bus/default'), owned));
  }
  assert.deepEqual(runtime.flatMap(s => s.Action).sort(), ['events:PutEvents', 'xray:PutTelemetryRecords', 'xray:PutTraceSegments']);
  for (const action of ['xray:PutTraceSegments', 'xray:PutTelemetryRecords']) {
    assert.ok(allowed(runtime, action, '*', { 'aws:RequestedRegion': region }));
    assert.ok(!allowed(runtime, action, '*', { 'aws:RequestedRegion': 'us-west-2' }));
  }
});
