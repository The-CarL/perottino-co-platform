import { employeeOwnership, namedWorkloads, namespaceGuards } from './employee-ownership.mjs';
import { existingGuards, platformGuards } from './employee-protection.mjs';
import { projectBalancingStatements } from './project-balancing.mjs';
import { projectServiceStatements, projectServiceRuntimeStatements } from './project-services.mjs';
import { applicationRolePassGrants, projectPassRoleStatements, projectRoleStatements, projectBoundaryStatements } from './project-roles.mjs';
import { projectDataStatements } from './project-data.mjs';
import { projectComputeStatements } from './project-compute.mjs';
import { projectDnsAccess } from './project-dns.mjs';
import { projectEdgeStatements } from './project-edge.mjs';
import { projectEventStatements, projectEventRuntimeStatements } from './project-events.mjs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Token } from 'aws-cdk-lib';
import { infrastructureNames } from './naming.mjs';
import { projectNetworkStatements, projectNetworkDiscovery } from './project-network.mjs';

const allow = (Action, Resource, Condition) => ({ Effect: 'Allow', Action, Resource, ...(Condition && { Condition }) });
const namespaced = (service, names) => names.split(/\s+/).map(name => service + ':' + name);
const keyed = (type, tags) => Object.fromEntries(Object.entries(tags).map(([k, v]) => ['aws:' + type + '/' + k, v]));
const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 16);
export const WORKER_POLICY_LIMIT = 20;

// Reject each incorrect ownership tag independently. The permanent role policy
// keeps these in force while the managed workload policies rotate.
export function workerTagGuards(tags) {
  return Object.entries(keyed('RequestTag', tags)).map(([key,value]) => ({
    Effect:'Deny', Action:'*', Resource:'*',
    Condition:{ Null:{ [key]:'false' }, StringNotEquals:{ [key]:value } },
  }));
}

