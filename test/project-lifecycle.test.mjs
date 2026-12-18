import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDeploymentAccess, projectManagedPolicies, applicationRolePolicy } from '../infra/project-permissions.mjs';
import { projectRoleStatements } from '../infra/project-roles.mjs';
import { projectEcsBrokerStatements } from '../infra/project-compute.mjs';
import { projectMappingBrokerStatements } from '../infra/project-events.mjs';
import { projectBalancerPrefix } from '../infra/project-balancing.mjs';
import { projectDatabasePrefix } from '../infra/project-data.mjs';
import { dnsAuthority } from '../infra/project-dns/authority.mjs';
import { allows, checkResourceType } from './project-lifecycle-iam.mjs';

const account = '111111111111', region = 'us-east-1', scope = '11111111-1111-4111-8111-111111111111-dev';
const domain = 'apps.co.example.org', zoneId = 'ZEXAMPLE', id = '22222222-2222-4222-8222-222222222222';
const arn = (service, path) => 'arn:aws:' + service + ':' + region + ':' + account + ':' + path;
const certificateArn = arn('acm', 'certificate/' + id);
const config = { account, region, scope, factoryScopedNames:true, allowEcsPlacement:true, projectDns:{ domain, zoneId, certificateArn } };
const access = projectDeploymentAccess(config);
const prefix = 'factory-' + scope + '-r-work-', name = prefix + 'web';
const tags = { 'factory:s':scope, 'perottino:assessment':scope, 'perottino:purpose':'project-workload' };
const runtimeRole = 'arn:aws:iam::' + account + ':role/factory/' + scope + '/project-runtime';
const boundaryArn = 'arn:aws:iam::' + account + ':policy/boundary';
const application = applicationRolePolicy(config);
const options = { ...config, prefix, tags, boundaryArn, policyArn:application.arn };
const dns = dnsAuthority({ ...options, domain }, zoneId);
const policies = {
  worker: [...access.workerStatements(runtimeRole), ...projectManagedPolicies(config).flatMap(p => p.document.Statement)],
  broker: [...projectEcsBrokerStatements(options), ...projectMappingBrokerStatements(options), ...projectRoleStatements(options)],
  lambda: access.runtimeStatements,
  app: application.document.Statement,
  dns: dns.policy.Statement,
};
const tagged = (kind, values) => Object.fromEntries(Object.entries(values).map(([k,v]) => ['aws:' + kind + 'Tag/' + k,v]));
const create = { ...tagged('Request', tags), 'aws:TagKeys':Object.keys(tags) };
const owned = tagged('Resource', tags);
const foreign = { 'aws:ResourceTag/factory:s':'other' };
const contexts = { 'aws:RequestedRegion':region };
const balancer = projectBalancerPrefix(options);
const database = projectDatabasePrefix(scope);
const secretPath = '/factory/' + scope + '/projects/';
const role = code => 'arn:aws:iam::' + account + ':role/factory/' + scope + '/work/' + prefix + code + 'abcdef0';
const pass = principal => ({ 'iam:PassedToService':principal + '.amazonaws.com' });

// Walk the combined role, including cross-document denies. For named resources,
// replay every step with identical tags and a different namespace. Generated
// IDs have no namespace, so replay those requests with foreign stored tags.
function probe(allowed, service, operations, resource, context, actor = 'worker') {
  for (const op of operations.split(' ')) {
    const action = service + ':' + op;
    checkResourceType(action, resource);
    assert.equal(allows(policies[actor], action, resource, { ...contexts, ...context }), allowed,
      actor + ' ' + action + ' on ' + resource + ' should be ' + (allowed ? 'allowed' : 'denied'));
  }
}
const denied = (...args) => probe(false, ...args);
function check(service, operations, resource, context = owned, actor = 'worker') {
  probe(true, service, operations, resource, context, actor);
  const reserved = [prefix, access.bucketPrefix, balancer, database, secretPath].find(value => resource.includes(value));
  if (reserved) denied(service, operations, resource.replaceAll(reserved, 'unrelated-'), context, actor);
  else if (context['aws:ResourceTag/factory:s']) denied(service, operations, resource, { ...context, ...foreign }, actor);
  else if (resource === '*') {
    if (context['ecs:cluster']) denied(service, operations, '*', { 'ecs:cluster':arn('ecs','cluster/employees') }, actor);
    else denied(service, operations, '*', { ...context, 'aws:RequestedRegion':'eu-west-1' }, actor);
  } else assert.fail('Supply an explicit negative case for ' + resource);
}
function pair(service, operations, resource, context, other, actor = 'worker') {
  probe(true, service, operations, resource, context, actor);
  if (typeof other === 'string') denied(service, operations, other, context, actor);
  else denied(service, operations, resource, other, actor);
}

