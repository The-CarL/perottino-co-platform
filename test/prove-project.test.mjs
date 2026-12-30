import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { prove, target, template } from '../scripts/prove-project.mjs';

const account = '111111111111';
const region = 'us-east-1';
const commit = 'a'.repeat(40);
const role = 'example-worker';
const args = ['--run', 'abc123ef', '--commit', commit, '--account', account, '--region', region,
  '--role', role, '--repo', 'demo/platform', '--branch', 'feature/permissions', '--author', 'Demo Author'];
const env = {
  AWS_EXECUTION_ENV: 'AWS_ECS_FARGATE', AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/example',
  AWS_REGION: region, PEROTTINO_RELEASE: commit, PEROTTINO_SCOPE: 'example',
  PEROTTINO_PROJECT_AWS_PREFIX: 'example-dev-app-', PEROTTINO_PROJECT_AWS_SCOPE: 'example',
  PEROTTINO_PROJECT_RUNTIME_ROLE_ARN: 'arn:aws:iam::' + account + ':role/example-runtime',
  PEROTTINO_PROJECT_AWS_TAGS: JSON.stringify({ 'factory:s': 'example', 'perottino:assessment': 'example',
    'perottino:purpose': 'project-workload' }),
};

test('delivery checks require an unbound task, exact deployment and valid provenance', () => {
  for (const delta of [{ AGENT_ID: 'employee' }, { PEROTTINO_EMPLOYEE_CAPABILITY: 'fixture' },
    { AWS_EXECUTION_ENV: 'local' }, { AWS_REGION: 'eu-west-1' }, { PEROTTINO_RELEASE: 'b'.repeat(40) },
    { PEROTTINO_PROJECT_AWS_TAGS: '{}' }, { PEROTTINO_PROJECT_AWS_PREFIX: 'example-' }]) {
    assert.throws(() => target(args, { ...env, ...delta }));
  }
  const first = target(args, env);
  assert.notEqual(first.id, target(args, env).id);
  assert.equal(first.name, 'example-dev-app-abc123ef');
  const staging = 'factory-11111111-1111-4111-8111-111111111111-staging-r-work-';
  const guarded = target(args, { ...env, PEROTTINO_PROJECT_AWS_PREFIX: staging });
  assert.equal(guarded.name, staging + 'abc1');
  assert.equal(guarded.name.length, 64);
  assert.match(guarded.tags['perottino:proof'], /^proof-abc123ef-/);
  assert.equal(first.tags['factory:last-source-commit'], commit);
  assert.equal(first.tags['perottino:proof'], first.id);
  assert.equal(template(first, 'first').Resources.Page.Properties.ReservedConcurrentExecutions, undefined);
  const optional = template(target([...args, '--concurrency'], env), 'first');
  assert.equal(optional.Resources.Page.Properties.ReservedConcurrentExecutions, 1);
});

