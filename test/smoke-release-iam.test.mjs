import assert from 'node:assert/strict';
import test from 'node:test';
import { smoke } from '../scripts/smoke-release-iam.mjs';

const account = '111111111111', region = 'eu-west-1', release = 'b'.repeat(40);
const project = '11111111-1111-4111-8111-111111111111';
const scope = project + '-staging';
const target = { account, region, scope, stack: 'example-company-runtime', release };
const purpose = { WorkerRole:'employee-runtime', ManagerRole:'employee-api', ProjectRuntimeRole:'project-runtime' };

function fixture(guarded = false) {
  const calls = [], simulations = [];
  const prefix = guarded ? 'factory-' + scope + '-r-work-' : 'org-staging-app-';
  const path = '/factory/' + scope + '/';
  const stackId = 'arn:aws:cloudformation:' + region + ':' + account + ':stack/' + target.stack + '/unique';
  const toTags = values => Object.entries(values).map(([Key,Value])=>({Key,Value}));
  const tags = { 'factory:s':scope,'factory:last-source-commit':release,'factory:managed-by':'engineering-factory',
    'factory:project-id':project,'factory:environment':'staging','perottino:assessment':scope };
  const roles = Object.fromEntries(Object.entries(purpose).map(([id,label],i)=>{
    const name = 'physical-' + id;
    return [id,{ RoleName:name, Path:path, Arn:'arn:aws:iam::'+account+':role'+path+name,
      RoleId:'AROA' + String(i).repeat(17), Tags:toTags({...tags,Name:'org-staging-'+label}),
      PermissionsBoundary:{PermissionsBoundaryArn:'arn:aws:iam::'+account+':policy/release-boundary'} }];
  }));
  const stack = { StackId:stackId, StackName:target.stack, StackStatus:'UPDATE_COMPLETE', Tags:toTags(tags),
    Outputs:Object.entries({ProjectResourcePrefix:prefix, ClusterName:'private-employees', StateTableName:'private-state',
      HostedBrokerRoleArn:roles.ManagerRole.Arn,
      ProjectRuntimeRoleArn:roles.ProjectRuntimeRole.Arn}).map(([OutputKey,OutputValue])=>({OutputKey,OutputValue})) };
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
        return {StackResourceSummaries:Object.entries(roles).map(([LogicalResourceId,r])=>({
          LogicalResourceId,ResourceType:'AWS::IAM::Role',PhysicalResourceId:r.RoleName }))};
      case 'iam:get-role':
        return {Role:Object.values(roles).find(r=>r.RoleName===input.RoleName)};
      case 'iam:simulate-principal-policy': break;
      default: assert.fail('Unexpected operation ' + operation);
    }
    simulations.push(input);
    assert.deepEqual(Object.keys(input).sort(), ['ActionNames','ContextEntries','PolicySourceArn','ResourceArns']);
    const role = Object.keys(roles).find(k=>roles[k].Arn===input.PolicySourceArn);
    assert.ok(role);
    const context = Object.fromEntries(input.ContextEntries.map(c=>[c.ContextKeyName,c.ContextKeyValues]));
    const [resource] = input.ResourceArns;
    assert.deepEqual(context['aws:RequestedRegion'],[region]);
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
    if (input.ActionNames.includes('route53:ChangeResourceRecordSets')) {
      assert.deepEqual(context['route53:ChangeResourceRecordSetsActions'],['UPSERT']);
    }
    return {EvaluationResults:input.ActionNames.map(action=>{
      const deny = action==='route53:ChangeResourceRecordSets' || resource.includes('unrelated-smoke') || resource.includes('/private-') ||
        context['aws:RequestTag/perottino:purpose']?.[0]==='unrelated' || context['aws:ResourceTag/factory:s']?.[0]==='unrelated' ||
        action==='cognito-idp:TagResource' && !resource.endsWith('userpool/*') && !context['aws:ResourceTag/factory:s'] ||
        action==='ecs:DeregisterTaskDefinition' && role!=='ManagerRole' ||
        action==='cognito-idp:DeleteUserPool' || action==='lambda:UntagResource' ||
        context['lambda:FunctionArn']?.[0].includes('unrelated-smoke') ||
        role==='WorkerRole' && ['ecs:CreateService','lambda:CreateEventSourceMapping'].includes(action);
      const decision = deny ? 'implicitDeny':'allowed';
      return { EvalActionName:action,EvalDecision:decision,MatchedStatements:['private-policy'],
        EvalResourceName:resource==='*'?'*':'arn-template',
        ...(resource==='*' && {PermissionsBoundaryDecisionDetail:{AllowedByPermissionsBoundary:true}}),
        ...(resource!=='*' && {ResourceSpecificResults:[{EvalResourceName:resource,EvalResourceDecision:decision,
          PermissionsBoundaryDecisionDetail:{AllowedByPermissionsBoundary:true}}]}) };
    })};
  }
  return {aws, roles, stack, calls, simulations, prefix};
}

