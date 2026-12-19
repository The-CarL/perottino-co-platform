// Standalone employee-role check. The task only calls STS and CloudFormation.
// Route 53 changes are made by the narrowly scoped DNS service role.
import { randomUUID } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { client, target } from './prove-project.mjs';

const recordType = 'AWS::Route53::RecordSet';
class DnsProofError extends Error {}
const check = (ok, message) => { if (!ok) throw new DnsProofError(message); };

export function dnsTarget(args, env) {
  const base = target(args, env);
  const { PEROTTINO_PROJECT_DOMAIN: domain, PEROTTINO_PROJECT_ZONE_ID: zoneId,
    PEROTTINO_PROJECT_DNS_ROLE_ARN: dnsRole, PEROTTINO_PROJECT_DNS_STACK_PREFIX: prefix,
    PEROTTINO_PROJECT_AWS_SCOPE: scope } = env;
  check(!base.concurrency && env.PEROTTINO_PROJECT_AWS_PREFIX === 'factory-' + scope + '-r-work-' &&
    prefix === env.PEROTTINO_PROJECT_AWS_PREFIX + 'dns-' &&
    dnsRole === 'arn:aws:iam::' + base.account + ':role/factory/' + scope + '/dns/factory-' + scope + '-r-dns',
    'Unexpected DNS role or prefix');
  const host = 'proof-' + base.run + '.' + domain;
  check(/^Z[A-Z0-9]{5,31}$/.test(zoneId ?? '') && host.length <= 253 &&
    /^apps\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain ?? '') &&
    (!env.PEROTTINO_MAIL_DOMAIN || domain === 'apps.' + env.PEROTTINO_MAIL_DOMAIN), 'Invalid application zone');
  return { ...base, name: prefix + base.run, dnsRole, zoneId, host, value: randomUUID(),
    tags: { ...base.tags, Name: 'Application DNS check ' + base.run } };
}

export function dnsTemplate({ zoneId, host, value }) {
  return { Resources: { Probe: { Type: recordType, Properties: {
    HostedZoneId: zoneId, Name: host + '.', Type: 'TXT', TTL: '60', ResourceRecords: [JSON.stringify(value)],
  } } } };
}

export async function proveDns(config, { aws, report, resolve = resolveTxt, delay = sleep, stopped = () => false }) {
  const { account, region, name, role, dnsRole, tags, id, host, value } = config;
  const arn = 'arn:aws:cloudformation:' + region + ':' + account + ':stack/' + name + '/';
  const cf = (op, args) => aws('cloudformation', op, args);
  const stack = async StackName => (await cf('describe-stacks', { StackName }))?.Stacks[0];
  const active = () => check(!stopped(), 'Interrupted');
  async function poll(fn, seconds, failure) {
    const until = Date.now() + seconds * 1000;
    do {
      const result = await fn();
      if (result) return result;
      await delay(4000);
    } while (Date.now() < until);
    throw new DnsProofError(failure);
  }
  let stackId;
  async function owned() {
    const current = await stack(stackId ?? name);
    if (!current) return;
    const actual = Object.fromEntries(current.Tags.map(t => [t.Key, t.Value]));
    check(current.StackName === name && current.StackId.startsWith(arn) && (!stackId || current.StackId === stackId)
      && current.RoleARN === dnsRole && !current.EnableTerminationProtection && actual['perottino:proof'] === id
      && Object.entries(tags).every(([key, val]) => actual[key] === val), 'Refusing unowned DNS stack');
    stackId = current.StackId;
    return current.StackStatus;
  }
  async function recordEvent(token, state) {
    const { StackEvents } = await cf('describe-stack-events', { StackName: stackId });
    return StackEvents.some(event => event.StackId === stackId && event.ClientRequestToken === token &&
      event.ResourceType === recordType && event.LogicalResourceId === 'Probe' && event.ResourceStatus === state);
  }
  async function txt(present) {
    try {
      const rows = await resolve(host + '.');
      const matched = rows.length === 1 && rows[0].join('') === value;
      check(matched, 'Unexpected TXT response');
      return present;
    } catch (error) {
      if (['ENODATA', 'ENOTFOUND'].includes(error.code)) return !present;
      if (['ETIMEOUT', 'ESERVFAIL', 'EAI_AGAIN'].includes(error.code)) return false;
      throw error;
    }
  }
  const who = await aws('sts', 'get-caller-identity');
  check(who.Account === account && who.Arn.startsWith('arn:aws:sts::' + account + ':assumed-role/' + role + '/'),
    'Unexpected task identity');
  report('identity');
  check(!await stack(name), 'DNS stack present');
  active();
  let created = false;
  try {
    const result = await cf('create-stack', {
      StackName: name, TemplateBody: JSON.stringify(dnsTemplate(config)), RoleARN: dnsRole,
      ResourceTypes: [recordType], ClientRequestToken: id, OnFailure: 'DELETE', TimeoutInMinutes: 10,
      Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
    });
    check(result.StackId.startsWith(arn), 'Unexpected DNS stack identifier');
    stackId = result.StackId;
    await poll(async () => {
      active();
      const state = await owned();
      if (!state || state === 'CREATE_IN_PROGRESS') return false;
      check(state === 'CREATE_COMPLETE', 'DNS stack creation failed');
      return recordEvent(id, 'CREATE_COMPLETE');
    }, 660, 'DNS stack creation timed out');
    created = true;
    report('stack');
    await poll(() => { active(); return txt(true); }, 180, 'TXT did not resolve');
    report('verified');
  } finally {
    // Reconcile an uncertain response by the exact role, scope and nonce. A
    // stack name alone never authorizes deletion. Keep cleanup alive on SIGTERM.
    const state = await poll(async () => {
      const status = await owned();
      return !status ? 'absent' : !status.endsWith('_IN_PROGRESS') && status;
    }, 660, 'Reconcile DNS stack before removal');
    if (!['absent', 'DELETE_COMPLETE'].includes(state)) {
      const token = id + '-remove';
      let uncertain;
      try {
        await cf('delete-stack', { StackName: stackId, RoleARN: dnsRole, ClientRequestToken: token });
      } catch (error) { uncertain = error; }
      let reads = 0;
      await poll(async () => {
        const status = await owned();
        if (!status || status === 'DELETE_COMPLETE') return true;
        check(status !== 'DELETE_FAILED', 'DNS stack deletion failed');
        if (uncertain && status !== 'DELETE_IN_PROGRESS' && ++reads >= 3) throw uncertain;
        return false;
      }, 420, 'DNS stack deletion timed out');
      if (created) await poll(() => recordEvent(token, 'DELETE_COMPLETE'), 60, 'Missing DNS deletion event');
    }
    check(!await stack(name), 'DNS stack remains');
    if (created) {
      await poll(() => txt(false), 180, 'TXT still resolves');
      report('removed');
    }
  }
}

if (import.meta.main) {
  delete process.env.GH_TOKEN;
  let stopped = false;
  process.on('SIGTERM', () => { stopped = true; });
  try {
    const config = dnsTarget(process.argv.slice(2), process.env);
    const report = stage => console.log(JSON.stringify({ proof: config.run, stage }));
    await proveDns(config, { aws: client(config, process.env), report, stopped: () => stopped });
    report('passed');
  } catch (error) {
    const safe = error instanceof DnsProofError || /^(cloudformation|sts) [a-z-]+ [\w.-]+$/.test(error.message);
    console.error(JSON.stringify({ stage: 'failed', reason: safe ? error.message : 'DNS check failed' }));
    process.exitCode = 1;
  }
}
