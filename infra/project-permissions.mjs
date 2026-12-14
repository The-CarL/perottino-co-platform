import { createHash } from 'node:crypto';
import { Token } from 'aws-cdk-lib';
import { infrastructureNames } from './naming.mjs';

// The shared employee role can operate company-built applications. Every AWS
// resource ARN here is disjoint from the platform (directory, mail, roles and
// credentials). CloudFormation acts with the calling worker's own permissions.
export function projectDeploymentAccess({ account, region, scope, resourceNamePrefix, factoryScopedNames }) {
  if (!/^\d{12}$/.test(account) || !/^[a-z]{2}-[a-z]+-\d$/.test(region)) {
    throw new Error('Project deployment requires an AWS account and commercial region.');
  }
  const names = infrastructureNames(scope, { resourceNamePrefix, factoryScopedNames });
  const prefix = names.name('app') + '-';
  if (prefix.length >= 64) throw new Error('Choose a shorter project deployment namespace for Lambda.');
  // S3 uses a single global namespace and a 63-character limit.
  const installation = createHash('sha256').update([account, region, scope].join('/')).digest('hex').slice(0, 12);
  const bucketPrefix = names.label('app') + '-' + installation + '-';
  const tags = { 'factory:s': scope, 'perottino:assessment': scope, 'perottino:purpose': 'project-workload' };
  const requestedTags = Object.fromEntries(Object.entries(tags).map(([key, value]) => ['aws:RequestTag/' + key, value]));
  const appArn = (service, resource) => 'arn:aws:' + service + ':' + region + ':' + account + ':' + resource;
  const stack = appArn('cloudformation', 'stack/' + prefix + '*/*');
  const fn = appArn('lambda', 'function:' + prefix + '*');
  const table = appArn('dynamodb', 'table/' + prefix + '*');
  const logGroup = appArn('logs', 'log-group:/aws/lambda/' + prefix + '*');
  const bucket = 'arn:aws:s3:::' + bucketPrefix + '*';
  const owner = { StringEquals: { 's3:ResourceAccount': account, 'aws:RequestedRegion': region } };
  const mutableTagKeys = { 'ForAllValues:StringNotEquals': { 'aws:TagKeys': Object.keys(tags) },
    Null: { 'aws:TagKeys': 'false' } };
  const allow = (Action, Resource, Condition) => ({
    Effect: 'Allow', Action, Resource, ...(Condition && { Condition }),
  });

  const data = [
    allow(['dynamodb:DescribeTable', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem',
      'dynamodb:DeleteItem', 'dynamodb:BatchGetItem', 'dynamodb:BatchWriteItem', 'dynamodb:ConditionCheckItem'], table),
    allow(['dynamodb:Query', 'dynamodb:Scan'], [table, table + '/index/*']),
    allow(['s3:GetBucketLocation', 's3:ListBucket'], bucket, owner),
    allow(['s3:GetObject', 's3:GetObjectVersion', 's3:PutObject', 's3:DeleteObject',
      's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'], bucket + '/*', owner),
  ];
  const runtimeStatements = [
    // Lambda normally creates its own untagged default log group on first use.
    allow('logs:CreateLogGroup', logGroup),
    allow(['logs:CreateLogStream', 'logs:PutLogEvents'], logGroup + ':log-stream:*'),
    ...data,
  ];
  function workerStatements(runtimeRoleArn) {
    const localRole = new RegExp('^arn:aws:iam::' + account + ':role/[A-Za-z0-9/+=,.@_-]+$');
    if (typeof runtimeRoleArn !== 'string' || !(Token.isUnresolved(runtimeRoleArn) || localRole.test(runtimeRoleArn))) {
      throw new Error('Project functions require one exact execution role.');
    }
    return [
      // A scoped stack also scopes all AWS CLI deploy-generated change sets.
      // Explicit resource names are required in project-owned templates.
      allow(['cloudformation:CreateStack', 'cloudformation:UpdateStack', 'cloudformation:CreateChangeSet'], stack, {
        StringEquals: requestedTags, Null: { 'cloudformation:RoleArn': 'true' },
      }),
      allow('cloudformation:DeleteStack', stack, { Null: { 'cloudformation:RoleArn': 'true' } }),
      allow(['cloudformation:DescribeStacks', 'cloudformation:DescribeStackEvents',
        'cloudformation:DescribeStackResource', 'cloudformation:DescribeStackResources',
        'cloudformation:ListStackResources', 'cloudformation:GetStackPolicy',
        'cloudformation:GetTemplate', 'cloudformation:GetTemplateSummary',
        'cloudformation:DescribeChangeSet', 'cloudformation:ExecuteChangeSet', 'cloudformation:DeleteChangeSet',
        'cloudformation:ListChangeSets'], stack),
      allow('iam:PassRole', runtimeRoleArn, { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } }),
      allow('lambda:CreateFunction', fn, { StringEquals: requestedTags }),
      allow(['lambda:GetFunction', 'lambda:GetFunctionConfiguration', 'lambda:GetRuntimeManagementConfig',
        'lambda:GetFunctionCodeSigningConfig', 'lambda:GetFunctionRecursionConfig', 'lambda:GetFunctionScalingConfig',
        'lambda:UpdateFunctionCode', 'lambda:UpdateFunctionConfiguration', 'lambda:DeleteFunction',
        'lambda:PublishVersion', 'lambda:ListVersionsByFunction', 'lambda:CreateAlias', 'lambda:GetAlias',
        'lambda:ListAliases', 'lambda:UpdateAlias', 'lambda:DeleteAlias',
        'lambda:InvokeFunction', 'lambda:CreateFunctionUrlConfig', 'lambda:UpdateFunctionUrlConfig',
        'lambda:DeleteFunctionUrlConfig', 'lambda:GetFunctionUrlConfig', 'lambda:InvokeFunctionUrl',
        'lambda:GetPolicy', 'lambda:RemovePermission', 'lambda:ListTags'], fn),
      // Standard public Function URLs need a resource policy on the app's own function.
      allow('lambda:AddPermission', fn, { StringEquals: { 'lambda:Principal': '*' } }),
      allow('dynamodb:CreateTable', table, { StringEquals: requestedTags }),
      allow(['dynamodb:DeleteTable', 'dynamodb:UpdateTable', 'dynamodb:ListTagsOfResource',
        'dynamodb:GetResourcePolicy', 'dynamodb:DescribeContributorInsights', 'dynamodb:DescribeKinesisStreamingDestination',
        'dynamodb:DescribeTimeToLive', 'dynamodb:UpdateTimeToLive',
        'dynamodb:DescribeContinuousBackups', 'dynamodb:UpdateContinuousBackups'], table),
      allow(['cloudformation:TagResource', 'lambda:TagResource', 'dynamodb:TagResource'], [stack, fn, table],
        { StringEqualsIfExists: requestedTags }),
      allow(['cloudformation:UntagResource', 'lambda:UntagResource', 'dynamodb:UntagResource'], [stack, fn, table], mutableTagKeys),
      allow(['logs:DescribeLogStreams', 'logs:FilterLogEvents', 'logs:PutRetentionPolicy'], logGroup),
      allow('logs:GetLogEvents', logGroup + ':log-stream:*'),
      // Ordinary general-purpose buckets start with ACLs disabled and public access blocked.
      // SDKs/CloudFormation can tag a new bucket after creation.
      allow('s3:CreateBucket', bucket, {
        StringEquals: { 'aws:RequestedRegion': region, ...(region !== 'us-east-1' && { 's3:LocationConstraint': region }) },
        StringEqualsIfExists: { ...(region === 'us-east-1' && { 's3:LocationConstraint': region }), 's3:x-amz-acl': 'private',
          's3:x-amz-object-ownership': 'BucketOwnerEnforced' },
        Null: { 's3:x-amz-grant-full-control': 'true', 's3:x-amz-grant-read': 'true',
          's3:x-amz-grant-read-acp': 'true', 's3:x-amz-grant-write': 'true', 's3:x-amz-grant-write-acp': 'true' },
      }),
      allow(['s3:GetBucketTagging', 's3:PutBucketTagging', 's3:TagResource', 's3:GetBucketVersioning',
        's3:PutBucketVersioning', 's3:GetBucketPublicAccessBlock', 's3:GetBucketOwnershipControls',
        's3:GetAccelerateConfiguration', 's3:GetLifecycleConfiguration', 's3:GetAnalyticsConfiguration',
        's3:GetBucketCORS', 's3:GetInventoryConfiguration', 's3:GetBucketLogging', 's3:GetMetricsConfiguration',
        's3:GetBucketNotification', 's3:GetReplicationConfiguration', 's3:GetBucketWebsite',
        's3:GetBucketObjectLockConfiguration', 's3:ListTagsForResource', 's3:GetBucketAbac',
        's3:GetIntelligentTieringConfiguration', 's3:GetBucketMetadataTableConfiguration', 's3:GetBucketDefaultStorageClass',
        's3:GetEncryptionConfiguration', 's3:ListBucketVersions', 's3:ListBucketMultipartUploads',
        's3:DeleteBucket'], bucket, owner),
      allow('s3:DeleteObjectVersion', bucket + '/*', owner),
      ...data,
    ];
  }
  return { prefix, bucketPrefix, tags, runtimeStatements, workerStatements };
}
