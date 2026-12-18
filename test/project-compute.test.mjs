import assert from 'node:assert/strict';
import test from 'node:test';
import { allows as evaluate } from './project-lifecycle-iam.mjs';
import { projectComputeStatements, projectEcsBrokerStatements } from '../infra/project-compute.mjs';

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
    assert.throws(() => projectEcsBrokerStatements({ ...options, ...bad }));
  }
  for (const { Effect, Action, Resource, Condition } of statements) {
    if (Effect === 'Deny') {
      for (const a of [Action].flat()) assert.match(a, /^ecs:[A-Za-z*]+$/);
      continue;
    }
    assert.equal(Effect, 'Allow');
    for (const a of [Action].flat()) assert.match(a, /^(?:(?:codebuild|ecs|logs):[A-Za-z]+|ecs:\*)$/);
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

test('project creation and per-build overrides constrain roles, sources, capacity and privilege', () => {
  const role = 'arn:aws:iam::' + account + ':role/factory/' + scope + '/work/' + prefix + 'ci';
  const build = { 'codebuild:serviceRole': role, 'codebuild:environment.type': 'LINUX_CONTAINER',
    'codebuild:environment.computeType': 'BUILD_GENERAL1_SMALL', 'codebuild:environment.privilegedMode': 'false',
    'codebuild:environment.image': 'aws/codebuild/standard:7.0' };
  const rejected = {
    'serviceRole': role.replace('/work/', '/platform/'), 'source.location': 'https://example.com/other.git',
    'source.auth.type': 'CODECONNECTIONS', 'source.insecureSsl': 'true', 'secondarySources': 'true',
    'environment.fleet.fleetArn': 'other', 'environment.type': 'LINUX_GPU_CONTAINER', 'environment.privilegedMode': 'true',
    'environment.registryCredential': 'true', 'environment.computeType': 'BUILD_GENERAL1_2XLARGE',
    'environment.image': 'other/repository', 'encryptionKey': 'alias/other',
  };
  for (const [action, required] of [['codebuild:CreateProject', request], ['codebuild:StartBuild', owned]]) {
    assert.ok(allowed(action, code, { ...required, ...build }));
    const installedRole = role.replace(prefix + 'ci', 'ApplicationCodeBuildRole-123456');
    assert.ok(allowed(action, code, { ...required, ...build, 'codebuild:serviceRole': installedRole }));
    for (const other of [installedRole.replace(scope, 'other'), installedRole.replace(account, '222222222222')]) {
      assert.ok(!allowed(action, code, { ...required, ...build, 'codebuild:serviceRole': other }));
    }
    for (const k of Object.keys(required)) assert.ok(!allowed(action, code, { ...build, ...required, [k]: undefined }));
    for (const [key, value] of Object.entries(rejected)) {
      assert.ok(!allowed(action, code, { ...build, ...required, ['codebuild:' + key]: value }), action + ' ' + key);
    }
  }
  for (const key of ['vpcConfig', 'vpcConfig.vpcId', 'buildBatchConfig', 'fileSystemLocations.location',
    'environment.computeConfiguration']) {
    assert.ok(!allowed('codebuild:CreateProject', code, { ...request, ...build, ['codebuild:' + key]: 'true' }), key);
  }
  assert.ok(allowed('codebuild:StartBuild', code, owned));
  for (const op of ['BatchGetBuilds', 'BatchDeleteBuilds', 'ListBuildsForProject', 'StopBuild', 'DeleteProject']) {
    assert.ok(allowed('codebuild:' + op, code, owned));
    assert.ok(!allowed('codebuild:' + op, code, request));
  }
  for (const op of ['UpdateProject', 'UpdateProjectVisibility', 'CreateWebhook', 'RetryBuild', 'StartBuildBatch',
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
  for (const op of ['ecs:DescribeTaskDefinition', 'ecs:ListClusters', 'ecs:ListAccountSettings',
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

test('broad ECS operations apply only to owned application ARNs', () => {
  assert.ok(statements.some(s => s.Action === 'ecs:*' && s.Effect === 'Allow'));
  const deployment = service.replace(':service/', ':service-deployment/') + '/123';
  const revision = service.replace(':service/', ':service-revision/') + '/123';
  for (const [action, arn] of [['UpdateClusterSettings', cluster], ['ListServiceDeployments', service],
    ['DescribeExpressGatewayService', service], ['DescribeServiceRevisions', revision],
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
    'UpdateCluster', 'PutClusterCapacityProviders', 'UntagResource', 'TagResource']) {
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

test('native placement is opt-in and applies only to the direct employee', () => {
  const binding = { 'ecs:cluster': cluster, 'ecs:task-definition': definition };
  for (const value of [undefined, false, 'true', 1]) {
    const policy = projectComputeStatements({ ...options, allowEcsPlacement:value });
    assert.deepEqual(policy, statements);
    assert.ok(!allowed('ecs:CreateService', service, { ...request, ...binding }, policy));
    assert.ok(!allowed('ecs:UpdateService', service, { ...owned, ...binding }, policy));
    assert.ok(!allowed('ecs:RunTask', definition, { ...owned, ...request, 'ecs:cluster':cluster }, policy));
  }
  assert.deepEqual(projectEcsBrokerStatements({ ...options, allowEcsPlacement:true }), projectEcsBrokerStatements(options));
});

test('direct service deployment requires the owned cluster and service, and only accepts a project revision', () => {
  const policy = projectComputeStatements({ ...options, allowEcsPlacement:true });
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
  const policy = projectComputeStatements({ ...options, allowEcsPlacement:true });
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
    ['UpdateCluster',cluster],['TagResource',service],['UntagResource',service]]) {
    assert.ok(!allowed('ecs:' + op, resource, launch, policy), op);
  }
  assert.ok(!allowed('ecs:RegisterTaskDefinition', definition,
    { ...request, 'ecs:compute-compatibility':['EC2','FARGATE'] }, policy));
});

test('employees register only tagged, unprivileged Fargate revisions and can operate their own services', () => {
  const context = { ...request, 'ecs:compute-compatibility': ['FARGATE'] };
  assert.ok(allowed('ecs:RegisterTaskDefinition', definition, context));
  assert.ok(allowed('ecs:TagResource', definition, { 'ecs:CreateAction': 'RegisterTaskDefinition' }));
  assert.ok(!allowed('ecs:TagResource', definition, context));
  for (const values of [undefined, [], ['FARGATE', 'EC2'], ['MANAGED_INSTANCES']]) {
    assert.ok(!allowed('ecs:RegisterTaskDefinition', definition, { ...context, 'ecs:compute-compatibility': values }));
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

test('direct revision registration and deletion are separate from regional retirement using the existing API', () => {
  const broker = projectEcsBrokerStatements(options);
  const local = { 'aws:RequestedRegion': region };
  assert.ok(allowed('ecs:RegisterTaskDefinition',definition,{...request,'ecs:compute-compatibility':['FARGATE']}));
  assert.ok(!allowed('ecs:DeregisterTaskDefinition','*',local));
  for (const action of ['ecs:ListClusters','ecs:DescribeTaskDefinition','ecs:DeregisterTaskDefinition']) {
    assert.ok(allowed(action,'*',local,broker));
    assert.ok(!allowed(action,'*',{},broker));
    assert.ok(!allowed(action,'*',{'aws:RequestedRegion':'us-west-2'},broker));
  }
  for (const action of ['ecs:ListServices','ecs:ListTasks']) {
    assert.ok(allowed(action,'*',{'ecs:cluster':cluster},broker));
    assert.ok(!allowed(action,'*',{'ecs:cluster':cluster.replace(prefix,'employee-')},broker));
  }
  assert.ok(allowed('ecs:DescribeTasks',task,{},broker));
  assert.ok(!allowed('ecs:DescribeTasks',task.replace(prefix,'personal-'),{},broker));
  assert.ok(allowed('ecs:DeleteTaskDefinitions',definition,owned));
  assert.ok(!allowed('ecs:DeleteTaskDefinitions',definition,request));
  assert.ok(!allowed('ecs:DeleteTaskDefinitions',definition,owned,broker));
});

test('broker placement grants require the application cluster, service, task revision and ownership tags', () => {
  const broker = projectEcsBrokerStatements(options);
  for (const [action, tags] of [['ecs:CreateService', request], ['ecs:UpdateService', owned]]) {
    const context = { ...tags, 'ecs:task-definition': definition };
    assert.ok(allowed(action, service, context, broker));
    assert.ok(!allowed(action, service.replace(prefix, 'platform-'), context, broker));
    assert.ok(!allowed(action, service.replace(prefix + 'socket', 'other'), context, broker));
    assert.ok(!allowed(action, service, { ...tags, 'ecs:task-definition': definition.replace(prefix, 'worker-') }, broker));
    for (const key of Object.keys(context)) assert.ok(!allowed(action, service, { ...context, [key]: undefined }, broker));
  }
  assert.ok(allowed('ecs:TagResource', service, { 'ecs:CreateAction': 'CreateService' }, broker));
  assert.ok(!allowed('ecs:TagResource', service, request, broker));
  assert.ok(!allowed('ecs:DescribeClusters', cluster.replace(prefix, 'platform-'), {}, broker));
  assert.ok(allowed('ecs:DescribeServices', service, {}, broker));
  for (const s of broker.filter(s => s.Resource === '*')) {
    if (s.Condition.ArnLike) {
      assert.deepEqual(s.Action,['ecs:ListServices','ecs:ListTasks']);
      assert.equal(s.Condition.ArnLike['ecs:cluster'],arn('ecs','cluster/'+prefix+'*'));
      continue;
    }
    assert.ok([s.Action].flat().every(a => /^(ecs|ec2|elasticloadbalancing):Describe/.test(a) ||
      ['ecs:ListClusters','ecs:DeregisterTaskDefinition'].includes(a)));
    assert.equal(s.Condition.StringEquals['aws:RequestedRegion'], region);
  }
  assert.deepEqual(broker.filter(s => s.Action === 'iam:PassRole'), [{ Effect: 'Allow', Action: 'iam:PassRole',
    Resource: 'arn:aws:iam::' + account + ':role/factory/' + scope + '/work/' + prefix + 'e???????',
    Condition: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } } }]);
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
