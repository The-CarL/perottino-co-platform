import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { validDenials } from '../src/aws-denials.mjs';
import { projectBalancerPrefix } from '../src/project-balancer-prefix.mjs';
import { createProjectEcs } from '../src/project-ecs.mjs';

const account = '111111111111', region = 'us-east-1', project = '11111111-1111-4111-8111-111111111111';
const scope = project + '-dev', prefix = 'factory-' + scope + '-r-work-';
const owner = { 'factory:s': scope, 'perottino:assessment': scope, 'perottino:purpose': 'project-workload' };
const labels = { ...owner, 'factory:managed-by': 'engineering-factory', 'factory:provenance-version': '1',
  'factory:source-repo': 'org/projects', 'factory:repo-name': 'projects', 'factory:project-name': 'company',
  'factory:owner': 'example', 'factory:project-id': project, 'factory:environment': 'dev' };
const iam = 'arn:aws:iam::' + account + ':';
const env = { AWS_REGION: region, PEROTTINO_SCOPE: scope, PEROTTINO_PROJECT_AWS_PREFIX: prefix,
  PEROTTINO_PROJECT_AWS_TAGS: JSON.stringify(labels), PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN: iam + 'policy/FactoryBoundary',
  PEROTTINO_PROJECT_ROLE_POLICY_ARN: iam + 'policy/factory/' + scope + '/perottino-co-dev-application-runtime-1234567890abcdef' };
const role = iam + 'role/factory/' + scope + '/work/' + prefix + 'e1234567';
const ecs = 'arn:aws:ecs:' + region + ':' + account + ':';
const elb = 'arn:aws:elasticloadbalancing:' + region + ':' + account + ':';
const cluster = prefix + 'web', service = prefix + 'socket';
const clusterArn = ecs + 'cluster/' + cluster, serviceArn = ecs + 'service/' + cluster + '/' + service;
const taskDefinitionArn = ecs + 'task-definition/' + service + ':3';
const subnets = ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1'];
const securityGroups = ['sg-0123456789abcdef2'], VpcId = 'vpc-0123456789abcdef3';
const name = projectBalancerPrefix({ account, region, scope, prefix }) + 'socket';
const targetGroupArn = elb + 'targetgroup/' + name + '/1111111111111111';
const loadBalancerArn = elb + 'loadbalancer/app/' + name + '/2222222222222222';
const route = { targetGroupArn, containerName: 'web', containerPort: 8080 };
const config = { cluster, service, taskDefinitionArn, subnets, securityGroups, desiredCount: 1,
  agentId: 'employee-7', requestId: 'test-123' };
const create = { ...config, operation: 'create', branch: 'feature/site', author: 'Test Author', commit: 'a'.repeat(40) };
const update = { ...config, operation: 'update', desiredCount: 0 };
const deregister = { operation: 'deregister', taskDefinitionArn, agentId: config.agentId, requestId: config.requestId };
const taskArn = ecs + 'task/' + cluster + '/' + 'c'.repeat(32);
const newer = taskDefinitionArn.replace(/:3$/, ':4');
const ecsTags = () => Object.entries(owner).map(([key, value]) => ({ key, value }));
const tags = () => Object.entries(owner).map(([Key, Value]) => ({ Key, Value }));