test('only read operations simulate scoped workflows on the three deployed identities in both naming modes',async ()=>{
  for (const guarded of [false,true]) {
    const f=fixture(guarded);
    const report=await smoke(target,f.aws);
    assert.equal(report.incomplete,0);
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
    for (const role of Object.keys(purpose))
      assert.deepEqual(one('ecs:DeregisterTaskDefinition',role).ResourceArns,['*']);
    assert.deepEqual(one('ecs:DeleteTaskDefinitions').ResourceArns,one('ecs:RegisterTaskDefinition').ResourceArns);
    assert.ok(one('dynamodb:DeleteTable').ResourceArns[0].endsWith('/private-state'));
    assert.deepEqual(one('secretsmanager:ListSecrets').ResourceArns,['*']);
    assert.deepEqual(one('cognito-idp:DescribeUserPoolDomain').ResourceArns,['*']);
    assert.equal(one('route53:ListResourceRecordSets'),undefined);
    assert.ok(one('dynamodb:Query').ResourceArns[0].endsWith(f.prefix+'test/index/status'));
    for (const [role,createAction] of [['WorkerRole','CreateCluster'],['ManagerRole','CreateService']]) {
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
    assert.ok(one('lambda:CreateEventSourceMapping','ManagerRole').ContextEntries.some(c=>
      c.ContextKeyName==='aws:RequestTag/perottino:integration' && c.ContextKeyValues[0]==='sqs-lambda'));
    assert.ok(one('sqs:ReceiveMessage','ProjectRuntimeRole'));
    assert.equal(f.calls.filter(c=>c==='get-role').length,6);
  }
});

test('an explicit boundary denial blocks readiness even if registration and deletion work',async ()=>{
  const f=fixture();
  const report=await smoke(target,async (...args)=>{
    const data=await f.aws(...args);
    const row=data.EvaluationResults?.[0];
    if(row?.EvalActionName==='ecs:DeregisterTaskDefinition' && args[2].PolicySourceArn===f.roles.ManagerRole.Arn) {
      row.EvalDecision='explicitDeny';
      row.PermissionsBoundaryDecisionDetail={AllowedByPermissionsBoundary:false};
    }
    return data;
  });
  assert.equal(report.mismatch,1);
  assert.deepEqual(report.results.filter(r=>r.outcome==='mismatch'),[{role:'ManagerRole',check:'revision retirement',
    action:'ecs:DeregisterTaskDefinition',expect:'allow',decision:'explicitDeny',outcome:'mismatch',boundary:false}]);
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
    if(r.EvalActionName==='lambda:ListEventSourceMappings') r.MissingContextValues=['aws:SourceVpc'];
    if(r.EvalActionName==='ecs:DescribeTaskDefinition') data.IsTruncated=true;
    if(r.EvalActionName==='ecs:RegisterTaskDefinition') r.ResourceSpecificResults[0].EvalResourceName='different';
    if(r.EvalActionName==='ecs:TagResource' && r.ResourceSpecificResults[0]?.EvalResourceName.includes('task-definition/')) throw Object.assign(new Error('private details'),{code:'InvalidInput'});
    return data;
  });
  assert.equal(report.mismatch,1);
  assert.equal(report.results.find(r=>r.outcome==='mismatch').boundary,false);
  assert.equal(report.incomplete,5);
  assert.deepEqual(report.results.flatMap(r=>r.missing??[]).sort(),['aws:PrincipalOrgID','aws:SourceVpc']);
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

test('a positive result requires consistent evidence from the attached permissions boundary',async()=>{
  const f=fixture();
  const report=await smoke(target,async (...args)=>{
    const data=await f.aws(...args);
    const row=data.EvaluationResults?.[0];
    if(row?.EvalDecision==='allowed' && row.EvalActionName==='ecs:DeregisterTaskDefinition')
      delete row.PermissionsBoundaryDecisionDetail;
    if(row?.EvalActionName==='ecs:RegisterTaskDefinition')
      row.PermissionsBoundaryDecisionDetail={AllowedByPermissionsBoundary:false};
    return data;
  });
  assert.equal(report.mismatch,0);
  assert.deepEqual(report.results.filter(r=>r.outcome==='incomplete').map(r=>r.action),
    ['ecs:RegisterTaskDefinition','ecs:DeregisterTaskDefinition']);
});
