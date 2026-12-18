// Employee CLI. Use the native Route 53 grant or an existing legacy DNS role. The publisher owns
// the pre-provisioned edge. Application code and its deployment remain local.
import { resolveCname } from 'node:dns/promises';
import { isDeepStrictEqual } from 'node:util';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { client } from './prove-project.mjs';

class PublishError extends Error {}
function check(ok, message) { if (!ok) throw new PublishError(message); }

export function siteTarget(args, env) {
  const [action, host] = args;
  check(args.length === 2 && ['publish', 'status', 'disable'].includes(action),
    'Usage: node /app/scripts/publish-site.mjs status|publish|disable <label>');
  const { AWS_REGION: region, PEROTTINO_PROJECT_DOMAIN: domain, PEROTTINO_PROJECT_ZONE_ID: zoneId,
    PEROTTINO_PROJECT_DNS_RECORD_PREFIX: native, PEROTTINO_PROJECT_DNS_CREATE_ONLY: createOnly,
    PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS: protectedRecords,
    PEROTTINO_PROJECT_DNS_ROLE_ARN: role, PEROTTINO_PROJECT_DNS_STACK_PREFIX: dnsPrefix,
    PEROTTINO_PROJECT_AWS_PREFIX: prefix, PEROTTINO_PROJECT_AWS_SCOPE: scope,
    PEROTTINO_PROJECT_HTTPS_SITES: sites, PEROTTINO_PROJECT_HTTPS_PUBLISHER_ARN: publisher } = env;
  const account = publisher?.split(':')[4];
  const alias = host + '.' + domain;
  let dns;
  if (native === undefined) {
    dns = protectedRecords === undefined && createOnly === undefined && dnsPrefix === prefix + 'dns-' &&
      role === 'arn:aws:iam::' + account + ':role/factory/' + scope + '/dns/factory-' + scope + '-r-dns';
  } else if (role === undefined && dnsPrefix === undefined && /^app-[a-f0-9]{12}-$/.test(native)) {
    if (protectedRecords !== undefined) {
      const reserved = JSON.parse(protectedRecords);
      dns = createOnly === undefined && Array.isArray(reserved) && reserved.every(name =>
        typeof name === 'string' && name !== alias && name.endsWith('.' + domain) && name.length <= 253 &&
        name.split('.').every(label => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label)));
    } else {
      const aliases = JSON.parse(createOnly ?? '[]');
      dns = Array.isArray(aliases) && (aliases.includes(host) || host.startsWith(native));
    }
  }
  check(/^[a-z]{2}-[a-z]+-\d+$/.test(region) && /^\d{12}$/.test(account ?? '') && sites &&
    /^apps\.[a-z0-9.-]+$/.test(domain) && /^Z[A-Z0-9]{5,32}$/.test(zoneId) &&
    prefix === 'factory-' + scope + '-r-work-' && dns &&
    publisher === 'arn:aws:lambda:' + region + ':' + account + ':function:factory-' + scope + '-r-app-https',
    'No valid operator-installed application HTTPS configuration.');
  const { functionName } = JSON.parse(sites).find(site => site.host === host) ?? {};
  check(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host) && functionName?.startsWith(prefix) &&
    functionName.length <= 64 && /^[a-z0-9][a-z0-9-]*$/.test(functionName.slice(prefix.length)),
    'Choose a mapped host from PEROTTINO_PROJECT_HTTPS_SITES.');
  const tags = JSON.parse(env.PEROTTINO_PROJECT_AWS_TAGS);
  check(tags['factory:s'] === scope && tags['perottino:assessment'] === scope &&
    tags['perottino:purpose'] === 'project-workload', 'Project scope mismatch.');
  return { action, host, domain, account, region, zoneId, role, publisher, functionName, tags,
    alias, stack: native ? undefined : dnsPrefix + host };
}

const record = 'AWS::Route53::RecordSet';
const matches = (actual, required) => Object.entries(required).every(([k, v]) => actual?.[k] === v);