test('the reference rejects fabricated resource scopes even when the service wildcard would match', () => {
  for (const [action, target] of [
    ['ecs:DeregisterTaskDefinition',arn('ecs','task-definition/' + name + ':17')],
    ['events:ListRules',arn('events','event-bus/' + name)],
    ['kinesis:UpdateShardCount',arn('kinesis','stream/' + name)],
    ['logs:CreateLogStream',arn('logs','log-group:/ecs/' + name)],
  ]) assert.throws(() => checkResourceType(action,target),/does not accept/);
});

test('the employee discovers native AWS resources using its own regional session', () => {
  for (const [service, actions] of [
    ['cloudformation','ListStacks'], ['lambda','ListFunctions'], ['s3','ListAllMyBuckets'],
    ['dynamodb','ListTables'], ['ecs','ListClusters ListTaskDefinitions ListTaskDefinitionFamilies DescribeTaskDefinition'],
  ]) check(service, actions, '*', {});
});

test('app IAM roles require the proper trust target and policy attachment before use, then detach before delete', () => {
  const boundary = { 'iam:PermissionsBoundary':boundaryArn };
  const attachment = { ...boundary, ...owned, 'iam:PolicyARN':application.arn };
  for (const [code, service] of [['b','codebuild'], ['l','lambda'], ['e','ecs-tasks'], ['s','states']]) {
    const target = role(code);
    check('iam','CreateRole TagRole',target,{ ...create, ...boundary },'broker');
    check('iam','GetRole ListAttachedRolePolicies ListRolePolicies',target,owned,'broker');
    check('iam','AttachRolePolicy',target,attachment,'broker');
    check('iam','PassRole',target,pass(service));
    denied('iam','PassRole',target,pass('ec2'));
    check('iam','DetachRolePolicy',target,attachment,'broker');
    check('iam','DeleteRole',target,{ ...owned, ...boundary },'broker');
    denied('iam','CreateRole TagRole AttachRolePolicy DetachRolePolicy DeleteRole',target,{ ...create, ...attachment });
  }
});

test('worker creates log groups, correct runtime writes streams and worker reads and retires the group', () => {
  check('logs','DescribeLogGroups','*',{});
  for (const path of ['/aws/lambda/', '/ecs/', '/aws/codebuild/']) {
    const group = arn('logs','log-group:' + path + name), stream = group + ':log-stream:web';
    check('logs','CreateLogGroup TagResource',group,create);
    check('logs','PutRetentionPolicy DescribeLogStreams',group);
    check('logs','CreateLogStream PutLogEvents',stream,{},path === '/aws/lambda/' ? 'lambda' : 'app');
    check('logs','GetLogEvents',stream,{});
    check('logs','FilterLogEvents DeleteRetentionPolicy DeleteLogGroup',group);
    denied('logs','DeleteLogGroup',group,owned,'app');
  }
});

