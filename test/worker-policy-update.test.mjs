import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { synthHosted } from '../infra/hosted.mjs';
import { projectManagedPolicies } from '../infra/project-permissions.mjs';
import { buildWorkerPolicyUpdate } from '../scripts/worker-policy-update.mjs';

function fixture(t, existing = false) {
  const dir = mkdtempSync(join(tmpdir(), 'policy-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const read = name => JSON.parse(readFileSync(new URL('../infra/example-' + name + '.json', import.meta.url)));
  const config = { ...read('hosted'), existingDeployment: existing, factoryScopedNames: existing };
  const provenance = read('provenance');
  if (existing) provenance.tags['factory:environment'] = 'dev';
  const { tags } = provenance;
  const scope = tags['factory:project-id'] + '-' + tags['factory:environment'];
  const template = synthHosted(config, provenance, dir).template;
  const role = template.Resources.WorkerRole.Properties;
  role.ManagedPolicyArns[0] = role.ManagedPolicyArns[0].replace(/[0-9a-f]{16}$/, '0123456789abcdef');
  return { config, scope, template, previousPolicyArns: [...role.ManagedPolicyArns],
    release: tags['factory:last-source-commit'], source: 'c'.repeat(40), runId: 'test-policy-1',
    branch: 'feature/test', author: 'Test Operator' };
}

for (const existing of [false, true]) {
  test('policy-only update preserves the running template and supports repeat releases, existing=' + existing, t => {
    const input = fixture(t, existing);
    const before = structuredClone(input);
    const { template, policies, source, release } = buildWorkerPolicyUpdate(input);
    assert.deepEqual(input, before);
    assert.equal(source, input.source);
    assert.equal(release, input.release);
    assert.deepEqual(policies, projectManagedPolicies({ ...input.config, scope: input.scope }));
    const expected = before.template.Resources.WorkerRole.Properties;
    const changes = { 'factory:last-source-commit': source, 'factory:last-run-id': input.runId,
      'factory:last-source-author': input.author, 'factory:last-source-branch': input.branch };
    for (const tag of expected.Tags) if (Object.hasOwn(changes, tag.Key)) tag.Value = changes[tag.Key];
    expected.ManagedPolicyArns = policies.map(p => p.arn);
    assert.deepEqual(template, before.template);
    const current = { ...input, template, previousPolicyArns: expected.ManagedPolicyArns };
    assert.deepEqual(buildWorkerPolicyUpdate(current).template, template);
    const second = buildWorkerPolicyUpdate({ ...current, source: 'd'.repeat(40), runId: 'test-policy-2' });
    assert.equal(second.release, release);
    assert.deepEqual(second.template.Resources.WorkerTask, input.template.Resources.WorkerTask);
  });
}

test('refuses stale receipts, unrelated policies, wrong release and incorrect attribution', t => {
  const input = fixture(t);
  const attempt = changes => buildWorkerPolicyUpdate({ ...input, ...changes });
  assert.throws(() => attempt({ previousPolicyArns: [] }), /attachments/);
  assert.throws(() => attempt({ previousPolicyArns: input.previousPolicyArns.slice(1) }), /attachments/);
  assert.throws(() => attempt({ scope: input.scope + '-other' }), /attachments/);
  assert.throws(() => attempt({ release: 'f'.repeat(40) }), /runtime release/);
  assert.throws(() => attempt({ source: 'short' }), /full Git SHA/);
  assert.throws(() => attempt({ author: '' }), /nonsecret tag/);
  const foreign = ['arn:aws:iam::aws:policy/AdministratorAccess'];
  input.template.Resources.WorkerRole.Properties.ManagedPolicyArns = foreign;
  assert.throws(() => attempt({ previousPolicyArns: foreign }), /attachments/);
});

test('refuses role, trust, boundary, inline, runtime or task drift', t => {
  const input = fixture(t, true);
  for (const change of [
    r => { r.Path = '/different/'; },
    r => { r.RoleName = 'wrong-name'; },
    r => { r.PermissionsBoundary += 'other'; },
    r => { r.AssumeRolePolicyDocument.Statement[0].Principal.Service = 'lambda.amazonaws.com'; },
    r => { r.Policies[0].PolicyDocument.Statement.pop(); },
  ]) {
    const template = structuredClone(input.template);
    change(template.Resources.WorkerRole.Properties);
    assert.throws(() => buildWorkerPolicyUpdate({ ...input, template }), /role binding/);
  }
  const { WorkerTask, WebFn } = input.template.Resources;
  WorkerTask.Properties.TaskRoleArn = { 'Fn::GetAtt': ['OwnerRole', 'Arn'] };
  assert.throws(() => buildWorkerPolicyUpdate(input), /task or configuration/);
  WebFn.Properties.Code.ImageUri = input.config.workerImage;
  assert.throws(() => buildWorkerPolicyUpdate(input), /runtime release/);
});

test('IAM-only updates refuse to preserve employee API provisioning grants', t => {
  const input = fixture(t);
  for (const change of [
    r => { r.ManagerRole.Properties.ManagedPolicyArns = r.WorkerRole.Properties.ManagedPolicyArns; },
    r => { r.ManagerRole.Properties.Policies[0].PolicyDocument.Statement.push({Effect:'Allow',Action:'iam:CreateRole',Resource:'*'}); },
    r => { r.ManagerFn.Properties.Environment.Variables.PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN = 'other'; },
  ]) {
    const template = structuredClone(input.template);
    change(template.Resources);
    assert.throws(() => buildWorkerPolicyUpdate({ ...input, template }), /full hosted rollout/);
  }
});
