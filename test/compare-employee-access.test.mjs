import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { synthHosted } from '../infra/hosted.mjs';
import { managedPolicy, projectManagedPolicies, WORKER_POLICY_LIMIT } from '../infra/project-permissions.mjs';
import { compareEmployeeAccess, runComparison } from '../scripts/compare-employee-access.mjs';

const scope = '11111111-1111-4111-8111-111111111111-dev';
const account = '111111111111';
const config = { account, region: 'us-east-1', scope, factoryScopedNames: true };
const policy = (...statements) => ({ Version: '2012-10-17', Statement: statements });
const condition = { StringEquals: { 'aws:RequestedRegion': 'us-east-1' } };
const allow = { Effect: 'Allow', Action: ['ecs:DescribeTaskDefinition', 'ecs:ListClusters'], Resource: '*', Condition: condition };
const deny = { Effect: 'Deny', Action: 'iam:PassRole', Resource: ['private-role', 'other-role'] };
const obligations = [
  { id: 'worker.ecs.inspect', sim: [['inspect', 'ecs:DescribeTaskDefinition', 'allow']] },
  { id: 'worker.ecs.list', sim: [['list', 'ecs:ListClusters', 'allow']] },
];
const worker = o => o.template.Resources.WorkerRole.Properties;
function fixture() {
  const attached = managedPolicy(config, 'employee-compute', [allow, deny]);
  const role = {
    Type: 'AWS::IAM::Role', Properties: {
      Path: '/factory/' + scope + '/', PermissionsBoundary: 'private-boundary',
      AssumeRolePolicyDocument: { Statement: [{ Principal: { Service: 'ecs-tasks.amazonaws.com' } }] },
      ManagedPolicyArns: [attached.arn],
      Policies: [{ PolicyDocument: policy({ Effect: 'Allow', Action: 'lambda:InvokeFunction',
        Resource: { 'Fn::GetAtt': ['PrivateFunction', 'Arn'] } }) }],
    },
  };
  return structuredClone({ template: { Resources: { WorkerRole: role,
    WorkerTask: { Properties: { TaskRoleArn: { 'Fn::GetAtt': ['WorkerRole', 'Arn'] } } },
  } }, policies: [attached], obligations });
}

function privateFolder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'employee-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('worker grants compare independently of statement packing, casing, duplicate rules and list ordering', () => {
  const before = fixture(), after = fixture();
  after.policies = [managedPolicy(config, 'employee-inspection', [
    { ...deny, Resource: deny.Resource.toReversed() },
    { ...allow, Action: 'ecs:listclusters', Sid: 'reordered' },
    { ...allow, Action: 'ecs:DescribeTaskDefinition', Resource: ['*'], Condition: {
      StringEquals: { 'aws:RequestedRegion': ['us-east-1'] },
    } },
    { ...allow, Action: 'ecs:DescribeTaskDefinition' },
  ])];
  worker(after).ManagedPolicyArns = [after.policies[0].arn];
  const report = compareEmployeeAccess(before, after);
  assert.deepEqual(report.grants, { added: [], removed: [] });
  assert.deepEqual(report.denies, { added: [], removed: [] });
  assert.deepEqual(report.roles.changed, [{ id: 'WorkerRole', fields: ['attachments'] }]);
});

test('NotAction stays a single complement per target and never exposes private scope', () => {
  const snapshot = (effect, ...sets) => {
    const s = fixture();
    for (const NotAction of sets) worker(s).Policies[0].PolicyDocument.Statement.push({
      Effect:effect, NotAction, Resource:'arn:aws:*:us-east-1:' + account + ':*',
      Condition:{StringEquals:{'aws:ResourceTag/factory:s':'private-owner'}},
    });
    return s;
  };
  for (const [effect, group] of [['Allow','grants'],['Deny','denies']]) {
    const combined = snapshot(effect, ['iam:*','ecs:Delete*']);
    const reordered = snapshot(effect, ['ECS:delete*','IAM:*','iam:*']);
    assert.equal(compareEmployeeAccess(combined, reordered).changed, false);
    const report = compareEmployeeAccess(combined, snapshot(effect, 'ecs:Delete*', 'iam:*'));
    assert.deepEqual(report[group].removed.map(row => row.action), ['NotAction(ecs:delete*,iam:*)']);
    assert.deepEqual(report[group].added.map(row => row.action), ['NotAction(ecs:delete*)','NotAction(iam:*)']);
    assert.equal(report[group].removed[0].scope, 'pattern');
    assert.doesNotMatch(JSON.stringify(report), /private|arn:aws|factory:s|111111111111|us-east-1/i);
  }
});

