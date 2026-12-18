// Post-deployment IAM simulation only. Never run any of the simulated operations.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';

const execute = promisify(execFile);
const applications = {
  ApplicationEcsExecutionRole: ['app-ecs-launch', 'ECS_EXECUTION', 'ecs-tasks'],
  ApplicationEcsTaskRole: ['app-ecs-runtime', 'ECS_TASK', 'ecs-tasks'],
  ApplicationCodeBuildRole: ['app-build', 'CODEBUILD', 'codebuild'],
  ApplicationStatesRole: ['app-workflow', 'STATES', 'states'],
};
const purposes = {
  WorkerRole: 'employee-runtime', ManagerRole: 'employee-api', ProjectRuntimeRole: 'project-runtime',
  ExecutionRole: 'employee-task-launch',
  ...Object.fromEntries(Object.entries(applications).map(([key,[purpose]])=>[key,purpose])),
};
const outputs = { ManagerRole: 'HostedBrokerRoleArn', ProjectRuntimeRole: 'ProjectRuntimeRoleArn',
  ...Object.fromEntries(Object.keys(applications).map(key=>[key,key+'Arn'])) };
const paths = {WorkerRole:'worker',ManagerRole:'api',ProjectRuntimeRole:'runtime'};
const recordChanges={create:'CREATE',update:'UPSERT',delete:'DELETE'};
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

