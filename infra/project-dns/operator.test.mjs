import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dnsAuthority } from './authority.mjs';
import { checkParent, operate, zonePlan } from './operator.mjs';

const config = { account: '111111111111', region: 'us-east-1', operatorRole: 'DnsOperator',
  parentZoneId: 'ZPARENT', parentDomain: 'example.test', domain: 'apps.co.example.test' };
const provenance = JSON.parse(readFileSync(new URL('../example-provenance.json', import.meta.url)));
const base = [{ Name: 'example.test.', Type: 'SOA' }, { Name: 'example.test.', Type: 'NS' },
  { Name: 'co.example.test.', Type: 'MX' }, { Name: 'www.example.test.', Type: 'A' }];
const servers = name => [1, 2, 3, 4].map(n => 'ns-' + n + '.' + name);
const values = name => servers(name).map(s => ({ Value: s + '.' }));
const scope = provenance.tags['factory:project-id'] + '-example';
const { trust, policy, roleName, roleArn, policyArn } = dnsAuthority({ ...config, scope }, 'ZCHILD');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'delegation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const c = { ...config };
  let stack;
  const state = { calls: [], creates: [], parent: structuredClone(base) };
  const id = 'ZCHILD';
  const ns = async domain => servers(domain);
  async function aws(service, op, args, region) {
    state.calls.push(op);
    assert.equal(region, c.region);
    switch (op) {
      case 'get-caller-identity': return { Account: c.account, Arn: 'arn:aws:sts::111111111111:assumed-role/DnsOperator/fixture' };
      case 'get-hosted-zone': {
        const name = args.Id === c.parentZoneId ? c.parentDomain : c.domain;
        return { HostedZone: { Id: '/hostedzone/' + args.Id, Name: name + '.', Config: { PrivateZone: !!state.private } },
          DelegationSet: { NameServers: servers(name).reverse() } };
      }
      case 'list-hosted-zones': return { HostedZones: (!stack && !state.duplicate) ? [] :
        [{ Name: c.domain + '.', Id: '/hostedzone/' + id, Config: { PrivateZone: false } }] };
      case 'list-resource-record-sets': return { IsTruncated: state.truncated, ResourceRecordSets:
        args.HostedZoneId === c.parentZoneId ? state.parent : [
          { Name: c.domain, Type: 'NS', ResourceRecords: values(c.domain) }, { Name: c.domain, Type: 'SOA' },
        ] };
      case 'create-stack': {
        state.creates.push(args);
        assert.equal(args.EnableTerminationProtection, true);
        assert.equal(args.OnFailure, 'DO_NOTHING');
        const { Resources } = JSON.parse(args.TemplateBody);
        assert.deepEqual(Object.keys(Resources), ['ApplicationDnsPermissions', 'ApplicationDnsRole', 'Zone']);
        assert.deepEqual(args.Capabilities, ['CAPABILITY_NAMED_IAM']);
        const role = Resources.ApplicationDnsRole.Properties;
        assert.deepEqual(role.PermissionsBoundary, { Ref: 'ApplicationDnsPermissions' });
        assert.deepEqual(role.ManagedPolicyArns, [role.PermissionsBoundary]);
        assert.equal(role.RoleName, roleName);
        assert.equal(Resources.Zone.Type, 'AWS::Route53::HostedZone');
        assert.equal(Resources.Zone.DeletionPolicy, 'Retain');
        assert.equal(Resources.Zone.Properties.Name, c.domain + '.');
        stack = { StackName: args.StackName, StackId: 'arn:aws:cloudformation:us-east-1:111111111111:stack/' + args.StackName + '/fixture',
          EnableTerminationProtection: true, Tags: args.Tags, StackStatus: 'CREATE_COMPLETE',
          Outputs: [{ OutputKey: 'ZoneId', OutputValue: id }, { OutputKey: 'ServiceRoleArn', OutputValue: roleArn }] };
        if (state.concurrent) state.parent.push({ Name: c.domain, Type: 'TXT' });
        if (state.uncertainStack) throw new Error('Uncertain stack creation');
        return { StackId: stack.StackId };
      }
      case 'describe-stacks': return { Stacks: [stack] };
      case 'change-resource-record-sets': {
        state.creates.push(args);
        assert.equal(args.HostedZoneId, c.parentZoneId);
        assert.deepEqual(args.ChangeBatch.Changes, [{ Action: 'CREATE',
          ResourceRecordSet: { Name: c.domain + '.', Type: 'NS', TTL: 300, ResourceRecords: values(c.domain) } }]);
        const delegation = structuredClone(args.ChangeBatch.Changes[0].ResourceRecordSet);
        delegation.ResourceRecords.reverse();
        state.parent.push(delegation);
        if (state.uncertainChange) throw new Error('Uncertain NS change');
        return { ChangeInfo: { Id: '/change/SYNTHETIC' } };
      }
      case 'get-change': return { ChangeInfo: { Id: args.Id, Status: 'INSYNC' } };
      case 'describe-stack-resource':
        assert.equal(args.LogicalResourceId, 'ApplicationDnsPermissions');
        return { StackResourceDetail: { PhysicalResourceId: policyArn } };
      case 'get-role':
        if (!stack) throw Object.assign(new Error('Missing role'), { code: 'NoSuchEntity' });
        return { Role: { Arn: roleArn, PermissionsBoundary: { PermissionsBoundaryArn: policyArn },
          Tags: stack.Tags, AssumeRolePolicyDocument: state.unsafeTrust ? {} : trust } };
      case 'list-attached-role-policies': return { AttachedPolicies: [{ PolicyArn: policyArn }] };
      case 'list-role-policies': return { PolicyNames: [] };
      case 'get-policy':
        if (!stack && !state.collision) throw Object.assign(new Error('Missing policy'), { code: 'NoSuchEntity' });
        return { Policy: { Arn: policyArn, DefaultVersionId: 'v1' } };
      case 'get-policy-version': return { PolicyVersion: { IsDefaultVersion: true, Document: policy } };
      case 'list-policy-tags': return { Tags: state.tags || [] };
      case 'tag-policy':
        assert.equal(args.PolicyArn, policyArn);
        assert.equal(state.tags, undefined);
        state.tags = args.Tags;
        return {};
      default: assert.fail('Unexpected provider operation ' + service + ' ' + op);
    }
  }
  return Object.assign(state, { c, run: phase => operate(phase, c, provenance, dir, { aws, ns }),
    read: file => JSON.parse(readFileSync(join(dir, file + '.json'))) });
}

