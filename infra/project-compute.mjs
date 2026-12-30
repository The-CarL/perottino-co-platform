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

// Build defaults and overrides share the same reference checks. A build can
// pull its own sources using the workload role. It cannot borrow a connected
// source credential, private network, filesystem or fleet from the account.
export function projectComputeStatements(options) {
  const { account, prefix, scope } = options;
  const { resource, cluster, service, definition, allow, request, owned } = computeScope(options);
  const deployments = ['service-deployment', 'service-revision'].map(kind => resource('ecs', kind + '/') + '/' + prefix + '*/*');
  const task = resource('ecs', 'task/') + '/*';
  const revision = definition + ':*';
  const binding = { 'ecs:cluster': cluster, 'ecs:task-definition': revision };
  const launch = { 'ecs:enable-execute-command': 'false', 'ecs:enable-ebs-volumes': 'false' };
  const features = { ...launch, 'ecs:enable-service-connect': 'false', 'ecs:enable-vpc-lattice': 'false' };
  // Every selected provider must be a built-in. Account-specific capacity
  // providers could draw on hosts from an unrelated project.
  const capacity = { 'ForAllValues:StringEquals': {
    'ecs:capacity-provider': ['FARGATE', 'FARGATE_SPOT'].flatMap(name => [
      name, ...['aws', account, ''].map(owner => 'arn:aws:ecs:' + options.region + ':' + owner + ':capacity-provider/' + name),
    ]),
  } };
  const placement = { ...capacity, Null: { 'ecs:namespace': 'true', 'ecs:fargate-ephemeral-storage-kms-key': 'true' } };
  const code = resource('codebuild', 'project/');
  const groups = ['/aws/codebuild/', '/ecs/'].map(path => resource('logs', 'log-group:' + path));
  const build = {
    StringLikeIfExists: {
      // Accommodate both installed and dynamically named application roles.
      // iam:PassRole narrows this path to a role and CodeBuild as recipient.
      'codebuild:serviceRole': 'arn:aws:iam::' + account + ':role/factory/' + scope + '/work/*',
    },
    BoolIfExists: {
      'codebuild:environment.privilegedMode': 'false',
      'codebuild:environment.registryCredential': 'false',
      'codebuild:secondarySources': 'false',
      'codebuild:source.insecureSsl': 'false',
      'codebuild:vpcConfig': 'false', 'codebuild:buildBatchConfig': 'false',
    },
    Null: {
      'codebuild:environment.fleet.fleetArn': 'true',
      'codebuild:source.location': 'true',
      'codebuild:source.auth.type': 'true',
      'codebuild:encryptionKey': 'true',
      'codebuild:fileSystemLocations.location': 'true', 'codebuild:vpcConfig.vpcId': 'true',
    },
  };
  return [
    // Native discovery in the installation region includes the full task
    // definition. Plaintext environment values on other revisions are visible.
    { Effect: 'Allow', Action: [
      'ecs:DescribeTaskDefinition', 'ecs:DescribeCapacityProviders', 'ecs:ListClusters', 'ecs:ListAccountSettings',
      'ecs:ListTaskDefinitionFamilies',
      'ecs:ListTaskDefinitions', 'codebuild:ListProjects', 'codebuild:ListBuilds', 'codebuild:ListCuratedEnvironmentImages',
    ], Resource: '*', Condition: { StringEquals: { 'aws:RequestedRegion': options.region } } },
    allow('codebuild', 'BatchGetProjects', code),
    allow('codebuild', 'CreateProject', code, { ...build, StringEquals: request }),
    allow('codebuild', '*', code, { ...build, StringEquals: owned, StringEqualsIfExists: request }),
    // Project sharing, account connections and batch service roles cross the
    // workload boundary. Require the full tag set on any project replacement.
    { Effect: 'Deny', Resource: '*', Action: [
      'codebuild:*Webhook', 'codebuild:*ResourcePolicy', 'codebuild:UpdateProjectVisibility',
      'codebuild:*SourceCredentials', 'codebuild:StartBuildBatch', 'codebuild:RetryBuildBatch',
    ] },
    ...Object.keys(request).map(key => ({ Effect: 'Deny', Action: 'codebuild:UpdateProject', Resource: code,
      Condition: { Null: { [key]: 'true' } } })),

    // Name-based discovery works even before there are tags to inspect.
    allow('ecs', 'DescribeClusters DescribeServices DescribeTasks ListTagsForResource', [cluster, service, task, definition]),
    // AWS generates these children. Their ARNs include the workload cluster
    // and service, even when they do not inherit tags from the service.
    allow('ecs', 'DescribeServiceDeployments DescribeServiceRevisions', deployments),
    allow('ecs', 'ListTasks ListServices', '*', { ArnLike: { 'ecs:cluster': cluster } }),

    // Keep revisions separate so a reference to a task definition cannot
    // authorize a launch in another cluster. The worker itself uses Fargate.
    // Workload registration does not prescribe a compatibility or task size.
    allow('ecs', 'CreateCluster', cluster, {
      StringEquals: request, StringEqualsIfExists: owned, ...placement,
    }),
    allow('ecs', 'TagResource', cluster, { StringEquals: { 'ecs:CreateAction': 'CreateCluster' } }),
    allow('ecs', 'RegisterTaskDefinition', definition, {
      StringEquals: request, StringEqualsIfExists: { 'ecs:privileged': 'false' },
    }),
    allow('ecs', 'TagResource', definition, { StringEquals: { 'ecs:CreateAction': 'RegisterTaskDefinition' } }),
    allow('ecs', 'DeleteTaskDefinitions', definition, { StringEquals: owned }),
    // ECS checks TagResource before the new resource carries ownership tags.
    // These dependent permissions never authorize placement on their own.
    allow('ecs', 'TagResource', service, { StringEquals: { ...request, 'ecs:CreateAction': 'CreateService' } }),
    allow('ecs', 'TagResource', task, { StringEquals: { ...request, 'ecs:CreateAction': 'RunTask' } }),

    // The long service ARN binds cluster and service. IAM does not expose
    // every subnet, security group or target group reference for checking.
    allow('ecs', 'CreateService', service, {
      ArnLike: binding, StringEquals: request, StringEqualsIfExists: { ...owned, ...features }, ...placement,
    }),
    allow('ecs', 'RunTask', revision, {
      ArnLike: { 'ecs:cluster': cluster }, StringEquals: { ...request, ...owned },
      StringEqualsIfExists: launch, ...capacity,
    }),
    // A scale-only update can omit a revision. Validate all references
    // supplied to an operation, including those under the service wildcard.
    allow('ecs', '*', [cluster, task, service, ...deployments], {
      StringEquals: owned, StringLikeIfExists: { ...binding, ...features }, ...placement,
    }),
    { Effect: 'Deny', Resource: '*', Action: [
      'ecs:StartTask', 'ecs:ExecuteCommand',
      'ecs:CreateExpressGatewayService', 'ecs:UpdateExpressGatewayService', 'ecs:DeleteExpressGatewayService',
      'ecs:CreateTaskSet', 'ecs:UpdateTaskSet', 'ecs:UpdateServicePrimaryTaskSet',
      'ecs:*ContainerInstance',
      'ecs:Submit*', 'ecs:PutSystemLogEvents', 'ecs:UntagResource',
    ] },
    { Effect: 'Deny', Action: 'ecs:PutClusterCapacityProviders', Resource: '*',
      Condition: { Null: { 'ecs:capacity-provider': 'true' } } },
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
