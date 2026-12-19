import { createHash } from 'node:crypto';

// Express appends "-instance-1" to the cluster ID. Both names must fit 63 characters.
export function projectDatabasePrefix(scope) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-z][a-z0-9-]{0,31}$/.test(scope)) {
    throw new Error('Invalid database installation');
  }
  const id = scope.length <= 40 ? scope : createHash('sha256').update(scope).digest('hex').slice(0, 24);
  return 'pco-' + id + '-db-';
}

export function projectDataStatements({ account, region, scope, tags }) {
  const database = projectDatabasePrefix(scope);
  if (!/^\d{12}$/.test(account) || !/^[a-z]{2}-[a-z]+-\d+$/.test(region) || tags?.['factory:s'] !== scope ||
      tags['perottino:assessment'] !== scope || tags['perottino:purpose'] !== 'project-workload' ||
      Object.keys(tags).length !== 3) throw new Error('Invalid project data scope');

  const arn = (service, path) => 'arn:aws:' + service + ':' + region + ':' + account + ':' + path;
  const keys = kind => Object.fromEntries(Object.entries(tags).map(([k,v]) => ['aws:' + kind + 'Tag/' + k,v]));
  const request = keys('Request'), existing = keys('Resource');
  const owned = { StringEquals: existing };
  const creation = { ...request, 'aws:RequestedRegion': region };
  const allow = (Action, Resource, Condition) => ({ Effect: 'Allow', Action, Resource, ...(Condition && { Condition }) });
  const actions = (service, operations) => operations.split(' ').map(op => service + ':' + op);
  const pool = arn('cognito-idp', 'userpool/*');
  const noPurpose = { 'aws:ResourceTag/perottino:purpose':'true' };
  const secret = arn('secretsmanager', 'secret:/factory/' + scope + '/projects/*');
  const fs = arn('elasticfilesystem', 'file-system/*');
  const point = arn('elasticfilesystem', 'access-point/*');
  const cluster = arn('rds', 'cluster:' + database + '*');
  const instance = arn('rds', 'db:' + database + '*');
  const groups = ['subgrp', 'pg', 'cluster-pg', 'og'].map(type => arn('rds', type + ':' + database + '*'));
  const databases = [cluster, instance, ...groups];
  const defaults = ['pg:default.*', 'cluster-pg:default.*', 'og:default:*'].map(id => arn('rds', id));
  const tagCreation = { StringEquals: request, StringEqualsIfExists: existing };
  const changes = { StringEquals: existing, StringEqualsIfExists: request };
  const deny = (Action, Condition) => ({ Effect:'Deny', Action, Resource:'*', ...(Condition && { Condition }) });
  const databaseCreate = ['rds:CreateDBCluster', 'rds:CreateDBInstance'];
  const groupCreate = actions('rds', 'CreateDBSubnetGroup CreateDBParameterGroup CreateDBClusterParameterGroup CreateOptionGroup');

  return [
    allow(['cognito-idp:ListUserPools', 'rds:DescribeDBEngineVersions', 'rds:DescribeOrderableDBInstanceOptions'], '*',
      { StringEquals: { 'aws:RequestedRegion': region } }),
    // These two create operations have no resource-level authorization. All
    // subsequent writes require stored ownership. No claiming a generated ID.
    allow('cognito-idp:CreateUserPool', '*', { StringEquals: creation }),
    // During tagged creation Cognito checks TagResource against userpool/*.
    // Make this creation grant inapplicable to EVERY assigned pool ID.
    // A pool with a purpose fails the Null test. A pool without one hits
    // the matching explicit deny. Only the owned grant below can authorize
    // tagging an existing pool during UpdateUserPool.
    allow('cognito-idp:TagResource', pool, { StringEquals: creation, Null: noPurpose }),
    { Effect:'Deny', Action:'cognito-idp:TagResource', Condition:{Null:noPurpose},
      Resource:arn('cognito-idp','userpool/'+region+'_*') },
    { Effect:'Deny', Action:'cognito-idp:UntagResource', Resource:'*' },
    allow('cognito-idp:*', pool, owned),
    // UpdateUserPool can replace the tag map. One deny per key catches
    // omission as well as mismatches without depending on condition ordering.
    ...Object.entries(request).map(([key,value])=>({Effect:'Deny', Action:['cognito-idp:UpdateUserPool','cognito-idp:TagResource'],
      Resource:pool, Condition:{StringNotEquals:{[key]:value}}})),
    allow('elasticfilesystem:CreateFileSystem', '*', {
      StringEquals: creation, Bool: { 'elasticfilesystem:Encrypted': 'true' },
    }),
    allow('elasticfilesystem:TagResource', [fs, point], {
      StringEquals: { ...request, 'elasticfilesystem:CreateAction': ['CreateFileSystem','CreateAccessPoint'] },
    }),
    // The file system is the parent authorized for access-point creation.
    // Keep root, policy, replication and VPC attachment changes outside the role.
    allow('elasticfilesystem:*', [fs, point], changes),
    deny(actions('elasticfilesystem', 'ClientRootAccess *FileSystemPolicy *Replication* *MountTarget* CreateTags DeleteTags UntagResource')),
    deny('elasticfilesystem:TagResource', { Null: { 'elasticfilesystem:CreateAction': 'true' } }),
    allow(actions('elasticfilesystem-endpoint', 'ClientMount ClientWrite'), [fs, point], owned),

    // No replicas, external source, key management, rotation roles or policy writes.
    allow('secretsmanager:CreateSecret', secret, {
      StringEquals: request, Null: { 'secretsmanager:AddReplicaRegions': 'true',
        'secretsmanager:CrossAccountPrimaryARN': 'true', 'secretsmanager:KmsKeyId': 'true' },
    }),
    allow('secretsmanager:TagResource', secret, tagCreation),

    allow(actions('secretsmanager', 'DescribeSecret PutSecretValue GetSecretValue ListSecretVersionIds ' +
      'UpdateSecretVersionStage DeleteSecret RestoreSecret'), secret, owned),

    // Employees choose the engine and size. The reserved namespace covers
    // standalone instances, clusters, their writers and new network groups.
    // Default engine configuration groups are dependencies only.
    allow(databaseCreate, [cluster, instance], {
      ...tagCreation, Bool: { 'rds:StorageEncrypted': 'true' },
      BoolIfExists: { 'rds:PubliclyAccessible': 'false' },
    }),
    // Aurora writers inherit their cluster's encryption and cannot submit
    // StorageEncrypted. Never apply that exception to standalone instances.
    allow('rds:CreateDBInstance', [cluster, instance], {
      ...tagCreation, StringLike: { 'rds:DatabaseEngine': 'aurora*' },
      Null: { 'rds:StorageEncrypted': 'true' }, BoolIfExists: { 'rds:PubliclyAccessible': 'false' },
    }),
    allow(databaseCreate, defaults, { StringEquals: request }),
    allow(groupCreate, groups, tagCreation),
    allow('rds:AddTagsToResource', databases, tagCreation),
    allow('rds:*', databases, { ...changes, BoolIfExists: {
      'rds:PubliclyAccessible': 'false', 'rds:StorageEncrypted': 'true',
    } }),
    // The wildcard must not bypass required creation tags on owned parents.
    ...Object.entries(request).map(([key, value]) =>
      deny([...databaseCreate, ...groupCreate, 'elasticfilesystem:CreateAccessPoint'], {
        StringNotEquals: { [key]: value },
      })),
    deny(actions('rds', 'RemoveTagsFromResource *Snapshot* *Replica* *GlobalCluster* *BlueGreenDeployment* ' +
      'Restore* StartExportTask AddRoleToDB* RemoveRoleFromDB* EnableVpcNetworking')),
    allow('rds-db:connect', arn('rds-db','dbuser:cluster-*/postgres'), owned),
  ];
}