const hash = value => createHash('sha256').update(value).digest('hex');
function digest(value) {
  return hash(JSON.stringify(value, (_, v) => v && typeof v==='object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key=>[key,v[key]])) : v));
}

// AWS CLI versions can return decoded documents or percent-encoded JSON.
// Keep the document, the ARN and the resource names out of the report.
function documentHash(value) {
  if (typeof value==='string') {
    try { value=JSON.parse(value.trimStart().startsWith('{') ? value : decodeURIComponent(value)); }
    catch { throw new CheckError('Invalid IAM policy document.'); }
  }
  const statements = [value?.Statement].flat();
  check(statements.length>0 && statements.every(s=>s && ['Allow','Deny'].includes(s.Effect)
    && (s.Action || s.NotAction)),'Missing IAM policy document.');
  return digest(value);
}

function completeList(data, field) {
  check(Array.isArray(data?.[field]) && !data.IsTruncated && !data.NextToken && !data.Marker,
    'Incomplete IAM inventory.');
  return data[field];
}

// The same policy may be attached to several roles. Never share cached
// versions across the preflight and postflight observations.
function versionReader(call, account) {
  const versions=new Map();
  return async arn => {
    check(new RegExp('^arn:aws:iam::(?:'+account+'|aws):policy/[a-zA-Z0-9+=,.@_/-]+$').test(arn),
      'Unexpected managed policy identity.');
    if (!versions.has(arn)) {
      const { Policy:p }=await call('iam','get-policy',{PolicyArn:arn});
      check(p?.Arn===arn && /^v[1-9]\d*(?:\.[\w-]+)?$/.test(p.DefaultVersionId),
        'Invalid default policy version.');
      const { PolicyVersion:v }=await call('iam','get-policy-version',{PolicyArn:arn,VersionId:p.DefaultVersionId});
      check(v?.VersionId===p.DefaultVersionId && v.IsDefaultVersion===true,'Policy version changed during inventory.');
      versions.set(arn,{arnHash:hash(arn),versionId:v.VersionId,sha256:documentHash(v.Document)});
    }
    return versions.get(arn);
  };
}

async function policySnapshot(call, version, role, key, issues) {
  const RoleName=role.RoleName;
  // Operators may lack read access to a boundary managed outside the app.
  // Still show simulated actions in that case, without issuing usable proof.
  async function read(part, operation) {
    try { return await operation(); }
    catch (error) {
      if (!['AccessDenied','AccessDeniedException','UnauthorizedOperation'].includes(error.code)) throw error;
      issues.push(unverified(key,part,'AccessDenied'));
      return null;
    }
  }
  const boundary=await read('boundary policy',()=>version(role.PermissionsBoundary.PermissionsBoundaryArn));
  const attached=await read('attached policies',async()=>{
    const policies=completeList(await call('iam','list-attached-role-policies',{RoleName}),'AttachedPolicies');
    const arns=policies.map(p=>p.PolicyArn).sort();
    check(new Set(arns).size===arns.length,'Duplicate attached policy.');
    const result=[];
    for (const arn of arns) result.push(await version(arn));
    return result;
  });
  const inline=await read('inline policies',async()=>{
    const names=completeList(await call('iam','list-role-policies',{RoleName}),'PolicyNames').sort();
    check(new Set(names).size===names.length,'Duplicate inline policy.');
    const result=[];
    for (const PolicyName of names) {
      const row=await call('iam','get-role-policy',{RoleName,PolicyName});
      check(row.RoleName===RoleName && row.PolicyName===PolicyName,'Inline policy identity mismatch.');
      result.push({nameHash:hash(PolicyName),sha256:documentHash(row.PolicyDocument)});
    }
    return result;
  });
  return {roleIdHash:hash(role.RoleId),arnHash:hash(role.Arn),trustHash:documentHash(role.AssumeRolePolicyDocument),
    boundary,attached,inline};
}

function unverified(role, label, unavailable, action='inventory', path='inventory') {
  return {role,check:label,action,path,expect:'allow',decision:'unknown',outcome:'incomplete',boundary:'unreported',unavailable};
}

async function binding(options, call) {
  const {account,region,scope,stack,release,workerSource=release,zoneId}=options;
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
  const roles = {}, snapshots={}, issues=[];
  const version=versionReader(call,account);
  const boundaryOverrides={ WorkerRole:options.workerBoundaryArn, ManagerRole:options.apiBoundaryArn,
    ProjectRuntimeRole:options.runtimeBoundaryArn };
  for (const [key, purpose] of Object.entries(purposes)) {
    const rows = inventory.StackResourceSummaries.filter(r => r.LogicalResourceId === key);
    if (!rows.length && applications[key] && !out[outputs[key]]) {
      issues.push(unverified('WorkerRole','pass '+purpose,'MissingApplicationRole','iam:PassRole','worker'));
      continue;
    }
    const name = rows[0]?.PhysicalResourceId;
    check(rows.length === 1 && rows[0].ResourceType === 'AWS::IAM::Role' && /^[\w+=,.@-]{1,64}$/.test(name ?? ''),
      key + ' missing from deployed stack.');
    const { Role: role } = await call('iam', 'get-role', { RoleName: name });
    const path = '/factory/' + scope + '/' + (applications[key] ? 'work/' : '');
    const tags = tagsOf(role?.Tags);
    const boundary = role?.PermissionsBoundary?.PermissionsBoundaryArn;
    const expectedBoundary=boundaryOverrides[key] ?? options.boundaryArn;
    if (!expectedBoundary) issues.push(unverified(key,'expected boundary','MissingExpectedBoundary'));
    else check(expectedBoundary===boundary,key+' unexpected permissions boundary.');
    check(role?.RoleName === name && role.Path === path && /^AROA[A-Z0-9]{12,124}$/.test(role.RoleId) &&
      role.Arn === 'arn:aws:iam::' + account + ':role' + path + name &&
      (!outputs[key] || role.Arn === out[outputs[key]]) && boundary?.startsWith('arn:aws:iam::' + account + ':policy/') &&
      validTags(tags, key === 'WorkerRole' ? workerSource : release) &&
      tags['perottino:assessment'] === scope && tags.Name?.endsWith('-' + purpose) &&
      (!readable || tags.Name === readable + '-' + purpose) &&
      (!tags['aws:cloudformation:stack-id'] || tags['aws:cloudformation:stack-id'] === id),
      key + ' identity, release, boundary or scope mismatch.');
    roles[key] = { arn: role.Arn, id: role.RoleId, boundary, tags };
    snapshots[key]=await policySnapshot(call,version,role,key,issues);
  }
  check(!snapshots.ManagerRole.attached?.length,'Employee API has obsolete managed policy attachments.');
  check(new Set(Object.values(roles).map(r => r.id)).size === Object.keys(roles).length, 'Unexpected role overlap.');
  const rows=inventory.StackResourceSummaries.filter(r=>r.LogicalResourceId==='WorkerTask');
  const arn=rows[0]?.PhysicalResourceId;
  check(rows.length===1 && rows[0].ResourceType==='AWS::ECS::TaskDefinition' &&
    new RegExp('^arn:aws:ecs:'+region+':'+account+':task-definition/[a-zA-Z0-9_-]+:[1-9]\\d*$').test(arn),
    'Missing worker revision.');
  const {taskDefinition:task}=await call('ecs','describe-task-definition',{ taskDefinition:arn });
  const resident=task?.containerDefinitions?.[0];
  const image=new RegExp('^'+account+'\\.dkr\\.ecr\\.'+region+'\\.amazonaws\\.com/[a-z0-9._/-]+@sha256:([a-f0-9]{64})$')
    .exec(resident?.image)?.[1];
  check(task?.taskDefinitionArn===arn && task.status==='ACTIVE' && task.taskRoleArn===roles.WorkerRole.arn &&
    task.executionRoleArn===roles.ExecutionRole.arn && task.containerDefinitions.length===1 &&
    resident.name==='worker' && image,'Worker revision or task role mismatch.');
  const env=Object.fromEntries(resident.environment.map(({name,value})=>[name,value]));
  check(Object.keys(env).length===resident.environment.length && env.PEROTTINO_SCOPE===scope &&
    env.PEROTTINO_PROJECT_AWS_SCOPE===scope && env.PEROTTINO_PROJECT_AWS_PREFIX===prefix &&
    env.PEROTTINO_RELEASE===release && env.PEROTTINO_PROJECT_RUNTIME_ROLE_ARN===roles.ProjectRuntimeRole.arn,
    'Worker configuration mismatch.');
  for (const [name,[,service]] of Object.entries(applications)) {
    check(env['PEROTTINO_PROJECT_'+service+'_ROLE_ARN']===roles[name]?.arn, 'Application role binding mismatch.');
  }
  const appPolicy=env.PEROTTINO_PROJECT_ROLE_POLICY_ARN;
  check(env.PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN===roles.ManagerRole.boundary &&
    new RegExp('^arn:aws:iam::'+account+':policy/factory/'+scope+'/[a-z0-9-]+-application-runtime-[a-f0-9]{16}$').test(appPolicy),
    'Worker application role policy or boundary mismatch.');
  const installedZone=env.PEROTTINO_PROJECT_ZONE_ID;
  if (zoneId && installedZone) check(zoneId===installedZone,'Unexpected worker application zone.');
  else issues.push(unverified('WorkerRole','application zone discovery','MissingZone','route53:ListResourceRecordSets','worker'));
  const dns={domain:env.PEROTTINO_PROJECT_DOMAIN,recordPrefix:env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX};
  if (zoneId && installedZone && dns.recordPrefix) {
    const namespace = hash(JSON.stringify([account,region,scope,zoneId,dns.domain])).slice(0,12);
    try { dns.createOnly=JSON.parse(env.PEROTTINO_PROJECT_DNS_CREATE_ONLY); }
    catch { throw new CheckError('Missing DNS creation grants.'); }
    check(dns.recordPrefix==='app-'+namespace+'-' && Array.isArray(dns.createOnly) &&
      new Set(dns.createOnly).size===dns.createOnly.length &&
      dns.createOnly.every(label=>typeof label==='string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) &&
        !label.startsWith(dns.recordPrefix) && label.length+dns.domain?.length<=252) &&
      /^apps\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(dns.domain) &&
      dns.domain.length+dns.recordPrefix.length<=251,'Unexpected application DNS record namespace.');
  } else {
    for (const phase of Object.keys(recordChanges))
      issues.push(unverified('WorkerRole','application record '+phase,zoneId && installedZone?'MissingNativeRecords':'MissingZone',
        'route53:ChangeResourceRecordSets','worker'));
  }
  const worker={taskArnHash:hash(arn),imageDigest:image,zoneIdHash:zoneId && installedZone?hash(zoneId):null};
  return { id, prefix, platform, roles, worker, appPolicy, dns, snapshots, issues, updated: current.LastUpdatedTime ?? current.CreationTime };
}

// Keep the expectations independent of the policy generator. A defect in a
// synthesized grant must not change what this check expects from the release.
function scenarios({ account, region, scope, zoneId, subnetIds }, { prefix, platform, roles, appPolicy, dns, worker:revision }) {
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
  const stack = arn('cloudformation', 'stack/' + name + '/11111111-1111-4111-8111-111111111111');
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
  worker('stack discovery', 'cloudformation:ListStacks', '*');
  worker('stack inspection', 'cloudformation:DescribeStacks cloudformation:DescribeStackEvents', stack);
  worker('stack creation', 'cloudformation:CreateStack', stack, create);
  worker('stack update', 'cloudformation:UpdateStack', stack, {...owned,...create});
  worker('stack recovery', 'cloudformation:RollbackStack cloudformation:ContinueUpdateRollback', stack, owned);
  worker('stack removal', 'cloudformation:DeleteStack', stack, owned);
  worker('unrelated stack', 'cloudformation:UpdateStack', stack.replace('/'+name+'/', '/'+foreign+'/'), {...owned,...create}, 'deny');
  worker('protected fixture', 'dynamodb:PutItem', arn('dynamodb','table/' + foreign), {}, 'deny');
  worker('function discovery','lambda:GetFunctionConfiguration lambda:GetFunctionUrlConfig',fn);
  worker('table discovery','dynamodb:DescribeTable',table);
  worker('log discovery','logs:DescribeLogStreams',log);
  worker('task inspection', 'ecs:DescribeTaskDefinition', '*');
  worker('task discovery', 'ecs:ListTaskDefinitions ecs:ListTaskDefinitionFamilies', '*');
  worker('cluster listing', 'ecs:ListClusters', '*');
  worker('cluster discovery', 'ecs:DescribeClusters', task['ecs:cluster']);
  worker('repository discovery', 'ecr:DescribeRepositories', repository);
  worker('secret discovery', 'secretsmanager:DescribeSecret',
    arn('secretsmanager', 'secret:/factory/' + scope + '/projects/test-ABCDEF'));
  worker('secret metadata discovery', 'secretsmanager:ListSecrets', '*');
  worker('user pool domain discovery', 'cognito-idp:DescribeUserPoolDomain', '*');
  if (revision.zoneIdHash) {
    const zone='arn:aws:route53:::hostedzone/'+zoneId;
    worker('application zone discovery','route53:ListResourceRecordSets',zone);
    if (dns.recordPrefix) {
      const record=dns.recordPrefix+'x.'+dns.domain;
      const dnsCase=(label,names,action,type,expect)=>worker(label,'route53:ChangeResourceRecordSets',zone,{
        'route53:ChangeResourceRecordSetsNormalizedRecordNames':names,
        'route53:ChangeResourceRecordSetsRecordTypes':[type], 'route53:ChangeResourceRecordSetsActions':[action],
      },expect);
      for (const [phase,action] of Object.entries(recordChanges))
        dnsCase('application record '+phase,[record],action,'TXT','allow');
      for (const [index,label] of dns.createOnly.entries()) {
        for (const [phase,action] of Object.entries(recordChanges))
          dnsCase('reserved alias '+(index+1)+' '+phase,[label+'.'+dns.domain],action,'CNAME',phase==='create'?'allow':'deny');
      }
      worker('application record propagation','route53:GetChange','arn:aws:route53:::change/C0123456789');
      dnsCase('unrelated child record',['unrelated.'+dns.domain],'DELETE','TXT','deny');
      dnsCase('mixed record batch',[record,'unrelated.'+dns.domain],'UPSERT','TXT','deny');
      dnsCase('certificate validation',['_validation.'+dns.domain],'UPSERT','CNAME','deny');
      dnsCase('nested child record',[dns.recordPrefix+'x.test.'+dns.domain],'CREATE','TXT','deny');
      dnsCase('child delegation',[record],'CREATE','NS','deny');
    }
  }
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
  for (const [key,[purpose,,serviceName]] of Object.entries(applications)) {
    if (!roles[key]) continue;
    const role=roles[key].arn;
    worker('pass '+purpose,'iam:PassRole',role,{'iam:PassedToService':serviceName+'.amazonaws.com'});
    worker('wrong service for '+purpose,'iam:PassRole',role,{'iam:PassedToService':'lambda.amazonaws.com'},'deny');
  }
  worker('platform role','iam:PassRole',roles.WorkerRole.arn,pass,'deny');
  worker('queue', 'sqs:CreateQueue sqs:TagQueue', queue, create);
  worker('queue validation', 'sqs:ListQueueTags sqs:SendMessage', queue, owned);
  worker('queue retirement', 'sqs:DeleteQueue', queue, owned);
  worker('queue event delivery', 'dynamodb:GetItem', table, owned);
  worker('cluster', 'ecs:CreateCluster', arn('ecs', 'cluster/' + name), create);
  worker('cluster tags','ecs:TagResource',task['ecs:cluster'],{...create,'ecs:CreateAction':'CreateCluster'});
  const boundary={'iam:PermissionsBoundary':roles.ManagerRole.boundary};
  const attach={...owned,...boundary,'iam:PolicyARN':appPolicy};
  worker('application role creation','iam:CreateRole',appRole,{...create,...boundary});
  worker('application role tags','iam:TagRole',appRole,create);
  worker('application role attachment','iam:AttachRolePolicy iam:DetachRolePolicy',appRole,attach);
  worker('application role retirement','iam:DeleteRole',appRole,{...owned,...boundary});
  worker('platform role creation','iam:CreateRole',roles.WorkerRole.arn,{...create,...boundary},'deny');
  worker('foreign application policy','iam:AttachRolePolicy',appRole,{...attach,'iam:PolicyARN':roles.ManagerRole.boundary},'deny');
  worker('task execution role','iam:PassRole',appRole,pass);
  worker('registration', 'ecs:RegisterTaskDefinition', def, { ...create, 'ecs:compute-compatibility': ['FARGATE'], 'ecs:privileged': false });
  worker('registration tags', 'ecs:TagResource', def, { 'ecs:CreateAction': 'RegisterTaskDefinition' });
  // Context is illustrative. Live checks must also validate every attachment.
  const placement = { ...task, 'ecs:subnet':subnetIds ?? ['subnet-11111111111111111'] };
  worker('direct service', 'ecs:CreateService', service, { ...create, ...placement });
  worker('direct service tags','ecs:TagResource',service,{ ...create, 'ecs:CreateAction':'CreateService' });
  worker('direct service update','ecs:UpdateService',service,{...owned,...placement});
  worker('service inspection','ecs:DescribeServices',service,{'ecs:cluster':task['ecs:cluster']});
  worker('task status','ecs:DescribeTasks',arn('ecs','task/'+name+'/'+'1'.repeat(32)),{...owned,'ecs:cluster':task['ecs:cluster']});
  worker('task tags','ecs:ListTagsForResource',def,owned);
  worker('service inventory','ecs:ListServices','*',{'ecs:cluster':task['ecs:cluster']});
  worker('task inventory','ecs:ListTasks',arn('ecs','container-instance/'+name+'/'+'1'.repeat(32)),{'ecs:cluster':task['ecs:cluster']});
  worker('direct standalone task','ecs:RunTask',def,{...owned,...create,'ecs:cluster':task['ecs:cluster']});
  worker('standalone task tags','ecs:TagResource',arn('ecs','task/'+name+'/'+'1'.repeat(32)),
    {...create,'ecs:CreateAction':'RunTask'});
  worker('foreign cluster','ecs:CreateService',arn('ecs','service/'+foreign+'/'+name),{...create,...placement,
    'ecs:cluster':arn('ecs','cluster/'+foreign)},'deny');
  worker('foreign service revision','ecs:UpdateService',service,{...owned,...placement,
    'ecs:task-definition':def.replace(name,foreign)},'deny');
  worker('foreign standalone revision','ecs:RunTask',def.replace(name,foreign),{...owned,...create,
    'ecs:cluster':task['ecs:cluster']},'deny');
  worker('service retirement','ecs:DeleteService',service,{...owned,'ecs:cluster':task['ecs:cluster']});
  worker('revision deletion','ecs:DeleteTaskDefinitions',def,owned);
  worker('foreign revision deletion','ecs:DeleteTaskDefinitions',def.replace(name,foreign),owned,'deny');
  worker('cluster retirement','ecs:DeleteCluster',task['ecs:cluster'],owned);
  // A revision ARN is invalid simulator evidence for deregistration. AWS
  // evaluates the action on *, including in the shared permissions boundary.
  for (const caller of [worker,api,runtime]) caller('direct revision retirement','ecs:DeregisterTaskDefinition','*',{},'deny');
  const mapContext = { ...request(integration), ...destination };
  // Source queue ownership needs a separate live check, because this IAM
  // condition only identifies the function.
  worker('direct mapping discovery', 'lambda:ListEventSourceMappings', '*');
  worker('direct mapping', 'lambda:CreateEventSourceMapping', '*', mapContext);
  worker('direct mapping tags', 'lambda:TagResource', mapping, request(integration));
  worker('owned mapping tags', 'lambda:TagResource', mapping, { ...request(integration), ...keys('Resource',integration) });
  worker('direct mapping ownership', 'lambda:ListTags', mapping, keys('Resource',integration));
  worker('direct mapping inspection', 'lambda:GetEventSourceMapping', mapping, { ...keys('Resource',integration), ...destination });
  worker('direct mapping update', 'lambda:UpdateEventSourceMapping', mapping, { ...keys('Resource',integration), ...destination });
  worker('direct mapping retirement', 'lambda:DeleteEventSourceMapping', mapping, { ...keys('Resource',integration), ...destination });
  worker('foreign mapping target','lambda:CreateEventSourceMapping','*',{...mapContext,'lambda:FunctionArn':other},'deny');
  worker('claim unrelated untagged mapping', 'lambda:TagResource',
    arn('lambda','event-source-mapping:22222222-2222-4222-8222-222222222222'),request(integration),'deny');
  // Employee API checks are negative only. The API may start employees but it
  // cannot act as a second project infrastructure principal.
  api('application role creation','iam:CreateRole',appRole,{...create,...boundary},'deny');
  api('application role attachment','iam:AttachRolePolicy',appRole,attach,'deny');
  api('application role passing','iam:PassRole',appRole,pass,'deny');
  api('service creation','ecs:CreateService',service,{...create,...placement},'deny');
  api('service update','ecs:UpdateService',service,{...owned,...placement},'deny');
  api('workload task launch','ecs:RunTask',def,{...owned,...create,'ecs:cluster':task['ecs:cluster']},'deny');
  api('queue mapping','lambda:CreateEventSourceMapping','*',mapContext,'deny');
  api('queue mapping tags','lambda:TagResource',mapping,request(integration),'deny');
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
    return { role:test.role, path:paths[test.role], check:test.label, action, expect:test.expect, decision, outcome,
      boundary: typeof boundary === 'boolean' ? boundary : 'unreported', ...(missing.length && { missing }),
      ...(reply.unavailable && { unavailable: reply.unavailable }) };
  });
}

