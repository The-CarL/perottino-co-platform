// Offline, owner-reviewed proposal for a separate boundary. Never modify the
// factory policy or attach a boundary from here. The factory's own binding rule
// must independently authorize the exact worker and the reviewed policy ARN.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { infrastructureNames } from './naming.mjs';
import { projectDeploymentAccess, projectManagedPolicies } from './project-permissions.mjs';
import { namedWorkloads } from './employee-ownership.mjs';
import { projectDnsAccess } from './project-dns.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const list = value => Array.isArray(value) ? value : [value];
const scopeTag = 'aws:PrincipalTag/factory:s';
const placeholder = '${aws:PrincipalTag/factory:s}';
const maxSize = 6144;
const size = doc => JSON.stringify(doc).length;

function requireSource(test, message) {
  if (!test) throw new Error('Worker boundary review required: ' + message);
}

function one(statements, match, subject) {
  const items = statements.filter(match);
  requireSource(items.length === 1, 'expected one ' + subject);
  return items[0];
}

// Parameter Store uses a project-only namespace. This exclusion is a ceiling,
// never a grant. The worker identity still controls actions and ownership tags.
function parameterGuard({account, region, scope}) {
  return { Effect:'Deny', Action:'ssm:*',
    NotResource:'arn:aws:ssm:' + region + ':' + account + ':parameter/factory/' + scope + '/projects/*' };
}

// A compacted policy denies these services everywhere except the parameter
// namespace above. Preserve unknown SSM restrictions, including all restrictions
// that might apply to parameter ARNs. Fail rather than discard a protection.
function compactDenies(statements, grants, context, discovery) {
  const services = ['autoscaling', 'servicecatalog'];
  const guard = parameterGuard(context);
  const outsideParameters = new Set(['ssm:StartSession','ssm:SendCommand','ssm:CreateAssociation*',
    'ssm:UpdateAssociation','ssm:StartAssociationsOnce','ssm:RegisterTaskWithMaintenanceWindow',
    'ssm:UpdateMaintenanceWindowTask','ssm:*teDocument*','ssm:ModifyDocumentPermission','ssm:StartAutomationExecution']);
  const names=namedWorkloads({...context,...projectDeploymentAccess(context)});
  for (const rule of grants.filter(s => s.Effect === 'Allow')) {
    if (rule.Action==='*' && names.some(s=>isDeepStrictEqual(s,rule))) continue;
    const safe = rule.NotAction
      ? [...services,'ssm'].every(service=>list(rule.NotAction).includes(service + ':*'))
      : list(rule.Action).every(a => typeof a === 'string' && a !== '*' && !services.includes(a.split(':')[0]) &&
        (!a.startsWith('ssm:') || list(rule.Resource).every(r => r === guard.NotResource)));
    requireSource(safe, 'quota compaction conflicts with an employee grant');
  }
  const retained = [];
  for (const s of statements) {
    if (s.Effect !== 'Deny' || !s.Action) { retained.push(s); continue; }
    const remaining = list(s.Action).filter(a => !services.includes(a.split(':')[0]) &&
      !(discovery ? a.startsWith('ssm:') : outsideParameters.has(a)));
    if (remaining.length) retained.push({ ...s, Action:remaining.length === 1 ? remaining[0] : remaining });
  }
  const administration = one(retained,s => s.Effect === 'Deny' && s.Resource === '*' &&
    !s.Condition && list(s.Action).includes('organizations:*'), 'account administration deny');
  administration.Action = [...list(administration.Action), ...services.map(s => s + ':*')];
  // Keep the original compacted discovery policy reproducible for migration.
  if (discovery) administration.Action.push('ssm:*');
  else retained.push(guard);
  return retained;
}

