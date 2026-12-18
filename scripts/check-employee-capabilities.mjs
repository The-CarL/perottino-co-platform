// Offline identity-policy diagnostic. Never call AWS, run a deployment or
// substitute an API role, execution role or permissions boundary for the worker.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { compareEmployeeAccess } from './compare-employee-access.mjs';
import { allows } from './employee-policy-eval.mjs';
import requirements from '../test/employee-access-requirements.json' with { type: 'json' };

export async function compileExample() {
  const { synthHosted } = await import('../infra/hosted.mjs');
  const { projectManagedPolicies } = await import('../infra/project-permissions.mjs');
  const example = name => JSON.parse(readFileSync(new URL('../infra/example-' + name + '.json', import.meta.url)));
  const provenance = example('provenance');
  const scope = provenance.tags['factory:project-id'] + '-' + provenance.tags['factory:environment'];
  const config = { ...example('hosted'), factoryScopedNames:true, mailDomain:'co.example.test',
    projectDns:{ domain:'apps.co.example.test', zoneId:'ZEXAMPLE', nativeRecords:{ createOnly:['play'] } } };
  const dir = mkdtempSync(join(tmpdir(), 'employee-check-'));
  try {
    return { template:synthHosted(config, provenance, dir).template,
      policies:projectManagedPolicies({ ...config, scope }), obligations:requirements };
  } finally { rmSync(dir, { recursive:true, force:true }); }
}

// Labels are fixed here, never taken from a private template. In particular,
// an unrelated attachment cannot supply evidence for the employee.
function bind(snapshot) {
  compareEmployeeAccess(snapshot, snapshot); // Validate role, attachment hashes and supported statements.
  const resources = snapshot.template.Resources;
  const worker = resources.WorkerRole.Properties;
  const account = worker.ManagedPolicyArns[0].split(':')[4];
  const containers = resources.WorkerTask.Properties.ContainerDefinitions;
  assert.equal(containers.length, 1);
  const [container] = containers;
  assert.equal(container.Name, 'worker');
  const env = Object.fromEntries(container.Environment.map(({ Name, Value }) => [Name, Value]));
  assert.equal(Object.keys(env).length, container.Environment.length);
  const scope = env.PEROTTINO_PROJECT_AWS_SCOPE, prefix = env.PEROTTINO_PROJECT_AWS_PREFIX;
  assert.equal(worker.Path, '/factory/' + scope + '/');
  assert.equal(env.PEROTTINO_SCOPE, scope);
  // Retained installations can have a generated physical state-table name.
  // Never simulate a made-up target or replace a literal template name.
  const literal = resources.State.Properties.TableName;
  const tableName = literal === undefined ? snapshot.physical?.State : literal;
  assert.equal(resources.State.Type, 'AWS::DynamoDB::Table');
  if (snapshot.physical?.State !== undefined) assert.equal(snapshot.physical.State, tableName);
  assert.match(tableName, /^[A-Za-z0-9_.-]{3,255}$/);
  for (const name of [tableName, resources.Cluster.Properties.ClusterName]) {
    assert.ok(typeof name === 'string' && name.length && !name.startsWith(prefix));
  }
  assert.ok(prefix === 'factory-' + scope + '-r-work-' || /^[a-z][a-z0-9-]{0,31}-app-$/.test(prefix));
  const region = container.LogConfiguration.Options['awslogs-region'];
  assert.match(region, /^[a-z]{2}-[a-z]+-\d+$/);
  assert.ok(container.Image.startsWith(account + '.dkr.ecr.' + region + '.amazonaws.com/'));
  const iam = 'arn:aws:iam::' + account + ':role';
  function role(id) {
    const resource = resources[id];
    assert.equal(resource?.Type, 'AWS::IAM::Role');
    const { Path, RoleName } = resource.Properties;
    // Use a distinct logical stand-in when CloudFormation generates a name.
    return iam + Path + (RoleName ?? id);
  }
  function resolve(value) {
    if (typeof value === 'string') return value;
    const id = value['Fn::GetAtt']?.[0];
    assert.deepEqual(value, { 'Fn::GetAtt':[id,'Arn'] });
    return role(id);
  }
  const docs = [...worker.Policies.map(p => p.PolicyDocument),
    ...worker.ManagedPolicyArns.map(arn => snapshot.policies.find(p => p.arn === arn).document)];
  const statements = docs.flatMap(doc => doc.Statement).map(s => ({
    ...s, Resource:[s.Resource].flat().map(resolve),
  }));
  const principal = Object.fromEntries(worker.Tags.map(({ Key, Value }) => ['aws:PrincipalTag/' + Key, Value]));
  return { resources, env, account, scope, prefix, region, iam, role, statements, principal, tableName };
}