test('image push, runtime pull, CodeBuild inspection, cancellation, project and image cleanup', () => {
  const repo = arn('ecr','repository/' + name), build = arn('codebuild','project/' + name);
  pair('ecr','DescribeRepositories',repo,{}, { 'aws:RequestedRegion':'eu-west-1' });
  probe(true,'ecr','DescribeRepositories',arn('ecr','repository/unrelated'),{});
  denied('ecr','BatchGetImage DeleteRepository',arn('ecr','repository/unrelated'),owned);
  check('ecr','CreateRepository TagResource',repo,create);
  for (const actor of ['worker','app']) check('ecr','GetAuthorizationToken','*',{},actor);
  check('ecr','BatchCheckLayerAvailability InitiateLayerUpload UploadLayerPart CompleteLayerUpload PutImage DescribeImages',repo);
  check('ecr','BatchCheckLayerAvailability GetDownloadUrlForLayer BatchGetImage',repo,owned,'app');
  const spec = { 'codebuild:serviceRole':role('b'), 'codebuild:environment.type':'LINUX_CONTAINER',
    'codebuild:environment.image':'aws/codebuild/standard:7.0', 'codebuild:environment.privilegedMode':false };
  check('codebuild','CreateProject',build,{ ...spec, ...create });
  check('codebuild','BatchGetProjects StartBuild ListBuildsForProject BatchGetBuilds StopBuild DeleteProject',build);
  denied('codebuild','StartBuild',build,{ ...owned, 'codebuild:environment.privilegedMode':true });
  check('ecr','BatchDeleteImage DeleteRepository',repo);
  denied('ecr','DeleteRepository',repo,owned,'app');
});

test('Fargate lifecycle includes retirement preflight and AWS global deregistration before ARN-based deletion', () => {
  const cluster = arn('ecs','cluster/' + name), service = arn('ecs','service/' + name + '/' + name);
  const revision = arn('ecs','task-definition/' + name + ':17'), task = arn('ecs','task/' + name + '/' + 'a'.repeat(32));
  const binding = { 'ecs:cluster':cluster, 'ecs:task-definition':revision };
  check('ecs','DescribeClusters',cluster,{});
  check('ecs','CreateCluster',cluster,create);
  check('ecs','TagResource',cluster,{ ...create, 'ecs:CreateAction':'CreateCluster' });
  check('ecs','RegisterTaskDefinition',revision,{ ...create, 'ecs:compute-compatibility':['FARGATE'], 'ecs:privileged':false });
  check('ecs','TagResource',revision,{ ...create, 'ecs:CreateAction':'RegisterTaskDefinition' });
  check('iam','PassRole',role('e'),pass('ecs-tasks'),'broker');
  check('ecs','DescribeTaskDefinition','*',{},'broker');
  check('ec2','DescribeVpcs DescribeSubnets DescribeSecurityGroups','*',{},'broker');
  check('elasticloadbalancing','DescribeTargetGroups DescribeTags','*',{},'broker');
  check('ecs','CreateService',service,{ ...create, ...binding },'broker');
  check('ecs','TagResource',service,{ ...create, 'ecs:CreateAction':'CreateService' },'broker');
  check('ecs','DescribeServices',service,{});
  check('ecs','UpdateService',service,{ ...owned, ...binding },'broker');
  check('ecs','CreateService',service,{ ...create, ...binding });
  check('ecs','TagResource',service,{ ...create, 'ecs:CreateAction':'CreateService' });
  check('ecs','UpdateService',service,{ ...owned, ...binding });
  check('ecs','UpdateService',service,{ ...owned, 'ecs:cluster':cluster });
  check('ecs','RunTask',revision,{ ...create, ...owned, 'ecs:cluster':cluster });
  check('ecs','TagResource',task,{ ...create, 'ecs:CreateAction':'RunTask' });
  denied('ecs','CreateService UpdateService',service,{ ...owned, ...create, ...binding,
    'ecs:task-definition':revision.replace(name,'unrelated') });
  check('ecs','DescribeTasks',task);
  check('ecs','DeleteService',service);
  check('ecs','ListClusters','*',{},'broker');
  check('ecs','DescribeClusters',cluster,owned,'broker');
  check('ecs','ListServices','*',{ 'ecs:cluster':cluster },'broker');
  // ListTasks is authorized by cluster context. AWS lists a container-instance
  // resource type. Fargate does not supply an actual instance ID.
  pair('ecs','ListTasks',arn('ecs','container-instance/' + name + '/*'),
    { 'ecs:cluster':cluster },{ 'ecs:cluster':arn('ecs','cluster/employees') },'broker');
  check('ecs','DescribeServices',service,owned,'broker');
  check('ecs','DescribeTasks',task,owned,'broker');
  denied('ecs','DeregisterTaskDefinition','*',{});
  check('ecs','DeregisterTaskDefinition','*',{},'broker');
  check('ecs','ListTagsForResource DeleteTaskDefinitions',revision);
  denied('ecs','DeleteTaskDefinitions',revision,foreign);
  check('ecs','DeleteCluster',cluster);
});

