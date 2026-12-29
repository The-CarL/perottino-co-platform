import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { smoke } from '../scripts/smoke-release-iam.mjs';

const account = '111111111111', region = 'eu-west-1', release = 'b'.repeat(40);
const project = '11111111-1111-4111-8111-111111111111';
const scope = project + '-staging';
const boundaryArn='arn:aws:iam::'+account+':policy/release-boundary';
const workerBoundaryArn=boundaryArn+'-worker';
const target = { account, region, scope, stack: 'example-company-runtime', release, zoneId:'ZEXAMPLE',boundaryArn,workerBoundaryArn };
const purpose = { WorkerRole:'employee-runtime', ManagerRole:'employee-api', ProjectRuntimeRole:'project-runtime',
  ExecutionRole:'employee-task-launch', ApplicationEcsExecutionRole:'app-ecs-launch', ApplicationEcsTaskRole:'app-ecs-runtime',
  ApplicationCodeBuildRole:'app-build', ApplicationStatesRole:'app-workflow' };
const appRoles={ ApplicationEcsExecutionRole:'ECS_EXECUTION', ApplicationEcsTaskRole:'ECS_TASK',
  ApplicationCodeBuildRole:'CODEBUILD', ApplicationStatesRole:'STATES' };
const hash=s=>createHash('sha256').update(s).digest('hex');
const domain='apps.example.test';
const dnsPrefix='app-'+hash(JSON.stringify([account,region,scope,target.zoneId,domain])).slice(0,12)+'-';
const mockPolicy={Version:'2012-10-17',Statement:[{Effect:'Allow',Action:'s3:ListBucket',Resource:'private-policy-fixture'}]};
const grantArn='arn:aws:iam::'+account+':policy/private-employee-grant';
const guardArn='arn:aws:iam::'+account+':policy/private-employee-guard';
const grant={Statement:[{Action:'*',Effect:'Allow',Resource:'*'}],Version:'2012-10-17'};
const guard={Statement:{Action:'s3:*',Effect:'Deny',Resource:'private-policy-fixture'},Version:'2012-10-17'};