// A grant for these requests also admits the same IAM context with unrelated
// references. Changing the identity policy alone cannot prove isolation.
const placement = 'ECS does not expose referenced security or target groups to service placement conditions.';
const gaps = {
  'ecs:CreateService':placement, 'ecs:UpdateService':placement,
  'ecs:RunTask':'RunTask lacks subnet and security group ownership conditions.',
  'ecs:DeregisterTaskDefinition':'Deregistration requires resource * and cannot filter revisions by ARN or tag.',
  'lambda:CreateEventSourceMapping':'The function condition cannot restrict the source queue.',
  'lambda:TagResource':'A new mapping UUID cannot be scoped to the intended queue using request tags.',
};

export function checkEmployeeCapabilities(snapshot) {
  const { resources, env, account, scope, prefix, region, iam, role, statements, principal, tableName } = bind(snapshot);
  const checks = [];
  const denies = statements.filter(s => s.Effect === 'Deny').map(s => ({ ...s, Effect:'Allow' }));
  function probe(label, actions, resource, context = {}, expect = 'allow', limitation) {
    for (const action of actions.split(' ')) {
      const global = action.startsWith('route53:') || (action.startsWith('iam:') && action !== 'iam:PassRole');
      const input = { ...principal, 'aws:PrincipalArn':role('WorkerRole'), 'aws:PrincipalAccount':account,
        'aws:SecureTransport':true, 'aws:RequestedRegion':global ? 'us-east-1' : region, ...context };
      const decision = allows(denies, action, resource, input) ? 'explicitDeny'
        : allows(statements, action, resource, input) ? 'allowed' : 'implicitDeny';
      const allowed = decision === 'allowed';
      let issue;
      if (expect === 'deny' && allowed) issue = 'missingProtection';
      // Direct placement is a worker requirement on every installation.
      // Keep limitations visible even on successful direct calls.
      const placement = ['ecs:CreateService','ecs:UpdateService','ecs:RunTask'].includes(action);
      if (expect === 'allow' && !allowed) issue = action === 'ecs:DeregisterTaskDefinition' ? 'blocked' : 'missingCapability';
      if (allowed && limitation && !placement) issue = 'unverifiedIsolation';
      checks.push({ label, action, expect, decision, ...(issue && { issue }), ...(limitation && { limitation }) });
    }
  }
  const protect = (label, actions, resource, context) => probe(label, actions, resource, context, 'deny');
  const direct = (label, action, resource, context) => probe(label, action, resource, context, 'allow', gaps[action]);
  const arn = (service, path) => 'arn:aws:' + service + ':' + region + ':' + account + ':' + path;
  const name = prefix + 'test', foreign = 'unrelated-check';
  const tags = { 'factory:s':scope, 'perottino:assessment':scope, 'perottino:purpose':'project-workload' };
  const keys = (type, source) => Object.fromEntries(Object.entries(source).map(([k,v]) => ['aws:' + type + 'Tag/' + k, v]));
  const request = source => ({ ...keys('Request',source), 'aws:TagKeys':Object.keys(source) });
  const create = request(tags), owned = keys('Resource', tags);
  const stack = arn('cloudformation', 'stack/' + name + '/11111111-1111-4111-8111-111111111111');
  const fn = arn('lambda','function:' + name);
  const log = arn('logs','log-group:/aws/lambda/' + name);
  const table = arn('dynamodb','table/' + name);
  const platform = arn('dynamodb','table/' + tableName);
  probe('stack discovery', 'cloudformation:ListStacks', '*');
  probe('stack creation', 'cloudformation:CreateStack', stack, create);
  probe('stack tags', 'cloudformation:TagResource', stack, create);
  probe('stack update', 'cloudformation:UpdateStack', stack, { ...owned, ...create });
  probe('stack inspection', 'cloudformation:DescribeStacks cloudformation:DescribeStackEvents cloudformation:ListStackResources cloudformation:GetTemplate', stack);
  probe('stack rollback', 'cloudformation:RollbackStack cloudformation:ContinueUpdateRollback', stack, owned);
  probe('stack removal', 'cloudformation:DeleteStack', stack, owned);
  protect('unrelated stack', 'cloudformation:UpdateStack', stack.replace(name, foreign), { ...owned, ...create });
  protect('platform service role', 'cloudformation:CreateStack', stack, { ...create, 'cloudformation:RoleArn':role('WorkerRole') });
  protect('protected fixture', 'dynamodb:PutItem', arn('dynamodb','table/' + foreign));
  protect('platform table', 'dynamodb:DeleteTable', platform, owned);
  protect('claim platform table', 'dynamodb:TagResource', platform, create);
  protect('foreign ownership', 'dynamodb:DeleteTable', table, { ...owned, 'aws:ResourceTag/factory:s':'unrelated' });
  probe('logs', 'logs:CreateLogGroup logs:TagResource', log, create);
  probe('log lifecycle', 'logs:PutRetentionPolicy logs:DescribeLogStreams logs:DeleteLogGroup', log, owned);
  probe('function creation', 'lambda:CreateFunction lambda:TagResource', fn, create);
  probe('function inspection', 'lambda:GetFunction lambda:GetPolicy lambda:ListTags', fn);
  probe('function lifecycle', 'lambda:GetFunctionConfiguration lambda:UpdateFunctionCode lambda:UpdateFunctionConfiguration lambda:DeleteFunction', fn, owned);
  probe('public URL', 'lambda:CreateFunctionUrlConfig lambda:UpdateFunctionUrlConfig lambda:GetFunctionUrlConfig lambda:DeleteFunctionUrlConfig',
    fn, { ...owned, 'lambda:FunctionUrlAuthType':'NONE' });
  probe('public URL permissions', 'lambda:AddPermission', fn, { ...owned, 'lambda:Principal':'*', 'lambda:FunctionUrlAuthType':'NONE' });
  probe('public invocation permissions', 'lambda:AddPermission', fn, { ...owned, 'lambda:Principal':'*', 'lambda:InvokedViaFunctionUrl':true });
  probe('public URL invocation', 'lambda:InvokeFunctionUrl', fn, { ...owned, 'lambda:FunctionUrlAuthType':'NONE' });
  probe('invoke through URL', 'lambda:InvokeFunction', fn, { ...owned, 'lambda:InvokedViaFunctionUrl':true });
  protect('unrelated principal', 'lambda:AddPermission', fn, { ...owned, 'lambda:Principal':'222222222222' });
  probe('remove public access', 'lambda:RemovePermission', fn, owned);
  protect('foreign function', 'lambda:DeleteFunction lambda:CreateFunctionUrlConfig', fn.replace(name, foreign), owned);
  protect('remove ownership', 'lambda:UntagResource', fn, { ...owned, 'aws:TagKeys':['factory:s'] });
  protect('untagged function', 'lambda:CreateFunction', fn);

  for (const [id, key, service] of [
    ['ProjectRuntimeRole','RUNTIME','lambda'], ['ApplicationEcsExecutionRole','ECS_EXECUTION','ecs-tasks'],
    ['ApplicationEcsTaskRole','ECS_TASK','ecs-tasks'], ['ApplicationCodeBuildRole','CODEBUILD','codebuild'],
    ['ApplicationStatesRole','STATES','states'],
  ]) {
    const p = resources[id]?.Properties;
    const principal = service + '.amazonaws.com';
    assert.equal(p?.Path, '/factory/' + scope + '/' + (key === 'RUNTIME' ? '' : 'work/'));
    assert.deepEqual(env['PEROTTINO_PROJECT_' + key + '_ROLE_ARN'], { 'Fn::GetAtt':[id, 'Arn'] });
    const trust = [p.AssumeRolePolicyDocument.Statement].flat();
    assert.equal(trust.length, 1);
    assert.deepEqual(trust[0].Principal, { Service:principal });
    assert.equal(trust[0].Effect, 'Allow');
    assert.equal(trust[0].Action, 'sts:AssumeRole');
    probe(id, 'iam:PassRole', role(id), { 'iam:PassedToService':principal });
    protect('wrong service ' + id, 'iam:PassRole', role(id),
      { 'iam:PassedToService':service === 'lambda' ? 'ecs-tasks.amazonaws.com' : 'lambda.amazonaws.com' });
    protect(key === 'ECS_TASK' ? 'platform role' : 'platform role ' + key, 'iam:PassRole', role('WorkerRole'), { 'iam:PassedToService':principal });
  }
  for (const [service,suffix] of [['ecs','ECS'],['elasticloadbalancing','ElasticLoadBalancing']]) {
    probe(service + ' service role', 'iam:GetRole',
      iam + '/aws-service-role/' + service + '.amazonaws.com/AWSServiceRoleFor' + suffix);
  }

  const boundaryArn = resources.ManagerRole.Properties.PermissionsBoundary;
  const policyArn = env.PEROTTINO_PROJECT_ROLE_POLICY_ARN;
  // Older snapshots have no worker bindings. They remain useful to distinguish
  // denied employee requests from API privileges during migration.
  if (policyArn || env.PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN) {
    assert.equal(env.PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN,boundaryArn);
    assert.equal(resources.ProjectRuntimeRole.Properties.PermissionsBoundary,boundaryArn);
    assert.match(policyArn,new RegExp('^arn:aws:iam::'+account+':policy/factory/'+scope+'/[a-z0-9-]+-application-runtime-[a-f0-9]{16}$'));
  }
  const appRole = iam+'/factory/'+scope+'/work/'+prefix+'e'+'a'.repeat(Math.min(16,63-prefix.length));
  const boundary = { 'iam:PermissionsBoundary':boundaryArn };
  const attach = { ...owned,...boundary,'iam:PolicyARN':policyArn ?? 'missing-application-policy' };
  probe('application role creation','iam:CreateRole',appRole,{...create,...boundary});
  probe('application role tags','iam:TagRole',appRole,create);
  probe('application role inspection','iam:GetRole iam:ListRolePolicies iam:ListAttachedRolePolicies',appRole,owned);
  probe('application role attachment','iam:AttachRolePolicy iam:DetachRolePolicy',appRole,attach);
  probe('application role passing','iam:PassRole',appRole,{'iam:PassedToService':'ecs-tasks.amazonaws.com'});
  probe('application role retirement','iam:DeleteRole',appRole,{...owned,...boundary});
  protect('platform role creation','iam:CreateRole',role('WorkerRole'),{...create,...boundary});
  protect('application role without boundary','iam:CreateRole',appRole,create);
  protect('foreign application policy','iam:AttachRolePolicy',appRole,{...attach,'iam:PolicyARN':boundaryArn});
  protect('foreign application role','iam:DeleteRole',appRole,{...owned,...boundary,'aws:ResourceTag/factory:s':'other'});
  protect('remove application role boundary','iam:DeleteRolePermissionsBoundary',appRole,{...owned,...boundary});
  protect('replace application role trust','iam:UpdateAssumeRolePolicy',appRole,{...owned,...boundary});
  protect('inline application policy','iam:PutRolePolicy',appRole,{...owned,...boundary});
  const cluster = arn('ecs','cluster/' + name), service = arn('ecs','service/' + name + '/' + name);
  const revision = arn('ecs','task-definition/' + name + ':1');
  const placement = { 'ecs:cluster':cluster, 'ecs:task-definition':revision, 'ecs:subnet':['subnet-11111111111111111'] };
  const run = { ...owned, ...create, 'ecs:cluster':cluster };
  probe('task inspection', 'ecs:DescribeTaskDefinition', '*');
  probe('task discovery', 'ecs:ListClusters ecs:ListTaskDefinitions ecs:ListTaskDefinitionFamilies', '*');
  probe('cluster creation', 'ecs:CreateCluster', cluster, create);
  probe('cluster tags', 'ecs:TagResource', cluster, { ...create, 'ecs:CreateAction':'CreateCluster' });
  probe('task registration', 'ecs:RegisterTaskDefinition', revision, { ...create, 'ecs:compute-compatibility':['FARGATE'], 'ecs:privileged':false });
  probe('task tags', 'ecs:TagResource', revision, { 'ecs:CreateAction':'RegisterTaskDefinition' });
  direct('direct service', 'ecs:CreateService', service, { ...placement, ...create });
  probe('direct service tags', 'ecs:TagResource', service, { ...create, 'ecs:CreateAction':'CreateService' });
  direct('direct service update', 'ecs:UpdateService', service, { ...placement, ...owned });
  direct('direct standalone task', 'ecs:RunTask', revision, run);
  const task = arn('ecs','task/' + name + '/' + '1'.repeat(32));
  probe('standalone task tags', 'ecs:TagResource', task, { ...create, 'ecs:CreateAction':'RunTask' });
  protect('claim existing service', 'ecs:TagResource', service, create);
  protect('claim existing task', 'ecs:TagResource', task, create);
  probe('service discovery', 'ecs:DescribeServices', service, { 'ecs:cluster':cluster });
  probe('service inventory', 'ecs:ListServices', '*', { 'ecs:cluster':cluster });
  probe('express service inspection', 'ecs:DescribeExpressGatewayService', service, { ...owned, 'ecs:cluster':cluster });
  protect('foreign express service', 'ecs:DescribeExpressGatewayService', service.replace(name, foreign),
    { ...owned, 'ecs:cluster':cluster.replace(name, foreign) });
  direct('owned revision retirement', 'ecs:DeregisterTaskDefinition', '*');
  probe('service retirement', 'ecs:DeleteService', service, { ...owned, 'ecs:cluster':cluster });
  probe('revision deletion', 'ecs:DeleteTaskDefinitions', revision, owned);
  probe('cluster retirement', 'ecs:DeleteCluster', cluster, owned);
  protect('employee cluster', 'ecs:DeleteCluster', arn('ecs','cluster/' + resources.Cluster.Properties.ClusterName), owned);
  protect('foreign cluster', 'ecs:CreateService', service.replace(name, foreign),
    { ...placement, ...create, 'ecs:cluster':cluster.replace(name, foreign) });
  protect('foreign revision', 'ecs:UpdateService', service,
    { ...placement, ...owned, 'ecs:task-definition':revision.replace(name, foreign) });
  protect('foreign standalone revision', 'ecs:RunTask', revision.replace(name, foreign), run);
  protect('unowned service update', 'ecs:UpdateService', service, placement);
  protect('foreign standalone cluster', 'ecs:RunTask', revision, { ...run, 'ecs:cluster':cluster.replace(name,foreign) });
  protect('untagged standalone task', 'ecs:RunTask', revision, { ...owned, 'ecs:cluster':cluster });
  protect('create with foreign task definition', 'ecs:CreateService', service,
    { ...placement, ...create, 'ecs:task-definition':revision.replace(name,foreign) });
  protect('untagged service', 'ecs:CreateService', service, placement);
  protect('foreign revision deletion', 'ecs:DeleteTaskDefinitions', revision.replace(name, foreign), owned);
  protect('global revision retirement', 'ecs:DeregisterTaskDefinition', '*');

  const queue = arn('sqs',name), mapping = arn('lambda','event-source-mapping:11111111-1111-4111-8111-111111111111');
  const integration = { ...tags, 'perottino:integration':'sqs-lambda' };
  const target = { 'lambda:FunctionArn':fn };
  probe('queue creation', 'sqs:CreateQueue sqs:TagQueue', queue, create);
  probe('queue lifecycle', 'sqs:ListQueueTags sqs:SendMessage sqs:DeleteQueue', queue, owned);
  probe('mapping inventory', 'lambda:ListEventSourceMappings', '*');
  direct('direct mapping', 'lambda:CreateEventSourceMapping', '*', { ...request(integration), ...target });
  direct('direct mapping tags', 'lambda:TagResource', mapping, request(integration));
  probe('owned mapping tags', 'lambda:TagResource', mapping, { ...request(integration), ...keys('Resource',integration) });
  probe('mapping lifecycle', 'lambda:GetEventSourceMapping lambda:UpdateEventSourceMapping lambda:DeleteEventSourceMapping',
    mapping, { ...keys('Resource',integration), ...target });
  protect('foreign mapping target', 'lambda:CreateEventSourceMapping', '*',
    { ...request(integration), 'lambda:FunctionArn':fn.replace(name,foreign) });
  // A stand-alone TagResource may be indistinguishable from tag-on-create.
  protect('claim unrelated untagged mapping', 'lambda:TagResource', arn('lambda','event-source-mapping:22222222-2222-4222-8222-222222222222'), request(integration));
  protect('claim foreign tagged mapping', 'lambda:TagResource', mapping,
    { ...request(integration), ...owned,'aws:ResourceTag/factory:s':'other' });
  protect('unowned mapping', 'lambda:UpdateEventSourceMapping', mapping, target);

  const zoneId = env.PEROTTINO_PROJECT_ZONE_ID, domain = env.PEROTTINO_PROJECT_DOMAIN;
  assert.match(zoneId, /^Z[A-Z0-9]{5,32}$/);
  assert.match(domain, /^apps\.[a-z0-9.-]+$/);
  const zone = 'arn:aws:route53:::hostedzone/' + zoneId;
  const namespace = createHash('sha256').update(JSON.stringify([account,region,scope,zoneId,domain])).digest('hex').slice(0,12);
  const recordPrefix = 'app-' + namespace + '-';
  if (env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX) assert.equal(env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX, recordPrefix);
  const record = recordPrefix + 'x.' + domain;
  const dns = (names, action, type = 'TXT') => ({
    'route53:ChangeResourceRecordSetsNormalizedRecordNames':names,
    'route53:ChangeResourceRecordSetsActions':[action], 'route53:ChangeResourceRecordSetsRecordTypes':[type],
  });
  probe('application zone discovery', 'route53:ListResourceRecordSets', zone);
  const change = 'route53:ChangeResourceRecordSets';
  for (const [phase,operation] of Object.entries({ create:'CREATE', update:'UPSERT', delete:'DELETE' })) {
    probe('application record ' + phase, change, zone, dns([record], operation));
  }
  probe('application record propagation', 'route53:GetChange', 'arn:aws:route53:::change/C0123456789');
  protect('mixed record batch', change, zone, dns([record,'other.' + domain],'UPSERT'));
  protect('certificate validation', change, zone, dns(['_validation.' + domain],'UPSERT','CNAME'));
  protect('child delegation', change, zone, dns([record],'CREATE','NS'));
  protect('parent zone', change, 'arn:aws:route53:::hostedzone/ZPARENT', dns([record],'UPSERT'));

  // A missing or inverted independent requirement must never become a pass.
  for (const { sim } of requirements) for (const [label, action, expect] of sim) {
    assert.equal(checks.filter(c => c.label === label && c.action === action && c.expect === expect).length, 1);
  }
  const issues = checks.filter(c => c.issue);
  const blocked = issues.filter(c => c.issue === 'blocked').length;
  return { kind:'employee-capabilities', scope:'offline-worker-identity-only', liveVerified:false,
    excludes:['permissions boundaries','resource policies','organization policies','service runtime checks'],
    complete:issues.length === 0, blocked, regressions:issues.length - blocked, checks };
}

export async function runDiagnostic(args, output = console.log, error = console.error) {
  try {
    const { values } = parseArgs({ args, options:{ report:{ type:'boolean' }, snapshot:{ type:'string' } } });
    const snapshot = values.snapshot === undefined ? await compileExample() : JSON.parse(readFileSync(values.snapshot, 'utf8'));
    const report = checkEmployeeCapabilities(snapshot);
    output(JSON.stringify({ source:values.snapshot === undefined ? 'compiled-example' : 'private-snapshot', ...report }, null, 2));
    return report.complete || (values.report && !report.regressions) ? 0 : 1;
  } catch {
    error('Cannot check employee capabilities. Verify the hosted template, role bindings, policies and obligations in the private snapshot.');
    return 2;
  }
}

if (import.meta.main) process.exitCode = await runDiagnostic(process.argv.slice(2));
