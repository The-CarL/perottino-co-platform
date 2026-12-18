import { createHash } from 'node:crypto';

// Diagnostics are untrusted shell text. Emit only tokens from our own vocabulary.
// Unknown operations retain a known service when possible. Never emit a captured
// argument, principal, ARN, provider message, URL or free-form action name.
const permissions = {
  cloudformation: 'CreateStack UpdateStack DeleteStack DescribeStacks DescribeStackEvents DescribeStackResources ListStackResources GetTemplate ValidateTemplate CreateChangeSet DescribeChangeSet ExecuteChangeSet DeleteChangeSet CancelUpdateStack ContinueUpdateRollback RollbackStack TagResource UntagResource DetectStackDrift DetectStackResourceDrift DescribeStackResource ListStacks ListExports DescribeStackDriftDetectionStatus DescribeStackResourceDrifts',
  logs: 'CreateLogGroup CreateLogStream PutLogEvents GetLogEvents FilterLogEvents DeleteLogGroup DeleteLogStream DescribeLogGroups DescribeLogStreams PutRetentionPolicy DeleteRetentionPolicy TagResource UntagResource TagLogGroup UntagLogGroup ListTagsForResource DeleteResourcePolicy PutResourcePolicy StartQuery GetQueryResults ListTagsLogGroup',
  cloudwatch: 'PutMetricData PutMetricAlarm DeleteAlarms GetMetricData ListMetrics PutCompositeAlarm PutDashboard PutLogAlarm TagResource UntagResource',
  lambda: 'CreateEventSourceMapping GetEventSourceMapping ListEventSourceMappings UpdateEventSourceMapping DeleteEventSourceMapping CreateFunction GetFunction GetFunctionConfiguration UpdateFunctionCode UpdateFunctionConfiguration DeleteFunction InvokeFunction InvokeFunctionUrl PublishVersion CreateAlias UpdateAlias DeleteAlias AddPermission RemovePermission GetPolicy CreateFunctionUrlConfig UpdateFunctionUrlConfig DeleteFunctionUrlConfig GetFunctionUrlConfig GetFunctionConcurrency PutFunctionConcurrency DeleteFunctionConcurrency TagResource UntagResource ListTags',
  dynamodb: 'CreateTable DescribeTable UpdateTable DeleteTable ListTables PutItem UpdateItem GetItem DeleteItem Query Scan BatchGetItem BatchWriteItem ConditionCheckItem UpdateTimeToLive UpdateContinuousBackups TagResource UntagResource ListTagsOfResource DeleteBackup DeleteResourcePolicy DescribeBackup DescribeContinuousBackups DescribeStream GetRecords GetResourcePolicy GetShardIterator PutResourcePolicy DescribeTimeToLive',
  s3: 'CreateBucket DeleteBucket ListBucket ListAllMyBuckets GetBucketLocation PutBucketPolicy GetBucketPolicy GetObject PutObject DeleteObject GetObjectVersion DeleteObjectVersion PutBucketTagging GetBucketTagging GetBucketPublicAccessBlock PutBucketPublicAccessBlock PutBucketVersioning TagResource UntagResource ListBuckets ListObjectsV2 HeadObject HeadBucket ListBucketVersions ListObjects GetBucketVersioning GetBucketPolicyStatus GetBucketEncryption PutBucketEncryption',
  iam: 'PassRole CreateRole GetRole DeleteRole UpdateRole UpdateAssumeRolePolicy AttachRolePolicy DetachRolePolicy ListAttachedRolePolicies ListRolePolicies PutRolePolicy DeleteRolePolicy GetRolePolicy PutRolePermissionsBoundary DeleteRolePermissionsBoundary TagRole UntagRole CreatePolicy CreateServiceLinkedRole ListRoles ListPolicies GetPolicyVersion GetPolicy ListRoleTags',
  sts: 'AssumeRole GetCallerIdentity',
  route53: 'ChangeResourceRecordSets ListResourceRecordSets GetHostedZone ListHostedZones CreateHostedZone GetChange ListHostedZonesByName ListTagsForResource',
  acm: 'RequestCertificate DescribeCertificate DeleteCertificate AddTagsToCertificate ListCertificates ListTagsForCertificate RemoveTagsFromCertificate',
  apigateway: 'GET POST PUT PATCH DELETE',
  'execute-api': 'Invoke ManageConnections',
  ec2: 'RunInstances StartInstances TerminateInstances StopInstances DescribeInstances CreateTags DeleteTags CreateVpc DeleteVpc DescribeVpcs CreateSubnet DeleteSubnet CreateInternetGateway AttachInternetGateway CreateRouteTable AssociateRouteTable CreateRoute CreateNetworkInterface DeleteNetworkInterface CreateSecurityGroup AuthorizeSecurityGroupIngress AuthorizeSecurityGroupEgress RevokeSecurityGroupIngress DeleteSecurityGroup DescribeSubnets DescribeSecurityGroups GetSecurityGroupsForVpc ValidateSecurityGroupQuotasForInterface DescribeNetworkInterfaces DescribeRouteTables DescribeInternetGateways DescribeAvailabilityZones DescribeVpcAttribute ModifyVpcAttribute ModifySubnetAttribute CreateVolume DeleteVolume DescribeVolumes AttachVolume DetachVolume DescribeImages DeleteRoute DeleteRouteTable DisassociateRouteTable DetachInternetGateway DeleteInternetGateway RevokeSecurityGroupEgress',
  ecs: 'RunTask StopTask DescribeTasks ListTasks RegisterTaskDefinition DescribeTaskDefinition DeregisterTaskDefinition CreateCluster DescribeClusters DeleteCluster CreateService DescribeServices ListServices UpdateService DeleteService ListTagsForResource TagResource UntagResource CreateTaskSet ExecuteCommand PutClusterCapacityProviders PutSystemLogEvents StartTask UpdateCluster UpdateServicePrimaryTaskSet UpdateTaskSet DeleteTaskDefinitions ListTaskDefinitions ListTaskDefinitionFamilies ListClusters DescribeContainerInstances ListContainerInstances ListAccountSettings',
  ecr: 'CreateRepository DeleteRepository GetAuthorizationToken PutImage BatchGetImage InitiateLayerUpload UploadLayerPart CompleteLayerUpload BatchCheckLayerAvailability TagResource UntagResource DeleteRepositoryPolicy DescribeRepositories GetDownloadUrlForLayer SetRepositoryPolicy DescribeImages ListImages BatchDeleteImage',
  elasticloadbalancing: 'CreateLoadBalancer DescribeLoadBalancers ModifyLoadBalancerAttributes SetSecurityGroups SetSubnets DeleteLoadBalancer CreateListener DescribeListeners ModifyListener DeleteListener CreateRule DescribeRules ModifyRule DeleteRule CreateTargetGroup DescribeTargetGroups ModifyTargetGroup DeleteTargetGroup RegisterTargets DeregisterTargets DescribeTargetHealth AddTags DescribeTags RemoveTags DescribeLoadBalancerAttributes DescribeTargetGroupAttributes ModifyTargetGroupAttributes',
  rds: 'CreateDBCluster DeleteDBCluster ModifyDBCluster CreateDBInstance ModifyDBInstance DeleteDBInstance CreateDBSubnetGroup AddTagsToResource DescribeDBClusters DescribeDBInstances DescribeDBSubnetGroups',
  sqs: 'CreateQueue DeleteQueue ListQueueTags GetQueueUrl GetQueueAttributes SetQueueAttributes SendMessage ReceiveMessage DeleteMessage TagQueue UntagQueue AddPermission ListQueues',
  sns: 'CreateTopic DeleteTopic SetTopicAttributes Publish Subscribe TagResource UntagResource AddPermission',
  events: 'CreateEventBus UpdateEventBus DescribeEventBus DeleteEventBus PutRule PutEvents PutTargets RemoveTargets DescribeRule EnableRule DisableRule DeleteRule ListTagsForResource ListTargetsByRule TagResource UntagResource PutPermission RemovePermission',
  secretsmanager: 'CreateSecret GetSecretValue DescribeSecret PutSecretValue UpdateSecret DeleteSecret TagResource UntagResource AddReplicaRegions ListSecrets',
  kms: 'Encrypt Decrypt GenerateDataKey',
  'cognito-idp': 'DescribeUserPool DescribeUserPoolClient DescribeUserPoolDomain CreateUserPoolDomain GetUserPoolMfaConfig DescribeManagedLoginBrandingByClient CreateManagedLoginBranding ListTagsForResource CreateUserPool UpdateUserPool DeleteUserPool CreateUserPoolClient TagResource UntagResource ListUserPools ListUserPoolClients DeleteUserPoolClient UpdateUserPoolClient DeleteUserPoolDomain SetUserPoolMfaConfig CreateIdentityProvider DescribeIdentityProvider UpdateIdentityProvider DeleteIdentityProvider ListIdentityProviders UpdateManagedLoginBranding DeleteManagedLoginBranding GetUICustomization SetUICustomization AdminGetUser SignUp InitiateAuth',
  codebuild: 'CreateProject UpdateProject DeleteProject StartBuild BatchGetBuilds',
  cloudfront: 'GetDistribution GetDistributionConfig ListTagsForResource CreateDistribution CreateDistributionWithTags UpdateDistribution DeleteDistribution TagResource CreateInvalidation GetInvalidation ListInvalidations ListDistributions',
  amplify: 'CreateApp UpdateApp DeleteApp StartDeployment',
  apprunner: 'CreateService UpdateService DeleteService StartDeployment',
  elasticfilesystem: 'CreateFileSystem DeleteFileSystem CreateMountTarget TagResource ClientMount ClientWrite CreateAccessPoint CreateMountSession',
  bedrock: 'InvokeModel InvokeModelWithResponseStream',
  ses: 'SendEmail SendRawEmail',
  ssm: 'GetParameter PutParameter DeleteParameter',
  xray: 'PutTraceSegments PutTelemetryRecords',
  appsync: 'CreateGraphqlApi UpdateGraphqlApi DeleteGraphqlApi GetIntrospectionSchema GetSchemaCreationStatus GraphQL ListDataSources ListFunctions ListResolvers ListTypes StartSchemaCreation',
  kinesis: 'AddTagsToStream CreateStream DeleteResourcePolicy GetRecords GetShardIterator ListShards PutResourcePolicy RemoveTagsFromStream TagResource UntagResource',
  states: 'CreateStateMachine DeleteStateMachine DescribeStateMachine UpdateStateMachine StartExecution DescribeExecution StopExecution TagResource UntagResource',
  s3vectors: 'CreateIndex CreateVectorBucket DeleteVectorBucketPolicy PutVectorBucketLogging PutVectorBucketPolicy TagResource UntagResource',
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
const reasons = new Set(['access_denied','explicit_deny','no_identity_policy','no_resource_policy','permissions_boundary',
  'service_control_policy','session_policy','vpc_endpoint_policy','resource_control_policy']);
const principals = new Set(['assumed-role','role','root','user','federated-user']);
const actionSources = new Set(['iam','api','cli','unknown']);
const requestUuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const isAwsAction = value => typeof value==='string' && value.length<=128 && actions.get(value.toLowerCase())===value;
export const isAwsReason = value => reasons.has(value);
export const isPrincipalType = value => principals.has(value);
export const isAwsActionSource = value => actionSources.has(value);
export const isResourceRef = value => typeof value==='string' && /^aws-[0-9a-f]{16}$/.test(value);
export const isAwsRequestId = value => typeof value==='string' && (requestUuid.test(value) || isResourceRef(value));
const fingerprint = value => 'aws-'+createHash('sha256').update(value).digest('hex').slice(0,16);

// Never interpolate an unfamiliar operation into a public record. Distinct
// unknown operations can still be correlated without trusting employee output.
export function awsActionDetails(service, name) {
  const key = ((service || 'aws') + ':' + (name || 'UnknownAction')).toLowerCase();
  const action = service ? actions.get(key) : operations.get(name);
  if (action) return {action};
  return {action:actions.get(service+':unknownaction') ?? 'aws:UnknownAction',
    ...(name && name!=='UnknownAction' && {actionId:fingerprint(key)})};
}

function reason(line) {
  if (/permissions? boundary/i.test(line)) return 'permissions_boundary';
  if (/service control policy/i.test(line)) return 'service_control_policy';
  if (/resource control policy/i.test(line)) return 'resource_control_policy';
  if (/session policy/i.test(line)) return 'session_policy';
  if (/VPC endpoint policy/i.test(line)) return 'vpc_endpoint_policy';
  if (/explicit deny/i.test(line)) return 'explicit_deny';
  if (/no identity-based policy/i.test(line)) return 'no_identity_policy';
  if (/no resource-based policy/i.test(line)) return 'no_resource_policy';
  return 'access_denied';
}

function denialContext(line,requestId) {
  const data={reasonCode:reason(line)};
  const principal=/\b(arn:aws(?:-cn|-us-gov)?:(?:iam|sts)::\d{12}:(assumed-role|role|root|user|federated-user)\b[\/A-Za-z0-9+=,._@-]{0,1024})\s+is not authorized\b/i.exec(line);
  if (principal) {
    const type=principal[2].toLowerCase();
    data.principalType=type;
    // A fresh session for the same assumed role should identify the same caller.
    data.principalId=fingerprint(type==='assumed-role' ? principal[1].replace(/\/[^/]+$/,'') : principal[1]);
  }
  const target=/\bon resources?:?\s*['"]?(\*|arn:aws(?:-cn|-us-gov)?:[A-Za-z0-9:_.@+*\/=-]{1,2048})/i.exec(line)?.[1];
  if (target==='*') data.resourceScope='*';
  else if (target) data.resourceId=fingerprint(target);
  const id=requestId ?? /\b(?:request[ -]?id|x-amzn-requestid)["']?\s*[:=]\s*["']?([a-z0-9+/_=-]{8,256})\b/i.exec(line)?.[1];
  if (typeof id==='string' && id.length && id.length<=256)
    data.awsRequestId=requestUuid.test(id.toLowerCase()) ? id.toLowerCase() : fingerprint(id);
  return data;
}

const explicitAction = line=>/\b(?:perform(?: action)?|allows? (?:the )?)(?::?\s*)['"]?([a-z0-9-]{2,40}):([a-z][a-z0-9]{0,80})\b/i.exec(line);

// Use the provider's request ID when present. A broker request ID is different.
export function awsDenialDetails(error) {
  const message=typeof error?.message==='string' ? error.message.slice(0,8192) : '';
  const data=denialContext(message,error?.$metadata?.requestId);
  // Keep the SDK operation for the adapter's service check, even when a
  // dependent permission (for example iam:PassRole) caused the failure.
  const iam=explicitAction(message);
  if (iam) {
    const {action,actionId}=awsActionDetails(iam[1].toLowerCase(),iam[2]);
    data.iamAction=action;
    if (actionId) data.actionId=actionId;
  }
  return data;
}

export function iamDenial(command,roleArn,error) {
  return {...awsActionDetails('iam',(command?.constructor?.name ?? '').replace(/Command$/,'')),
    resourceId:fingerprint(roleArn),...awsDenialDetails(error)};
}
const maxDenials = 16; // Four additional DynamoDB records per observation, plus guards and receipt.
const denialChecks={
  action:isAwsAction,reasonCode:isAwsReason,resourceId:isResourceRef,resourceScope:value=>value==='*',
  principalType:isPrincipalType,principalId:isResourceRef,awsRequestId:isAwsRequestId,actionId:isResourceRef,actionSource:isAwsActionSource,
};
export function validDenials(items,{sdk=false}={}) {
  return Array.isArray(items) && items.length>0 && items.length<=maxDenials && items.every(item=>
    item && isAwsAction(item.action) && isAwsReason(item.reasonCode) &&
    Object.entries(item).every(([k,v])=>sdk && k==='iamAction' ? isAwsAction(v) :
      Object.hasOwn(denialChecks,k) && denialChecks[k](v)));
}

// CLI names sometimes differ from IAM actions. This describes what the command
// invoked. An explicit provider error takes precedence over a CLI inference.
const aliases = new Map([['s3api','s3'],['elbv2','elasticloadbalancing'],['sesv2','ses'],
  ['apigatewayv2','apigateway'],['stepfunctions','states'],['efs','elasticfilesystem']]);

// Activity joins the release requirements by ID. A matching command or denial
// identifies a related requirement but never certifies its AWS permissions.
const requirements = new Map([
  ['cloudformation:ListStacks',      ['worker.cfn.list', 'stack']],
  ['cloudformation:CreateStack',     ['worker.cfn.lifecycle', 'stack']],
  ['cloudformation:UpdateStack',     ['worker.cfn.lifecycle', 'stack']],
  ['cloudformation:DeleteStack',     ['worker.cfn.lifecycle', 'stack']],
  ['ecs:DescribeTaskDefinition',     ['worker.ecs.inspect', 'task-definition']],
  ['route53:ListResourceRecordSets', ['worker.dns.list', 'hosted-zone']],
  ['route53:ChangeResourceRecordSets',['worker.dns.lifecycle', 'record-set']],
  ['ecs:CreateService',              ['worker.ecs.service', 'service']],
  ['ecs:UpdateService',              ['worker.ecs.service', 'service']],
  ['ecs:DeregisterTaskDefinition',   ['worker.ecs.retire', 'task-definition']],
  ['lambda:CreateEventSourceMapping',['worker.lambda.mapping', 'event-source-mapping']],
]);
export const awsRequirementId = action => requirements.get(action)?.[0];
const cliActions = new Map();
const cliPrefixes = new Set();
for (const service of [...Object.keys(permissions),...aliases.keys()]) {
  const prefix='aws '+service;
  cliPrefixes.add(prefix);
  for (const name of permissions[aliases.get(service) ?? service].split(' ').filter(Boolean)) {
    const operation=name.replace(/([A-Z]+)([A-Z][a-z])/g,'$1-$2').replace(/([a-z0-9])([A-Z])/g,'$1-$2').toLowerCase();
    cliPrefixes.add(prefix+' '+operation);
    const action = service+':'+name;
    if (requirements.has(action)) cliActions.set(prefix+' '+operation, action);
  }
}

// Derive from allowlisted fields after validation, never accept user-supplied
// IDs. A stack event may describe a different operation than the shell command.
export function awsActivityLink(kind, {commandName, shellStatus, action, apiAction}) {
  const shell=kind==='native.shell';
  if (!shell && kind!=='aws.denied') return;
  const operation=shell ? cliActions.get(commandName) : apiAction ?? action;
  const match=requirements.get(operation);
  if (match) return {requirementId:match[0],targetClass:match[1],
    accessPath:shell || shellStatus ? 'worker-shell' : 'employee-api'};
}
for (const command of ['s3 cp','s3 rm','s3 sync','s3 ls','cloudformation deploy','cloudformation package',
  'apigatewayv2 create-api','apigatewayv2 create-stage','apigatewayv2 create-integration','apigatewayv2 create-route'])
  cliPrefixes.add('aws '+command);
export const isAwsCommandName = value => cliPrefixes.has(value);
function cliInvocation(cmd) {
  const cli=/(?:^|[\s'"/;|&])aws\s+(?:(?:--(?:region|profile|output|endpoint-url)\s+\S+|--no-cli-pager|--no-paginate)\s+)*([a-z0-9-]+)\s+([a-z0-9-]+)/.exec(cmd);
  if (!cli) return;
  const prefix='aws '+cli[1], label=prefix+' '+cli[2];
  return {service:aliases.get(cli[1]) ?? cli[1], operation:cli[2],
    label:cliPrefixes.has(label) ? label : cliPrefixes.has(prefix) ? prefix : 'aws'};
}
export const awsCommandName = cmd => cliInvocation(cmd)?.label;
const namespace=new Map([['cognito','cognito-idp'],['elasticloadbalancingv2','elasticloadbalancing'],['apigatewayv2','apigateway']]);

// The same denial can appear multiple times in one stack event listing. Bound
// input, work and the number of records written with a single native receipt.
export function awsDenials(command,output) {
  if (typeof output!=='string' || !output) return [];
  const cli=cliInvocation(typeof command==='string' ? command.slice(0,8192) : '');
  const sample=output.length<=131072 ? output : output.slice(0,65536)+'\n\n'+output.slice(-65536);
  const found=new Map();
  // CLI and SDKs may wrap the principal, target, policy explanation and
  // request ID. Join only these continuation lines, never a second error.
  const unwrapped=sample.replace(/\r?\n[ \t]*(?=(?:is not authorized to perform\b|on resources?\b|because no\b|with an explicit deny\b|["']?(?:request[ -]?id|x-amzn-requestid)["']?\s*[:=]))/gi,' ');
  for (const chunk of unwrapped.split(/\r?\n|(?="ResourceStatusReason"\s*:)/i)) {
    const line=chunk.length<=8192 ? chunk : chunk.slice(0,4096)+' '+chunk.slice(-4096);
    const denied=/\b(?:Access ?Denied(?:Exception)?|UnauthorizedOperation|NotAuthorizedException|is not authorized to perform)\b|\(403\) when calling the \w+ operation: Forbidden/i.test(line);
    if (!denied) continue;
    const iam=explicitAction(line);
    const operation=/\bwhen calling the ([A-Za-z0-9]+) operation\b/i.exec(line)?.[1];
    if (!cli && !operation && !iam && !/\barn:aws:|\bHandlerErrorCode\b|\baws-sdk\b|\bAmazon[A-Z]/.test(line)) continue;
    // Reading a failed stack event succeeded. Without an explicit action, the
    // handler's error must not be attributed to DescribeStackEvents itself.
    const stackEvent=/\b(?:ResourceStatusReason|HandlerErrorCode|Resource handler returned message)\b/i.test(line);
    const provider=stackEvent ? /\bAWS::([A-Za-z0-9]+)::/i.exec(line)?.[1]?.toLowerCase() : undefined;
    const service=iam?.[1].toLowerCase() ?? (stackEvent ? (namespace.get(provider) ?? provider) : cli?.service);
    const name=iam?.[2] ?? operation ?? (stackEvent ? 'UnknownAction' :
      cli?.operation.split('-').map(t=>t.charAt(0).toUpperCase()+t.slice(1)).join(''));
    const actionSource=iam ? 'iam' : operation ? 'api' : !stackEvent && cli ? 'cli' : 'unknown';
    const metadata={...awsActionDetails(service,name),...denialContext(line),actionSource};
    found.set(JSON.stringify(metadata),metadata);
    if (found.size===maxDenials) break;
  }
  return [...found.values()];
}