function fixture(guarded = false) {
  const calls = [], simulations = [];
  const prefix = guarded ? 'factory-' + scope + '-r-work-' : 'org-staging-app-';
  const stackId = 'arn:aws:cloudformation:' + region + ':' + account + ':stack/' + target.stack + '/unique';
  const toTags = values => Object.entries(values).map(([Key,Value])=>({Key,Value}));
  const tags = { 'factory:s':scope,'factory:last-source-commit':release,'factory:managed-by':'engineering-factory',
    'factory:project-id':project,'factory:environment':'staging','perottino:assessment':scope };
  const roles = Object.fromEntries(Object.entries(purpose).map(([id,label],i)=>{
    const name = 'physical-' + id;
    const path='/factory/'+scope+'/'+(id in appRoles?'work/':'');
    return [id,{ RoleName:name, Path:path, Arn:'arn:aws:iam::'+account+':role'+path+name,
      RoleId:'AROA' + String(i).repeat(17), Tags:toTags({...tags,Name:'org-staging-'+label}),
      AssumeRolePolicyDocument:mockPolicy, PermissionsBoundary:{PermissionsBoundaryArn:id==='WorkerRole'?workerBoundaryArn:boundaryArn} }];
  }));
  const appOutputs=Object.fromEntries(Object.keys(appRoles).map(id=>[id+'Arn',roles[id].Arn]));
  const appEnv=Object.fromEntries(Object.entries(appRoles).map(([id,key])=>['PEROTTINO_PROJECT_'+key+'_ROLE_ARN',roles[id].Arn]));
  const worker='arn:aws:ecs:'+region+':'+account+':task-definition/private-worker:18';
  const env={PEROTTINO_SCOPE:scope,PEROTTINO_PROJECT_AWS_SCOPE:scope, PEROTTINO_PROJECT_AWS_PREFIX:prefix, PEROTTINO_RELEASE:release,
    PEROTTINO_PROJECT_ROLE_POLICY_ARN:'arn:aws:iam::'+account+':policy/factory/'+scope+'/org-staging-application-runtime-'+'a'.repeat(16),
    PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN:boundaryArn,
    PEROTTINO_PROJECT_RUNTIME_ROLE_ARN:roles.ProjectRuntimeRole.Arn,PEROTTINO_PROJECT_ZONE_ID:target.zoneId,
    PEROTTINO_PROJECT_DOMAIN:domain,PEROTTINO_PROJECT_DNS_RECORD_PREFIX:dnsPrefix,
    PEROTTINO_PROJECT_DNS_CREATE_ONLY:'["reserved"]',...appEnv};
  const task={taskDefinitionArn:worker,status:'ACTIVE',taskRoleArn:roles.WorkerRole.Arn,
    executionRoleArn:roles.ExecutionRole.Arn,containerDefinitions:[{name:'worker',
      image:account+'.dkr.ecr.'+region+'.amazonaws.com/private-image@sha256:'+'c'.repeat(64),
      environment:Object.entries(env).map(([name,value])=>({name,value}))}]};
  const stack = { StackId:stackId, StackName:target.stack, StackStatus:'UPDATE_COMPLETE', Tags:toTags(tags),
    Outputs:Object.entries({ProjectResourcePrefix:prefix, ClusterName:'private-employees', StateTableName:'private-state',
      HostedBrokerRoleArn:roles.ManagerRole.Arn,
      ProjectRuntimeRoleArn:roles.ProjectRuntimeRole.Arn,...appOutputs}).map(([OutputKey,OutputValue])=>({OutputKey,OutputValue})) };
  async function aws(service, operation, input, requested) {
    assert.equal(requested,region);
    calls.push(operation);
    switch(service+':'+operation) {
      case 'sts:get-caller-identity':
        return { Account:account, Arn:'arn:aws:sts::'+account+':assumed-role/operator/private-session' };
      case 'cloudformation:describe-stacks':
        assert.deepEqual(input,{ StackName:target.stack });
        return {Stacks:[stack]};
      case 'cloudformation:list-stack-resources':
        assert.deepEqual(input,{ StackName:stackId });
        return {StackResourceSummaries:[{LogicalResourceId:'WorkerTask',ResourceType:'AWS::ECS::TaskDefinition',PhysicalResourceId:worker},
          ...Object.entries(roles).map(([LogicalResourceId,r])=>({
            LogicalResourceId,ResourceType:'AWS::IAM::Role',PhysicalResourceId:r.RoleName }))]};
      case 'ecs:describe-task-definition':
        assert.deepEqual(input,{taskDefinition:worker});
        return {taskDefinition:task};
      case 'iam:get-role':
        return {Role:Object.values(roles).find(r=>r.RoleName===input.RoleName)};
      case 'iam:list-attached-role-policies':
        if(input.RoleName===roles.WorkerRole.RoleName) return {AttachedPolicies:[{PolicyArn:grantArn},{PolicyArn:guardArn}]};
        return {AttachedPolicies:input.RoleName===roles.ManagerRole.RoleName?[]:[{PolicyArn:'arn:aws:iam::'+account+':policy/private-policy'}]};
      case 'iam:get-policy':
        return {Policy:{Arn:input.PolicyArn,DefaultVersionId:'v3'}};
      case 'iam:get-policy-version':
        return {PolicyVersion:{VersionId:input.VersionId,IsDefaultVersion:true,Document:
          input.PolicyArn===grantArn?grant:input.PolicyArn===guardArn?guard:mockPolicy}};
      case 'iam:list-role-policies':
        return {PolicyNames:['private-inline']};
      case 'iam:get-role-policy':
        return {...input,PolicyDocument:encodeURIComponent(JSON.stringify(input.RoleName===roles.WorkerRole.RoleName?guard:mockPolicy))};
      case 'iam:simulate-principal-policy': break;
      default: assert.fail('Unexpected operation ' + operation);
    }
    simulations.push(input);
    assert.deepEqual(Object.keys(input).sort(), ['ActionNames','ContextEntries','PolicySourceArn','ResourceArns']);
    const role = Object.keys(roles).find(k=>roles[k].Arn===input.PolicySourceArn);
    assert.ok(role);
    const context = Object.fromEntries(input.ContextEntries.map(c=>[c.ContextKeyName,c.ContextKeyValues]));
    const [resource] = input.ResourceArns;
    const global=input.ActionNames.every(a=>a.startsWith('route53:') || (a.startsWith('iam:') && a!=='iam:PassRole'));
    assert.deepEqual(context['aws:RequestedRegion'],[global?'us-east-1':region]);
    assert.deepEqual(context['aws:PrincipalArn'],[roles[role].Arn]);
    for (const tag of roles[role].Tags) assert.deepEqual(context['aws:PrincipalTag/'+tag.Key],[tag.Value]);
    assert.deepEqual(context['aws:PrincipalAccount'],[account]);
    assert.deepEqual(context['aws:PrincipalType'],['AssumedRole']);
    assert.deepEqual(context['aws:SecureTransport'],['true']);
    assert.deepEqual(context['aws:PrincipalIsAWSService'],['false']);
    if (input.ActionNames.some(a=>a==='ecs:CreateService' || a==='ecs:UpdateService')) {
      const cluster=resource.split(':service/')[1].split('/')[0];
      assert.deepEqual(context['ecs:cluster'],['arn:aws:ecs:'+region+':'+account+':cluster/'+cluster]);
    }
    const recordNames=context['route53:ChangeResourceRecordSetsNormalizedRecordNames'];
    const dnsType=context['route53:ChangeResourceRecordSetsRecordTypes']?.[0];
    const delegated=task.containerDefinitions[0].environment.some(v=>v.name==='PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS');
    const dnsAllowed=resource.endsWith('/'+target.zoneId) && (
      recordNames?.every(n=>n===dnsPrefix+'x.'+domain) && dnsType==='TXT' ||
      delegated && recordNames?.every(n=>n===dnsPrefix+'x.test.'+domain) && dnsType==='TXT' ||
      !delegated && recordNames?.every(n=>n==='reserved.'+domain) && dnsType==='CNAME' &&
        context['route53:ChangeResourceRecordSetsActions'][0]==='CREATE');
    return {EvaluationResults:input.ActionNames.map(action=>{
      const deny = action==='route53:ChangeResourceRecordSets' && !dnsAllowed || resource.includes('unrelated-smoke') || resource.includes('/private-') ||
        context['aws:ResourceTag/perottino:protected']?.[0]==='true' || context['aws:TagKeys']?.includes('perottino:protected') ||
        context['aws:RequestTag/perottino:purpose']?.[0]==='unrelated' || context['aws:ResourceTag/factory:s']?.[0]==='unrelated' ||
        action==='cognito-idp:TagResource' && !resource.endsWith('userpool/*') && !context['aws:ResourceTag/factory:s'] ||
        role==='ManagerRole' || action==='ecs:DeregisterTaskDefinition' ||
        action==='iam:CreateRole' && resource===roles.WorkerRole.Arn ||
        action==='iam:PassRole' && resource.includes('/dns/') ||
        action.startsWith('apigateway:') && !(context['aws:RequestTag/factory:s'] || context['aws:ResourceTag/factory:s']) ||
        action==='iam:AttachRolePolicy' && context['iam:PolicyARN']?.[0]===boundaryArn ||
        action==='lambda:TagResource' && resource.includes('event-source-mapping:22222222-') ||
        action==='cognito-idp:DeleteUserPool' || action==='lambda:UntagResource' ||
        context['lambda:FunctionArn']?.[0].includes('unrelated-smoke') ||
        context['ecs:task-definition']?.[0].includes('unrelated-smoke') ||
        action==='iam:PassRole' && (resource===roles.WorkerRole.Arn ||
          resource.includes('Application') && context['iam:PassedToService'][0]==='lambda.amazonaws.com');
      const decision = deny ? 'implicitDeny':'allowed';
      return { EvalActionName:action,EvalDecision:decision,MatchedStatements:['private-policy'],
        EvalResourceName:resource==='*'?'*':'arn-template',
        ...(resource==='*' && {PermissionsBoundaryDecisionDetail:{AllowedByPermissionsBoundary:true}}),
        ...(resource!=='*' && {ResourceSpecificResults:[{EvalResourceName:resource,EvalResourceDecision:decision,
          PermissionsBoundaryDecisionDetail:{AllowedByPermissionsBoundary:true}}]}) };
    })};
  }
  return {aws, roles, stack, task, calls, simulations, prefix};
}

