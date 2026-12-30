import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkEmployeeCapabilities, compileExample, runDiagnostic } from '../scripts/check-employee-capabilities.mjs';

const compiled = await compileExample();
const inline = snapshot => snapshot.template.Resources.WorkerRole.Properties.Policies[0].PolicyDocument.Statement;
const byLabel = (report, label) => report.checks.find(c => c.label === label);

function verifyDirectGaps(report) {
  // Keep the direct requirements in place. Closing a gap should never break this test.
  const known = new Map([
    ['owned revision retirement','blocked'],
    ['direct mapping','unverifiedIsolation'],
    ['direct mapping tags','missingCapability'],
  ]);
  const issues=report.checks.filter(c=>c.issue);
  for (const row of issues) assert.equal(row.issue,known.get(row.label),row.label);
  for (const [label,issue] of known) {
    const row=byLabel(report,label);
    assert.equal(row.expect,'allow',label);
    if ((row.decision==='allowed') !== (row.expect==='allow')) assert.equal(row.issue,issue,label);
  }
  assert.equal(report.complete,issues.length===0);
  assert.equal(report.regressions,issues.filter(c=>c.issue!=='blocked').length);
}

function runner(t, snapshot) {
  const folder = mkdtempSync(join(tmpdir(), 'private-review-'));
  t.after(() => rmSync(folder, { recursive:true, force:true }));
  const path = join(folder, 'private-snapshot.json');
  writeFileSync(path, JSON.stringify(snapshot), { mode:0o600 });
  return async (...args) => {
    let stdout = '', stderr = '';
    const status = await runDiagnostic(['--snapshot',path,...args], text => { stdout += text; }, text => { stderr += text; });
    assert.doesNotMatch(stdout + stderr, /arn:aws|11111111|example\.test|ZEXAMPLE|private-review-|do-not-print/);
    return { status, stderr, report:stdout ? JSON.parse(stdout) : undefined };
  };
}

test('the compiled worker can deliver a public function and protects existing mappings', () => {
  const report = checkEmployeeCapabilities(compiled);
  assert.equal(report.liveVerified, false);
  for (const action of ['cloudformation:ListStacks','ecs:DescribeTaskDefinition','ecs:DescribeExpressGatewayService',
    'route53:ListResourceRecordSets','route53:ChangeResourceRecordSets','iam:GetRole','iam:PassRole',
    'iam:CreateRole','iam:TagRole','iam:AttachRolePolicy','iam:DetachRolePolicy','iam:DeleteRole',
    'cloudformation:CreateStack','cloudformation:UpdateStack','cloudformation:RollbackStack','cloudformation:DeleteStack',
    'logs:CreateLogGroup','logs:DeleteLogGroup','lambda:CreateFunction','lambda:UpdateFunctionCode',
    'lambda:CreateFunctionUrlConfig','lambda:AddPermission','lambda:InvokeFunctionUrl','lambda:RemovePermission',
    'lambda:DeleteFunctionUrlConfig','lambda:DeleteFunction','ecs:RegisterTaskDefinition','ecs:DeleteTaskDefinitions',
    'lambda:CreateEventSourceMapping','lambda:UpdateEventSourceMapping','lambda:DeleteEventSourceMapping']) {
    const requested = report.checks.filter(c => c.action === action && c.expect === 'allow');
    assert.ok(requested.length && requested.every(c => c.decision === 'allowed'), action);
  }
  assert.equal(byLabel(report,'foreign express service').expect, 'deny');
  verifyDirectGaps(report);
});

test('full review demands direct employee rights even when the API has separate permissions', async t => {
  const run = runner(t, compiled);
  const full = await run(), partial = await run('--report');
  assert.equal(full.report.source, 'private-snapshot');
  assert.deepEqual(full.report, partial.report);
  verifyDirectGaps(full.report);
  assert.equal(partial.status,full.report.regressions ? 1 : 0);
  assert.equal(full.report.blocked, full.report.checks.filter(c => c.issue === 'blocked').length);
  assert.equal(full.status, full.report.complete ? 0 : 1);
  for (const label of ['direct service tags','standalone task tags']) {
    assert.equal(byLabel(full.report,label).decision, 'allowed', label);
  }
  for (const label of ['direct service','direct service update','direct standalone task',
    'owned revision retirement','direct mapping','direct mapping tags']) {
    const row = byLabel(full.report,label);
    assert.equal(row.expect, 'allow', label);
    if (row.decision !== 'allowed') {
      assert.equal(row.issue, label === 'owned revision retirement' ? 'blocked' : 'missingCapability');
      assert.ok(row.limitation);
      assert.equal(full.status, 1);
      assert.equal(partial.report.complete, false);
    }
  }
});

