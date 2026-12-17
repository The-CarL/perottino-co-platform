// Post-deployment IAM simulation only. Never run any of the simulated operations.
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';

const execute = promisify(execFile);
const purposes = { WorkerRole: 'employee-runtime', ManagerRole: 'employee-api', ProjectRuntimeRole: 'project-runtime' };
const outputs = { ManagerRole: 'HostedBrokerRoleArn', ProjectRuntimeRole: 'ProjectRuntimeRoleArn' };
class CheckError extends Error {}
const check = (ok, message) => { if (!ok) throw new CheckError(message); };
const tagsOf = tags => Object.fromEntries((tags ?? []).map(t => [t.Key, t.Value]));

async function cli(service, operation, input, region) {
  try {
    const { stdout } = await execute('aws', [service, operation, '--cli-input-json', JSON.stringify(input),
      '--region', region, '--output', 'json', '--no-cli-pager'], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    // Never serialize the subprocess error, argv, raw responses or session identity.
    const code = /\(([a-zA-Z][\w.-]{1,63})\) when calling/.exec(error.stderr ?? '')?.[1] ?? 'CliError';
    throw Object.assign(new CheckError(service + ' ' + operation + ' unavailable (' + code + ')'), { code });
  }
}

async function binding({ account, region, scope, stack, release, workerSource = release }, call) {
  const who = await call('sts', 'get-caller-identity');
  check(who.Account === account && who.Arn?.startsWith('arn:aws:sts::' + account + ':assumed-role/'),
    'Use the approved deployment role in the target account.');
  const { Stacks } = await call('cloudformation', 'describe-stacks', { StackName: stack });
  const current = Stacks?.[0], id = current?.StackId;
  const validTags = (tags, source = release) => tags['factory:s'] === scope && tags['factory:managed-by'] === 'engineering-factory' &&
    tags['factory:last-source-commit'] === source && tags['factory:project-id'] + '-' + tags['factory:environment'] === scope;
  check(Stacks?.length === 1 && current.StackName === stack &&
    id?.startsWith('arn:aws:cloudformation:' + region + ':' + account + ':stack/' + stack + '/') &&
    ['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(current.StackStatus) && validTags(tagsOf(current.Tags)),
    'Hosted stack account, region, scope, release or status mismatch.');
  const out = Object.fromEntries(current.Outputs.map(o => [o.OutputKey, o.OutputValue]));
  const prefix = out.ProjectResourcePrefix;
  const guarded = prefix === 'factory-' + scope + '-r-work-';
  const readable = guarded ? undefined : prefix?.slice(0, -'-app-'.length);
  check(guarded || (readable && readable.length <= 32 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(readable) &&
    prefix === readable + '-app-'), 'Missing or invalid project namespace.');
  check(prefix.length <= 60, 'Insufficient space for synthetic workload names.');
  const platform = { cluster:out.ClusterName, table:out.StateTableName };
  check(/^[\w-]{1,255}$/.test(platform.cluster ?? '') && /^[\w.-]{3,255}$/.test(platform.table ?? '') &&
    Object.values(platform).every(name=>!name.startsWith(prefix)), 'Invalid platform resource bindings.');
  const inventory = await call('cloudformation', 'list-stack-resources', { StackName: id });
  check(!inventory.NextToken, 'Incomplete hosted resource inventory.');
  const roles = {};
  for (const [key, purpose] of Object.entries(purposes)) {
    const rows = inventory.StackResourceSummaries.filter(r => r.LogicalResourceId === key);
    const name = rows[0]?.PhysicalResourceId;
    check(rows.length === 1 && rows[0].ResourceType === 'AWS::IAM::Role' && /^[\w+=,.@-]{1,64}$/.test(name ?? ''),
      key + ' missing from deployed stack.');
    const { Role: role } = await call('iam', 'get-role', { RoleName: name });
    const path = '/factory/' + scope + '/';
    const tags = tagsOf(role?.Tags);
    const boundary = role?.PermissionsBoundary?.PermissionsBoundaryArn;
    check(role?.RoleName === name && role.Path === path && /^AROA[A-Z0-9]{12,124}$/.test(role.RoleId) &&
      role.Arn === 'arn:aws:iam::' + account + ':role' + path + name &&
      (!outputs[key] || role.Arn === out[outputs[key]]) && boundary?.startsWith('arn:aws:iam::' + account + ':policy/') &&
      validTags(tags, key === 'WorkerRole' ? workerSource : release) &&
      tags['perottino:assessment'] === scope && tags.Name?.endsWith('-' + purpose) &&
      (!readable || tags.Name === readable + '-' + purpose) &&
      (!tags['aws:cloudformation:stack-id'] || tags['aws:cloudformation:stack-id'] === id),
      key + ' identity, release, boundary or scope mismatch.');
    roles[key] = { arn: role.Arn, id: role.RoleId, boundary, tags };
  }
  check(new Set(Object.values(roles).map(r => r.id)).size === 3 &&
    new Set(Object.values(roles).map(r => r.boundary)).size === 1, 'Unexpected role or boundary overlap.');
  return { id, prefix, platform, roles, updated: current.LastUpdatedTime ?? current.CreationTime };
}

// Keep the expectations independent of the policy generator. A defect in a
// synthesized grant must not change what this check expects from the release.
function scenarios({ account, region, scope, zoneId }, { prefix, platform, roles }) {
  const arn = (service, path) => 'arn:aws:' + service + ':' + region + ':' + account + ':' + path;
  const name = prefix + 'test', foreign = 'unrelated-smoke';
  const fn = arn('lambda', 'function:' + name), other = arn('lambda', 'function:' + foreign);
  const queue = arn('sqs', name), table = arn('dynamodb', 'table/' + name);
  const repository = arn('ecr', 'repository/' + name);
  const pool = arn('cognito-idp', 'userpool/' + region + '_Example01');
  const log = arn('logs', 'log-group:/aws/lambda/' + name);
  const def = arn('ecs', 'task-definition/' + name + ':1');
  const service = arn('ecs', 'service/' + name + '/' + name);
  const mapping = arn('lambda', 'event-source-mapping:11111111-1111-4111-8111-111111111111');
  const tags = { 'factory:s': scope, 'perottino:assessment': scope, 'perottino:purpose': 'project-workload' };
  const keys = (kind, values) => Object.fromEntries(Object.entries(values).map(([k,v]) => ['aws:' + kind + 'Tag/' + k,v]));
  const request = values => ({ ...keys('Request', values), 'aws:TagKeys': Object.keys(values) });
  const create = request(tags), owned = keys('Resource', tags);
  const integration = { ...tags, 'perottino:integration': 'sqs-lambda' };
  const destination = { 'lambda:FunctionArn': fn };
  const task = { 'ecs:task-definition': def, 'ecs:cluster': arn('ecs', 'cluster/' + name) };
  const pass = { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' };
  const appRole = 'arn:aws:iam::' + account + ':role/factory/' + scope + '/work/' + prefix +
    'e' + 'a'.repeat(Math.min(16, 63 - prefix.length));
  const tests = [];
  const probe = role => (label, actions, resource, context = {}, expect = 'allow') =>
    tests.push({ role, label, actions: actions.split(' '), resource, context, expect });
  const worker = probe('WorkerRole'), api = probe('ManagerRole'), runtime = probe('ProjectRuntimeRole');
  // The shell checks names before creation. No resource tags exist yet.
  worker('cluster discovery', 'ecs:DescribeClusters', task['ecs:cluster']);
  worker('repository discovery', 'ecr:DescribeRepositories', repository);
  worker('secret discovery', 'secretsmanager:DescribeSecret',
    arn('secretsmanager', 'secret:/factory/' + scope + '/projects/test-ABCDEF'));
  worker('secret metadata discovery', 'secretsmanager:ListSecrets', '*');
  worker('user pool domain discovery', 'cognito-idp:DescribeUserPoolDomain', '*');
  if (zoneId) worker('application zone discovery', 'route53:ListResourceRecordSets', 'arn:aws:route53:::hostedzone/' + zoneId);
  for (const [service, suffix] of [['ecs','ECS'], ['elasticloadbalancing','ElasticLoadBalancing']]) {
    worker(service + ' service role', 'iam:GetRole',
      'arn:aws:iam::' + account + ':role/aws-service-role/' + service + '.amazonaws.com/AWSServiceRoleFor' + suffix);
  }
  // Include the service's dependent IAM checks as individual observations.
  worker('user pool creation', 'cognito-idp:CreateUserPool', '*', create);
  worker('user pool creation tags', 'cognito-idp:TagResource', arn('cognito-idp', 'userpool/*'), create);
  worker('user pool client', 'cognito-idp:CreateUserPoolClient', pool, owned);
  worker('user pool update and dependent tags','cognito-idp:UpdateUserPool cognito-idp:TagResource',pool,{...owned,...create});
  const network = { ...owned, 'ec2:Region':region };
  worker('load balancer VPC check', 'ec2:GetSecurityGroupsForVpc', arn('ec2','vpc/vpc-11111111111111111'), network);
  worker('load balancer security group check', 'ec2:ValidateSecurityGroupQuotasForInterface',
    arn('ec2','security-group/sg-11111111111111111'), network);
  worker('repository operations', 'ecr:PutImage ecr:StartLifecyclePolicyPreview', repository, owned);
  worker('table operations', 'dynamodb:UpdateTable dynamodb:UpdateContributorInsights', table, owned);
  worker('function operations', 'lambda:UpdateFunctionCode lambda:PutFunctionConcurrency', fn, owned);
  // A matching request tag alone must never transfer ownership. Use actual
  // stack output names only inside simulation, never in the public report.
  worker('claim existing pool', 'cognito-idp:TagResource', pool, create, 'deny');
  worker('unowned user pool', 'cognito-idp:DeleteUserPool', pool, {}, 'deny');
  worker('claim platform table', 'dynamodb:TagResource', arn('dynamodb','table/' + platform.table), create, 'deny');
  worker('platform table', 'dynamodb:DeleteTable', arn('dynamodb','table/' + platform.table), owned, 'deny');
  worker('employee cluster', 'ecs:DeleteCluster', arn('ecs','cluster/' + platform.cluster), owned, 'deny');
  worker('claim unrelated repository', 'ecr:TagResource', arn('ecr','repository/' + foreign), create, 'deny');
  worker('unrelated repository', 'ecr:DeleteRepository', arn('ecr','repository/' + foreign), owned, 'deny');
  worker('remove ownership', 'lambda:UntagResource', fn, { ...owned, 'aws:TagKeys':['factory:s'] }, 'deny');
  worker('replace ownership', 'dynamodb:TagResource', table,
    { ...owned, ...request({ 'perottino:purpose':'unrelated' }) }, 'deny');
  worker('foreign ownership', 'dynamodb:DeleteTable', table, { ...owned, 'aws:ResourceTag/factory:s':'unrelated' }, 'deny');
  worker('lambda logs', 'logs:CreateLogGroup logs:TagResource', log, create);
  worker('log retention', 'logs:PutRetentionPolicy', log, owned);
  worker('ecs logs', 'logs:CreateLogGroup', arn('logs', 'log-group:/ecs/' + name), create);
  worker('table', 'dynamodb:CreateTable dynamodb:TagResource', table, create);
  worker('index', 'dynamodb:Query', table + '/index/status', owned);
  worker('function', 'lambda:CreateFunction lambda:TagResource', fn, create);
  worker('runtime pass', 'iam:PassRole', roles.ProjectRuntimeRole.arn, { 'iam:PassedToService': 'lambda.amazonaws.com' });
  worker('queue', 'sqs:CreateQueue sqs:TagQueue', queue, create);
  worker('cluster', 'ecs:CreateCluster', arn('ecs', 'cluster/' + name), create);
  worker('cluster tags','ecs:TagResource',task['ecs:cluster'],{...create,'ecs:CreateAction':'CreateCluster'});
  worker('task execution role','iam:PassRole',appRole,pass);
  worker('registration', 'ecs:RegisterTaskDefinition', def, { ...create, 'ecs:compute-compatibility': ['FARGATE'], 'ecs:privileged': false });
  worker('registration tags', 'ecs:TagResource', def, { 'ecs:CreateAction': 'RegisterTaskDefinition' });
  worker('direct service', 'ecs:CreateService', service, { ...create, ...task }, 'deny');
  worker('service retirement','ecs:DeleteService',service,{...owned,'ecs:cluster':task['ecs:cluster']});
  worker('revision deletion','ecs:DeleteTaskDefinitions',def,owned);
  worker('foreign revision deletion','ecs:DeleteTaskDefinitions',def.replace(name,foreign),owned,'deny');
  worker('cluster retirement','ecs:DeleteCluster',task['ecs:cluster'],owned);
  // A revision ARN is invalid simulator evidence for deregistration. AWS
  // evaluates the action on *, including in the shared permissions boundary.
  for (const caller of [worker,runtime]) caller('direct revision retirement','ecs:DeregisterTaskDefinition','*',{},'deny');
  api('revision retirement','ecs:DeregisterTaskDefinition','*');
  api('revision cluster inventory','ecs:ListClusters','*');
  api('revision service inventory','ecs:ListServices','*',{'ecs:cluster':task['ecs:cluster']});
  api('revision task inventory','ecs:ListTasks',arn('ecs','container-instance/'+name+'/'+'1'.repeat(32)),{'ecs:cluster':task['ecs:cluster']});
  api('revision task references','ecs:DescribeTasks',arn('ecs','task/'+name+'/'+'1'.repeat(32)),{'ecs:cluster':task['ecs:cluster']});
  api('revision service references','ecs:DescribeServices',service,{'ecs:cluster':task['ecs:cluster']});
  api('revision cluster inspection','ecs:DescribeClusters',task['ecs:cluster']);
  const mapContext = { ...request(integration), ...destination };
  worker('direct mapping', 'lambda:CreateEventSourceMapping', '*', mapContext, 'deny');
  api('function inspection', 'lambda:GetFunctionConfiguration lambda:ListTags', fn, owned);
  api('queue inspection', 'sqs:ListQueueTags', queue, owned);
  api('mapping discovery', 'lambda:ListEventSourceMappings', '*');
  api('queue mapping', 'lambda:CreateEventSourceMapping', '*', mapContext);
  api('mapping tags', 'lambda:TagResource', mapping, request(integration));
  api('mapping update', 'lambda:UpdateEventSourceMapping', mapping, { ...keys('Resource', integration), ...destination });
  api('foreign mapping target', 'lambda:CreateEventSourceMapping', '*', { ...mapContext, 'lambda:FunctionArn': other }, 'deny');
  api('task inspection', 'ecs:DescribeTaskDefinition', '*');
  api('fargate pass', 'iam:PassRole', appRole, pass);
  api('service', 'ecs:CreateService', service, { ...create, ...task });
  api('service tags','ecs:TagResource',service,{...create,'ecs:CreateAction':'CreateService'});
  api('service update', 'ecs:UpdateService', service, { ...owned, ...task });
  api('foreign cluster', 'ecs:CreateService', arn('ecs', 'service/' + foreign + '/' + name), { ...create, ...task,
    'ecs:cluster': arn('ecs', 'cluster/' + foreign) }, 'deny');
  runtime('application logs', 'logs:CreateLogStream logs:PutLogEvents', log + ':log-stream:test');
  runtime('index', 'dynamodb:Query', table + '/index/status', owned);
  runtime('queue consumption', 'sqs:ReceiveMessage sqs:DeleteMessage sqs:GetQueueAttributes', queue, owned);
  for (const probe of [worker, api, runtime]) {
    probe('unrelated project', 'lambda:UpdateFunctionCode', other, owned, 'deny');
    probe('parent DNS', 'route53:ChangeResourceRecordSets', 'arn:aws:route53:::hostedzone/Z0000000000000', {
      'route53:ChangeResourceRecordSetsNormalizedRecordNames':['private.example.test'],
      'route53:ChangeResourceRecordSetsRecordTypes':['A'], 'route53:ChangeResourceRecordSetsActions':['UPSERT'],
    }, 'deny');
  }
  runtime('unrelated table', 'dynamodb:PutItem', arn('dynamodb', 'table/' + foreign), owned, 'deny');
  return tests;
}

function assessment(test, reply) {
  return test.actions.map(action => {
    // Recent IAM returns a resource template at the top level and evaluates
    // the supplied ARN in ResourceSpecificResults. Older responses use the ARN.
    const rows = reply.EvaluationResults?.filter(r => r.EvalActionName?.toLowerCase() === action.toLowerCase());
    const row = rows?.[0];
    const missing = [...new Set([...(row?.MissingContextValues ?? []),
      ...(row?.ResourceSpecificResults ?? []).flatMap(r => r.MissingContextValues ?? [])])];
    const specific = row?.ResourceSpecificResults ?? [];
    const exact = specific.length ? specific.length === 1 && specific[0].EvalResourceName === test.resource &&
      specific[0].EvalResourceDecision === row.EvalDecision : row?.EvalResourceName === test.resource;
    const decisions = [row,...specific].map(r=>r?.PermissionsBoundaryDecisionDetail?.AllowedByPermissionsBoundary)
      .filter(value=>typeof value==='boolean');
    const conflict = new Set(decisions).size > 1;
    const boundary = conflict ? undefined : decisions[0];
    const complete = rows?.length === 1 && exact && !reply.IsTruncated && !reply.Marker &&
      ['allowed', 'explicitDeny', 'implicitDeny'].includes(row.EvalDecision);
    const decision = complete ? row.EvalDecision : 'unknown';
    const match = (decision === 'allowed') === (test.expect === 'allow');
    const outcome = !complete || missing.length || conflict || (boundary!==true && decision==='allowed' && match) ? 'incomplete'
      : match ? 'pass' : 'mismatch';
    return { role:test.role, check:test.label, action, expect:test.expect, decision, outcome,
      boundary: typeof boundary === 'boolean' ? boundary : 'unreported', ...(missing.length && { missing }),
      ...(reply.unavailable && { unavailable: reply.unavailable }) };
  });
}

export async function smoke(options, aws = cli) {
  const { account, region, scope, stack, release, workerSource = release, zoneId } = options;
  check(zoneId === undefined || /^Z[A-Z0-9]{5,32}$/.test(zoneId), 'Use the application hosted zone ID.');
  check(/^\d{12}$/.test(account) && /^(us|eu|ap|sa|ca|me|af|il|mx)-[a-z]+-\d+$/.test(region) &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-z][a-z0-9-]{0,31}$/.test(scope) &&
    /^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(stack ?? '') && /^[a-f0-9]{40}$/.test(release) &&
    /^[a-f0-9]{40}$/.test(workerSource),
    'Specify the account, commercial region, scope, hosted stack name and full source SHAs.');
  const call = (service, operation, input = {}) => aws(service, operation, input, region);
  const before = await binding(options, call);
  const results = [];
  for (const test of scenarios(options, before)) {
    const role = before.roles[test.role];
    // IAM does not infer principal tags from the simulated role. The shared
    // boundary compares its scope with the project ID and environment.
    const principal = Object.fromEntries(Object.entries(role.tags)
      .filter(([k,v]) => v && !k.toLowerCase().startsWith('aws:'))
      .map(([k,v]) => ['aws:PrincipalTag/' + k,v]));
    const context = { ...principal, 'aws:RequestedRegion': region, 'aws:PrincipalArn': role.arn,
      'aws:PrincipalAccount': account, 'aws:PrincipalType': 'AssumedRole', 'aws:PrincipalIsAWSService': false,
      'aws:userid': role.id + ':permission-check',
      'aws:SecureTransport': true, ...test.context };
    const ContextEntries = Object.entries(context).map(([ContextKeyName,v]) => ({
      ContextKeyName, ContextKeyValues:[v].flat().map(String),
      ContextKeyType:Array.isArray(v) ? 'stringList' : typeof v === 'boolean' ? 'boolean' : 'string',
    }));
    let response;
    try {
      response = await call('iam', 'simulate-principal-policy', {
        PolicySourceArn:role.arn, ActionNames:test.actions, ResourceArns:[test.resource], ContextEntries,
      });
    } catch (error) {
      if (!['InvalidInput','InvalidInputException','PolicyEvaluationError','PolicyEvaluationException'].includes(error.code)) throw error;
      response = { unavailable: error.code };
    }
    results.push(...assessment(test, response));
  }
  check(isDeepStrictEqual(before, await binding(options, call)), 'Stack or role identity changed during simulation. Discard the results.');
  const counts = Object.fromEntries(['pass','mismatch','incomplete'].map(key => [key,results.filter(r=>r.outcome===key).length]));
  return { release, workerSource, ...counts, results };
}

if (import.meta.main) {
  try {
    const options = Object.fromEntries(['account','region','scope','stack','release','worker-source','zone-id'].map(k=>[k,{type:'string'}]));
    const { 'worker-source':workerSource, 'zone-id':zoneId, ...target } = parseArgs({ options }).values;
    const report = await smoke({ ...target, workerSource, zoneId });
    console.log(JSON.stringify(report));
    process.exitCode = report.mismatch ? 1 : report.incomplete ? 2 : 0;
  } catch (error) {
    console.error(error instanceof CheckError ? error.message : 'Invalid arguments or unexpected AWS response.');
    process.exitCode = error.code ? 2 : 1;
  }
}
