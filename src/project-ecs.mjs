import { createHash } from 'node:crypto';
import { ECSClient, CreateServiceCommand, UpdateServiceCommand, DescribeServicesCommand,
  DescribeClustersCommand, DescribeTaskDefinitionCommand } from '@aws-sdk/client-ecs';
import { EC2Client, DescribeVpcsCommand, DescribeSubnetsCommand, DescribeSecurityGroupsCommand } from '@aws-sdk/client-ec2';
import { ElasticLoadBalancingV2Client, DescribeTargetGroupsCommand, DescribeTagsCommand } from '@aws-sdk/client-elastic-load-balancing-v2';
import { projectBalancerPrefix } from './project-balancer-prefix.mjs';
import { roleNamespace, rolePolicies, roleServices } from './project-roles.mjs';
import { ecsDiagnostics } from './ecs-diagnostics.mjs';
import { fault, shaFormat } from './project-source.mjs';

const fields = ['operation', 'cluster', 'service', 'taskDefinitionArn', 'desiredCount', 'subnets', 'securityGroups',
  'targetGroupArn', 'containerName', 'containerPort', 'commit', 'branch', 'author', 'agentId', 'requestId'];
const valid = (value, pattern) => typeof value === 'string' && pattern.test(value);
const digest = value => createHash('sha256').update(value).digest('hex');
const idList = (ids, limit, pattern) => Array.isArray(ids) && ids.length > 0 && ids.length <= limit &&
  ids.every(id => valid(id, pattern)) && new Set(ids).size === ids.length;
const exact = (items, key, ids) => Array.isArray(items) && items.length === ids.length &&
  ids.every(id => items.some(item => item[key] === id));
function check(ok, code, status = 409) {
  if (!ok) throw Object.assign(fault(status, ecsDiagnostics[code]), { code });
}

