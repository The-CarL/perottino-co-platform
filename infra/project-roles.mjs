import { roleNamespace, rolePolicies, roleServices } from '../src/project-roles.mjs';
import { projectServiceRuntimeStatements } from './project-services.mjs';
import { projectEventRuntimeStatements } from './project-events.mjs';

const allow = (Action, Resource, Condition) => ({ Effect: 'Allow', Action, Resource, ...(Condition && {Condition}) });
const keys = (tags, kind) => Object.fromEntries(Object.entries(tags).map(([k,v])=>['aws:'+kind+'Tag/'+k,v]));

// Stable installation roles can be supplied directly to AWS. Keep launch,
// application, build and orchestration privileges separate. Lambda continues
// using ProjectRuntimeRole so existing functions keep their execution ARN.
export const applicationRoles = {
  ApplicationEcsExecutionRole: { purpose:'app-ecs-launch', service:'ecs', env:'PEROTTINO_PROJECT_ECS_EXECUTION_ROLE_ARN' },
  ApplicationEcsTaskRole: { purpose:'app-ecs-runtime', service:'ecs', env:'PEROTTINO_PROJECT_ECS_TASK_ROLE_ARN' },
  ApplicationCodeBuildRole: { purpose:'app-build', service:'codebuild', env:'PEROTTINO_PROJECT_CODEBUILD_ROLE_ARN' },
  ApplicationStatesRole: { purpose:'app-workflow', service:'states', env:'PEROTTINO_PROJECT_STATES_ROLE_ARN' },
};

export function applicationRoleAccess(options) {
  const { account, region, prefix, tags, runtimeData, artifacts } = options;
  const { path } = roleNamespace(options);
  const app = (service, kind) => 'arn:aws:' + service + ':' + region + ':' + account + ':' + kind + prefix + '*';
  const log = group => allow(['logs:CreateLogStream','logs:PutLogEvents'],
    app('logs','log-group:' + group) + ':log-stream:*');
  const ecr = [
    allow('ecr:GetAuthorizationToken','*',{ StringEquals:{'aws:RequestedRegion':region} }),
    allow(['ecr:BatchCheckLayerAvailability','ecr:BatchGetImage','ecr:GetDownloadUrlForLayer'],
      app('ecr','repository/'),{ StringEquals:keys(tags,'Resource') }),
  ];
  // Reuse the app data and artifact grants, excluding Lambda's implicit log
  // group. Employees create and tag build/task groups before first use.
  const data = [...runtimeData, ...projectEventRuntimeStatements(options)];
  const invoke = allow('lambda:InvokeFunction',app('lambda','function:'));
  const statements = {
    ApplicationEcsExecutionRole:[log('/ecs/'), ...ecr],
    ApplicationEcsTaskRole:[...data, ...projectServiceRuntimeStatements(options), invoke],
    ApplicationCodeBuildRole:[log('/aws/codebuild/'), ...ecr,
      allow(['ecr:InitiateLayerUpload','ecr:UploadLayerPart','ecr:CompleteLayerUpload','ecr:PutImage'],
        app('ecr','repository/'),{ StringEquals:keys(tags,'Resource') }),
      ...artifacts],
    ApplicationStatesRole:[...data, invoke],
  };
  const sources = {
    ecs:'arn:aws:ecs:' + region + ':' + account + ':*',
    codebuild:app('codebuild','project/'),
    states:app('states','stateMachine:'),
  };
  return Object.entries(applicationRoles).map(([id, { env, service }]) => ({
    id, path, env, service, principal:roleServices[service].principal,
    sourceArn:sources[service], statements:statements[id],
  }));
}

export function applicationRolePassGrants(roles) {
  const services = Map.groupBy(roles, r => r.principal);
  return Array.from(services, ([principal, entries]) => allow('iam:PassRole',entries.map(r => r.arn),
    { StringEquals:{ 'iam:PassedToService':principal } }));
}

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
