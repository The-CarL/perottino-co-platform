// Run with a separate, approved operator. Never modify a shared boundary.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolveNs } from 'node:dns/promises';
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same, promisify } from 'node:util';
import { authorityResources, dnsAuthority } from './authority.mjs';
import { resourceTags } from '../foundation.mjs';
import { infrastructureNames } from '../naming.mjs';
import { projectDnsAccess } from '../project-dns.mjs';

const run = promisify(execFile);
class OperatorError extends Error {}
const check = (condition, message) => { if (!condition) throw new OperatorError(message); };
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const entries = obj => Object.entries(obj).map(([Key, Value]) => ({ Key, Value }));
const bare = s => s.replace(/\.$/, '').toLowerCase();
const zoneId = s => s.replace(/^\/hostedzone\//, '');
const hosts = values => values.map(bare).sort();
const validZone = s => typeof s === 'string' && /^Z[A-Z0-9]{5,31}$/.test(s);
const validName = s => typeof s === 'string' && s.length <= 253 && s.includes('.') &&
  s.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));

async function cli(service, action, input, region) {
  try {
    const { stdout } = await run('aws', [service, action, '--cli-input-json', JSON.stringify(input),
      '--region', region, '--output', 'json', '--no-cli-pager'], {
      env: { ...process.env, AWS_MAX_ATTEMPTS: '1' }, timeout: 60000, maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.trim() ? JSON.parse(stdout) : {};
  } catch (e) {
    // Keep command arguments, record contents and raw provider messages private.
    const code = /\(([\w.-]+)\)/.exec(e.stderr ?? '')?.[1] ?? 'unknown outcome';
    throw Object.assign(new OperatorError(service + ' ' + action + ' failed (' + code + '). Reconcile before retrying.'), { code });
  }
}

// The parent delegation is deliberately outside stack updates and rollback.
// The sole parent writer below issues one literal CREATE operation.
export function zonePlan(config, provenance, nonce) {
  const { account, region, operatorRole, parentZoneId, parentDomain, domain } = config;
  check([account, region, operatorRole].every(v => typeof v === 'string') &&
    /^\d{12}$/.test(account) && /^[a-z]{2}-[a-z]+-\d+$/.test(region) && /^[\w+=,.@-]{1,64}$/.test(operatorRole),
    'Specify the account, commercial region and assumed operator role name.');
  check(validZone(parentZoneId) && validName(domain) && domain.length <= 251 && /\.[a-z]{2,63}$/.test(domain) && validName(parentDomain) &&
    domain.startsWith('apps.') && domain.endsWith('.' + parentDomain), 'Choose an apps subdomain inside the parent zone.');
  const tags = resourceTags(provenance, ['Zone']).Zone;
  const scope = tags['factory:s'];
  const names = infrastructureNames(scope, { factoryScopedNames: true });
  const stackName = names.name('application-dns');
  const label = names.label('application-dns');
  const stackTags = entries({ ...tags, Name: label, 'perottino:dns-installation': nonce, 'perottino:purpose': 'application-dns' });
  const template = {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: 'Retained public zone for employee applications',
    Resources: { ...authorityResources({ ...config, scope }, stackTags), Zone: { Type: 'AWS::Route53::HostedZone', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
      Properties: { Name: domain + '.', HostedZoneConfig: { Comment: label }, HostedZoneTags: stackTags } } },
    Outputs: { ServiceRoleArn: { Value: { 'Fn::GetAtt': ['ApplicationDnsRole', 'Arn'] } }, ZoneId: { Value: { Ref: 'Zone' } }, Domain: { Value: domain } },
  };
  return { config, scope, stackName, stackTags, nonce, template };
}

export function checkParent(records, parentDomain, domain, expected) {
  check(validName(parentDomain) && validName(domain) && domain.endsWith('.' + parentDomain), 'Invalid delegation target.');
  check(['NS', 'SOA'].every(type => records.some(r => bare(r.Name) === parentDomain && r.Type === type)),
    'Incomplete parent zone records.');
  const below = records.filter(r => bare(r.Name) === domain || bare(r.Name).endsWith('.' + domain));
  // Route 53 may reorder the four servers in a valid delegation.
  const normalize = r => ({ ...r, ResourceRecords: hosts((r.ResourceRecords ?? []).map(v => v.Value)) });
  check(expected ? below.length === 1 && same(normalize(below[0]), normalize(expected)) : !below.length,
    'The delegated subtree already has records or the delegation changed.');
  // A delegation must not shadow an existing route, including DNS wildcard records.
  for (let ancestor = domain.slice(domain.indexOf('.') + 1); ; ancestor = ancestor.slice(ancestor.indexOf('.') + 1)) {
    check(!records.some(r => {
      const n = bare(r.Name);
      return (ancestor !== parentDomain && n === ancestor && ['NS', 'CNAME', 'DNAME'].includes(r.Type))
        || n === '*.' + ancestor || n === '\\052.' + ancestor;
    }), 'An ancestor has a delegation, alias or wildcard covering the requested zone.');
    if (ancestor === parentDomain) break;
  }
}

export async function operate(phase, config, provenance, dir, { aws = cli, ns = resolveNs, delay = sleep } = {}) {
  check(['plan', 'activate', 'verify'].includes(phase), 'Invalid DNS operator phase.');
  const root = realpathSync(dir);
  const repo = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
  check(!root.startsWith(repo + '/') && root !== repo && (lstatSync(root).mode & 0o077) === 0,
    'Use a private mode-700 inventory directory outside the checkout.');
  const file = name => join(root, name + '.json');
  const save = (name, data) => writeFileSync(file(name), JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  const get = name => read(file(name));
  const has = name => existsSync(file(name));
  const saved = phase === 'plan' ? null : get('plan');
  const plan = zonePlan(config, provenance, saved?.nonce ?? randomUUID());
  check(!saved || same(saved, plan), 'Private DNS plan and release inputs differ.');
  const { account, region, parentDomain, parentZoneId, domain, operatorRole } = config;
  const { stackName, scope, stackTags, template, nonce } = plan;
  const call = (service, action, input = {}) => aws(service, action, input, region);
  async function identity() {
    const who = await call('sts', 'get-caller-identity');
    check(who.Account === account && who.Arn.startsWith('arn:aws:sts::' + account + ':assumed-role/' + operatorRole + '/'),
      'Unexpected DNS operator identity.');
  }
  async function list(action, key, input) {
    const result = await call('route53', action, input);
    check(Array.isArray(result[key]) && !result.IsTruncated && !result.NextToken && !result.NextRecordName && !result.NextMarker,
      'Incomplete Route 53 readback.');
    return result[key];
  }
  async function zone(id, name) {
    const { HostedZone, DelegationSet } = await call('route53', 'get-hosted-zone', { Id: id });
    check(zoneId(HostedZone.Id) === id && bare(HostedZone.Name) === name && HostedZone.Config.PrivateZone === false,
      'Public zone ID and name mismatch.');
    const servers = hosts(DelegationSet.NameServers);
    check(new Set(servers).size === 4 && servers.length === 4 && servers.every(validName), 'Invalid name server set.');
    return servers;
  }
  const records = id => list('list-resource-record-sets', 'ResourceRecordSets', { HostedZoneId: id });
  async function preflight(child, expected) {
    const parentHosts = await zone(parentZoneId, parentDomain);
    check(same(hosts(await ns(parentDomain)), parentHosts), 'The selected parent is not authoritative.');
    const zones = await list('list-hosted-zones', 'HostedZones');
    const exact = zones.filter(z => !z.Config.PrivateZone && bare(z.Name) === domain).map(z => zoneId(z.Id));
    check(same(exact, child ? [child] : []), 'Unexpected or duplicate public child zone. Reconcile ownership first.');
    checkParent(await records(parentZoneId), parentDomain, domain, expected);
  }
  async function waitFor(test) {
    for (let attempt = 0; attempt < 60; ++attempt) {
      const result = await test();
      if (result) return result;
      await delay(5000);
    }
    throw new OperatorError('Pending AWS change. Keep the inventory and reconcile before retrying.');
  }
  await identity();
  if (phase === 'plan' || (phase === 'activate' && !has('stack-intent'))) {
    await preflight();
    const authority = dnsAuthority({ ...config, scope });
    for (const [action, params] of [['get-policy', { PolicyArn: authority.policyArn }], ['get-role', { RoleName: authority.roleName }]]) {
      try {
        await call('iam', action, params);
        throw new OperatorError('A DNS role or policy already exists. Refusing to adopt it.');
      } catch (error) {
        if (error.code !== 'NoSuchEntity') throw error;
      }
    }
    if (phase === 'plan') {
      save('plan', plan);
      return;
    }
    await identity();
    save('stack-intent', { stackName, nonce });
    const output = await call('cloudformation', 'create-stack', {
      StackName: stackName, TemplateBody: JSON.stringify(template), Tags: stackTags,
      Capabilities: ['CAPABILITY_NAMED_IAM'], ClientRequestToken: nonce, OnFailure: 'DO_NOTHING', EnableTerminationProtection: true,
      StackPolicyBody: JSON.stringify({ Statement: [{ Effect: 'Deny', Principal: '*', Action: 'Update:*', Resource: '*' }] }),
    });
    save('created', { id: output.StackId });
  }
  check(has('stack-intent') && same(get('stack-intent'), { stackName, nonce }), 'No owned stack creation intent.');
  const stack = await waitFor(async () => {
    const { Stacks: [s] } = await call('cloudformation', 'describe-stacks', { StackName: stackName });
    check(s.StackName === stackName && s.StackId.startsWith('arn:aws:cloudformation:' + region + ':' + account + ':stack/' + stackName + '/')
      && (!has('created') || get('created').id === s.StackId) && s.EnableTerminationProtection && !s.RoleARN
      && stackTags.every(tag => s.Tags.some(t => same(t, tag))), 'Refusing to adopt a different DNS stack.');
    if (s.StackStatus === 'CREATE_IN_PROGRESS') return null;
    check(s.StackStatus === 'CREATE_COMPLETE', 'DNS stack creation requires operator review.');
    return s;
  });
  const child = zoneId(stack.Outputs.find(o => o.OutputKey === 'ZoneId').OutputValue);
  check(validZone(child) && child !== parentZoneId, 'Invalid stack zone output.');
  const servers = await zone(child, domain);
  const { trust, policy, roleName, roleArn, policyArn } = dnsAuthority({ ...config, scope }, child);
  const projectDns = { domain, zoneId: child };
  const prefix = 'factory-' + scope + '-r-work-';
  const access = projectDnsAccess({ account, region, scope, projectDns, prefix, tags: {} });
  check(access.env.PEROTTINO_PROJECT_DNS_ROLE_ARN === roleArn, 'Worker and bootstrap service roles differ.');
  check(stack.Outputs.find(o => o.OutputKey === 'ServiceRoleArn')?.OutputValue === roleArn, 'Unexpected service role output.');
  const { Role } = await call('iam', 'get-role', { RoleName: roleName });
  const { AttachedPolicies } = await call('iam', 'list-attached-role-policies', { RoleName: roleName });
  const { PolicyNames } = await call('iam', 'list-role-policies', { RoleName: roleName });
  check(Role.Arn === roleArn && same(Role.AssumeRolePolicyDocument, trust) &&
    Role.PermissionsBoundary?.PermissionsBoundaryArn === policyArn && PolicyNames.length === 0 &&
    same(AttachedPolicies.map(p => p.PolicyArn), [policyArn]) && stackTags.every(tag => Role.Tags.some(t => same(t, tag))),
    'Unexpected service-role permissions, provenance or trust.');
  const { Policy } = await call('iam', 'get-policy', { PolicyArn: policyArn });
  const { PolicyVersion } = await call('iam', 'get-policy-version', { PolicyArn: policyArn, VersionId: Policy.DefaultVersionId });
  check(Policy.Arn === policyArn && PolicyVersion.IsDefaultVersion && same(policy, PolicyVersion.Document),
    'Unexpected DNS permissions boundary.');
  // The CloudFormation managed-policy type lacks a Tags property. Only tag the
  // new policy after verifying its stack binding, ARN and exact document.
  const { StackResourceDetail } = await call('cloudformation', 'describe-stack-resource',
    { StackName: stack.StackId, LogicalResourceId: 'ApplicationDnsPermissions' });
  check(StackResourceDetail.PhysicalResourceId === policyArn, 'Unexpected policy ownership.');
  const policyTags = async () => (await call('iam', 'list-policy-tags', { PolicyArn: policyArn })).Tags;
  let tags = await policyTags();
  if (phase === 'activate' && !has('delegation-intent') && !tags.some(t => !t.Key.startsWith('aws:'))) {
    await identity();
    await call('iam', 'tag-policy', { PolicyArn: policyArn, Tags: stackTags });
    tags = await policyTags();
  }
  check(stackTags.every(tag => tags.some(t => same(t, tag))), 'DNS policy tags differ.');
  const delegation = { Name: domain + '.', Type: 'NS', TTL: 300, ResourceRecords: servers.map(Value => ({ Value: Value + '.' })) };
  if (phase === 'activate' && !has('delegation-intent')) {
    await preflight(child);
    const rr = await records(child);
    check(rr.length === 2 && rr.every(r => bare(r.Name) === domain) && rr.some(r => r.Type === 'SOA') &&
      rr.some(r => r.Type === 'NS' && same(hosts(r.ResourceRecords.map(v => v.Value)), servers)), 'Child zone is not pristine.');
    const change = { HostedZoneId: parentZoneId, ChangeBatch: {
      Comment: 'Application zone ' + nonce, Changes: [{ Action: 'CREATE', ResourceRecordSet: delegation }],
    } };
    await identity();
    save('delegation-intent', change);
    const { ChangeInfo } = await call('route53', 'change-resource-record-sets', change);
    save('delegation-result', { id: ChangeInfo.Id });
  }
  check(has('delegation-result'), 'Missing delegation receipt. Reconcile the original change before continuing.');
  const changeId = get('delegation-result').id;
  await waitFor(async () => {
    const { ChangeInfo } = await call('route53', 'get-change', { Id: changeId });
    check(ChangeInfo.Id === changeId, 'Unexpected Route 53 change.');
    return ChangeInfo.Status === 'INSYNC';
  });
  await preflight(child, delegation);
  check(same(hosts(await ns(domain)), servers), 'Public delegation has not propagated yet. Rerun verify.');
  const receipt = { stack: stack.StackId, parentZoneId, projectDns, changeId, servers, roleArn, policyArn };
  if (!has('verified')) save('verified', receipt);
  check(same(get('verified'), receipt), 'Delegation evidence changed.');
}

if (import.meta.main) {
  try {
    const [phase, config, provenance, dir] = process.argv.slice(2);
    await operate(phase, read(config), read(provenance), dir);
    console.log('DNS ' + phase + ' complete. Evidence saved in the selected private directory.');
  } catch (error) {
    console.error(error instanceof OperatorError ? error.message :
      'DNS operator stopped. Check the private inputs, provider readback, public delegation and installation receipts.');
    process.exitCode = 1;
  }
}

