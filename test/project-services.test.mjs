import assert from 'node:assert/strict';
import test from 'node:test';
import { projectServiceStatements, projectServiceRuntimeStatements } from '../infra/project-services.mjs';
import { projectDeploymentAccess, projectManagedPolicies } from '../infra/project-permissions.mjs';

const account = '111111111111', region = 'us-east-1', scope = '11111111-1111-4111-8111-111111111111-dev';
const prefix = 'factory-' + scope + '-r-work-';
const tags = { 'factory:s': scope, 'perottino:assessment': scope, 'perottino:purpose': 'project-workload' };
const options = { account, region, prefix, scope, tags };
const worker = projectServiceStatements(options), runtime = projectServiceRuntimeStatements(options);
const arn = (service, path) => 'arn:aws:' + service + ':' + region + ':' + account + ':' + path;
const stream = arn('kinesis', 'stream/' + prefix + 'orders');
const bucket = arn('s3vectors', 'bucket/' + prefix + 'vec');
const index = bucket + '/index/articles';
const table = arn('dynamodb', 'table/' + prefix + 'catalog');
const topic = arn('sns', prefix + 'alerts');
const alarm = arn('cloudwatch', 'alarm:' + prefix + 'latency');
const dashboard = 'arn:aws:cloudwatch::' + account + ':dashboard/' + prefix + 'orders';
const keys = kind => Object.fromEntries(Object.entries(tags).map(([k, v]) => ['aws:' + kind + 'Tag/' + k, v]));
const request = keys('Request'), owned = keys('Resource');
const discovery = ['kinesis:ListStreams', 's3vectors:ListVectorBuckets', 'appsync:ListGraphqlApis',
  'appsync:ListApis', 'cloudwatch:ListDashboards'];

function matches(pattern, value) {
  return typeof value === 'string' && new RegExp('^' + pattern.split('*').map(RegExp.escape).join('.*') + '$').test(value);
}

// Evaluate action patterns too, so a newly broadened wildcard cannot hide a prohibited operation.
function allowed(action, resource, context = {}, policy = worker) {
  const applicable = policy.filter(s => [s.Action].flat().some(a => matches(a, action)) &&
    [s.Resource].flat().some(r => matches(r, resource)) && Object.entries(s.Condition ?? {}).every(([op, checks]) =>
      Object.entries(checks).every(([key, expected]) => {
        const actual = context[key];
        if (op === 'Null') return (actual === undefined) === (expected === 'true');
        if (op === 'StringNotEquals') return ![expected].flat().includes(actual);
        if (op === 'StringLike') return matches(expected, actual);
        if (op === 'ForAllValues:StringLike') return (actual ?? []).every(a => matches(expected, a));
        if (op === 'StringEqualsIfExists' && actual === undefined) return true;
        assert.ok(['StringEquals', 'StringEqualsIfExists'].includes(op), op);
        return actual === expected;
      })));
  return applicable.some(s => s.Effect === 'Allow') && !applicable.some(s => s.Effect === 'Deny');
}

test('service policies reject malformed scopes and stay inside their share of IAM quotas', () => {
  for (const [build, limit] of [[projectServiceStatements, 5400], [projectServiceRuntimeStatements, 1250]]) {
    for (const bad of [{ account: '*' }, { region: '*' }, { prefix: 'other-*-' }, { scope: '*' },
      { prefix: prefix.replace('work-', 'app-') }, { tags: {} }, { tags: { ...tags, 'factory:s': 'other' } },
      { tags: { ...tags, 'perottino:purpose': 'platform' } }]) assert.throws(() => build({ ...options, ...bad }));
    for (const name of [prefix, 'perottino-co-dev-app-']) {
      const statements = build({ ...options, prefix: name });
      assert.ok(JSON.stringify(statements).length <= limit);
      assert.deepEqual(statements.filter(s => s.Resource === '*' && s.Effect === 'Allow').map(s => s.Action),
        ['cloudwatch:PutMetricData', ...(build === projectServiceStatements ? [discovery] : [])]);
      const broad = statements.filter(s => s.Effect === 'Allow').flatMap(s => s.Action).filter(a => a.endsWith(':*'));
      assert.deepEqual(broad.sort(), build === projectServiceStatements ? ['cloudwatch:*', 'kinesis:*', 's3vectors:*'] : []);
      for (const action of statements.flatMap(s => s.Action)) {
        assert.match(action, /^(?:kinesis|dynamodb|s3vectors|appsync|cloudwatch|logs|sqs|sns):/);
      }
    }
  }
});

