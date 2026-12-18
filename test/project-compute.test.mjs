import assert from 'node:assert/strict';
import test from 'node:test';
import { allows as evaluate } from './project-lifecycle-iam.mjs';
import { projectComputeStatements } from '../infra/project-compute.mjs';

const account = '111111111111', region = 'us-east-1', scope = '11111111-1111-4111-8111-111111111111-dev';
const prefix = 'factory-' + scope + '-r-work-';
const tags = { 'factory:s': scope, 'perottino:assessment': scope, 'perottino:purpose': 'project-workload' };
const options = { account, region, scope, prefix, tags };
const statements = projectComputeStatements(options);
const arn = (service, name) => 'arn:aws:' + service + ':' + region + ':' + account + ':' + name;
const code = arn('codebuild', 'project/' + prefix + 'build');
const cluster = arn('ecs', 'cluster/' + prefix + 'web');
const service = arn('ecs', 'service/' + prefix + 'web/' + prefix + 'socket');
const definition = arn('ecs', 'task-definition/' + prefix + 'socket:1');
const task = arn('ecs', 'task/' + prefix + 'web/' + 'a'.repeat(32));
const tagContext = kind => Object.fromEntries(Object.entries(tags).map(([k, v]) => ['aws:' + kind + 'Tag/' + k, v]));
const request = tagContext('Request'), owned = tagContext('Resource');

const allowed = (action, resource, context, policy = statements) => evaluate(policy, action, resource, context);

test('compute grants are exact regional project resources, never platform clusters or roles', () => {
  for (const bad of [{ account: '*' }, { region: '*' }, { scope: '*' }, { prefix: '*' },
    { prefix: 'factory-' + scope + '-r-' }, { tags: { ...tags, 'factory:s': 'unrelated' } }, { tags: { ...tags, extra: 'key' } }, { tags: {} }]) {
    assert.throws(() => projectComputeStatements({ ...options, ...bad }));
  }
  for (const { Effect, Action, Resource, Condition } of statements) {
    if (Effect === 'Deny') {
      for (const a of [Action].flat()) assert.match(a, /^(?:codebuild|ecs):[A-Za-z*]+$/);
      continue;
    }
    assert.equal(Effect, 'Allow');
    for (const a of [Action].flat()) assert.match(a, /^(?:(?:codebuild|ecs|logs):[A-Za-z]+|(?:codebuild|ecs):\*)$/);
    if (Resource === '*') {
      if (Condition.ArnLike) assert.deepEqual(Action, ['ecs:ListTasks', 'ecs:ListServices']);
      else {
        assert.deepEqual(Condition, { StringEquals: { 'aws:RequestedRegion': region } });
        for (const action of Action) assert.match(action, /^(?:codebuild|ecs):(?:Describe|List)/);
      }
      continue;
    }
    for (const r of [Resource].flat()) {
      assert.match(r, /^arn:aws:(?:codebuild|ecs|logs):us-east-1:111111111111:/);
      assert.ok(r.split('*')[0].endsWith(prefix));
    }
  }
  for (const [action, resource] of [['codebuild:CreateProject', code], ['codebuild:DeleteProject', code],
    ['ecs:CreateCluster', cluster], ['ecs:DeleteCluster', cluster]]) {
    for (const other of [resource.replace(prefix, 'personal-'), resource.replace('-work-', '-'),
      resource.replace(account, '222222222222'), resource.replace(region, 'us-west-2')]) {
      assert.ok(!allowed(action, other, { ...request, ...owned }));
    }
  }
});

