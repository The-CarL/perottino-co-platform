import { createHash } from 'node:crypto';
import { ECSClient, CreateServiceCommand, UpdateServiceCommand, DescribeServicesCommand, DeregisterTaskDefinitionCommand,
  DescribeClustersCommand, DescribeTaskDefinitionCommand, ListClustersCommand, ListServicesCommand,
  ListTasksCommand, DescribeTasksCommand } from '@aws-sdk/client-ecs';
import { EC2Client, DescribeVpcsCommand, DescribeSubnetsCommand, DescribeSecurityGroupsCommand } from '@aws-sdk/client-ec2';
import { ElasticLoadBalancingV2Client, DescribeTargetGroupsCommand, DescribeTagsCommand } from '@aws-sdk/client-elastic-load-balancing-v2';
import { projectBalancerPrefix } from './project-balancer-prefix.mjs';
import { roleNamespace, rolePolicies, roleServices } from './project-roles.mjs';
import { ecsDiagnostics } from './ecs-diagnostics.mjs';
import { awsDenialDetails } from './aws-denials.mjs';
import { fault, shaFormat } from './project-source.mjs';

const fields = ['operation', 'cluster', 'service', 'taskDefinitionArn', 'desiredCount', 'subnets', 'securityGroups',
  'targetGroupArn', 'containerName', 'containerPort', 'commit', 'branch', 'author', 'agentId', 'requestId'];
const revisionFields = ['operation', 'taskDefinitionArn', 'agentId', 'requestId'];
const valid = (value, pattern) => typeof value === 'string' && pattern.test(value);
const digest = value => createHash('sha256').update(value).digest('hex');
const idList = (ids, limit, pattern) => Array.isArray(ids) && ids.length > 0 && ids.length <= limit &&
  ids.every(id => valid(id, pattern)) && new Set(ids).size === ids.length;
const exact = (items, key, ids) => Array.isArray(items) && items.length === ids.length &&
  ids.every(id => items.some(item => item?.[key] === id));
function check(ok, code, status = 409) {
  if (!ok) throw Object.assign(fault(status, ecsDiagnostics[code]), { code });
}

// ECS has no reverse lookup by revision. Only cluster discovery is regional.
// Never inspect the employee cluster or follow a reference outside the project.
// A concurrent deployment can still race this preflight.
async function checkUnused({ read, ecsArn, name, definition, owned, revision }) {
  let remaining = 32;
  const deadline = performance.now() + 10_000;
  const verify = ok => check(ok, 'ECS_REFERENCES');
  async function lookup(command, refs) {
    verify(remaining-- > 0 && performance.now() < deadline);
    const result = await read(command, refs);
    verify(result && performance.now() < deadline &&
      (result.failures === undefined || (Array.isArray(result.failures) && !result.failures.length)));
    return result;
  }
  async function* pages(Command, input, key) {
    let nextToken;
    const seen = new Set();
    do {
      const result = await lookup(new Command({ ...input, maxResults: 100, nextToken }), input.cluster ?? '*');
      const ids = result[key];
      verify(Array.isArray(ids) && ids.length <= 100 && new Set(ids).size === ids.length);
      nextToken = result.nextToken;
      if (nextToken != null) {
        verify(typeof nextToken === 'string' && nextToken.length && !seen.has(nextToken));
        seen.add(nextToken);
      }
      if (ids.length) yield ids;
    } while (nextToken);
  }
  function checkRef(arn) {
    verify(valid(arn, definition));
    check(arn !== revision.taskDefinitionArn, 'ECS_IN_USE');
  }
  const clustersPrefix = ecsArn + 'cluster/';
  for await (const arns of pages(ListClustersCommand, {}, 'clusterArns')) {
    verify(arns.every(id => typeof id === 'string' && id.startsWith(clustersPrefix) &&
      /^[\w-]{1,255}$/.test(id.slice(clustersPrefix.length))));
    const clusters = arns.filter(id => name(id.slice(clustersPrefix.length)));
    if (!clusters.length) continue;
    const found = await lookup(new DescribeClustersCommand({ clusters, include: ['TAGS'] }), clusters);
    verify(exact(found.clusters, 'clusterArn', clusters) && found.clusters.every(item => owned(item.tags)));
    for (const cluster of clusters) {
      const clusterName = cluster.slice(clustersPrefix.length);
      const servicePrefix = ecsArn + 'service/' + clusterName + '/';
      for await (const ids of pages(ListServicesCommand, { cluster }, 'serviceArns')) {
        verify(ids.every(id => typeof id === 'string' && id.startsWith(servicePrefix) && name(id.slice(servicePrefix.length))));
        for (let i = 0; i < ids.length; i += 10) {
          const services = ids.slice(i, i + 10);
          const result = await lookup(new DescribeServicesCommand({ cluster, services, include: ['TAGS'] }), services);
          verify(exact(result.services, 'serviceArn', services));
          for (const service of result.services) {
            verify(service.clusterArn === cluster && owned(service.tags));
            checkRef(service.taskDefinition);
            for (const list of [service.deployments, service.taskSets]) {
              if (list === undefined) continue;
              verify(Array.isArray(list));
              for (const item of list) checkRef(item?.taskDefinition);
            }
          }
        }
      }
      // Pending tasks also have the desired status RUNNING in ECS.
      const filter = { cluster, family: revision.family, desiredStatus: 'RUNNING' };
      const taskPrefix = ecsArn + 'task/' + clusterName + '/';
      for await (const tasks of pages(ListTasksCommand, filter, 'taskArns')) {
        verify(tasks.every(id => typeof id === 'string' && id.startsWith(taskPrefix) &&
          /^[a-f0-9]{32}$/.test(id.slice(taskPrefix.length))));
        const result = await lookup(new DescribeTasksCommand({ cluster, tasks }), tasks);
        verify(exact(result.tasks, 'taskArn', tasks));
        for (const task of result.tasks) {
          verify(task.clusterArn === cluster);
          checkRef(task.taskDefinitionArn);
        }
      }
    }
  }
}