test('comparison fails closed on ambiguous, empty or malformed action selectors', () => {
  for (const selector of [{}, {Action:'*', NotAction:'iam:*'}, {Action:[]}, {NotAction:[]},
    {NotAction:['iam:*', '']}, {NotAction:'*:Update*'}, {NotAction:null}, {NotAction:'iam:*', Effect:'Invalid'}]) {
    const bad = fixture();
    worker(bad).Policies[0].PolicyDocument.Statement.push({Effect:'Allow', Resource:'*', ...selector});
    assert.throws(() => compareEmployeeAccess(bad, bad));
  }
});

test('diff shows widened scope, removed denies, lost operations, trust and expected outcomes separately', () => {
  const before = fixture(), after = fixture();
  after.policies = [managedPolicy(config, 'employee-changed', [
    { Effect: 'Allow', Action: 'ecs:ListClusters', Resource: '*' },
    { Effect: 'Deny', Action: 'ecs:RunTask', Resource: '*' },
  ])];
  worker(after).ManagedPolicyArns = [after.policies[0].arn];
  worker(after).PermissionsBoundary = 'private-replacement';
  worker(after).AssumeRolePolicyDocument = { Statement: [{ Principal: '*' }] };
  worker(after).Policies[0].PolicyDocument.Statement[0].Resource = 'arn:aws:lambda:us-east-1:' + account + ':function:private';
  after.template.Resources.ApplicationEcsExecutionRole = structuredClone(after.template.Resources.WorkerRole);
  after.obligations[0].sim[0][2] = 'deny';
  after.obligations[1] = { id: 'worker.ecs.new', sim: [] };
  const diff = compareEmployeeAccess(before, after);
  assert.equal(diff.changed, true);
  assert.deepEqual(diff.grants.added.map(r => r.action), ['ecs:ListClusters', 'lambda:InvokeFunction']);
  assert.equal(diff.grants.added[0].condition, null);
  assert.deepEqual(diff.grants.removed.map(r => r.action), ['ecs:DescribeTaskDefinition', 'ecs:ListClusters', 'lambda:InvokeFunction']);
  assert.ok(diff.grants.removed[1].condition);
  assert.equal(diff.grants.removed[2].scope, 'expression');
  assert.equal(diff.denies.removed.length, 2);
  assert.equal(diff.denies.added[0].action, 'ecs:RunTask');
  assert.deepEqual(diff.roles.added, ['ApplicationEcsExecutionRole']);
  assert.deepEqual(diff.roles.changed, [{ id: 'WorkerRole', fields: ['boundary', 'trust', 'attachments'] }]);
  assert.deepEqual(diff.obligations.added, ['worker.ecs.new']);
  assert.deepEqual(diff.obligations.removed, ['worker.ecs.list']);
  assert.equal(diff.obligations.changed[0].id, 'worker.ecs.inspect');
  assert.notEqual(diff.obligations.changed[0].before, diff.obligations.changed[0].after);
  assert.doesNotMatch(JSON.stringify(diff), /private|other-role|arn:aws|us-east-1|111111111111|Fn::|Principal/i);
});