test('the employee chooses build image and compute while roles, sources and privileges remain scoped', () => {
  assert.ok(statements.some(s => s.Action === 'codebuild:*' && s.Effect === 'Allow'));
  const role = 'arn:aws:iam::' + account + ':role/factory/' + scope + '/work/' + prefix + 'ci';
  const build = { 'codebuild:serviceRole': role, 'codebuild:environment.type': 'LINUX_CONTAINER',
    'codebuild:environment.computeType': 'BUILD_GENERAL1_SMALL', 'codebuild:environment.privilegedMode': 'false',
    'codebuild:environment.image': 'aws/codebuild/standard:7.0' };
  const rejected = {
    'serviceRole': role.replace('/work/', '/platform/'), 'source.location': 'https://example.com/other.git',
    'source.auth.type': 'CODECONNECTIONS', 'source.insecureSsl': 'true', 'secondarySources': 'true',
    'environment.fleet.fleetArn': 'other', 'environment.privilegedMode': 'true',
    'environment.registryCredential': 'true', 'encryptionKey': 'alias/other',
    'vpcConfig': 'true', 'vpcConfig.vpcId': 'vpc-other', 'buildBatchConfig': 'true',
    'fileSystemLocations.location': 'fs-other',
  };
  for (const [action, required] of [['codebuild:CreateProject', request], ['codebuild:StartBuild', owned],
    ['codebuild:UpdateProject', { ...request, ...owned }]]) {
    assert.ok(allowed(action, code, { ...required, ...build }));
    assert.ok(allowed(action, code, { ...required, ...build, 'codebuild:environment.type': 'ARM_CONTAINER',
      'codebuild:environment.computeType': 'BUILD_GENERAL1_2XLARGE', 'codebuild:environment.image': 'public.ecr.aws/test/build',
      'codebuild:environment.computeConfiguration': 'true' }));
    const installedRole = role.replace(prefix + 'ci', 'ApplicationCodeBuildRole-123456');
    assert.ok(allowed(action, code, { ...required, ...build, 'codebuild:serviceRole': installedRole }));
    for (const other of [installedRole.replace(scope, 'other'), installedRole.replace(account, '222222222222')]) {
      assert.ok(!allowed(action, code, { ...required, ...build, 'codebuild:serviceRole': other }));
    }
    for (const k of Object.keys(required)) {
      assert.ok(!allowed(action, code, { ...build, ...required, [k]: undefined }), k);
      assert.ok(!allowed(action, code, { ...build, ...required, [k]: 'foreign' }), k);
    }
    for (const [key, value] of Object.entries(rejected)) {
      assert.ok(!allowed(action, code, { ...build, ...required, ['codebuild:' + key]: value }), action + ' ' + key);
    }
  }
  assert.ok(allowed('codebuild:StartBuild', code, owned));
  for (const op of ['BatchGetBuilds', 'BatchDeleteBuilds', 'ListBuildsForProject', 'StopBuild', 'RetryBuild', 'DeleteProject']) {
    assert.ok(allowed('codebuild:' + op, code, owned));
    assert.ok(!allowed('codebuild:' + op, code, request));
  }
  for (const op of ['UpdateProjectVisibility', 'CreateWebhook', 'StartBuildBatch',
    'ImportSourceCredentials', 'PutResourcePolicy']) assert.ok(!allowed('codebuild:' + op, code, { ...owned, ...request }));
});

test('cluster ownership can only be established during isolated cluster creation', () => {
  assert.ok(allowed('ecs:CreateCluster', cluster, request));
  assert.ok(allowed('ecs:TagResource', cluster, { 'ecs:CreateAction': 'CreateCluster' }));
  assert.ok(!allowed('ecs:TagResource', cluster, request));
  assert.ok(!allowed('ecs:CreateCluster', cluster, { ...request, 'ecs:capacity-provider': 'other' }));
  assert.ok(!allowed('ecs:CreateCluster', cluster, { ...request, 'ecs:fargate-ephemeral-storage-kms-key': 'other' }));
  assert.ok(!allowed('ecs:CreateCluster', cluster, { ...request, 'aws:ResourceTag/factory:s': 'other' }));
  assert.ok(allowed('ecs:DeleteCluster', cluster, owned));
  assert.ok(!allowed('ecs:DeleteCluster', cluster, request));
});

test('employees can discover and inspect a task revision through the regional AWS APIs', () => {
  for (const op of ['ecs:DescribeTaskDefinition', 'ecs:DescribeCapacityProviders', 'ecs:ListClusters', 'ecs:ListAccountSettings',
    'ecs:ListTaskDefinitions', 'ecs:ListTaskDefinitionFamilies', 'codebuild:ListProjects', 'codebuild:ListBuilds',
    'codebuild:ListCuratedEnvironmentImages']) {
    assert.ok(allowed(op, '*', { 'aws:RequestedRegion': region }), op);
    assert.ok(!allowed(op, '*', { 'aws:RequestedRegion': 'eu-west-1' }), op);
    assert.ok(!allowed(op, '*', {}), op);
  }
});

test('name-scoped reads work before tags propagate and exclude platform resources', () => {
  for (const [action, arn] of [['ecs:DescribeClusters', cluster], ['ecs:DescribeServices', service],
    ['ecs:DescribeTasks', task], ['ecs:ListTagsForResource', definition], ['codebuild:BatchGetProjects', code]]) {
    assert.ok(allowed(action, arn, {}));
    assert.ok(!allowed(action, arn.replace(prefix, 'platform-'), {}));
    assert.ok(!allowed(action, arn.replace(account, '222222222222'), {}));
  }
});