export function workerBoundaryCandidate(config, hosted, source, sha256) {
  requireSource(typeof sha256 === 'string' && sha256 === hash(source), 'source SHA-256 mismatch');
  const input = JSON.parse(source);
  if (input.Upgrade === 'project-parameters')
    return workerParameterBoundaryCandidate(config, hosted, source, sha256);
  const { Role, Policy, PolicyVersion, Shared, Previous } = input;
  if (Shared === undefined && Previous === undefined)
    return proposal(config, hosted, Role, input, sha256);

  // Upgrade one previously reviewed discovery-only boundary. Both captures
  // describe actual role bindings. Never substitute a shared ARN on a live role.
  const current = config.workerPermissionsBoundaryArn;
  requireSource((config.projectDns?.nativeRecords || config.projectDns?.protectedRecords !== undefined) &&
    current && current !== config.permissionsBoundaryArn &&
    hosted.Resources.WorkerRole.Properties.PermissionsBoundary === current &&
    Role?.Arn === Previous?.Role?.Arn && Role?.RoleId && Role.RoleId === Previous?.Role?.RoleId &&
    Role.PermissionsBoundary?.PermissionsBoundaryArn === current, 'unexpected installed worker or boundary');
  requireSource(Policy?.Arn === current && Policy.PolicyId && Policy.PermissionsBoundaryUsageCount === 1 &&
    Policy.AttachmentCount === 0 && currentVersion(input), 'expected the dedicated worker policy in use only by this role');
  requireSource(Shared?.Policy?.PolicyId && Shared.Policy.PolicyId === Previous?.Policy?.PolicyId &&
    Shared.Policy.DefaultVersionId === Previous.Policy.DefaultVersionId && currentVersion(Shared) &&
    isDeepStrictEqual(Shared.PolicyVersion.Document, Previous.PolicyVersion?.Document),
  'shared policy differs from the original review');

  // Reconstruct the exact old ARN and document before adding native DNS.
  const discovery = { ...config.projectDns };
  delete discovery.nativeRecords;
  delete discovery.protectedRecords;
  const previous = proposal({ ...config, projectDns: discovery }, hosted, Previous.Role, Previous, sha256);
  const expected = previous.Resources.WorkerBoundary.Properties;
  requireSource(isDeepStrictEqual(PolicyVersion.Document, expected.PolicyDocument),
    'installed policy differs from the reviewed discovery boundary');
  return proposal(config, hosted, Role, Shared, sha256, Policy);
}

function currentVersion({ Policy, PolicyVersion }) {
  return /^v[1-9][0-9]*$/.test(Policy?.DefaultVersionId) &&
    PolicyVersion?.VersionId === Policy.DefaultVersionId && PolicyVersion.IsDefaultVersion === true;
}

// Replace exactly one compacted SSM deny on an installed direct-DNS boundary.
// Use the reviewed document's original key order for its content-addressed ARN.
// AWS can return the identical policy with its object keys in a different order.
export function workerParameterBoundaryCandidate(config, hosted, source, sha256) {
  requireSource(typeof sha256 === 'string' && sha256 === hash(source), 'source SHA-256 mismatch');
  const input = JSON.parse(source);
  const { Role, Policy, PolicyVersion, PreviousDocument } = input;
  const { account, projectDns, workerPermissionsBoundaryArn: current } = config;
  const worker = hosted.Resources.WorkerRole.Properties;
  const tags = Object.fromEntries(worker.Tags.map(t => [t.Key,t.Value]));
  const scope = tags['factory:s'];
  const context = { ...config, scope };
  const { prefix, tags: ownership } = projectDeploymentAccess(context);
  const path = '/factory/' + scope + '/';
  requireSource(config.factoryScopedNames && (!config.scope || scope === config.scope) && (projectDns?.nativeRecords || projectDns?.protectedRecords !== undefined) &&
    projectDns.domain === 'apps.' + config.mailDomain, 'direct child-zone DNS required');
  requireSource(Role?.RoleId && Role.Arn === 'arn:aws:iam::' + account + ':role' + path + Role.RoleName &&
    /^[\w+=,.@-]{1,64}$/.test(Role.RoleName) && Role.Path === path && worker.Path === path &&
    ['Name','factory:managed-by','factory:s'].every(key =>
      tags[key] && Role.Tags?.some(t => t.Key === key && t.Value === tags[key])) &&
    current && current !== config.permissionsBoundaryArn && worker.PermissionsBoundary === current &&
    Role.PermissionsBoundary?.PermissionsBoundaryArn === current, 'unexpected installed worker or boundary');
  requireSource(Policy?.Arn === current && Policy.PolicyId && Policy.PermissionsBoundaryUsageCount === 1 &&
    Policy.AttachmentCount === 0 && currentVersion(input), 'expected the dedicated worker policy in use only by this role');
  const document = PreviousDocument ?? PolicyVersion.Document;
  requireSource(document?.Version === '2012-10-17' && Array.isArray(document.Statement) && size(document) <= maxSize &&
    isDeepStrictEqual(document, PolicyVersion.Document) && policyIdentity(config, scope, document).arn === current,
  'installed document differs from the reviewed employee boundary');

  const rules = document.Statement;
  const dns = projectDnsAccess({ ...context, prefix, tags:ownership });
  const child = dns.statements.filter(s => (s.Effect === 'Allow' || s.Sid==='ProtectDNS') &&
    list(s.Action).every(a => a.startsWith('route53:')));
  requireSource(isDeepStrictEqual(rules.filter(s => s.Effect === 'Allow' || s.Sid === 'ProtectDNS'),
    [{Effect:'Allow', NotAction:['route53:*','route53domains:*'], Resource:'*'}, ...child]),
  'unexpected DNS, scope or additional grants');
  const hardDeny = condition => rules.some(s => s.Effect === 'Deny' && s.Action === '*' && s.Resource === '*' &&
    isDeepStrictEqual(s.Condition,condition));
  requireSource(hardDeny({ArnNotEquals:{'aws:PrincipalArn':Role.Arn}}) &&
    hardDeny({StringNotEquals:{[scopeTag]:scope}}) && hardDeny({Bool:{'aws:SecureTransport':'false'}}) &&
    rules.some(s => s.Effect === 'Deny' && list(s.Action).includes('iam:PutRolePermissionsBoundary') &&
      s.Condition?.ArnNotEquals?.['iam:PermissionsBoundary'] === config.permissionsBoundaryArn),
  'missing worker, scope, transport or factory guard');
  const administration = one(rules,s => s.Effect === 'Deny' && s.Resource === '*' && !s.Condition &&
    Array.isArray(s.Action) && s.Action.includes('ssm:*'), 'compacted Systems Manager deny');
  requireSource(['organizations:*','account:*','sts:*','iam:DeleteRolePermissionsBoundary','autoscaling:*','servicecatalog:*']
    .every(action => administration.Action.includes(action)), 'incomplete account controls');
  administration.Action = administration.Action.filter(action => action !== 'ssm:*');
  rules.push(parameterGuard(context));
  return template({ config, scope, document, sha256, Role, Policy, installed:Policy });
}