test('review covers every attachment up to the installation quota and refuses overflow', () => {
  const snapshot = fixture();
  assert.equal(WORKER_POLICY_LIMIT,20);
  const add = i => {
    const entry = managedPolicy(config, 'employee-protect-existing-' + i,
      [{ ...deny, Resource:'arn:aws:iam::'+account+':role/protected-test-'+i }]);
    worker(snapshot).ManagedPolicyArns.push(entry.arn);
    snapshot.policies.push(entry);
  };
  for (let i=1;i<WORKER_POLICY_LIMIT;i++) add(i);
  assert.equal(compareEmployeeAccess(snapshot,snapshot).changed,false);
  assert.equal(compareEmployeeAccess(fixture(),snapshot).denies.added.length,WORKER_POLICY_LIMIT-1);
  add(WORKER_POLICY_LIMIT);
  assert.throws(()=>compareEmployeeAccess(snapshot,snapshot),/Incomplete employee/);
});

test('incomplete, ambiguous or tampered employee snapshots cannot produce an empty diff', () => {
  for (const edit of [
    s => { s.policies.length = 0; },
    s => { s.template.Resources.WorkerRole.Metadata={ProtectedResourceArns:['arn:aws:apigateway:us-east-1::/apis/existing01']}; },
    s => s.policies.push(s.policies[0]),
    s => { s.policies[0].document.Statement[0].Action = '*'; },
    s => { s.template.Resources.WorkerTask.Properties.TaskRoleArn = 'other'; },
    s => { worker(s).Path = '/factory/other/'; },
    s => { worker(s).Policies[0].PolicyDocument.Statement[0].NotResource = '*'; },
    s => { delete worker(s).PermissionsBoundary; },
    s => { delete s.obligations; },
    s => s.obligations.push(s.obligations[0]),
  ]) {
    const bad = fixture();
    edit(bad);
    assert.throws(() => compareEmployeeAccess(fixture(), bad));
  }
});

test('the CLI ignores unrelated policies and never prints private files, parser errors or credentials', t => {
  const dir = privateFolder(t), input = join(dir, 'private-input'), output = join(dir, 'private-output');
  const snapshot = fixture();
  snapshot.policies.push({ arn: 'unrelated', document: policy({ Effect: 'Allow', Action: 'unused:action', Resource: '*' }) });
  snapshot.credentials = 'do-not-print';
  writeFileSync(input, JSON.stringify(snapshot), { mode: 0o600 });
  const run = (...args) => {
    let stdout = '', stderr = '';
    const status = runComparison(['--before', input, '--after', input, ...args],
      text => { stdout += text; }, text => { stderr += text; });
    return { status, stdout, stderr };
  };
  const first = run('--output', output);
  assert.equal(first.status, 0);
  assert.equal(first.stdout + first.stderr, '');
  assert.equal(statSync(output).mode & 0o777, 0o600);
  const text = readFileSync(output, 'utf8');
  assert.equal(JSON.parse(text).changed, false);
  assert.doesNotMatch(text, /unused|private|do-not-print|unrelated/);
  assert.equal(run().stdout, text);
  assert.equal(run('--output', output).status, 1);
  assert.equal(readFileSync(output, 'utf8'), text);
  writeFileSync(input, 'do-not-print');
  const failure = run();
  assert.equal(failure.status, 1);
  assert.doesNotMatch(failure.stdout + failure.stderr, /private-input|do-not-print|SyntaxError/);
});

test('real synthesized employee role and staged policy package are compatible with the comparison', t => {
  const read = name => JSON.parse(readFileSync(new URL('../infra/example-' + name + '.json', import.meta.url)));
  const config = read('hosted'), provenance = read('provenance');
  const scope = provenance.tags['factory:project-id'] + '-' + provenance.tags['factory:environment'];
  const template = synthHosted(config, provenance, privateFolder(t)).template;
  const before = { template, policies: projectManagedPolicies({ ...config, scope }), obligations };
  const after = structuredClone(before);
  after.policies.reverse();
  worker(after).ManagedPolicyArns.reverse();
  assert.equal(compareEmployeeAccess(before, after).changed, false);
});