// Only platform IaC assigns namespaces. Resources with caller-chosen names must
// match a reserved ARN even when tags are missing during a provider's rollback.
// Resource-free, creation and service-specific operations complement the
// cross-service grant for resources with stored employee ownership.
export function projectDeploymentAccess({ account, region, scope, resourceNamePrefix, factoryScopedNames, projectDns }) {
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
    ...projectEventRuntimeStatements({account,region,scope,tags,prefix}),
    // The Lambda service can still create an implicit default group. Explicit
    // stack-managed groups have ownership tags and retention from creation.
    allow('logs:CreateLogGroup', logs),
    allow(['logs:CreateLogStream', 'logs:PutLogEvents'], logs + ':log-stream:*'),
    ...ddbData, ...objects, ...messages,
  ];
  const workloadReads = [
    allow(['lambda:Get*','lambda:List*'], fn),
    allow(['dynamodb:Describe*','dynamodb:ListTagsOfResource','dynamodb:GetResourcePolicy'], table),
  ];
  // Regional discovery always stays in the independently staged grants.
  const inspection = [
    // Resource-free actions need their own grant. Workload ARN wildcards
    // alone cannot authorize these calls, even on an employee-owned stack.
    allow([
      'cloudformation:ListStacks','cloudformation:ValidateTemplate','cloudformation:ListExports',
      'lambda:ListFunctions','lambda:ListLayers','dynamodb:ListTables','s3:ListAllMyBuckets',
      'sqs:ListQueues','sns:ListTopics','states:ListStateMachines','ecr:DescribeRepositories',
      'logs:DescribeLogGroups','cloudwatch:ListMetrics',
    ], '*', regional),
    allow(namespaced('cloudformation', 'DescribeStacks DescribeStackEvents DescribeStackResource DescribeStackResources ' +
      'ListStackResources GetStackPolicy GetTemplate GetTemplateSummary DescribeChangeSet ExecuteChangeSet ' +
      'DeleteChangeSet ListChangeSets'), stack),
  ];

  function workerStatements(runtimeRoleArn, applications = []) {
    const localRole = new RegExp('^arn:aws:iam::' + account + ':role/[A-Za-z0-9/+=,.@_-]+$');
    if (typeof runtimeRoleArn !== 'string' || !(Token.isUnresolved(runtimeRoleArn) || localRole.test(runtimeRoleArn))) {
      throw new Error('Project functions require one exact execution role.');
    }
    const statements = [
      allow(['cloudformation:CreateStack', 'cloudformation:UpdateStack', 'cloudformation:CreateChangeSet'],
        stack, { ...create, ...noRole }),
      allow(['cloudformation:DeleteStack', 'cloudformation:CancelUpdateStack', 'cloudformation:ContinueUpdateRollback',
        'cloudformation:RollbackStack'], stack, noRole),
      allow('iam:PassRole', runtimeRoleArn, { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } }),
      allow('lambda:CreateFunction', fn, create),
      allow(namespaced('lambda', 'UpdateFunctionCode UpdateFunctionConfiguration PutFunctionConcurrency DeleteFunctionConcurrency ' +
        'PutFunctionEventInvokeConfig UpdateFunctionEventInvokeConfig DeleteFunctionEventInvokeConfig PutRuntimeManagementConfig ' +
        'PutFunctionRecursionConfig'), fn, owned),
      // Aliases and versions do not have their own tags. Their ARNs include the parent function name.
      allow(namespaced('lambda', 'DeleteFunction PublishVersion CreateAlias UpdateAlias DeleteAlias InvokeFunction ' +
        'CreateFunctionUrlConfig UpdateFunctionUrlConfig DeleteFunctionUrlConfig InvokeFunctionUrl RemovePermission'), fn),
      // StringEquals deliberately matches the literal public principal, not every AWS principal.
      allow('lambda:AddPermission', fn, { StringEquals: { 'lambda:Principal': ['*', 'apigateway.amazonaws.com', 'events.amazonaws.com'] } }),
      allow('dynamodb:CreateTable', table, create),
      allow(namespaced('dynamodb', 'DeleteTable UpdateTable UpdateTimeToLive UpdateContinuousBackups'), table, owned),
      ...ddbData,
      tag(['cloudformation:TagResource', 'lambda:TagResource', 'dynamodb:TagResource'], [stack, fn, table]),
      ...workerTagGuards(tags),
      ...applicationRolePassGrants(applications),
    ];
    // Keep CloudFormation references inline. The workload reads can share the
    // same ARN as existing unconditioned access. Only equal PassedToService
    // conditions can combine the fixed and workload-specific role ARNs.
    const context = { account, region, scope, prefix, tags };
    return combineIdentical(combineIdentical([
      ...statements, ...workloadReads, ...projectPassRoleStatements(context),
    ], 'Action'), 'Resource');
  }
  // The wildcard also matches CreateBucket if S3 supplies an owner. Both
  // grants must enforce the same location, ownership and ACL constraints.
  const privateBucket = {
    StringEqualsIfExists: { ...existing, 's3:LocationConstraint': region, 's3:x-amz-acl': 'private',
      's3:x-amz-object-ownership': 'BucketOwnerEnforced' },
    Null: { 's3:x-amz-grant-full-control': 'true', 's3:x-amz-grant-read': 'true',
      's3:x-amz-grant-read-acp': 'true', 's3:x-amz-grant-write': 'true', 's3:x-amz-grant-write-acp': 'true' },
  };
  const storage = [
    allow('logs:CreateLogGroup', logs, create),
    tag(['logs:TagResource', 'logs:TagLogGroup'], logs),
    allow(['logs:UntagResource', 'logs:UntagLogGroup'], logs, mutable),
    // CloudFormation queries group metadata to stabilize create and deletion.
    // DescribeLogGroups has no resource-level IAM support. Reads of events do.
    allow(namespaced('logs', 'DeleteLogGroup DescribeLogStreams ListTagsForResource ListTagsLogGroup FilterLogEvents ' +
      'PutRetentionPolicy DeleteRetentionPolicy CreateLogStream'), logs),
    allow(namespaced('logs', 'GetLogEvents PutLogEvents DeleteLogStream'), logs + ':log-stream:*'),
    allow('s3:CreateBucket', bucket, { ...privateBucket, StringEquals: { ...regional.StringEquals, ...request },
      StringEqualsIfExists: { ...privateBucket.StringEqualsIfExists, 's3:ResourceAccount': account } }),
    // A missing key must fail independently. The inline guards reject wrong tag values.
    ...[...Object.keys(request), ...(region === 'us-east-1' ? [] : ['s3:LocationConstraint'])].map(key => ({
      Effect:'Deny', Action:'s3:CreateBucket', Resource:bucket, Condition:{ Null:{ [key]:'true' } },
    })),
    // Workers can configure an origin policy. Keep Block Public Access, ACLs,
    // ownership, reserved tags and retention protected across both ARN types.
    allow('s3:*', bucket, { StringEquals: s3Owner, ...privateBucket }),
    allow('s3:*', bucket+'/*', { StringEquals: s3Owner }),
    { Effect:'Deny', Action:'s3:UntagResource', Resource:bucket, Condition:{ Null:{ 'aws:TagKeys':'true' } } },
    { Effect:'Deny', Action:namespaced('s3', 'PutBucketAcl PutObjectAcl PutObjectVersionAcl ' +
      'PutBucketPublicAccessBlock PutBucketOwnershipControls PutBucketTagging BypassGovernanceRetention ' +
      'PutReplicationConfiguration PutBucketObjectLockConfiguration PutObjectRetention PutObjectLegalHold'),
      Resource:[bucket,bucket+'/*'] },
  ];
  const services = [
    allow(['sqs:CreateQueue', 'sns:CreateTopic', 'ecr:CreateRepository'], [queue, topic, registry], create),
    tag(['sqs:TagQueue', 'sns:TagResource', 'ecr:TagResource'], [queue, topic, registry]),
    allow(['sqs:UntagQueue', 'sns:UntagResource', 'ecr:UntagResource'], [queue, topic, registry], mutable),
    allow('ecr:GetAuthorizationToken', '*', regional),
    // Existence checks run before AWS has any resource tags to test.
    allow('secretsmanager:DescribeSecret', 'arn:aws:secretsmanager:'+region+':'+account+':secret:/factory/'+scope+'/projects/*'),
    allow(['secretsmanager:ListSecrets','cognito-idp:DescribeUserPoolDomain'], '*', regional),
    allow('iam:GetRole', [
      'arn:aws:iam::'+account+':role/aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS',
      'arn:aws:iam::'+account+':role/aws-service-role/elasticloadbalancing.amazonaws.com/AWSServiceRoleForElasticLoadBalancing',
    ]),
  ];
  const apis = ['restapis','apis'].map(path=>'arn:aws:apigateway:' + region + '::/' + path);
  const machine = app('states', 'stateMachine:');
  const groups = [logs, app('logs','log-group:/aws/codebuild/'), app('logs','log-group:/ecs/')];
  const deny = (Action, Resource, Condition) => ({Effect:'Deny', Action, Resource, ...(Condition && {Condition})});
  // IAM unions every Allow, including the inline bootstrap grants. Guard exceptions
  // with explicit denies so a wildcard cannot override an ownership or trust check.
  const publicApi = [
    allow(['states:CreateStateMachine','states:TagResource'], machine,
      { StringEquals: request, StringEqualsIfExists: existing }),
    allow('states:*', machine, owned),
    allow('states:*', app('states', 'execution:') + ':*'),
    // These services have disjoint ARN namespaces and the same ownership test.
    allow(['lambda:*','dynamodb:*','logs:*','ecr:*','sqs:*','sns:*'],
      [fn,table,...groups,registry,queue,topic], owned),
    // Only owned stacks, under caller permissions. No globs on stack sets,
    // account hooks, registries, or service role delegation.
    allow('cloudformation:*', stack, { ...owned, ...noRole }),
    deny('cloudformation:UntagResource',stack,
      {'ForAnyValue:StringEqualsIgnoreCase':{'aws:TagKeys':Object.keys(tags)}}),
    // REST, HTTP and WebSocket APIs. Account settings, domain mappings and
    // unrelated APIs remain outside these resources.
    allow('apigateway:POST', apis, create),
    allow('apigateway:*', apis.map(arn=>arn+'/*'), owned),
    allow('apigateway:GET', apis),
    allow('dynamodb:*', table+'/index/*', owned),
    allow('logs:CreateLogGroup', app('logs','log-group:'), create),
    tag('logs:TagResource',app('logs','log-group:')),
    allow('logs:*',app('logs','log-group:'),owned),
    deny('lambda:AddPermission', fn,
      {StringNotEquals:{'lambda:Principal':['*','apigateway.amazonaws.com','events.amazonaws.com']}}),
    deny(['lambda:PutResourcePolicy','lambda:DeleteResourcePolicy','lambda:EnableReplication','lambda:DisableReplication',
      'dynamodb:PutResourcePolicy','dynamodb:DeleteResourcePolicy','ecr:SetRepositoryPolicy','ecr:DeleteRepositoryPolicy',
      'sqs:AddPermission','sns:AddPermission','logs:PutResourcePolicy','logs:DeleteResourcePolicy'], '*'),
    deny('sns:Subscribe', topic, {StringNotEquals:{'sns:Protocol':'sqs'}}),
    deny('sns:Subscribe', topic, {StringNotLike:{'sns:Endpoint':queue}}),
    allow(['cloudformation:UntagResource', 'lambda:UntagResource', 'dynamodb:UntagResource'], [stack, fn, table], mutable),
    deny(['lambda:UntagResource','dynamodb:UntagResource','ecr:UntagResource','logs:UntagResource','logs:UntagLogGroup',
      'sqs:UntagQueue','sns:UntagResource','states:UntagResource','s3:UntagResource','elasticloadbalancing:RemoveTags'],
      '*',{'ForAnyValue:StringEqualsIgnoreCase':{'aws:TagKeys':Object.keys(tags)}}),
    deny([...(projectDns?.nativeRecords || projectDns?.protectedRecords !== undefined ? [] : ['route53:Change*']),'route53:Delete*','route53:Create*','route53:Update*','route53domains:*','route53resolver:*'], '*'),
  ];
  return { prefix, bucketPrefix, tags, runtimeData: [...ddbData, ...objects, ...messages], artifacts: objects, runtimeStatements, workerStatements, inspection, storage, services, publicApi };
}

