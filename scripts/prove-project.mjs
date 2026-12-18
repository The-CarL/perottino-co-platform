// Operator-invoked, one-shot Fargate check. Override the worker command only.
// Never supply an employee identity, broker capability or long-lived AWS credentials.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';

const example = new URL('../infra/examples/public-https.json', import.meta.url);
const base = JSON.parse(readFileSync(existsSync(example) ? example : new URL('../reference/public-https.json', import.meta.url)));
const execute = promisify(execFile);
const entries = obj => Object.entries(obj).map(([Key, Value]) => ({ Key, Value }));
const asMap = list => Object.fromEntries(list.map(({ Key, Value }) => [Key, Value]));
const check = (ok, message) => { if (!ok) throw new ProofError(message); };
class ProofError extends Error {}

export function target(args, env) {
  const options = Object.fromEntries(['run', 'commit', 'account', 'region', 'role', 'repo', 'branch', 'author']
    .map(key => [key, { type: 'string' }]));
  const { values: input } = parseArgs({ args, options: { ...options, concurrency: { type: 'boolean' },
    'native-proof': { type: 'boolean' }, 'discovery-only': { type: 'boolean' }, fixture: { type: 'string' } } });
  check(input['native-proof'] ? Boolean(input.fixture) : input.fixture===undefined, 'Native proof requires a matching fixture');
  check(!input['discovery-only'] || input['native-proof'], 'Discovery requires native proof');
  const { run, commit, account, region, role, repo, branch, author } = input;
  const { PEROTTINO_PROJECT_AWS_PREFIX: prefix, PEROTTINO_PROJECT_AWS_SCOPE: scope,
    PEROTTINO_PROJECT_RUNTIME_ROLE_ARN: runtime } = env;
  check(!env.AGENT_ID && !env.PEROTTINO_EMPLOYEE_CAPABILITY && env.AWS_EXECUTION_ENV === 'AWS_ECS_FARGATE'
    && env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI, 'Requires a standalone Fargate task without an employee');
  check(/^\d{12}$/.test(account ?? '') && /^[a-z]{2}-[a-z]+-\d+$/.test(region ?? '') && region === env.AWS_REGION
    && /^[\w+=,.@-]{1,64}$/.test(role ?? '') && new RegExp('^arn:aws:iam::' + account + ':role/[\\w+=,.@/-]+$').test(runtime),
    'Invalid role, account or region');
  check(/^[a-f0-9]{8}$/.test(run ?? '') && /^[a-z][a-z0-9-]+-(?:work|app)-$/.test(prefix ?? '') && prefix.length <= 60,
    'Invalid project resource name');
  check(/^[a-f0-9]{40}$/.test(commit ?? '') && commit === env.PEROTTINO_RELEASE && /^[\w.-]+\/[\w.-]+$/.test(repo ?? '')
    && /^[\w./-]{1,256}$/.test(branch ?? '') && /^[\p{L}\p{N} ._-]{1,256}$/u.test(author ?? ''), 'Invalid release attribution');
  const tags = JSON.parse(env.PEROTTINO_PROJECT_AWS_TAGS);
  check(scope && scope === env.PEROTTINO_SCOPE && tags['factory:s'] === scope && tags['perottino:assessment'] === scope
    && tags['perottino:purpose'] === 'project-workload', 'Project scope mismatch');
  const id = 'proof-' + run + '-' + randomUUID();
  const created = new Date();
  // Guarded staging leaves four characters for Lambda. Keep the complete run
  // in tags and the proof ID. Existing stack and resource checks still apply.
  const name = prefix + run.slice(0, 64 - prefix.length);
  Object.assign(tags, {
    Name: 'Application delivery check ' + run, 'perottino:proof': id,
    'factory:source-repo': repo, 'factory:repo-name': repo.split('/')[1], 'factory:created-by': role,
    'factory:created-at': created.toISOString(), 'factory:expires-at': new Date(+created + 3600000).toISOString(),
    'factory:creation-run-id': id, 'factory:last-run-id': id,
    'factory:source-commit': commit, 'factory:last-source-commit': commit,
    'factory:source-branch': branch, 'factory:last-source-branch': branch,
    'factory:source-author': author, 'factory:last-source-author': author,
  });
  return { ...input, runtime, name, group: '/aws/lambda/' + name, id, tags };
}

