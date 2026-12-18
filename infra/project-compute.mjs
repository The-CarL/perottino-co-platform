import { projectPassRoleStatements } from './project-roles.mjs';

function computeScope({ account, region, prefix, tags, scope }) {
  if (!/^\d{12}$/.test(account) || !/^[a-z]{2}-[a-z]+-\d+$/.test(region) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-z][a-z0-9-]{0,31}$/.test(scope) ||
      !/^[a-z][a-z0-9-]+-(?:work|app)-$/.test(prefix) || prefix.length >= 64 ||
      tags?.['factory:s'] !== scope || tags['perottino:assessment'] !== scope ||
      tags['perottino:purpose'] !== 'project-workload' || Object.keys(tags).length !== 3) {
    throw new Error('Invalid project compute scope');
  }

  const resource = (service, kind) => 'arn:aws:' + service + ':' + region + ':' + account + ':' + kind + prefix + '*';
  const cluster = resource('ecs', 'cluster/');
  const service = resource('ecs', 'service/') + '/' + prefix + '*';
  const definition = resource('ecs', 'task-definition/');
  const allow = (service, operations, Resource, Condition) => {
    const actions = operations.split(' ').map(op => service + ':' + op);
    return { Effect: 'Allow', Action: actions.length === 1 ? actions[0] : actions, Resource, ...(Condition && { Condition }) };
  };
  const keys = kind => Object.fromEntries(Object.entries(tags).map(([k, v]) => ['aws:' + kind + 'Tag/' + k, v]));
  return { resource, cluster, service, definition, allow, request: keys('Request'), owned: keys('Resource') };
}

// Existing placement fallback for the shared account. It is not evidence of
// a direct employee service deployment.
export function projectEcsBrokerStatements(options) {
  const { cluster, service, definition, allow, request, owned, resource } = computeScope(options);
  // The long service ARN fixes both the cluster and the service namespace.
  const bindings = { 'ecs:task-definition': definition };
  return [
    ...projectPassRoleStatements(options, ['ecs']),
    allow('ecs', 'CreateService', service, { StringEquals: request, ArnLike: bindings }),
    allow('ecs', 'TagResource', service, { StringEquals: { 'ecs:CreateAction': 'CreateService' } }),
    allow('ecs', 'UpdateService', service, { StringEquals: owned, ArnLike: bindings }),
    allow('ecs', 'DescribeClusters DescribeServices ListTagsForResource', [cluster, service, definition]),
    allow('ecs', 'ListServices ListTasks', '*', { ArnLike: { 'ecs:cluster': cluster } }),
    allow('ecs', 'DescribeTasks', resource('ecs', 'task/') + '/*'),
    // DeregisterTaskDefinition has no resource type or resource tag condition.
    // Only the employee API can submit an exact, verified, unused app revision.
    // The deployed boundary must independently allow this regional operation.
    allow('ecs', 'DeregisterTaskDefinition', '*', { StringEquals: { 'aws:RequestedRegion': options.region } }),
    // These metadata calls lack resource-level authorization. The broker
    // checks the exact requested IDs and returns no task or network details.
    { Effect: 'Allow', Action: ['ecs:DescribeTaskDefinition', 'ecs:ListClusters', 'ec2:DescribeVpcs', 'ec2:DescribeSubnets',
      'ec2:DescribeSecurityGroups', 'elasticloadbalancing:DescribeTargetGroups', 'elasticloadbalancing:DescribeTags'],
      Resource: '*', Condition: { StringEquals: { 'aws:RequestedRegion': options.region } } },
  ];
}

