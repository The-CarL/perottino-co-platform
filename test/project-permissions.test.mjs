import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDeploymentAccess } from '../infra/project-permissions.mjs';

const target = { account: '111111111111', region: 'us-east-1',
  scope: '11111111-1111-4111-8111-111111111111-dev', factoryScopedNames: true };
const role = 'arn:aws:iam::111111111111:role/factory/' + target.scope + '/application-runtime';
const access = projectDeploymentAccess(target);
const worker = access.workerStatements(role);
const arnFor = (service, name) => 'arn:aws:' + service + ':' + target.region + ':' + target.account + ':' + name;
const occurrences = (policy, action) => policy.filter(s => [s.Action].flat().includes(action));

test('native resource namespaces distinguish company workloads, accounts, regions and other installations', () => {
  assert.equal(access.prefix, 'factory-' + target.scope + '-r-app-');
  assert.equal(projectDeploymentAccess({ ...target, factoryScopedNames: false }).prefix, 'perottino-co-dev-app-');
  assert.ok((access.prefix + 'hello').length <= 64);
  assert.match(access.bucketPrefix, /^perottino-co-dev-app-[a-f0-9]{12}-$/);
  for (const delta of [{ account: '222222222222' }, { region: 'eu-west-1' },
    { scope: '22222222-2222-4222-8222-222222222222-dev' }]) {
    assert.notEqual(projectDeploymentAccess({ ...target, ...delta }).bucketPrefix, access.bucketPrefix);
  }
  assert.throws(() => projectDeploymentAccess({ ...target, account: '*' }));
  assert.throws(() => projectDeploymentAccess({ ...target, region: '*' }));
  assert.throws(() => access.workerStatements('arn:aws:iam::111111111111:role/*'));
  assert.throws(() => access.workerStatements('arn:aws:iam::222222222222:role/other'));
});

test('CloudFormation uses caller credentials, and only project resources or the fixed Lambda role can be targeted', () => {
  const stack = arnFor('cloudformation', 'stack/' + access.prefix + '*/*');
  const fn = arnFor('lambda', 'function:' + access.prefix + '*');
  const table = arnFor('dynamodb', 'table/' + access.prefix + '*');
  const logs = arnFor('logs', 'log-group:/aws/lambda/' + access.prefix + '*');
  const bucket = 'arn:aws:s3:::' + access.bucketPrefix + '*';
  const permitted = new Set([stack, fn, table, table + '/index/*', logs, logs + ':log-stream:*', bucket, bucket + '/*', role]);
  for (const s of [...worker, ...access.runtimeStatements]) {
    assert.equal(s.Effect, 'Allow');
    for (const a of [s.Action].flat()) assert.ok(!a.includes('*'), a);
    for (const r of [s.Resource].flat()) assert.ok(permitted.has(r), r);
  }
  for (const a of ['CreateStack','UpdateStack','CreateChangeSet','DeleteStack']) {
    const [s] = occurrences(worker, 'cloudformation:' + a);
    assert.equal(s.Resource, stack);
    assert.equal(s.Condition.Null['cloudformation:RoleArn'], 'true');
  }
  const pass = occurrences(worker, 'iam:PassRole');
  assert.deepEqual(pass.map(s => [s.Resource, s.Condition]), [[role, { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } }]]);
  assert.ok(worker.every(s => [s.Action].flat().every(a => !/^sts:|^iam:(?!PassRole$)/.test(a))));
  for (const a of ['cloudformation:ListStacks','lambda:ListFunctions','logs:DescribeLogGroups','s3:ListAllMyBuckets']) {
    assert.equal(occurrences(worker, a).length, 0);
  }
  assert.ok(occurrences(worker, 'lambda:CreateFunctionUrlConfig').length);
  assert.ok(occurrences(worker, 'cloudformation:ExecuteChangeSet').length);
  assert.deepEqual(occurrences(worker, 'lambda:AddPermission').map(s => [s.Resource,s.Condition]),
    [[fn, { StringEquals: { 'lambda:Principal': '*' } }]]);
});

