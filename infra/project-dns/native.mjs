import { createHash } from 'node:crypto';

const names = 'route53:ChangeResourceRecordSetsNormalizedRecordNames';
const types = 'route53:ChangeResourceRecordSetsRecordTypes';
const actions = 'route53:ChangeResourceRecordSetsActions';
const changeRecord = 'route53:ChangeResourceRecordSets';
const getChange = { Effect: 'Allow', Action: 'route53:GetChange', Resource: 'arn:aws:route53:::change/*' };
const present = { [names]: 'false', [types]: 'false', [actions]: 'false' };
const recordTypes = ['A','AAAA','CAA','CNAME','HTTPS','MX','NAPTR','PTR','SPF','SRV','SSHFP','SVCB','TLSA','TXT'];

function recordPrefix({ account, region, scope, projectDns: { domain, zoneId } }) {
  return 'app-' + createHash('sha256').update(JSON.stringify([account, region, scope, zoneId, domain]))
    .digest('hex').slice(0, 12) + '-';
}

function protectedNames({ domain, zoneId, protectedRecords, ...other }) {
  if (Object.hasOwn(other,'nativeRecords') || !Array.isArray(protectedRecords) ||
      typeof domain !== 'string' || !/^apps\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) ||
      domain.length > 251 || typeof zoneId !== 'string' || !/^Z[A-Z0-9]{5,32}$/.test(zoneId) ||
      new Set(protectedRecords).size !== protectedRecords.length ||
      [...protectedRecords].some(name => typeof name !== 'string' || name.length > 253 ||
        !name.endsWith('.' + domain) || !name.split('.').every(label => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label)))) {
    throw new Error('Supply protectedRecords as unique normalized child FQDNs without nativeRecords.');
  }
  return [...protectedRecords].sort();
}

function delegatedAccess(options) {
  const { domain, zoneId } = options.projectDns;
  const reserved = protectedNames(options.projectDns);
  // Keep every reviewed reservation on the deployment. The unconditional
  // underscore pattern below already covers all validation labels, so they
  // need no additional space in the dedicated worker boundary.
  const exact = reserved.filter(name => !name.includes('_'));
  const Resource = 'arn:aws:route53:::hostedzone/' + zoneId;
  return {
    env: {
      PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS: JSON.stringify(reserved),
      // Keep a deterministic label for disposable proofs. It does not limit new applications.
      PEROTTINO_PROJECT_DNS_RECORD_PREFIX: recordPrefix(options),
    },
    statements: [
      getChange,
      // Route 53 normalizes wildcards to \052 and escapes other special characters.
      // A single protected name in a batch rejects the entire atomic request.
      { Sid:'ProtectDNS', Effect:'Deny', Action:changeRecord, Resource, Condition:{
        'ForAnyValue:StringLike':{ [names]:[domain,'*_*','*\\*','.*','*..*',...exact] },
      } },
      { Effect:'Allow', Action:changeRecord, Resource, Condition:{
        'ForAllValues:StringLike':{ [names]:'?*.' + domain },
        'ForAllValues:StringNotEquals':{ [names]:'*.' + domain },
        'ForAllValues:StringEquals':{ [types]:recordTypes, [actions]:['CREATE','UPSERT','DELETE'] },
        Null:present,
      } },
    ],
  };
}

// The prefix is specific to an installation in one delegated public zone.
// Exact names outside it never receive update or deletion authority.
function namespace(options) {
  const { domain, nativeRecords } = options.projectDns;
  const prefix = recordPrefix(options);
  const { createOnly = [] } = nativeRecords ?? {};
  if (!nativeRecords || typeof nativeRecords !== 'object' || Array.isArray(nativeRecords) ||
      Object.keys(nativeRecords).some(key => key !== 'createOnly') ||
      !Array.isArray(createOnly) || new Set(createOnly).size !== createOnly.length ||
      createOnly.some(label => typeof label !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) ||
        label.startsWith(prefix) || label.length + domain.length > 252) || domain.length + prefix.length > 251) {
    throw new Error('Native application DNS requires unique create-only child labels outside the reserved prefix.');
  }
  return { prefix, createOnly };
}

export function nativeDnsAccess(options) {
  if (Object.hasOwn(options.projectDns,'protectedRecords')) return delegatedAccess(options);
  const { domain, zoneId, nativeRecords } = options.projectDns;
  if (nativeRecords === undefined) return { env: {}, statements: [] };
  const { prefix, createOnly } = namespace(options);
  const change = Condition => ({ Effect: 'Allow', Action: changeRecord,
    Resource: 'arn:aws:route53:::hostedzone/' + zoneId, Condition });
  return {
    env: { PEROTTINO_PROJECT_DNS_RECORD_PREFIX: prefix, PEROTTINO_PROJECT_DNS_CREATE_ONLY: JSON.stringify(createOnly) },
    statements: [
      getChange,
      change({
        'ForAllValues:StringLike': { [names]: prefix + '?*.' + domain },
        'ForAllValues:StringNotLike': { [names]: ['*\\*', '*.*.' + domain] },
        'ForAllValues:StringEquals': { [types]: ['A', 'AAAA', 'CNAME', 'TXT', 'CAA'], [actions]: ['CREATE', 'UPSERT', 'DELETE'] },
        Null: present,
      }),
      ...(createOnly.length ? [change({
        'ForAllValues:StringEquals': { [names]: createOnly.map(label => label + '.' + domain),
          [types]: 'CNAME', [actions]: 'CREATE' }, Null: present,
      })] : []),
    ],
  };
}