test('inspect generated service revisions and deployments only under the owned cluster and service', () => {
  for (const [action, kind] of [['DescribeServiceRevisions','service-revision'], ['DescribeServiceDeployments','service-deployment']]) {
    const child = service.replace(':service/', ':' + kind + '/') + '/123';
    assert.ok(allowed('ecs:' + action, child, {}));
    for (const other of [child.replace(prefix,'other-'), child.replace(prefix + 'socket','personal'),
      child.replace(account,'222222222222'), child.replace(region,'us-west-2')]) {
      assert.ok(!allowed('ecs:' + action, other, owned));
    }
  }
});

test('broad ECS operations apply only to owned application ARNs', () => {
  assert.ok(statements.some(s => s.Action === 'ecs:*' && s.Effect === 'Allow'));
  const deployment = service.replace(':service/', ':service-deployment/') + '/123';
  for (const [action, arn] of [['UpdateCluster', cluster], ['UpdateClusterSettings', cluster], ['ListServiceDeployments', service],
    ['DescribeExpressGatewayService', service],
    ['StopServiceDeployment', deployment], ['GetTaskProtection', task],
    ['UpdateTaskProtection', task], ['StopTask', task], ['DeleteTaskDefinitions', definition]]) {
    assert.ok(allowed('ecs:' + action, arn, owned), action);
    for (const key of Object.keys(owned)) {
      assert.ok(!allowed('ecs:' + action, arn, { ...owned, [key]: undefined }));
      assert.ok(!allowed('ecs:' + action, arn, { ...owned, [key]: 'another-project' }));
    }
    for (const other of [arn.replace(prefix, 'employee-'), arn.replace(prefix + 'socket', 'personal'),
      arn.replace(region, 'us-west-2'), arn.replace(account, '222222222222')]) {
      if (other !== arn) assert.ok(!allowed('ecs:' + action, other, owned));
    }
  }
  for (const action of ['StartTask', 'ExecuteCommand',
    'CreateExpressGatewayService', 'UpdateExpressGatewayService', 'DeleteExpressGatewayService',
    'CreateTaskSet', 'UpdateTaskSet',
    'UpdateServicePrimaryTaskSet', 'RegisterContainerInstance', 'DeregisterContainerInstance', 'SubmitTaskStateChange',
    'PutClusterCapacityProviders', 'UntagResource', 'TagResource']) {
    for (const arn of [cluster, task, service, definition]) {
      assert.ok(!allowed('ecs:' + action, arn, { ...owned, ...request, 'ecs:task-definition': definition }), action);
    }
  }
  for (const action of ['PutAccountSettingDefault', 'PutAccountSetting', 'DeleteAccountSetting']) {
    assert.ok(!allowed('ecs:' + action, '*', owned));
  }
});

test('new ECS services and tasks require the matching creation action, workload ARN and all ownership tags', () => {
  for (const [create, arn, other] of [['CreateService', service, task], ['RunTask', task, service]]) {
    const context = { ...request, 'ecs:CreateAction': create };
    const tag = (resource, values) => allowed('ecs:TagResource', resource, values);
    assert.ok(tag(arn, context), create);
    for (const key of Object.keys(context)) {
      assert.ok(!tag(arn, { ...context, [key]: undefined }), key);
      assert.ok(!tag(arn, { ...context, [key]: 'other' }), key);
    }
    for (const foreign of [other, arn.replace(prefix, 'employee-'), arn.replace(account, '222222222222'),
      arn.replace(region, 'eu-west-1'), arn.replace(prefix + 'socket', 'personal')]) {
      if (foreign !== arn) assert.ok(!tag(foreign, context), create);
    }
    assert.ok(!tag(arn, { ...request, ...owned }));
  }
});

test('direct service and standalone task placement exclude foreign clusters and revisions', () => {
  // Owned placement is a separate positive release requirement. These
  // protected fixtures are neither a substitute nor permission to bypass it.
  const local = { ...owned, ...request, 'ecs:cluster': cluster, 'ecs:task-definition': definition };
  const foreign = arn => arn.replace(prefix, 'platform-');
  for (const action of ['ecs:CreateService', 'ecs:UpdateService']) {
    assert.ok(!allowed(action, foreign(service), { ...local, 'ecs:cluster': foreign(cluster) }));
    assert.ok(!allowed(action, service, { ...local, 'ecs:task-definition': foreign(definition) }));
  }
  assert.ok(!allowed('ecs:RunTask', foreign(definition), { ...local, 'ecs:task-definition': foreign(definition) }));
  assert.ok(!allowed('ecs:RunTask', definition, { ...local, 'ecs:cluster': foreign(cluster) }));
});