test('employees can publish and roll back project versions and transact on app data without account administration', () => {
  const fn = arnFor('lambda', 'function:' + access.prefix + '*');
  for (const action of ['PublishVersion','ListVersionsByFunction','CreateAlias','GetAlias','ListAliases','UpdateAlias','DeleteAlias']) {
    assert.deepEqual(occurrences(worker, 'lambda:' + action).map(s => s.Resource), [fn]);
    assert.equal(occurrences(access.runtimeStatements, 'lambda:' + action).length, 0);
  }
  for (const policy of [worker, access.runtimeStatements]) {
    assert.deepEqual(occurrences(policy, 'dynamodb:ConditionCheckItem').map(s => s.Resource),
      [arnFor('dynamodb', 'table/' + access.prefix + '*')]);
    const actions = policy.flatMap(s => s.Action);
    assert.ok(!actions.some(a => /^(route53|route53domains|ec2|apigateway|organizations|cloudfront):/.test(a)));
    assert.ok(!actions.includes('s3:PutBucketPolicy'));
  }
});

test('ownership tags accompany resource creation, and protected tag keys cannot be dropped', () => {
  const request = Object.fromEntries(Object.entries(access.tags).map(([k,v]) => ['aws:RequestTag/' + k,v]));
  for (const action of ['cloudformation:CreateStack','cloudformation:UpdateStack','cloudformation:CreateChangeSet',
    'lambda:CreateFunction','dynamodb:CreateTable']) {
    const [s] = occurrences(worker, action);
    assert.deepEqual(s.Condition.StringEquals, request);
  }
  for (const service of ['cloudformation','lambda','dynamodb']) {
    const [tag] = occurrences(worker, service + ':TagResource');
    const [untag] = occurrences(worker, service + ':UntagResource');
    assert.deepEqual(tag.Condition.StringEqualsIfExists, request);
    assert.deepEqual(untag.Condition['ForAllValues:StringNotEquals']['aws:TagKeys'], Object.keys(access.tags));
    assert.equal(untag.Condition.Null['aws:TagKeys'], 'false');
  }
});

test('project code can use its data and logs without receiving the worker deployment role', () => {
  for (const a of ['dynamodb:GetItem','dynamodb:PutItem','s3:GetObject','s3:PutObject','logs:PutLogEvents']) {
    assert.equal(occurrences(access.runtimeStatements, a).length, 1);
  }
  for (const s of access.runtimeStatements) for (const a of [s.Action].flat()) assert.match(a, /^(dynamodb|s3|logs):/);
  for (const a of ['s3:DeleteBucket','dynamodb:DeleteTable','cloudformation:CreateStack','iam:PassRole']) {
    assert.equal(occurrences(access.runtimeStatements, a).length, 0);
  }
});

test('global S3 operations enforce the bucket owner; new buckets remain private in the target region', () => {
  for (const region of ['us-east-1','eu-west-1']) {
    const p = projectDeploymentAccess({ ...target, region });
    for (const s of [...p.workerStatements(role), ...p.runtimeStatements]) {
      const actions = [s.Action].flat().filter(a => a.startsWith('s3:'));
      if (!actions.length) continue;
      assert.ok(actions.every(a => !/BucketAcl|BucketPolicy|PutBucketPublicAccessBlock|AccountPublicAccessBlock/.test(a)));
      assert.equal(s.Condition.StringEquals['aws:RequestedRegion'], region);
      if (actions.includes('s3:CreateBucket')) {
        assert.equal(s.Condition.StringEqualsIfExists['s3:x-amz-acl'], 'private');
        const op = region === 'us-east-1' ? 'StringEqualsIfExists' : 'StringEquals';
        assert.equal(s.Condition[op]['s3:LocationConstraint'], region);
      } else assert.equal(s.Condition.StringEquals['s3:ResourceAccount'], target.account);
    }
  }
});
