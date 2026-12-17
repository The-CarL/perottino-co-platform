import { roleNamespace, rolePolicies, roleServices } from '../src/project-roles.mjs';

const allow = (Action, Resource, Condition) => ({ Effect: 'Allow', Action, Resource, ...(Condition && {Condition}) });
const keys = (tags, kind) => Object.fromEntries(Object.entries(tags).map(([k,v])=>['aws:'+kind+'Tag/'+k,v]));

// Only the authenticated employee API can create a role. IAM has no condition
// key that restricts the principal in a caller-supplied initial trust policy.
export function projectRoleStatements(options) {
  const { tags, boundaryArn, policyArn } = options;
  const { base, suffixLength } = roleNamespace(options);
  rolePolicies(options);
  const roles = base + '?'.repeat(1 + suffixLength);
  const boundary = { 'iam:PermissionsBoundary': boundaryArn };
  const existing = keys(tags, 'Resource'), requested = keys(tags, 'Request');
  return [
    allow('iam:CreateRole',roles,{ StringEquals:requested, ArnEquals:boundary }),
    // CreateRole with Tags can require TagRole before the role exists.
    // The API submits tags only on creation and never updates role tags.
    allow('iam:TagRole',roles,{ StringEquals:requested, StringEqualsIfExists:existing }),
    allow(['iam:GetRole','iam:ListRolePolicies','iam:ListAttachedRolePolicies'],roles,{ StringEquals:existing }),
    allow(['iam:AttachRolePolicy','iam:DetachRolePolicy'],roles,{
      StringEquals:existing, ArnEquals:{ ...boundary, 'iam:PolicyARN':policyArn },
    }),
    allow('iam:DeleteRole',roles,{ StringEquals:existing, ArnEquals:boundary }),
  ];
}

// PassRole cannot reliably filter on tags. Only roles from the manager's
// exclusive path, with the right service discriminator, may reach each service.
export function projectPassRoleStatements(options, services = Object.keys(roleServices)) {
  const { base, suffixLength } = roleNamespace(options);
  return services.map(service => {
    const { code, principal } = roleServices[service];
    return allow('iam:PassRole',base + code + '?'.repeat(suffixLength),{ StringEquals:{ 'iam:PassedToService':principal } });
  });
}

// The destination requires its existing, non-removable permissions boundary.
// This separate content-addressed policy is the sole identity grant. No worker
// may supply inline policy text, a managed policy ARN or an alternate boundary.
export function projectBoundaryStatements(options) {
  const { account, region, prefix, tags, runtimeStatements } = options;
  roleNamespace(options);
  if (!Array.isArray(runtimeStatements) || !runtimeStatements.length) throw new Error('Missing workload runtime grants.');
  const logs = ['/ecs/','/aws/codebuild/'].map(path =>
    'arn:aws:logs:' + region + ':' + account + ':log-group:' + path + prefix + '*:log-stream:*');
  const resource = (service, id) => 'arn:aws:' + service + ':' + region + ':' + account + ':' + id;
  return [
    ...runtimeStatements,
    // Employees create tagged log groups. Containers and builds only write.
    allow(['logs:CreateLogStream','logs:PutLogEvents'],logs),
    allow('ecr:GetAuthorizationToken','*',{ StringEquals:{'aws:RequestedRegion':region} }),
    allow(['ecr:BatchCheckLayerAvailability','ecr:BatchGetImage','ecr:GetDownloadUrlForLayer'],
      'arn:aws:ecr:' + region + ':' + account + ':repository/' + prefix + '*',
      { StringEquals:keys(tags,'Resource') }),
    // RDS checks its parent cluster tags. EFS chooses its own filesystem ID.
    // Both require the app's role name tag as well as the installation tags.
    allow(['elasticfilesystem:CreateMountSession','elasticfilesystem:ClientMount','elasticfilesystem:ClientWrite',
      'elasticfilesystem-endpoint:ClientMount','elasticfilesystem-endpoint:ClientWrite',
      'rds-db:connect','secretsmanager:GetSecretValue'],[
      resource('elasticfilesystem','file-system/*'), resource('rds-db','dbuser:cluster-*/app'),
      resource('secretsmanager','secret:/factory/' + options.scope + '/projects/*'),
    ], { StringEquals: { ...keys(tags,'Resource'),
      'aws:ResourceTag/perottino:application': '${aws:PrincipalTag/perottino:application}' } }),
  ];
}