function fixture(overrides = {}) {
  const task = { taskDefinitionArn, family: service, revision: 3, status: 'ACTIVE', requiresCompatibilities: ['FARGATE'],
    networkMode: 'awsvpc', taskRoleArn: role, executionRoleArn: role, cpu: '256', memory: '512',
    containerDefinitions: [{ name: 'web', essential: true, portMappings: [{ containerPort: 8080, protocol: 'tcp' }],
      image: account + '.dkr.ecr.' + region + '.amazonaws.com/' + service + '@sha256:' + 'b'.repeat(64) }] };
  const current = { serviceArn, clusterArn, serviceName: service, status: 'ACTIVE', launchType: 'FARGATE',
    taskDefinition: taskDefinitionArn, tags: ecsTags(), events: [{ message: 'provider detail' }] };
  const responses = {
    DescribeClusters: { clusters: [{ clusterArn, clusterName: cluster, status: 'ACTIVE', tags: ecsTags() }] },
    DescribeTaskDefinition: { taskDefinition: task, tags: ecsTags() },
    ListClusters: { clusterArns: [clusterArn] },
    ListServices: { serviceArns: [] },
    ListTasks: { taskArns: [] },
    DescribeTasks: { tasks: [{ taskArn, clusterArn, taskDefinitionArn, lastStatus: 'PENDING' }] },
    DeregisterTaskDefinition: { taskDefinition: { ...task, status: 'INACTIVE' } },
    DescribeServices: { services: [current] },
    DescribeVpcs: { Vpcs: [{ VpcId, OwnerId: account, Tags: tags() }] },
    DescribeSubnets: { Subnets: subnets.map(SubnetId => ({ SubnetId, VpcId, OwnerId: account, Tags: tags() })) },
    DescribeSecurityGroups: { SecurityGroups: securityGroups.map(GroupId => ({ GroupId, VpcId, OwnerId: account, Tags: tags() })) },
    DescribeTargetGroups: { TargetGroups: [{ TargetGroupArn: targetGroupArn, TargetType: 'ip', VpcId,
      LoadBalancerArns: [loadBalancerArn] }] },
    DescribeTags: { TagDescriptions: [targetGroupArn, loadBalancerArn].map(ResourceArn => ({ ResourceArn, Tags: tags() })) },
    CreateService: { service: current }, UpdateService: { service: current },
  };
  const calls = new Map();
  const client = { async send(command) {
    const op = command.constructor.name.replace(/Command$/, '');
    assert.ok(Object.hasOwn(responses, op), op);
    calls.set(op, command.input);
    if (responses[op] instanceof Error) throw responses[op];
    if (typeof responses[op] === 'function') return responses[op](command.input);
    return responses[op];
  } };
  const run = createProjectEcs({ ...env, ...overrides }, { ecs: client, ec2: client, elb: client });
  return { calls, responses, run };
}

test('installed ECS roles work directly and in checked placement without swapping their privileges', async () => {
  const path = iam + 'role/factory/' + scope + '/work/';
  const execution = path + 'launch', runtime = path + 'runtime';
  const installed = { PEROTTINO_PROJECT_ECS_EXECUTION_ROLE_ARN: execution, PEROTTINO_PROJECT_ECS_TASK_ROLE_ARN: runtime };
  for (const wrong of [undefined, execution, role, runtime.replace(account,'222222222222'), runtime + '/other', '*']) {
    assert.throws(() => fixture({ ...installed, PEROTTINO_PROJECT_ECS_TASK_ROLE_ARN: wrong }), /installed ECS/);
  }
  for (const [executionRoleArn, taskRoleArn, allowed] of [
    [execution, runtime, true], [execution, undefined, true], [role, role, true],
    [runtime, execution, false], [execution, execution, false], [runtime, runtime, false],
    [undefined, runtime, false], [execution, path + 'other', false],
  ]) {
    const { run, responses, calls } = fixture(installed);
    Object.assign(responses.DescribeTaskDefinition.taskDefinition, { executionRoleArn, taskRoleArn });
    if (allowed) await run(create);
    else await assert.rejects(run(create), { code: 'ECS_TASK' });
    assert.equal(calls.has('CreateService'), allowed);
  }
});

