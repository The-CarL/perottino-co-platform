import { createHash } from 'node:crypto';

// Diagnostics are untrusted shell text. Emit only tokens from our own vocabulary.
// Unknown operations retain a known service when possible. Never emit a captured
// argument, principal, ARN, provider message, URL or free-form action name.
const permissions = {
  cloudformation: 'CreateStack UpdateStack DeleteStack DescribeStacks DescribeStackEvents DescribeStackResources ListStackResources GetTemplate ValidateTemplate CreateChangeSet DescribeChangeSet ExecuteChangeSet DeleteChangeSet CancelUpdateStack ContinueUpdateRollback RollbackStack TagResource UntagResource',
  logs: 'CreateLogGroup CreateLogStream PutLogEvents GetLogEvents FilterLogEvents DeleteLogGroup DeleteLogStream DescribeLogGroups DescribeLogStreams PutRetentionPolicy DeleteRetentionPolicy TagResource UntagResource TagLogGroup UntagLogGroup ListTagsForResource',
  cloudwatch: 'PutMetricData PutMetricAlarm DeleteAlarms GetMetricData ListMetrics',
  lambda: 'CreateEventSourceMapping GetEventSourceMapping ListEventSourceMappings UpdateEventSourceMapping DeleteEventSourceMapping CreateFunction GetFunction GetFunctionConfiguration UpdateFunctionCode UpdateFunctionConfiguration DeleteFunction InvokeFunction InvokeFunctionUrl PublishVersion CreateAlias UpdateAlias DeleteAlias AddPermission RemovePermission GetPolicy CreateFunctionUrlConfig UpdateFunctionUrlConfig DeleteFunctionUrlConfig GetFunctionUrlConfig GetFunctionConcurrency PutFunctionConcurrency DeleteFunctionConcurrency TagResource UntagResource ListTags',
  dynamodb: 'CreateTable DescribeTable UpdateTable DeleteTable ListTables PutItem UpdateItem GetItem DeleteItem Query Scan BatchGetItem BatchWriteItem ConditionCheckItem UpdateTimeToLive UpdateContinuousBackups TagResource UntagResource ListTagsOfResource',
  s3: 'CreateBucket DeleteBucket ListBucket ListAllMyBuckets GetBucketLocation PutBucketPolicy GetBucketPolicy GetObject PutObject DeleteObject GetObjectVersion DeleteObjectVersion PutBucketTagging GetBucketTagging GetBucketPublicAccessBlock PutBucketPublicAccessBlock PutBucketVersioning TagResource UntagResource ListBuckets ListObjectsV2 HeadObject HeadBucket',
  iam: 'PassRole CreateRole GetRole DeleteRole UpdateRole UpdateAssumeRolePolicy AttachRolePolicy DetachRolePolicy ListAttachedRolePolicies ListRolePolicies PutRolePolicy DeleteRolePolicy GetRolePolicy PutRolePermissionsBoundary DeleteRolePermissionsBoundary TagRole UntagRole CreatePolicy CreateServiceLinkedRole',
  sts: 'AssumeRole GetCallerIdentity',
  route53: 'ChangeResourceRecordSets ListResourceRecordSets GetHostedZone ListHostedZones CreateHostedZone GetChange',
  acm: 'RequestCertificate DescribeCertificate DeleteCertificate AddTagsToCertificate',
  apigateway: 'GET POST PUT PATCH DELETE',
  'execute-api': 'Invoke ManageConnections',
  ec2: 'RunInstances StartInstances TerminateInstances StopInstances DescribeInstances CreateTags DeleteTags CreateVpc DeleteVpc DescribeVpcs CreateSubnet DeleteSubnet CreateInternetGateway AttachInternetGateway CreateRouteTable AssociateRouteTable CreateRoute CreateNetworkInterface DeleteNetworkInterface CreateSecurityGroup AuthorizeSecurityGroupIngress AuthorizeSecurityGroupEgress RevokeSecurityGroupIngress DeleteSecurityGroup DescribeSubnets DescribeSecurityGroups',
  ecs: 'RunTask StopTask DescribeTasks ListTasks RegisterTaskDefinition DescribeTaskDefinition DeregisterTaskDefinition CreateCluster DescribeClusters DeleteCluster CreateService DescribeServices ListServices UpdateService DeleteService ListTagsForResource TagResource UntagResource',
  ecr: 'CreateRepository DeleteRepository GetAuthorizationToken PutImage BatchGetImage InitiateLayerUpload UploadLayerPart CompleteLayerUpload BatchCheckLayerAvailability TagResource UntagResource',
  elasticloadbalancing: 'CreateLoadBalancer DescribeLoadBalancers ModifyLoadBalancerAttributes SetSecurityGroups SetSubnets DeleteLoadBalancer CreateListener DescribeListeners ModifyListener DeleteListener CreateRule DescribeRules ModifyRule DeleteRule CreateTargetGroup DescribeTargetGroups ModifyTargetGroup DeleteTargetGroup RegisterTargets DeregisterTargets DescribeTargetHealth AddTags DescribeTags RemoveTags',
  rds: 'CreateDBCluster DeleteDBCluster ModifyDBCluster CreateDBInstance ModifyDBInstance DeleteDBInstance CreateDBSubnetGroup AddTagsToResource',
  sqs: 'CreateQueue DeleteQueue ListQueueTags GetQueueUrl GetQueueAttributes SetQueueAttributes SendMessage ReceiveMessage DeleteMessage TagQueue UntagQueue',
  sns: 'CreateTopic DeleteTopic SetTopicAttributes Publish Subscribe TagResource UntagResource',
  events: 'CreateEventBus UpdateEventBus DescribeEventBus DeleteEventBus PutRule PutEvents PutTargets RemoveTargets DescribeRule EnableRule DisableRule DeleteRule ListTagsForResource ListTargetsByRule TagResource UntagResource',
  secretsmanager: 'CreateSecret GetSecretValue DescribeSecret PutSecretValue UpdateSecret DeleteSecret TagResource UntagResource',
  kms: 'Encrypt Decrypt GenerateDataKey',
  'cognito-idp': 'DescribeUserPool DescribeUserPoolClient DescribeUserPoolDomain CreateUserPoolDomain GetUserPoolMfaConfig DescribeManagedLoginBrandingByClient CreateManagedLoginBranding ListTagsForResource CreateUserPool UpdateUserPool DeleteUserPool CreateUserPoolClient TagResource UntagResource',
  codebuild: 'CreateProject UpdateProject DeleteProject StartBuild BatchGetBuilds',
  cloudfront: 'GetDistribution GetDistributionConfig ListTagsForResource CreateDistribution CreateDistributionWithTags UpdateDistribution DeleteDistribution TagResource',
  amplify: 'CreateApp UpdateApp DeleteApp StartDeployment',
  apprunner: 'CreateService UpdateService DeleteService StartDeployment',
  elasticfilesystem: 'CreateFileSystem DeleteFileSystem CreateMountTarget TagResource',
  bedrock: 'InvokeModel InvokeModelWithResponseStream',
  ses: 'SendEmail SendRawEmail',
  ssm: 'GetParameter PutParameter DeleteParameter',
  xray: 'PutTraceSegments PutTelemetryRecords',
  aws: '',
};
const actions = new Map();
const operations = new Map();
for (const [service,list] of Object.entries(permissions)) {
  for (const op of [...list.split(' ').filter(Boolean),'UnknownAction']) {
    const action = service + ':' + op;
    actions.set(action.toLowerCase(),action);
    operations.set(op,operations.has(op) ? null : action);
  }
}
const reasons = new Set(['access_denied','explicit_deny','no_identity_policy','no_resource_policy','permissions_boundary','service_control_policy']);
export const isAwsAction = value => typeof value==='string' && value.length<=128 && actions.get(value.toLowerCase())===value;
export const isAwsReason = value => reasons.has(value);
export const isResourceRef = value => typeof value==='string' && /^aws-[0-9a-f]{16}$/.test(value);
const fingerprint = arn => 'aws-'+createHash('sha256').update(arn).digest('hex').slice(0,16);
export function iamDenial(command,roleArn) {
  const action='iam:'+(command?.constructor?.name ?? '').replace(/Command$/,'');
  return {action:isAwsAction(action) ? action : 'iam:UnknownAction',reasonCode:'access_denied',
    resourceId:fingerprint(roleArn)};
}
const maxDenials = 16; // Four additional DynamoDB records per observation, plus guards and receipt.
export function validDenials(items) {
  return Array.isArray(items) && items.length>0 && items.length<=maxDenials && items.every(item=>
    item && isAwsAction(item.action) && isAwsReason(item.reasonCode) &&
    (!Object.hasOwn(item,'resourceId') || isResourceRef(item.resourceId)) &&
    Object.keys(item).every(k=>['action','reasonCode','resourceId'].includes(k)));
}
function reason(line) {
  if (/permissions? boundary/i.test(line)) return 'permissions_boundary';
  if (/service control policy/i.test(line)) return 'service_control_policy';
  if (/explicit deny/i.test(line)) return 'explicit_deny';
  if (/no identity-based policy/i.test(line)) return 'no_identity_policy';
  if (/no resource-based policy/i.test(line)) return 'no_resource_policy';
  return 'access_denied';
}