test('regional worker service discovery stays separate from application role permissions', () => {
  for (const action of discovery) {
    assert.ok(allowed(action, '*', { 'aws:RequestedRegion': region }));
    assert.ok(!allowed(action, '*', { 'aws:RequestedRegion': 'us-west-2' }));
    assert.ok(!allowed(action, '*', { 'aws:RequestedRegion': region }, runtime));
  }
});

test('stream, vector and monitoring creation requires reserved names and every owner tag', () => {
  for (const [resource, actions] of [[stream, ['kinesis:CreateStream', 'kinesis:AddTagsToStream']],
    [bucket, ['s3vectors:CreateVectorBucket', 's3vectors:TagResource']], [index, ['s3vectors:CreateIndex']],
    [alarm, ['cloudwatch:PutMetricAlarm', 'cloudwatch:TagResource']], [dashboard, ['cloudwatch:PutDashboard']]]) {
    for (const action of actions) {
      assert.ok(allowed(action, resource, request));
      assert.ok(!allowed(action, resource, request, runtime));
      assert.ok(!allowed(action, resource.replace(prefix, 'platform-'), request));
      for (const key of Object.keys(tags)) {
        assert.ok(!allowed(action, resource, { ...request, ['aws:RequestTag/' + key]: undefined }));
        assert.ok(!allowed(action, resource, { ...request, ['aws:ResourceTag/' + key]: 'foreign' }));
      }
    }
  }
});

test('custom metrics stay regional and every alarm action must notify an app topic', () => {
  for (const policy of [worker, runtime]) {
    const publish = (name, location = region) => allowed('cloudwatch:PutMetricData', '*',
      { 'aws:RequestedRegion': location, 'cloudwatch:namespace': name }, policy);
    assert.ok(publish(prefix + 'orders'));
    for (const name of [undefined, 'AWS/Lambda', 'platform', prefix.slice(0, -1)]) assert.ok(!publish(name));
    assert.ok(!publish(prefix + 'orders', 'eu-west-1'));
  }
  for (const tags of [request, owned, { ...request, ...owned }]) {
    const notify = actions => allowed('cloudwatch:PutMetricAlarm', alarm, { ...tags, 'cloudwatch:AlarmActions': actions });
    assert.ok(notify([topic, topic + '-secondary']));
    for (const foreign of [arn('sns', 'platform'), topic.replace(account, '222222222222'),
      topic.replace(region, 'eu-west-1'), 'arn:aws:automate:us-east-1:ec2:stop']) assert.ok(!notify([topic, foreign]));
  }
});