test('operator creates the fresh retained zone and delegates exactly once. Repeating is read-only.', async t => {
  const f = fixture(t);
  await f.run('plan');
  assert.equal(f.creates.length, 0);
  await f.run('activate');
  await f.run('activate');
  await f.run('verify');
  assert.deepEqual(f.parent.slice(0, -1), base);
  assert.deepEqual(f.read('verified').projectDns, { domain: config.domain, zoneId: 'ZCHILD' });
  assert.equal(f.read('verified').roleArn, roleArn);
  assert.deepEqual(f.tags, f.read('plan').stackTags);
  assert.equal(f.creates.length, 2);
  f.parent.at(-1).TTL = 3600;
  await assert.rejects(f.run('verify'), /delegation changed/);
});

test('rejects overlapping records and mixed-zone requests', () => {
  for (const [Name, Type] of [['APPs.co.example.test.', 'CNAME'], ['x.apps.co.example.test', 'TXT'],
    ['*.co.example.test', 'A'], ['\\052.co.example.test', 'AAAA'], ['co.example.test.', 'NS'], ['co.example.test', 'CNAME']]) {
    assert.throws(() => checkParent([...base, { Name, Type }], config.parentDomain, config.domain));
  }
  for (const domain of ['apps.example.test.evil', 'example.test', '*.example.test', 'wrong.example.test']) {
    assert.throws(() => zonePlan({ ...config, domain }, provenance, 'nonce'));
  }
  assert.throws(() => dnsAuthority({ ...config, scope }, 'ZCHILD*'), /Invalid/);
});

test('service trust, stack scope and role permissions only support child records', () => {
  const grant = trust.Statement[0];
  assert.equal(grant.Action, 'sts:AssumeRole');
  assert.deepEqual(grant.Principal, { Service: 'cloudformation.amazonaws.com' });
  assert.equal(grant.Condition.ArnLikeIfExists['aws:SourceArn'],
    'arn:aws:cloudformation:us-east-1:111111111111:stack/factory-' + scope + '-r-work-dns-*/*');
  const [read, changes, write] = policy.Statement;
  assert.equal(read.Resource, 'arn:aws:route53:::hostedzone/ZCHILD');
  assert.equal(changes.Action, 'route53:GetChange');
  assert.equal(write.Resource, read.Resource);
  assert.equal(write.Action, 'route53:ChangeResourceRecordSets');
  assert.deepEqual(write.Condition['ForAllValues:StringEquals']['route53:ChangeResourceRecordSetsRecordTypes'],
    ['A', 'AAAA', 'CNAME', 'TXT', 'CAA']);
  assert.equal(write.Condition['ForAllValues:StringLike']['route53:ChangeResourceRecordSetsNormalizedRecordNames'],
    '*.apps.co.example.test');
  assert.deepEqual(Object.values(write.Condition.Null), ['false', 'false']);
  assert.equal(policy.Statement.length, 3);
});

test('pre-existing role policy and unexpected role trust stop delegation', async t => {
  for (const flag of ['collision', 'unsafeTrust']) {
    const f = fixture(t);
    await f.run('plan');
    f[flag] = true;
    await assert.rejects(f.run('activate'), /already exists|Unexpected service-role/);
    assert.ok(!f.calls.includes('change-resource-record-sets'));
    assert.equal(f.tags, undefined);
  }
});

test('wrong caller, duplicate zones, private zones, and incomplete reads cannot create anything', async t => {
  for (const flag of ['duplicate', 'private', 'truncated', 'operatorRole']) {
    const f = fixture(t);
    if (flag === 'operatorRole') f.c.operatorRole = 'OtherRole';
    else f[flag] = true;
    await assert.rejects(f.run('plan'));
    assert.equal(f.creates.length, 0);
  }
});

test('conflicts introduced before activation or between creates prevent the parent write', async t => {
  for (const concurrent of [false, true]) {
    const f = fixture(t);
    await f.run('plan');
    f.concurrent = concurrent;
    if (!concurrent) f.parent.push({ Name: config.domain + '.', Type: 'NS' });
    await assert.rejects(f.run('activate'), /already has records/);
    assert.equal(f.creates.length, concurrent ? 1 : 0);
  }
});

test('lost responses never trigger a second create or adoption of an unknown delegation', async t => {
  const f = fixture(t);
  await f.run('plan');
  f.uncertainStack = true;
  await assert.rejects(f.run('activate'), /Uncertain stack/);
  f.uncertainChange = true;
  await assert.rejects(f.run('activate'), /Uncertain NS/);
  await assert.rejects(f.run('activate'), /Missing delegation receipt/);
  assert.equal(f.creates.length, 2);
});

