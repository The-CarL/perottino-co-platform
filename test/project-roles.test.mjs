import assert from 'node:assert/strict';
import test from 'node:test';
import { projectBoundaryStatements, projectPassRoleStatements, projectRoleStatements } from '../infra/project-roles.mjs';
import { projectDeploymentAccess } from '../infra/project-permissions.mjs';
import { createProjectRoles } from '../src/project-roles.mjs';

const account = '111111111111', region = 'us-east-1', project = '11111111-1111-4111-8111-111111111111';
const scope = project + '-dev', factoryScopedNames = true;
const deployment = { account, region, scope, factoryScopedNames };
const { prefix, tags, runtimeStatements } = projectDeploymentAccess(deployment);
const path = '/factory/' + scope + '/work/';
const boundaryArn = 'arn:aws:iam::' + account + ':policy/FactoryBoundary';
const policyArn = 'arn:aws:iam::' + account + ':policy/factory/' + scope + '/perottino-co-dev-application-runtime-1234567890abcdef';
const settings = { ...deployment, prefix, tags, runtimeStatements, boundaryArn, policyArn };
const baseTags = { ...tags, 'factory:managed-by':'engineering-factory','factory:provenance-version':'1',
  'factory:source-repo':'org/projects','factory:repo-name':'projects','factory:project-name':'company',
  'factory:owner':'example','factory:project-id': project, 'factory:environment':'dev' };
const env = { AWS_REGION:region, PEROTTINO_SCOPE:scope, PEROTTINO_PROJECT_AWS_PREFIX:prefix,
  PEROTTINO_PROJECT_AWS_TAGS:JSON.stringify(baseTags), PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN:boundaryArn,
  PEROTTINO_PROJECT_ROLE_POLICY_ARN:policyArn };
const input = { name:'website', service:'lambda', operation:'ensure', agentId:'employee-7', requestId:'test-123',
  branch:'feature/site', author:'Test Author', commit:'a'.repeat(40) };
const arn = 'arn:aws:iam::' + account + ':role' + path;
const error = name => Object.assign(new Error('provider detail'),{name});

function fixture() {
  const mock = { calls:[], managed:[], inline:[], fail:null };
  const iam = { async send(command) {
    const { RoleName, Tags, PermissionsBoundary, AssumeRolePolicyDocument, PolicyArn } = command.input;
    const op = command.constructor.name.replace(/Command$/,'');
    mock.calls.push([op,command.input]);
    mock.fail?.(op);
    if (op === 'CreateRole') {
      if (mock.role) throw error('EntityAlreadyExistsException');
      mock.role = { RoleName, Arn:arn+RoleName, Path:command.input.Path, RoleId:'AROA12345678901234567',
        PermissionsBoundary:{ PermissionsBoundaryArn:PermissionsBoundary }, Tags,
        AssumeRolePolicyDocument:encodeURIComponent(AssumeRolePolicyDocument) };
      return { Role:mock.role };
    }
    if (!mock.role) throw error('NoSuchEntityException');
    assert.equal(RoleName,mock.role.RoleName);
    if (op === 'GetRole') return { Role:mock.role };
    if (op === 'ListRolePolicies') return { PolicyNames:mock.inline };
    if (op === 'ListAttachedRolePolicies') return { AttachedPolicies:mock.managed, IsTruncated:mock.truncated };
    if (op === 'AttachRolePolicy') { mock.managed=[{PolicyArn}]; return {}; }
    if (op === 'DetachRolePolicy') { assert.deepEqual(mock.managed,[{PolicyArn}]); mock.managed=[];return {}; }
    if (op === 'DeleteRole') { assert.equal(mock.managed.length,0);mock.role=null;return {}; }
    assert.fail(op);
  } };
  mock.use=createProjectRoles(env,{iam,pause:async()=>{}});
  return mock;
}