test('application roles share data operations with employees, with no administrative access', () => {
  // Test the whole role. Table, queue, topic and log operations may come from another policy.
  const target = { account, region, scope, factoryScopedNames: true };
  const inline = projectDeploymentAccess(target).workerStatements('arn:aws:iam::' + account + ':role/workload');
  const employee = [...inline, ...projectManagedPolicies(target).flatMap(p => p.document.Statement)];
  const data = [['kinesis:PutRecords', stream], ['kinesis:GetRecords', stream], ['s3vectors:QueryVectors', index],
    ['s3vectors:PutVectors', index], ['dynamodb:PartiQLSelect', table + '/index/title'],
    ['dynamodb:GetRecords', table + '/stream/time']];
  const admin = [['kinesis:SplitShard', stream], ['s3vectors:DeleteIndex', index], ['dynamodb:CreateBackup', table],
    ['kinesis:MergeShards', stream], ['s3vectors:PutVectorBucketDefaultIndexMode', bucket],
    ['cloudwatch:DisableAlarmActions', alarm], ['dynamodb:SearchVectors', table],
    ['sqs:StartMessageMoveTask', arn('sqs', prefix + 'dlq')], ['sns:Unsubscribe', topic],
    ['cloudwatch:DescribeAlarms', alarm], ['cloudwatch:DeleteDashboards', dashboard],
    ['logs:StartQuery', arn('logs', 'log-group:/aws/lambda/' + prefix + 'orders')],
    ['logs:GetQueryResults', arn('logs', 'log-group:/ecs/' + prefix + 'web')]];
  for (const pair of [...data, ...admin]) {
    const [action, resource] = pair;
    assert.ok(allowed(action, resource, owned, employee), action);
    assert.equal(allowed(action, resource, owned, runtime), data.includes(pair));
    assert.ok(!allowed(action, resource, request, employee), action);
    assert.ok(!allowed(action, resource, { ...owned, 'aws:ResourceTag/perottino:purpose': 'platform' }, employee), action);
    assert.ok(!allowed(action, resource.replace(prefix, 'platform-'), owned, employee), action);
    assert.ok(!allowed(action, resource.replace(account, '222222222222'), owned, employee), action);
    if (resource.includes(region)) assert.ok(!allowed(action, resource.replace(region, 'eu-west-1'), owned, employee), action);
  }
  // UpdateShardCount has no IAM resource type. Provisioned streams can
  // instead use the scoped SplitShard and MergeShards grants above.
  assert.ok(!allowed('kinesis:UpdateShardCount', '*', owned, employee));
  assert.ok(allowed('dynamodb:DescribeBackup', table + '/backup/id'));
  assert.ok(!allowed('dynamodb:DeleteBackup', arn('dynamodb', 'table/platform/backup/id')));
});

test('no adoption of generated API IDs, policy writes, account access or ownership removal', () => {
  for (const [action, resource] of [['cloudwatch:TagResource', alarm], ['kinesis:AddTagsToStream', stream],
    ['kinesis:TagResource', stream], ['s3vectors:TagResource', index]]) {
    assert.ok(!allowed(action, resource, { ...owned, 'aws:RequestTag/perottino:purpose': 'platform' }));
  }
  const api = arn('appsync', 'apis/generated');
  for (const action of ['appsync:CreateResolver', 'appsync:GetGraphqlApi', 'appsync:StartSchemaCreation']) {
    assert.ok(allowed(action, api, owned));
    assert.ok(!allowed(action, api, request));
    assert.ok(!allowed(action, api.replace(region, 'eu-west-1'), owned));
  }
  for (const [action, resource] of [['appsync:TagResource', api], ['appsync:AssociateSourceGraphqlApi', api],
    ['kinesis:PutResourcePolicy', stream], ['kinesis:RemoveTagsFromStream', stream], ['s3vectors:UntagResource', index],
    ['s3vectors:PutVectorBucketPolicy', bucket], ['s3vectors:DeleteVectorBucketPolicy', bucket],
    ['cloudwatch:UntagResource', alarm], ['cloudwatch:PutCompositeAlarm', alarm], ['cloudwatch:PutLogAlarm', alarm],
    ['s3vectors:PutVectorBucketLogging', bucket], ['kinesis:UntagResource', stream], ['sns:Subscribe', topic],
    ['logs:PutMetricFilter', arn('logs', 'log-group:/ecs/' + prefix + 'web')], ['cloudwatch:GetMetricData', '*'],
    ['cloudwatch:ListMetrics', '*'], ['logs:PutAccountPolicy', '*'], ['logs:StopQuery', '*']]) {
    assert.ok(!allowed(action, resource, { ...request, ...owned }), action);
  }
});
