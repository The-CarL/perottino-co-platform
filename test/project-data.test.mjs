import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDataStatements, projectDatabasePrefix } from '../infra/project-data.mjs';
import { projectDeploymentAccess, projectManagedPolicies } from '../infra/project-permissions.mjs';
import { workerInlineGuards } from '../infra/hosted.mjs';
import { allows } from './project-lifecycle-iam.mjs';

const config = { account:'111111111111', region:'us-east-1', scope:'11111111-1111-4111-8111-111111111111-dev', factoryScopedNames:true };
const deployment = projectDeploymentAccess(config);
const options = { ...config, tags:deployment.tags };
// Retain the service-specific module tests below as fixtures. Only the combined
// managed and inline policies establish what the employee identity can do.
const statements = projectDataStatements(options);
const worker = [
  ...workerInlineGuards(config, id => 'arn:aws:iam::'+config.account+':role/'+id),
  ...projectManagedPolicies(config).flatMap(p=>p.document.Statement),
];
const name = projectDatabasePrefix(config.scope) + 'demo';
const arn = (service, path) => 'arn:aws:' + service + ':' + config.region + ':' + config.account + ':' + path;
const tags = kind => Object.fromEntries(Object.entries(options.tags).map(([k,v])=>['aws:'+kind+'Tag/'+k,v]));
const request = tags('Request'), owned = tags('Resource');
const create = { ...request, 'aws:RequestedRegion':config.region };
const allowed = (action, resource, context = {}, rules = statements) => allows(rules, action, resource, context);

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
  const wildcards = statements.filter(s => s.Effect === 'Allow' && [s.Action].flat().some(a=>a.endsWith(':*')));
  assert.deepEqual(wildcards.map(s=>s.Action).sort(), ['cognito-idp:*','elasticfilesystem:*','rds:*']);
  for (const statement of wildcards) {
    assert.ok(![statement.Resource].flat().includes('*'));
    assert.deepEqual(statement.Condition.StringEquals, owned);
  }
  assert.ok(statements.every(s=>[s.Action].flat().every(a=>!a.startsWith('iam:'))));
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

test('worker and runtime can query their own DynamoDB indexes without accessing platform data', () => {
  const context = { ...owned, 'aws:RequestedRegion':config.region,'aws:ResourceAccount':config.account };
  for (const rules of [deployment.runtimeStatements, worker]) {
    for (const op of ['dynamodb:Query','dynamodb:Scan']) {
      assert.ok(allowed(op,arn('dynamodb','table/'+deployment.prefix+'sample/index/email'),context,rules));
      assert.ok(!allowed(op,arn('dynamodb','table/State/index/email'),context,rules));
    }
  }
});