test('the manager only provisions fixed-boundary roles and the employee can only pass them by service', () => {
  const manager=projectRoleStatements(settings), worker=projectPassRoleStatements(settings);
  const grant=action=>manager.find(s=>[s.Action].flat().includes('iam:'+action));
  assert.deepEqual(grant('CreateRole').Condition.ArnEquals,{'iam:PermissionsBoundary':boundaryArn});
  for (const action of ['AttachRolePolicy','DetachRolePolicy']) assert.deepEqual(grant(action).Condition.ArnEquals,
    {'iam:PermissionsBoundary':boundaryArn,'iam:PolicyARN':policyArn});
  for (const [k,v] of Object.entries(tags)) {
    assert.equal(grant('CreateRole').Condition.StringEquals['aws:RequestTag/'+k],v);
    assert.equal(grant('TagRole').Condition.StringEqualsIfExists['aws:ResourceTag/'+k],v);
    for(const action of ['AttachRolePolicy','DetachRolePolicy','DeleteRole']) {
      assert.equal(grant(action).Condition.StringEquals['aws:ResourceTag/'+k],v);
    }
  }
  for(const action of ['UpdateAssumeRolePolicy','PutRolePolicy','CreatePolicy','PutRolePermissionsBoundary',
    'DeleteRolePermissionsBoundary','UntagRole','PassRole']) assert.equal(grant(action),undefined,action);
  assert.ok(manager.every(s=>s.Resource===arn+prefix+'????????'));
  assert.ok(worker.every(s=>s.Action==='iam:PassRole' && s.Resource.startsWith(arn+prefix)));
  for(const [code,principal] of [['l','lambda'],['e','ecs-tasks'],['b','codebuild'],['s','states']]) {
    const rule=worker.find(s=>s.Resource===arn+prefix+code+'???????');
    assert.deepEqual(rule?.Condition,{StringEquals:{'iam:PassedToService':principal+'.amazonaws.com'}});
  }
});

test('the approved application policy is limited to workload data, image pulls and log writes', () => {
  const statements=projectBoundaryStatements(settings);
  assert.deepEqual(statements.slice(0,runtimeStatements.length),runtimeStatements);
  assert.ok(JSON.stringify({ Version:'2012-10-17', Statement:statements }).length<=6144);
  const data = statements.at(-1);
  assert.deepEqual(data.Resource,[
    'arn:aws:elasticfilesystem:'+region+':'+account+':file-system/*',
    'arn:aws:rds-db:'+region+':'+account+':dbuser:cluster-*/app',
    'arn:aws:secretsmanager:'+region+':'+account+':secret:/factory/'+scope+'/projects/*',
  ]);
  for (const [k,v] of Object.entries(tags)) assert.equal(data.Condition.StringEquals['aws:ResourceTag/'+k],v);
  assert.equal(data.Condition.StringEquals['aws:ResourceTag/perottino:application'],'${aws:PrincipalTag/perottino:application}');
  assert.deepEqual(data.Action, ['elasticfilesystem:CreateMountSession','elasticfilesystem:ClientMount','elasticfilesystem:ClientWrite',
    'elasticfilesystem-endpoint:ClientMount','elasticfilesystem-endpoint:ClientWrite','rds-db:connect','secretsmanager:GetSecretValue']);
  for (const statement of statements.slice(runtimeStatements.length,-1)) {
    for (const action of [statement.Action].flat()) {
      assert.match(action,/^(logs:(CreateLogStream|PutLogEvents)|ecr:(GetAuthorizationToken|BatchGetImage|GetDownloadUrlForLayer|BatchCheckLayerAvailability))$/);
      if(action==='ecr:GetAuthorizationToken') assert.equal(statement.Condition.StringEquals['aws:RequestedRegion'],region);
      else for(const resource of [statement.Resource].flat()) assert.ok(resource.includes(prefix),resource);
    }
  }
  for(const bad of [{boundaryArn:'*'},{policyArn:boundaryArn},{policyArn:policyArn.replace(project,'other')},
    {policyArn:policyArn.replace('application-runtime','employee-network')},
    {policyArn:policyArn.replace('1234567890abcdef','*')},{prefix:'*'},{tags:{}},{scope:'*'},{account:'*'},{region:'*'}]) {
    assert.throws(()=>projectRoleStatements({...settings,...bad}),/Invalid/);
  }
  assert.throws(()=>createProjectRoles({...env,PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN:'*'}),/Invalid/);
});