// The same denial can appear multiple times in one stack event listing. Bound
// input, work and the number of records written with a single native receipt.
export function awsDenials(command,output) {
  if (typeof output!=='string' || !output) return [];
  const cmd=typeof command==='string' ? command.slice(0,8192) : '';
  const cli=/(?:^|[\s'"/;|&])aws\s+(?:(?:--(?:region|profile)\s+\S+|--no-cli-pager)\s+)*([a-z0-9-]+)\s+([a-z0-9-]+)/.exec(cmd);
  const cliService=cli?.[1]==='s3api' ? 's3' : cli?.[1]==='elbv2' ? 'elasticloadbalancing' : cli?.[1];
  const sample=output.length<=131072 ? output : output.slice(0,65536)+'\n'+output.slice(-65536);
  const found=new Map();
  for (const chunk of sample.split(/\r?\n|(?="ResourceStatusReason"\s*:)/i)) {
    const line=chunk.length<=8192 ? chunk : chunk.slice(0,4096)+' '+chunk.slice(-4096);
    const denied=/\b(?:Access ?Denied(?:Exception)?|UnauthorizedOperation|NotAuthorizedException|is not authorized to perform)\b|\(403\) when calling the \w+ operation: Forbidden/i.test(line);
    if (!denied) continue;
    const iam=/\b(?:perform(?: action)?|allows? (?:the )?)(?::?\s*)['"]?([a-z0-9-]{2,40}):([a-z][a-z0-9]{0,80})\b/i.exec(line);
    const operation=/\bwhen calling the ([A-Za-z0-9]+) operation\b/i.exec(line)?.[1];
    if (!cli && !operation && !iam && !/\barn:aws:|\bHandlerErrorCode\b|\baws-sdk\b|\bAmazon[A-Z]/.test(line)) continue;
    // Reading a failed stack event succeeded. Without an explicit action, the
    // handler's error must not be attributed to DescribeStackEvents itself.
    const stackEvent=/\b(?:ResourceStatusReason|HandlerErrorCode|Resource handler returned message)\b/i.test(line);
    const provider=stackEvent ? /\bAWS::([A-Za-z0-9]+)::/i.exec(line)?.[1]?.toLowerCase() : undefined;
    const namespace={cognito:'cognito-idp',elasticloadbalancingv2:'elasticloadbalancing',apigatewayv2:'apigateway'};
    const service=iam?.[1].toLowerCase() ?? (stackEvent ? (namespace[provider] ?? provider) : cliService);
    const name=iam?.[2] ?? operation ?? (stackEvent ? 'UnknownAction' :
      cli?.[2].split('-').map(t=>t.charAt(0).toUpperCase()+t.slice(1)).join(''));
    const action=service ? actions.get((service+':'+name).toLowerCase()) ?? actions.get(service+':unknownaction') ?? 'aws:UnknownAction' :
      operations.get(name) || 'aws:UnknownAction';
    const arn=/\bon resources?:?\s*['"]?(arn:aws:[A-Za-z0-9:_.@+*\/-]{1,2048})/i.exec(line)?.[1];
    const resourceId=arn && fingerprint(arn);
    const metadata={action,reasonCode:reason(line),...(resourceId && {resourceId})};
    found.set(JSON.stringify(metadata),metadata);
    if (found.size===maxDenials) break;
  }
  return [...found.values()];
}