test('tagged VPC with separately authorized dependencies, launch, routing and reverse network cleanup', () => {
  const ec2 = (kind, abbreviation) => arn('ec2',kind + '/' + abbreviation + '-0123456789abcdef0');
  const vpc = ec2('vpc','vpc'), gateway = ec2('internet-gateway','igw'), route = ec2('route-table','rtb');
  const group = ec2('security-group','sg'), subnet = ec2('subnet','subnet'), rule = ec2('security-group-rule','sgr');
  const nic = ec2('network-interface','eni'), instance = ec2('instance','i'), volume = ec2('volume','vol');
  const regionKey = { 'ec2:Region':region };
  pair('ec2','DescribeVpcs DescribeSubnets DescribeSecurityGroups DescribeInstances DescribeNetworkInterfaces','*',
    regionKey,{ 'ec2:Region':'eu-west-1' });
  const tag = (resource, action) => pair('ec2','CreateTags',resource,{ ...create, 'ec2:CreateAction':action },create);
  for (const [resource, action] of [[vpc,'CreateVpc'], [gateway,'CreateInternetGateway'], [route,'CreateRouteTable'],
    [group,'CreateSecurityGroup'], [subnet,'CreateSubnet'], [rule,'AuthorizeSecurityGroupIngress']]) {
    pair('ec2',action,resource,create,{});
    tag(resource,action);
  }
  check('ec2','CreateRouteTable CreateSecurityGroup CreateSubnet GetSecurityGroupsForVpc',vpc);
  check('ec2','AuthorizeSecurityGroupIngress ValidateSecurityGroupQuotasForInterface',group);
  for (const target of [vpc,gateway]) check('ec2','AttachInternetGateway',target);
  check('ec2','CreateRoute',route);
  for (const target of [route,subnet]) check('ec2','AssociateRouteTable',target);
  for (const target of [subnet,group]) check('ec2','RunInstances',target);
  pair('ec2','RunInstances','arn:aws:ec2:' + region + '::image/ami-0123456789abcdef0',
    { 'ec2:Owner':'137112412989', 'ec2:Public':true },{ 'ec2:Owner':account, 'ec2:Public':false });
  for (const [target, options] of [[nic,{}],[instance,{ 'ec2:InstanceType':'t3.micro', 'ec2:MetadataHttpTokens':'required',
    'ec2:Tenancy':'default' }],[volume,{ 'ec2:Encrypted':true, 'ec2:VolumeType':'gp3', 'ec2:VolumeSize':20 }]]) {
    pair('ec2','RunInstances',target,{ ...create, ...options },options);
    tag(target,'RunInstances');
  }
  check('ec2','StopInstances StartInstances TerminateInstances',instance);
  check('ec2','DeleteVolume',volume);
  check('ec2','DeleteNetworkInterface',nic);
  check('ec2','RevokeSecurityGroupIngress DeleteSecurityGroup',group);
  for (const target of [route,subnet]) check('ec2','DisassociateRouteTable',target);
  check('ec2','DeleteRoute DeleteRouteTable',route);
  check('ec2','DeleteSubnet',subnet);
  for (const target of [gateway,vpc]) check('ec2','DetachInternetGateway',target);
  check('ec2','DeleteInternetGateway',gateway);
  check('ec2','DeleteVpc',vpc);
});