test('create an owned Fargate service with an exact revision, verified routing and release tags', async () => {
  const { run, calls } = fixture();
  const result = await run({ ...create, ...route });
  assert.deepEqual(result, { serviceArn, taskDefinitionArn, desiredCount: 1, state: 'submitted' });
  assert.deepEqual(calls.get('DescribeClusters'), { clusters: [clusterArn], include: ['TAGS'] });
  assert.deepEqual(calls.get('DescribeTaskDefinition'), { taskDefinition: taskDefinitionArn, include: ['TAGS'] });
  assert.deepEqual(calls.get('DescribeVpcs').VpcIds, [VpcId]);
  assert.deepEqual(calls.get('DescribeSubnets').SubnetIds, subnets);
  assert.deepEqual(calls.get('DescribeSecurityGroups').GroupIds, securityGroups);
  assert.deepEqual(calls.get('DescribeTargetGroups').TargetGroupArns, [targetGroupArn]);
  assert.deepEqual(calls.get('DescribeTags').ResourceArns, [targetGroupArn, loadBalancerArn]);
  const command = calls.get('CreateService');
  assert.equal(command.cluster, clusterArn);
  // CreateService accepts at most 36 printable, non-space ASCII characters.
  assert.match(command.clientToken, /^[!-~]{1,36}$/);
  assert.equal(command.serviceName, service);
  assert.equal(command.launchType, 'FARGATE');
  assert.equal(command.taskDefinition, taskDefinitionArn);
  assert.equal(command.desiredCount, 1);
  assert.equal(command.propagateTags, 'SERVICE');
  assert.deepEqual(command.loadBalancers, [route]);
  assert.deepEqual(command.networkConfiguration.awsvpcConfiguration, { subnets, securityGroups, assignPublicIp: 'ENABLED' });
  assert.ok(!command.role && !command.enableExecuteCommand);
  const applied = Object.fromEntries(command.tags.map(t => [t.key, t.value]));
  for (const [key, value] of Object.entries(labels)) assert.equal(applied[key], value, key);
  assert.equal(applied['factory:source-commit'], create.commit);
  assert.equal(applied['factory:source-branch'], create.branch);
  assert.equal(applied['factory:source-author'], create.author);
  assert.equal(applied['factory:created-by'], create.agentId);
  assert.equal(applied['factory:creation-run-id'], create.requestId);
});

test('an existing owned service can scale to zero without a load balancer', async () => {
  const { run, calls } = fixture();
  assert.deepEqual(await run(update), { serviceArn, taskDefinitionArn, desiredCount: 0, state: 'submitted' });
  assert.deepEqual(calls.get('DescribeServices'), { cluster: clusterArn, services: [serviceArn], include: ['TAGS'] });
  assert.ok(!calls.has('CreateService') && !calls.has('DescribeTargetGroups'));
  const command = calls.get('UpdateService');
  assert.equal(command.cluster, clusterArn);
  assert.equal(command.service, serviceArn);
  assert.equal(command.desiredCount, 0);
  assert.equal(command.taskDefinition, taskDefinitionArn);
  assert.deepEqual(command.loadBalancers, []);
  assert.ok(!command.tags && !command.role && !command.enableExecuteCommand);
});

test('update can bind an owned network load balancer without granting the app a task role', async () => {
  const { run, responses, calls } = fixture();
  const network = loadBalancerArn.replace('/app/', '/net/');
  responses.DescribeTargetGroups.TargetGroups[0].LoadBalancerArns = [network];
  responses.DescribeTags.TagDescriptions[1].ResourceArn = network;
  delete responses.DescribeTaskDefinition.taskDefinition.taskRoleArn;
  await run({ ...update, ...route, desiredCount: 2 });
  assert.deepEqual(calls.get('DescribeTags').ResourceArns, [targetGroupArn, network]);
  assert.deepEqual(calls.get('UpdateService').loadBalancers, [route]);
});

