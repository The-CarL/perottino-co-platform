import { roleDiagnostics } from './role-diagnostics.mjs';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  IAMClient, CreateRoleCommand, GetRoleCommand, ListAttachedRolePoliciesCommand, ListRolePoliciesCommand,
  AttachRolePolicyCommand, DetachRolePolicyCommand, DeleteRoleCommand,
} from '@aws-sdk/client-iam';
import { fault, insist } from './project-source.mjs';
import { iamDenial } from './aws-denials.mjs';

// The same discriminators constrain PassRole and determine the sole trusted
// service. No worker-supplied trust policy, role ARN or permissions document.
export const roleServices = Object.freeze({
  lambda: { code: 'l', principal: 'lambda.amazonaws.com' },
  ecs: { code: 'e', principal: 'ecs-tasks.amazonaws.com' },
  states: { code: 's', principal: 'states.amazonaws.com' },
  codebuild: { code: 'b', principal: 'codebuild.amazonaws.com' },
});

export function roleNamespace({ account, region, scope, prefix, tags }) {
  if (!/^\d{12}$/.test(account) || !/^[a-z]{2}-[a-z]+-\d+$/.test(region) ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-z][a-z0-9-]{0,31}$/.test(scope) ||
    !/^[a-z][a-z0-9-]+-(?:work|app)-$/.test(prefix) || prefix.length > 62 ||
    tags?.['factory:s'] !== scope || tags['perottino:assessment'] !== scope ||
    tags['perottino:purpose'] !== 'project-workload') throw new Error('Invalid application role namespace.');
  const path = '/factory/' + scope + '/work/';
  return { path, base: 'arn:aws:iam::' + account + ':role' + path + prefix, suffixLength: Math.min(16, 63-prefix.length) };
}

export function rolePolicies({ account, scope, boundaryArn, policyArn }) {
  const local = 'arn:aws:iam::' + account + ':policy/';
  if (typeof boundaryArn !== 'string' || !boundaryArn.startsWith(local) ||
    !/^[a-zA-Z0-9_+=,.@/-]+$/.test(boundaryArn.slice(local.length)) || boundaryArn === policyArn ||
    typeof policyArn !== 'string' || !policyArn.startsWith(local + 'factory/' + scope + '/') ||
    !/^[a-z0-9-]+-application-runtime-[a-f0-9]{16}$/.test(policyArn.split('/').pop()) ||
    policyArn.slice(local.length).split('/').length !== 3) throw new Error('Invalid application role policies.');
}

function trust(service, account, region, prefix) {
  const allow = { Effect: 'Allow', Principal: { Service: roleServices[service].principal }, Action: 'sts:AssumeRole' };
  if (service !== 'lambda') {
    // Bind service use to the requesting account and its application resource.
    const source = service === 'ecs' ? 'ecs:' + region + ':' + account + ':*'
      : service === 'states' ? 'states:' + region + ':' + account + ':stateMachine:' + prefix + '*'
      : 'codebuild:' + region + ':' + account + ':project/' + prefix + '*';
    allow.Condition = { StringEquals: { 'aws:SourceAccount': account }, ArnLike: { 'aws:SourceArn': 'arn:aws:' + source } };
  }
  return { Version: '2012-10-17', Statement: [allow] };
}

function readTrust(encoded) {
  if (typeof encoded !== 'string') return null;
  try { return JSON.parse(encoded.startsWith('{') ? encoded : decodeURIComponent(encoded)); }
  catch { return null; }
}

const valid = (value, pattern) => typeof value === 'string' && pattern.test(value);
const roleId = /^AROA[A-Z0-9]{12,124}$/;
const conflict = () => Object.assign(fault(409,roleDiagnostics.ROLE_CONFLICT),{code:'ROLE_CONFLICT'});
const fields = ['operation', 'service', 'name', 'agentId', 'requestId', 'roleId', 'commit', 'branch', 'author'];