test('load balancer children check the parent during creation and the child during retirement', () => {
  const elb = 'elasticloadbalancing', short = balancer + 'web', uid = '0123456789abcdef';
  const group = arn(elb,'targetgroup/' + short + '/' + uid);
  check(elb,'DescribeLoadBalancers DescribeTags DescribeTargetHealth DescribeTargetGroups DescribeListeners','*',{});
  for (const type of ['app','net']) {
    const path = type + '/' + short + '/' + uid;
    const lb = arn(elb,'loadbalancer/' + path), listener = arn(elb,'listener/' + path + '/' + uid);
    const tag = (resource, action) => check(elb,'AddTags',resource,{ ...create, 'elasticloadbalancing:CreateAction':action });
    check(elb,'CreateLoadBalancer',lb,create);
    tag(lb,'CreateLoadBalancer');
    check(elb,'CreateTargetGroup',group,create);
    tag(group,'CreateTargetGroup');
    check(elb,'CreateListener',lb,{ ...create, ...owned });
    denied(elb,'CreateListener',lb,create);
    tag(listener,'CreateListener');
    check(elb,'ModifyLoadBalancerAttributes',lb);
    check(elb,'ModifyListener',listener);
    if (type === 'app') {
      const rule = arn(elb,'listener-rule/' + path + '/' + uid + '/' + uid);
      check(elb,'CreateRule',listener,{ ...create, ...owned });
      tag(rule,'CreateRule');
      check(elb,'ModifyRule DeleteRule',rule);
    }
    check(elb,'ModifyTargetGroup RegisterTargets DeregisterTargets',group);
    check(elb,'DeleteListener',listener);
    check(elb,'DeleteTargetGroup',group);
    check(elb,'DeleteLoadBalancer',lb);
  }
});

test('dedicated child DNS stack binds caller, exact service role, type, child record and teardown', () => {
  const stack = arn('cloudformation','stack/' + prefix + 'dns-web/' + id);
  const role = { 'cloudformation:RoleArn':dns.roleArn };
  const record = { ...role, ...create, 'cloudformation:ResourceTypes':['AWS::Route53::RecordSet'] };
  const zone = 'arn:aws:route53:::hostedzone/' + zoneId, parent = 'arn:aws:route53:::hostedzone/ZPARENT';
  const names = 'route53:ChangeResourceRecordSetsNormalizedRecordNames';
  const change = { [names]:['web.' + domain], 'route53:ChangeResourceRecordSetsRecordTypes':['CNAME'] };
  pair('iam','PassRole',dns.roleArn,pass('cloudformation'),pass('lambda'));
  pair('route53','ListResourceRecordSets GetHostedZone',zone,{},parent);
  check('cloudformation','CreateStack UpdateStack',stack,record);
  check('cloudformation','DescribeStacks',stack,{});
  denied('cloudformation','UpdateStack DeleteStack',stack,create);
  denied('cloudformation','UpdateStack',stack,{ ...record, 'cloudformation:ResourceTypes':['AWS::Lambda::Function'] });
  denied('route53','ChangeResourceRecordSets',zone,change);
  pair('route53','ChangeResourceRecordSets',zone,change,parent,'dns');
  for (const name of [domain, '_validation.' + domain, 'www.example.org']) {
    denied('route53','ChangeResourceRecordSets',zone,{ ...change, [names]:[name] },'dns');
  }
  check('cloudformation','DeleteStack',stack,role);
  const cert = tagged('Resource',{ 'factory:s':scope, 'perottino:purpose':'application-certificate','perottino:edge-domain':domain });
  check('acm','DescribeCertificate ListTagsForCertificate',certificateArn,cert);
  denied('acm','DeleteCertificate',certificateArn,cert);
  const dist = 'arn:aws:cloudfront::' + account + ':distribution/E123EXAMPLE';
  const edge = { ...owned, 'aws:ResourceTag/perottino:edge-domain':domain };
  check('cloudfront','GetDistribution CreateInvalidation GetInvalidation',dist,edge);
  denied('cloudfront','UpdateDistribution DeleteDistribution',dist,edge);
});