test('only read operations simulate native worker workflows separately from API checks in both naming modes',async ()=>{
  for (const guarded of [false,true]) {
    const f=fixture(guarded);
    const report=await smoke(target,f.aws);
    assert.equal(report.incomplete,1);
    assert.equal(report.results.find(r=>r.outcome==='incomplete').unavailable,'NoResourceScope');
    assert.equal(report.mismatch,0);
    assert.equal(report.workerSource,release);
    assert.ok(report.pass>=67);
    assert.doesNotMatch(JSON.stringify(report), /arn:|private-|111111111111|AROA|physical-/);
    const one = (action, role='WorkerRole') => f.simulations.find(s=>s.ActionNames.includes(action) &&
      s.PolicySourceArn===f.roles[role].Arn);
    for (const action of ['ecs:DescribeClusters','ecr:DescribeRepositories','secretsmanager:DescribeSecret']) {
      const discovery = one(action);
      assert.ok(discovery.ResourceArns[0].includes(action.startsWith('secretsmanager:') ? '/'+scope+'/projects/' : f.prefix));
      assert.ok(!discovery.ContextEntries.some(c=>c.ContextKeyName.startsWith('aws:ResourceTag/')));
    }
    const checks = f.simulations.filter(s=>s.ActionNames.includes('iam:GetRole'));
    assert.equal(checks.length,2);
    assert.ok(checks.every(s=>s.PolicySourceArn===f.roles.WorkerRole.Arn &&
      s.ResourceArns[0].startsWith('arn:aws:iam::' + account + ':role/aws-service-role/')));
    assert.deepEqual(one('cognito-idp:CreateUserPool').ResourceArns,['*']);
    const poolTags = one('cognito-idp:TagResource');
    assert.deepEqual(poolTags.ResourceArns,['arn:aws:cognito-idp:'+region+':'+account+':userpool/*']);
    assert.ok(poolTags.ContextEntries.some(c=>c.ContextKeyName==='aws:RequestTag/factory:s' && c.ContextKeyValues[0]===scope));
    assert.ok(report.results.some(r=>r.check==='claim existing pool' && r.expect==='deny'));
    for (const action of ['ec2:GetSecurityGroupsForVpc','ec2:ValidateSecurityGroupQuotasForInterface',
      'ecr:StartLifecyclePolicyPreview','dynamodb:UpdateContributorInsights','lambda:PutFunctionConcurrency']) {
      assert.ok(one(action).ContextEntries.some(c=>c.ContextKeyName==='aws:ResourceTag/factory:s' && c.ContextKeyValues[0]===scope));
    }
    assert.ok(one('ecs:DeleteCluster').ResourceArns[0].endsWith('/private-employees'));
    for (const role of ['WorkerRole','ManagerRole','ProjectRuntimeRole'])
      assert.deepEqual(one('ecs:DeregisterTaskDefinition',role).ResourceArns,['*']);
    assert.deepEqual(one('ecs:DeleteTaskDefinitions').ResourceArns,one('ecs:RegisterTaskDefinition').ResourceArns);
    assert.ok(one('dynamodb:DeleteTable').ResourceArns[0].endsWith('/private-state'));
    assert.deepEqual(one('secretsmanager:ListSecrets').ResourceArns,['*']);
    assert.deepEqual(one('cognito-idp:DescribeUserPoolDomain').ResourceArns,['*']);
    assert.deepEqual(one('route53:ListResourceRecordSets').ResourceArns,['arn:aws:route53:::hostedzone/'+target.zoneId]);
    for (const action of ['cloudformation:ListStacks','cloudformation:CreateStack','cloudformation:UpdateStack',
      'cloudformation:RollbackStack','cloudformation:DeleteStack','ecs:DescribeTaskDefinition','ecs:CreateService','ecs:UpdateService',
      'ecs:RunTask','lambda:CreateEventSourceMapping','lambda:UpdateEventSourceMapping','lambda:DeleteEventSourceMapping']) {
      assert.ok(report.results.some(r=>r.action===action && r.role==='WorkerRole' && r.path==='worker' &&
        r.expect==='allow' && r.decision==='allowed' && r.outcome==='pass'),action);
    }
    assert.deepEqual(one('cloudformation:ListStacks').ResourceArns,['*']);
    assert.deepEqual(one('ecs:DescribeTaskDefinition').ResourceArns,['*']);
    assert.ok(one('ecs:CreateService').ContextEntries.some(c=>c.ContextKeyName==='ecs:subnet' && c.ContextKeyType==='stringList'));
    assert.ok(one('dynamodb:Query').ResourceArns[0].endsWith(f.prefix+'test/index/status'));
    for (const [role,createAction] of [['WorkerRole','CreateCluster'],['WorkerRole','CreateService'],['WorkerRole','RunTask']]) {
      const probes=f.simulations.filter(s=>s.PolicySourceArn===f.roles[role].Arn);
      assert.ok(probes.some(s=>s.ActionNames.includes('ecs:TagResource') && s.ContextEntries.some(c=>
        c.ContextKeyName==='ecs:CreateAction' && c.ContextKeyValues[0]===createAction)));
      assert.ok(probes.some(s=>s.ActionNames.includes('iam:PassRole') && s.ContextEntries.some(c=>
        c.ContextKeyName==='iam:PassedToService' && c.ContextKeyValues[0]==='ecs-tasks.amazonaws.com')));
    }
    const def = one('ecs:RegisterTaskDefinition');
    assert.ok(def.ResourceArns[0].endsWith(f.prefix+'test:1'));
    assert.ok(def.ContextEntries.some(c=>c.ContextKeyName==='ecs:compute-compatibility' &&
      c.ContextKeyType==='stringList' && c.ContextKeyValues[0]==='FARGATE'));
    assert.ok(one('lambda:CreateEventSourceMapping','WorkerRole').ContextEntries.some(c=>
      c.ContextKeyName==='aws:RequestTag/perottino:integration' && c.ContextKeyValues[0]==='sqs-lambda'));
    for (const action of ['iam:CreateRole','iam:AttachRolePolicy','iam:PassRole','ecs:CreateService','ecs:UpdateService',
      'ecs:RunTask','lambda:CreateEventSourceMapping']) {
      assert.ok(report.results.some(r=>r.path==='worker' && r.action===action && r.expect==='allow' && r.outcome==='pass'));
      assert.ok(report.results.some(r=>r.path==='api' && r.action===action && r.expect==='deny' && r.outcome==='pass'));
    }
    assert.ok(report.results.filter(r=>r.path==='api').every(r=>r.expect==='deny'));
    assert.ok(one('sqs:ReceiveMessage','ProjectRuntimeRole'));
    assert.equal(f.calls.filter(c=>c==='get-role').length,2*Object.keys(f.roles).length);
  }
});