test('the ECS execution role can pull owned application images and write task logs without deployment rights', () => {
  const grants = projectBoundaryStatements(settings);
  const actions = grants.flatMap(g => g.Action);
  const ecr = grants.find(g => [g.Action].flat().includes('ecr:BatchGetImage'));
  assert.deepEqual(ecr.Action, ['ecr:BatchCheckLayerAvailability','ecr:BatchGetImage','ecr:GetDownloadUrlForLayer']);
  assert.equal(ecr.Resource, 'arn:aws:ecr:' + region + ':' + account + ':repository/' + prefix + '*');
  for (const [key, value] of Object.entries(tags)) assert.equal(ecr.Condition.StringEquals['aws:ResourceTag/' + key], value);
  const streams = 'arn:aws:logs:' + region + ':' + account + ':log-group:/ecs/' + prefix + '*:log-stream:*';
  const logs = grants.find(g => [g.Resource].flat().includes(streams));
  assert.deepEqual(logs.Action, ['logs:CreateLogStream','logs:PutLogEvents']);
  assert.ok(!actions.some(a => /^(ecs:|iam:|ecr:Put|ecr:Upload|logs:Get)/.test(a)));
});

test('exact service trust, ownership and actor provenance survive ensure and retry',async()=>{
  for (const [service,principal,code] of [['lambda','lambda','l'],['ecs','ecs-tasks','e'],['codebuild','codebuild','b'],['states','states','s']]) {
    const mock=fixture();
    const first=await mock.use({...input,service});
    assert.equal(first.state,'ready');
    assert.equal(first.roleName.length,64);
    assert.ok(first.roleArn.startsWith(arn+prefix+code));
    assert.deepEqual(mock.managed,[{PolicyArn:policyArn}]);
    const options=mock.calls[0][1];
    const roleTags=Object.fromEntries(options.Tags.map(t=>[t.Key,t.Value]));
    assert.equal(roleTags['factory:source-commit'],input.commit);
    assert.equal(roleTags['factory:created-by'],input.agentId);
    assert.equal(roleTags['perottino:application'],input.name);
    for(const [k,v]of Object.entries(baseTags))assert.equal(roleTags[k],v);
    assert.equal(options.PermissionsBoundary,boundaryArn);
    assert.equal(options.Path,path);
    const trusted=JSON.parse(options.AssumeRolePolicyDocument).Statement;
    assert.equal(trusted.length,1);
    assert.deepEqual(trusted[0].Principal,{Service:principal+'.amazonaws.com'});
    assert.equal(trusted[0].Action,'sts:AssumeRole');
    if(service!=='lambda') {
      assert.equal(trusted[0].Condition.StringEquals['aws:SourceAccount'],account);
      assert.equal(trusted[0].Condition.ArnLike['aws:SourceArn'],service==='ecs' ?
        'arn:aws:ecs:'+region+':'+account+':*' : service==='states' ? 'arn:aws:states:'+region+':'+account+':stateMachine:'+prefix+'*' :
          'arn:aws:codebuild:'+region+':'+account+':project/'+prefix+'*');
    }
    assert.deepEqual(await mock.use({...input,service,requestId:'retry',commit:'b'.repeat(40)}),first);
    assert.equal(mock.calls.filter(([op])=>op==='AttachRolePolicy').length,1);
    assert.ok(!mock.calls.some(([op])=>/Update|Put|TagRole/.test(op)));
  }
});

