import { createHash } from 'node:crypto';
import { Token } from 'aws-cdk-lib';
import { infrastructureNames } from './naming.mjs';
import { projectNetworkStatements } from './project-network.mjs';

const allow = (Action, Resource, Condition) => ({ Effect: 'Allow', Action, Resource, ...(Condition && { Condition }) });
const namespaced = (service, names) => names.split(/\s+/).map(name => service + ':' + name);
const keyed = (type, tags) => Object.fromEntries(Object.entries(tags).map(([k, v]) => ['aws:' + type + '/' + k, v]));
const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 16);

// Only platform IaC assigns namespaces. Resources with caller-chosen names must
// match a reserved ARN even when tags are missing during a provider's rollback.
// Never use a tag alone as a grant across arbitrary AWS services.
export function projectDeploymentAccess({ account, region, scope, resourceNamePrefix, factoryScopedNames }) {
  if (!/^\d{12}$/.test(account) || !/^[a-z]{2}-[a-z]+-\d+$/.test(region)) {
    throw new Error('Project deployment requires an AWS account and commercial region.');
  }
  const names = infrastructureNames(scope, { resourceNamePrefix, factoryScopedNames });
  const prefix = names.name(factoryScopedNames ? 'work' : 'app') + '-';
  if (prefix.length >= 64) throw new Error('Choose a shorter project deployment namespace for Lambda.');
  const installation = digest([account, region, scope].join('/')).slice(0, 12);
  const bucketPrefix = names.label('app') + '-' + installation + '-';
  const tags = { 'factory:s': scope, 'perottino:assessment': scope, 'perottino:purpose': 'project-workload' };
  const request = keyed('RequestTag', tags);
  const existing = keyed('ResourceTag', tags);
  const create = { StringEquals: request };
  const owned = { StringEquals: existing };
  const regional = { StringEquals: { 'aws:RequestedRegion': region } };
  const noRole = { Null: { 'cloudformation:RoleArn': 'true' } };
  const app = (service, path = '') => 'arn:aws:' + service + ':' + region + ':' + account + ':' + path + prefix + '*';
  const stack = app('cloudformation', 'stack/') + '/*';
  const fn = app('lambda', 'function:');
  const table = app('dynamodb', 'table/');
  const logs = app('logs', 'log-group:/aws/lambda/');
  const bucket = 'arn:aws:s3:::' + bucketPrefix + '*';
  const queue = app('sqs'), topic = app('sns'), registry = app('ecr', 'repository/');
  const s3Owner = { 's3:ResourceAccount': account, ...regional.StringEquals };
  const mutable = { 'ForAllValues:StringNotEqualsIgnoreCase': { 'aws:TagKeys': Object.keys(tags) },
    Null: { 'aws:TagKeys': 'false' } };
  // Tag-on-create can require a second IAM check before resource tags exist.
  // Limit that check to the reserved names, reject conflicting ownership, and
  // never allow removal of a reserved key (including other capitalizations).
  const tag = (Action, Resource) => allow(Action, Resource,
    { StringEqualsIfExists: { ...request, ...existing } });
  const ddbData = [
    allow(namespaced('dynamodb', 'GetItem PutItem UpdateItem DeleteItem BatchGetItem BatchWriteItem ConditionCheckItem DescribeTable'), table),
    allow(['dynamodb:Query', 'dynamodb:Scan'], table),
  ];
  const objects = [
    allow(['s3:GetBucketLocation', 's3:ListBucket'], bucket, { StringEquals: s3Owner }),
    allow(namespaced('s3', 'GetObject GetObjectVersion PutObject DeleteObject AbortMultipartUpload ListMultipartUploadParts'),
      bucket + '/*', { StringEquals: s3Owner }),
  ];
  const messages = [
    allow(namespaced('sqs', 'GetQueueUrl GetQueueAttributes SendMessage ReceiveMessage ChangeMessageVisibility DeleteMessage'), queue, owned),
    allow('sns:Publish', topic, owned),
  ];
  const runtimeStatements = [
    // The Lambda service can still create an implicit default group. Explicit
    // stack-managed groups have ownership tags and retention from creation.
    allow('logs:CreateLogGroup', logs),
    allow(['logs:CreateLogStream', 'logs:PutLogEvents'], logs + ':log-stream:*'),
    ...ddbData, ...objects, ...messages,
  ];

  function workerStatements(runtimeRoleArn) {
    const localRole = new RegExp('^arn:aws:iam::' + account + ':role/[A-Za-z0-9/+=,.@_-]+$');
    if (typeof runtimeRoleArn !== 'string' || !(Token.isUnresolved(runtimeRoleArn) || localRole.test(runtimeRoleArn))) {
      throw new Error('Project functions require one exact execution role.');
    }
    return [
      allow(['cloudformation:CreateStack', 'cloudformation:UpdateStack', 'cloudformation:CreateChangeSet'],
        stack, { ...create, ...noRole }),
      allow(['cloudformation:DeleteStack', 'cloudformation:CancelUpdateStack', 'cloudformation:ContinueUpdateRollback',
        'cloudformation:RollbackStack'], stack, noRole),
      allow(namespaced('cloudformation', 'DescribeStacks DescribeStackEvents DescribeStackResource DescribeStackResources ' +
        'ListStackResources GetStackPolicy GetTemplate GetTemplateSummary DescribeChangeSet ExecuteChangeSet ' +
        'DeleteChangeSet ListChangeSets'), stack),
      allow('iam:PassRole', runtimeRoleArn, { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } }),
      allow('lambda:CreateFunction', fn, create),
      allow(namespaced('lambda', 'GetFunction GetFunctionConfiguration GetRuntimeManagementConfig GetFunctionCodeSigningConfig ' +
        'GetFunctionRecursionConfig GetFunctionScalingConfig GetFunctionConcurrency ListTags GetPolicy GetFunctionUrlConfig ' +
        'ListFunctionUrlConfigs ListVersionsByFunction ListAliases GetAlias GetFunctionEventInvokeConfig ListFunctionEventInvokeConfigs ' +
        'ListProvisionedConcurrencyConfigs GetProvisionedConcurrencyConfig'), fn),
      allow(namespaced('lambda', 'UpdateFunctionCode UpdateFunctionConfiguration PutFunctionConcurrency DeleteFunctionConcurrency ' +
        'PutFunctionEventInvokeConfig UpdateFunctionEventInvokeConfig DeleteFunctionEventInvokeConfig PutRuntimeManagementConfig ' +
        'PutFunctionRecursionConfig'), fn, owned),
      // Aliases and versions do not have their own tags. Their ARNs include the parent function name.
      allow(namespaced('lambda', 'DeleteFunction PublishVersion CreateAlias UpdateAlias DeleteAlias InvokeFunction ' +
        'CreateFunctionUrlConfig UpdateFunctionUrlConfig DeleteFunctionUrlConfig InvokeFunctionUrl RemovePermission'), fn),
      // StringEquals deliberately matches the literal public principal, not every AWS principal.
      allow('lambda:AddPermission', fn, { StringEquals: { 'lambda:Principal': ['*', 'apigateway.amazonaws.com'] } }),
      allow('dynamodb:CreateTable', table, create),
      allow(namespaced('dynamodb', 'ListTagsOfResource GetResourcePolicy DescribeContributorInsights DescribeKinesisStreamingDestination ' +
        'DescribeTimeToLive DescribeContinuousBackups'), table),
      allow(namespaced('dynamodb', 'DeleteTable UpdateTable UpdateTimeToLive UpdateContinuousBackups'), table, owned),
      ...ddbData,
      tag(['cloudformation:TagResource', 'lambda:TagResource', 'dynamodb:TagResource'], [stack, fn, table]),
      allow(['cloudformation:UntagResource', 'lambda:UntagResource', 'dynamodb:UntagResource'], [stack, fn, table], mutable),
    ];
  }
  const storage = [
    allow('logs:CreateLogGroup', logs, create),
    tag(['logs:TagResource', 'logs:TagLogGroup'], logs),
    allow(['logs:UntagResource', 'logs:UntagLogGroup'], logs, mutable),
    // CloudFormation queries group metadata to stabilize create and deletion.
    // DescribeLogGroups has no resource-level IAM support. Reads of events do.
    allow('logs:DescribeLogGroups', '*', regional),
    allow(namespaced('logs', 'DeleteLogGroup DescribeLogStreams ListTagsForResource ListTagsLogGroup FilterLogEvents ' +
      'PutRetentionPolicy DeleteRetentionPolicy CreateLogStream'), logs),
    allow(namespaced('logs', 'GetLogEvents PutLogEvents DeleteLogStream'), logs + ':log-stream:*'),
    allow('s3:CreateBucket', bucket, {
      StringEquals: { ...regional.StringEquals, ...request, ...(region !== 'us-east-1' && { 's3:LocationConstraint': region }) },
      StringEqualsIfExists: { ...(region === 'us-east-1' && { 's3:LocationConstraint': region }), 's3:x-amz-acl': 'private',
        's3:x-amz-object-ownership': 'BucketOwnerEnforced' },
      Null: { 's3:x-amz-grant-full-control': 'true', 's3:x-amz-grant-read': 'true',
        's3:x-amz-grant-read-acp': 'true', 's3:x-amz-grant-write': 'true', 's3:x-amz-grant-write-acp': 'true' },
    }),
    // PutBucketTagging replaces the complete tag set. Use additive tagging instead.
    allow('s3:TagResource', bucket, { StringEquals: s3Owner, StringEqualsIfExists: { ...request, ...existing } }),
    allow('s3:UntagResource', bucket, { StringEquals: s3Owner, ...mutable }),
    allow(namespaced('s3', 'GetBucketTagging GetBucketVersioning PutBucketVersioning GetBucketPublicAccessBlock ' +
      'GetBucketOwnershipControls GetAccelerateConfiguration GetLifecycleConfiguration PutLifecycleConfiguration ' +
      'GetAnalyticsConfiguration GetBucketCORS PutBucketCORS GetInventoryConfiguration GetBucketLogging ' +
      'GetMetricsConfiguration GetBucketNotification GetReplicationConfiguration GetBucketWebsite GetBucketObjectLockConfiguration ' +
      'ListTagsForResource GetBucketAbac GetIntelligentTieringConfiguration GetBucketMetadataTableConfiguration ' +
      'GetBucketDefaultStorageClass GetEncryptionConfiguration PutEncryptionConfiguration ListBucketVersions ' +
      'ListBucketMultipartUploads DeleteBucket'), bucket, { StringEquals: s3Owner }),
    allow('s3:DeleteObjectVersion', bucket + '/*', { StringEquals: s3Owner }),
    ...objects,
  ];
  const services = [
    allow(['sqs:CreateQueue', 'sns:CreateTopic', 'ecr:CreateRepository'], [queue, topic, registry], create),
    tag(['sqs:TagQueue', 'sns:TagResource', 'ecr:TagResource'], [queue, topic, registry]),
    allow(['sqs:UntagQueue', 'sns:UntagResource', 'ecr:UntagResource'], [queue, topic, registry], mutable),
    ...messages,
    allow(namespaced('sqs', 'DeleteQueue ListQueueTags ListDeadLetterSourceQueues SetQueueAttributes PurgeQueue'), queue, owned),
    allow(namespaced('sns', 'GetTopicAttributes SetTopicAttributes ListTagsForResource ListSubscriptionsByTopic DeleteTopic'), topic, owned),
    allow('sns:Subscribe', topic, { StringEquals: { ...existing, 'sns:Protocol': 'sqs' }, StringLike: { 'sns:Endpoint': queue } }),
    allow('ecr:GetAuthorizationToken', '*', regional),
    allow(namespaced('ecr', 'BatchCheckLayerAvailability BatchDeleteImage BatchGetImage CompleteLayerUpload DeleteLifecyclePolicy ' +
      'DeleteRepository DescribeImages DescribeImageScanFindings DescribeRepositories GetDownloadUrlForLayer GetLifecyclePolicy ' +
      'GetRepositoryPolicy InitiateLayerUpload ListImages ListTagsForResource PutImage PutImageScanningConfiguration ' +
      'PutImageTagMutability PutLifecyclePolicy StartImageScan UploadLayerPart'), registry, owned),
  ];
  const rest = 'arn:aws:apigateway:' + region + '::/restapis';
  const publicApi = [
    // REST APIs have generated IDs. Their child resources inherit the API's
    // IAM tags. No generic /tags, domain, account, VPC link or API mapping writes.
    allow('apigateway:POST', rest, create),
    allow(namespaced('apigateway', 'GET POST PUT PATCH DELETE'), rest + '/*', owned),
    { Effect: 'Deny', Action: ['route53:*', 'route53domains:*', 'route53resolver:*'], Resource: '*' },
  ];
  return { prefix, bucketPrefix, tags, runtimeStatements, workerStatements, storage, services, publicApi };
}

// IAM caps the aggregate inline role policy at 10,240 characters. Content hashes
// keep releases reversible without mutating a policy already used by another task.
export function projectManagedPolicies(options) {
  const { scope, account, region, resourceNamePrefix, factoryScopedNames } = options;
  const { storage, services, publicApi, tags } = projectDeploymentAccess(options);
  const names = infrastructureNames(scope, { resourceNamePrefix, factoryScopedNames });
  const network = projectNetworkStatements({ account, region, tags });
  return Object.entries({ storage, services, api: publicApi, network }).map(([purpose, Statement]) => {
    const document = { Version: '2012-10-17', Statement };
    const bytes = JSON.stringify(document);
    if (!Statement.length || bytes.length > 6144) throw new Error('Invalid IAM policy size for ' + purpose + ': ' + bytes.length);
    const name = names.label('employee-' + purpose + '-' + digest(bytes));
    const path = '/factory/' + scope + '/';
    return { name, path, arn: 'arn:aws:iam::' + account + ':policy' + path + name, document };
  });
}
