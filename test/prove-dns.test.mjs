import assert from 'node:assert/strict';
import test from 'node:test';
import { dnsTarget, proveDns } from '../scripts/prove-dns.mjs';

const account = '111111111111', region = 'us-east-1', commit = 'a'.repeat(40);
const scope = '11111111-1111-4111-8111-111111111111-dev', prefix = 'factory-' + scope + '-r-work-';
const role = 'Worker';
const args = ['--account', account, '--region', region, '--commit', commit, '--run', 'abc12345',
  '--role', role, '--repo', 'example/platform', '--branch', 'feature/preview', '--author', 'Operator'];
const env = { AWS_EXECUTION_ENV: 'AWS_ECS_FARGATE', AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/fixture',
  AWS_REGION: region, PEROTTINO_RELEASE: commit, PEROTTINO_SCOPE: scope, PEROTTINO_PROJECT_AWS_SCOPE: scope,
  PEROTTINO_PROJECT_AWS_PREFIX: prefix, PEROTTINO_PROJECT_DNS_STACK_PREFIX: prefix + 'dns-',
  PEROTTINO_PROJECT_RUNTIME_ROLE_ARN: 'arn:aws:iam::' + account + ':role/runtime',
  PEROTTINO_PROJECT_DNS_ROLE_ARN: 'arn:aws:iam::' + account + ':role/factory/' + scope + '/dns/factory-' + scope + '-r-dns',
  PEROTTINO_PROJECT_ZONE_ID: 'ZEXAMPLE', PEROTTINO_MAIL_DOMAIN: 'co.example.test',
  PEROTTINO_PROJECT_DOMAIN: 'apps.co.example.test', PEROTTINO_PROJECT_AWS_TAGS: JSON.stringify({
    'factory:s': scope, 'perottino:assessment': scope, 'perottino:purpose': 'project-workload',
  }) };

function fixture(options = {}) {
  const config = dnsTarget(args, env);
  const { name, dnsRole, id, value } = config;
  const stackId = 'arn:aws:cloudformation:' + region + ':' + account + ':stack/' + name + '/fixture';
  const stages = [], changes = [], events = [];
  let live = options.existing ? { StackName: name } : null;
  let cache = true;
  const absent = () => Object.assign(new Error('missing'), { code: 'ENOTFOUND' });
  async function resolve(host) {
    assert.equal(host, 'proof-abc12345.apps.co.example.test.');
    if (options.wrongTxt && live) return [['unexpected']];
    if (!live || live.StackStatus === 'DELETE_COMPLETE') {
      if (!cache) throw absent();
      cache = false;
    }
    return [[value.slice(0, 10), value.slice(10)]];
  }
  async function aws(service, op, params) {
    if (service === 'sts') return { Account: options.other ? '222222222222' : account,
      Arn: 'arn:aws:sts::' + account + ':assumed-role/' + role + '/fixture' };
    assert.equal(service, 'cloudformation');
    if (op === 'describe-stacks') {
      if (!live || (live.StackStatus === 'DELETE_COMPLETE' && params.StackName === name)) return null;
      return { Stacks: [live] };
    }
    if (op === 'describe-stack-events') {
      assert.equal(params.StackName, stackId);
      return { StackEvents: events };
    }
    changes.push(op);
    assert.equal(params.RoleARN, dnsRole);
    const event = { StackId: stackId, ClientRequestToken: params.ClientRequestToken,
      ResourceType: 'AWS::Route53::RecordSet', LogicalResourceId: 'Probe' };
    if (op === 'create-stack') {
      assert.equal(params.StackName, prefix + 'dns-abc12345');
      assert.equal(params.ClientRequestToken, id);
      assert.deepEqual(params.ResourceTypes, ['AWS::Route53::RecordSet']);
      assert.deepEqual(JSON.parse(params.TemplateBody), { Resources: { Probe: {
        Type: 'AWS::Route53::RecordSet', Properties: { HostedZoneId: 'ZEXAMPLE',
          Name: 'proof-abc12345.apps.co.example.test.', Type: 'TXT', TTL: '60', ResourceRecords: [JSON.stringify(value)] },
      } } });
      events.push({ ...event, ResourceStatus: 'CREATE_COMPLETE' });
      live = { StackId: stackId, StackName: name, RoleARN: options.drift ? 'other' : dnsRole,
        StackStatus: 'CREATE_COMPLETE', Tags: structuredClone(params.Tags) };
      if (options.wrongNonce) live.Tags.find(t => t.Key === 'perottino:proof').Value = 'another';
      if (options.lostCreate) throw new Error('Uncertain creation');
      return { StackId: stackId };
    }
    assert.equal(op, 'delete-stack');
    assert.equal(params.StackName, stackId);
    assert.equal(params.ClientRequestToken, id + '-remove');
    events.push({ ...event, ResourceStatus: 'DELETE_COMPLETE' });
    live.StackStatus = 'DELETE_COMPLETE';
    if (options.lostDelete) throw new Error('Uncertain deletion');
    return {};
  }
  const run = () => proveDns(config, { aws, resolve, report: stage => stages.push(stage), delay: async () => {} });
  return { run, changes, stages };
}

test('standalone DNS worker checks require an enrolled zone, role, Fargate identity and exact release', () => {
  for (const change of [{ AGENT_ID: 'ceo' }, { PEROTTINO_EMPLOYEE_CAPABILITY: 'fixture' }, { PEROTTINO_RELEASE: 'wrong' },
    { PEROTTINO_PROJECT_DNS_STACK_PREFIX: prefix }, { PEROTTINO_PROJECT_DNS_ROLE_ARN: 'another' },
    { PEROTTINO_PROJECT_DOMAIN: 'example.test' }, { PEROTTINO_PROJECT_ZONE_ID: 'Z*' }]) {
    assert.throws(() => dnsTarget(args, { ...env, ...change }));
  }
});

test('one tagged DNS stack publishes its fresh TXT then removes it by ARN and waits for cached responses to expire', async () => {
  for (const lostDelete of [false, true]) {
    const f = fixture({ lostDelete });
    await f.run();
    assert.deepEqual(f.changes, ['create-stack', 'delete-stack']);
    assert.deepEqual(f.stages, ['identity', 'stack', 'verified', 'removed']);
  }
});

test('the DNS proof refuses collisions, a different principal and ownership drift', async () => {
  for (const key of ['other', 'existing', 'wrongNonce', 'drift']) {
    const f = fixture({ [key]: true });
    await assert.rejects(f.run());
    assert.deepEqual(f.changes, ['other', 'existing'].includes(key) ? [] : ['create-stack']);
  }
});

test('failed resolution and an uncertain create trigger scoped cleanup and never count as a pass', async () => {
  for (const key of ['wrongTxt', 'lostCreate']) {
    const f = fixture({ [key]: true });
    await assert.rejects(f.run(), /Unexpected TXT|Uncertain creation/);
    assert.deepEqual(f.changes, ['create-stack', 'delete-stack']);
    assert.equal(f.stages.includes('verified'), false);
  }
});