test('the worker grant supports app data services and protects existing data, identities and secrets', () => {
  const regional = { 'aws:RequestedRegion':config.region, 'aws:ResourceAccount':config.account };
  const current = { ...regional,...owned };
  for (const action of ['cognito-idp:ListUserPools','rds:DescribeDBEngineVersions','rds:DescribeOrderableDBInstanceOptions'])
    assert.ok(allows(worker,action,'*',regional),action);
  for (const [action, resource] of [
    ['cognito-idp:CreateUserPoolClient',arn('cognito-idp','userpool/us-east-1_Example')],
    ['cognito-idp:DeleteUserPool',arn('cognito-idp','userpool/us-east-1_Example')],
    ['elasticfilesystem:UpdateFileSystem',arn('elasticfilesystem','file-system/fs-123')],
    ['elasticfilesystem:DeleteFileSystem',arn('elasticfilesystem','file-system/fs-123')],
    ['rds:ModifyDBCluster',arn('rds','cluster:'+name)],
    ['rds:DeleteDBInstance',arn('rds','db:'+name)],
    ['secretsmanager:GetSecretValue',arn('secretsmanager','secret:/factory/'+config.scope+'/projects/db-123456')],
  ]) {
    assert.ok(allows(worker,action,resource,current),action);
    if (action.startsWith('elasticfilesystem:'))
      assert.ok(!allows(worker,action,resource,{...regional,...request}),action);
    for (const extra of [{'aws:ResourceTag/factory:s':'foreign'},{'aws:ResourceTag/perottino:protected':'true'}])
      assert.ok(!allows(worker,action,resource,{...current,...extra}),action);
  }
  const outside = arn('secretsmanager','secret:/factory/'+config.scope+'/credentials/owner-123456');
  for (const op of ['GetSecretValue','PutSecretValue','DeleteSecret','TagResource','PutResourcePolicy'])
    assert.ok(!allows(worker,'secretsmanager:'+op,outside,{...current,...request}),op);
  const pool = arn('cognito-idp','userpool/us-east-1_Existing');
  for (const action of ['TagResource','UpdateUserPool','DeleteUserPool'])
    assert.ok(!allows(worker,'cognito-idp:'+action,pool,{...regional,...request}),action);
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
  assert.ok(allowed('elasticfilesystem:UpdateFileSystem',fs,owned));
  assert.ok(!allowed('elasticfilesystem:UpdateFileSystem',fs,request));
  assert.ok(!allowed('elasticfilesystem:CreateAccessPoint',fs,owned));
  for(const key of Object.keys(request)) {
    assert.ok(!allowed('elasticfilesystem:CreateAccessPoint',fs,{...owned,...request,[key]:undefined}));
  }
  for (const op of ['CreateMountTarget','ModifyMountTargetSecurityGroups','ClientRootAccess','PutFileSystemPolicy',
    'DeleteFileSystemPolicy','CreateReplicationConfiguration','CreateTags','DeleteTags','TagResource','UntagResource']) {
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

test('employees choose the RDS engine and class for encrypted standalone databases and clusters', () => {
  const cluster = arn('rds','cluster:'+name), instance = arn('rds','db:'+name+'-instance-1');
  for (const [action, target, engine, size] of [
    ['CreateDBCluster',cluster,'aurora-postgresql','db.serverless'],
    ['CreateDBCluster',cluster,'aurora-mysql','db.r6g.large'],
    ['CreateDBInstance',instance,'postgres','db.t4g.micro'],
    ['CreateDBInstance',instance,'mysql','db.m6i.large'],
    ['CreateDBInstance',instance,'mariadb','db.t4g.small'],
  ]) {
    const op='rds:'+action, setup={ ...request, 'rds:DatabaseEngine':engine, 'rds:DatabaseClass':size,
      'rds:StorageEncrypted':'true', 'rds:PubliclyAccessible':'false', 'rds:Vpc':'true' };
    assert.ok(allowed(op,target,setup),engine);
    for (const delta of [{ 'rds:StorageEncrypted':undefined }, { 'rds:StorageEncrypted':'false' },
      { 'rds:PubliclyAccessible':'true' }, { 'aws:ResourceTag/factory:s':'other' }]) {
      assert.ok(!allowed(op,target,{ ...setup,...delta }),engine);
    }
    for (const key of Object.keys(request)) {
      assert.ok(!allowed(op,target,{ ...setup,[key]:undefined }),key);
      assert.ok(!allowed(op,target,{ ...setup,[key]:'other' }),key);
      assert.ok(!allowed(op,target,{ ...setup,...owned,[key]:undefined }),key);
    }
    assert.ok(!allowed(op,target.replace(name,'other-project'),setup));
    assert.ok(!allowed(op,target.replace(config.account,'222222222222'),setup));
    assert.ok(!allowed(op,target.replace(config.region,'us-west-2'),setup));
  }
});

test('database provisioning accepts owned subnet and engine groups and only references AWS defaults', () => {
  for (const [kind, action] of [['subgrp','DBSubnetGroup'], ['pg','DBParameterGroup'],
    ['cluster-pg','DBClusterParameterGroup'], ['og','OptionGroup']]) {
    const group=arn('rds',kind+':'+name);
    assert.ok(allowed('rds:Create'+action,group,request));
    assert.ok(allowed('rds:AddTagsToResource',group,request));
    assert.ok(allowed('rds:CreateDBInstance',group,{ ...request,...owned }));
    assert.ok(allowed('rds:Modify'+action,group,owned));
    assert.ok(allowed('rds:Delete'+action,group,owned));
    assert.ok(!allowed('rds:Create'+action,group,{}));
    assert.ok(!allowed('rds:Modify'+action,group,request));
    assert.ok(!allowed('rds:CreateDBInstance',group,request));
    assert.ok(!allowed('rds:CreateDBInstance',group.replace(name,'other'),{ ...request,...owned }));
  }
  for (const id of ['pg:default.mysql8.0','cluster-pg:default.aurora-postgresql15','og:default:mysql-8-0']) {
    const ref=arn('rds',id);
    assert.ok(allowed('rds:CreateDBInstance',ref,request));
    assert.ok(!allowed('rds:AddTagsToResource',ref,{ ...request,...owned }));
    assert.ok(!allowed('rds:ModifyDBParameterGroup',ref,owned));
  }
  assert.ok(!allowed('rds:CreateDBInstance',arn('rds','subgrp:default'),{ ...request,...owned }));
});

test('Aurora writer creation can inherit encryption from its cluster', () => {
  const setup = { ...request, 'rds:DatabaseEngine':'aurora-mysql' };
  for (const resource of [arn('rds','db:'+name), arn('rds','cluster:'+name)]) {
    assert.ok(allowed('rds:CreateDBInstance',resource,setup));
    assert.ok(!allowed('rds:CreateDBInstance',resource,{ ...setup, 'rds:StorageEncrypted':'false' }));
    assert.ok(!allowed('rds:CreateDBInstance',resource,{ ...setup, 'rds:PubliclyAccessible':'true' }));
    assert.ok(!allowed('rds:CreateDBCluster',resource,setup));
  }
});

test('broad RDS lifecycle protects existing resources, ownership tags and data exports', () => {
  const cluster=arn('rds','cluster:'+name), instance=arn('rds','db:'+name+'-1');
  for (const [id, ops] of [[cluster,['EnableInternetAccessGateway','ModifyDBCluster','FailoverDBCluster','DeleteDBCluster']],
    [instance,['ModifyDBInstance','RebootDBInstance','DeleteDBInstance']]]) {
    for (const op of ops) {
      assert.ok(allowed('rds:'+op,id,owned),op);
      assert.ok(!allowed('rds:'+op,id,request),op);
      assert.ok(!allowed('rds:'+op,id.replace(name,'personal'),owned),op);
      for (const key of Object.keys(owned)) {
        assert.ok(!allowed('rds:'+op,id,{ ...owned,[key]:undefined }),key);
        assert.ok(!allowed('rds:'+op,id,{ ...owned,[key]:'different' }),key);
      }
    }
    for (const op of ['RemoveTagsFromResource','AddRoleToDBCluster','CreateDBInstanceReadReplica',
      'StartExportTask','ModifyDBSnapshotAttribute','RestoreDBInstanceFromDBSnapshot','EnableVpcNetworking']) {
      assert.ok(!allowed('rds:'+op,id,{ ...owned,...request }),op);
    }
    assert.ok(!allowed('rds:AddTagsToResource',id,{ ...request,...owned,'aws:RequestTag/factory:s':'other' }));
    assert.ok(!allowed('rds:ModifyDBInstance',id,{ ...owned,'rds:PubliclyAccessible':'true' }));
  }
  const user = arn('rds-db','dbuser:cluster-ABC/postgres');
  assert.ok(allowed('rds-db:connect',user,owned));
  assert.ok(!allowed('rds-db:connect',user,request));
});