test('a worker boundary denial blocks readiness independently of the employee API',async ()=>{
  const f=fixture();
  const report=await smoke(target,async (...args)=>{
    const data=await f.aws(...args);
    const row=data.EvaluationResults?.[0];
    if(row?.EvalActionName==='iam:CreateRole' && args[2].PolicySourceArn===f.roles.WorkerRole.Arn &&
      row.EvalDecision==='allowed') {
      row.EvalDecision=row.ResourceSpecificResults[0].EvalResourceDecision='explicitDeny';
      row.ResourceSpecificResults[0].PermissionsBoundaryDecisionDetail={AllowedByPermissionsBoundary:false};
    }
    return data;
  });
  assert.equal(report.mismatch,1);
  assert.deepEqual(report.results.filter(r=>r.outcome==='mismatch'),[{role:'WorkerRole',path:'worker',check:'application role creation',
    action:'iam:CreateRole',expect:'allow',decision:'explicitDeny',outcome:'mismatch',boundary:false}]);
});

test('a remaining API policy, mediated grant or unowned mapping claim is never a green result',async()=>{
  const f=fixture();
  await assert.rejects(smoke(target,async (...args)=>{
    const data=await f.aws(...args);
    if(data.AttachedPolicies && args[2].RoleName===f.roles.ManagerRole.RoleName)
      data.AttachedPolicies.push({PolicyArn:'arn:aws:iam::'+account+':policy/old-placement'});
    return data;
  }),/obsolete managed/);
  const report=await smoke(target,async (...args)=>{
    const data=await f.aws(...args);
    const row=data.EvaluationResults?.[0];
    if((row?.EvalActionName==='ecs:CreateService' && args[2].PolicySourceArn===f.roles.ManagerRole.Arn) ||
       (row?.EvalActionName==='lambda:TagResource' && args[2].ResourceArns[0].includes('event-source-mapping:22222222-')))
      row.EvalDecision=row.ResourceSpecificResults[0].EvalResourceDecision='allowed';
    return data;
  });
  assert.deepEqual(report.results.filter(r=>r.outcome==='mismatch').map(r=>r.check).sort(),
    ['claim unrelated untagged mapping','service creation']);
});

test('application DNS discovery checks only the selected zone without exporting its ID',async ()=>{
  const f=fixture(), zoneId='ZEXAMPLE';
  await assert.rejects(smoke({...target,zoneId:'*'},f.aws),/zone ID/);
  assert.equal(f.calls.length,0);
  const report=await smoke({...target,zoneId},f.aws);
  const reads=f.simulations.filter(r=>r.ActionNames.includes('route53:ListResourceRecordSets'));
  assert.deepEqual(reads.map(r=>r.ResourceArns),[['arn:aws:route53:::hostedzone/'+zoneId]]);
  assert.equal(reads[0].PolicySourceArn,f.roles.WorkerRole.Arn);
  assert.equal(report.mismatch,0);
  assert.ok(!JSON.stringify(report).includes(zoneId));
});

test('an IAM-only revision applies exclusively to the worker and requires both explicit SHAs',async ()=>{
  const workerSource = 'd'.repeat(40);
  const f=fixture();
  f.roles.WorkerRole.Tags.find(t=>t.Key==='factory:last-source-commit').Value=workerSource;
  await assert.rejects(smoke(target,f.aws),/WorkerRole identity/);
  await assert.rejects(smoke({...target,workerSource:'bad'},f.aws),/full source SHAs/);
  assert.equal(f.simulations.length,0);
  const report=await smoke({...target,workerSource},f.aws);
  assert.equal(report.workerSource,workerSource);
  assert.equal(report.release,release);
  f.roles.ManagerRole.Tags.find(t=>t.Key==='factory:last-source-commit').Value=workerSource;
  await assert.rejects(smoke({...target,workerSource},f.aws),/ManagerRole identity/);
});

