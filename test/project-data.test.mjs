import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDataStatements, projectDatabasePrefix } from '../infra/project-data.mjs';
import { projectDeploymentAccess } from '../infra/project-permissions.mjs';

const config = { account:'111111111111', region:'us-east-1', scope:'11111111-1111-4111-8111-111111111111-dev', factoryScopedNames:true };
const deployment = projectDeploymentAccess(config);
const options = { ...config, tags:deployment.tags };
const statements = projectDataStatements(options);
const name = projectDatabasePrefix(config.scope) + 'demo';
const arn = (service, path) => 'arn:aws:' + service + ':' + config.region + ':' + config.account + ':' + path;
const tags = kind => Object.fromEntries(Object.entries(options.tags).map(([k,v])=>['aws:'+kind+'Tag/'+k,v]));
const request = tags('Request'), owned = tags('Resource');
const create = { ...request, 'aws:RequestedRegion':config.region };
const glob = (pattern, value) => new RegExp('^'+pattern.replaceAll('.', '[.]').replaceAll('*','.*')+'$').test(value);

// Evaluate allows and explicit denies emitted by this module against synthetic AWS
// context entries. Fail the fixture on any unexpected condition operator.
function allowed(action, resource, context = {}, rules = statements) {
  const matches = rules.filter(s => [s.Action].flat().some(pattern=>glob(pattern,action)) &&
    [s.Resource].flat().some(r=>glob(r, resource)) && Object.entries(s.Condition ?? {}).every(([op, expected]) =>
      Object.entries(expected).every(([k, v]) => {
        if (op === 'StringNotEquals') return context[k]!==v;
        if (op === 'Null') return (context[k] === undefined) === (v === 'true');
        assert.match(op,/^(StringEquals|Bool)(IfExists)?$/);
        if (op.endsWith('IfExists') && context[k] === undefined) return true;
        return [v].flat().includes(context[k]);
      })));
  return matches.some(s=>s.Effect==='Allow') && !matches.some(s=>s.Effect==='Deny');
}

test('data permissions reject malformed scope, account, region and attribution', () => {
  for (const change of [{account:'*'},{region:'*'},{scope:'*'},{tags:{}},
    {tags:{...options.tags,'perottino:purpose':'company-state'}}]) {
    assert.throws(()=>projectDataStatements({...options,...change}));
  }
  for (const scope of [config.scope, config.scope+'elopment', config.scope+'-another-region']) {
    const id = projectDatabasePrefix(scope)+'demo-instance-1';
    assert.ok(id.length <= 63);
    assert.match(id,/^[a-z][a-z0-9-]*$/);
  }
  assert.notEqual(projectDatabasePrefix(config.scope+'1'),projectDatabasePrefix(config.scope+'2'));
  assert.ok(statements.every(s=>[s.Action].flat().every(a=>(!a.includes('*')||['cognito-idp:*','elasticfilesystem:Describe*','rds:DescribeDB*'].includes(a)) && !a.startsWith('iam:'))));
});

test('regional discovery does not grant access to customer data or secrets', () => {
  const regional = { 'aws:RequestedRegion':config.region };
  for (const action of ['cognito-idp:ListUserPools','rds:DescribeDBEngineVersions','rds:DescribeOrderableDBInstanceOptions']) {
    assert.ok(allowed(action,'*',regional));
    assert.ok(!allowed(action,'*',{ 'aws:RequestedRegion':'us-west-2' }));
  }
  for (const action of ['cognito-idp:ListUsers', 'secretsmanager:GetSecretValue', 'rds:DescribeDBLogFiles']) {
    assert.ok(!allowed(action,'*',regional));
  }
});

test('both worker and runtime DynamoDB grants include indexes of namespaced tables', () => {
  const role = 'arn:aws:iam::111111111111:role/workload';
  for (const rules of [deployment.runtimeStatements, deployment.workerStatements(role)]) {
    for (const op of ['dynamodb:Query','dynamodb:Scan']) {
      assert.ok(allowed(op,arn('dynamodb','table/'+deployment.prefix+'sample/index/email'),{},rules));
      assert.ok(!allowed(op,arn('dynamodb','table/State/index/email'),{},rules));
    }
  }
});

test('Cognito clients require an owned pool and replacement tags cannot change ownership', () => {
  const pool = arn('cognito-idp','userpool/us-east-1_Example');
  assert.ok(allowed('cognito-idp:CreateUserPool','*',create));
  assert.ok(!allowed('cognito-idp:CreateUserPool','*',request));
  assert.ok(!allowed('cognito-idp:CreateUserPool','*',{...create,'aws:RequestedRegion':'eu-west-1'}));
  const creationTarget=arn('cognito-idp','userpool/*');
  assert.ok(allowed('cognito-idp:TagResource',creationTarget,create));
  for (const key of Object.keys(request)) {
    assert.ok(!allowed('cognito-idp:TagResource',creationTarget,{...create,[key]:undefined}));
    assert.ok(!allowed('cognito-idp:UpdateUserPool',pool,{...owned,...create,[key]:'other'}));
  }
  const update = { ...create, ...owned };
  assert.ok(allowed('cognito-idp:TagResource',pool,update));
  assert.ok(!allowed('cognito-idp:UntagResource',pool,update));
  for (const key of [...Object.keys(request), ...Object.keys(owned)]) {
    for (const value of [undefined, 'foreign']) {
      assert.ok(!allowed('cognito-idp:TagResource',pool,{ ...update, [key]:value }),key);
    }
  }
  assert.ok(!allowed('cognito-idp:TagResource',pool,create));
  assert.ok(!allowed('cognito-idp:UntagResource',pool,create));
  assert.ok(allowed('cognito-idp:CreateUserPoolDomain',pool,owned));
  assert.ok(!allowed('cognito-idp:CreateUserPoolDomain',pool,create));
  assert.ok(!allowed('cognito-idp:UpdateUserPool',pool,owned));
  assert.ok(!allowed('cognito-idp:UpdateUserPool',pool,create));
  assert.ok(allowed('cognito-idp:UpdateUserPool',pool,{...owned,...request}));
  for (const op of ['CreateUserPoolClient','UpdateUserPoolClient','DeleteUserPoolClient','DeleteUserPool']) {
    assert.ok(allowed('cognito-idp:'+op,pool,owned));
    assert.ok(!allowed('cognito-idp:'+op,pool,create));
    assert.ok(!allowed('cognito-idp:'+op,pool,{...owned,'aws:ResourceTag/factory:s':'foreign'}));
  }
});