test('reject malformed or out-of-scope requests before any provider call', async () => {
  const { run, calls } = fixture();
  for (const bad of [
    { cluster: 'employees' }, { service: 'existing' }, { service: prefix + 'a/b' },
    { taskDefinitionArn: taskDefinitionArn.replace(account, '222222222222') },
    { taskDefinitionArn: taskDefinitionArn.replace(region, 'us-west-2') },
    { taskDefinitionArn: taskDefinitionArn.replace(service, prefix + 'a'.repeat(256)) },
    { taskDefinitionArn: taskDefinitionArn.replace(prefix, '') }, { taskDefinitionArn: taskDefinitionArn.slice(0, -2) },
    { operation: 'delete' }, { role }, { launchType: 'EC2' }, { enableExecuteCommand: true },
    { subnets: [] }, { subnets: ['other'] }, { subnets: [subnets[0], subnets[0]] },
    { securityGroups: [] }, { securityGroups: ['default'] }, { securityGroups: [...securityGroups, ...securityGroups] },
    { desiredCount: -1 }, { desiredCount: 1.5 }, { desiredCount: 5001 },
    { commit: 'latest' }, { branch: 'bad branch' }, { author: '' },
    { targetGroupArn }, { containerName: 'web', containerPort: 8080 }, { ...route, containerPort: 65536 },
    { ...route, targetGroupArn: targetGroupArn.replace(name, 'shared') },
    { ...route, targetGroupArn: targetGroupArn.replace(account, '222222222222') },
  ]) {
    await assert.rejects(run({ ...create, ...bad }), { status: 400, code: 'ECS_INPUT' }, JSON.stringify(bad));
  }
  assert.equal(calls.size, 0);
});

test('verify ownership, identity and placement of every dependency before updating the service', async () => {
  for (const change of [
    r => r.DescribeClusters.clusters[0].tags.pop(),
    r => r.DescribeClusters.clusters[0].clusterArn += 'other',
    r => r.DescribeTaskDefinition.tags.pop(),
    r => r.DescribeTaskDefinition.taskDefinition.taskDefinitionArn += '0',
    r => r.DescribeTaskDefinition.taskDefinition.status = 'INACTIVE',
    r => r.DescribeTaskDefinition.taskDefinition.requiresCompatibilities = ['EC2'],
    r => r.DescribeTaskDefinition.taskDefinition.networkMode = 'host',
    r => r.DescribeTaskDefinition.taskDefinition.containerDefinitions[0].portMappings = [],
    r => r.DescribeTaskDefinition.taskDefinition.containerDefinitions[0].portMappings[0].containerPort = 9999,
    r => r.DescribeTaskDefinition.taskDefinition.executionRoleArn = iam + 'role/employee',
    r => r.DescribeTaskDefinition.taskDefinition.taskRoleArn = iam + 'role/employee',
    r => r.DescribeTaskDefinition.taskDefinition.taskRoleArn = role.replace('e1234567', 'l1234567'),
    r => r.DescribeServices.services[0].tags.pop(),
    r => r.DescribeServices.services[0].launchType = 'EC2',
    r => r.DescribeServices.services[0].serviceArn += 'other',
    r => r.DescribeVpcs.Vpcs[0].Tags.pop(),
    r => r.DescribeVpcs.Vpcs[0].OwnerId = '222222222222',
    r => r.DescribeSubnets.Subnets[1].Tags.pop(),
    r => r.DescribeSubnets.Subnets.pop(),
    r => r.DescribeSubnets.Subnets[1].SubnetId = subnets[0],
    r => r.DescribeSecurityGroups.SecurityGroups[0].Tags.pop(),
    r => r.DescribeSecurityGroups.SecurityGroups[0].VpcId = 'vpc-aaaaaaaaaaaaaaaaa',
    r => r.DescribeTargetGroups.TargetGroups[0].TargetType = 'instance',
    r => r.DescribeTargetGroups.TargetGroups[0].TargetGroupArn += '0',
    r => r.DescribeTargetGroups.TargetGroups[0].VpcId = 'vpc-aaaaaaaaaaaaaaaaa',
    r => r.DescribeTargetGroups.TargetGroups[0].LoadBalancerArns = [loadBalancerArn.replace(name, 'platform')],
    r => r.DescribeTargetGroups.TargetGroups[0].LoadBalancerArns = [],
    r => r.DescribeTags.TagDescriptions[0].Tags.pop(),
    r => r.DescribeTags.TagDescriptions[1].Tags.pop(),
    r => r.DescribeTags.TagDescriptions.pop(),
  ]) {
    const { run, responses, calls } = fixture();
    change(responses);
    await assert.rejects(run({ ...update, ...route }), { status: 409 }, String(change));
    assert.ok(!calls.has('UpdateService') && !calls.has('CreateService'), String(change));
  }
});