test('report mode fails closed on a new cross-policy deny, even with a wider allow', async t => {
  const snapshot = structuredClone(compiled);
  const action = ['cloudformation:ListStacks','ecs:DescribeTaskDefinition','lambda:AddPermission'];
  inline(snapshot).push({ Effect:'Allow', Action:action, Resource:'*' }, { Effect:'Deny', Action:action, Resource:'*' });
  const { status, report } = await runner(t,snapshot)('--report');
  assert.equal(status, 1);
  for (const name of action) {
    const row = report.checks.find(c => c.action === name && c.expect === 'allow');
    assert.equal(row.decision, 'explicitDeny');
    assert.equal(row.issue, 'missingCapability');
  }
});

test('a broader API role or an unattached policy cannot repair missing employee permissions', () => {
  const snapshot = structuredClone(compiled);
  const allow = { Effect:'Allow', Action:'lambda:CreateFunction', Resource:'*' };
  snapshot.template.Resources.ManagerRole.Properties.Policies[0].PolicyDocument.Statement.push(allow);
  snapshot.policies.push({ arn:'unattached', document:{ Statement:[allow] } });
  // Removing the sole wildcard leaves no worker authority. Unattached
  // documents and grants on another principal cannot supply it.
  const worker=snapshot.template.Resources.WorkerRole.Properties;
  const broad=snapshot.policies.find(p=>p.document.Statement.some(s=>s.Action==='*'&&s.Effect==='Allow'));
  assert.ok(worker.ManagedPolicyArns.includes(broad.arn));
  worker.ManagedPolicyArns=worker.ManagedPolicyArns.filter(a=>a!==broad.arn);
  const row = byLabel(checkEmployeeCapabilities(snapshot), 'function creation');
  assert.equal(row.decision, 'implicitDeny');
  assert.equal(row.issue, 'missingCapability');
});

test('opening unscoped operations does not count as safe delivery, even in report mode', async t => {
  const snapshot = structuredClone(compiled);
  inline(snapshot).push({ Effect:'Allow', Action:['ecs:DeregisterTaskDefinition','lambda:CreateEventSourceMapping',
    'route53:ChangeResourceRecordSets','iam:PassRole','dynamodb:TagResource'], Resource:'*' });
  const { status, report } = await runner(t,snapshot)('--report');
  assert.equal(status, 1);
  assert.equal(report.complete, false);
  // The new explicit DNS deny must still override a second unrestricted grant.
  assert.equal(byLabel(report,'mixed record batch').decision,'explicitDeny');
  assert.equal(byLabel(report,'parent zone').decision,'explicitDeny');
  for (const label of ['global revision retirement','foreign mapping target',
    'platform role','wrong service ApplicationEcsTaskRole','claim platform table']) {
    assert.equal(byLabel(report,label).decision,'explicitDeny',label);
  }
  verifyDirectGaps(report);
});

test('reject incomplete managed policies and misbound workload roles without logging private inputs', async t => {
  for (const change of [
    s => { s.template.Resources.State.Properties.TableName = undefined; },
    s => { s.policies[0].document.Statement[0].Resource = 'do-not-print'; },
    s => { s.template.Resources.WorkerTask.Properties.TaskRoleArn = { 'Fn::GetAtt':['ManagerRole','Arn'] }; },
    s => { s.template.Resources.ApplicationEcsTaskRole.Properties.AssumeRolePolicyDocument.Statement[0].Principal = '*'; },
    s => { s.template.Resources.WorkerTask.Properties.ContainerDefinitions[0].Environment
      .find(e => e.Name === 'PEROTTINO_PROJECT_ECS_TASK_ROLE_ARN').Value = { 'Fn::GetAtt':['WorkerRole','Arn'] }; },
  ]) {
    const snapshot = structuredClone(compiled);
    change(snapshot);
    const result = await runner(t, snapshot)('--report');
    assert.equal(result.status, 2);
    assert.equal(result.report, undefined);
    assert.match(result.stderr, /Cannot check employee capabilities/);
  }
});