// A public GET stores one synthetic request receipt. No caller-supplied content is stored or logged.
function handlerSource(release) {
  return `const {DynamoDBClient, PutItemCommand} = require('@aws-sdk/client-dynamodb');
const db = new DynamoDBClient({});
exports.handler = async ({rawPath, requestContext, Records}, context) => {
  if (Array.isArray(Records)) {
    for (const record of Records) {
      if (record.eventSource !== 'aws:sqs' || !/^[a-f0-9-]{36}$/.test(record.body)) throw new Error('Unexpected receipt');
      await db.send(new PutItemCommand({TableName:process.env.AWS_LAMBDA_FUNCTION_NAME,
        Item:{pk:{S:'event'},receipt:{S:record.body},message:{S:record.messageId}}}));
    }
    return;
  }
  if (rawPath !== '/' || requestContext.http.method !== 'GET') return { statusCode:404, body:'' };
  const receipt = context.awsRequestId;
  const release = ${JSON.stringify(release)};
  await db.send(new PutItemCommand({TableName:process.env.AWS_LAMBDA_FUNCTION_NAME,
    Item:{pk:{S:'proof'}, receipt:{S:receipt}, release:{S:release}}}));
  console.log('receipt', receipt);
  return {statusCode:200, headers:{'content-type':'application/json','cache-control':'no-store',
    'x-content-type-options':'nosniff'}, body:JSON.stringify({receipt, release})};
};`;
}

export function template(config, release) {
  const doc = structuredClone(base);
  const { Resources: resources } = doc;
  const Tags = entries(config.tags);
  const label = { Ref: 'AWS::StackName' };
  resources.ProofLogs = { Type: 'AWS::Logs::LogGroup', Properties: {
    LogGroupName: { 'Fn::Sub': '/aws/lambda/${AWS::StackName}' }, RetentionInDays: 1, Tags,
  } };
  resources.Receipts = { Type: 'AWS::DynamoDB::Table', Properties: {
    TableName: label, BillingMode: 'PAY_PER_REQUEST', Tags,
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  } };
  resources.Page.DependsOn = ['ProofLogs', 'Receipts'];
  Object.assign(resources.Page.Properties, { Tags, Code: { ZipFile: handlerSource(release) }, Timeout: 8,
    ...(config.concurrency && { ReservedConcurrentExecutions: 1 }) });
  // Wait for the function update, then intentionally fail a publication precondition.
  // CloudFormation must restore the previous code before the next request.
  if (release === 'rejected') resources.RejectedVersion = { Type: 'AWS::Lambda::Version',
    Properties: { FunctionName: { Ref: 'Page' }, CodeSha256: Buffer.alloc(32).toString('base64') } };
  return doc;
}

export function client(config, env) {
  // Child processes receive the ECS provider only. Keep the projects PAT, profiles and endpoint overrides out.
  const cliEnv = { PATH: env.PATH, AWS_REGION: config.region, AWS_PAGER: '', AWS_MAX_ATTEMPTS: '1',
    AWS_RETRY_MODE:'standard', AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI };
  return async (service, operation, input = {}) => {
    try {
      const { stdout } = await execute('aws', [service, operation, '--region', config.region, '--output', 'json',
        '--cli-connect-timeout', '5', '--cli-read-timeout', '15', '--cli-input-json', JSON.stringify(input)],
      { env: cliEnv, timeout: 50000, maxBuffer: 8 * 1024 * 1024 });
      return stdout.trim() ? JSON.parse(stdout) : {};
    } catch (error) {
      // Never pass through provider responses or CLI arguments.
      const awsCode = /An error occurred \(([\w.-]+)\)/.exec(error.stderr)?.[1];
      if ((awsCode === 'ResourceNotFoundException' && ['get-function-configuration', 'get-function-url-config',
        'describe-table', 'describe-log-streams'].includes(operation)) ||
        (operation === 'describe-stacks' && awsCode === 'ValidationError' && /does not exist/.test(error.stderr))) return null;
      throw Object.assign(new ProofError(service + ' ' + operation + ' ' + (awsCode ?? 'CLI failure')),
        { awsCode, service, operation });
    }
  };
}

async function until(test, seconds, failure) {
  const deadline = Date.now() + seconds * 1000;
  do {
    const result = await test();
    if (result) return result;
    await sleep(3500);
  } while (Date.now() < deadline);
  throw new ProofError(failure);
}