test('serverless release, rollback and retirement include public URL permissions and scoped API paths', () => {
  const stack = arn('cloudformation','stack/' + name + '/' + id);
  const fn = arn('lambda','function:' + name);
  const rest = 'arn:aws:apigateway:' + region + '::/restapis', api = rest + '/abcd1234ef';
  check('cloudformation','CreateStack TagResource',stack,create);
  check('cloudformation','DescribeStacks ListStackResources GetTemplate DescribeStackEvents',stack,{});
  pair('iam','PassRole',runtimeRole,pass('lambda'),pass('ecs-tasks'));
  check('lambda','CreateFunction TagResource',fn,create);
  check('lambda','CreateFunctionUrlConfig GetFunctionUrlConfig',fn);
  check('lambda','AddPermission',fn,{ ...owned, 'lambda:Principal':'*' });
  denied('lambda','AddPermission',fn,{ ...owned, 'lambda:Principal':'222222222222' });
  check('lambda','InvokeFunctionUrl GetFunction UpdateFunctionCode PublishVersion CreateAlias UpdateAlias DeleteAlias',fn);
  pair('apigateway','POST',rest,create,{});
  check('apigateway','GET PATCH',api);
  check('apigateway','POST',api + '/deployments');
  check('apigateway','DELETE',api);
  check('cloudformation','UpdateStack',stack,{ ...create, ...owned });
  check('cloudformation','ContinueUpdateRollback DeleteStack',stack,{});
  check('lambda','RemovePermission DeleteFunctionUrlConfig DeleteFunction',fn);
});

test('DynamoDB includes backup cleanup and runtime data access, S3 drains multipart uploads and versions', () => {
  const table = arn('dynamodb','table/' + name), backup = table + '/backup/01234567891234-abcdef0123456789';
  check('dynamodb','CreateTable TagResource',table,create);
  check('dynamodb','DescribeTable UpdateTable UpdateTimeToLive CreateBackup',table);
  for (const actor of ['lambda','app']) {
    check('dynamodb','PutItem GetItem UpdateItem Query DeleteItem',table,{},actor);
    check('dynamodb','Query',table + '/index/status',{},actor);
    denied('dynamodb','DeleteTable',table,owned,actor);
  }
  check('dynamodb','DescribeBackup DeleteBackup',backup,{});
  check('dynamodb','DeleteTable',table);
  const bucket = 'arn:aws:s3:::' + access.bucketPrefix + 'web', object = bucket + '/photo.png';
  const s3 = { 's3:ResourceAccount':account };
  check('s3','CreateBucket',bucket,create);
  check('s3','TagResource',bucket,{ ...create, ...s3 });
  check('s3','GetBucketLocation PutBucketVersioning PutLifecycleConfiguration',bucket,s3);
  check('s3','PutObject GetObject',object,s3,'app');
  check('s3','ListBucketMultipartUploads ListBucketVersions',bucket,s3);
  check('s3','AbortMultipartUpload DeleteObject DeleteObjectVersion',object,s3);
  check('s3','DeleteBucket',bucket,s3);
  denied('s3','DeleteBucket',bucket,{ 's3:ResourceAccount':'222222222222' });
  denied('s3','PutBucketPolicy PutBucketAcl PutBucketPublicAccessBlock',bucket,s3);
});

test('queue consumers disable and remove their mapping and subscription before endpoint deletion', () => {
  const queue = arn('sqs',name), topic = arn('sns',name), fn = arn('lambda','function:' + name);
  const mapping = arn('lambda','event-source-mapping:' + id), link = { 'lambda:FunctionArn':fn };
  const integration = { ...tags, 'perottino:integration':'sqs-lambda' };
  const make = { ...tagged('Request',integration), 'aws:TagKeys':Object.keys(integration) };
  const active = tagged('Resource',integration);
  check('sqs','CreateQueue TagQueue',queue,create);
  check('sqs','GetQueueUrl SetQueueAttributes',queue);
  check('sns','CreateTopic TagResource',topic,create);
  check('sns','Subscribe',topic,{ ...owned, 'sns:Protocol':'sqs', 'sns:Endpoint':queue });
  denied('sns','Subscribe',topic,{ ...owned, 'sns:Protocol':'sqs', 'sns:Endpoint':arn('sqs','unrelated') });
  check('sqs','ListQueueTags',queue,owned,'broker');
  check('lambda','ListTags GetFunctionConfiguration',fn,owned,'broker');
  check('lambda','ListEventSourceMappings','*',{},'broker');
  check('lambda','CreateEventSourceMapping','*',{ ...make, ...link },'broker');
  denied('lambda','CreateEventSourceMapping','*',{ ...make, ...link });
  pair('lambda','TagResource',mapping,make,{ ...make, ...foreign },'broker');
  check('sns','Publish',topic,owned,'app');
  check('sqs','ReceiveMessage DeleteMessage GetQueueAttributes',queue,owned,'lambda');
  check('lambda','ListTags',mapping,active,'broker');
  check('lambda','UpdateEventSourceMapping DeleteEventSourceMapping',mapping,{ ...active, ...link },'broker');
  check('sns','Unsubscribe DeleteTopic',topic);
  check('sqs','DeleteQueue',queue);
});