test('only tagged encrypted EFS creation and IAM-authenticated endpoints are available', () => {
  const fs = arn('elasticfilesystem','file-system/fs-123');
  assert.ok(allowed('elasticfilesystem:CreateFileSystem','*',{...create,'elasticfilesystem:Encrypted':'true'}));
  assert.ok(!allowed('elasticfilesystem:CreateFileSystem','*',create));
  assert.ok(!allowed('elasticfilesystem:TagResource',fs,create));
  assert.ok(allowed('elasticfilesystem:TagResource',fs,{...create,'elasticfilesystem:CreateAction':'CreateFileSystem'}));
  assert.ok(!allowed('elasticfilesystem:CreateAccessPoint',fs,create));
  assert.ok(allowed('elasticfilesystem:CreateAccessPoint',fs,{...create,...owned}));
  for (const op of ['elasticfilesystem:CreateMountSession','elasticfilesystem:ClientWrite','elasticfilesystem-endpoint:ClientMount']) {
    assert.ok(allowed(op,fs,owned));
    assert.ok(!allowed(op,fs,create));
  }
  for (const op of ['CreateMountTarget','ModifyMountTargetSecurityGroups','ClientRootAccess','PutFileSystemPolicy']) {
    assert.ok(!allowed('elasticfilesystem:'+op,fs,owned));
  }
});

test('project secrets have their own ARN path, require tags, and cannot be replicated or change other secrets', () => {
  const id = arn('secretsmanager','secret:/factory/'+config.scope+'/projects/db-123456');
  const other = id.replace('/projects/','/payment-methods/');
  assert.ok(allowed('secretsmanager:CreateSecret',id,request));
  assert.ok(!allowed('secretsmanager:CreateSecret',id,{...request,'secretsmanager:AddReplicaRegions':'us-west-2'}));
  assert.ok(!allowed('secretsmanager:TagResource',id,{...request,...owned,'aws:ResourceTag/factory:s':'foreign'}));
  for (const op of ['GetSecretValue','PutSecretValue','DeleteSecret']) {
    assert.ok(allowed('secretsmanager:'+op,id,owned));
    assert.ok(!allowed('secretsmanager:'+op,id,request));
    assert.ok(!allowed('secretsmanager:'+op,other,owned));
  }
  for (const op of ['TagResource','CreateSecret','PutResourcePolicy','ReplicateSecretToRegions']) {
    assert.ok(!allowed('secretsmanager:'+op,other,{...owned,...request}));
  }
});

test('Aurora PostgreSQL Express stays out of existing VPCs, subnet groups and ordinary DB instances', () => {
  const cluster = arn('rds','cluster:'+name), instance = arn('rds','db:'+name+'-instance-1');
  const setup = { ...request, 'rds:DatabaseEngine':'aurora-postgresql','rds:StorageEncrypted':'true',
    'rds:VpcNetworkingEnabled':'false', 'rds:DatabaseClass':'db.serverless' };
  const make = 'rds:CreateDBCluster', add = 'rds:CreateDBInstance';
  assert.ok(allowed(make,cluster,setup));
  for(const delta of [{'rds:VpcNetworkingEnabled':'true'}, {'rds:VpcNetworkingEnabled':undefined},
    {'rds:StorageEncrypted':'false'}, {'rds:DatabaseEngine':'aurora-mysql'}, {'aws:RequestTag/factory:s':'foreign'}]) {
    assert.ok(!allowed(make,cluster,{...setup,...delta}));
  }
  assert.ok(!allowed(make,arn('rds','subgrp:default'),setup));
  assert.ok(!allowed(make,arn('rds','cluster:existing'),setup));
  assert.ok(allowed(add,cluster,setup));
  assert.ok(allowed(add,instance,setup));
  assert.ok(!allowed(add,instance,{...setup,'rds:DatabaseClass':'db.r5.large'}));
  assert.ok(!allowed(add,instance,{...setup,'rds:Vpc':'true'}));
  assert.ok(!allowed(add,instance,{...setup,'rds:PubliclyAccessible':'true'}));
  assert.ok(!allowed(add,arn('rds','cluster:existing'),setup));
  assert.ok(!allowed('rds:EnableVpcNetworking',cluster,owned));
  assert.ok(!allowed('rds:ModifyDBCluster',cluster,owned));
  assert.ok(allowed('rds:DeleteDBCluster',cluster,owned));
  assert.ok(!allowed('rds:DeleteDBCluster',cluster,request));
  assert.ok(!allowed('rds:DeleteDBInstance',arn('rds','db:existing'),owned));
  const user = arn('rds-db','dbuser:cluster-ABC/postgres');
  assert.ok(allowed('rds-db:connect',user,owned));
  assert.ok(!allowed('rds-db:connect',user,request));
});