export async function smoke(options, aws = cli) {
  const { account, region, scope, stack, release, workerSource = release, zoneId } = options;
  check(zoneId === undefined || /^Z[A-Z0-9]{5,32}$/.test(zoneId), 'Use the application hosted zone ID.');
  check(options.subnetIds===undefined || (Array.isArray(options.subnetIds) && options.subnetIds.length>0 &&
    options.subnetIds.length<=16 && new Set(options.subnetIds).size===options.subnetIds.length &&
    options.subnetIds.every(id=>/^subnet-(?:[a-f0-9]{8}|[a-f0-9]{17})$/.test(id))),'Use valid project subnet IDs.');
  check(/^\d{12}$/.test(account) && /^(us|eu|ap|sa|ca|me|af|il|mx)-[a-z]+-\d+$/.test(region) &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-z][a-z0-9-]{0,31}$/.test(scope) &&
    /^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(stack ?? '') && /^[a-f0-9]{40}$/.test(release) &&
    /^[a-f0-9]{40}$/.test(workerSource),
    'Specify the account, commercial region, scope, hosted stack name and full source SHAs.');
  for (const key of ['boundaryArn','workerBoundaryArn','runtimeBoundaryArn','apiBoundaryArn']) {
    const arn=options[key];
    check(arn===undefined || new RegExp('^arn:aws:iam::'+account+':policy/[a-zA-Z0-9+=,.@_/-]+$').test(arn),
      'Use expected permissions boundary ARNs from the target account.');
  }
  check(options.expectedEvidenceDigest===undefined || /^[a-f0-9]{64}$/.test(options.expectedEvidenceDigest),
    'Use an exact SHA-256 evidence digest.');
  const call = (service, operation, input = {}) => aws(service, operation, input, region);
  const before = await binding(options, call);
  // Confirmed absences are valid observations for a diagnostic live check.
  // Unreadable inventory and missing operator inputs can never bind a proof.
  const missingInputs=before.issues.some(r=>!['MissingNativeRecords','MissingApplicationRole'].includes(r.unavailable));
  const evidenceDigest=missingInputs ? null : digest({release,workerSource,binding:before,
    subnetIds:options.subnetIds?.toSorted()});
  check(!options.expectedEvidenceDigest || evidenceDigest===options.expectedEvidenceDigest,
    'Deployed IAM evidence differs from the expected digest or is incomplete.');
  const results = [...before.issues];
  for (const test of scenarios(options, before)) {
    const role = before.roles[test.role];
    // IAM does not infer principal tags from the simulated role. The shared
    // boundary compares its scope with the project ID and environment.
    const principal = Object.fromEntries(Object.entries(role.tags)
      .filter(([k,v]) => v && !k.toLowerCase().startsWith('aws:'))
      .map(([k,v]) => ['aws:PrincipalTag/' + k,v]));
    // Route 53 and IAM use global endpoints in the commercial partition.
    const globalEndpoint=test.actions.every(a=>a.startsWith('route53:') || (a.startsWith('iam:') && a!=='iam:PassRole'));
    const context = { ...principal, 'aws:RequestedRegion': globalEndpoint ? 'us-east-1':region, 'aws:PrincipalArn': role.arn,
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
      if (!['InvalidInput','InvalidInputException','PolicyEvaluationError','PolicyEvaluationException',
        'AccessDenied','AccessDeniedException','UnauthorizedOperation'].includes(error.code)) throw error;
      response = { unavailable: error.code };
    }
    results.push(...assessment(test, response));
  }
  check(isDeepStrictEqual(before, await binding(options, call)), 'Stack or role identity changed during simulation. Discard the results.');
  // Protecting global deregistration is a necessary negative case. It never
  // proves that the employee can retire its own revision directly.
  results.push(unverified('WorkerRole','owned revision retirement','NoResourceScope','ecs:DeregisterTaskDefinition','worker'));
  const counts = Object.fromEntries(['pass','mismatch','incomplete'].map(key => [key,results.filter(r=>r.outcome===key).length]));
  return { kind:'iam-simulation',release, workerSource, evidenceDigest, roles:before.snapshots,
    worker:before.worker, ...counts, results };
}

if (import.meta.main) {
  try {
    const options = Object.fromEntries(['account','region','scope','stack','release','worker-source','zone-id',
      'boundary-arn','worker-boundary-arn','api-boundary-arn','runtime-boundary-arn','expected-evidence-digest']
      .map(k=>[k,{type:'string'}]));
    options['subnet-ids']={type:'string',multiple:true};
    const target = Object.fromEntries(Object.entries(parseArgs({ options }).values)
      .map(([key,value])=>[key.replace(/-([a-z])/g,(_,letter)=>letter.toUpperCase()),value]));
    const report = await smoke(target);
    console.log(JSON.stringify(report));
    process.exitCode = report.mismatch ? 1 : report.incomplete ? 2 : 0;
  } catch (error) {
    console.error(error instanceof CheckError ? error.message : 'Invalid arguments or unexpected AWS response.');
    process.exitCode = error.code ? 2 : 1;
  }
}
