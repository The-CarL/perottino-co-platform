import { projectManagedPolicies } from '../infra/project-permissions.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hostedAdapters } from '../src/company-adapters.mjs';
import { synthHosted } from '../infra/hosted.mjs';
import { allows } from '../scripts/employee-policy-eval.mjs';

const fixture = name => JSON.parse(readFileSync(new URL('../infra/' + name, import.meta.url)));
const sample = () => fixture('example-hosted.json');
function render(t, config = sample(), provenance = fixture('example-provenance.json')) {
  const dir = mkdtempSync(join(tmpdir(), 'company-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return synthHosted(config, provenance, dir);
}
const props = (r, key) => r[key].Properties;
const grants = (r, role) => r[role].Properties.Policies[0].PolicyDocument.Statement;
const actions = (r, role) => grants(r, role).filter(s=>s.Effect==='Allow').flatMap(statement => statement.Action);
const att = (id, name) => ({ 'Fn::GetAtt': [id, name] });

// Evaluate the complete task role after substituting local stack role ARNs.
// The separately deployed permissions boundary can only narrow this identity.
function employee(config,r) {
  const role=props(r,'WorkerRole'), scope=role.Tags.find(t=>t.Key==='factory:s').Value;
  const managed=projectManagedPolicies({...config,scope});
  assert.deepEqual(role.ManagedPolicyArns,managed.map(p=>p.arn));
  const arn=id=>'arn:aws:iam::'+config.account+':role'+props(r,id).Path+id;
  const inline=JSON.parse(JSON.stringify(role.Policies.flatMap(p=>p.PolicyDocument.Statement),(_,v)=>{
    if(!v?.['Fn::GetAtt'])return v;
    const [id,attr]=v['Fn::GetAtt'];
    assert.equal(attr,'Arn');
    assert.equal(r[id].Type,'AWS::IAM::Role');
    return arn(id);
  }));
  assert.ok(inline.length && inline.every(s=>s.Effect==='Deny'));
  const statements=[...inline,...managed.flatMap(p=>p.document.Statement)];
  assert.deepEqual(statements.filter(s=>s.Effect!=='Deny').map(({Sid,...s})=>s),[
    {Effect:'Allow',Action:'*',Resource:'*'},
  ]);
  const can=(action,resource,context={})=>allows(statements,action,resource,{
    'aws:RequestedRegion':config.region,'aws:ResourceAccount':config.account,...context,
  });
  return {arn,can};
}

test('one explicitly bootstrapped CEO uses standalone employee tasks with durable state', t => {
  const template = render(t).template;
  const r = template.Resources;
  const types = Object.values(r).map(x => x.Type);
  for (const kind of ['EC2::Instance', 'EC2::Volume', 'EC2::EIP', 'EC2::NatGateway', 'EFS::FileSystem',
    'ECS::Service', 'Lambda::EventSourceMapping', 'StepFunctions::StateMachine', 'ElasticLoadBalancingV2::LoadBalancer']) {
    assert.ok(!types.includes('AWS::' + kind));
  }
  const functions = Object.values(r).filter(x => x.Type === 'AWS::Lambda::Function');
  assert.deepEqual(functions.map(fn => fn.Properties.FunctionName).sort(), [
    'agent-factory', 'employee-api', 'github-review', 'owner-api', 'owner-console',
  ].map(name => 'perottino-co-example-' + name));
  assert.equal(types.filter(x => x === 'AWS::ApiGatewayV2::Api').length, 1);
  assert.equal(types.filter(x => x === 'AWS::ECS::TaskDefinition').length, 1);
  const table = props(r, 'State');
  assert.equal(table.BillingMode, 'PAY_PER_REQUEST');
  assert.ok(table.DeletionProtectionEnabled && table.PointInTimeRecoverySpecification.PointInTimeRecoveryEnabled);
  assert.deepEqual(table.KeySchema.map(k => k.AttributeName), ['pk', 'sk']);
  assert.equal(table.StreamSpecification, undefined);
  for (const policy of ['DeletionPolicy', 'UpdateReplacePolicy']) {
    const retained = Object.keys(r).filter(id => r[id][policy] === 'Retain').sort();
    assert.deepEqual(retained, ['CorporateFiles', 'EmployeeCheckout', 'Logs', 'State', 'WorkerTask']);
  }
  assert.equal(r.WorkerTask.Properties.Family, 'perottino-co-example-employee-worker');
  const bootstrap = r.ResidentCompany;
  assert.equal(bootstrap.Type, 'Custom::ResidentCompany');
  assert.equal(bootstrap.DeletionPolicy, undefined);
  assert.deepEqual(bootstrap.Properties.ServiceToken, att('FactoryFn', 'Arn'));
  assert.deepEqual(bootstrap.Properties.TaskDefinitionArn, { Ref: 'WorkerTask' });
  assert.equal(bootstrap.Properties.WorkerImage, sample().workerImage);
  assert.equal(bootstrap.Properties.ReleaseImage, sample().lambdaImage);
  assert.equal(bootstrap.Properties.EmployeeLimit, '100');
  assert.equal(bootstrap.Properties.BootstrapCEO,'true');
  assert.equal(render(t,{...sample(),bootstrapCeo:false}).template.Resources.ResidentCompany.Properties.BootstrapCEO,'false');
  assert.equal(bootstrap.Properties.ResidentLimit, undefined);
  const { employeeLimit, ...configWithDefault } = sample();
  assert.equal(employeeLimit, 100);
  const defaults = render(t, configWithDefault).template.Resources;
  assert.equal(defaults.ResidentCompany.Properties.EmployeeLimit, '100');
  assert.equal(defaults.ResidentCompany.Properties.ResidentLimit, undefined);
  assert.equal(defaults.FactoryFn.Properties.Environment.Variables.PEROTTINO_EMPLOYEE_LIMIT, '100');
  assert.ok(bootstrap.Properties.ServiceTimeout > props(r, 'FactoryFn').Timeout);
  assert.deepEqual(bootstrap.DependsOn.sort(), ['ManagerFn', 'OwnerFn', 'RepairInvoke', 'StoppedInvoke']);
  const change = render(t, { ...sample(), employeeLimit: 6 }).template.Resources;
  assert.equal(change.ResidentCompany.Properties.EmployeeLimit, '6');
  assert.equal(change.ResidentCompany.Properties.ResidentLimit, undefined);
  const assessment = render(t, { ...sample(), residentLimit: 3 }).template.Resources;
  assert.equal(assessment.ResidentCompany.Properties.EmployeeLimit, '100');
  assert.equal(assessment.ResidentCompany.Properties.ResidentLimit, undefined);
  for (const handler of ['FactoryFn', 'ManagerFn', 'OwnerFn']) {
    assert.equal(change[handler].Properties.Environment.Variables.PEROTTINO_EMPLOYEE_LIMIT, '6');
    assert.equal(change[handler].Properties.Environment.Variables.PEROTTINO_RESIDENT_LIMIT, undefined);
    assert.equal(assessment[handler].Properties.Environment.Variables.PEROTTINO_EMPLOYEE_LIMIT, '100');
    assert.equal(assessment[handler].Properties.Environment.Variables.PEROTTINO_RESIDENT_LIMIT, undefined);
  }
  assert.deepEqual(assessment.WorkerTask, r.WorkerTask);
  assert.deepEqual(change.WorkerTask, r.WorkerTask);
  assert.deepEqual(change.State, r.State);
});

test('two commercial accounts synthesize independently, including optional HTTPS custom domain and private inputs', t => {
  const from = render(t);
  const legacyPricing = { ...sample(), modelTariffs: { [sample().bedrockModel]: { inputCentsPerMillion: 100 } } };
  assert.deepEqual(render(t,legacyPricing).template,from.template);
  const config = JSON.parse(JSON.stringify(sample()).replaceAll('111111111111', '222222222222').replaceAll('us-east-1', 'us-east-2'));
  const host = 'chat.example.net';
  config.customDomain = { hostname: host, certificateArn: 'arn:aws:acm:us-east-2:222222222222:certificate/bbbbbbbb-aaaa-cccc-dddd-eeeeeeeeeeee',
    hostedZoneId: 'ZEXAMPLE123456' };
  const to = render(t, config);
  assert.equal(to.environment.name, 'aws://222222222222/us-east-2');
  assert.deepEqual(to.template, render(t, config).template);
  // The commercial Cost Explorer endpoint stays in us-east-1 for an Ohio deployment.
  const templateJson=JSON.stringify(to.template);
  const costEndpointArn='arn:aws:ce:us-east-1:222222222222:/GetCostAndUsage';
  assert.ok(templateJson.includes(costEndpointArn));
  assert.doesNotMatch(templateJson.replaceAll(costEndpointArn,''), /111111111111\.dkr|:111111111111:|us-east-1|carloperottino\.com/);
  const r = to.template.Resources;
  assert.deepEqual(props(r, 'Domain').DomainNameConfigurations, [{ CertificateArn: config.customDomain.certificateArn,
    EndpointType: 'REGIONAL', SecurityPolicy: 'TLS_1_2' }]);
  assert.deepEqual(props(r, 'Dns').AliasTarget.DNSName, att('Domain', 'RegionalDomainName'));
  assert.equal(to.template.Outputs.Url.Value, 'https://' + host + '/chat');
  assert.ok(!from.template.Resources.Domain);
  assert.equal(props(from.template.Resources, 'HttpApi').DisableExecuteApiEndpoint, false);
  assert.deepEqual(props(from.template.Resources, 'WebFn').Environment.Variables.PUBLIC_ORIGIN, att('HttpApi', 'ApiEndpoint'));
  assert.equal(props(r, 'DefaultRoute').RouteKey, '$default');
  assert.equal(props(r, 'ApiIntegration').PayloadFormatVersion, '2.0');
  assert.ok(props(r, 'HttpApi').DisableExecuteApiEndpoint);
  delete config.customDomain.hostedZoneId;
  assert.equal(render(t, config).template.Resources.Dns, undefined);
});

test('company resources and console links use the configured deployment name and preserve the security scope', t => {
  const r = render(t, { ...sample(), resourceNamePrefix: 'research-dev' }).template.Resources;
  for (const item of Object.values(r)) {
    const p = item.Properties;
    if (item.Type === 'AWS::Lambda::Function') {
      assert.match(p.FunctionName, /^research-dev-[a-z]+-[a-z]+$/);
      assert.ok(p.Description.length > 20);
    }
    if (p?.Tags) {
      const tags = Array.isArray(p.Tags) ? Object.fromEntries(p.Tags.map(({ Key, Value }) => [Key, Value])) : p.Tags;
      assert.match(tags.Name, /^research-dev-/);
      assert.equal(tags['factory:s'], '11111111-1111-4111-8111-111111111111-example');
    }
  }
  assert.equal(r.State.Properties.TableName, 'research-dev-company-state');
  assert.equal(r.CorporateFiles.Properties.BucketName['Fn::Join'][1][0], 'research-dev-company-files');
  assert.equal(r.Cluster.Properties.ClusterName, 'research-dev-employees');
  assert.equal(r.RepairRule.Properties.Name, 'research-dev-employee-reconciliation');
  assert.equal(r.HttpApi.Properties.Name, 'research-dev-owner-portal');
  assert.equal(r.ResidentFailureAlarm.Properties.AlarmName, 'research-dev-employee-failures');
  const env = r.FactoryFn.Properties.Environment.Variables;
  assert.deepEqual(env.PEROTTINO_COMPANY_LOG_GROUP, { Ref: 'Logs' });
  assert.equal(env.PEROTTINO_OPERATIONS_DASHBOARD, r.CompanyDashboard.Properties.DashboardName);
  const { observability } = hostedAdapters({ ...env, AWS_REGION: sample().region,
    PEROTTINO_COMPANY_LOG_GROUP: r.Logs.Properties.LogGroupName,
    PEROTTINO_CLUSTER_ARN: 'arn:aws:ecs:us-east-1:111111111111:cluster/' + r.Cluster.Properties.ClusterName,
    PEROTTINO_FILES_BUCKET: undefined, PEROTTINO_PROJECTS_GIT_ARN: undefined });
  assert.match(observability.logs, /log-group\/\$252Fresearch-dev-company-activity$/);
  assert.match(observability.dashboard, /research-dev-us-east-1-operations$/);
  assert.match(observability.ecs, /research-dev-employees\/tasks\?region=us-east-1$/);
});

test('existing installations preserve storage, cluster, IAM bindings and their stack identity during the function rename', t => {
  const provenance = fixture('example-provenance.json');
  provenance.tags['factory:environment'] = 'dev';
  provenance.overrides = { ...provenance.overrides, DeliveryExecutorRole: { 'factory:last-source-commit': 'f'.repeat(40) } };
  const result = render(t, { ...sample(), factoryScopedNames: true, existingDeployment: true }, provenance);
  const scope = provenance.tags['factory:project-id'] + '-dev';
  const prefix = 'factory-' + scope + '-r-';
  const r = result.template.Resources;
  assert.equal(result.stackName, prefix + 'events');
  assert.equal(r.Cluster.Properties.ClusterName, prefix + 'employees');
  assert.equal(r.WorkerTask.Properties.Family, prefix + 'worker');
  assert.equal(r.WorkerSecurityGroup.Properties.GroupName, undefined);
  assert.equal(r.State.Properties.TableName, undefined);
  assert.equal(r.CorporateFiles.Properties.BucketName, undefined);
  assert.equal(r.Logs.Properties.LogGroupName, '/factory/' + scope + '/events');
  for (const [id,role] of Object.entries(r).filter(([,item]) => item.Type === 'AWS::IAM::Role')) {
    assert.equal(role.Properties.RoleName, undefined);
    assert.equal(role.Properties.Path, '/factory/' + scope + (id.startsWith('Application') ? '/work/' : '/'));
  }
  assert.equal(r.FactoryFn.Properties.FunctionName, prefix + 'agent-factory');
  assert.equal(r.WebFn.Properties.FunctionName, prefix + 'owner-console');
  const {can}=employee({...sample(),factoryScopedNames:true,existingDeployment:true},r);
  assert.ok(can('lambda:InvokeFunction','arn:aws:lambda:us-east-1:111111111111:function:' + r.ManagerFn.Properties.FunctionName));
});

test('direct placement fits the worker inline quota after rendering full role ARNs', t => {
  const provenance = fixture('example-provenance.json');
  provenance.tags['factory:environment'] = 'dev';
  const c = { ...sample(), factoryScopedNames:true };
  const r = render(t, { ...c, bedrockCatalog:true }, provenance).template.Resources;
  const rendered = JSON.stringify(props(r,'WorkerRole').Policies[0].PolicyDocument, (_, value) => {
    if (!value?.['Fn::GetAtt']) return value;
    const [id, field] = value['Fn::GetAtt'];
    assert.equal(field, 'Arn');
    assert.equal(r[id].Type, 'AWS::IAM::Role');
    return 'arn:aws:iam::' + c.account + ':role' + props(r,id).Path + 'x'.repeat(64);
  });
  assert.ok(rendered.length <= 10240);
  const additionalBedrockModels = Array.from({length:7}, (_, i) => {
    const name = 'openai.example-' + 'x'.repeat(104) + i;
    return { id:'us.' + name, resourceArns:[
      'arn:aws:bedrock:us-east-1:111111111111:inference-profile/us.' + name,
      'arn:aws:bedrock:us-east-1::foundation-model/' + name,
    ] };
  });
  const many=render(t, { ...c, additionalBedrockModels }, provenance).template.Resources;
  assert.deepEqual(props(many,'WorkerRole').Policies,props(r,'WorkerRole').Policies);
});

test('application uses exact preinstalled roles through native AWS calls with separate service trust', t => {
  const c = sample();
  const { Resources:r, Outputs } = render(t, c).template;
  const worker = Object.fromEntries(props(r,'WorkerTask').ContainerDefinitions[0].Environment.map(({Name, Value}) => [Name, Value]));
  const manager = props(r,'ManagerFn').Environment.Variables;
  const {can,arn}=employee(c,r);
  const serviceRoles = [
    ['ApplicationEcsExecutionRole','ECS_EXECUTION','ecs-tasks','ecs','*'],
    ['ApplicationEcsTaskRole','ECS_TASK','ecs-tasks','ecs','*'],
    ['ApplicationCodeBuildRole','CODEBUILD','codebuild','codebuild','project/' + worker.PEROTTINO_PROJECT_AWS_PREFIX + '*'],
    ['ApplicationStatesRole','STATES','states','states','stateMachine:' + worker.PEROTTINO_PROJECT_AWS_PREFIX + '*'],
    ['ProjectRuntimeRole','RUNTIME','lambda'],
  ];
  for (const [id,label,service,type,source] of serviceRoles) {
    const role = props(r,id), principal = service + '.amazonaws.com', ref = att(id,'Arn');
    const key = 'PEROTTINO_PROJECT_' + label + '_ROLE_ARN';
    assert.deepEqual(worker[key],ref);
    assert.deepEqual(Outputs[id + 'Arn'].Value,ref);
    assert.equal(manager[key],undefined);
    assert.equal(role.PermissionsBoundary,c.permissionsBoundaryArn);
    assert.equal(role.Path,'/factory/' + worker.PEROTTINO_SCOPE + (service === 'lambda' ? '/' : '/work/'));
    assert.deepEqual(role.AssumeRolePolicyDocument.Statement,[{
      Effect:'Allow', Action:'sts:AssumeRole', Principal:{Service:principal},
      ...(source && {Condition:{ StringEquals:{'aws:SourceAccount':c.account},
        ArnLike:{'aws:SourceArn':'arn:aws:' + type + ':' + c.region + ':' + c.account + ':' + source} }}),
    }]);
    assert.ok(can('iam:PassRole',arn(id),{'iam:PassedToService':principal}));
    assert.ok(!can('iam:PassRole',arn(id),{}));
    for (const [, ,other] of serviceRoles) if(other!==service)
      assert.ok(!can('iam:PassRole',arn(id),{'iam:PassedToService':other+'.amazonaws.com'}));
    for (const actor of ['ManagerRole','OwnerRole','FactoryRole']) {
      const matches = grants(r,actor).filter(s => s.Action === 'iam:PassRole' &&
        [s.Resource].flat().some(a => a['Fn::GetAtt']?.[0] === id));
      assert.deepEqual(matches,[]);
    }
    assert.ok(!actions(r,id).some(a => /^(iam|sts|secretsmanager|cloudformation):/.test(a)));
  }
  for(const id of ['ManagerRole','OwnerRole','FactoryRole','WorkerRole','ExecutionRole'])
    for (const [, ,service] of serviceRoles)
      assert.ok(!can('iam:PassRole',arn(id),{'iam:PassedToService':service+'.amazonaws.com'}));
  assert.deepEqual(actions(r,'ApplicationEcsExecutionRole').sort(),[
    'ecr:BatchCheckLayerAvailability','ecr:BatchGetImage','ecr:GetAuthorizationToken','ecr:GetDownloadUrlForLayer',
    'logs:CreateLogStream','logs:PutLogEvents']);
  for (const id of ['ApplicationEcsTaskRole','ApplicationStatesRole','ProjectRuntimeRole']) {
    assert.ok(actions(r,id).includes('sqs:ReceiveMessage'));
    assert.ok(!actions(r,id).some(a => a.startsWith('ecr:')));
  }
  const build = actions(r,'ApplicationCodeBuildRole');
  assert.ok(build.includes('ecr:PutImage') && build.includes('s3:PutObject'));
  assert.ok(build.every(a => /^(ecr|logs|s3):/.test(a)));
  assert.ok(actions(r,'ApplicationStatesRole').includes('lambda:InvokeFunction'));
});

test('optional worker-specific boundary does not replace platform or app boundaries', t => {
  const c = sample(), tags = fixture('example-provenance.json').tags;
  const scoped = 'arn:aws:iam::' + c.account + ':policy/factory-boundaries/' + tags['factory:project-id'] +
    '-example/perottino-co-example-employee-boundary-1234567890abcdef';
  const r = render(t,{...c,workerPermissionsBoundaryArn:scoped}).template.Resources;
  for (const [id, role] of Object.entries(r).filter(([,item]) => item.Type === 'AWS::IAM::Role'))
    assert.equal(role.Properties.PermissionsBoundary,id === 'WorkerRole' ? scoped : c.permissionsBoundaryArn);
  const worker=Object.fromEntries(props(r,'WorkerTask').ContainerDefinitions[0].Environment.map(({Name,Value})=>[Name,Value]));
  assert.equal(worker.PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN,c.permissionsBoundaryArn);
  assert.match(worker.PEROTTINO_PROJECT_ROLE_POLICY_ARN,/application-runtime-[a-f0-9]{16}$/);
  assert.equal(Object.keys(props(r,'ManagerFn').Environment.Variables).some(k=>k.startsWith('PEROTTINO_PROJECT_')),false);
  for (const wrong of [null, '', '*', [scoped], scoped + '*', scoped + '/other', c.permissionsBoundaryArn,
    scoped.replace(c.account,'222222222222'), scoped.replace('-example/', '-other/'), scoped.replace('factory-boundaries/', 'factory/')])
    assert.throws(() => render(t,{...c,workerPermissionsBoundaryArn:wrong}),/workerPermissionsBoundaryArn/);
});

test('invalid AWS bindings, PAT reuse, mutable image tags and a namespace too long for Lambda are rejected', t => {
  for (const change of [
    c => { c.workerImage = c.workerImage.replace('@sha256:', ':'); },
    c => { c.lambdaImage = c.lambdaImage.replace('111111111111', '222222222222'); },
    c => { c.lambdaImage = c.lambdaImage.replace('example-company', 'other-company'); },
    c => { c.publicSubnetIds = []; },
    c => { c.workerSize = 'huge'; },
    c => { c.employeeLimit = 0; },
    c => { c.employeeLimit = 101; },
    c => { c.employeeLimit = '2'; },
    c => { c.bootstrapCeo = 'false'; },
    c => { c.ownerSecretArn = c.ownerSecretArn.replace('example/owner', '/perottino-co/github/pat'); },
    c => { c.projectsGitSecretArn = c.projectsGitSecretArn.replace(/-[A-Za-z0-9]{6}$/, ''); },
    c => { c.bedrockResourceArns.push('*'); },
    c => { c.customDomain = { hostname: 'test.example.com', certificateArn: '*' }; },
    c => { c.permissionsBoundaryArn += '*'; },
  ]) { const conf = sample(); change(conf); assert.throws(() => render(t, conf), /Invalid hosted configuration/); }
  const prov = fixture('example-provenance.json'); prov.tags['factory:environment'] = 'very-long-environment-name';
  assert.throws(() => render(t, { ...sample(), factoryScopedNames: true }, prov), /64|length|limit|prefix/i);
});

test('scheduled repair and task-stop recovery are limited to the infrastructure entry point', t => {
  const r = render(t).template.Resources;
  const stopped = props(r, 'StoppedWork');
  assert.equal(stopped.ScheduleExpression, undefined);
  assert.deepEqual(stopped.EventPattern.detail, {
    clusterArn: [att('Cluster', 'Arn')], lastStatus: ['STOPPED'], group: [{ prefix: 'employee-' }],
  });
  assert.deepEqual(stopped.Targets[0].Arn, att('FactoryFn', 'Arn'));
  const transformer = stopped.Targets[0].InputTransformer;
  assert.deepEqual(Object.keys(transformer.InputPathsMap).sort(), ['cluster', 'group', 'task']);
  assert.doesNotMatch(transformer.InputTemplate, /override|capability|credential/i);
  assert.equal(props(r, 'RepairRule').ScheduleExpression, 'rate(5 minutes)');
  for (const [permission, id] of [['StoppedInvoke', 'StoppedWork'], ['RepairInvoke', 'RepairRule']]) {
    assert.deepEqual(props(r, permission).SourceArn, att(id, 'Arn'));
    assert.equal(props(r, permission).Principal, 'events.amazonaws.com');
    assert.deepEqual(props(r, permission).FunctionName, att('FactoryFn', 'Arn'));
  }
});

test('the resident task runs at the configured size with no incoming network connections', t => {
  const r = render(t).template.Resources;
  const task = props(r, 'WorkerTask');
  assert.equal(task.Cpu, '256');
  assert.equal(task.Memory, '1024');
  for (const [workerSize, cpu, memory] of [['medium', '512', '1024'], ['large', '1024', '2048']]) {
    const alternate = render(t, { ...sample(), workerSize }).template.Resources.WorkerTask.Properties;
    assert.equal(alternate.Cpu, cpu);
    assert.equal(alternate.Memory, memory);
  }
  assert.deepEqual(task.RequiresCompatibilities, ['FARGATE']);
  assert.equal(task.NetworkMode, 'awsvpc');
  assert.equal(task.ContainerDefinitions.length, 1);
  const [worker] = task.ContainerDefinitions;
  assert.equal(worker.PortMappings, undefined);
  assert.equal(worker.LinuxParameters.InitProcessEnabled, false, 'Image starts init after removing the broker credential');
  assert.deepEqual(worker.Secrets, [{ Name: 'GH_TOKEN', ValueFrom: sample().projectsGitSecretArn }]);
  assert.deepEqual(worker.Command, ['node', 'src/resident.mjs']);
  const vars = Object.fromEntries(worker.Environment.map(v => [v.Name, v.Value]));
  assert.equal(vars.PEROTTINO_RESIDENT, '1');
  assert.equal(vars.PEROTTINO_COMPANY_GATE, '1');
  assert.equal(vars.PEROTTINO_FACTORY_MANAGER_ARN, 'arn:aws:lambda:us-east-1:111111111111:function:' + props(r, 'ManagerFn').FunctionName);
  assert.equal(vars.PEROTTINO_EMPLOYEE_CAPABILITY, undefined);
  assert.equal(vars.PEROTTINO_WORKSPACE, '/work');
  assert.equal(vars.PEROTTINO_PROJECTS_REPOSITORY, 'The-CarL/perottino-co-projects');
  assert.equal(vars.PEROTTINO_PROJECT_AWS_PREFIX, 'perottino-co-example-app-');
  assert.ok(vars.PEROTTINO_PROJECT_BUCKET_PREFIX.endsWith('-'));
  assert.equal(vars.PEROTTINO_PROJECT_AWS_SCOPE, fixture('example-provenance.json').tags['factory:project-id'] + '-example');
  assert.deepEqual(vars.PEROTTINO_PROJECT_RUNTIME_ROLE_ARN, att('ProjectRuntimeRole', 'Arn'));
  assert.equal(JSON.parse(vars.PEROTTINO_PROJECT_AWS_TAGS)['factory:s'], vars.PEROTTINO_PROJECT_AWS_SCOPE);
  assert.equal(vars.GH_TOKEN, undefined);
  assert.equal(props(r, 'WorkerSecurityGroup').SecurityGroupIngress, undefined);
  assert.deepEqual(props(r, 'WorkerSecurityGroup').SecurityGroupEgress.map(e => e.ToPort), [80, 443]);
});

test('the employee runtime switch updates the worker and the read-only owner runtime label', t => {
  const { employeeRuntime, ...config } = sample();
  assert.equal(employeeRuntime, 'legacy');
  const current = render(t, config).template.Resources;
  assert.deepEqual(render(t, sample()).template.Resources, current);
  const next = render(t, { ...config, employeeRuntime: 'codex' }).template.Resources;
  const [worker] = props(next, 'WorkerTask').ContainerDefinitions;
  const flag = worker.Environment.find(({ Name }) => Name === 'PEROTTINO_EMPLOYEE_RUNTIME');
  assert.equal(flag.Value, 'codex');
  worker.Environment = worker.Environment.filter(v => v !== flag);
  const owner=props(next,'OwnerFn').Environment.Variables;
  assert.equal(owner.PEROTTINO_OWNER_RUNTIME,'codex');
  assert.equal(props(current,'OwnerFn').Environment.Variables.PEROTTINO_OWNER_RUNTIME,'legacy');
  owner.PEROTTINO_OWNER_RUNTIME='legacy';
  assert.deepEqual(next, current);
  for (const value of ['native', '', true, null]) {
    assert.throws(() => render(t, { ...config, employeeRuntime: value }), /employeeRuntime/);
  }
});

test('employee project stack inspection does not permit changing a different stack', t => {
  const provenance = fixture('example-provenance.json');
  provenance.tags['factory:environment'] = 'dev';
  for (const factoryScopedNames of [false, true]) {
    const config = { ...sample(), factoryScopedNames };
    const r = render(t, config, provenance).template.Resources;
    const [worker] = props(r, 'WorkerTask').ContainerDefinitions;
    const prefix = worker.Environment.find(v => v.Name === 'PEROTTINO_PROJECT_AWS_PREFIX').Value;
    const stack = `arn:aws:cloudformation:${config.region}:${config.account}:stack/${prefix}test/1234`;
    const {can}=employee(config,r);
    assert.ok(can('cloudformation:GetStackPolicy',stack));
    for(const action of ['UpdateStack','DeleteStack','SetStackPolicy'])
      assert.ok(!can('cloudformation:'+action,stack.replace(prefix,'other-')),action);
    for (const [id, resource] of Object.entries(r)) {
      if (resource.Type !== 'AWS::IAM::Role' || id==='WorkerRole') continue;
      assert.ok(!actions(r,id).some(a=>a.endsWith('StackPolicy')));
    }
  }
});

test('ECS injects the writer when configured and only the Git Lambda can read the reviewer', t => {
  const config = sample();
  const { projectsGitSecretArn:writer, projectsGitReviewerSecretArn:reviewer, ...withoutGit } = config;
  for (const [options, expected] of [[withoutGit,[]],[{...withoutGit,projectsGitSecretArn:writer},[writer]],[config,[writer,reviewer]]]) {
    const r = render(t, options).template.Resources;
    const vars = props(r,'GitFn').Environment.Variables;
    const checks=JSON.parse(props(r,'OwnerFn').Environment.Variables.PEROTTINO_INTEGRATIONS);
    assert.equal(checks.reviewer,options.projectsGitReviewerSecretArn?'slot':false);
    assert.equal(vars.PEROTTINO_PROJECTS_GIT_SECRET_ARN, options.projectsGitSecretArn);
    assert.equal(vars.PEROTTINO_PROJECTS_GIT_REVIEWER_SECRET_ARN, options.projectsGitReviewerSecretArn);
    assert.deepEqual(grants(r,'GitRole').filter(s=>s.Action==='secretsmanager:GetSecretValue').map(s=>s.Resource),expected);
    assert.deepEqual(props(r,'WorkerTask').ContainerDefinitions[0].Secrets, options.projectsGitSecretArn ? [{Name:'GH_TOKEN',ValueFrom:writer}] : undefined);
    assert.deepEqual(grants(r,'ExecutionRole').filter(s=>s.Action==='secretsmanager:GetSecretValue').map(s=>s.Resource),options.projectsGitSecretArn ? [writer] : []);
    const {can}=employee(options,r);
    for(const secret of [writer,reviewer,config.ownerSecretArn])
      assert.ok(!can('secretsmanager:GetSecretValue',secret));
    for (const [id,resource] of Object.entries(r)) {
      if (id !== 'GitRole' && id !== 'GitFn') {
        assert.ok(!JSON.stringify(resource).includes(reviewer),id);
        if (!['ExecutionRole','WorkerTask'].includes(id)) assert.ok(!JSON.stringify(resource).includes(writer),id);
      }
    }
  }
  for (const arn of [writer,config.ownerSecretArn,reviewer.replace(config.account,'222222222222'),
    reviewer.replace(config.region,'us-west-2'),reviewer+'*']) {
    assert.throws(()=>render(t,{...config,projectsGitReviewerSecretArn:arn}),/projectsGitReviewerSecretArn/);
  }
  assert.throws(()=>render(t,{...withoutGit,projectsGitReviewerSecretArn:reviewer}),/projectsGitReviewerSecretArn/);
});

test('the owner, employees and trusted control code have disjoint entry points and permissions', t => {
  const config = sample(), r = render(t, config).template.Resources;
  const asserted = [['WebFn', 'owner-console', 'src/cloud-api.handler'], ['FactoryFn', 'agent-factory', 'src/factory.handler'],
    ['OwnerFn', 'owner-api', 'src/factory.owner'], ['ManagerFn', 'employee-api', 'src/factory.manager']];
  for (const [id, suffix, handler] of asserted) {
    assert.equal(props(r, id).FunctionName, 'perottino-co-example-' + suffix);
    assert.deepEqual(props(r, id).ImageConfig.Command, [handler]);
    assert.deepEqual(props(r, id).Code, { ImageUri: config.lambdaImage });
    assert.equal(props(r, id).Environment.Variables.PEROTTINO_RESIDENT, '1');
  }
  const owner = grants(r, 'WebRole').find(s => s.Action === 'secretsmanager:GetSecretValue');
  assert.equal(owner.Resource, config.ownerSecretArn);
  assert.equal(owner.Condition.StringEquals['aws:ResourceTag/perottino:purpose'], 'owner-verifier');
  for (const id of ['FactoryRole', 'ExecutionRole', 'WorkerRole']) {
    if (id !== 'ExecutionRole') assert.ok(!actions(r, id).includes('secretsmanager:GetSecretValue'));
    assert.equal(props(r, id).PermissionsBoundary, config.permissionsBoundaryArn);
  }
  const invoke = grants(r,'WebRole').filter(g=>g.Action==='lambda:InvokeFunction');
  const lambda='arn:aws:lambda:us-east-1:111111111111:function:';
  assert.deepEqual(invoke.map(g=>g.Resource),[lambda+props(r,'OwnerFn').FunctionName]);
  assert.ok(!actions(r,'WebRole').some(a=>a.startsWith('ecs:') || a==='iam:PassRole' || a.startsWith('dynamodb:')));
  const {can}=employee(config,r);
  for(const id of ['WebFn','OwnerFn','FactoryFn','ManagerFn','GitFn']) {
    const fn=lambda+props(r,id).FunctionName;
    assert.equal(can('lambda:InvokeFunction',fn),id==='ManagerFn');
    assert.ok(!can('lambda:InvokeFunction',fn+':prod'));
    for(const action of ['GetFunction','UpdateFunctionCode','AddPermission','DeleteFunction']) {
      assert.ok(!can('lambda:'+action,fn),id+' '+action);
      assert.ok(!can('lambda:'+action,fn+':prod'));
    }
  }
  const prefix=props(r,'WorkerTask').ContainerDefinitions[0].Environment.find(v=>v.Name==='PEROTTINO_PROJECT_AWS_PREFIX').Value;
  assert.ok(can('lambda:InvokeFunction',lambda+prefix+'game'));
  assert.ok(can('lambda:InvokeFunction',lambda+prefix+'game:prod'));
  assert.ok(!can('lambda:InvokeFunction',lambda+'other-project'));
  const gate = id => grants(r, id).find(s => s.Condition?.['ForAllValues:StringLike']?.['dynamodb:LeadingKeys']?.includes('COMPANY#GATE'));
  assert.equal(gate('WorkerRole'), undefined);
  assert.ok(!can('ses:SendEmail','*'));
  assert.equal(gate('WebRole'), undefined);
  assert.ok(gate('FactoryRole').Action.includes('dynamodb:PutItem'));
  const factory = grants(r, 'FactoryRole');
  assert.deepEqual(factory.find(s => s.Action === 'ecs:RunTask').Resource, { Ref: 'WorkerTask' });
  assert.deepEqual(factory.find(s => s.Action === 'ecs:ListTasks').Condition.ArnEquals['ecs:cluster'], att('Cluster', 'Arn'));
  const pass = factory.find(s => s.Action === 'iam:PassRole');
  assert.deepEqual(pass.Resource, [att('WorkerRole', 'Arn'), att('ExecutionRole', 'Arn')]);
  assert.equal(pass.Condition.StringEquals['iam:PassedToService'], 'ecs-tasks.amazonaws.com');
  for(const action of ['InvokeModel','InvokeModelWithResponseStream'])
    for (const model of config.bedrockResourceArns)
      assert.ok(can('bedrock:'+action,model,{'bedrock:InferenceProfileArn':config.bedrockResourceArns[0]}));
  assert.ok(can('bedrock:InvokeModel','arn:aws:bedrock:us-east-1:111111111111:project/default',
    {'bedrock:ModelArn':config.bedrockResourceArns[0]}));
});

test('only trusted broker endpoints get company storage while every application role can emit scoped telemetry', t => {
  const r = render(t, { ...sample(), traceSampleRate: 0.1 }).template.Resources;
  const variable = id => props(r, id).Environment.Variables;
  const worker = Object.fromEntries(props(r, 'WorkerTask').ContainerDefinitions[0].Environment.map(v => [v.Name, v.Value]));
  for (const [env, service] of [[worker, 'resident'], [variable('WebFn'), 'api'], [variable('FactoryFn'), 'factory'],
    [variable('ManagerFn'), 'factory'], [variable('OwnerFn'), 'factory']]) {
    assert.equal(env.PEROTTINO_SERVICE, service);
    assert.equal(env.PEROTTINO_TELEMETRY, 'aws');
    assert.equal(env.PEROTTINO_FOUNDATIONS, '1');
    assert.equal(env.PEROTTINO_TRACE_SAMPLE_RATE, '0.1');
    assert.match(env.PEROTTINO_SCOPE, /-example$/);
    assert.equal(env.PEROTTINO_RELEASE, fixture('example-provenance.json').tags['factory:last-source-commit']);
  }
  assert.equal(worker.PEROTTINO_STATE_TABLE, undefined);
  assert.equal(variable('WebFn').PEROTTINO_STATE_TABLE, undefined);
  assert.deepEqual(variable('ManagerFn').PEROTTINO_STATE_TABLE, {Ref:'State'});
  const brokerKeys = grants(r,'FactoryRole').flatMap(g => g.Condition?.['ForAllValues:StringLike']?.['dynamodb:LeadingKeys'] ?? []);
  assert.ok(brokerKeys.includes('V2#*') && !brokerKeys.includes('*'));
  assert.ok(employee(sample(),r).can('xray:PutTraceSegments','*'));
  for (const id of ['WebRole','FactoryRole']) {
    assert.deepEqual(grants(r,id).filter(g => String(g.Action).includes('xray:')),
      [{Effect:'Allow',Action:'xray:PutTraceSegments',Resource:'*'}]);
  }
  assert.ok(!actions(r, 'ExecutionRole').some(a => a.startsWith('xray:')));
  const log = JSON.parse(props(r,'Stage').AccessLogSettings.Format);
  assert.deepEqual(Object.keys(log).sort(), ['latencyMs','requestId','route','status']);
  assert.equal(props(r,'CompanyDashboard').DashboardName.endsWith('us-east-1-operations'),true);
  assert.equal(props(r,'ResidentFailureAlarm').TreatMissingData,'notBreaching');
  assert.throws(() => render(t, {...sample(), traceSampleRate:2}), /traceSampleRate/);
});

test('browser authorization stays with the owner and employee broker across configuration upgrades', t => {
  const original=render(t).template;
  for (const minutes of [0,200]) assert.deepEqual(render(t,{...sample(),browserMinutesPerMonth:minutes}).template,original);
  const r=original.Resources;
  const env=props(r,'WorkerTask').ContainerDefinitions[0].Environment;
  assert.deepEqual(env.find(e=>e.Name==='PEROTTINO_BROWSER_VIA_BROKER'), {Name:'PEROTTINO_BROWSER_VIA_BROKER',Value:'1'});
  assert.ok(!employee(sample(),r).can('bedrock-agentcore:StartBrowserSession',
    'arn:aws:bedrock-agentcore:us-east-1:aws:browser/aws.browser.v1'));
  assert.ok(!actions(r,'WebRole').includes('bedrock-agentcore:StartBrowserSession'));
  assert.ok(!actions(r,'FactoryRole').includes('bedrock-agentcore:StartBrowserSession'));
  for (const role of ['OwnerRole','ManagerRole']) assert.ok(actions(r,role).includes('bedrock-agentcore:StartBrowserSession'));
  for (const fn of ['OwnerFn','ManagerFn']) assert.equal(props(r,fn).Environment.Variables.PEROTTINO_BROWSER_MONTHLY_MINUTES,undefined);
});

test('employee checkout retains one empty slot and limits the worker and owner API to their respective reads',t=>{
  const c=sample();
  const {Resources:r,Outputs}=render(t,c).template;
  const method=r.EmployeeCheckout;
  assert.deepEqual(Object.values(r).filter(item=>item.Type==='AWS::SecretsManager::Secret'),[method]);
  const {Name,Tags}=method.Properties;
  assert.deepEqual(Object.keys(method.Properties).sort(),['Description','Name','Tags']);
  const guide=method.Properties.Description;
  const examples=guide.split('\n').filter(line=>line.startsWith('{'));
  assert.deepEqual(examples.map(line=>JSON.parse(line)),[
    {type:'token',provider:'',token:''},
    {type:'card',cardholderName:'',cardNumber:'',expiryMonth:'',expiryYear:'',billingPostalCode:'',billingCountry:''},
  ]);
  assert.match(guide,/Never put real values in this description/);
  assert.match(guide,/Never store a CVV or PIN/);
  assert.ok(guide.length<=2048);
  const instructions=readFileSync(new URL('../infra/PAYMENT-METHODS.md',import.meta.url),'utf8');
  for(const line of examples)assert.ok(instructions.includes(line));
  const tags=Object.fromEntries(Tags.map(({Key,Value})=>[Key,Value]));
  const scope=tags['factory:s'];
  assert.equal(Name,'/factory/'+scope+'/projects/finance/checkout');
  assert.equal(tags['perottino:assessment'],scope);
  assert.equal(tags['perottino:purpose'],'project-workload');
  assert.equal(tags['perottino:checkout'],'shared');
  assert.ok(!Object.hasOwn(tags,'perottino:application'));
  const binding={Ref:'EmployeeCheckout'};
  assert.deepEqual(Outputs.EmployeeCheckoutSecretArn.Value,binding);
  const [worker]=props(r,'WorkerTask').ContainerDefinitions;
  assert.deepEqual(worker.Environment.find(v=>v.Name==='PEROTTINO_PAYMENT_SECRET_ARN').Value,binding);
  assert.ok(!JSON.stringify(worker.Secrets??[]).includes('EmployeeCheckout'));
  const {can}=employee(c,r);
  const resource='arn:aws:secretsmanager:'+c.region+':'+c.account+':secret:'+Name+'-Ab12Cd';
  const ctx=Object.fromEntries(Object.entries(tags).map(([key,value])=>['aws:ResourceTag/'+key,value]));
  for (const action of ['GetSecretValue','DescribeSecret']) assert.ok(can('secretsmanager:'+action,resource,ctx),action);
  for (const action of ['CreateSecret','PutSecretValue','UpdateSecretVersionStage','DeleteSecret','TagResource','PutResourcePolicy']) {
    assert.ok(!can('secretsmanager:'+action,resource,ctx),action);
  }
  for (const [id,item] of Object.entries(r)) {
    if (item.Type==='AWS::IAM::Role') {
      const pinned=grants(r,id).filter(s=>JSON.stringify(s).includes('EmployeeCheckout'));
      assert.deepEqual(pinned,id==='OwnerRole'?[{Effect:'Allow',Action:'secretsmanager:DescribeSecret',Resource:binding}]:[],id);
    }
    if (item.Type==='AWS::Lambda::Function') assert.deepEqual(item.Properties.Environment.Variables.PEROTTINO_PAYMENT_SECRET_ARN,
      id==='OwnerFn'?binding:undefined,id);
  }
  // An image change, migration naming, or a bootstrap change must not create another slot.
  const next=render(t,{...c,existingDeployment:true,workerImage:c.workerImage.slice(0,-64)+'c'.repeat(64),bootstrapCeo:false}).template;
  assert.deepEqual(next.Resources.EmployeeCheckout,method);
  assert.equal(JSON.stringify(next).includes('resolve:secretsmanager:'),false);
});

test('only the company broker can prepare scoped payment slots, with no credential value permissions',t=>{
  const resources=render(t).template.Resources;
  const statements=grants(resources,'OwnerRole').filter(s=>[s.Resource].flat().some(a=>typeof a==='string' && a.includes('/payment-methods/')));
  assert.equal(statements.length,2);
  const setup=statements.find(s=>[s.Action].flat().includes('secretsmanager:CreateSecret'));
  const metadata=statements.find(s=>s.Action==='secretsmanager:DescribeSecret');
  assert.deepEqual(setup.Action,['secretsmanager:CreateSecret','secretsmanager:TagResource']);
  assert.equal(setup.Condition.StringEquals['aws:RequestTag/perottino:purpose'],'employee-payment-method');
  const scope=setup.Condition.StringEquals['aws:RequestTag/factory:s'];
  assert.equal(setup.Condition.StringEquals['aws:RequestTag/perottino:assessment'],scope);
  assert.deepEqual(setup.Condition['ForAllValues:StringEquals']['aws:TagKeys'],['factory:s','perottino:assessment','perottino:purpose','Name']);
  const c=sample(),base='arn:aws:secretsmanager:'+c.region+':'+c.account+':secret:/factory/'+scope+'/payment-methods/';
  assert.deepEqual(setup.Resource,[base+'company/pm-*',base+'p-*/pm-*']);
  assert.deepEqual(metadata.Resource,setup.Resource);
  for(const [key,role] of Object.entries(resources)) {
    if(role.Type!=='AWS::IAM::Role' || key==='OwnerRole')continue;
    if(key==='ManagerRole') {
      assert.deepEqual(grants(resources,key).filter(s=>JSON.stringify(s.Resource).includes('/payment-methods/')),[metadata]);
      continue;
    }
    if(key==='WorkerRole') {
      const {can}=employee(c,resources);
      for(const action of ['CreateSecret','GetSecretValue','PutSecretValue']) {
        assert.ok(!can('secretsmanager:'+action,base+'company/pm-test-AbC123'));
      }
    } else assert.ok(!grants(resources,key).some(s=>JSON.stringify(s.Resource).includes('/payment-methods/')));
  }
});

test('dynamic Bedrock discovery reaches the owner API while only employees can invoke models', t => {
  const config = { ...sample(), employeeRuntime:'codex', bedrockCatalog:true, bedrockModel:'us.anthropic.claude-sonnet-4-5-20250929-v1:0' };
  delete config.bedrockResourceArns;
  const r = render(t, config).template.Resources;
  const env = fn => props(r, fn).Environment.Variables;
  const worker = Object.fromEntries(props(r, 'WorkerTask').ContainerDefinitions[0].Environment.map(({Name,Value})=>[Name,Value]));
  for (const vars of [worker, env('OwnerFn'), env('ManagerFn'), env('FactoryFn')]) {
    assert.equal(vars.PEROTTINO_BEDROCK_CATALOG, '1');
    assert.equal(vars.PEROTTINO_BEDROCK_MODEL, config.bedrockModel);
    assert.equal(vars.PEROTTINO_BEDROCK_MODELS, config.bedrockModel);
  }
  assert.equal(env('WebFn').PEROTTINO_BEDROCK_CATALOG, undefined);
  assert.equal(env('GitFn').PEROTTINO_BEDROCK_CATALOG, undefined);
  const local = 'arn:aws:bedrock:us-east-1:111111111111:';
  const profiles = [local+'inference-profile/active',local+'application-inference-profile/project'];
  const sources = ['arn:aws:bedrock:us-east-1::foundation-model/test', ...profiles];
  const inference = ['bedrock:InvokeModel','bedrock:InvokeModelWithResponseStream'];
  const bedrock = role => grants(r, role).filter(s=>[s.Action].flat().some(action=>action?.startsWith('bedrock:')));
  const {can}=employee(config,r);
  for(const action of inference) {
    for (const model of sources) assert.ok(can(action,model));
    for (const profile of profiles) assert.ok(can(action,'arn:aws:bedrock:us-west-2::foundation-model/test',
      {'bedrock:InferenceProfileArn':profile}));
  }
  for (const model of sources) assert.ok(can('bedrock:InvokeModel',local+'project/default',{'bedrock:ModelArn':model}));
  assert.equal(env('WebFn').PEROTTINO_FACTORY_OWNER_ARN,
    'arn:aws:lambda:us-east-1:111111111111:function:'+props(r,'OwnerFn').FunctionName);
  assert.deepEqual(props(r, 'OwnerFn').Role,att('OwnerRole','Arn'));
  const [discovery] = bedrock('OwnerRole');
  assert.equal(discovery.Resource, '*');
  assert.deepEqual(discovery.Condition.StringEquals, {'aws:RequestedRegion':config.region});
  assert.deepEqual(actions(r, 'OwnerRole').filter(a=>a.startsWith('bedrock:')),
    ['bedrock:ListFoundationModels','bedrock:ListInferenceProfiles']);
  for (const [id, resource] of Object.entries(r).filter(([,v])=>v.Type==='AWS::IAM::Role')) {
    if (!['WorkerRole','OwnerRole'].includes(id)) assert.deepEqual(bedrock(id), []);
    assert.deepEqual(actions(r,id).filter(a=>a.startsWith('aws-marketplace:')), []);
    assert.equal(resource.Properties.PermissionsBoundary,config.permissionsBoundaryArn);
  }
});

test('Bedrock catalog size never scales the role and static deployments still validate configured models', t => {
  const dynamic = { ...sample(), bedrockCatalog:true, bedrockModel:'amazon.nova-lite-v1:0' };
  const expected = render(t,dynamic).template;
  const extra = Array.from({length:50},(_,i)=>({id:'us.openai.example-'+i,resourceArns:[]}));
  assert.deepEqual(render(t,{...dynamic,additionalBedrockModels:extra}).template,expected);
  assert.deepEqual(render(t,{...sample(),bedrockCatalog:false}).template,render(t).template);
  for (const config of [{...dynamic,bedrockCatalog:'true'}, {...dynamic,bedrockModel:'*'},
    {...dynamic,bedrockModel:'https://example.com'}, {...dynamic,bedrockModel:'broken,ids'}]) {
    assert.throws(()=>render(t,config),/Invalid hosted configuration/);
  }
});

test('separate API and lifecycle roles keep project grants off the owner and reconciler',t=>{
  const r=render(t,{...sample(),bedrockCatalog:true}).template.Resources;
  for (const [fn,role] of [['FactoryFn','FactoryRole'],['OwnerFn','OwnerRole'],['ManagerFn','ManagerRole']]) {
    assert.deepEqual(props(r,fn).Role,att(role,'Arn'));
    assert.ok(actions(r,role).includes('ecs:RunTask'));
    assert.ok(!actions(r,role).some(a=>['iam:CreateRole','iam:TagRole','iam:AttachRolePolicy','iam:DeleteRole',
      'ecs:CreateService','ecs:UpdateService','ecs:DeregisterTaskDefinition','lambda:CreateEventSourceMapping',
      'lambda:UpdateEventSourceMapping','lambda:DeleteEventSourceMapping'].includes(a)));
    for (const item of grants(r,role).filter(s=>s.Action==='iam:PassRole')) {
      assert.ok([item.Resource].flat().every(arn=>['WorkerRole','ExecutionRole'].includes(arn['Fn::GetAtt']?.[0])));
    }
    assert.equal(actions(r,role).includes('secretsmanager:CreateSecret'),role==='OwnerRole');
    assert.ok(!actions(r,role).includes('secretsmanager:GetSecretValue'));
    const gate=grants(r,role).find(s=>s.Condition?.['ForAllValues:StringLike']?.['dynamodb:LeadingKeys']?.includes('COMPANY#GATE'));
    assert.equal(gate.Action.includes('dynamodb:PutItem'),role!=='ManagerRole');
    assert.ok(JSON.stringify(props(r,role).Policies).length<10240);
  }
  assert.equal(props(r,'ManagerRole').ManagedPolicyArns,undefined);
  assert.ok(!props(r,'FactoryRole').ManagedPolicyArns && !props(r,'OwnerRole').ManagedPolicyArns);
});
