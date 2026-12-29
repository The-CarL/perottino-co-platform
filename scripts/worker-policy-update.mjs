import { assertWorkerAccess, assertWorkerShape } from './employee-access-gate.mjs';
// Offline builder for an employee policy change on a running hosted installation.
// The caller supplies the verified CloudFormation template and the previous
// deployment receipt. Staging and reviewing the change set are separate steps.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { resourceTags } from '../infra/foundation.mjs';
import { synthHosted } from '../infra/hosted.mjs';
import { infrastructureNames } from '../infra/naming.mjs';
import { projectDeploymentAccess, projectManagedPolicies, workerTagGuards, WORKER_POLICY_LIMIT } from '../infra/project-permissions.mjs';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

// A verified release receipt can authorize replacing the old Workload grants.
// Keep all existing denials and check every other role field independently.
function verifyLegacyWorkload(target, policies, next) {
  const doc = policies?.[0]?.PolicyDocument;
  const rules = doc?.Statement;
  const guards = workerTagGuards(projectDeploymentAccess(target).tags);
  check(Array.isArray(policies) && policies.length === 1 && policies[0].PolicyName === 'Workload' &&
    doc?.Version === '2012-10-17' && Array.isArray(rules) &&
    rules.some(rule => rule.Effect === 'Allow') &&
    guards.every(guard => rules.some(rule => isDeepStrictEqual(rule, guard))) &&
    rules.every(rule => rule.Effect === 'Allow' ||
      (rule.Effect === 'Deny' && next.some(deny => isDeepStrictEqual(deny, rule)))),
  'Unexpected legacy Workload or missing ownership protection.');
}