test('identity drift and malformed targets fail closed before issuing simulations',async ()=>{
  for (const change of [
    f=>{f.stack.StackStatus='UPDATE_IN_PROGRESS';},
    f=>{f.stack.Tags.find(t=>t.Key==='factory:last-source-commit').Value='a'.repeat(40);},
    f=>{f.roles.ManagerRole.Path='/other/';},
    f=>{f.roles.WorkerRole.RoleId='unknown';},
    f=>{f.roles.ProjectRuntimeRole.Tags.find(t=>t.Key==='factory:s').Value='other';},
    f=>{f.stack.Outputs[0].OutputValue='factory-'+project+'-dev-r-work-';},
    f=>{f.stack.Outputs.find(o=>o.OutputKey==='StateTableName').OutputValue=f.prefix+'test';},
    f=>{f.stack.Outputs.find(o=>o.OutputKey==='ClusterName').OutputValue='*';},
  ]) {
    const f=fixture();
    change(f);
    await assert.rejects(smoke(target,f.aws));
    assert.equal(f.simulations.length,0);
  }
  const f=fixture();
  await assert.rejects(smoke({...target,release:'short'},f.aws));
  assert.equal(f.calls.length,0);
  await assert.rejects(smoke(target,async (...args)=>{
    const data=await f.aws(...args);
    if(data.EvaluationResults) f.roles.ManagerRole.RoleId='AROA'+'Z'.repeat(17);
    return data;
  }),/changed during/);
});