// Merge only along one axis with every other field identical. Merging both
// actions and resources at once could authorize their entire cross-product.
function combineIdentical(statements, field) {
  const groups = new Map();
  for (const item of statements) {
    // An exclusion is a single complement set. Never merge exclusions.
    if (item.NotResource || item.NotAction) { groups.set(item,item); continue; }
    const { [field]: values, ...rest } = item;
    const key = JSON.stringify(rest);
    const prior = groups.get(key);
    groups.set(key, prior ? {...prior,[field]:[...new Set([prior[field],values].flat())]} : item);
  }
  return [...groups.values()];
}

// Content hashes keep releases reversible. Preserve pinned policy ARNs when
// they already fit. Longer target names can make the same grants overflow.
export function managedPolicy(options, purpose, Statement) {
  const {scope, account} = options;
  const document = { Version: '2012-10-17', Statement };
  if (!Array.isArray(Statement) || Statement.some(s=>!s || !['Allow','Deny'].includes(s.Effect) ||
    (Object.hasOwn(s,'NotAction') && !isDeepStrictEqual(s,employeeOwnership({
      ...options,tags:projectDeploymentAccess(options).tags,
    }).find(rule=>rule.Sid==='EmployeeOwnedResources'))) ||
    (Object.hasOwn(s,'NotResource') && !namespaceGuards({...options,...projectDeploymentAccess(options)})
      .some(guard=>isDeepStrictEqual(guard,s)) && (s.Effect!=='Deny' || Object.hasOwn(s,'Resource') ||
      s.Action!=='route53:ChangeResourceRecordSets' || typeof s.NotResource!=='string' ||
      !/^arn:aws:route53:::hostedzone\/Z[A-Z0-9]{5,32}$/.test(s.NotResource))) ||
    ![s.NotAction?'NotAction':'Action',Object.hasOwn(s,'NotResource')?'NotResource':'Resource'].every(key=>[s[key]].flat().length && [s[key]].flat().every(value=>
      typeof value==='string' && value.trim() && !Token.isUnresolved(value)))))
    throw new Error('Invalid managed policy statement for ' + purpose);
  if (JSON.stringify(document).length>6144)
    document.Statement=combineIdentical(combineIdentical(Statement,'Action'),'Resource');
  const bytes = JSON.stringify(document);
  if (!Statement.length || bytes.length > 6144) throw new Error('Invalid IAM policy size for ' + purpose + ': ' + bytes.length);
  const name = infrastructureNames(scope, options).label(purpose + '-' + digest(bytes));
  const path = '/factory/' + scope + '/';
  return { name, path, arn: 'arn:aws:iam::' + account + ':policy' + path + name, document };
}