test('direct service deployment requires the owned cluster and service, and only accepts a project revision', () => {
  const policy = statements;
  const binding = { 'ecs:cluster':cluster, 'ecs:task-definition':definition };
  const grant = (action, resource, context) => allowed('ecs:' + action, resource, context, policy);
  for (const [op, required] of [['CreateService',request], ['UpdateService',owned]]) {
    const values = { ...required, ...binding };
    assert.ok(grant(op, service, values));
    for (const key of Object.keys(required)) {
      assert.ok(!grant(op, service, { ...values, [key]:undefined }));
      assert.ok(!grant(op, service, { ...values, [key]:'another-project' }));
    }
    for (const change of [s => s.replace(prefix, 'platform-'), s => s.replace(region, 'eu-west-1'),
      s => s.replace(account, '222222222222')]) {
      assert.ok(!grant(op, change(service), values));
      assert.ok(!grant(op, service, { ...values, 'ecs:cluster':change(cluster) }));
      assert.ok(!grant(op, service, { ...values, 'ecs:task-definition':change(definition) }));
    }
    assert.ok(!grant(op, service.replace(prefix + 'socket', 'other'), values));
    for (const key of ['enable-service-connect','enable-vpc-lattice','namespace']) {
      assert.ok(!grant(op, service, { ...values, ['ecs:' + key]:'true' }));
    }
  }
  assert.ok(!grant('CreateService', service, { ...request, 'ecs:cluster':cluster }));
  assert.ok(!grant('CreateService', service, { ...request, ...binding, 'aws:ResourceTag/factory:s':'foreign' }));
  // A scale-only update carries no task-definition condition key.
  assert.ok(grant('UpdateService', service, { ...owned, 'ecs:cluster':cluster }));
  assert.ok(!grant('UpdateService', service, request));
  for (const op of ['DescribeServices','DescribeExpressGatewayService','ListServiceDeployments',
    'ContinueServiceDeployment','StopServiceDeployment','DeleteService']) {
    assert.ok(grant(op, service, owned));
    assert.ok(!grant(op, service.replace(prefix, 'platform-'), owned));
  }
});

test('standalone launches require a tagged workload revision, workload cluster and tagged task', () => {
  const policy = statements;
  const launch = { ...request, ...owned, 'ecs:cluster':cluster };
  const run = (revision, context) => allowed('ecs:RunTask', revision, context, policy);
  assert.ok(run(definition, launch));
  for (const key of Object.keys(launch)) {
    assert.ok(!run(definition, { ...launch, [key]:undefined }));
    assert.ok(!run(definition, { ...launch, [key]:'other' }));
  }
  for (const change of [s => s.replace(prefix, 'employee-'), s => s.replace(region, 'eu-west-1'),
    s => s.replace(account, '222222222222')]) {
    assert.ok(!run(change(definition), launch));
    assert.ok(!run(definition, { ...launch, 'ecs:cluster':change(cluster) }));
  }
  assert.ok(!run(definition.replace(':1',''), launch));
  for (const [op, resource, context] of [
    ['RunTask',definition,launch], ['CreateService',service,{ ...request, 'ecs:cluster':cluster, 'ecs:task-definition':definition }],
    ['UpdateService',service,{ ...owned, 'ecs:cluster':cluster }],
  ]) {
    for (const key of ['enable-execute-command','enable-ebs-volumes','capacity-provider']) {
      assert.ok(!allowed('ecs:' + op, resource, { ...context, ['ecs:' + key]:'true' }, policy), key);
    }
  }
  for (const [op, resource] of [['DeregisterTaskDefinition','*'],['StartTask',definition],['ExecuteCommand',task],
    ['CreateExpressGatewayService',service],['RegisterContainerInstance',cluster],['PutClusterCapacityProviders',cluster],
    ['TagResource',service],['UntagResource',service]]) {
    assert.ok(!allowed('ecs:' + op, resource, launch, policy), op);
  }
});

test('capacity strategies admit built-ins and reject all mixed or foreign provider references', () => {
  const binding = { 'ecs:cluster':cluster, 'ecs:task-definition':definition };
  const roles = [['CreateCluster',cluster,request], ['UpdateCluster',cluster,owned],
    ['PutClusterCapacityProviders',cluster,owned], ['CreateService',service,{ ...request, ...binding }],
    ['UpdateService',service,{ ...owned, ...binding }], ['RunTask',definition,{ ...owned, ...request, ...binding }]];
  const onDemand = arn('ecs','capacity-provider/FARGATE');
  const spot = arn('ecs','capacity-provider/FARGATE_SPOT');
  for (const [action, resource, context] of roles) {
    const use = values => allowed('ecs:' + action, resource, { ...context, 'ecs:capacity-provider':values });
    assert.ok(use([onDemand,spot]), action);
    assert.ok(!use([onDemand,arn('ecs','capacity-provider/personal')]), action);
    assert.ok(!use([spot.replace(account,'222222222222')]), action);
    assert.ok(!use([spot.replace(region,'eu-west-1')]), action);
  }
  assert.ok(!allowed('ecs:UpdateCluster',cluster,{ ...owned, 'ecs:namespace':'external' }));
  assert.ok(!allowed('ecs:UpdateCluster',cluster,{ ...owned, 'ecs:fargate-ephemeral-storage-kms-key':'external' }));
  assert.ok(!allowed('ecs:PutClusterCapacityProviders',cluster,owned));
});

