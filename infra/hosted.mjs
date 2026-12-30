import { checkoutTemplate, tokenTemplate } from '../src/credential-templates.mjs';
import { existingGuards } from './employee-protection.mjs';
import { bedrockAccess } from './bedrock.mjs';
import { projectBalancerPrefix } from '../src/project-balancer-prefix.mjs';
import { App, CfnOutput, CfnResource, LegacyStackSynthesizer, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { projectDatabasePrefix } from './project-data.mjs';
import { applicationRoleAccess, applicationRoles, roleServices } from './project-roles.mjs';
import { productEnvironment } from './project-auth.mjs';
import { projectDnsAccess } from './project-dns.mjs';
import { projectDeploymentAccess, projectManagedPolicies, applicationRolePolicy } from './project-permissions.mjs';
import { bucketName, infrastructureNames, lambdaPurposes } from './naming.mjs';
import { resourceTags } from './foundation.mjs';
import { isValidEmployeeLimit, maxCompanyEmployees } from '../src/headcount.mjs';

import {rateCardFor} from '../src/model-rates.mjs';
const functions = {
  WebFn: ['owner-console', 'Serve the owner chat console and authenticate portal requests.'],
  OwnerFn: ['owner-api', 'Handle authenticated owner commands for company operations.'],
  ManagerFn: ['employee-api', 'Handle authenticated employee commands and tool requests.'],
  FactoryFn: ['agent-factory', 'Manage the employee lifecycle and reconcile resident Fargate tasks.'],
  GitFn: ['github-review', 'Publish independent GitHub reviews and verify project handoffs and merges.'],
};
const components = {
  Hosted: 'company-runtime', State: 'company-state', CorporateFiles: 'company-files', Logs: 'company-activity',
  EmployeeCheckout: 'employee-checkout',
  WorkerSecurityGroup: 'employee-network', Cluster: 'employees', WorkerTask: 'employee-worker',
  ExecutionRole: 'employee-task-launch', WorkerRole: 'employee-runtime', WebRole: 'owner-console',
  FactoryRole: 'company-operations', OwnerRole: 'owner-api', ManagerRole: 'employee-api',
  GitRole: 'github-review', ProjectRuntimeRole: 'project-runtime',
  ...Object.fromEntries(Object.entries(applicationRoles).map(([id, { purpose }]) => [id, purpose])),
  StoppedWork: 'employee-task-stopped', RepairRule: 'employee-reconciliation', HttpApi: 'owner-portal',
  Stage: 'owner-portal-stage', Domain: 'owner-portal-domain',
  ResidentFailureAlarm: 'employee-failures',
  ...Object.fromEntries(Object.entries(functions).map(([id, [purpose]]) => [id, purpose])),
};
// Older release inventories can carry per-resource attribution for these retired logical IDs.
const retiredIds = new Set(['DeliveryExecutor', 'DeliveryReader', 'DeliveryExecutorRole', 'DeliveryReaderRole', 'DeliveryApi', 'DeliveryStage']);

const workerSizes = { small: ['256', '1024'], medium: ['512', '1024'], large: ['1024', '2048'] };

function requireField(condition, key) {
  if (!condition) throw new Error('Invalid hosted configuration: ' + key);
}

function validate(c) {
  const { account, region, ownerSecretArn } = c;
  requireField(c.bootstrapCeo===undefined || typeof c.bootstrapCeo==='boolean', 'boolean bootstrapCeo');
  requireField(c.employeeRuntime === undefined || ['legacy', 'codex'].includes(c.employeeRuntime), 'employeeRuntime (legacy, codex)');
  const employeeLimit = c.employeeLimit ?? maxCompanyEmployees;
  requireField(isValidEmployeeLimit(employeeLimit), `employeeLimit (1 to ${maxCompanyEmployees})`);
  requireField(Object.hasOwn(workerSizes, c.workerSize ?? 'small'), 'workerSize (small, medium, large)');
  requireField(typeof account === 'string' && /^\d{12}$/.test(account), 'account');
  requireField(/^(us|eu|ap|sa|ca|me|af|il|mx)-[a-z]+-\d+$/.test(region), 'commercial AWS region');
  requireField(/^vpc-(?:[a-f0-9]{8}|[a-f0-9]{17})$/.test(c.vpcId), 'vpcId');
  const subnets = c.publicSubnetIds;
  requireField(Array.isArray(subnets) && subnets.length > 0 && subnets.length <= 16
    && new Set(subnets).size === subnets.length && subnets.every(id => /^subnet-(?:[a-f0-9]{8}|[a-f0-9]{17})$/.test(id)),
  'distinct publicSubnetIds in the selected VPC');
  const source = account + '.dkr.ecr.' + region + '.amazonaws.com/';
  const repos = [c.workerImage, c.lambdaImage].map(uri => {
    requireField(typeof uri === 'string' && uri.startsWith(source), 'destination ECR account and region');
    const match = /^([a-z0-9]+(?:[._/-][a-z0-9]+)*)@sha256:[0-9a-f]{64}$/.exec(uri.slice(source.length));
    requireField(match, 'image digest and repository');
    return match[1];
  });
  requireField(repos[0] === repos[1] && c.workerImage !== c.lambdaImage, 'separate worker and Lambda digests in one ECR repository');
  requireField(new RegExp('^arn:aws:secretsmanager:' + region + ':' + account + ':secret:[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$').test(ownerSecretArn)
    && !/:secret:\/?[a-z][a-z0-9-]*\/github\/(?:pat|reviewer)-[A-Za-z0-9]{6}$/.test(ownerSecretArn), 'full owner verifier ARN, distinct from the Git secret');
  requireField(new RegExp('^arn:aws:iam::' + account + ':policy/[A-Za-z0-9/+=,.@_-]+$').test(c.permissionsBoundaryArn), 'permissionsBoundaryArn');
  const bedrock = bedrockAccess(c);
  if(c.mailDomain!==undefined)requireField(typeof c.mailDomain==='string' && /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(c.mailDomain),'mailDomain');
  if(c.mailOutbound)requireField(c.mailOutbound===true && !!c.mailDomain,'mail domain required for external sending');
  const browserProfiles=c.browserProfiles ?? [];
  requireField(Array.isArray(browserProfiles) && browserProfiles.length<=24 &&
    browserProfiles.every(p=>typeof p.id==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(p.id) && Array.isArray(p.origins) &&
      p.origins.length>0 && p.origins.length<=12 && p.origins.every(raw=>{try{const u=new URL(raw);return u.origin===raw && u.protocol==='https:';}catch{return false;}})),'browserProfiles');
  if (c.customDomain !== undefined) {
    const { hostname, certificateArn, hostedZoneId } = c.customDomain;
    requireField(typeof hostname === 'string' && hostname.length <= 253
      && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(hostname), 'customDomain.hostname');
    requireField(new RegExp('^arn:aws:acm:' + region + ':' + account + ':certificate/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$').test(certificateArn), 'same-region certificateArn');
    if (hostedZoneId !== undefined) requireField(/^Z[A-Z0-9]+$/.test(hostedZoneId), 'hostedZoneId');
  }
  return { repo: 'arn:aws:ecr:' + region + ':' + account + ':repository/' + repos[0], bedrock };
}

// Role ARNs only resolve when CloudFormation deploys the stack. Generate the
// same exclusions for synthesis and for independent review of the staged JSON.
export function workerInlineGuards(options, roleArn = id=>({'Fn::GetAtt':[id,'Arn']})) {
  const names = infrastructureNames(options.scope,options);
  const projects = projectDeploymentAccess(options);
  const dns = projectDnsAccess({...options,...projects});
  const roles = Object.entries(applicationRoles).map(([id,{service}])=>({
    id, principal:roleServices[service].principal, arn:roleArn(id),
  }));
  const fn = 'arn:aws:lambda:' + options.region + ':' + options.account + ':function:';
  const manager = fn + names.lambda('employee-api');
  const endpoints = [manager];
  if (dns.env.PEROTTINO_PROJECT_HTTPS_PUBLISHER_ARN) endpoints.push(dns.env.PEROTTINO_PROJECT_HTTPS_PUBLISHER_ARN);
  const platform = lambdaPurposes.map(purpose=>fn + names.lambda(purpose));
  return [
    ...projects.workerStatements(roleArn('ProjectRuntimeRole'),roles),
    // Employees can invoke their own functions and call the employee API.
    // A platform function name never authorizes its aliases or revisions.
    {Effect:'Deny',Action:'lambda:InvokeFunction',NotResource:[fn+projects.prefix+'*',...endpoints]},
    {Effect:'Deny',NotAction:'lambda:InvokeFunction',Resource:endpoints},
    {Effect:'Deny',Action:'*',Resource:[
      ...platform.filter(arn=>!endpoints.includes(arn)),
      ...new Set([...platform,...endpoints].map(arn=>arn+':*')),
    ]},
  ];
}

// The operator installs this ceiling outside the provisioner's editable
// namespace. An offline bootstrap can still synthesize before that step.
export function assertWorkerBoundary(options,boundary) {
  const names=infrastructureNames(options.scope,options);
  const prefix='arn:aws:iam::'+options.account+':policy/factory-boundaries/'+options.scope+'/'+
    names.label('employee-boundary')+'-';
  requireField(typeof boundary==='string' && boundary.startsWith(prefix) &&
    /^[a-f0-9]{16}$/.test(boundary.slice(prefix.length)) &&
    boundary!==options.permissionsBoundaryArn,'workerPermissionsBoundaryArn');
}

export function synthHosted(config, provenance, outdir) {
  const { repo, bedrock } = validate(config);
  const modelIds=bedrock.env.PEROTTINO_BEDROCK_MODELS.split(',');
  const rates=rateCardFor(modelIds,config.modelRates,config.bedrockCatalog);
  for(const id of modelIds)if(!Object.hasOwn(rates.profiles,id))
    console.warn('Unpriced model '+id+'. Cost totals will be partial. Set modelRates before enabling the profile.');
  const overrides = Object.fromEntries(Object.entries(provenance.overrides ?? {}).filter(([id]) => !retiredIds.has(id)));
  const tags = resourceTags({ ...provenance, overrides }, Object.keys(components));
  const scope = tags.Hosted['factory:s'];
  const names = infrastructureNames(scope, config);
  if (config.workerPermissionsBoundaryArn !== undefined)
    assertWorkerBoundary({...config,scope},config.workerPermissionsBoundaryArn);
  const existing = config.existingDeployment ?? false;
  requireField(typeof existing === 'boolean', 'boolean existingDeployment');
  const legacyPrefix = 'factory-' + scope + '-r-';
  for (const [id, values] of Object.entries(tags)) {
    values['perottino:assessment'] = scope;
    values.Name = names.label(components[id]);
  }
  const sampleRate = config.traceSampleRate ?? 1;
  requireField(Number.isFinite(sampleRate) && sampleRate >= 0 && sampleRate <= 1, 'traceSampleRate between 0 and 1');
  const telemetryEnv = { PEROTTINO_FOUNDATIONS: '1', PEROTTINO_TELEMETRY: 'aws', PEROTTINO_SCOPE: scope,
    PEROTTINO_RELEASE: tags.Hosted['factory:last-source-commit'], PEROTTINO_TRACE_SAMPLE_RATE: String(sampleRate) };
  const { account, region } = config;
  const app = new App({ outdir, autoSynth: false, analyticsReporting: false, treeMetadata: false });
  const stack = new Stack(app, 'Hosted', { stackName: existing ? legacyPrefix + 'events' : names.name(components.Hosted), env: { account, region }, terminationProtection: true,
    synthesizer: new LegacyStackSynthesizer(), description: 'HTTPS owner console, bounded recruiting and resident employee tasks' });
  for (const [key, value] of Object.entries(tags.Hosted)) stack.tags.setTag(key, value);
  function resource(id, type, properties, tagMap = false) {
    if (tags[id]) properties.Tags = tagMap ? tags[id] : Object.entries(tags[id]).map(([Key, Value]) => ({ Key, Value }));
    return new CfnResource(stack, id, { type: type.startsWith('Custom::') ? type : 'AWS::' + type, properties });
  }
  const arn = item => item.getAtt('Arn').toString();
  const retain = item => { item.applyRemovalPolicy(RemovalPolicy.RETAIN); return item; };
  const allow = (Action, Resource) => ({ Effect: 'Allow', Action, Resource });
  const scopeTags = purpose => ({ StringEquals: { 'aws:ResourceTag/factory:s': scope, 'aws:ResourceTag/perottino:purpose': purpose } });
  const state = retain(resource('State', 'DynamoDB::Table', {
    ...(!existing && { TableName: names.label(components.State) }),
    BillingMode: 'PAY_PER_REQUEST', DeletionProtectionEnabled: true, PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    AttributeDefinitions: ['pk', 'sk'].map(AttributeName => ({ AttributeName, AttributeType: 'S' })),
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
  }));
  const files = retain(resource('CorporateFiles','S3::Bucket',{
    ...(!existing && { BucketName: bucketName(stack, names, components.CorporateFiles) }),
    BucketEncryption:{ServerSideEncryptionConfiguration:[{ServerSideEncryptionByDefault:{SSEAlgorithm:'AES256'}}]},
    OwnershipControls:{Rules:[{ObjectOwnership:'BucketOwnerEnforced'}]},VersioningConfiguration:{Status:'Enabled'},
    PublicAccessBlockConfiguration:{BlockPublicAcls:true,IgnorePublicAcls:true,BlockPublicPolicy:true,RestrictPublicBuckets:true}
  }));
  resource('CorporateFilesTransport','S3::BucketPolicy',{Bucket:files.ref,PolicyDocument:{Version:'2012-10-17',Statement:[{
    Effect:'Deny',Principal:'*',Action:'s3:*',Resource:[arn(files),arn(files)+'/*'],Condition:{Bool:{'aws:SecureTransport':'false'}}
  }]}});
  const logGroupName = existing ? '/factory/' + scope + '/events' : '/' + names.label(components.Logs);
  const logs = retain(resource('Logs', 'Logs::LogGroup', { LogGroupName: logGroupName, RetentionInDays: 14 }));
  const sg = resource('WorkerSecurityGroup', 'EC2::SecurityGroup', { ...(!existing && { GroupName: names.label(components.WorkerSecurityGroup) }), GroupDescription: 'Outbound HTTPS from employee tasks',
    VpcId: config.vpcId, SecurityGroupEgress: [80, 443].map(port => ({ IpProtocol: 'tcp', FromPort: port, ToPort: port, CidrIp: '0.0.0.0/0' })) });
  const clusterName = existing ? legacyPrefix + 'employees' : names.name(components.Cluster);
  const cluster = resource('Cluster', 'ECS::Cluster', { ClusterName: clusterName });
  const api = resource('HttpApi', 'ApiGatewayV2::Api', { Name: names.label(components.HttpApi), Description: 'Owner console, chat and company operations.', ProtocolType: 'HTTP',
    DisableExecuteApiEndpoint: Boolean(config.customDomain) }, true);
  const publicOrigin = config.customDomain ? 'https://' + config.customDomain.hostname : api.getAtt('ApiEndpoint').toString();

  function role(id, service, statements, sourceArn, path = '/factory/' + scope + '/') {
    const trust = { Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { Service: service } };
    if (sourceArn) trust.Condition = { StringEquals: { 'aws:SourceAccount': account }, ArnLike: { 'aws:SourceArn': sourceArn } };
    // Factory role-name lookups run against its guarded namespace. On these installations
    // retain CloudFormation's unique physical names and expose the component in its Name tag.
    const roleName = names.role(components[id],region);
    if (!existing && !config.factoryScopedNames) requireField(roleName.length <= 64, 'IAM role name exceeds 64 characters; shorten resourceNamePrefix');
    return resource(id, 'IAM::Role', { ...(!existing && !config.factoryScopedNames && { RoleName: roleName }),
      Description: 'Runtime permissions for ' + names.label(components[id]), Path: path,
      PermissionsBoundary: id === 'WorkerRole' ? config.workerPermissionsBoundaryArn ?? config.permissionsBoundaryArn : config.permissionsBoundaryArn,
      AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [trust] }, Policies: [{ PolicyName: 'Workload',
        PolicyDocument: { Version: '2012-10-17', Statement: statements } }] });
  }
  const logWrite = allow(['logs:CreateLogStream', 'logs:PutLogEvents'], arn(logs));
  const read = ['dynamodb:GetItem', 'dynamodb:Query'];
  const write = [...read, 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:ConditionCheckItem'];
  const ecs = 'ecs-tasks.amazonaws.com', lambda = 'lambda.amazonaws.com';
  const ecsArn = 'arn:aws:ecs:' + region + ':' + account + ':';
  const browser = 'arn:aws:bedrock-agentcore:' + region + ':aws:browser/aws.browser.v1';
  const gitSecret = config.projectsGitSecretArn;
  const reviewerSecret = config.projectsGitReviewerSecretArn;
  const localSecretArn = new RegExp('^arn:aws:secretsmanager:'+region+':'+account+':secret:[A-Za-z0-9/_.+=@-]+-[A-Za-z0-9]{6}$');
  if (gitSecret) requireField(gitSecret !== config.ownerSecretArn && localSecretArn.test(gitSecret),'projectsGitSecretArn');
  if (reviewerSecret !== undefined) {
    requireField(gitSecret && typeof reviewerSecret === 'string' && localSecretArn.test(reviewerSecret) &&
      reviewerSecret !== gitSecret && reviewerSecret !== config.ownerSecretArn,'projectsGitReviewerSecretArn');
  }
  const projectsRepo=config.projectsRepository ?? 'The-CarL/perottino-co-projects';
  requireField(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(projectsRepo),'projectsRepository');
  const executionRole = role('ExecutionRole', ecs, [logWrite, allow('ecr:GetAuthorizationToken', '*'),
    ...(gitSecret ? [allow('secretsmanager:GetSecretValue',gitSecret)] : []),
    { ...allow(['ecr:BatchCheckLayerAvailability', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchGetImage'], repo),
      Condition: scopeTags('runtime-images') }], ecsArn + '*');
  // Build these two ARNs by the deterministic Lambda name to avoid an IAM/RunTask
  // reference cycle. Each caller may invoke only its own entry point.
  const functionArn = id => 'arn:aws:lambda:' + region + ':' + account + ':function:' + names.lambda(functions[id][0]);
  const scopedItems = (actions, keys) => ({ ...allow(actions, arn(state)), Condition: {
    'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': keys }, Null: { 'dynamodb:LeadingKeys': 'false' },
  } });
  // X-Ray's ingestion API authorizes only Resource '*'. No app role needs trace read or administration.
  const traceWrite = allow('xray:PutTraceSegments', '*');
  const projectOptions = {account, region, scope, permissionsBoundaryArn:config.permissionsBoundaryArn, resourceNamePrefix: config.resourceNamePrefix,
    protectedResourceArns:config.protectedResourceArns,
    factoryScopedNames: config.factoryScopedNames, projectDns: config.projectDns};
  const projects = projectDeploymentAccess(projectOptions);
  const dns = projectDnsAccess({...projectOptions, ...projects});
  if (dns.domain) requireField(config.factoryScopedNames && config.mailDomain && dns.domain === 'apps.'+config.mailDomain,
    'dedicated projectDns under the company domain in a factory installation');
  const products = productEnvironment(config, region, dns.domain);
  const appPolicy = applicationRolePolicy(projectOptions);
  // Creation date, commit and run attribution belong to the employee's deployment, not this platform release.
  const workloadTags = {
    ...Object.fromEntries(['managed-by', 'project-id', 'project-name', 'environment', 'owner', 'provenance-version']
      .map(key => ['factory:' + key, tags.Hosted['factory:' + key]])),
    'factory:source-repo': projectsRepo, 'factory:repo-name': projectsRepo.split('/')[1], ...projects.tags,
  };
  // Only a reference enters the worker and owner API. CloudFormation never
  // supplies a value and ordinary releases preserve any owner-managed version.
  Object.assign(tags.EmployeeCheckout, projects.tags, {'perottino:checkout':'shared'});
  const external = config.employeeCheckoutSecretArn;
  if (external !== undefined) {
    const prefix = 'arn:aws:secretsmanager:'+region+':'+account+':secret:'+projects.checkoutSecretName+'-';
    requireField(typeof external === 'string' && external.startsWith(prefix) && /^[a-zA-Z0-9]{6}$/.test(external.slice(prefix.length)) &&
      ![config.ownerSecretArn,gitSecret,reviewerSecret].includes(external),'employeeCheckoutSecretArn for this installation');
  }
  const checkoutArn = external ?? retain(resource('EmployeeCheckout','SecretsManager::Secret',{
    Name:projects.checkoutSecretName,
    // Provision once through deploy:credentials. Stack updates never assign SecretString.
    Description:[
      'Shared checkout. All employees can read this method. CFO approval is required by company policy.',
      'Copy ONE example into Secret value (Plaintext), then fill it there. Never put real values in this description.',
      'Provider token (preferred)',
      JSON.stringify(tokenTemplate),
      'Issuer-approved restricted card (MM, YYYY, two-letter country code)',
      JSON.stringify(checkoutTemplate),
      'Never store a CVV or PIN. Do not save a blank example.',
    ].join('\n'),
  })).ref;
  const guarded = grants => [...grants,...existingGuards(projectOptions,grants)];
  const projectRuntime = role('ProjectRuntimeRole', lambda, guarded(projects.runtimeStatements));
  const applications = applicationRoleAccess({...projectOptions, ...projects}).map(spec => {
    const { id, principal, statements, sourceArn, path } = spec;
    const value = arn(role(id, principal, guarded(statements), sourceArn, path));
    new CfnOutput(stack, id + 'Arn', { value });
    return { ...spec, arn:value };
  });
  const roleEnv = entries => Object.fromEntries(entries.map(entry => [entry.env,entry.arn]));
  const runtimeArn = arn(projectRuntime);
  const references = new Map([['ProjectRuntimeRole',runtimeArn],...applications.map(a=>[a.id,a.arn])]);
  const workerGuards = workerInlineGuards(projectOptions, id=>references.get(id));
  requireField(workerGuards.every(s=>s.Effect==='Deny'),'worker inline protections must contain only Deny');
  {
    // Count the rendered role ARNs, including the longest CloudFormation name.
    // Any separately installed inline policies also consume this quota.
    const paths = new Map([[runtimeArn, '/factory/' + scope + '/'], ...applications.map(a => [a.arn, a.path])]);
    const projected = JSON.stringify({ Version:'2012-10-17', Statement:workerGuards }, (_, value) =>
      paths.has(value) ? 'arn:aws:iam::' + account + ':role' + paths.get(value) + 'x'.repeat(64) : value);
    requireField(projected.length <= 10240, 'worker inline policy exceeds 10,240 characters');
  }
  const workerRole = role('WorkerRole', ecs, workerGuards, ecsArn + '*');
  if (config.protectedResourceArns?.length) workerRole.cfnOptions.metadata = { ProtectedResourceArns:config.protectedResourceArns };
  workerRole.addPropertyOverride('ManagedPolicyArns', projectManagedPolicies(projectOptions).map(p => p.arn));
  const [cpu, memory] = workerSizes[config.workerSize ?? 'small'];
  // Preserve the deployed task's environment order for static installs.
  const { PEROTTINO_BEDROCK_MODEL, ...modelSettings } = bedrock.env;
  const workerTask = retain(resource('WorkerTask', 'ECS::TaskDefinition', { Family: existing ? legacyPrefix + 'worker' : names.name(components.WorkerTask), NetworkMode: 'awsvpc',
    RequiresCompatibilities: ['FARGATE'], Cpu: cpu, Memory: memory, RuntimePlatform: { OperatingSystemFamily: 'LINUX', CpuArchitecture: 'X86_64' },
    TaskRoleArn: arn(workerRole), ExecutionRoleArn: arn(executionRole), ContainerDefinitions: [{
      Name: 'worker', Image: config.workerImage, User: '1000:1000', Command: ['node', 'src/resident.mjs'],
      ...(gitSecret && { Secrets: [{ Name: 'GH_TOKEN', ValueFrom: gitSecret }] }),
      Essential: true, StopTimeout: 30, LinuxParameters: { InitProcessEnabled: false, Capabilities: { Drop: ['ALL'] } },
      Environment: Object.entries({ NODE_ENV: 'production', ...telemetryEnv, PEROTTINO_SERVICE: 'resident', PEROTTINO_RESIDENT: '1', PEROTTINO_COMPANY_GATE: '1',
        PEROTTINO_FACTORY_MANAGER_ARN: functionArn('ManagerFn'), PEROTTINO_BEDROCK_MODEL,
        ...(config.employeeRuntime === 'codex' && { PEROTTINO_EMPLOYEE_RUNTIME: 'codex' }),
        PEROTTINO_WORKSPACE: '/work', PEROTTINO_PROJECTS_REPOSITORY: projectsRepo,
        PEROTTINO_PROJECT_AWS_PREFIX: projects.prefix, PEROTTINO_PROJECT_AWS_SCOPE: scope,
        PEROTTINO_PROJECT_ROLE_POLICY_ARN:appPolicy.arn, PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN:config.permissionsBoundaryArn,
        ...dns.env, ...products.env,
        PEROTTINO_PROJECT_BUCKET_PREFIX: projects.bucketPrefix,
        PEROTTINO_PROJECT_BALANCER_PREFIX: projectBalancerPrefix({...projectOptions, ...projects}),
        PEROTTINO_PROJECT_RDS_PREFIX: projectDatabasePrefix(scope),
        PEROTTINO_PROJECT_SECRET_PREFIX: '/factory/'+scope+'/projects/',
        PEROTTINO_PAYMENT_SECRET_ARN: checkoutArn,
        PEROTTINO_PROJECT_RUNTIME_ROLE_ARN: arn(projectRuntime), PEROTTINO_PROJECT_AWS_TAGS: JSON.stringify(workloadTags),
        ...roleEnv(applications),
        ...modelSettings, PEROTTINO_BROWSER_VIA_BROKER:'1' }).map(([Name, Value]) => ({ Name, Value })),
      LogConfiguration: { LogDriver: 'awslogs', Options: { 'awslogs-region': region, 'awslogs-group': logs.ref, 'awslogs-stream-prefix': 'employee' } },
    }] }));
  function fn(id, handler, functionRole, variables, timeout = 30) {
    const [purpose, Description] = functions[id];
    return resource(id, 'Lambda::Function', { FunctionName: names.lambda(purpose), Description, PackageType: 'Image', Architectures: ['x86_64'],
      Code: { ImageUri: config.lambdaImage }, ImageConfig: { Command: [handler] }, Role: arn(functionRole), Timeout: timeout,
      MemorySize: 512, LoggingConfig: { LogGroup: logs.ref, LogFormat: 'JSON' },
      Environment: { Variables: { NODE_ENV: 'production', ...telemetryEnv, PEROTTINO_SERVICE: id === 'WebFn' ? 'api' : 'factory', ...variables } } });
  }

  const webRole = role('WebRole', lambda, [logWrite, traceWrite, allow('lambda:InvokeFunction', functionArn('OwnerFn')),
    { ...allow('secretsmanager:GetSecretValue', config.ownerSecretArn), Condition: scopeTags('owner-verifier') }]);
  const web = fn('WebFn', 'src/cloud-api.handler', webRole, { PEROTTINO_RESIDENT: '1',
    PEROTTINO_OWNER_SECRET_ARN: config.ownerSecretArn, PUBLIC_ORIGIN: publicOrigin, PEROTTINO_FACTORY_OWNER_ARN: functionArn('OwnerFn') }, 28);

  const taskArnPattern = ecsArn + 'task/' + clusterName + '/*';
  const sameCluster = { ArnEquals: { 'ecs:cluster': arn(cluster) } };
  const gitRole = role('GitRole',lambda,[logWrite,
    ...(gitSecret ? [allow('secretsmanager:GetSecretValue',gitSecret)] : []),
    ...(reviewerSecret ? [allow('secretsmanager:GetSecretValue',reviewerSecret)] : []),
  ]);
  const gitWorker = fn('GitFn','src/project-git.handler',gitRole,{
    PEROTTINO_TELEMETRY:'logs',PEROTTINO_SERVICE:'git',
    PEROTTINO_PROJECTS_REPOSITORY:projectsRepo,
    ...(gitSecret && {PEROTTINO_PROJECTS_GIT_SECRET_ARN:gitSecret}),
    ...(reviewerSecret && {PEROTTINO_PROJECTS_GIT_REVIEWER_SECRET_ARN:reviewerSecret}),
  },55);
  const browserActions=['bedrock-agentcore:StartBrowserSession','bedrock-agentcore:StopBrowserSession',
    'bedrock-agentcore:GetBrowserSession','bedrock-agentcore:ConnectBrowserAutomationStream'];
  const paymentSecretArn='arn:aws:secretsmanager:'+region+':'+account+':secret:/factory/'+scope+'/payment-methods/';
  const paymentSecrets=[paymentSecretArn+'company/pm-*',paymentSecretArn+'p-*/pm-*'];
  const paymentSetupTags={StringEquals:{'aws:RequestTag/factory:s':scope,'aws:RequestTag/perottino:assessment':scope,'aws:RequestTag/perottino:purpose':'employee-payment-method'},
    'ForAllValues:StringEquals':{'aws:TagKeys':['factory:s','perottino:assessment','perottino:purpose','Name']}};
  // The report supplies its account and tag filters server-side. Tag status has no IAM resource type.
  // Cost Explorer also authorizes the API operation itself in its us-east-1 endpoint region.
  const costRead=allow('ce:GetCostAndUsage',[
    'arn:aws:billing::'+account+':billingview/primary',
    'arn:aws:ce:us-east-1:'+account+':/GetCostAndUsage',
  ]);
  const costTagStatus=allow('ce:ListCostAllocationTags','*');
  // Each entry point performs lifecycle work (hire, dismissal or recovery).
  // Only the two authenticated APIs have access to employee tools.
  const lifecycle = [
    logWrite, traceWrite,
    allow('s3:ListBucket',arn(files)),allow(['s3:GetObject','s3:PutObject'],[arn(files)+'/objects/*',arn(files)+'/company/*']),
    scopedItems(write, ['DIRECTORY', 'AGENT#*', 'FACTORY#*', 'V2#*']),
    { ...allow('ecs:RunTask', workerTask.ref), Condition: sameCluster },
    { ...allow('ecs:ListTasks', '*'), Condition: sameCluster },
    allow(['ecs:DescribeTasks', 'ecs:StopTask'], taskArnPattern),
    { ...allow('ecs:TagResource', taskArnPattern), Condition: { StringEquals: { 'ecs:CreateAction': 'RunTask' } } },
    { ...allow('iam:PassRole', [arn(workerRole), arn(executionRole)]), Condition: { StringEquals: { 'iam:PassedToService': ecs } } },
  ];
  const gate = (writable) => scopedItems(['dynamodb:GetItem','dynamodb:ConditionCheckItem',
    ...(writable ? ['dynamodb:PutItem'] : [])], ['COMPANY#GATE']);
  const factoryRole = role('FactoryRole', lambda, [...lifecycle,gate(true)]);
  const apiAccess = [
    ...lifecycle,costRead,costTagStatus,allow('lambda:InvokeFunction',arn(gitWorker)),
    allow('secretsmanager:DescribeSecret',paymentSecrets),
    allow(browserActions,browser),
    ...(config.browserProfiles?.length?[allow(['bedrock-agentcore:StartBrowserSession','bedrock-agentcore:SaveBrowserSessionProfile'],
      [browser,...config.browserProfiles.map(p=>'arn:aws:bedrock-agentcore:'+region+':'+account+':browser-profile/'+p.id)])]:[]),
  ];
  const ownerRole = role('OwnerRole',lambda,[
    ...apiAccess,gate(true),
    allow('secretsmanager:DescribeSecret',checkoutArn),
    {...allow(['secretsmanager:CreateSecret','secretsmanager:TagResource'],paymentSecrets),Condition:paymentSetupTags},
    ...(config.bedrockCatalog ? [{...allow(['bedrock:ListFoundationModels','bedrock:ListInferenceProfiles'],'*'),
      Condition:{StringEquals:{'aws:RequestedRegion':region}}}] : []),
  ]);
  // Company communication, storage and hiring stay on the employee API.
  // Project infrastructure is called from the worker using its task role.
  const managerRole = role('ManagerRole',lambda,[...apiAccess,gate(false)]);
  const employeeLimit = String(config.employeeLimit ?? maxCompanyEmployees);
  const groupId = sg.getAtt('GroupId').toString();
  const dashboardName = names.label(region + '-operations');
  const factoryConfig = { PEROTTINO_COST_ACCOUNT:account, PEROTTINO_PAYMENT_SLOT_LABEL:names.label('payment-method'), PEROTTINO_RESIDENT: '1', PEROTTINO_COMPANY_GATE: '1', PEROTTINO_STATE_TABLE: state.ref,
    PEROTTINO_PROJECTS_REPOSITORY:projectsRepo, PEROTTINO_FILES_BUCKET:files.ref, PEROTTINO_PROJECTS_GIT_ARN:arn(gitWorker),
    ...bedrock.env,
    ...(config.modelRates && {PEROTTINO_MODEL_RATES:JSON.stringify(config.modelRates)}),
    ...(config.browserProfiles?.length && {PEROTTINO_BROWSER_PROFILES:JSON.stringify(config.browserProfiles)}),
    ...(config.mailDomain && {PEROTTINO_MAIL_DOMAIN:config.mailDomain}),
    ...(config.mailOutbound===true && config.mailDomain && {PEROTTINO_MAIL_OUTBOUND:'1'}),
    PEROTTINO_COMPANY_LOG_GROUP: logs.ref, PEROTTINO_OPERATIONS_DASHBOARD: dashboardName,
    PEROTTINO_CLUSTER_ARN: arn(cluster), PEROTTINO_TASK_DEFINITION_ARN: workerTask.ref,
    PEROTTINO_PUBLIC_SUBNET_IDS: config.publicSubnetIds.join(','), PEROTTINO_SECURITY_GROUP_ID: groupId,
    PEROTTINO_EMPLOYEE_TASK_LABEL: names.label('employee'), PEROTTINO_EMPLOYEE_LIMIT: employeeLimit };
  const factory = fn('FactoryFn', 'src/factory.handler', factoryRole, factoryConfig, 240);
  const owner = fn('OwnerFn', 'src/factory.owner', ownerRole, {
    ...factoryConfig,
    PEROTTINO_PAYMENT_SECRET_ARN: checkoutArn,
    PEROTTINO_OWNER_RUNTIME:config.employeeRuntime ?? 'legacy',
    PEROTTINO_INTEGRATIONS:JSON.stringify({
      writer:Boolean(gitSecret),reviewer:reviewerSecret?'slot':false,
      deploy:Boolean(config.projectDns?.sites && Object.keys(config.projectDns.sites).length),
      mail:Boolean(config.mailDomain && config.mailOutbound),login:products.hasLogin,
    }),
  }, 60);
  const manager = fn('ManagerFn', 'src/factory.manager', managerRole, factoryConfig, 60);
  const retry = { MaximumEventAgeInSeconds: 600, MaximumRetryAttempts: 3 };
  const stopped = resource('StoppedWork', 'Events::Rule', { Name: names.label(components.StoppedWork), Description: 'Reconcile an employee when its Fargate task stops.', State: 'ENABLED',
    EventPattern: { source: ['aws.ecs'], 'detail-type': ['ECS Task State Change'], detail: {
      clusterArn: [arn(cluster)], lastStatus: ['STOPPED'], group: [{ prefix: 'employee-' }],
    } },
    // ECS events can carry launch overrides. Only these four binding/status fields
    // go to application code, so per-generation capabilities stay out of the event.
    Targets: [{ Id: 'Factory', Arn: arn(factory), RetryPolicy: retry, InputTransformer: {
      InputPathsMap: { cluster: '$.detail.clusterArn', task: '$.detail.taskArn', group: '$.detail.group' },
      InputTemplate: '{"source":"aws.ecs","detail":{"clusterArn":<cluster>,"taskArn":<task>,"group":<group>,"lastStatus":"STOPPED"}}',
    } }] });
  const repair = resource('RepairRule', 'Events::Rule', { Name: names.label(components.RepairRule), Description: 'Reconcile employee tasks every five minutes.', State: 'ENABLED', ScheduleExpression: 'rate(5 minutes)',
    Targets: [{ Id: 'Factory', Arn: arn(factory), RetryPolicy: retry }] });
  function invokePermission(id, rule) {
    return resource(id, 'Lambda::Permission', { FunctionName: arn(factory), Action: 'lambda:InvokeFunction',
      Principal: 'events.amazonaws.com', SourceArn: arn(rule), SourceAccount: account });
  }
  // During deletion, the callback quiesces the full company while IAM, both rules
  // and the task definition still exist. Late events must check the durable stop.
  const bootstrap = resource('ResidentCompany', 'Custom::ResidentCompany', {
    ServiceToken: arn(factory), ServiceTimeout: 300, EmployeeLimit: employeeLimit,
    TaskDefinitionArn: workerTask.ref, BootstrapCEO:String(config.bootstrapCeo ?? true),
    SecurityGroupId: groupId, PublicSubnetIds: config.publicSubnetIds, WorkerImage: config.workerImage, ReleaseImage: config.lambdaImage,
  });
  for (const dependency of [invokePermission('StoppedInvoke', stopped), invokePermission('RepairInvoke', repair), manager, owner]) {
    bootstrap.addDependency(dependency);
  }
  const integration = resource('ApiIntegration', 'ApiGatewayV2::Integration', { ApiId: api.ref, IntegrationType: 'AWS_PROXY',
    IntegrationUri: arn(web), PayloadFormatVersion: '2.0', TimeoutInMillis: 29000 });
  resource('DefaultRoute', 'ApiGatewayV2::Route', { ApiId: api.ref, RouteKey: '$default', Target: 'integrations/' + integration.ref });
  const stage = resource('Stage', 'ApiGatewayV2::Stage', { ApiId: api.ref, StageName: '$default', AutoDeploy: true,
    AccessLogSettings: { DestinationArn: arn(logs), Format: JSON.stringify({
      requestId: '$context.requestId', route: '$context.routeKey', status: '$context.status', latencyMs: '$context.responseLatency',
    }) },
    DefaultRouteSettings: { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 } }, true);
  resource('ApiInvoke', 'Lambda::Permission', { FunctionName: arn(web), Action: 'lambda:InvokeFunction', Principal: 'apigateway.amazonaws.com',
    SourceAccount: account, SourceArn: 'arn:aws:execute-api:' + region + ':' + account + ':' + api.ref + '/*' });
  if (config.customDomain) {
    const { hostname, certificateArn, hostedZoneId } = config.customDomain;
    const domain = resource('Domain', 'ApiGatewayV2::DomainName', { DomainName: hostname,
      DomainNameConfigurations: [{ CertificateArn: certificateArn, EndpointType: 'REGIONAL', SecurityPolicy: 'TLS_1_2' }] }, true);
    resource('DomainMapping', 'ApiGatewayV2::ApiMapping', { ApiId: api.ref, DomainName: domain.ref, Stage: stage.ref });
    const dnsName = domain.getAtt('RegionalDomainName').toString(), zone = domain.getAtt('RegionalHostedZoneId').toString();
    if (hostedZoneId) resource('Dns', 'Route53::RecordSet', { HostedZoneId: hostedZoneId, Name: hostname + '.', Type: 'A',
      AliasTarget: { DNSName: dnsName, HostedZoneId: zone, EvaluateTargetHealth: false } });
    new CfnOutput(stack, 'RegionalDnsName', { value: dnsName });
    new CfnOutput(stack, 'RegionalDnsZone', { value: zone });
  }
  const metricNamespace = 'Perottino/Company';
  const metric = (name, service) => [metricNamespace, name, 'scope', scope, 'service', service];
  const widget = (title, x, y, metrics) => ({ type: 'metric', x, y, width: 12, height: 6,
    properties: { title, region, period: 300, stat: 'Sum', metrics } });
  const dashboard = resource('CompanyDashboard', 'CloudWatch::Dashboard', {
    DashboardName: dashboardName,
    DashboardBody: JSON.stringify({ widgets: [
      widget('Application failures', 0, 0, ['resident', 'api', 'factory'].map(service => metric('Failures', service))),
      widget('Model usage reported by the worker', 12, 0, ['inputTokens', 'outputTokens', 'cachedInputTokens'].map(field => metric(field, 'resident'))),
      widget('Owner API errors', 0, 6, ['4xx', '5xx'].map(name => ['AWS/ApiGateway', name, 'ApiId', api.ref])),
      widget('Function errors', 12, 6, [web, factory, owner, manager].map(fn => ['AWS/Lambda', 'Errors', 'FunctionName', fn.ref])),
      {type:'log', x:0, y:12, width:24, height:7, properties:{region, title:'Employee lifecycle and recent work', view:'table',
        query:"SOURCE '" + logGroupName + "' | fields @timestamp, agent_id, ecsTaskId, operation, status, outcome, command, work_kind, taskId, goalId, DurationMs, traceId | filter @logStream like /^employee/ | sort @timestamp desc | limit 50"}},
      {type:'log', x:0, y:19, width:24, height:5, properties:{region, title:'Employee failures', view:'table',
        query:"SOURCE '" + logGroupName + "' | fields @timestamp, agent_id, ecsTaskId, operation, command, httpStatus, reason, attempt, traceId | filter @logStream like /^employee/ and (outcome = 'error' or operation = 'work.failure') | sort @timestamp desc | limit 30"}},
    ] }),
  });
  const alarm = resource('ResidentFailureAlarm', 'CloudWatch::Alarm', {
    AlarmName: names.label(components.ResidentFailureAlarm),
    AlarmDescription: 'Three or more failed resident operations in five minutes. Inspect the project logs and traces.',
    Namespace: metricNamespace, MetricName: 'Failures',
    Dimensions: [{ Name: 'scope', Value: scope }, { Name: 'service', Value: 'resident' }],
    Statistic: 'Sum', Period: 300, EvaluationPeriods: 1, Threshold: 3,
    ComparisonOperator: 'GreaterThanOrEqualToThreshold', TreatMissingData: 'notBreaching',
  });
  new CfnOutput(stack, 'ProjectResourcePrefix', { value: projects.prefix });
  new CfnOutput(stack, 'ProjectBucketPrefix', { value: projects.bucketPrefix });
  new CfnOutput(stack, 'ProjectRuntimeRoleArn', { value: arn(projectRuntime) });
  new CfnOutput(stack, 'CompanyLogGroup', { value: logs.ref });
  new CfnOutput(stack, 'EmployeeCheckoutSecretArn', {value:checkoutArn});
  new CfnOutput(stack, 'OperationsDashboard', { value: dashboard.ref });
  new CfnOutput(stack, 'ResidentFailureAlarmName', { value: alarm.ref });
  for (const [id, value] of Object.entries({ Url: publicOrigin + '/chat', HostedBrokerRoleArn:arn(managerRole),
    OwnerApiRoleArn:arn(ownerRole), LifecycleRoleArn:arn(factoryRole), CorporateFilesBucketName:files.ref, StateTableName: state.ref, ClusterName: cluster.ref,
    FactoryArn: arn(factory), OwnerFactoryArn: arn(owner) })) new CfnOutput(stack, id, { value });
  return app.synth().getStackArtifact(stack.artifactId);
}