// The role policy is staged and verified with the worker policies, but is never
// attached to the worker. The worker may attach it only to scoped app roles.
export function applicationRolePolicy(options) {
  const context = {...options, ...projectDeploymentAccess(options)};
  const grants = [...projectBoundaryStatements(context), ...projectServiceRuntimeStatements(context),
    allow('lambda:InvokeFunction', 'arn:aws:lambda:'+options.region+':'+options.account+':function:'+context.prefix+'*')];
  // These four data-plane grants use identical ownership tests and each
  // service authorizes only its own ARNs. Reuse the tag test to leave space
  // for existing resources that overlap the runtime's narrow data grants.
  const owned = { StringEquals:keyed('ResourceTag',context.tags) };
  const tagged = grants.filter(s=>s.Effect==='Allow' && typeof s.Resource==='string' &&
    JSON.stringify(s.Condition)===JSON.stringify(owned) &&
    ['sqs','sns','events','ecr'].some(svc=>s.Resource.startsWith('arn:aws:'+svc+':') &&
      [s.Action].flat().every(a=>a.startsWith(svc+':'))));
  const runtime = grants.filter(s=>!tagged.includes(s));
  if (tagged.length) runtime.push(allow(tagged.flatMap(s=>s.Action),tagged.map(s=>s.Resource),owned));
  return managedPolicy(options,'application-runtime',[...runtime,...existingGuards(options,grants)]);
}

