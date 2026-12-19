import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { synthHosted } from '../infra/hosted.mjs';
import { projectManagedPolicies, WORKER_POLICY_LIMIT } from '../infra/project-permissions.mjs';
import { buildWorkerPolicyUpdate } from '../scripts/worker-policy-update.mjs';

function fixture(t, existing = false, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'policy-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const read = name => JSON.parse(readFileSync(new URL('../infra/example-' + name + '.json', import.meta.url)));
  const config = { ...read('hosted'), existingDeployment: existing, factoryScopedNames: existing, ...options };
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

test('policy-only rotation checks every previous attachment through the configured quota', t => {
  const input=fixture(t);
  const refs=input.template.Resources.WorkerRole.Properties.ManagedPolicyArns;
  const arn=i=>refs[0].replace(/[a-f0-9]{16}$/,i.toString(16).padStart(16,'0'));
  while (refs.length<WORKER_POLICY_LIMIT) refs.push(arn(refs.length));
  input.previousPolicyArns=[...refs];
  assert.ok(buildWorkerPolicyUpdate(input).policies.length);
  refs.push(arn(WORKER_POLICY_LIMIT));
  input.previousPolicyArns=[...refs];
  assert.throws(()=>buildWorkerPolicyUpdate(input),/attachments/);
});

test('policy-only rotation preserves protected metadata and refuses an inventory change', t => {
  const protectedResourceArns=['arn:aws:apigateway:us-east-1::/apis/abc123xyz0'];
  const input=fixture(t,true,{protectedResourceArns});
  const result=buildWorkerPolicyUpdate(input);
  assert.deepEqual(result.template.Resources.WorkerRole.Metadata.ProtectedResourceArns,protectedResourceArns);
  assert.deepEqual(result.policies,projectManagedPolicies({...input.config,scope:input.scope}));
  input.config.protectedResourceArns=[];
  assert.throws(()=>buildWorkerPolicyUpdate(input),/role binding|configuration drifted/);
});

test('IAM-only updates cannot leave an application role without its resource guards', t => {
  for (const id of ['ProjectRuntimeRole','ApplicationEcsExecutionRole','ApplicationEcsTaskRole',
    'ApplicationCodeBuildRole','ApplicationStatesRole']) {
    const input = fixture(t,true);
    const role = input.template.Resources[id].Properties;
    const doc = role.Policies[0].PolicyDocument;
    const saved = doc.Statement.length;
    doc.Statement = doc.Statement.filter(rule => rule.Effect !== 'Deny');
    assert.ok(doc.Statement.length < saved);
    assert.throws(() => buildWorkerPolicyUpdate(input), /Application role drift/);
  }
});