export function buildWorkerPolicyUpdate({
  template, config, scope, release, source, runId, branch, author, previousPolicyArns, previousWorkerRole,
}) {
  const role = template?.Resources?.WorkerRole;
  const task = template?.Resources?.WorkerTask;
  check(role?.Type === 'AWS::IAM::Role' && task?.Type === 'AWS::ECS::TaskDefinition',
    'Expected the hosted employee role and task.');
  const { account, region, resourceNamePrefix, factoryScopedNames, projectDns } = config;
  const target = { account, region, resourceNamePrefix, factoryScopedNames, projectDns, scope,
    permissionsBoundaryArn:config.permissionsBoundaryArn, protectedResourceArns:config.protectedResourceArns };
  const path = 'arn:aws:iam::' + account + ':policy/factory/' + scope + '/' +
    infrastructureNames(scope, config).label('employee') + '-';
  check(Array.isArray(previousPolicyArns) && previousPolicyArns.length > 0 && previousPolicyArns.length <= WORKER_POLICY_LIMIT &&
    previousPolicyArns.every(arn => typeof arn === 'string' && arn.startsWith(path) &&
      /^[a-z0-9-]+-[a-f0-9]{16}$/.test(arn.slice(path.length))) &&
    new Set(previousPolicyArns).size === previousPolicyArns.length &&
    isDeepStrictEqual(role.Properties.ManagedPolicyArns, previousPolicyArns),
  'Employee policy attachments differ from the scoped release receipt.');
  // Never stage a wildcard rotation under the shared permissions boundary.
  // synthHosted separately validates the worker policy path, name and digest.
  check(typeof config.workerPermissionsBoundaryArn === 'string' &&
    config.workerPermissionsBoundaryArn !== config.permissionsBoundaryArn &&
    role.Properties.PermissionsBoundary === config.workerPermissionsBoundaryArn,
  'Employee role binding requires the installed dedicated worker permissions boundary.');
  if (previousWorkerRole !== undefined) {
    check(isDeepStrictEqual(role, previousWorkerRole),
      'Deployed role differs from the previous employee role receipt.');
  }

  // Previous IAM releases can have their own attribution. Keep the task's
  // runtime provenance and validate both resources against the hosted stack.
  const tags = Object.fromEntries(task.Properties.Tags.filter(t => t.Key.startsWith('factory:') &&
    t.Key !== 'factory:s').map(t => [t.Key, t.Value]));
  const changes = { 'factory:last-source-commit': source, 'factory:last-run-id': runId,
    'factory:last-source-branch': branch, 'factory:last-source-author': author };
  const prior = Object.fromEntries(role.Properties.Tags.filter(t => Object.hasOwn(changes, t.Key))
    .map(t => [t.Key, t.Value]));
  const next = resourceTags({ tags, overrides: { WorkerRole: changes } }, ['WorkerRole']).WorkerRole;
  check(next['factory:s'] === scope && tags['factory:last-source-commit'] === release &&
    template.Resources.WebFn?.Properties.Environment.Variables.PEROTTINO_RELEASE === release &&
    template.Resources.WebFn.Properties.Code.ImageUri === config.lambdaImage,
  'Wrong installation or runtime release.');
  const policies = projectManagedPolicies(target);
  const managed = policies.flatMap(p => p.document.Statement);
  assertWorkerAccess(target, managed);
  const updated = structuredClone(template);
  const worker = updated.Resources.WorkerRole.Properties;
  const outdir = mkdtempSync(join(tmpdir(), 'employee-policy-'));
  try {
    const provenance = { tags, overrides: { WorkerRole: prior } };
    const expected = synthHosted(config, provenance, outdir).template.Resources;
    // A policy-only release cannot retire the old API's privileges or update its image.
    check(isDeepStrictEqual(template.Resources.ManagerRole?.Properties.Policies,expected.ManagerRole.Properties.Policies) &&
      template.Resources.ManagerRole?.Properties.ManagedPolicyArns === undefined &&
      isDeepStrictEqual(template.Resources.ManagerFn?.Properties.Environment,expected.ManagerFn.Properties.Environment),
      'Employee API drift or obsolete provisioning grants. Use a full hosted rollout.');
    for (const id of ['ProjectRuntimeRole','ApplicationEcsExecutionRole','ApplicationEcsTaskRole',
      'ApplicationCodeBuildRole','ApplicationStatesRole']) {
      const current=template.Resources[id]?.Properties;
      const next=expected[id].Properties;
      check(isDeepStrictEqual(current?.Policies,next.Policies) &&
        isDeepStrictEqual(current?.ManagedPolicyArns,next.ManagedPolicyArns) &&
        current?.PermissionsBoundary===next.PermissionsBoundary &&
        isDeepStrictEqual(current?.AssumeRolePolicyDocument,next.AssumeRolePolicyDocument),
      'Application role drift. Use a full hosted rollout to keep resource protections aligned.');
    }
    check(isDeepStrictEqual(task, expected.WorkerTask), 'Employee task or configuration drifted.');
    check(isDeepStrictEqual(expected.WorkerRole.Properties.ManagedPolicyArns, policies.map(p => p.arn)),
      'Generated policies disagree with the hosted release.');
    const generated = expected.WorkerRole.Properties.Policies;
    const inline = generated.flatMap(policy => policy.PolicyDocument.Statement);
    assertWorkerShape(managed, inline);
    const baseline = structuredClone(expected.WorkerRole);
    baseline.Properties.ManagedPolicyArns = previousPolicyArns;
    if (previousWorkerRole !== undefined && !isDeepStrictEqual(role.Properties.Policies, generated)) {
      verifyLegacyWorkload(target, previousWorkerRole.Properties.Policies, inline);
      baseline.Properties.Policies = previousWorkerRole.Properties.Policies;
    }
    check(isDeepStrictEqual(role, baseline),
      'Employee role binding, trust, boundary, tags or inline policy drifted.');
    worker.Policies = generated;
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }

  worker.ManagedPolicyArns = policies.map(p => p.arn);
  for (const tag of worker.Tags) if (Object.hasOwn(changes, tag.Key)) tag.Value = next[tag.Key];
  return { template: updated, policies, release, source };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { input: { type: 'string' }, output: { type: 'string' } } });
  check(values.input && values.output, 'Supply a private --input JSON file and a new --output path.');
  let input;
  try { input = JSON.parse(readFileSync(values.input, 'utf8')); }
  catch { throw new Error('Cannot read the private employee policy input.'); }
  const result = buildWorkerPolicyUpdate(input);
  writeFileSync(values.output, JSON.stringify(result) + '\n', { mode: 0o600, flag: 'wx' });
}
