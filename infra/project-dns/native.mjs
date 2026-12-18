import { createHash } from 'node:crypto';

const names = 'route53:ChangeResourceRecordSetsNormalizedRecordNames';
const types = 'route53:ChangeResourceRecordSetsRecordTypes';
const actions = 'route53:ChangeResourceRecordSetsActions';

// The prefix is specific to an installation in one delegated public zone.
// Exact names outside it never receive update or deletion authority.
function namespace({ account, region, scope, projectDns: { domain, zoneId, nativeRecords } }) {
  const prefix = 'app-' + createHash('sha256').update(JSON.stringify([account, region, scope, zoneId, domain]))
    .digest('hex').slice(0, 12) + '-';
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
  const { domain, zoneId, nativeRecords } = options.projectDns;
  if (nativeRecords === undefined) return { env: {}, statements: [] };
  const { prefix, createOnly } = namespace(options);
  const change = Condition => ({ Effect: 'Allow', Action: 'route53:ChangeResourceRecordSets',
    Resource: 'arn:aws:route53:::hostedzone/' + zoneId, Condition });
  const present = { [names]: 'false', [types]: 'false', [actions]: 'false' };
  return {
    env: { PEROTTINO_PROJECT_DNS_RECORD_PREFIX: prefix, PEROTTINO_PROJECT_DNS_CREATE_ONLY: JSON.stringify(createOnly) },
    statements: [
      { Effect: 'Allow', Action: 'route53:GetChange', Resource: 'arn:aws:route53:::change/*' },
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

// Release-time check, never a proxy for employee calls. The CLI auto-paginates.
// Only a previously deployed template for this installation can establish that
// a busy namespace was already reserved. Do not use the candidate template.
export async function verifyNativeDns(options, request, previousTemplate) {
  const { domain, zoneId, nativeRecords } = options.projectDns ?? {};
  if (nativeRecords === undefined) return;
  const { prefix, createOnly } = namespace(options);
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
      records.NextRecordName || records.NextToken) throw new Error('Incomplete application DNS inventory.');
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