test('Cognito creation and updates include dependent tag checks, existing directories remain protected', () => {
  const pool = arn('cognito-idp','userpool/' + region + '_AbCd12345');
  check('cognito-idp','CreateUserPool','*',create);
  pair('cognito-idp','TagResource',arn('cognito-idp','userpool/*'),create,pool);
  check('cognito-idp','DescribeUserPoolDomain','*',{});
  check('cognito-idp','DescribeUserPool CreateUserPoolDomain CreateUserPoolClient DescribeUserPoolClient UpdateUserPoolClient',pool);
  check('cognito-idp','UpdateUserPool TagResource',pool,{ ...owned, ...create });
  denied('cognito-idp','UntagResource',pool,{ ...owned, ...create });
  for (const key of Object.keys(tags)) {
    for (const kind of ['Request','Resource']) {
      denied('cognito-idp','UpdateUserPool TagResource',pool,{ ...owned, ...create,['aws:' + kind + 'Tag/' + key]:undefined });
    }
  }
  check('cognito-idp','DeleteUserPoolDomain DeleteUserPoolClient DeleteUserPool',pool);
});

test('private app secrets and encrypted files require the matching application role for runtime data', () => {
  const secret = arn('secretsmanager','secret:' + secretPath + 'web-AbCd12');
  const fs = arn('elasticfilesystem','file-system/fs-0123456789abcdef0');
  const point = arn('elasticfilesystem','access-point/fsap-0123456789abcdef0');
  const app = { ...owned, 'aws:ResourceTag/perottino:application':'web', 'aws:PrincipalTag/perottino:application':'web' };
  const other = { ...app, 'aws:PrincipalTag/perottino:application':'other' };
  check('secretsmanager','CreateSecret TagResource',secret,create);
  check('secretsmanager','DescribeSecret PutSecretValue ListSecretVersionIds UpdateSecretVersionStage',secret);
  check('secretsmanager','GetSecretValue',secret,app,'app');
  denied('secretsmanager','GetSecretValue',secret,other,'app');
  check('secretsmanager','DeleteSecret',secret);
  check('elasticfilesystem','CreateFileSystem','*',{ ...create, 'elasticfilesystem:Encrypted':true });
  pair('elasticfilesystem','TagResource',fs,{ ...create, 'elasticfilesystem:CreateAction':'CreateFileSystem' },create);
  check('elasticfilesystem','CreateAccessPoint',fs,{ ...owned, ...create });
  pair('elasticfilesystem','TagResource',point,{ ...create, 'elasticfilesystem:CreateAction':'CreateAccessPoint' },create);
  check('elasticfilesystem','DescribeFileSystems PutLifecycleConfiguration',fs);
  check('elasticfilesystem','CreateMountSession ClientMount ClientWrite',fs,app,'app');
  denied('elasticfilesystem','ClientMount',fs,other,'app');
  check('elasticfilesystem','DescribeAccessPoints DeleteAccessPoint',point);
  check('elasticfilesystem','DeleteFileSystem',fs);
});