// IAM applies statements across the entire role. Treat all available document
// space as one pool while preserving the complete statement (including Deny).
// Keep similar grants together when they fit, and reuse remaining capacity
// before allocating another attachment. No action or resource expansion.
export function packWorkloadStatements(groups, extra) {
  const size = s => JSON.stringify(s).length;
  const limit = 6144, maximum = WORKER_POLICY_LIMIT;
  const empty = size({Version:'2012-10-17',Statement:[]});
  const ordered = items => [...items].sort((a,b)=>size(b)-size(a));
  const bins = new Map();
  const overflow = combineIdentical(combineIdentical(extra,'Action'),'Resource');
  const append = (key, statement) => {
    const bin = bins.get(key) ?? {used:empty,statements:[]};
    const used = bin.used + size(statement) + Number(bin.statements.length>0);
    if (used>limit) return false;
    bin.used=used;
    bin.statements.push(statement);
    bins.set(key,bin);
    return true;
  };
  for (const [key, items] of Object.entries(groups)) {
    for (const statement of combineIdentical(items,'Action')) if (!append(key,statement)) overflow.push(statement);
  }
  let count=0;
  for (const statement of ordered(overflow)) {
    if ([...bins.keys()].some(key=>append(key,statement))) continue;
    if (!append('workloads-'+(++count),statement)) throw new Error('Employee IAM statement exceeds 6,144 characters.');
  }
  if (bins.size>maximum) {
    const used=[...bins.values()].reduce((n,bin)=>n+bin.used,0);
    throw new Error('Employee IAM requires '+bins.size+' attachments ('+used+' characters). Maximum '+maximum+'. Review the workload grants before release.');
  }
  return Object.fromEntries([...bins].map(([key,bin])=>[key,bin.statements]));
}