test('provider denials and uncertain results expose no raw provider detail', async () => {
  const error = name => Object.assign(new Error('provider detail'), { name, detail: 'provider detail' });
  for (const [op, response, status, code] of [
    ['DescribeSubnets', error('TimeoutError'), 409, 'ECS_READ'],
    ['DescribeSubnets', error('AccessDeniedException'), 403, 'ECS_DENIED'],
    ['DescribeTargetGroups', error('AccessDenied'), 403, 'ECS_DENIED'],
    ['CreateService', error('AccessDeniedException'), 403, 'ECS_DENIED'],
    ['CreateService', error('TimeoutError'), 409, 'ECS_UNKNOWN'],
    ['CreateService', error('ConflictException'), 409, 'ECS_UNKNOWN'],
    ['CreateService', { service: { serviceArn, clusterArn, taskDefinition: taskDefinitionArn + '0' } }, 409, 'ECS_UNKNOWN'],
    ['CreateService', { service: { serviceArn: 'provider detail' } }, 409, 'ECS_UNKNOWN'],
  ]) {
    const { run, responses, calls } = fixture();
    responses[op] = response;
    await assert.rejects(run({ ...create, ...route }), e => {
      assert.equal(e.status, status);
      assert.equal(e.code, code);
      assert.doesNotMatch(e.message + JSON.stringify(e), /provider detail|arn:aws/);
      if (code === 'ECS_DENIED') {
        const service = { DescribeSubnets: 'ec2', DescribeTargetGroups: 'elasticloadbalancing', CreateService: 'ecs' }[op];
        assert.equal(e.awsDenial.action, service + ':' + op);
        assert.equal(e.awsDenial.reasonCode, 'access_denied');
        assert.match(e.awsDenial.resourceId, /^aws-[a-f0-9]{16}$/);
      }
      return true;
    });
    assert.equal(calls.has('CreateService'), op === 'CreateService');
  }
});

test('deregister only the requested revision and never disclose its container configuration', async () => {
  for (const agentId of ['owner', deregister.agentId]) {
    const { run, responses, calls } = fixture();
    const otherCluster = ecs + 'cluster/employees';
    responses.ListClusters = ({nextToken}) => nextToken === 'next'
      ? {clusterArns: [clusterArn]} : {clusterArns: [otherCluster], nextToken: 'next'};
    responses.ListServices = { serviceArns: [serviceArn] };
    responses.DescribeServices.services[0].taskDefinition = newer;
    responses.ListTasks = { taskArns: [taskArn] };
    responses.DescribeTasks.tasks[0].taskDefinitionArn = newer;
    delete responses.DescribeTaskDefinition.taskDefinition.taskRoleArn;
    assert.deepEqual(await run({ ...deregister, agentId }), { taskDefinitionArn, state: 'inactive' });
    assert.deepEqual(calls.get('DescribeTaskDefinition'), { taskDefinition: taskDefinitionArn, include: ['TAGS'] });
    assert.deepEqual(calls.get('DescribeClusters'), { clusters: [clusterArn], include: ['TAGS'] });
    assert.equal(calls.get('ListServices').cluster, clusterArn);
    assert.equal(calls.get('ListTasks').family, service);
    assert.equal(calls.get('ListTasks').desiredStatus, 'RUNNING');
    assert.deepEqual(calls.get('DescribeTasks'), { cluster: clusterArn, tasks: [taskArn] });
    assert.deepEqual(calls.get('DeregisterTaskDefinition'), { taskDefinition: taskDefinitionArn });
    assert.doesNotMatch(JSON.stringify([...calls]), /employees|containerDefinitions/);
    calls.clear();
    responses.DescribeTaskDefinition.taskDefinition.status = 'INACTIVE';
    assert.deepEqual(await run({ ...deregister, agentId }), { taskDefinitionArn, state: 'inactive' });
    assert.deepEqual([...calls.keys()], ['DescribeTaskDefinition']);
  }
});

