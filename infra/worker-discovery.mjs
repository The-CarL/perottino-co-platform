// A separate, additive IAM resource for an existing task. No hosted stack,
// role, principal, task definition, boundary or existing policy updates.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { infrastructureNames } from './naming.mjs';
import { projectComputeStatements } from './project-compute.mjs';
import { projectDeploymentAccess } from './project-permissions.mjs';
import { projectDnsAccess } from './project-dns.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const list = v => Array.isArray(v) ? v : [v];
const match = (pattern,value) => new RegExp('^' + pattern.split(/([*?])/)
  .map(v => v === '*' ? '.*' : v === '?' ? '.' : RegExp.escape(v)).join('') + '$').test(value);
function check(ok, message) {
  if (!ok) throw new Error('Employee discovery: ' + message);
}

function policy(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value.trimStart().startsWith('{') ? value : decodeURIComponent(value)); }
    catch { throw new Error('Unreadable employee policy.'); }
  }
  check(value?.Version === '2012-10-17' && list(value.Statement).every(s =>
    s?.Action && s.Resource && ['Allow','Deny'].includes(s.Effect)), 'unrecognized identity policy');
  return value;
}

function inventory(config, source, sha256) {
  check(hash(source) === sha256, 'inventory SHA-256 mismatch');
  const { Role:role, Inline, Managed } = JSON.parse(source);
  const tags = Object.fromEntries(role.Tags.map(t => [t.Key,t.Value]));
  const scope = tags['factory:s'];
  const names = infrastructureNames(scope,config);
  const path = '/factory/' + scope + '/';
  const account = 'arn:aws:iam::' + config.account + ':';
  const boundary = config.workerPermissionsBoundaryArn ?? config.permissionsBoundaryArn;
  check(typeof boundary === 'string' && boundary.startsWith(account + 'policy/') &&
    /^[\w+=,.@/-]+$/.test(boundary.slice((account + 'policy/').length)) &&
    scope === tags['factory:project-id'] + '-' + tags['factory:environment'] &&
    tags['factory:managed-by'] === 'engineering-factory' && tags.Name === names.label('employee-runtime') &&
    role.Path === path && typeof role.RoleName === 'string' && /^[\w+=,.@-]{1,64}$/.test(role.RoleName) &&
    /^AROA[A-Z0-9]{12,124}$/.test(role.RoleId) &&
    role.Arn === account + 'role' + path + role.RoleName &&
    role.PermissionsBoundary?.PermissionsBoundaryArn === boundary,
  'employee role, scope or boundary mismatch');
  check(Array.isArray(Inline) && Inline.length && Inline.some(p => p.PolicyName === 'Workload') &&
    new Set(Inline.map(p => p.PolicyName)).size === Inline.length &&
    Inline.every(p => p.RoleName === role.RoleName && /^[\w+=,.@-]{1,128}$/.test(p.PolicyName)) &&
    Array.isArray(Managed) && Managed.length && new Set(Managed.map(p => p.PolicyArn)).size === Managed.length &&
    Managed.every(p => typeof p.PolicyArn === 'string' && p.PolicyArn.startsWith(account + 'policy' + path + names.label('employee') + '-')),
  'incomplete or foreign identity policy inventory');
  const inline = Inline.map(p => ({name:p.PolicyName, doc:policy(p.PolicyDocument)}));
  const managed = Managed.map(p => policy(p.Document));
  return {role, scope, inline, managed, prefix:names.label('employee-discovery') + '-'};
}

// Select only the intended metadata reads from the permanent grants. A future
// broadening in a service module must never broaden the migration artifact.
function reads(config, scope) {
  const options = {...config,scope};
  const projects = projectDeploymentAccess(options);
  const ctx = {...options,...projects};
  const dns = projectDnsAccess(ctx);
  const regional = {StringEquals:{'aws:RequestedRegion':config.region}};
  const operations = new Set(['cloudformation:ListStacks','ecs:DescribeTaskDefinition',
    'ecs:ListClusters','ecs:ListAccountSettings','ecs:ListTaskDefinitionFamilies','ecs:ListTaskDefinitions']);
  const actions = [...projects.inspection,...projectComputeStatements(ctx)]
    .filter(s => s.Effect === 'Allow' && s.Resource === '*' && isDeepStrictEqual(s.Condition,regional))
    .flatMap(s => list(s.Action)).filter(action => operations.has(action));
  check(actions.length === operations.size && new Set(actions).size === operations.size, 'regional discovery grants changed');
  const service = projects.services.find(s => s.Action === 'iam:GetRole' && s.Effect === 'Allow' && !s.Condition);
  const linked = 'arn:aws:iam::' + config.account + ':role/aws-service-role/';
  check(isDeepStrictEqual(service?.Resource,[
    linked + 'ecs.amazonaws.com/AWSServiceRoleForECS',
    linked + 'elasticloadbalancing.amazonaws.com/AWSServiceRoleForElasticLoadBalancing',
  ]), 'service-linked lookup changed');
  const zone = dns.statements.find(s => s.Effect === 'Allow' && !s.Condition &&
    isDeepStrictEqual(s.Action,['route53:GetHostedZone','route53:ListResourceRecordSets']));
  check(config.projectDns && config.projectDns.domain === 'apps.' + config.mailDomain &&
    zone?.Resource === 'arn:aws:route53:::hostedzone/' + config.projectDns.zoneId, 'delegated zone mismatch');
  return [{Effect:'Allow',Action:actions,Resource:'*',Condition:regional},service,zone];
}