function simulation(options = {}) {
  const config = target(args, env);
  const url = 'https://example.lambda-url.us-east-1.on.aws/';
  const arn = 'arn:aws:cloudformation:' + region + ':' + account + ':stack/' + config.name + '/unique';
  const actions = [], reports = [], logs = [], endpoints = [];
  let stack, changes, handler, stored;
  const report = (stage, data) => reports.push([stage, data]);
  const request = async address => {
    endpoints.push(address);
    const response = await handler({ rawPath: '/', requestContext: { http: { method:'GET' } } }, { awsRequestId: randomUUID() });
    return new Response(response.body, {status: response.statusCode});
  };
  const aws = async (service, operation, input) => {
    if (operation === 'get-caller-identity') return { Account: account, Arn: 'arn:aws:sts::' + account +
      ':assumed-role/' + (options.wrongRole ? 'other' : role) + '/task' };
    if (operation === 'describe-stacks') {
      if (!stack && options.existing) return { Stacks: [{ StackName: config.name }] };
      return stack && { Stacks: [stack] };
    }
    if (['get-function-configuration', 'get-function-url-config', 'describe-log-streams', 'describe-table'].includes(operation)) {
      if (options.collision === operation) return {};
      if (options.denied === operation) throw new Error('AccessDenied');
      return stack ? {} : null;
    }
    if (['create-stack', 'update-stack'].includes(operation)) {
      const create = operation === 'create-stack';
      assert.equal(input.StackName, create ? config.name : arn);
      assert.equal(input.RoleARN, undefined);
      actions.push(operation);
      const { Resources } = JSON.parse(input.TemplateBody);
      const { Page, Receipts, ProofLogs, RejectedVersion } = Resources;
      for (const r of [Page, Receipts, ProofLogs]) assert.deepEqual(r.Properties.Tags, input.Tags);
      assert.deepEqual(Page.DependsOn, ['ProofLogs', 'Receipts']);
      assert.equal(Resources.AllowViaUrlOnly.Properties.InvokedViaFunctionUrl, true);
      const StackStatus = create ? 'CREATE_COMPLETE' : RejectedVersion ? 'UPDATE_ROLLBACK_COMPLETE' : 'UPDATE_COMPLETE';
      stack = { StackId: arn, StackStatus, StackName: config.name, Tags: input.Tags, Outputs: [{ OutputKey: 'Url', OutputValue: url }] };
      if (options.changedOwner) stack.Tags.find(tag => tag.Key === 'perottino:proof').Value = 'another-run';
      if (options.createLost) throw new Error('Lost create response');
      const ClientRequestToken = input.ClientRequestToken;
      changes = [{ ClientRequestToken, LogicalResourceId: 'Page', ResourceStatus: create ? 'CREATE_COMPLETE' : 'UPDATE_COMPLETE' }];
      if (RejectedVersion) {
        changes.push({ ClientRequestToken, LogicalResourceId: 'RejectedVersion', ResourceStatus:'CREATE_FAILED',
          ResourceStatusReason: options.unexpectedRollback ? 'Access denied' : 'CodeSha256 mismatch' });
      } else {
        const fixture = { exports: {}, process: { env: { AWS_LAMBDA_FUNCTION_NAME: config.name } },
          console: { log: (...args) => logs.push({message: args.join(' ')}) },
          require: dep => {
            assert.equal(dep, '@aws-sdk/client-dynamodb');
            return { DynamoDBClient: class { async send(cmd) { stored = cmd.input.Item; } },
              PutItemCommand: class { constructor(input) { assert.equal(input.TableName, config.name); this.input = input; } } };
          } };
        runInNewContext(Page.Properties.Code.ZipFile, fixture);
        handler = fixture.exports.handler;
      }
      return { StackId: arn };
    }
    if (operation === 'describe-stack-events') return { StackEvents: changes };
    if (operation === 'list-tags') return { Tags: config.tags };
    if (operation === 'list-tags-of-resource') return { Tags: stack.Tags };
    if (operation === 'list-tags-for-resource') return { tags: config.tags };
    if (operation === 'get-item') return { Item: options.unstored ? undefined : stored };
    if (operation === 'filter-log-events') return { events: logs };
    if (operation === 'delete-stack') {
      assert.equal(input.StackName, arn);
      assert.equal(input.RetainResources, undefined);
      actions.push(operation);
      stack = undefined;
      if (options.deleteLost) throw new Error('Lost delete response');
      return {};
    }
    assert.fail('Unexpected provider request ' + service + ' ' + operation);
  };
  return { actions, reports, endpoints, logs, run: () => prove(config, { aws, request, report }) };
}

test('the real inline handler stores and logs fresh receipts before and after a rolled-back deployment', async () => {
  const f = simulation();
  await f.run();
  assert.deepEqual(f.actions, ['create-stack', 'update-stack', 'update-stack', 'delete-stack']);
  assert.deepEqual(f.reports.filter(([stage]) => stage === 'verified').map(([, data]) => data.release), ['first', 'second', 'second']);
  assert.equal(new Set(f.logs.map(e => e.message)).size, 3);
  assert.equal(new Set(f.endpoints).size, 1);
  assert.equal(f.reports.at(-1)[0], 'removed');
});

test('delivery checks refuse identity drift, ambiguous reads and collisions before creating anything', async () => {
  for (const settings of [{ wrongRole:true }, { existing:true }, { collision:'describe-log-streams' }, { denied:'describe-table' }]) {
    const f = simulation(settings);
    await assert.rejects(f.run());
    assert.deepEqual(f.actions, []);
  }
  const changed = simulation({ changedOwner:true });
  await assert.rejects(changed.run(), /unowned stack/);
  assert.deepEqual(changed.actions, ['create-stack']);
});

test('lost creates are reconciled, and cleanup alone cannot turn a failed check into success', async () => {
  for (const settings of [{createLost:true}, {unstored:true}, {unexpectedRollback:true}]) {
    const f = simulation(settings);
    await assert.rejects(f.run(), /Lost create|receipt mismatch|publication precondition/);
    assert.equal(f.actions.at(-1), 'delete-stack');
    assert.equal(f.reports.at(-1)[0], 'removed');
  }
});

test('a lost delete response is reconciled by stack ID without another delete', async () => {
  const f = simulation({ deleteLost: true });
  await f.run();
  assert.equal(f.actions.filter(op => op === 'delete-stack').length, 1);
  assert.equal(f.reports.at(-1)[0], 'removed');
});
