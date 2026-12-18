import assert from 'node:assert/strict';
import test from 'node:test';
import { projectBoundaryStatements, projectPassRoleStatements, projectRoleStatements } from '../infra/project-roles.mjs';
import { projectDeploymentAccess } from '../infra/project-permissions.mjs';

const account = '111111111111', region = 'us-east-1', project = '11111111-1111-4111-8111-111111111111';
const scope = project + '-dev', factoryScopedNames = true;
const deployment = { account, region, scope, factoryScopedNames };
const { prefix, tags, runtimeStatements } = projectDeploymentAccess(deployment);
const path = '/factory/' + scope + '/work/';
const boundaryArn = 'arn:aws:iam::' + account + ':policy/FactoryBoundary';
const policyArn = 'arn:aws:iam::' + account + ':policy/factory/' + scope + '/perottino-co-dev-application-runtime-1234567890abcdef';
const settings = { ...deployment, prefix, tags, runtimeStatements, boundaryArn, policyArn };
const arn = 'arn:aws:iam::' + account + ':role' + path;

test('the employee provisions boundary-scoped roles and can only pass them by service', () => {
  const provision=projectRoleStatements(settings), worker=projectPassRoleStatements(settings);
  const grant=action=>provision.find(s=>[s.Action].flat().includes('iam:'+action));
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
  assert.ok(provision.every(s=>s.Resource===arn+prefix+'????????'));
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