// The authenticated manager supplies the actor and request ID. The app supplies
// the release attribution, which cannot change the path or its permissions.
export function createProjectRoles(env = process.env, { iam, pause = sleep, now = Date.now } = {}) {
  const { PEROTTINO_PROJECT_AWS_PREFIX: prefix, PEROTTINO_PROJECT_AWS_TAGS: labels,
    PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN: boundaryArn, PEROTTINO_PROJECT_ROLE_POLICY_ARN: policyArn,
    PEROTTINO_SCOPE: scope, AWS_REGION: region } = env;
  const account = /^arn:aws:iam::(\d{12}):policy\//.exec(boundaryArn)?.[1];
  const tags = JSON.parse(labels);
  const { path, suffixLength } = roleNamespace({ account, region, scope, prefix, tags });
  rolePolicies({ account, scope, boundaryArn, policyArn });
  if (tags['factory:managed-by'] !== 'engineering-factory' || tags['factory:provenance-version'] !== '1' ||
    scope !== tags['factory:project-id'] + '-' + tags['factory:environment'] ||
    !valid(tags['factory:source-repo'], /^[\w.-]+\/[\w.-]+$/) ||
    tags['factory:repo-name'] !== tags['factory:source-repo'].split('/')[1]) throw new Error('Invalid role provenance.');
  const client = iam ?? new IAMClient({ region, maxAttempts: 2 });

  return async input => {
    const { operation, service, name, agentId, requestId, commit, branch, author } = input ?? {};
    const check=(ok,code)=>{if (!ok) throw Object.assign(fault(400,roleDiagnostics[code]),{code});};
    check(['ensure','delete'].includes(operation),'ROLE_OPERATION');
    check(valid(name,/^[a-z][a-z0-9-]{0,39}$/),'ROLE_NAME');
    check(typeof service==='string' && Object.hasOwn(roleServices,service),'ROLE_SERVICE');
    insist(valid(agentId, /^[\w-]{1,120}$/) && valid(requestId, /^[\w.:-]{1,160}$/) &&
      Object.keys(input).every(k => fields.includes(k)), 400, 'Supply a valid role request.');
    const deleting = operation === 'delete';
    check(deleting ? valid(input.roleId,roleId) : input.roleId===undefined,'ROLE_ID');
    if (!deleting) {
      check(valid(commit,/^[a-f0-9]{40}$/),'ROLE_COMMIT');
      check(valid(branch,/^[\w./-]{1,256}$/),'ROLE_BRANCH');
      check(valid(author,/^[\p{L}\p{N} ._-]{1,256}$/u) && author.trim()===author,'ROLE_AUTHOR');
    }

    const digest = createHash('sha256').update(JSON.stringify([scope,region,service,name])).digest('hex');
    const RoleName = prefix + roleServices[service].code + digest.slice(0, suffixLength);
    const roleArn = 'arn:aws:iam::' + account + ':role' + path + RoleName;
    async function send(command) {
      try { return await client.send(command, { abortSignal: AbortSignal.timeout(4500) }); }
      catch (error) {
        if (error.name === 'AccessDenied' || error.name === 'AccessDeniedException') {
          throw Object.assign(fault(403, 'IAM denied the application role operation. Check the reserved path and policy.'),
            { code:'ROLE_DENIED', awsDenial: iamDenial(command, roleArn, error) });
        }
        // Even a dependency failure carrying a status or error message cannot
        // insert a provider response into the agent's journal.
        if (['NoSuchEntityException','EntityAlreadyExistsException'].includes(error.name)) {
          throw Object.assign(new Error('IAM role state changed.'), { name: error.name });
        }
        throw fault(503, 'Application role operation could not be verified. Reconcile this role before retrying.');
      }
    }
    const owner = { ...tags, Name: name + '-' + service + '-role',
      'perottino:application': name, 'perottino:role-key': digest };
    const policy = trust(service, account, region, prefix);
    const binding = { RoleName, PolicyArn: policyArn };
    const result = id => ({ roleArn, roleName: RoleName, roleId: id, service, state: deleting ? 'deleted' : 'ready' });

    // A name collision is never sufficient proof of ownership. Pin each
    // mutation to the observed physical role and reject extra policies.
    async function inspect(expected) {
      const { Role } = await send(new GetRoleCommand({ RoleName }));
      const current = Object.fromEntries((Role?.Tags ?? []).map(t => [t.Key, t.Value]));
      if (Role?.Arn !== roleArn || Role.Path !== path || Role.RoleName !== RoleName || !valid(Role.RoleId, roleId) ||
        (expected && Role.RoleId !== expected) || Role.PermissionsBoundary?.PermissionsBoundaryArn !== boundaryArn ||
        !isDeepStrictEqual(readTrust(Role.AssumeRolePolicyDocument), policy) ||
        !Object.entries(owner).every(([key, value]) => current[key] === value)) throw conflict();
      const [managed, inline] = await Promise.all([send(new ListAttachedRolePoliciesCommand({ RoleName })),
        send(new ListRolePoliciesCommand({ RoleName }))]);
      if (managed.IsTruncated || inline.IsTruncated || !Array.isArray(managed.AttachedPolicies) ||
        !Array.isArray(inline.PolicyNames) || inline.PolicyNames.length || managed.AttachedPolicies.length > 1 ||
        managed.AttachedPolicies.some(p => p.PolicyArn !== policyArn)) throw conflict();
      return { id: Role.RoleId, attached: managed.AttachedPolicies.length === 1 };
    }
    try {
      if (deleting) {
        const { attached } = await inspect(input.roleId);
        if (attached) await send(new DetachRolePolicyCommand(binding));
        await send(new DeleteRoleCommand({ RoleName }));
        return result(input.roleId);
      }
      const provenance = { ...owner, 'factory:created-by': agentId, 'factory:created-at': new Date(now()).toISOString(),
        'factory:expires-at': 'none', 'factory:creation-run-id': requestId, 'factory:last-run-id': requestId,
        'factory:source-commit': commit, 'factory:last-source-commit': commit,
        'factory:source-branch': branch, 'factory:last-source-branch': branch,
        'factory:source-author': author, 'factory:last-source-author': author };
      // IAM can deny GetRole for a nonexistent name before it knows the path.
      // CreateRole is create-only. On retries, verify the existing role first.
      let expected;
      try {
        const { Role } = await send(new CreateRoleCommand({
          RoleName, Path: path, PermissionsBoundary: boundaryArn, AssumeRolePolicyDocument: JSON.stringify(policy),
          Tags: Object.entries(provenance).map(([Key,Value]) => ({Key,Value})),
        }));
        if (Role?.Arn !== roleArn || !valid(Role.RoleId, roleId)) throw conflict();
        expected = Role.RoleId;
      } catch (error) {
        if (error.name !== 'EntityAlreadyExistsException') throw error;
      }
      // IAM attachment reads are eventually consistent. Never report success
      // until the exact managed policy and service trust have been read back.
      let submitted = false;
      for (let attempt = 0; attempt < 6; attempt++) {
        if (attempt) await pause(125 * 2 ** (attempt - 1));
        try {
          const { id, attached } = await inspect(expected);
          expected = id;
          if (attached) return result(id);
          if (!submitted) {
            await send(new AttachRolePolicyCommand(binding));
            submitted = true;
          }
        } catch (error) {
          if (error.name !== 'NoSuchEntityException') throw error;
        }
      }
      throw fault(503, 'Application role is still propagating. Retry ensure with the same service and name.');
    } catch (error) {
      if (error.status) throw error;
      throw fault(503, 'Application role operation could not be verified. Reconcile this role before retrying.');
    }
  };
}