async function ensureRecord(site, target, aws) {
  const { account, region, stack: StackName, zoneId, role, alias, functionName, tags } = site;
  const template = { Resources: { Application: { Type: record, Properties: {
    HostedZoneId: zoneId, Name: alias + '.', Type: 'CNAME', TTL: '60', ResourceRecords: [target + '.'],
  } } } };
  const expected = { ...tags, 'perottino:site': alias, 'perottino:origin': functionName };
  const cf = (op, args) => aws('cloudformation', op, args);
  if (!StackName) {
    const inventory = await aws('route53', 'list-resource-record-sets', { HostedZoneId: zoneId });
    check(Array.isArray(inventory?.ResourceRecordSets) && !inventory.IsTruncated && !inventory.NextToken &&
      !inventory.NextRecordName, 'Cannot verify a complete application DNS inventory.');
    const current = inventory.ResourceRecordSets.filter(record => record.Name.toLowerCase() === alias + '.');
    if (current.length) {
      const [entry] = current;
      check(current.length === 1 && entry.Type === 'CNAME' && !entry.SetIdentifier &&
        entry.ResourceRecords?.length === 1 && entry.ResourceRecords[0].Value.toLowerCase().replace(/\.$/, '') === target,
        'The application name is already in use. No DNS changes made.');
      return true;
    }
  }
  const stack = StackName && (await cf('describe-stacks', { StackName }))?.Stacks[0];
  if (!stack) {
    const Resource = 'arn:aws:lambda:' + region + ':' + account + ':function:' + functionName;
    const { Tags } = await aws('lambda', 'list-tags', { Resource });
    check(matches(Tags, tags), 'Deploy the mapped function with all project ownership tags first.');
    const source = Object.fromEntries(Object.entries(Tags).filter(([key]) => key.startsWith('factory:')));
    for (const key of ['source-commit', 'source-author', 'source-branch', 'creation-run-id', 'created-by',
      'last-source-commit', 'last-source-author', 'last-source-branch', 'last-run-id', 'expires-at']) {
      check(source['factory:' + key], 'Tag the function with its project provenance including factory:' + key);
    }
    if (!StackName) {
      await aws('route53', 'change-resource-record-sets', { HostedZoneId: zoneId, ChangeBatch: { Changes: [{
        Action: 'CREATE', ResourceRecordSet: { Name: alias + '.', Type: 'CNAME', TTL: 60,
          ResourceRecords: [{ Value: target + '.' }] },
      }] } });
      return false;
    }
    const labels = { ...source, ...expected, 'factory:created-at': new Date().toISOString(), Name: alias };
    await cf('create-stack', { StackName, RoleARN: role, ResourceTypes: [record], TemplateBody: JSON.stringify(template),
      Tags: Object.entries(labels).map(([Key, Value]) => ({ Key, Value })) });
    return false;
  }
  const arn = 'arn:aws:cloudformation:' + region + ':' + account + ':stack/' + StackName + '/';
  check(stack.StackName === StackName && stack.StackId.startsWith(arn) && stack.RoleARN === role &&
    matches(Object.fromEntries(stack.Tags.map(t => [t.Key, t.Value])), expected), 'Refusing another DNS stack.');
  if (stack.StackStatus === 'CREATE_IN_PROGRESS') return false;
  check(stack.StackStatus === 'CREATE_COMPLETE', 'Check the DNS stack events before retrying.');
  const { TemplateBody } = await cf('get-template', { StackName: stack.StackId, TemplateStage: 'Original' });
  check(isDeepStrictEqual(typeof TemplateBody === 'string' ? JSON.parse(TemplateBody) : TemplateBody, template),
    'DNS stack differs from the original application record.');
  return true;
}

export async function publishSite(site, { aws, invoke, resolve = resolveCname }) {
  const { action, host, domain, alias, functionName, stack } = site;
  const request = async action => {
    const result = await invoke({ action, host, domain, functionName });
    check(!result.error, result.error);
    check(result.alias === alias && result.functionName === functionName &&
      /^[a-z0-9]+\.cloudfront\.net$/.test(result.target), 'Unexpected HTTPS publisher response.');
    return result;
  };
  if (action === 'disable') return request(action);
  let edge = await request('status');
  if (action === 'publish') {
    if (!await ensureRecord(site, edge.target, aws)) {
      return { ...edge, stack, next: stack ? 'Wait for DNS stack creation and rerun publish.' : 'Wait for DNS propagation and rerun publish.' };
    }
  }
  let cnameMatches = false;
  try {
    const records = await resolve(alias + '.');
    cnameMatches = records.length === 1 && records[0].toLowerCase().replace(/\.$/, '') === edge.target;
  } catch (error) {
    if (!['ENODATA', 'ENOTFOUND', 'ETIMEOUT', 'ESERVFAIL', 'EAI_AGAIN'].includes(error.code)) throw error;
  }
  if (action === 'publish') {
    check(cnameMatches, 'Wait for the exact public CNAME and rerun publish. Leave conflicting records alone.');
    edge = await request(action);
  }
  return { ...edge, stack, cnameMatches, next: !edge.enabled ? 'Deploy the mapped origin and publish.' :
    (cnameMatches && edge.status === 'Deployed' ? 'Verify TLS, public content and access controls before sharing.' :
      'Check status again after DNS and CloudFront propagation.') };
}

if (import.meta.main) {
  try {
    const site = siteTarget(process.argv.slice(2), process.env);
    const lambda = new LambdaClient({ region: site.region, maxAttempts: 2 });
    const invoke = async payload => {
      const result = await lambda.send(new InvokeCommand({ FunctionName: site.publisher,
        Payload: Buffer.from(JSON.stringify(payload)) }));
      check(!result.FunctionError && result.StatusCode === 200, 'Check the HTTPS publisher logs.');
      return JSON.parse(Buffer.from(result.Payload).toString('utf8'));
    };
    console.log(JSON.stringify(await publishSite(site, { aws: client(site, process.env), invoke })));
  } catch (error) {
    console.error(error instanceof PublishError || /^\w+ [a-z-]+ [\w.-]+$/.test(error.message) ?
      error.message : 'HTTPS operation failed (' + error.name + '). Confirm the task role and operator installation.');
    process.exitCode = 1;
  }
}
