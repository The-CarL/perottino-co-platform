import assert from 'node:assert/strict';
import test from 'node:test';
import { allows as evaluate } from './project-lifecycle-iam.mjs';
import { projectBalancerPrefix, projectBalancingStatements } from '../infra/project-balancing.mjs';

const account = '111111111111', region = 'us-east-1', scope = '11111111-1111-4111-8111-111111111111-dev';
const prefix = 'factory-' + scope + '-r-work-';
const tags = { 'factory:s': scope, 'perottino:assessment': scope, 'perottino:purpose': 'project-workload' };
const options = { account, region, scope, prefix, tags };
const statements = projectBalancingStatements(options);
const name = projectBalancerPrefix(options);
const arn = 'arn:aws:elasticloadbalancing:' + region + ':' + account + ':';
const group = arn + 'targetgroup/' + name + 'chat/1234';
const ownership = kind => Object.fromEntries(Object.entries(tags).map(([k, v]) => ['aws:' + kind + 'Tag/' + k, v]));
const request = ownership('Request'), owned = ownership('Resource');
const both = { ...owned, ...request };

const allows = (action, resource, context) => evaluate(statements, 'elasticloadbalancing:' + action, resource, context);

test('ELB names fit 32 characters and distinguish installations, account, region and the app namespace', () => {
  assert.equal(name, 'app-a5d03abf7c30-');
  assert.equal((name + 'a'.repeat(15)).length, 32);
  const other = scope.replace('dev', 'qa');
  for (const delta of [{ account: '222222222222' }, { region: 'us-west-2' }, { scope: other, prefix: 'factory-' + other + '-r-work-' },
    { prefix: 'perottino-co-dev-app-' }]) assert.notEqual(projectBalancerPrefix({ ...options, ...delta }), name);
  for (const bad of [{ account: '*' }, { region: '*' }, { scope: '*' }, { prefix: '*' }, { scope: other },
    { prefix: 'factory-' + scope + '-r-app-' }, { tags: {} }, { tags: { ...tags, 'factory:s': other } },
    { tags: { ...tags, 'perottino:purpose': 'company' } }, { tags: { ...tags, Name: 'extra' } }]) {
    assert.throws(() => projectBalancingStatements({ ...options, ...bad }));
  }
  const full = projectBalancingStatements({ ...options, region: 'ap-southeast-7' });
  assert.ok(JSON.stringify({ Version: '2012-10-17', Statement: full }).length <= 5500);
});

test('only regional ELB metadata reads allow unscoped resources', () => {
  for (const { Effect, Action, Resource } of statements) {
    assert.ok(Effect === 'Allow' || Effect === 'Deny');
    for (const op of Action) {
      assert.match(op, /^elasticloadbalancing:[A-Za-z*]+$/);
      if (Effect === 'Allow' && Resource === '*') assert.match(op, /^elasticloadbalancing:Describe/);
    }
    if (Resource !== '*') for (const pattern of Resource) {
      assert.ok(pattern.startsWith(arn) && pattern.endsWith('/' + name + '*/*'));
    }
  }
  for (const op of ['DescribeTrustStores', 'DescribeLoadBalancers', 'DescribeLoadBalancerAttributes', 'DescribeListeners', 'DescribeListenerCertificates',
    'DescribeListenerAttributes', 'DescribeRules', 'DescribeTags', 'DescribeTargetGroups', 'DescribeTargetHealth']) {
    assert.ok(allows(op, '*', { 'aws:RequestedRegion': region }));
    assert.ok(!allows(op, '*', { 'aws:RequestedRegion': 'us-west-2' }));
    assert.ok(!allows(op, '*', {}));
  }
});