test('incomplete simulator evidence and missing context are separate from confirmed policy mismatches', async ()=>{
  const f=fixture();
  const report=await smoke(target,async (...args)=>{
    const data=await f.aws(...args);
    if(!data.EvaluationResults) return data;
    const r=data.EvaluationResults[0];
    if(r.EvalActionName==='logs:PutRetentionPolicy') {
      r.EvalDecision='implicitDeny';
      r.ResourceSpecificResults[0].EvalResourceDecision='implicitDeny';
      r.ResourceSpecificResults[0].PermissionsBoundaryDecisionDetail.AllowedByPermissionsBoundary=false;
    }
    if(r.EvalActionName==='ecs:CreateCluster') r.ResourceSpecificResults[0].MissingContextValues=['aws:PrincipalOrgID'];
    if(r.EvalActionName==='lambda:ListEventSourceMappings' && args[2].PolicySourceArn===f.roles.WorkerRole.Arn)
      r.MissingContextValues=['aws:SourceVpc'];
    if(r.EvalActionName==='ecs:DescribeTaskDefinition') data.IsTruncated=true;
    if(r.EvalActionName==='ecs:RegisterTaskDefinition') r.ResourceSpecificResults[0].EvalResourceName='different';
    if(r.EvalActionName==='ecs:TagResource' && r.ResourceSpecificResults[0]?.EvalResourceName.includes('task-definition/')) throw Object.assign(new Error('private details'),{code:'InvalidInput'});
    return data;
  });
  assert.equal(report.mismatch,1);
  assert.equal(report.results.find(r=>r.outcome==='mismatch').boundary,false);
  assert.equal(report.incomplete,6);
  assert.deepEqual(report.results.filter(r=>r.action==='ecs:DescribeTaskDefinition').map(r=>r.path),['worker']);
  assert.deepEqual(report.results.flatMap(r=>r.missing??[]).sort(),['aws:PrincipalOrgID','aws:SourceVpc']);
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

test('a positive result requires consistent evidence from the attached permissions boundary',async()=>{
  const f=fixture();
  const report=await smoke(target,async (...args)=>{
    const data=await f.aws(...args);
    const row=data.EvaluationResults?.[0];
    if(row?.EvalDecision==='allowed' && row.EvalActionName==='ecs:DescribeTaskDefinition')
      delete row.PermissionsBoundaryDecisionDetail;
    if(row?.EvalActionName==='ecs:RegisterTaskDefinition')
      row.PermissionsBoundaryDecisionDetail={AllowedByPermissionsBoundary:false};
    return data;
  });
  assert.equal(report.mismatch,0);
  assert.deepEqual(report.results.filter(r=>r.outcome==='incomplete').map(r=>r.action),
    ['ecs:DescribeTaskDefinition','ecs:RegisterTaskDefinition','ecs:DeregisterTaskDefinition']);
});

test('worker and API boundaries are checked independently against external inputs',async()=>{
  const f=fixture();
  await assert.rejects(smoke({...target,workerBoundaryArn:boundaryArn},f.aws),/WorkerRole unexpected permissions boundary/);
  await assert.rejects(smoke({...target,workerBoundaryArn,apiBoundaryArn:workerBoundaryArn},f.aws),/ManagerRole unexpected/);
  await assert.rejects(smoke({...target,workerBoundaryArn,runtimeBoundaryArn:workerBoundaryArn},f.aws),/ProjectRuntimeRole unexpected/);
  assert.equal(f.simulations.length,0);
  const options={...target,workerBoundaryArn};
  const report=await smoke(options,f.aws);
  assert.equal(report.kind,'iam-simulation');
  assert.match(report.evidenceDigest,/^[a-f0-9]{64}$/);
  assert.deepEqual(report.worker,{taskArnHash:hash(f.task.taskDefinitionArn),imageDigest:'c'.repeat(64),zoneIdHash:hash(target.zoneId)});
  for(const [name,snap] of Object.entries(report.roles)) {
    assert.equal(snap.roleIdHash,hash(f.roles[name].RoleId));
    assert.equal(snap.arnHash,hash(f.roles[name].Arn));
    assert.deepEqual(snap.boundary,{arnHash:hash(name==='WorkerRole'?workerBoundaryArn:boundaryArn),
      versionId:'v3',sha256:snap.trustHash});
    if (name==='WorkerRole') {
      assert.deepEqual(snap.attached,[{arnHash:hash(grantArn),versionId:'v3',sha256:hash(JSON.stringify(grant))},
        {arnHash:hash(guardArn),versionId:'v3',sha256:hash(JSON.stringify(guard))}]);
      assert.deepEqual(snap.inline,[{nameHash:hash('private-inline'),sha256:hash(JSON.stringify(guard))}]);
      continue;
    }
    assert.deepEqual(snap.attached,name==='ManagerRole'?[]:[{arnHash:hash('arn:aws:iam::'+account+':policy/private-policy'),
      versionId:'v3',sha256:snap.trustHash}]);
    assert.deepEqual(snap.inline,[{nameHash:hash('private-inline'),sha256:snap.trustHash}]);
  }
  const rerun=await smoke({...options,expectedEvidenceDigest:report.evidenceDigest},async(...args)=>{
    const data=await f.aws(...args);
    if(args[1]==='get-role-policy') {
      const doc=args[2].RoleName===f.roles.WorkerRole.RoleName?guard:mockPolicy;
      data.PolicyDocument={Statement:doc.Statement,Version:doc.Version};
    }
    if(args[1]==='get-policy-version' && args[2].PolicyArn===grantArn)
      data.PolicyVersion.Document=encodeURIComponent(JSON.stringify(grant));
    return data;
  });
  assert.equal(rerun.evidenceDigest,report.evidenceDigest);
  const noExpected=await smoke({...target,boundaryArn:undefined,workerBoundaryArn:undefined},f.aws);
  assert.equal(noExpected.evidenceDigest,null);
  assert.equal(noExpected.results.filter(r=>r.unavailable==='MissingExpectedBoundary').length,Object.keys(purpose).length);
});

test('a proof requires an explicit, dedicated worker boundary even for matching role inputs',async()=>{
  const omitted=await smoke({...target,workerBoundaryArn:undefined},fixture().aws);
  assert.equal(omitted.evidenceDigest,null);
  assert.ok(omitted.results.some(r=>r.role==='WorkerRole' && r.unavailable==='MissingExpectedBoundary'));
  for(const other of ['WorkerRole','ProjectRuntimeRole']) {
    const f=fixture();
    const shared=other==='WorkerRole';
    f.roles[other].PermissionsBoundary.PermissionsBoundaryArn=shared?boundaryArn:workerBoundaryArn;
    const options=shared?{workerBoundaryArn:boundaryArn}:{runtimeBoundaryArn:workerBoundaryArn};
    await assert.rejects(smoke({...target,...options},f.aws),/dedicated permissions boundary/);
    assert.equal(f.simulations.length,0);
  }
});

test('preflight and postflight reject missing, split, duplicate, conditional or inline worker grants',async()=>{
  const changes=[
    (op,data,input)=>{if(op==='list-attached-role-policies') data.AttachedPolicies=[{PolicyArn:guardArn}];},
    (op,data,input)=>{if(input.PolicyArn===guardArn && data.PolicyVersion) data.PolicyVersion.Document=grant;},
    (op,data,input)=>{if(input.PolicyArn===grantArn && data.PolicyVersion) data.PolicyVersion.Document=mockPolicy;},
    (op,data,input)=>{if(input.PolicyArn===grantArn && data.PolicyVersion)
      data.PolicyVersion.Document={Statement:[grant.Statement[0],guard.Statement]};},
    (op,data,input)=>{if(input.PolicyArn===grantArn && data.PolicyVersion)
      data.PolicyVersion.Document={Statement:{...grant.Statement[0],Condition:{Bool:{'aws:SecureTransport':'true'}}}};},
    (op,data,input)=>{if(input.PolicyArn===guardArn && data.PolicyVersion)
      data.PolicyVersion.Document={Statement:[guard.Statement,...mockPolicy.Statement]};},
    (op,data)=>{if(op==='list-role-policies') data.PolicyNames.push('private-extra');},
  ];
  for (const change of changes) for (const postflight of [false,true]) {
    const f=fixture();
    await assert.rejects(smoke(target,async(...args)=>{
      const [,op,input]=args;
      const data=await f.aws(...args);
      if ((!postflight || f.simulations.length) && (!input.RoleName || input.RoleName===f.roles.WorkerRole.RoleName)) {
        change(op,data,input);
        if(op==='get-role-policy' && input.PolicyName==='private-extra') data.PolicyDocument=mockPolicy;
      }
      return data;
    }),/WorkerRole (?:managed policy|must have exactly one|inline policy)/);
    assert.equal(f.simulations.length>0,postflight);
  }
});

test('a dedicated wildcard grant needs no supplemental policies when the boundary suffices',async()=>{
  const f=fixture();
  const report=await smoke(target,async(...args)=>{
    const data=await f.aws(...args);
    if(args[2].RoleName===f.roles.WorkerRole.RoleName) {
      if(data.AttachedPolicies) data.AttachedPolicies=[{PolicyArn:grantArn}];
      if(data.PolicyNames) data.PolicyNames=[];
    }
    return data;
  });
  assert.match(report.evidenceDigest,/^[a-f0-9]{64}$/);
  assert.equal(report.roles.WorkerRole.attached.length,1);
  assert.deepEqual(report.roles.WorkerRole.inline,[]);
});

test('policy, trust, image and role drift invalidates a bound proof, including same-ARN changes',async()=>{
  const baseline=await smoke(target,fixture().aws);
  const changed={Statement:[{Effect:'Deny',Action:'s3:ListBucket',Resource:'*'}]};
  const changes=[
    (f,op,data,params)=>{if(op==='get-policy' && params.PolicyArn===boundaryArn) data.Policy.DefaultVersionId='v4';},
    (f,op,data,params)=>{if(op==='get-policy' && params.PolicyArn!==boundaryArn) data.Policy.DefaultVersionId='v4';},
    (f,op,data,params)=>{if(op==='get-policy-version' && params.PolicyArn===guardArn) data.PolicyVersion.Document=changed;},
    (f,op,data)=>{if(op==='get-role-policy') data.PolicyDocument=changed;},
    f=>{f.roles.ExecutionRole.AssumeRolePolicyDocument=changed;},
    f=>{f.roles.WorkerRole.RoleId='AROA'+'Y'.repeat(17);},
    f=>{f.task.containerDefinitions[0].image=f.task.containerDefinitions[0].image.replace(/c{64}$/, 'f'.repeat(64));},
  ];
  for (const change of changes) {
    for (const postflight of [false,true]) {
      const f=fixture();
      await assert.rejects(smoke({...target,expectedEvidenceDigest:baseline.evidenceDigest},async(...args)=>{
        const data=await f.aws(...args);
        if(!postflight || f.simulations.length) change(f,args[1],data,args[2]);
        return data;
      }),postflight?/changed during/:/expected digest/);
      assert.equal(f.simulations.length>0,postflight);
    }
  }
});

test('unreadable IAM evidence stays incomplete and never authorizes a live proof',async()=>{
  for(const [operation,label] of [['get-policy','boundary policy'],['list-attached-role-policies','attached policies'],
    ['list-role-policies','inline policies']]) {
    const f=fixture();
    const report=await smoke(target,async(...args)=>{
      if(args[1]===operation && (operation!=='get-policy'||args[2].PolicyArn===workerBoundaryArn))
        throw Object.assign(new Error('private debugging data'),{code:'AccessDenied'});
      return f.aws(...args);
    });
    assert.equal(report.evidenceDigest,null);
    assert.ok(report.results.some(r=>r.role==='WorkerRole' && r.path==='inventory' &&
      r.check===label && r.outcome==='incomplete' && r.unavailable==='AccessDenied'));
    assert.doesNotMatch(JSON.stringify(report),/private/);
  }
  for (const invalidate of [
    row=>{if(row.PolicyNames) row.IsTruncated=true;},
    row=>{if(row.AttachedPolicies) row.Marker='more';},
    row=>{if(row.PolicyVersion) row.PolicyVersion.IsDefaultVersion=false;},
    row=>{if(row.PolicyDocument) row.PolicyDocument='not a policy';},
    row=>{if(row.PolicyDocument) row.PolicyDocument={Statement:'invalid'};},
  ]) {
    const f=fixture();
    await assert.rejects(smoke(target,async(...args)=>{
      const data=await f.aws(...args);
      invalidate(data);
      return data;
    }),/policy|inventory/i);
    assert.equal(f.simulations.length,0);
  }
});

test('worker task and service roles must match the active revision and exact pass targets',async()=>{
  for(const mutate of [
    f=>{f.task.taskRoleArn=f.roles.ManagerRole.Arn;},
    f=>{f.task.executionRoleArn=f.roles.WorkerRole.Arn;},
    f=>{f.task.status='INACTIVE';},
    f=>{f.task.containerDefinitions[0].image='not-a-digest';},
    f=>{f.task.containerDefinitions[0].environment.push({name:'PEROTTINO_RELEASE',value:release});},
    f=>{f.task.containerDefinitions[0].environment.find(v=>v.name==='PEROTTINO_PROJECT_ECS_EXECUTION_ROLE_ARN').value=f.roles.WorkerRole.Arn;},
    ...['PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN','PEROTTINO_PROJECT_ROLE_POLICY_ARN'].map(key=>
      f=>{f.task.containerDefinitions[0].environment.find(v=>v.name===key).value+='-other';}),
    f=>{f.roles.ApplicationCodeBuildRole.Path='/factory/'+scope+'/';},
  ]) {
    const f=fixture();
    mutate(f);
    await assert.rejects(smoke(target,f.aws),/mismatch/);
    assert.equal(f.simulations.length,0);
  }
  const f=fixture();
  const report=await smoke(target,f.aws);
  for(const [name,service] of Object.entries({ ApplicationEcsExecutionRole:'ecs-tasks',ApplicationEcsTaskRole:'ecs-tasks',
    ApplicationCodeBuildRole:'codebuild',ApplicationStatesRole:'states' })) {
    const requests=f.simulations.filter(s=>s.PolicySourceArn===f.roles.WorkerRole.Arn &&
      s.ActionNames.includes('iam:PassRole') && s.ResourceArns[0]===f.roles[name].Arn);
    assert.deepEqual(requests.map(r=>r.ContextEntries.find(c=>c.ContextKeyName==='iam:PassedToService').ContextKeyValues[0]),
      [service+'.amazonaws.com','lambda.amazonaws.com']);
    assert.ok(report.results.some(r=>r.check==='wrong service for '+purpose[name] && r.expect==='deny' && r.outcome==='pass'));
  }
});

test('DNS evidence requires an explicit, matching zone and a verified native namespace',async()=>{
  const absent=await smoke({...target,zoneId:undefined},fixture().aws);
  assert.equal(absent.evidenceDigest,null);
  assert.deepEqual(absent.results.filter(r=>r.unavailable==='MissingZone').map(r=>r.check),
    ['application zone discovery','application record create','application record update','application record delete']);
  const unconfigured=fixture();
  const worker=unconfigured.task.containerDefinitions[0];
  worker.environment=worker.environment.filter(v=>v.name!=='PEROTTINO_PROJECT_ZONE_ID');
  const missingZone=await smoke(target,unconfigured.aws);
  assert.equal(missingZone.worker.zoneIdHash,null);
  assert.equal(missingZone.evidenceDigest,null);
  assert.equal(missingZone.results.filter(r=>r.unavailable==='MissingZone').length,4);
  assert.ok(!unconfigured.simulations.some(s=>s.ActionNames.includes('route53:ListResourceRecordSets')));
  await assert.rejects(smoke({...target,zoneId:'ZDIFFERENT'},fixture().aws),/application zone/);
  const f=fixture();
  const env=f.task.containerDefinitions[0].environment;
  const prefix=env.find(v=>v.name==='PEROTTINO_PROJECT_DNS_RECORD_PREFIX');
  prefix.value='app-000000000000-';
  await assert.rejects(smoke(target,f.aws),/DNS record namespace/);
  env.splice(env.indexOf(prefix),1);
  const missingRecords=await smoke(target,f.aws);
  assert.equal(missingRecords.results.filter(r=>r.unavailable==='MissingNativeRecords').length,3);
  assert.ok(missingRecords.results.some(r=>r.check==='application zone discovery' && r.outcome==='pass'));
  const report=await smoke(target,fixture().aws);
  for(const phase of ['create','update','delete']) {
    assert.ok(report.results.some(r=>r.check==='application record '+phase && r.expect==='allow' && r.outcome==='pass'));
    assert.ok(report.results.some(r=>r.check==='reserved alias 1 '+phase && r.expect===(phase==='create'?'allow':'deny') && r.outcome==='pass'));
  }
  for(const check of ['certificate validation','child delegation','nested child record','mixed record batch','unrelated child record','parent DNS'])
    assert.ok(report.results.some(r=>r.role==='WorkerRole' && r.check===check && r.expect==='deny' && r.outcome==='pass'));
  assert.ok(!JSON.stringify(report).includes(domain));
});

test('direct DNS protects each inventoried name and closes legacy pass-role access',async()=>{
  const f=fixture(true), env=f.task.containerDefinitions[0].environment;
  const row=env.find(v=>v.name==='PEROTTINO_PROJECT_DNS_CREATE_ONLY');
  row.name='PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS';
  row.value=JSON.stringify(['reserved.'+domain,'status.'+domain]);
  const report=await smoke(target,f.aws);
  assert.equal(report.mismatch,0);
  for(const check of ['protected record 1 create','protected record 2 update','protected record 1 delete',
    'legacy DNS pass role','zone apex','child delegation','mixed record batch','unowned API v2 deletion',
    'protected table tag','protected tag removal'])
    assert.ok(report.results.some(r=>r.role==='WorkerRole' && r.check===check && r.expect==='deny' && r.outcome==='pass'),check);
  for(const check of ['nested child record','application record update','API v2 creation','API v2 routes'])
    assert.ok(report.results.some(r=>r.role==='WorkerRole' && r.check===check && r.expect==='allow' && r.outcome==='pass'),check);
  assert.ok(!JSON.stringify(report).includes(domain));
  for (const name of ['PEROTTINO_PROJECT_DNS_CREATE_ONLY','PEROTTINO_PROJECT_DNS_ROLE_ARN','PEROTTINO_PROJECT_DNS_STACK_PREFIX']) {
    env.push({name,value:'[]'});
    await assert.rejects(smoke(target,f.aws),/DNS record namespace/);
    env.pop();
  }
  row.value='["outside.example.test"]';
  await assert.rejects(smoke(target,f.aws),/DNS record namespace/);
});

test('the employee API cannot substitute for a failed worker call or prove safe native retirement',async()=>{
  const f=fixture();
  const actions=['cloudformation:ListStacks','ecs:DescribeTaskDefinition','ecs:CreateService','ecs:UpdateService',
    'ecs:RunTask','lambda:CreateEventSourceMapping','lambda:UpdateEventSourceMapping','lambda:DeleteEventSourceMapping',
    'route53:ListResourceRecordSets'];
  const report=await smoke(target,async(...args)=>{
    const data=await f.aws(...args);
    if (args[2].PolicySourceArn!==f.roles.WorkerRole.Arn) return data;
    for(const row of data.EvaluationResults) {
      if(!actions.includes(row.EvalActionName) || row.EvalDecision!=='allowed') continue;
      row.EvalDecision='explicitDeny';
      if(row.ResourceSpecificResults) row.ResourceSpecificResults[0].EvalResourceDecision='explicitDeny';
      (row.ResourceSpecificResults?.[0]??row).PermissionsBoundaryDecisionDetail.AllowedByPermissionsBoundary=false;
    }
    return data;
  });
  assert.deepEqual(report.results.filter(r=>r.path==='worker' && r.outcome==='mismatch' && r.boundary===false)
    .map(r=>r.action).sort(),actions.sort());
  assert.ok(!report.results.some(r=>r.path==='api' && r.expect==='allow'));
  for (const action of ['ecs:CreateService','lambda:CreateEventSourceMapping','ecs:DeregisterTaskDefinition'])
    assert.ok(report.results.some(r=>r.path==='api' && r.action===action && r.expect==='deny' && r.outcome==='pass'));
  assert.ok(report.results.some(r=>r.path==='worker' && r.action==='ecs:DeregisterTaskDefinition' && r.expect==='deny' && r.outcome==='pass'));
  assert.ok(report.results.some(r=>r.path==='worker' && r.action==='ecs:DeregisterTaskDefinition' && r.expect==='allow' &&
    r.outcome==='incomplete' && r.unavailable==='NoResourceScope'));
});

test('service placement binds the selected subnets without fabricating RunTask conditions',async()=>{
  const f=fixture(), subnetIds=['subnet-abcde321','subnet-11223344'];
  await assert.rejects(smoke({...target,subnetIds:['*']},f.aws),/subnet/);
  await assert.rejects(smoke({...target,subnetIds:[subnetIds[0],subnetIds[0]]},f.aws),/subnet/);
  assert.equal(f.calls.length,0);
  const report=await smoke({...target,subnetIds},f.aws);
  for (const probe of f.simulations.filter(s=>s.PolicySourceArn===f.roles.WorkerRole.Arn)) {
    const subnets=probe.ContextEntries.find(e=>e.ContextKeyName==='ecs:subnet');
    if(probe.ActionNames.includes('ecs:RunTask')) assert.equal(subnets,undefined);
    if(probe.ActionNames.some(a=>['ecs:CreateService','ecs:UpdateService'].includes(a)))
      assert.deepEqual(subnets.ContextKeyValues,subnetIds);
  }
  assert.doesNotMatch(JSON.stringify(report),/subnet-/);
  await assert.rejects(smoke({...target,expectedEvidenceDigest:report.evidenceDigest},f.aws),/expected digest/);
});

test('an older stack with no pre-installed application roles cannot pass their checks',async()=>{
  const f=fixture();
  const appEnv=Object.values(appRoles).map(k=>'PEROTTINO_PROJECT_'+k+'_ROLE_ARN');
  const worker=f.task.containerDefinitions[0];
  worker.environment=worker.environment.filter(v=>!appEnv.includes(v.name));
  for(const id of Object.keys(appRoles)) {
    delete f.roles[id];
    f.stack.Outputs=f.stack.Outputs.filter(r=>r.OutputKey!==id+'Arn');
  }
  const report=await smoke(target,f.aws);
  assert.equal(report.results.filter(r=>r.unavailable==='MissingApplicationRole' &&
    r.role==='WorkerRole' && r.action==='iam:PassRole' && r.outcome==='incomplete').length,4);
});
