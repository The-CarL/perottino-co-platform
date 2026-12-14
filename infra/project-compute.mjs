// The same restrictions apply to a build override as to a project's defaults.
// NO_SOURCE projects use an inline buildspec. The project role can fetch the
// input archive from private app storage without linking a source credential.
export function projectComputeStatements({ account, region, prefix, tags, scope }) {
  if (!/^\d{12}$/.test(account) || !/^[a-z]{2}-[a-z]+-\d+$/.test(region) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-z][a-z0-9-]{0,31}$/.test(scope) ||
      !/^[a-z][a-z0-9-]+-(?:work|app)-$/.test(prefix) || prefix.length >= 64 ||
      tags?.['factory:s'] !== scope || tags['perottino:assessment'] !== scope ||
      tags['perottino:purpose'] !== 'project-workload') throw new Error('Invalid project compute scope');

  const resource = (service, kind) => 'arn:aws:' + service + ':' + region + ':' + account + ':' + kind + prefix + '*';
  const code = resource('codebuild', 'project/');
  const cluster = resource('ecs', 'cluster/');
  const groups = ['/aws/codebuild/', '/ecs/'].map(path => resource('logs', 'log-group:' + path));
  const allow = (service, operations, Resource, Condition) => {
    const actions = operations.split(' ').map(op => service + ':' + op);
    return { Effect: 'Allow', Action: actions.length === 1 ? actions[0] : actions, Resource, ...(Condition && { Condition }) };
  };
  const keys = kind => Object.fromEntries(Object.entries(tags).map(([k, v]) => ['aws:' + kind + 'Tag/' + k, v]));
  const request = keys('Request'), owned = keys('Resource');
  const build = {
    StringEqualsIfExists: {
      'codebuild:environment.type': 'LINUX_CONTAINER',
      'codebuild:environment.computeType': ['BUILD_GENERAL1_SMALL', 'BUILD_GENERAL1_MEDIUM'],
    },
    StringLikeIfExists: {
      'codebuild:environment.image': 'aws/codebuild/standard:*',
      'codebuild:serviceRole': 'arn:aws:iam::' + account + ':role/factory/' + scope + '/work/' + prefix + '*',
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
    allow('codebuild', 'CreateProject', code, { ...configure, StringEquals: request }),
    // UpdateProject can replace ownership tags. Create a replacement for changes.
    allow('codebuild', 'StartBuild', code, { ...build, StringEquals: owned }),
    allow('codebuild', 'BatchGetProjects BatchGetBuilds ListBuildsForProject StopBuild DeleteProject', code,
      { StringEquals: owned }),

    // ECS RunTask cannot constrain the subnet in IAM. CreateService can change
    // target registrations through the service-linked role. Keep launch outside
    // the grant until the installation has isolated placement and routing.
    allow('ecs', 'CreateCluster', cluster, {
      StringEquals: request, Null: { 'ecs:capacity-provider': 'true', 'ecs:fargate-ephemeral-storage-kms-key': 'true' },
    }),
    allow('ecs', 'TagResource', cluster, { StringEquals: { 'ecs:CreateAction': 'CreateCluster' } }),
    allow('ecs', 'DescribeClusters DeleteCluster ListTagsForResource', cluster, { StringEquals: owned }),

    // The employee creates the tagged log group before starting a workload.
    // Log stream ARNs inherit the reserved group path, not its IAM tags.
    allow('logs', 'CreateLogGroup', groups, { StringEquals: request }),
    allow('logs', 'TagResource TagLogGroup', groups, { StringEqualsIfExists: { ...request, ...owned } }),
    allow('logs', 'DescribeLogStreams FilterLogEvents ListTagsForResource ListTagsLogGroup PutRetentionPolicy DeleteRetentionPolicy DeleteLogGroup',
      groups, { StringEquals: owned }),
    allow('logs', 'GetLogEvents', groups.map(group => group + ':log-stream:*')),
  ];
}