function missing(config, state) {
  const {role,scope,inline,managed} = state;
  const grants = [...inline.map(p => p.doc), ...managed].flatMap(doc => list(doc.Statement));
  const result = [];
  for (const {Action,Resource,Condition} of reads(config,scope)) {
    const condition = {
      ArnEquals:{'aws:PrincipalArn':role.Arn},
      StringEquals:{'aws:PrincipalTag/factory:s':scope,...Condition?.StringEquals},
    };
    // These are literal read statements. Treat a conditional conflict as
    // requiring review instead of trying to reverse a Deny with an Allow.
    const uncovered = (action,resource) => {
      // None of these read APIs accepts request tags. A Null:false condition
      // on a request tag requires that tag to be present, and cannot match.
      const matches = grants.filter(s => list(s.Action).some(a => match(a.toLowerCase(),action.toLowerCase())) &&
        list(s.Resource).some(r => resource === '*' ? r === '*' : match(r,resource)) &&
        !Object.entries(s.Condition?.Null ?? {}).some(([k,v]) => /^aws:RequestTag\//i.test(k) && v === 'false'));
      check(!matches.some(s => s.Effect === 'Deny'), 'conflicting identity denial');
      return !matches.some(s => Object.entries(s.Condition ?? {}).every(([op, entries]) =>
        Object.entries(entries).every(([key,value]) => list(value).includes(condition[op]?.[key]))));
    };
    if (Array.isArray(Resource)) {
      const pending = Resource.filter(r => uncovered(Action,r));
      if (pending.length) result.push({Effect:'Allow',Action,Resource:pending,Condition:condition});
    } else {
      const pending = Action.filter(a => uncovered(a,Resource));
      if (pending.length) result.push({Effect:'Allow',Action:pending,Resource,Condition:condition});
    }
  }
  return result;
}

const policyName = (state, doc) => state.prefix + hash(JSON.stringify([state.role.RoleId,doc])).slice(0,16);
export function workerDiscovery(config, source, sha256) {
  const state = inventory(config,source,sha256);
  const {role,scope,inline,prefix} = state;
  check(!inline.some(p => p.name.startsWith(prefix)), 'previous discovery policy already present');
  const doc = {Version:'2012-10-17',Statement:missing(config,state)};
  check(doc.Statement.length, 'no missing discovery grants');
  const chars = inline.reduce((n,p) => n + JSON.stringify(p.doc).length,JSON.stringify(doc).length);
  check(chars <= 10240, 'aggregate inline policy size exceeds 10,240 characters');
  return {
    AWSTemplateFormatVersion:'2010-09-09',
    Description:'Temporary employee discovery grants on one existing role.',
    Metadata:{ InventorySHA256:sha256, RoleId:role.RoleId, Scope:scope, Region:config.region, AggregateInlineSize:chars },
    Resources:{ WorkerDiscovery:{ Type:'AWS::IAM::Policy',
      Properties:{ Roles:[role.RoleName],PolicyName:policyName(state,doc),PolicyDocument:doc } } },
  };
}

export function verifyWorkerDiscovery(config, source, sha256, template, removal = false) {
  const state = inventory(config,source,sha256);
  const {role,scope,inline} = state;
  const resource = template.Resources?.WorkerDiscovery;
  const {PolicyName,PolicyDocument,Roles} = resource?.Properties ?? {};
  const current = inline.find(p => p.name === PolicyName);
  check(resource?.Type === 'AWS::IAM::Policy' && Object.keys(template.Resources).length === 1 &&
    isDeepStrictEqual(Roles,[role.RoleName]) && role.RoleId === template.Metadata?.RoleId &&
    scope === template.Metadata.Scope && config.region === template.Metadata.Region &&
    current && PolicyName === policyName(state,PolicyDocument) && isDeepStrictEqual(current.doc,PolicyDocument),
  'standalone policy ownership or content changed');
  check(!missing(config,{...state,inline:removal ? inline.filter(p => p !== current) : inline}).length,
    removal ? 'permanent grants are missing' : 'incomplete discovery coverage');
}

if (import.meta.main) {
  const keys = ['config','inventory','sha256','output','verify-installed','verify-removal'];
  const {values:v} = parseArgs({options:Object.fromEntries(keys.map(k => [k,{type:'string'}]))});
  check(v.config && v.inventory && v.sha256 && keys.slice(3).filter(k => v[k]).length === 1,
    'supply --config --inventory --sha256 plus one of --output, --verify-installed or --verify-removal');
  const args = [JSON.parse(readFileSync(v.config)),readFileSync(v.inventory),v.sha256];
  if (v.output) {
    const template = workerDiscovery(...args);
    writeFileSync(v.output,JSON.stringify(template) + '\n',{flag:'wx',mode:0o600});
    console.log('Discovery proposal generated. No changes applied.');
  } else {
    const template = JSON.parse(readFileSync(v['verify-installed'] ?? v['verify-removal']));
    verifyWorkerDiscovery(...args,template,Boolean(v['verify-removal']));
    console.log('Discovery ownership and identity grants verified. No changes applied.');
  }
}