// Service creation and updates can attach arbitrary networks and load balancers
// through the ECS service-linked role. Build the request from verified resources
// here. Never forward a caller's AWS command or an unfiltered provider response.
export function createProjectEcs(env = process.env, { ecs, ec2, elb, now = Date.now } = {}) {
  const { AWS_REGION: region, PEROTTINO_SCOPE: scope, PEROTTINO_PROJECT_AWS_PREFIX: prefix,
    PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN: boundaryArn, PEROTTINO_PROJECT_ROLE_POLICY_ARN: policyArn } = env;
  const account = /^arn:aws:iam::(\d{12}):policy\//.exec(boundaryArn)?.[1];
  const tags = JSON.parse(env.PEROTTINO_PROJECT_AWS_TAGS);
  const { base, suffixLength } = roleNamespace({ account, region, scope, prefix, tags });
  rolePolicies({ account, scope, boundaryArn, policyArn });
  const execution = new RegExp('^' + base + roleServices.ecs.code + '[0-9a-f]{' + suffixLength + '}$');
  const ecsArn = 'arn:aws:ecs:' + region + ':' + account + ':';
  const definition = new RegExp('^' + ecsArn + 'task-definition/' + prefix +
    '[a-zA-Z0-9_-]{1,' + (255 - prefix.length) + '}:[1-9][0-9]{0,9}$');
  const elbArn = 'arn:aws:elasticloadbalancing:' + region + ':' + account + ':';
  const balancer = projectBalancerPrefix({ account, region, scope, prefix }) + '[a-zA-Z0-9-]{1,15}/[0-9a-f]{16}$';
  const target = new RegExp('^' + elbArn + 'targetgroup/' + balancer);
  const attached = new RegExp('^' + elbArn + 'loadbalancer/(app|net)/' + balancer);
  const name = value => valid(value, /^[a-zA-Z0-9_-]{1,255}$/) && value.startsWith(prefix) && value.length > prefix.length;
  const owned = items => Array.isArray(items) && ['factory:s', 'perottino:assessment', 'perottino:purpose'].every(key =>
    items.some(item => (item.Key ?? item.key) === key && (item.Value ?? item.value) === tags[key]));
  const config = { region, maxAttempts: 2 };
  ecs ??= new ECSClient(config);
  ec2 ??= new EC2Client(config);
  elb ??= new ElasticLoadBalancingV2Client(config);

  return async input => {
    const { operation, cluster, service, taskDefinitionArn, desiredCount, subnets, securityGroups,
      targetGroupArn, containerName, containerPort, agentId, requestId, commit, branch, author } = input ?? {};
    const create = operation === 'create';
    const routed = [targetGroupArn, containerName, containerPort].some(value => value !== undefined);
    const source = [commit, branch, author].some(value => value !== undefined);
    check((create || operation === 'update') && Object.keys(input).every(key => fields.includes(key)) &&
      valid(agentId, /^[\w-]{1,120}$/) && valid(requestId, /^[\w.:-]{1,160}$/) &&
      name(cluster) && name(service) && valid(taskDefinitionArn, definition) &&
      Number.isInteger(desiredCount) && desiredCount >= 0 && desiredCount <= 5000 &&
      idList(subnets, 16, /^subnet-(?:[a-f0-9]{8}|[a-f0-9]{17})$/) &&
      idList(securityGroups, 5, /^sg-(?:[a-f0-9]{8}|[a-f0-9]{17})$/) &&
      (!routed || (valid(targetGroupArn, target) && valid(containerName, /^[a-zA-Z0-9_-]{1,255}$/) &&
        Number.isInteger(containerPort) && containerPort > 0 && containerPort <= 65535)) &&
      ((!create && !source) || (valid(commit, shaFormat) && valid(branch, /^[\w./-]{1,256}$/) &&
        valid(author, /^[\p{L}\p{N} ._-]{1,256}$/u) && author.trim() === author)), 'ECS_INPUT', 400);

    const clusterArn = ecsArn + 'cluster/' + cluster;
    const serviceArn = ecsArn + 'service/' + cluster + '/' + service;
    async function send(client, command, namespace = 'ecs') {
      try { return await client.send(command, { abortSignal: AbortSignal.timeout(4500) }); }
      catch (error) {
        if (['AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation'].includes(error?.name)) {
          const action = namespace + ':' + command.constructor.name.replace(/Command$/, '');
          const awsDenial = { action, resourceId: 'aws-' + digest(serviceArn).slice(0, 16), reasonCode: 'access_denied' };
          throw Object.assign(fault(403, ecsDiagnostics.ECS_DENIED), { code: 'ECS_DENIED', awsDenial });
        }
        const code = command instanceof CreateServiceCommand || command instanceof UpdateServiceCommand
          ? 'ECS_UNKNOWN' : 'ECS_READ';
        throw Object.assign(fault(409, ecsDiagnostics[code]), { code });
      }
    }

    const [{ clusters }, { taskDefinition: task, tags: taskTags }, { Subnets }, { SecurityGroups }] = await Promise.all([
      send(ecs, new DescribeClustersCommand({ clusters: [clusterArn], include: ['TAGS'] })),
      send(ecs, new DescribeTaskDefinitionCommand({ taskDefinition: taskDefinitionArn, include: ['TAGS'] })),
      send(ec2, new DescribeSubnetsCommand({ SubnetIds: subnets }), 'ec2'),
      send(ec2, new DescribeSecurityGroupsCommand({ GroupIds: securityGroups }), 'ec2'),
    ]);
    check(exact(clusters, 'clusterArn', [clusterArn]) && clusters[0].status === 'ACTIVE' &&
      owned(clusters[0].tags), 'ECS_SERVICE');
    check(task?.taskDefinitionArn === taskDefinitionArn && owned(taskTags) && task.status === 'ACTIVE' &&
      task.networkMode === 'awsvpc' && task.requiresCompatibilities?.length === 1 &&
      task.requiresCompatibilities[0] === 'FARGATE' && valid(task.executionRoleArn, execution) &&
      (!task.taskRoleArn || valid(task.taskRoleArn, execution)), 'ECS_TASK');
    const VpcId = Subnets?.[0]?.VpcId;
    const inVpc = item => item.OwnerId === account && item.VpcId === VpcId && owned(item.Tags);
    check(valid(VpcId, /^vpc-(?:[a-f0-9]{8}|[a-f0-9]{17})$/) &&
      exact(Subnets, 'SubnetId', subnets) && Subnets.every(inVpc) &&
      exact(SecurityGroups, 'GroupId', securityGroups) && SecurityGroups.every(inVpc), 'ECS_NETWORK');
    const { Vpcs } = await send(ec2, new DescribeVpcsCommand({ VpcIds: [VpcId] }), 'ec2');
    check(exact(Vpcs, 'VpcId', [VpcId]) && inVpc(Vpcs[0]), 'ECS_NETWORK');

    const loadBalancers = [];
    if (routed) {
      check(task.containerDefinitions?.some(c => c.name === containerName &&
        c.portMappings?.some(port => port.containerPort === containerPort)), 'ECS_TARGET');
      const { TargetGroups } = await send(elb, new DescribeTargetGroupsCommand({
        TargetGroupArns: [targetGroupArn],
      }), 'elasticloadbalancing');
      const group = TargetGroups?.[0];
      check(exact(TargetGroups, 'TargetGroupArn', [targetGroupArn]) && group.TargetType === 'ip' &&
        group.VpcId === VpcId && group.LoadBalancerArns?.length === 1 &&
        valid(group.LoadBalancerArns[0], attached), 'ECS_TARGET');
      const ResourceArns = [targetGroupArn, ...group.LoadBalancerArns];
      const { TagDescriptions } = await send(elb, new DescribeTagsCommand({ ResourceArns }), 'elasticloadbalancing');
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
      }));
      const current = services?.[0];
      check(exact(services, 'serviceArn', [serviceArn]) && current.clusterArn === clusterArn &&
        current.status === 'ACTIVE' && current.launchType === 'FARGATE' && owned(current.tags), 'ECS_SERVICE');
      command = new UpdateServiceCommand({ ...placement, service: serviceArn });
    }
    const result = await send(ecs, command);
    check(result.service?.serviceArn === serviceArn && result.service.clusterArn === clusterArn &&
      result.service.taskDefinition === taskDefinitionArn, 'ECS_UNKNOWN');
    return { serviceArn, taskDefinitionArn, desiredCount, state: 'submitted' };
  };
}