test('deregister rejects additional fields and any ambiguous or foreign identity before reading ECS', async () => {
  const { run, calls } = fixture();
  for (const bad of [
    { agentId: undefined }, { requestId: '' }, { taskDefinitionArn: undefined },
    { cluster }, { service }, { force: true }, { role }, { commit: create.commit }, { desiredCount: 0 },
    ...[service, service + ':3', taskDefinitionArn.slice(0, -2), taskDefinitionArn + '*',
      taskDefinitionArn.replace(region, 'us-west-2'), taskDefinitionArn.replace(account, '222222222222'),
      taskDefinitionArn.replace(prefix, ''), taskDefinitionArn.replace(service, prefix),
      taskDefinitionArn.replace(/:3$/, ':03'), taskDefinitionArn.replace(/:3$/, ':0'),
    ].map(taskDefinitionArn => ({taskDefinitionArn})),
  ]) await assert.rejects(run({ ...deregister, ...bad }), { status: 400, code: 'ECS_INPUT' }, JSON.stringify(bad));
  assert.equal(calls.size, 0);
});

test('retirement works after cluster removal and revalidates ownership at the end of discovery', async () => {
  for (const changed of [false, true]) {
    const { run, responses, calls } = fixture();
    responses.ListClusters = () => {
      if (changed) responses.DescribeTaskDefinition.tags[0].value = 'different-project';
      return { clusterArns: [ecs + 'cluster/employees'] };
    };
    if (changed) await assert.rejects(run(deregister), { code: 'ECS_TASK' });
    else assert.deepEqual(await run(deregister), { taskDefinitionArn, state: 'inactive' });
    assert.equal(calls.has('DeregisterTaskDefinition'), !changed);
    assert.ok(!calls.has('DescribeClusters') && !calls.has('ListServices') && !calls.has('ListTasks'));
  }
});

test('deregister verifies exact family, revision, Fargate roles and every ownership tag, including on replay', async () => {
  for (const bad of [
    { family: prefix + 'other' }, { taskDefinitionArn: newer }, { revision: 4 }, { revision: '3' },
    { status: 'DELETE_IN_PROGRESS' }, { networkMode: 'bridge' },
    { requiresCompatibilities: ['FARGATE','EC2'] }, { executionRoleArn: undefined },
    { executionRoleArn: role.replace(account, '222222222222') }, { taskRoleArn: iam + 'role/employees' },
    { taskRoleArn: role.replace('e1234567', 'l1234567') }, { taskRoleArn: '' },
  ]) {
    const { run, responses, calls } = fixture();
    Object.assign(responses.DescribeTaskDefinition.taskDefinition, bad);
    await assert.rejects(run(deregister), { code: 'ECS_TASK' }, JSON.stringify(bad));
    assert.deepEqual([...calls.keys()], ['DescribeTaskDefinition']);
  }
  for (const tag of ecsTags()) {
    for (const tags of [ecsTags().filter(t => t.key !== tag.key), [...ecsTags(), { key: tag.key, value: 'other' }]]) {
      const { run, responses, calls } = fixture();
      responses.DescribeTaskDefinition.tags = tags;
      responses.DescribeTaskDefinition.taskDefinition.status = 'INACTIVE';
      await assert.rejects(run(deregister), { code: 'ECS_TASK' });
      assert.deepEqual([...calls.keys()], ['DescribeTaskDefinition']);
    }
  }
});

