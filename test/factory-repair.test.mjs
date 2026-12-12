import assert from 'node:assert/strict';
import test from 'node:test';
import { createEmployeeFactory } from '../src/factory.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

const scheduled = { source: 'aws.events', 'detail-type': 'Scheduled Event' };

function fixture(t, { count = 2, describe, publish } = {}) {
  process.env.PEROTTINO_TELEMETRY = 'logs';
  process.env.PEROTTINO_SERVICE = 'factory';
  const logs = [], original = process.stdout.write;
  t.mock.method(process.stdout, 'write', function (line, ...args) {
    if (typeof line !== 'string' || !line.startsWith('{"operation":')) return original.call(this, line, ...args);
    logs.push(JSON.parse(line));
    return true;
  });
  const records = makeSqliteRecords({ filename: ':memory:' });
  t.after(() => records.close());
  const ids = Array.from({ length: count }, (_, i) => i ? 'e-' + String(i).padStart(24, '0') : 'ceo');
  const company = { enabled: true, epoch: 1, deployment: { revision: 'current' } };
  const checked = [], unlocked = [], cursors = [];
  const state = {
    company: async () => ({ ...company }),
    lock: async id => ({ lease: 'test', run: { generation: 1, revision: 'current', epoch: 1,
      stage: 'started', arn: id, healthySince: 1 } }),
    unlock: async id => { unlocked.push(id); },
    advance: async (_, cursor) => { cursors.push(cursor); company.cursor = cursor; },
  };
  const store = {
    employee: async id => ({ id, generation: 1, taskArn: id, taskGeneration: 1, desiredState: 'active' }),
    employeePage: async ({ cursor, limit }) => {
      const remaining = ids.filter(id => !cursor || 'AGENT#' + id > cursor);
      const employees = remaining.slice(0, limit).map(id => ({ id }));
      return { employees, cursor: remaining.length > limit ? 'AGENT#' + employees.at(-1).id : undefined };
    },
  };
  const ecs = { async send(command) {
    assert.equal(command.constructor.name, 'DescribeTasksCommand');
    const [id] = command.input.tasks;
    checked.push(id);
    await describe?.(id);
    return { tasks: [{ lastStatus: 'RUNNING', desiredStatus: 'RUNNING' }] };
  } };
  const factory = createEmployeeFactory({ store, state, ecs, config: { clusterArn: 'test' },
    recordsFor: () => records, adapters: { blobs: { publish } } });
  return { factory, records, ids, checked, unlocked, cursors, logs };
}

test('a failed ECS check preserves the launch and allows later pages to reconcile before retry', async t => {
  let failing = true;
  const f = fixture(t, { count: 14, describe(id) {
    if (id === 'ceo' && failing) throw Object.assign(new Error('private task details'), { $metadata: { httpStatusCode: 503 } });
  } });
  await assert.rejects(f.factory.handler(scheduled), /retry for 1 employee/);
  assert.deepEqual(f.checked, f.ids);
  assert.deepEqual(f.unlocked, f.ids);
  assert.deepEqual(f.cursors, ['AGENT#' + f.ids[11], undefined]);
  assert.ok(f.logs.some(row => row.operation === 'factory.reconcile' && row.agentId === 'ceo' &&
    row.Failures === 1 && row.httpStatus === 503));
  assert.doesNotMatch(JSON.stringify(f.logs), /private task details/);
  failing = false;
  await f.factory.handler(scheduled);
  assert.deepEqual(f.checked, [...f.ids, ...f.ids]);
});

test('a slow failed attempt advances the time-limited sweep and is retried after wraparound', async t => {
  let time = 100;
  t.mock.method(Date, 'now', () => time);
  const f = fixture(t, { describe(id) {
    if (id === 'ceo' && time === 100) { time += 20; throw new Error('slow lookup'); }
  } });
  await assert.rejects(f.factory.repair({ budgetMs: 10 }), /retry for 1 employee/);
  assert.deepEqual(f.cursors, ['AGENT#ceo']);
  await f.factory.handler(scheduled);
  assert.deepEqual(f.checked, f.ids);
  await f.factory.handler(scheduled);
  assert.deepEqual(f.checked, [...f.ids, ...f.ids]);
});

test('failed S3 projections leave employees running and do not starve later files', async t => {
  const published = [];
  let failing = true;
  const f = fixture(t, { publish(row) {
    if (failing && row.path !== 'file-13') throw new Error('private file details');
    published.push(row.path);
    return true;
  } });
  const paths = Array.from({ length: 13 }, (_, i) => 'file-' + String(i + 1).padStart(2, '0'));
  await f.records.transact(paths.flatMap(path => [
    { pk: 'file-index', sk: path, expect: null, value: { path, revision: 1 } },
    { pk: 'file-publish', sk: path, expect: null, value: { revision: 1 } },
  ]));
  await f.factory.handler(scheduled);
  assert.deepEqual(f.checked, f.ids);
  assert.equal((await f.records.list('file-publish')).items.length, 13);
  assert.ok(f.logs.some(row => row.operation === 'factory.reconcile' && row.reason === 'store' && row.Failures === 1));
  assert.doesNotMatch(JSON.stringify(f.logs), /private file details/);
  await f.factory.handler(scheduled);
  assert.deepEqual(published, ['file-13']);
  failing = false;
  await f.factory.handler(scheduled);
  assert.deepEqual(published.sort(), paths);
  assert.deepEqual((await f.records.list('file-publish')).items, []);
});