test('employees choose compute compatibility on tagged, unprivileged application revisions', () => {
  const context = { ...request, 'ecs:compute-compatibility': ['FARGATE'] };
  assert.ok(allowed('ecs:RegisterTaskDefinition', definition, context));
  assert.ok(allowed('ecs:TagResource', definition, { 'ecs:CreateAction': 'RegisterTaskDefinition' }));
  assert.ok(!allowed('ecs:TagResource', definition, context));
  for (const values of [undefined, [], ['FARGATE', 'EC2'], ['MANAGED_INSTANCES']]) {
    assert.ok(allowed('ecs:RegisterTaskDefinition', definition, { ...context, 'ecs:compute-compatibility': values }));
  }
  for (const key of Object.keys(request)) assert.ok(!allowed('ecs:RegisterTaskDefinition', definition, { ...context, [key]: undefined }));
  assert.ok(!allowed('ecs:RegisterTaskDefinition', definition, { ...context, 'ecs:privileged': 'true' }));
  assert.ok(!allowed('ecs:RegisterTaskDefinition', definition.replace(prefix, 'platform-'), context));
  for (const [action, resource] of [['StopTask', task], ['DeleteService', service]]) {
    assert.ok(allowed('ecs:' + action, resource, owned));
    assert.ok(!allowed('ecs:' + action, resource, request));
    assert.ok(!allowed('ecs:' + action, resource.replace(prefix, 'platform-'), owned));
  }
  assert.ok(!allowed('ecs:DeleteService', service.replace(prefix + 'socket', 'platform'), owned));
  for (const action of ['ecs:ListTasks', 'ecs:ListServices']) {
    assert.ok(allowed(action, '*', { 'ecs:cluster': cluster }));
    assert.ok(!allowed(action, '*', { 'ecs:cluster': cluster.replace(prefix, 'platform-') }));
    assert.ok(!allowed(action, '*', {}));
  }
});

test('owned inactive revision deletion never authorizes regional deregistration', () => {
  assert.ok(allowed('ecs:DeleteTaskDefinitions',definition,owned));
  assert.ok(!allowed('ecs:DeleteTaskDefinitions',definition.replace(prefix,'platform-'),owned));
  assert.ok(!allowed('ecs:DeregisterTaskDefinition','*',{'aws:RequestedRegion':region}));
});

test('workload logs require the reserved group name and protected ownership tags', () => {
  for (const path of ['/aws/codebuild/', '/ecs/']) {
    const group = arn('logs', 'log-group:' + path + prefix + 'build');
    assert.ok(allowed('logs:CreateLogGroup', group, request));
    assert.ok(!allowed('logs:CreateLogGroup', group, {}));
    assert.ok(allowed('logs:TagResource', group, request));
    assert.ok(!allowed('logs:TagResource', group, { ...request, 'aws:ResourceTag/factory:s': 'other' }));
    assert.ok(!allowed('logs:TagResource', group, { ...owned, 'aws:RequestTag/factory:s': 'other' }));
    assert.ok(!allowed('logs:UntagResource', group, owned));
    for (const op of ['DescribeLogStreams', 'ListTagsForResource', 'ListTagsLogGroup']) {
      assert.ok(allowed('logs:' + op, group, {}));
      assert.ok(!allowed('logs:' + op, group.replace(prefix, 'platform-'), owned));
    }
    for (const op of ['DeleteLogGroup', 'FilterLogEvents', 'PutRetentionPolicy']) {
      assert.ok(allowed('logs:' + op, group, owned));
      assert.ok(!allowed('logs:' + op, group, request));
    }
    const stream = group + ':log-stream:build';
    for (const action of ['CreateLogStream', 'PutLogEvents', 'GetLogEvents', 'DeleteLogStream']) {
      assert.ok(allowed('logs:' + action, stream, {}), action);
      assert.ok(!allowed('logs:' + action, stream.replace(prefix, 'other'), owned));
    }
  }
});