test('deregister blocks scaled-down services, rolling deployments, task sets and pending tasks across pages', async () => {
  for (const reference of ['service', 'deployments', 'taskSets', 'task']) {
    const { run, responses, calls } = fixture();
    const current = responses.DescribeServices.services[0];
    current.desiredCount = 0;
    if (reference !== 'service') current.taskDefinition = newer;
    if (['deployments', 'taskSets'].includes(reference)) current[reference] = [{ taskDefinition: taskDefinitionArn }];
    responses.ListServices = ({ nextToken }) => nextToken ? { serviceArns: [serviceArn] } :
      { serviceArns: [], nextToken: 'services' };
    responses.ListTasks = ({ nextToken }) => nextToken ? { taskArns: [taskArn] } :
      { taskArns: [], nextToken: 'tasks' };
    await assert.rejects(run(deregister), { status: 409, code: 'ECS_IN_USE' }, reference);
    assert.ok(!calls.has('DeregisterTaskDefinition'));
  }
});

test('incomplete, foreign or stalled project inventory blocks retirement', async () => {
  for (const change of [
    r => r.ListClusters.clusterArns.push(clusterArn.replace(region,'us-west-2')),
    r => r.ListClusters = {clusterArns: [], nextToken: 'loop'},
    r => r.DescribeClusters.clusters[0].tags.pop(),
    r => r.ListServices = {},
    r => r.ListServices.serviceArns = [serviceArn.replace(cluster, 'employees')],
    r => r.DescribeServices.failures = [{ reason: 'MISSING' }],
    r => r.DescribeServices.services[0].tags.pop(),
    r => r.DescribeServices.services[0].clusterArn = 'other',
    r => r.DescribeServices.services[0].deployments = [{}],
    r => r.ListTasks.taskArns = [taskArn.replace(cluster, 'employees')],
    r => r.DescribeTasks.tasks = [],
    r => r.DescribeTasks.tasks[0].clusterArn = 'other',
  ]) {
    const { run, responses, calls } = fixture();
    responses.ListServices.serviceArns = [serviceArn];
    responses.DescribeServices.services[0].taskDefinition = newer;
    responses.ListTasks.taskArns = [taskArn];
    responses.DescribeTasks.tasks[0].taskDefinitionArn = newer;
    change(responses);
    await assert.rejects(run(deregister), { code: 'ECS_REFERENCES' }, String(change));
    assert.ok(!calls.has('DeregisterTaskDefinition'));
  }
});

test('deny diagnostics identify the actual AWS operation, revision, request and permission boundary safely', async () => {
  const awsRequestId = '11111111-2222-4444-8888-999999999999';
  for (const operation of ['DescribeTaskDefinition','ListClusters','ListServices','ListTasks','DeregisterTaskDefinition']) {
    const { run, responses, calls } = fixture();
    responses[operation] = Object.assign(new Error('denied on resource: * by permissions boundary. private payload'), {
      name: 'AccessDeniedException', $metadata: { requestId: awsRequestId },
    });
    await assert.rejects(run(deregister), error => {
      assert.equal(error.status, 403);
      assert.equal(error.code, 'ECS_DENIED');
      assert.ok(validDenials([error.awsDenial]));
      const target = operation === 'ListClusters' ? '*' : operation.startsWith('List') ? clusterArn : taskDefinitionArn;
      assert.deepEqual(error.awsDenial, {
        action: 'ecs:' + operation, reasonCode: 'permissions_boundary', resourceScope: '*', awsRequestId,
        resourceId: 'aws-' + createHash('sha256').update(target).digest('hex').slice(0,16),
      });
      assert.doesNotMatch(error.message + JSON.stringify(error), /private payload|arn:aws/);
      return true;
    });
    assert.equal(calls.has('DeregisterTaskDefinition'), operation === 'DeregisterTaskDefinition');
  }
});

test('unknown deregistration result needs reconciliation and never reports success', async () => {
  for (const response of [new Error('provider detail'), {}, { status: 'ACTIVE' }, { taskDefinitionArn: newer }, { revision: 7 }]) {
    const { run, responses } = fixture();
    if (response instanceof Error || !Object.keys(response).length) responses.DeregisterTaskDefinition = response;
    else Object.assign(responses.DeregisterTaskDefinition.taskDefinition, response);
    await assert.rejects(run(deregister), { status: 409, code: 'ECS_DEREGISTER_UNKNOWN' });
  }
});