// The same restrictions apply to a build override as to a project's defaults.
// NO_SOURCE projects use an inline buildspec. The project role can fetch the
// input archive from private app storage without linking a source credential.
export function projectComputeStatements(options) {
  const { account, prefix, scope } = options;
  const { resource, cluster, service, definition, allow, request, owned } = computeScope(options);
  const deployment = kind => resource('ecs', kind + '/') + '/' + prefix + '*/*';
  const task = resource('ecs', 'task/') + '/*';
  const placement = options.allowEcsPlacement === true;
  // ECS has no launch-type condition. Only Fargate-compatible revisions can
  // be registered here. The installation reserves this namespace and excludes
  // custom capacity providers and container instances from these clusters.
  const revision = definition + ':*';
  const binding = { 'ecs:cluster': cluster, 'ecs:task-definition': revision };
  const launch = { 'ecs:enable-execute-command': 'false', 'ecs:enable-ebs-volumes': 'false' };
  const features = { ...launch, 'ecs:enable-service-connect': 'false', 'ecs:enable-vpc-lattice': 'false' };
  const absent = { 'ecs:capacity-provider': 'true', 'ecs:namespace': 'true' };
  const code = resource('codebuild', 'project/');
  const groups = ['/aws/codebuild/', '/ecs/'].map(path => resource('logs', 'log-group:' + path));
  const build = {
    StringEqualsIfExists: {
      'codebuild:environment.type': 'LINUX_CONTAINER',
      'codebuild:environment.computeType': ['BUILD_GENERAL1_SMALL', 'BUILD_GENERAL1_MEDIUM', 'BUILD_GENERAL1_LARGE'],
    },
    StringLikeIfExists: {
      'codebuild:environment.image': 'aws/codebuild/standard:*',
      // Accommodate both installed and dynamically named application roles.
      // iam:PassRole narrows this path to a role and CodeBuild as recipient.
      'codebuild:serviceRole': 'arn:aws:iam::' + account + ':role/factory/' + scope + '/work/*',
    },
    BoolIfExists: {
      'codebuild:environment.privilegedMode': 'false',
      'codebuild:environment.registryCredential': 'false',
      'codebuild:secondarySources': 'false',
      'codebuild:source.insecureSsl': 'false',
    },
    Null: {
      'codebuild:environment.fleet.fleetArn': 'true',
      'codebuild:source.location': 'true',
      'codebuild:source.auth.type': 'true',
      'codebuild:encryptionKey': 'true',
    },
  };
  const configure = {
    ...build,
    BoolIfExists: { ...build.BoolIfExists, 'codebuild:vpcConfig': 'false', 'codebuild:buildBatchConfig': 'false',
      'codebuild:environment.computeConfiguration': 'false' },
    Null: { ...build.Null, 'codebuild:fileSystemLocations.location': 'true', 'codebuild:vpcConfig.vpcId': 'true' },
  };
  return [
    // These APIs do not accept an IAM resource ARN. Permit native discovery
    // in the installation region, including the full revision and its tags.
    // Plaintext environment values on other revisions are also visible.
    { Effect: 'Allow', Action: [
      'ecs:DescribeTaskDefinition', 'ecs:ListClusters', 'ecs:ListAccountSettings', 'ecs:ListTaskDefinitionFamilies',
      'ecs:ListTaskDefinitions', 'codebuild:ListProjects', 'codebuild:ListBuilds', 'codebuild:ListCuratedEnvironmentImages',
    ], Resource: '*', Condition: { StringEquals: { 'aws:RequestedRegion': options.region } } },
    allow('codebuild', 'BatchGetProjects', code),
    allow('codebuild', 'CreateProject', code, { ...configure, StringEquals: request }),
    // UpdateProject can replace ownership tags. Create a replacement for changes.
    allow('codebuild', 'StartBuild', code, { ...build, StringEquals: owned }),
    allow('codebuild', 'BatchGetBuilds BatchDeleteBuilds ListBuildsForProject StopBuild DeleteProject', code,
      { StringEquals: owned }),

    // Name-based discovery works even before there are tags to inspect.
    allow('ecs', 'DescribeClusters DescribeServices DescribeTasks ListTagsForResource', [cluster, service, task, definition]),
    allow('ecs', 'ListTasks ListServices', '*', { ArnLike: { 'ecs:cluster': cluster } }),

    // Tag ownership on creation. Task definitions are outside the wildcard:
    // registration must stay Fargate-only.
    allow('ecs', 'CreateCluster', cluster, {
      StringEquals: request, StringEqualsIfExists: owned,
      Null: { 'ecs:capacity-provider': 'true', 'ecs:fargate-ephemeral-storage-kms-key': 'true' },
    }),
    allow('ecs', 'TagResource', cluster, { StringEquals: { 'ecs:CreateAction': 'CreateCluster' } }),
    allow('ecs', 'RegisterTaskDefinition', definition, {
      StringEquals: request, StringEqualsIfExists: { 'ecs:privileged': 'false' },
      'ForAllValues:StringEquals': { 'ecs:compute-compatibility': 'FARGATE' },
      Null: { 'ecs:compute-compatibility': 'false' },
    }),
    allow('ecs', 'TagResource', definition, { StringEquals: { 'ecs:CreateAction': 'RegisterTaskDefinition' } }),
    allow('ecs', 'DeleteTaskDefinitions', definition, { StringEquals: owned }),
    // ECS checks TagResource before the new resource carries ownership tags.
    // These dependent permissions never authorize placement on their own.
    allow('ecs', 'TagResource', service, { StringEquals: { ...request, 'ecs:CreateAction': 'CreateService' } }),
    allow('ecs', 'TagResource', task, { StringEquals: { ...request, 'ecs:CreateAction': 'RunTask' } }),

    // The opt-in accepts indirect placement risk. Service authorization does
    // not expose security groups or target groups, and RunTask cannot check
    // subnets. The long service ARN itself binds both cluster and service.
    ...(placement ? [
      allow('ecs', 'CreateService', service, {
        ArnLike: binding, StringEquals: request, StringEqualsIfExists: { ...owned, ...features }, Null: absent,
      }),
      // A scale-only update can omit the revision. Any supplied revision must
      // be in the workload namespace. Read and lifecycle actions are separate.
      allow('ecs', 'UpdateService', service, {
        StringEquals: owned, StringLikeIfExists: { ...binding, ...features }, Null: absent,
      }),
      allow('ecs', 'RunTask', revision, {
        ArnLike: { 'ecs:cluster': cluster }, StringEquals: { ...request, ...owned },
        StringEqualsIfExists: launch, Null: { 'ecs:capacity-provider': 'true' },
      }),
      allow('ecs', 'Describe* List* ContinueServiceDeployment StopServiceDeployment DeleteService', service,
        { StringEquals: owned }),
    ] : []),
    // Keep services outside the wildcard when placement is enabled. Otherwise
    // an existing tag could bypass the update checks on the revision.
    allow('ecs', '*', [cluster, ...(placement ? [] : [service]), task, deployment('service-deployment'), deployment('service-revision')], {
      StringEquals: owned, Null: { 'ecs:capacity-provider': 'true', 'ecs:fargate-ephemeral-storage-kms-key': 'true' },
    }),
    { Effect: 'Deny', Resource: '*', Action: [
      ...(placement ? [] : ['ecs:RunTask']), 'ecs:StartTask', 'ecs:ExecuteCommand',
      ...(placement ? [] : ['ecs:CreateService', 'ecs:UpdateService']),
      'ecs:CreateExpressGatewayService', 'ecs:UpdateExpressGatewayService', 'ecs:DeleteExpressGatewayService',
      'ecs:CreateTaskSet', 'ecs:UpdateTaskSet', 'ecs:UpdateServicePrimaryTaskSet',
      'ecs:PutClusterCapacityProviders', 'ecs:UpdateCluster', 'ecs:*ContainerInstance',
      'ecs:Submit*', 'ecs:PutSystemLogEvents', 'ecs:UntagResource',
    ] },
    { Effect: 'Deny', Action: 'ecs:TagResource', Resource: '*', Condition: { Null: { 'ecs:CreateAction': 'true' } } },

    // The employee creates the tagged log group before starting a workload.
    // Log stream ARNs inherit the reserved group path, not its IAM tags.
    allow('logs', 'CreateLogGroup', groups, { StringEquals: request }),
    allow('logs', 'TagResource TagLogGroup', groups, { StringEqualsIfExists: { ...request, ...owned } }),
    allow('logs', 'DescribeLogStreams ListTagsForResource ListTagsLogGroup', groups),
    allow('logs', 'FilterLogEvents PutRetentionPolicy DeleteRetentionPolicy DeleteLogGroup',
      groups, { StringEquals: owned }),
    allow('logs', 'CreateLogStream PutLogEvents GetLogEvents DeleteLogStream', groups.map(group => group + ':log-stream:*')),
  ];
}