test('generated state table requires the actual physical name, and it cannot override a literal', () => {
  const snapshot = structuredClone(compiled);
  snapshot.physical = {State:'generated-state-table'};
  assert.throws(() => checkEmployeeCapabilities(snapshot));
  delete snapshot.template.Resources.State.Properties.TableName;
  const result = checkEmployeeCapabilities(snapshot);
  assert.equal(byLabel(result,'platform table').expect, 'deny');
  verifyDirectGaps(result);
  snapshot.physical.State = '*';
  assert.throws(() => checkEmployeeCapabilities(snapshot));
});

test('the actual worker must hold each configured ECS grant and stay outside unrelated services', async t => {
  const candidate = structuredClone(compiled);
  const report = checkEmployeeCapabilities(candidate);
  assert.equal(report.liveVerified, false);
  verifyDirectGaps(report);
  for (const label of ['direct service','direct service update','direct standalone task']) {
    const row = byLabel(report,label);
    assert.equal(row.decision,'allowed',label);
    assert.ok(row.limitation, 'Report indirect attachment risk');
    assert.equal(row.issue,undefined);
  }
  for (const label of ['foreign standalone cluster','foreign revision','unowned service update',
    'create with foreign task definition','untagged standalone task','untagged service','claim unrelated untagged mapping']) {
    assert.equal(byLabel(report,label).expect,'deny',label);
  }
  inline(candidate).push({Effect:'Deny',Action:['ecs:CreateService','ecs:UpdateService','ecs:RunTask'],Resource:'*'});
  const failed = await runner(t,candidate)('--report');
  assert.equal(failed.status,1);
  for (const label of ['direct service','direct service update','direct standalone task']) {
    assert.equal(byLabel(failed.report,label).issue,'missingCapability',label);
  }
});

test('an apparent mapping tag fix must not allow claiming pre-existing mappings', () => {
  const snapshot = structuredClone(compiled);
  const baseline = checkEmployeeCapabilities(snapshot);
  assert.equal(byLabel(baseline,'owned mapping tags').decision,'allowed');
  for (const label of ['claim unrelated untagged mapping','claim foreign tagged mapping']) {
    assert.equal(byLabel(baseline,label).expect,'deny');
    assert.notEqual(byLabel(baseline,label).decision,'allowed');
  }
  inline(snapshot).push({Effect:'Allow',Action:'lambda:TagResource',Resource:'arn:aws:lambda:*:*:event-source-mapping:*'});
  const report = checkEmployeeCapabilities(snapshot);
  assert.equal(byLabel(report,'claim unrelated untagged mapping').decision,'explicitDeny');
});

test('role settings must match the shared permissions boundary and project policy', () => {
  for (const key of ['PEROTTINO_PROJECT_ROLE_POLICY_ARN','PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN']) {
    const candidate = structuredClone(compiled);
    const env = candidate.template.Resources.WorkerTask.Properties.ContainerDefinitions[0].Environment;
    env.find(e=>e.Name===key).Value+='-other';
    assert.throws(()=>checkEmployeeCapabilities(candidate));
  }
});

test('worker can manage an API v2 without permission to modify inventoried or protected resources', async t => {
  const snapshot=structuredClone(compiled);
  inline(snapshot).push({ Effect:'Allow', Action:['apigateway:*','dynamodb:*'], Resource:'*' });
  const result=await runner(t,snapshot)('--report');
  for (const label of ['API v2 creation','API v2 routes','API v2 update','API v2 deletion'])
    assert.equal(byLabel(result.report,label).decision,'allowed',label);
  for (const label of ['protected API v2 1','protected API v2 routes 1','protected table tag','protected tag removal'])
    assert.equal(byLabel(result.report,label).decision,'explicitDeny',label);
  for (const label of ['untagged API v2 creation','unowned API v2 deletion'])
    assert.equal(byLabel(result.report,label).decision,'explicitDeny',label);
  assert.ok(!JSON.stringify(result.report).includes('existing01'));
});

test('direct DNS checks distinguish protected names and a residual legacy role grant', () => {
  const snapshot=structuredClone(compiled);
  const result=checkEmployeeCapabilities(snapshot);
  for (const label of ['protected record 1 create','protected record 1 update','protected record 1 delete','mixed record batch'])
    assert.equal(byLabel(result,label).decision,'explicitDeny',label);
  assert.equal(byLabel(result,'nested child record').decision,'allowed');
  inline(snapshot).push({ Effect:'Allow', Action:'iam:PassRole', Resource:'arn:aws:iam::*:role/factory/*/dns/*' });
  assert.equal(byLabel(checkEmployeeCapabilities(snapshot),'legacy DNS pass role').decision,'explicitDeny');
});