// Service creation and updates can attach arbitrary networks and load balancers
// through the ECS service-linked role. Build the request from verified resources
// here. Never forward a caller's AWS command or an unfiltered provider response.
export function createProjectEcs(env = process.env, { ecs, ec2, elb, now = Date.now } = {}) {
  const { AWS_REGION: region, PEROTTINO_SCOPE: scope, PEROTTINO_PROJECT_AWS_PREFIX: prefix,
    PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN: boundaryArn, PEROTTINO_PROJECT_ROLE_POLICY_ARN: policyArn } = env;
  const account = /^arn:aws:iam::(\d{12}):policy\//.exec(boundaryArn)?.[1];
  const tags = JSON.parse(env.PEROTTINO_PROJECT_AWS_TAGS);
  const { base, path, suffixLength } = roleNamespace({ account, region, scope, prefix, tags });
  rolePolicies({ account, scope, boundaryArn, policyArn });
  const dynamic = new RegExp('^' + base + roleServices.ecs.code + '[0-9a-f]{' + suffixLength + '}$');
  const launch = env.PEROTTINO_PROJECT_ECS_EXECUTION_ROLE_ARN;
  const runtime = env.PEROTTINO_PROJECT_ECS_TASK_ROLE_ARN;
  if (launch !== undefined || runtime !== undefined) {
    const installed = new RegExp('^arn:aws:iam::' + account + ':role' + path + '[a-zA-Z0-9_+=,.@-]{1,64}$');
    if (launch === runtime || ![launch, runtime].every(arn => valid(arn, installed) && !valid(arn, dynamic)))
      throw new Error('Invalid installed ECS application roles.');
  }
  const allowedRole = (arn, installed) => valid(arn, dynamic) || (installed !== undefined && arn === installed);
  const ecsArn = 'arn:aws:ecs:' + region + ':' + account + ':';
  const definition = new RegExp('^' + ecsArn + 'task-definition/' + prefix +
    '[a-zA-Z0-9_-]{1,' + (255 - prefix.length) + '}:[1-9][0-9]{0,9}$');
  const elbArn = 'arn:aws:elasticloadbalancing:' + region + ':' + account + ':';
  const balancer = projectBalancerPrefix({ account, region, scope, prefix }) + '[a-zA-Z0-9-]{1,15}/[0-9a-f]{16}$';
  const target = new RegExp('^' + elbArn + 'targetgroup/' + balancer);
  const attached = new RegExp('^' + elbArn + 'loadbalancer/(app|net)/' + balancer);
  const name = value => valid(value, /^[a-zA-Z0-9_-]{1,255}$/) && value.startsWith(prefix) && value.length > prefix.length;
  const owned = items => Array.isArray(items) && ['factory:s', 'perottino:assessment', 'perottino:purpose'].every(key => {
    const matches = items.filter(item => (item?.Key ?? item?.key) === key);
    return matches.length === 1 && (matches[0].Value ?? matches[0].value) === tags[key];
  });
  const config = { region, maxAttempts: 2 };
  // A lost deregistration response must be reconciled before a new attempt.
  const retire = ecs ?? new ECSClient({ region, maxAttempts: 1 });
  ecs ??= new ECSClient(config);
  ec2 ??= new EC2Client(config);
  elb ??= new ElasticLoadBalancingV2Client(config);

  return async input => {
    const { operation, cluster, service, taskDefinitionArn, desiredCount, subnets, securityGroups,
      targetGroupArn, containerName, containerPort, agentId, requestId, commit, branch, author } = input ?? {};
    const create = operation === 'create';
    const deregister = operation === 'deregister';
    const routed = [targetGroupArn, containerName, containerPort].some(value => value !== undefined);
    const source = [commit, branch, author].some(value => value !== undefined);
    check((create || operation === 'update' || deregister) &&
      Object.keys(input).every(key => (deregister ? revisionFields : fields).includes(key)) &&
      valid(agentId, /^[\w-]{1,120}$/) && valid(requestId, /^[\w.:-]{1,160}$/) &&
      valid(taskDefinitionArn, definition), 'ECS_INPUT', 400);
    if (!deregister) check(name(cluster) && name(service) &&
      Number.isInteger(desiredCount) && desiredCount >= 0 && desiredCount <= 5000 &&
      idList(subnets, 16, /^subnet-(?:[a-f0-9]{8}|[a-f0-9]{17})$/) &&
      idList(securityGroups, 5, /^sg-(?:[a-f0-9]{8}|[a-f0-9]{17})$/) &&
      (!routed || (valid(targetGroupArn, target) && valid(containerName, /^[a-zA-Z0-9_-]{1,255}$/) &&
        Number.isInteger(containerPort) && containerPort > 0 && containerPort <= 65535)) &&
      ((!create && !source) || (valid(commit, shaFormat) && valid(branch, /^[\w./-]{1,256}$/) &&
        valid(author, /^[\p{L}\p{N} ._-]{1,256}$/u) && author.trim() === author)), 'ECS_INPUT', 400);

    async function send(client, command, resource, namespace = 'ecs') {
      try { return await client.send(command, { abortSignal: AbortSignal.timeout(4500) }); }
      catch (error) {
        if (['AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation'].includes(error?.name)) {
          const action = namespace + ':' + command.constructor.name.replace(/Command$/, '');
          const refs = [resource].flat().sort();
          const resourceId = 'aws-' + digest(refs.length === 1 ? refs[0] : JSON.stringify(refs)).slice(0, 16);
          const awsDenial = { action, resourceId, ...awsDenialDetails(error) };
          throw Object.assign(fault(403, ecsDiagnostics.ECS_DENIED), { code: 'ECS_DENIED', awsDenial });
        }
        const code = command instanceof DeregisterTaskDefinitionCommand ? 'ECS_DEREGISTER_UNKNOWN' :
          command instanceof CreateServiceCommand || command instanceof UpdateServiceCommand ? 'ECS_UNKNOWN' : 'ECS_READ';
        throw Object.assign(fault(409, ecsDiagnostics[code]), { code });
      }
    }

    const exactRevision = task => task?.taskDefinitionArn === taskDefinitionArn && name(task.family) &&
      Number.isSafeInteger(task.revision) && ecsArn + 'task-definition/' + task.family + ':' + task.revision === taskDefinitionArn;
    async function inspectRevision() {
      const result = await send(ecs, new DescribeTaskDefinitionCommand({
        taskDefinition: taskDefinitionArn, include: ['TAGS'],
      }), taskDefinitionArn);
      const task = result?.taskDefinition;
      check(exactRevision(task) && owned(result.tags) &&
        (task.status === 'ACTIVE' || (deregister && task.status === 'INACTIVE')) &&
        task.networkMode === 'awsvpc' && Array.isArray(task.requiresCompatibilities) &&
        task.requiresCompatibilities.length === 1 && task.requiresCompatibilities[0] === 'FARGATE' &&
        allowedRole(task.executionRoleArn, launch) &&
        (task.taskRoleArn === undefined || allowedRole(task.taskRoleArn, runtime)), 'ECS_TASK');
      return task;
    }
    if (deregister) {
      const inactive = { taskDefinitionArn, state: 'inactive' };
      const revision = await inspectRevision();
      if (revision.status === 'INACTIVE') return inactive;
      await checkUnused({ read: (command, refs) => send(ecs, command, refs), ecsArn, name, definition, owned, revision });
      // Tags and status can change during a paginated inventory.
      if ((await inspectRevision()).status === 'INACTIVE') return inactive;
      const result = await send(retire, new DeregisterTaskDefinitionCommand({
        taskDefinition: taskDefinitionArn,
      }), taskDefinitionArn);
      check(exactRevision(result?.taskDefinition) && result.taskDefinition.status === 'INACTIVE', 'ECS_DEREGISTER_UNKNOWN');
      return inactive;
    }

    const clusterArn = ecsArn + 'cluster/' + cluster;
    const serviceArn = ecsArn + 'service/' + cluster + '/' + service;
    const ec2Arn = 'arn:aws:ec2:' + region + ':' + account + ':';
    const [{ clusters }, task, { Subnets }, { SecurityGroups }] = await Promise.all([
      send(ecs, new DescribeClustersCommand({ clusters: [clusterArn], include: ['TAGS'] }), clusterArn),
      inspectRevision(),
      send(ec2, new DescribeSubnetsCommand({ SubnetIds: subnets }), subnets.map(id => ec2Arn + 'subnet/' + id), 'ec2'),
      send(ec2, new DescribeSecurityGroupsCommand({ GroupIds: securityGroups }),
        securityGroups.map(id => ec2Arn + 'security-group/' + id), 'ec2'),
    ]);
    check(exact(clusters, 'clusterArn', [clusterArn]) && clusters[0].status === 'ACTIVE' &&
      owned(clusters[0].tags), 'ECS_SERVICE');
    const VpcId = Subnets?.[0]?.VpcId;
    const inVpc = item => item.OwnerId === account && item.VpcId === VpcId && owned(item.Tags);
    check(valid(VpcId, /^vpc-(?:[a-f0-9]{8}|[a-f0-9]{17})$/) &&
      exact(Subnets, 'SubnetId', subnets) && Subnets.every(inVpc) &&
      exact(SecurityGroups, 'GroupId', securityGroups) && SecurityGroups.every(inVpc), 'ECS_NETWORK');
    const { Vpcs } = await send(ec2, new DescribeVpcsCommand({ VpcIds: [VpcId] }), ec2Arn + 'vpc/' + VpcId, 'ec2');
    check(exact(Vpcs, 'VpcId', [VpcId]) && inVpc(Vpcs[0]), 'ECS_NETWORK');

    const loadBalancers = [];
    if (routed) {
      check(task.containerDefinitions?.some(c => c.name === containerName &&
        c.portMappings?.some(port => port.containerPort === containerPort)), 'ECS_TARGET');
      const { TargetGroups } = await send(elb, new DescribeTargetGroupsCommand({
        TargetGroupArns: [targetGroupArn],
      }), targetGroupArn, 'elasticloadbalancing');
      const group = TargetGroups?.[0];
      check(exact(TargetGroups, 'TargetGroupArn', [targetGroupArn]) && group.TargetType === 'ip' &&
        group.VpcId === VpcId && group.LoadBalancerArns?.length === 1 &&
        valid(group.LoadBalancerArns[0], attached), 'ECS_TARGET');
      const ResourceArns = [targetGroupArn, ...group.LoadBalancerArns];
      const { TagDescriptions } = await send(elb, new DescribeTagsCommand({ ResourceArns }), ResourceArns, 'elasticloadbalancing');
      check(exact(TagDescriptions, 'ResourceArn', ResourceArns) && TagDescriptions.every(t => owned(t.Tags)), 'ECS_TARGET');
      loadBalancers.push({ targetGroupArn, containerName, containerPort });
    }

    const placement = { cluster: clusterArn, taskDefinition: taskDefinitionArn, desiredCount, loadBalancers,
      propagateTags: 'SERVICE', enableExecuteCommand: false,
      networkConfiguration: { awsvpcConfiguration: { subnets, securityGroups, assignPublicIp: 'ENABLED' } } };
    let command;
    if (create) {
      const release = { ...tags, Name: service, 'factory:created-by': agentId, 'factory:created-at': new Date(now()).toISOString(),
        'factory:expires-at': 'none', 'factory:creation-run-id': requestId, 'factory:last-run-id': requestId,
        'factory:source-commit': commit, 'factory:last-source-commit': commit, 'factory:source-branch': branch,
        'factory:last-source-branch': branch, 'factory:source-author': author, 'factory:last-source-author': author };
      command = new CreateServiceCommand({ ...placement, launchType: 'FARGATE', serviceName: service,
        clientToken: digest(JSON.stringify([agentId, requestId, serviceArn])).slice(0, 32),
        tags: Object.entries(release).map(([key, value]) => ({ key, value })) });
    } else {
      const { services } = await send(ecs, new DescribeServicesCommand({
        cluster: clusterArn, services: [serviceArn], include: ['TAGS'],
      }), serviceArn);
      const current = services?.[0];
      check(exact(services, 'serviceArn', [serviceArn]) && current.clusterArn === clusterArn &&
        current.status === 'ACTIVE' && current.launchType === 'FARGATE' && owned(current.tags), 'ECS_SERVICE');
      command = new UpdateServiceCommand({ ...placement, service: serviceArn });
    }
    const result = await send(ecs, command, serviceArn);
    check(result.service?.serviceArn === serviceArn && result.service.clusterArn === clusterArn &&
      result.service.taskDefinition === taskDefinitionArn, 'ECS_UNKNOWN');
    return { serviceArn, taskDefinitionArn, desiredCount, state: 'submitted' };
  };
}