function verifyDelegation(options, records, reserved, previous) {
  const { domain, zoneId } = options.projectDns;
  const task = previous?.Resources?.WorkerTask;
  const vars = task?.Properties?.ContainerDefinitions?.[0]?.Environment ?? [];
  const env = Object.fromEntries(vars.map(({ Name, Value }) => [Name, Value]));
  const key = 'PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS';
  // After the first reviewed cutover the remainder of this exact zone belongs
  // to employees. Preserve earlier reservations even if temporarily vacant.
  const installed = Object.hasOwn(env, key);
  if (installed) {
    if (task.Type !== 'AWS::ECS::TaskDefinition' || vars.length !== Object.keys(env).length ||
        env.PEROTTINO_SCOPE !== options.scope || env.PEROTTINO_PROJECT_ZONE_ID !== zoneId ||
        env.PEROTTINO_PROJECT_DOMAIN !== domain || env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX !== recordPrefix(options) ||
        env.PEROTTINO_PROJECT_DNS_ROLE_ARN !== undefined || env.PEROTTINO_PROJECT_DNS_CREATE_ONLY !== undefined ||
        typeof env[key] !== 'string') throw new Error('Previous application DNS review does not match this installation.');
    const prior = protectedNames({ domain, zoneId, protectedRecords: JSON.parse(env[key]) });
    if (prior.some(name => !reserved.includes(name))) throw new Error('Previous DNS reservations cannot be removed.');
  }
  const apex = new Set();
  for (const { Name, Type } of records) {
    if (typeof Name !== 'string' || typeof Type !== 'string' || !Type) throw new Error('Incomplete application DNS record.');
    const name = Name.toLowerCase();
    if (name === domain + '.') {
      apex.add(Type);
      continue;
    }
    if (!name.endsWith('.' + domain + '.') || name.startsWith('.') || name.includes('..'))
      throw new Error('Unexpected record outside the application zone.');
    if (reserved.includes(name.slice(0,-1)) || /[_\\]/.test(name) || name.startsWith('*.')) continue;
    if (!installed || !recordTypes.includes(Type))
      throw new Error('Unreserved existing DNS record. Include its normalized name in protectedRecords.');
  }
  if (!apex.has('NS') || !apex.has('SOA')) throw new Error('Incomplete application DNS apex inventory.');
}

// Release-time check, never a proxy for employee calls. The CLI auto-paginates.
// Only a previously deployed template for this installation can establish that
// a busy namespace was already reserved. Do not use the candidate template.
export async function verifyNativeDns(options, request, previousTemplate) {
  const { domain, zoneId, nativeRecords } = options.projectDns ?? {};
  const broad = Object.hasOwn(options.projectDns ?? {},'protectedRecords');
  if (!broad && nativeRecords === undefined) return;
  const protectedRecords = broad ? protectedNames(options.projectDns) : undefined;
  const stacks = await request('cloudformation', 'list-stacks');
  const legacy = 'factory-' + options.scope + '-r-work-dns-';
  if (!Array.isArray(stacks?.StackSummaries) || stacks.NextToken || stacks.StackSummaries.some(s =>
    !s?.StackName || (s.StackName.startsWith(legacy) && s.StackStatus !== 'DELETE_COMPLETE'))) {
    throw new Error('Confirm a complete inventory and retire or migrate existing DNS stacks before enabling direct DNS.');
  }
  const { HostedZone: zone } = await request('route53', 'get-hosted-zone', '--id', zoneId);
  if (zone?.Name !== domain + '.' || zone.Id?.replace(/^\/hostedzone\//, '') !== zoneId || zone.Config?.PrivateZone !== false) {
    throw new Error('Expected the selected public application DNS zone.');
  }
  const records = await request('route53', 'list-resource-record-sets', '--hosted-zone-id', zoneId);
  if (!Array.isArray(records?.ResourceRecordSets) || !records.ResourceRecordSets.length || records.IsTruncated ||
      records.NextRecordName || records.NextRecordType || records.NextRecordIdentifier || records.NextToken)
    throw new Error('Incomplete application DNS inventory.');
  if (broad) {
    const previous = typeof previousTemplate === 'function' ? await previousTemplate(stacks.StackSummaries) : previousTemplate;
    return verifyDelegation(options, records.ResourceRecordSets, protectedRecords, previous);
  }
  const { prefix, createOnly } = namespace(options);
  const occupied = new Set();
  for (const { Name } of records.ResourceRecordSets) {
    const name = Name?.toLowerCase();
    if (name === domain + '.') continue;
    if (!name?.endsWith('.' + domain + '.')) throw new Error('Unexpected record outside the application zone.');
    const label = name.slice(0, -domain.length - 2).split('.').at(-1);
    if (label.startsWith(prefix) || createOnly.includes(label)) occupied.add(label);
  }
  if (!occupied.size) return;
  const previous = typeof previousTemplate === 'function' ? await previousTemplate() : previousTemplate;
  const task = previous?.Resources?.WorkerTask;
  const env = Object.fromEntries((task?.Properties?.ContainerDefinitions?.[0]?.Environment ?? [])
    .map(({ Name, Value }) => [Name, Value]));
  const reserved = JSON.parse(env.PEROTTINO_PROJECT_DNS_CREATE_ONLY ?? '[]');
  if (task?.Type !== 'AWS::ECS::TaskDefinition' || env.PEROTTINO_SCOPE !== options.scope ||
      env.PEROTTINO_PROJECT_ZONE_ID !== zoneId || env.PEROTTINO_PROJECT_DOMAIN !== domain ||
      env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX !== prefix || !Array.isArray(reserved) ||
      [...occupied].some(label => !label.startsWith(prefix) && !reserved.includes(label))) {
    throw new Error('Application DNS namespace already in use. Refusing to adopt existing records.');
  }
}