test('Aurora Express cluster, writer, IAM data access and retirement without a final snapshot', () => {
  pair('ec2','DescribeAvailabilityZones','*',{ 'ec2:Region':region },{ 'ec2:Region':'eu-west-1' });
  const linked = 'arn:aws:iam::' + account + ':role/aws-service-role/rds.amazonaws.com/AWSServiceRoleForRDS';
  denied('iam','CreateServiceLinkedRole',linked,{ 'iam:AWSServiceName':'rds.amazonaws.com' });
  const cluster = arn('rds','cluster:' + database + 'web'), writer = arn('rds','db:' + database + 'web-instance-1');
  const spec = { ...create, 'rds:DatabaseEngine':'aurora-postgresql', 'rds:StorageEncrypted':true,
    'rds:VpcNetworkingEnabled':false, 'rds:DatabaseClass':'db.serverless' };
  for (const resource of [cluster, writer]) {
    check('rds','CreateDBCluster CreateDBInstance AddTagsToResource',resource,spec);
  }
  check('rds','EnableInternetAccessGateway DescribeDBClusters',cluster);
  check('rds','DescribeDBInstances',writer);
  check('rds-db','connect',arn('rds-db','dbuser:cluster-ABCDEFGHIJKLMNOPQRSTUVWX/postgres'));
  check('rds','DeleteDBInstance',writer);
  check('rds','DeleteDBCluster',cluster);
  denied('rds','ModifyDBCluster',cluster,owned);
});

test('workflow executions stop before retirement and EventBridge targets detach before deleting rules', () => {
  const machine = arn('states','stateMachine:' + name), execution = arn('states','execution:' + name + ':' + id);
  check('states','CreateStateMachine TagResource',machine,create);
  check('states','DescribeStateMachine UpdateStateMachine StartExecution',machine);
  check('states','DescribeExecution GetExecutionHistory StopExecution',execution,{});
  check('states','DeleteStateMachine',machine);
  const bus = arn('events','event-bus/' + name), rule = arn('events','rule/' + name + '/' + name);
  check('events','CreateEventBus TagResource',bus,create);
  check('events','DescribeEventBus UpdateEventBus',bus);
  check('events','PutRule TagResource',rule,create);
  check('events','DescribeRule ListTargetsByRule',rule);
  check('events','ListRules','*',{});
  const destination = arn('lambda','function:' + name);
  check('events','PutTargets',rule,{ ...owned, 'events:TargetArn':[destination] });
  denied('events','PutTargets',rule,{ ...owned, 'events:TargetArn':[destination, arn('sqs','unrelated')] });
  check('events','PutEvents',bus,owned,'app');
  check('events','DisableRule RemoveTargets DeleteRule',rule);
  check('events','DeleteEventBus',bus);
});

test('stream, vector store, metrics, alarms, dashboards and pre-existing GraphQL API schema operations', () => {
  const stream = arn('kinesis','stream/' + name);
  check('kinesis','CreateStream AddTagsToStream',stream,create);
  check('kinesis','DescribeStreamSummary SplitShard MergeShards',stream);
  denied('kinesis','UpdateShardCount','*',{});
  check('kinesis','PutRecord GetShardIterator GetRecords',stream,owned,'app');
  check('kinesis','DeleteStream',stream);
  const vector = arn('s3vectors','bucket/' + name), index = vector + '/index/records';
  check('s3vectors','CreateVectorBucket TagResource',vector,create);
  check('s3vectors','CreateIndex TagResource',index,create);
  check('s3vectors','GetIndex UpdateMetadataConfiguration',index);
  check('s3vectors','PutVectors QueryVectors DeleteVectors',index,owned,'app');
  check('s3vectors','DeleteIndex',index);
  check('s3vectors','DeleteVectorBucket',vector);
  const alarm = arn('cloudwatch','alarm:' + name), dashboard = 'arn:aws:cloudwatch::' + account + ':dashboard/' + name;
  check('cloudwatch','PutMetricData','*',{ 'cloudwatch:namespace':name },'app');
  check('cloudwatch','PutMetricAlarm TagResource',alarm,{ ...create, 'cloudwatch:AlarmActions':[arn('sns',name)] });
  check('cloudwatch','DescribeAlarms DisableAlarmActions EnableAlarmActions DeleteAlarms',alarm);
  check('cloudwatch','PutDashboard TagResource',dashboard,create);
  check('cloudwatch','GetDashboard PutDashboard DeleteDashboards',dashboard);
  const api = arn('appsync','apis/abcde12345abcde12345abcde1');
  check('appsync','GetGraphqlApi StartSchemaCreation GetSchemaCreationStatus CreateResolver UpdateResolver DeleteResolver',api);
  denied('appsync','CreateGraphqlApi','*',create);
});