// The worker's permanent inline denies reject a wrong value for each ownership
// tag independently. StringEquals therefore needs only a presence check, while
// StringEqualsIfExists needs no duplicate check. Preserve unrelated conditions,
// stored ownership and all explicit denies. Never mutate shared condition maps.
function compactRequestTags(tags) {
  const request = keyed('RequestTag', tags);
  return statement => {
    if (statement.Effect !== 'Allow' || !statement.Condition) return statement;
    const Condition = structuredClone(statement.Condition);
    for (const op of ['StringEquals', 'StringEqualsIfExists']) {
      const terms = Condition[op];
      if (!terms) continue;
      for (const [key,value] of Object.entries(request)) {
        if (terms[key] !== value || Condition.Null?.[key] !== undefined) continue;
        delete terms[key];
        if (op === 'StringEquals') (Condition.Null ??= {})[key] = 'false';
      }
      if (!Object.keys(terms).length) delete Condition[op];
    }
    const result = { ...statement, Condition };
    if (!Object.keys(Condition).length) delete result.Condition;
    return result;
  };
}

export function projectManagedPolicies(options) {
  const { storage, services, publicApi, inspection, tags, prefix } = projectDeploymentAccess(options);
  const context = {...options, tags, prefix};
  const network = projectNetworkStatements(context);
  const dns = projectDnsAccess(context);
  // Pack Lambda, CodeBuild and ECS log grants together. Identical actions
  // and conditions can share a Resource list without mixing ownership rules.
  const compute = projectComputeStatements(context);
  const logGrant = s => [s.Action].flat().every(action => action.startsWith('logs:'));
  const storageAndLogs = combineIdentical([...storage, ...compute.filter(logGrant)], 'Resource');
  const extra = [
    ...inspection,
    projectNetworkDiscovery(context), ...compute.filter(s => !logGrant(s)), ...projectDataStatements(context),
    ...projectEventStatements(context),
    ...(options.permissionsBoundaryArn === undefined ? [] : projectRoleStatements({ ...context,
      boundaryArn:options.permissionsBoundaryArn, policyArn:applicationRolePolicy(options).arn })),
    ...projectEdgeStatements({...context,domain:dns.domain}),
  ];
  const families = { storage:storageAndLogs, services, api:publicApi, network,
    balancing:projectBalancingStatements(context), integration:projectServiceStatements(context) };
  const statements = [...Object.values(families).flat(), ...extra, ...employeeOwnership(context)];
  // Keep the authorization layers separate. Attachment order has no meaning in IAM.
  // Resource-free operations need their own grants, since a service wildcard
  // on a resource ARN cannot cover APIs that authorize against '*'.
  const dnsOnly=s=>[s.Action].flat().every(a=>a.startsWith('route53'));
  const directDns = options.projectDns?.protectedRecords !== undefined || !!options.projectDns?.nativeRecords;
  const zoneGuards = directDns ? [
    { Effect:'Deny', Action:'route53:ChangeResourceRecordSets',
      NotResource:'arn:aws:route53:::hostedzone/'+options.projectDns.zoneId },
    { Effect:'Deny', Action:'route53:ChangeResourceRecordSets', Resource:'*', Condition:{
      'ForAnyValue:StringEquals':{'route53:ChangeResourceRecordSetsRecordTypes':['NS','SOA','DS']},
    } },
  ] : [];
  const groups = {
    'broad-access': [...statements.filter(s=>s.Effect==='Allow').map(compactRequestTags(tags)),...namedWorkloads(context)],
    'protect-existing': [...existingGuards(options),...namespaceGuards(context)],
    'protect-dns': [...zoneGuards,...dns.statements,...statements.filter(s=>s.Effect==='Deny' && dnsOnly(s))],
    'protect-platform': [...platformGuards(options,infrastructureNames(options.scope,options)),
      ...statements.filter(s=>s.Effect==='Deny' && !dnsOnly(s))],
  };
  const result = [];
  for (const [purpose, rules] of Object.entries(groups)) {
    const bins=Object.values(packWorkloadStatements({},rules));
    bins.forEach((statements,i)=>result.push(managedPolicy(options,
      'employee-'+purpose+(bins.length===1?'':'-'+(i+1)),statements)));
  }
  if (result.length>WORKER_POLICY_LIMIT)
    throw new Error('Employee IAM requires '+result.length+' attachments. Maximum '+WORKER_POLICY_LIMIT+'.');
  return result;
}