function proposal(config, hosted, Role, shared, sha256, installed) {
  const { Policy, PolicyVersion } = shared;
  const { account, permissionsBoundaryArn, projectDns } = config;
  const worker = hosted.Resources.WorkerRole.Properties;
  const tags = Object.fromEntries(worker.Tags.map(t => [t.Key,t.Value]));
  const scope = tags['factory:s'];
  const path = 'arn:aws:iam::' + account + ':role/factory/';
  requireSource(config.factoryScopedNames && projectDns?.zoneId && projectDns.domain === 'apps.' + config.mailDomain,
    'factory installation and delegated child zone required');
  requireSource(Role?.Arn === path + scope + '/' + Role.RoleName && /^[\w+=,.@-]{1,64}$/.test(Role.RoleName) &&
    Role.Path === worker.Path && ['factory:s','Name','factory:managed-by'].every(key =>
      Role.Tags?.some(t => t.Key === key && t.Value === tags[key])), 'unexpected employee role');
  requireSource(Role.PermissionsBoundary?.PermissionsBoundaryArn === (installed?.Arn ?? permissionsBoundaryArn) &&
    Policy?.Arn === permissionsBoundaryArn && currentVersion(shared),
  'expected the shared policy and its current default version');
  const document = PolicyVersion.Document;
  requireSource(document?.Version === '2012-10-17' && Array.isArray(document.Statement) && size(document) <= maxSize,
    'unsupported source policy');

  const context = { ...config, scope };
  const project = projectDeploymentAccess(context);
  const dns = projectDnsAccess({ ...context, ...project });
  const grants = [...project.workerStatements(path + scope + '/runtime'),
    ...projectManagedPolicies(context).flatMap(p => p.document.Statement)];
  const serviceRoles = one(grants,s => s.Effect === 'Allow' && s.Action === 'iam:GetRole',
    'service-linked role lookup grant').Resource;
  const linked = 'arn:aws:iam::' + account + ':role/aws-service-role/';
  requireSource(isDeepStrictEqual(serviceRoles, [
    linked + 'ecs.amazonaws.com/AWSServiceRoleForECS',
    linked + 'elasticloadbalancing.amazonaws.com/AWSServiceRoleForElasticLoadBalancing',
  ]), 'unexpected service-linked roles');

  // Match the factory's app-execution boundary. Keep the non-DNS ceiling and
  // every account protection, including any private protected-resource list.
  const allows = document.Statement.filter(s => s.Effect === 'Allow');
  const denies = document.Statement.filter(s => s.Effect === 'Deny');
  const broad = one(allows,s => isDeepStrictEqual(s.NotAction,['route53:*','route53domains:*']) &&
    s.Resource === '*' && !s.Condition,'factory non-DNS ceiling');
  requireSource(denies.length + allows.length === document.Statement.length &&
    allows.every(s => s === broad || list(s.Action).every(a => a?.startsWith('route53:'))),
  'unknown additional grants');
  for (const action of ['organizations:*','account:*','sts:*','iam:DeleteRolePermissionsBoundary'])
    requireSource(denies.some(s => s.Resource === '*' && !s.Condition && list(s.Action).includes(action)), 'missing ' + action + ' guard');
  requireSource(denies.some(s => s.Condition?.Bool?.['aws:SecureTransport'] === 'false' && s.Action === '*' && s.Resource === '*') &&
    denies.some(s => s.Condition?.StringNotEquals?.[scopeTag] && s.Action === '*' && s.Resource === '*') &&
    denies.some(s => s.Condition?.ArnNotEquals?.['iam:PermissionsBoundary'] === permissionsBoundaryArn &&
      list(s.Action).includes('iam:PutRolePermissionsBoundary')), 'missing factory guard');
  const principal = one(denies,s => s.Action === '*' && s.Resource === '*' &&
    isDeepStrictEqual(s.Condition,{ArnNotLike:{'aws:PrincipalArn':path + placeholder + '/*'}}),'factory principal guard');
  // The fixed ARN and exact scope together imply the original principal path.
  principal.Condition = { ArnNotEquals:{'aws:PrincipalArn':Role.Arn} };
  denies.push({ Effect:'Deny',Action:'*',Resource:'*',Condition:{StringNotEquals:{[scopeTag]:scope}} });

  const namespace = one(denies,s => list(s.Action).includes('iam:*') && !s.Condition &&
    Array.isArray(s.NotResource) && s.NotResource.includes(path + placeholder + '/*'),'IAM namespace guard');
  // Permit only GetRole for the two named service identities. The compensating
  // deny also prevents passing either role to any service.
  namespace.NotResource.push(...serviceRoles);
  denies.push({Effect:'Deny',NotAction:'iam:GetRole',Resource:linked + '*'});
  const child = dns.statements.filter(s => (s.Effect === 'Allow' || s.Sid==='ProtectDNS') &&
    list(s.Action).every(a => a.startsWith('route53:')));
  const baseline = [broad, ...child, ...denies];
  // Keep the original discovery-only policy reproducible while validating an
  // upgrade. Every new direct-DNS proposal includes the same SSM protection.
  const discovery = !projectDns.nativeRecords && projectDns.protectedRecords === undefined;
  document.Statement = discovery ? baseline : [...baseline, parameterGuard(context)];
  if (size(document) > maxSize) document.Statement = compactDenies(baseline, grants, context, discovery);
  return template({ config, scope, document, sha256, Role, Policy, installed });
}