test('an employee cannot provide a policy, principal, role path, other account or raw AWS operation',async()=>{
  const mock=fixture();
  for(const bad of [{service:'iam'},{service:'constructor'},{name:'../owner'},{name:'*'},{name:'X'.repeat(100)},
    {operation:'attach'},{operation:'delete'},{commit:'latest'},{author:'personal@example.com'},
    {boundaryArn},{roleArn:arn+'example'},{trust:{}},{policyArn},{path:'/admin/'},{branch:'data\nvalue'}]) {
    await assert.rejects(mock.use({...input,...bad}),{status:400});
  }
  assert.equal(mock.calls.length,0);
});

test('identity mismatch, hidden policies or drift cannot turn a name collision into ownership',async()=>{
  for(const change of [
    m=>m.role.Tags.splice(0,1), m=>m.role.Arn+='x', m=>m.role.Path='/',
    m=>m.role.PermissionsBoundary.PermissionsBoundaryArn=policyArn, m=>m.role.AssumeRolePolicyDocument='%xx',
    m=>m.role.AssumeRolePolicyDocument=JSON.stringify({ Statement:[{Principal:'*'}] }),
    m=>m.role.Tags.find(t=>t.Key==='perottino:role-key').Value='other',
    m=>m.managed.push({PolicyArn:boundaryArn}), m=>m.inline.push('extra'), m=>m.truncated=true,
  ]) {
    const mock=fixture(), original=await mock.use(input);
    change(mock);
    mock.calls=[];
    await assert.rejects(mock.use(input),{status:409});
    await assert.rejects(mock.use({...input,operation:'delete',roleId:original.roleId}),{status:409});
    assert.ok(!mock.calls.some(([op])=>/^(Detach|Attach|Delete)/.test(op)));
  }
});

test('attachment visibility is verified, unknown outcomes surface safely and physical IDs fence deletion',async()=>{
  const mock=fixture();
  let missing=true;
  mock.fail=op=>{if(op==='GetRole' && missing){missing=false;throw error('NoSuchEntityException');}};
  const created=await mock.use(input);
  const remove={name:input.name,service:input.service,agentId:input.agentId,requestId:'cleanup',operation:'delete'};
  await assert.rejects(mock.use({...remove,roleId:'AROA22222222222222222'}),{status:409});
  assert.equal(mock.managed.length,1);
  assert.deepEqual(await mock.use({...remove,roleId:created.roleId}),{...created,state:'deleted'});
  assert.equal(mock.role,null);
  assert.deepEqual(mock.calls.slice(-2).map(([op])=>op),['DetachRolePolicy','DeleteRole']);

  const retry=fixture();
  retry.fail=op=>{if(op==='AttachRolePolicy') throw error('TimeoutError');};
  await assert.rejects(retry.use(input),e=>e.status===503&&!e.message.includes('provider detail'));
  retry.fail=null;
  assert.equal((await retry.use(input)).state,'ready');
  retry.fail=op=>{if(op==='GetRole') throw error('AccessDeniedException');};
  await assert.rejects(retry.use(input),e=> {
    assert.equal(e.status,403);
    assert.equal(e.awsDenial.action,'iam:GetRole');
    assert.equal(e.awsDenial.reasonCode,'access_denied');
    assert.match(e.awsDenial.resourceId,/^aws-[a-f0-9]{16}$/);
    assert.doesNotMatch(JSON.stringify(e),/arn:aws|provider detail/);
    return true;
  });
});

test('bad role inputs receive deterministic safe field codes before calling IAM',async()=>{
  const mock=fixture();
  for(const [key,value,code] of [
    ['name','*','ROLE_NAME'],['service','iam','ROLE_SERVICE'],['operation','update','ROLE_OPERATION'],
    ['commit','latest','ROLE_COMMIT'],['branch','bad branch','ROLE_BRANCH'],
    ['author','person@example.test','ROLE_AUTHOR'],['operation','delete','ROLE_ID'],
  ]) await assert.rejects(mock.use({...input,[key]:value}),{status:400,code});
  assert.equal(mock.calls.length,0);
});