for (const type of ['app', 'net', 'gwy']) {
  const path = type + '/' + name + 'chat/1234';
  const lb = arn + 'loadbalancer/' + path;
  const listener = arn + 'listener/' + path + '/5678';
  const rule = arn + 'listener-rule/' + path + '/5678/9012';
  test(type + ' load balancers require tagged creation and owned parents for listeners and rules', () => {
    for (const [action, resource, created, required] of [
      ['CreateLoadBalancer', lb, lb, request], ['CreateTargetGroup', group, group, request],
      ['CreateListener', lb, listener, both], ['CreateRule', listener, rule, both],
    ]) {
      assert.ok(allows(action, resource, required), action);
      for (const key of Object.keys(required)) {
        assert.ok(!allows(action, resource, { ...required, [key]: undefined }), key);
        assert.ok(!allows(action, resource, { ...required, [key]: 'other' }), key);
      }
      assert.ok(!allows(action, resource, owned), action);
      assert.ok(!allows(action, resource, { ...both, 'aws:RequestTag/factory:s':'other' }), action);
      const tagging = { ...request, 'elasticloadbalancing:CreateAction': action };
      assert.ok(allows('AddTags', created, tagging));
      assert.ok(!allows('AddTags', created, request));
      assert.ok(!allows('AddTags', created, { ...tagging, 'elasticloadbalancing:CreateAction': 'CreateTrustStore' }));
      assert.ok(!allows('AddTags', created.replace(name, 'platform-'), tagging));
      assert.ok(!allows(action, resource.replace(name, 'platform-'), required));
    }
  });

  test(type + ' changes and rollback are limited to owned resources and preserve the ownership tags', () => {
    for (const [resource, operations] of [
      [lb, ['ModifyCapacityReservation', 'ModifyLoadBalancerAttributes', 'SetSecurityGroups', 'SetSubnets', 'SetIpAddressType', 'DeleteLoadBalancer']],
      [listener, ['ModifyListener', 'ModifyListenerAttributes', 'AddListenerCertificates', 'RemoveListenerCertificates', 'DeleteListener']],
      [rule, ['ModifyRule', 'SetRulePriorities', 'DeleteRule']],
      [group, ['RegisterTargets', 'DeregisterTargets', 'ModifyTargetGroup', 'ModifyTargetGroupAttributes', 'DeleteTargetGroup']],
    ]) {
      for (const op of operations) {
        assert.ok(allows(op, resource, owned), op);
        for (const key of Object.keys(owned)) assert.ok(!allows(op, resource, { ...both, [key]: undefined }));
        for (const other of [resource.replace(account, '222222222222'), resource.replace(region, 'us-west-2'),
          resource.replace(name, 'platform-'), resource.replace(name, 'personal-')]) assert.ok(!allows(op, other, both));
        if (resource !== group) assert.ok(!allows(op, resource.replace('/' + type + '/', '/other/'), both));
      }
      for (const op of ['AddTags', 'RemoveTags']) {
        const change = { ...owned, 'aws:TagKeys': ['Name', 'revision'] };
        assert.ok(allows(op, resource, change));
        assert.ok(!allows(op, resource, owned));
        assert.ok(!allows(op, resource, { ...request, 'aws:TagKeys': ['Name'] }));
        for (const key of Object.keys(tags)) {
          assert.ok(!allows(op, resource, { ...owned, 'aws:TagKeys': ['Name', key.toUpperCase()] }));
        }
      }
    }
  });
}

test('whole-service ELB access requires owned v2 names and preserves external ACLs and IP pools', () => {
  const lb = arn + 'loadbalancer/app/' + name + 'public/abc';
  assert.ok(statements.some(s => s.Effect === 'Allow' && s.Action.includes('elasticloadbalancing:*')));
  assert.ok(allows('ModifyCapacityReservation', lb, owned));
  assert.ok(!allows('ModifyCapacityReservation', lb, request));
  assert.ok(!allows('ModifyCapacityReservation', lb.replace('/app/', '/'), both));
  assert.ok(!allows('ModifyCapacityReservation', lb.replace(name, 'personal-'), both));
  for (const action of ['SetWebAcl', 'ModifyIpPools']) assert.ok(!allows(action, lb, both));
  assert.ok(!allows('AddTags', lb, { ...owned, 'aws:TagKeys':['Name'], 'aws:RequestTag/factory:s':'other' }));
});