export async function prove(config, { aws, request = fetch, report, stopped = () => false, onPublished }) {
  const { account, region, name, role, group, id, tags, runtime } = config;
  const cf = (op, args) => aws('cloudformation', op, args);
  const stackArn = 'arn:aws:cloudformation:' + region + ':' + account + ':stack/' + name + '/';
  const fetchStack = async StackName => (await cf('describe-stacks', { StackName }))?.Stacks[0];
  const fn = { FunctionName: name };
  const table = { TableName: name };
  const status = () => check(!stopped(), 'Interrupted');
  const absent = async () => {
    check(!await aws('lambda', 'get-function-configuration', fn), 'Function present');
    check(!await aws('lambda', 'get-function-url-config', fn), 'URL present');
    check(!await aws('dynamodb', 'describe-table', table), 'Table present');
    check(!await aws('logs', 'describe-log-streams', { logGroupName: group, limit: 1 }), 'Log group present');
  };
  const owns = actual => Object.entries(tags).every(([k, v]) => actual?.[k] === v);
  let stackId;
  const ownedStack = async () => {
    const stack = await fetchStack(stackId ?? name);
    if (!stack) return null;
    check(stack.StackId.startsWith(stackArn) && (!stackId || stack.StackId === stackId) && stack.StackName === name
      && !stack.RoleARN && !stack.EnableTerminationProtection && owns(asMap(stack.Tags)), 'Refusing unowned stack');
    stackId = stack.StackId;
    return stack;
  };
  const events = async () => (await cf('describe-stack-events', { StackName: stackId })).StackEvents;
  const publish = async (release, expected) => {
    status();
    const create = release === 'first';
    if (!create) check(await ownedStack(), 'Missing proof stack');
    const token = id + '-' + release;
    const result = await cf(create ? 'create-stack' : 'update-stack', {
      StackName: create ? name : stackId, ClientRequestToken: token,
      TemplateBody: JSON.stringify(template(config, release)), Tags: entries(tags),
      Parameters: [{ ParameterKey: 'RoleArn', ParameterValue: runtime }],
      ...(create && { OnFailure: 'DELETE', TimeoutInMinutes: 10 }),
    });
    check(result.StackId.startsWith(stackArn) && (create || result.StackId === stackId), 'Stack identity changed');
    stackId = result.StackId;
    const stack = await until(async () => {
      status();
      const current = await ownedStack();
      if (!current || current.StackStatus.endsWith('_IN_PROGRESS')) return;
      const changes = (await events()).filter(e => e.ClientRequestToken === token);
      if (!changes.length) return;
      if (current.StackStatus !== expected) {
        for (const event of changes.filter(e => e.ResourceStatus.endsWith('_FAILED'))) {
          const actions = event.ResourceStatusReason?.match(/\b[a-z0-9-]+:[A-Z][A-Za-z]+\b/g) ?? [];
          report('resource-failed', { resource: event.LogicalResourceId, state: event.ResourceStatus, actions: [...new Set(actions)] });
        }
        throw new ProofError('Unexpected stack state ' + current.StackStatus);
      }
      if (release === 'rejected') {
        check(changes.some(e => e.LogicalResourceId === 'Page' && e.ResourceStatus === 'UPDATE_COMPLETE') &&
          changes.some(e => e.LogicalResourceId === 'RejectedVersion' && e.ResourceStatus === 'CREATE_FAILED'
            && /sha.?256|preconditionfailed|hash (does not|did not)/i.test(e.ResourceStatusReason)),
          'Rollback was not triggered by the publication precondition');
      }
      return current;
    }, 660, 'Stack operation timed out');
    report('stack', { release, state: expected });
    return stack.Outputs.find(o => o.OutputKey === 'Url')?.OutputValue;
  };
  const verifyTags = async () => {
    const address = ':' + region + ':' + account + ':';
    const lambda = await aws('lambda', 'list-tags', { Resource: 'arn:aws:lambda' + address + 'function:' + name });
    const data = await aws('dynamodb', 'list-tags-of-resource', { ResourceArn: 'arn:aws:dynamodb' + address + 'table/' + name });
    const logs = await aws('logs', 'list-tags-for-resource', { resourceArn: 'arn:aws:logs' + address + 'log-group:' + group });
    check(owns(lambda.Tags) && owns(asMap(data.Tags)) && owns(logs.tags), 'Resource attribution mismatch');
    if (config.concurrency) {
      const current = await aws('lambda', 'get-function-concurrency', fn);
      check(current.ReservedConcurrentExecutions === 1, 'Concurrency mismatch');
    }
    report('tagged', { resources: ['function', 'table', 'log-group'], reserved: Boolean(config.concurrency) });
  };
  const verifyRequest = async (url, release) => {
    check(new RegExp('^https://[a-z0-9]+\\.lambda-url\\.' + region + '\\.on\\.aws/$').test(url), 'Unexpected function URL');
    const receipt = await until(async () => {
      status();
      const res = await request(url, { signal: AbortSignal.timeout(12000), redirect: 'error' });
      if ([403, 429, 502, 503].includes(res.status)) return;
      check(res.status === 200, 'Unexpected HTTP status ' + res.status);
      const body = await res.json();
      if (body.release === release && /^[a-f0-9-]{36}$/i.test(body.receipt)) return body.receipt;
    }, 60, 'Expected release not served');
    const { Item } = await aws('dynamodb', 'get-item', { ...table, Key: { pk: { S: 'proof' } }, ConsistentRead: true });
    check(Item?.receipt.S === receipt && Item.release.S === release, 'Request receipt mismatch');
    await until(async () => {
      status();
      const data = await aws('logs', 'filter-log-events', { logGroupName: group, filterPattern: '"' + receipt + '"' });
      return data.events.some(e => e.message.includes('receipt') && e.message.includes(receipt));
    }, 100, 'Missing log receipt');
    report('verified', { release, https: 200, stored: true, logged: true });
  };

  const identity = await aws('sts', 'get-caller-identity');
  check(identity.Account === account && identity.Arn.startsWith('arn:aws:sts::' + account + ':assumed-role/' + role + '/'),
    'Unexpected task identity');
  report('identity', { role, region, commit: config.commit, matched: true });
  check(!await fetchStack(name), 'Stack present');
  await absent();
  status();
  try {
    const url = await publish('first', 'CREATE_COMPLETE');
    await verifyTags();
    await verifyRequest(url, 'first');
    if (onPublished) await onPublished();
    check(await publish('second', 'UPDATE_COMPLETE') === url, 'Update changed URL');
    await verifyRequest(url, 'second');
    check(await publish('rejected', 'UPDATE_ROLLBACK_COMPLETE') === url, 'Rollback changed URL');
    await verifyRequest(url, 'second');
  } finally {
    // Reconcile a lost create/update response by the nonce on this exact stack.
    // Never delete by name, force a delete, or touch a stack with another role.
    const current = await until(async () => {
      const stack = await ownedStack();
      if (!stack) return 'absent';
      if (!stack.StackStatus.endsWith('_IN_PROGRESS')) return stack.StackStatus;
    }, 660, 'Reconcile in-flight stack before removal');
    if (current !== 'absent' && current !== 'DELETE_COMPLETE') {
      let uncertain;
      try {
        await cf('delete-stack', { StackName: stackId, ClientRequestToken: id + '-cleanup' });
      } catch (error) {
        uncertain = error;
      }
      // A client timeout can occur after CloudFormation accepted the deletion.
      // Reconcile by immutable ID and never submit a second, unverified delete.
      let reads = 0;
      await until(async () => {
        const stack = await ownedStack();
        if (!stack || stack.StackStatus === 'DELETE_COMPLETE') return true;
        check(stack.StackStatus !== 'DELETE_FAILED', 'Stack deletion failed');
        if (uncertain && stack.StackStatus !== 'DELETE_IN_PROGRESS' && ++reads >= 3) throw uncertain;
      }, 420, 'Stack deletion timed out');
    }
    check(!await fetchStack(name), 'Stack still present');
    await absent();
    report('removed', { stack: true, resources: true });
  }
}

if (import.meta.main) {
  delete process.env.GH_TOKEN;
  let stopped = false;
  process.on('SIGTERM', () => { stopped = true; });
  try {
    const config = target(process.argv.slice(2), process.env);
    const report = (stage, data) => console.log(JSON.stringify({ proof: config.run, stage, ...data }));
    const options = { aws: client(config, process.env), report, stopped: () => stopped };
    if (config['native-proof']) {
      const { proveNative, CheckFailure } = await import('./prove-native.mjs');
      try { await proveNative(config, process.env, { ...options, prove }); }
      catch (e) { if (e instanceof CheckFailure) throw new ProofError(e.message); throw e; }
    } else await prove(config, options);
    report(config['discovery-only'] ? 'discovery-passed' : 'passed');
  } catch (error) {
    console.error(JSON.stringify({ stage: 'failed', reason: error instanceof ProofError ? error.message : 'Invalid input or response' }));
    process.exitCode = 1;
  }
}
