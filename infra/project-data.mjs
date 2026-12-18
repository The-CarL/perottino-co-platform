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
  const writer = arn('rds', 'db:' + database + '*');
  // Only for the two reserved name ranges. Tag-on-create can be authorized
  // before resource tags exist, but conflicting ownership must fail closed.
  const tagCreation = { StringEquals: request, StringEqualsIfExists: existing };
  const postgres = { 'rds:DatabaseEngine': 'aurora-postgresql' };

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
    allow('elasticfilesystem:CreateAccessPoint', fs, { StringEquals: { ...request, ...existing } }),

    // No replicas, external source, key management, rotation roles or policy writes.
    allow('secretsmanager:CreateSecret', secret, {
      StringEquals: request, Null: { 'secretsmanager:AddReplicaRegions': 'true',
        'secretsmanager:CrossAccountPrimaryARN': 'true', 'secretsmanager:KmsKeyId': 'true' },
    }),
    allow('secretsmanager:TagResource', secret, tagCreation),

    // Restrict RDS to the VPC-free Aurora PostgreSQL Express path. Never allow
    // selecting a subnet group, changing network settings or provisioning a
    // standalone DB. The parameter/option group references are AWS defaults.
    allow('rds:CreateDBCluster', [cluster, writer, arn('rds','cluster-pg:default.aurora-postgresql*'),
      arn('rds','og:default:aurora-postgresql*')], {
      StringEquals: { ...request, ...postgres },
      Bool: { 'rds:VpcNetworkingEnabled': 'false', 'rds:StorageEncrypted': 'true' },
    }),
    allow('rds:CreateDBInstance', writer, {
      StringEquals: { ...request, ...postgres, 'rds:DatabaseClass': 'db.serverless' },
      BoolIfExists: { 'rds:Vpc': 'false', 'rds:PubliclyAccessible': 'false' },
    }),
    // The cluster dependency has no instance-class condition. Express creates
    // its writer and enables its IAM-only gateway during cluster creation.
    allow('rds:CreateDBInstance', cluster, tagCreation),
    allow('rds:EnableInternetAccessGateway', cluster),
    allow('rds:AddTagsToResource', [cluster,writer], tagCreation),

    // EFS Endpoints only. No mount-target ENIs in an existing VPC. Data access
    // requires IAM + TLS with a compatible regional mount helper.
    allow([
      ...actions('elasticfilesystem','CreateMountSession ClientMount ClientWrite Describe* DeleteFileSystem ' +
        'DeleteAccessPoint ListTagsForResource PutLifecycleConfiguration'),
      ...actions('elasticfilesystem-endpoint','ClientMount ClientWrite'),
      ...actions('secretsmanager','DescribeSecret PutSecretValue GetSecretValue ListSecretVersionIds UpdateSecretVersionStage DeleteSecret RestoreSecret'),
      ...actions('rds','DescribeDB* DeleteDBCluster DeleteDBInstance ListTagsForResource'),
      'rds-db:connect',
    ], [fs, point, secret, cluster, writer, arn('rds-db','dbuser:cluster-*/postgres')], owned),
  ];
}
