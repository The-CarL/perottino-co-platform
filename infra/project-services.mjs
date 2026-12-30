const allow = (Action, Resource, Condition) => ({ Effect: 'Allow', Action, Resource, ...(Condition && { Condition }) });

function serviceScope({ account, region, prefix, scope, tags }) {
  if (!/^\d{12}$/.test(account) || !/^[a-z]{2}-[a-z]+-\d+$/.test(region) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-z][a-z0-9-]{0,31}$/.test(scope) ||
      typeof prefix !== 'string' || prefix.length >= 64 ||
      (prefix !== 'factory-' + scope + '-r-work-' && !/^[a-z][a-z0-9-]{0,31}-app-$/.test(prefix)) ||
      tags?.['factory:s'] !== scope || tags['perottino:assessment'] !== scope ||
      tags['perottino:purpose'] !== 'project-workload' || Object.keys(tags).length !== 3) {
    throw new Error('Invalid project service scope');
  }

  const app = (service, path = '') => 'arn:aws:' + service + ':' + region + ':' + account + ':' + path + prefix + '*';
  const keys = kind => Object.fromEntries(Object.entries(tags).map(([k, v]) => ['aws:' + kind + 'Tag/' + k, v]));
  const data = [
    'kinesis:PutRecord*', 'kinesis:GetRecords', 'kinesis:GetShardIterator', 'kinesis:ListShards', 'kinesis:DescribeStream*',
    'dynamodb:PartiQL*', 'dynamodb:DescribeStream', 'dynamodb:GetRecords', 'dynamodb:GetShardIterator',
    's3vectors:*Vectors',
  ];
  const stream = app('kinesis', 'stream/'), bucket = app('s3vectors', 'bucket/'), table = app('dynamodb', 'table/');
  const metrics = allow('cloudwatch:PutMetricData', '*', {
    StringEquals: { 'aws:RequestedRegion': region }, StringLike: { 'cloudwatch:namespace': prefix + '*' },
  });
  return { app, stream, bucket, table, metrics, data, request: keys('Request'), owned: keys('Resource') };
}

export function projectServiceRuntimeStatements(options) {
  const { stream, bucket, table, metrics, data, owned } = serviceScope(options);
  return [metrics, allow(data, [stream, bucket, table], { StringEquals: owned })];
}

export function projectServiceStatements(options) {
  const { account, region, prefix } = options;
  const { app, stream, bucket, table, metrics, request, owned } = serviceScope(options);
  const dashboard = 'arn:aws:cloudwatch::' + account + ':dashboard/' + prefix + '*';
  const alarm = app('cloudwatch', 'alarm:');
  // These names are reserved for the installation. A tag-on-create check
  // precedes stored ownership. Any conflicting stored tag still blocks it.
  const create = { StringEquals: request, StringEqualsIfExists: owned };
  const manage = { StringEquals: owned, StringEqualsIfExists: request };
  // Restrict every alarm state transition, including OK and insufficient data.
  // A missing list is safe because an alarm without actions only observes.
  const notifications = { 'ForAllValues:StringLike': { 'cloudwatch:AlarmActions': app('sns') } };

  return [
    metrics,
    allow(['kinesis:ListStreams', 's3vectors:ListVectorBuckets', 'appsync:ListGraphqlApis', 'appsync:ListApis',
      'cloudwatch:ListDashboards'], '*', { StringEquals: { 'aws:RequestedRegion': region } }),
    allow(['kinesis:CreateStream', 'kinesis:AddTagsToStream', 'kinesis:TagResource', 's3vectors:CreateVectorBucket', 's3vectors:CreateIndex',
      's3vectors:TagResource', 'cloudwatch:PutDashboard', 'cloudwatch:TagResource'],
      [stream, bucket, dashboard, alarm], create),
    allow('cloudwatch:PutMetricAlarm', alarm, { ...create, ...notifications }),
    allow(['kinesis:*', 's3vectors:*'], [stream, bucket], manage),
    allow('cloudwatch:*', [dashboard, alarm], { ...manage, ...notifications }),
    // Keep ownership intact and exclude policy changes and cross-resource
    // integrations that cannot enforce the destination restrictions above.
    { Effect: 'Deny', Resource: '*', Action: [
      'kinesis:RemoveTagsFromStream', 'kinesis:UntagResource', 'kinesis:PutResourcePolicy', 'kinesis:DeleteResourcePolicy',
      's3vectors:UntagResource', 's3vectors:PutVectorBucketPolicy', 's3vectors:DeleteVectorBucketPolicy',
      's3vectors:PutVectorBucketLogging', 'cloudwatch:UntagResource', 'cloudwatch:PutCompositeAlarm', 'cloudwatch:PutLogAlarm',
    ] },
    // AppSync assigns IDs. Grant API-level operations on pre-tagged APIs only.
    // TagResource on arbitrary IDs would also allow adopting existing APIs.
    allow(['appsync:GetGraphqlApi*', 'appsync:GetIntrospectionSchema', 'appsync:*Resolver', 'appsync:ListResolvers',
      'appsync:*Type', 'appsync:ListTypes', 'appsync:StartSchemaCreation', 'appsync:GetSchemaCreationStatus',
      'appsync:GraphQL', 'appsync:ListDataSources', 'appsync:ListFunctions',
    ], 'arn:aws:appsync:' + region + ':' + account + ':apis/*', { StringEquals: owned }),
    // Backups have no resource tag key. Their ARN includes the source table.
    allow(['dynamodb:DescribeBackup', 'dynamodb:DeleteBackup'], table + '/backup/*'),
  ];
}