function policyIdentity(config, scope, document) {
  const digest = hash(JSON.stringify(document));
  const name = infrastructureNames(scope, config).label('employee-boundary-' + digest.slice(0,16));
  const policyPath = '/factory-boundaries/' + scope + '/';
  const arn = 'arn:aws:iam::' + config.account + ':policy' + policyPath + name;
  return { digest, name, policyPath, arn };
}

function template({ config, scope, document, sha256, Role, Policy, installed }) {
  requireSource(size(document) <= maxSize,'policy exceeds 6,144 characters (' + size(document) + '), preserve account controls');

  const { digest, name, policyPath, arn } = policyIdentity(config, scope, document);
  requireSource(installed ? arn !== installed.Arn : !config.workerPermissionsBoundaryArn || config.workerPermissionsBoundaryArn === arn,
    'configured ARN does not match reviewed output');
  return {
    AWSTemplateFormatVersion:'2010-09-09',
    Description:'Detached worker boundary for operator review. Does not attach to any principal.',
    Metadata:{ SourceSHA256:sha256, PolicySHA256:digest, SourcePolicy:Policy.Arn,
      SourceVersion:Policy.DefaultVersionId, WorkerRole:Role.Arn, Scope:scope,
      ...(installed && { WorkerRoleId:Role.RoleId, PreviousPolicy:installed.Arn,
        PreviousPolicyId:installed.PolicyId, PreviousVersion:installed.DefaultVersionId }) },
    Resources:{ WorkerBoundary:{ Type:'AWS::IAM::ManagedPolicy', DeletionPolicy:'Retain', UpdateReplacePolicy:'Retain',
      Properties:{ ManagedPolicyName:name, Path:policyPath, PolicyDocument:document } } },
    Outputs:{ WorkerPermissionsBoundaryArn:{ Value:{Ref:'WorkerBoundary'} } },
  };
}
