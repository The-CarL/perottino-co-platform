import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';

const namespace = 'V2#';
const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype']);
const metadataKeys = new Set(['pk', 'sk', 'version']);

function key(value, max, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value) || !value.isWellFormed() ||
      value.includes('\0') || Buffer.byteLength(value) > max) throw new TypeError('Invalid record key.');
  return value;
}
const partition = pk => namespace + key(pk, 2048 - Buffer.byteLength(namespace));
const sortKey = sk => key(sk, 1024);

function encode(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Expected a record object.');
  for (const field of Object.keys(value)) if (metadataKeys.has(field)) throw new TypeError('Reserved record field.');
  // JSON stores one portable representation in both backends and prevents ambiguous omission of undefined.
  return JSON.stringify(value, function (field, item) {
    if (unsafeKeys.has(field)) throw new TypeError('Unsafe record field.');
    const original = this[field];
    if (original === null || ['boolean', 'string'].includes(typeof original) || Number.isFinite(original)) return item;
    if (Array.isArray(original) || (typeof original === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(original)))) {
      if (Object.getOwnPropertySymbols(original).length === 0 && !Object.hasOwn(original, 'toJSON')) return item;
    }
    throw new TypeError('Record values must be JSON data.');
  });
}

function writes(changes, guards = 0) {
  if (!Array.isArray(changes) || !changes.length || changes.length + guards > 100) throw new RangeError('Invalid record transaction size.');
  const seen = new Set();
  return changes.map(({ pk, sk, expect, value, checkOnly=false }) => {
    const physical = { pk: partition(pk), sk: sortKey(sk) };
    const address = JSON.stringify([physical.pk, physical.sk]);
    if (seen.has(address)) throw new TypeError('Duplicate record in transaction.');
    seen.add(address);
    if (expect !== null && (!Number.isSafeInteger(expect) || expect < 1 || expect >= Number.MAX_SAFE_INTEGER)) {
      throw new TypeError('Expected an explicit record version or null.');
    }
    if(typeof checkOnly!=='boolean' || (checkOnly && value!==null)) throw new TypeError('Invalid record condition.');
    return { ...physical, expect, checkOnly, data: value === null ? null : encode(value) };
  });
}

function listOptions({ prefix = '', limit = 100, after } = {}) {
  key(prefix, 1024, true);
  if (after !== undefined) sortKey(after);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit >= Number.MAX_SAFE_INTEGER) throw new RangeError('Invalid record page size.');
  return { prefix, limit, after };
}

function readRow(row) {
  return row?.data == null ? null :
    { pk: row.pk.slice(namespace.length), sk: row.sk, version: row.version, ...JSON.parse(row.data) };
}
function page(rows, limit) {
  const items = rows.slice(0, limit).map(readRow);
  return rows.length > limit ? { items, next: items.at(-1).sk } : { items };
}

// One budget spans retries and every shard visited by a delivery poll.
export function deliveryBudget({deadline = Date.now() + 5000, canRead} = {}) {
  // Leave time to checkpoint pages already scanned when a later query stalls.
  const readUntil = deadline - Math.min(250, Math.floor(Math.max(0, deadline - Date.now()) / 10));
  return { remaining: 4, deadline, readUntil,
    available() { return this.remaining > 0 && Date.now() < readUntil && (!canRead || canRead()); } };
}

const queueMarker = '!consumed';
const readerKey = id => '!reader#' + id;
function deliveryIndex(pk) {
  return /^V2#(?:QUEUE#[0-9a-f]|mail-inbox#.+|mail-outbox|mail-attempts)$/.test(pk);
}
function enqueues(rows) {
  const first = new Map();
  for (const {pk,sk,expect,data} of rows) {
    if (!deliveryIndex(pk)) continue;
    if (sk === queueMarker || sk.startsWith('!reader#')) throw new TypeError('Reserved delivery index key.');
    if (expect === null && data !== null && (!first.has(pk) || sk < first.get(pk))) first.set(pk,sk);
  }
  return first;
}

// Queue continuations are physical positions. A page can contain zero live rows.
// Only the contiguous deleted prefix is safe for everyone. An employee can also
// pass a live peer's row, but must stop BEFORE their first pending delivery.
async function deliveryPage(store, pk, {prefix, limit, after}, {recipient, deadline, budget = deliveryBudget({deadline})} = {}) {
  if (!budget.available()) throw new Error('Delivery read budget exhausted.');
  const seek = !after && (!prefix || (prefix === 'P#' && pk.startsWith('V2#QUEUE#')));
  const reader = recipient && readerKey(recipient);
  const marker = seek ? await store.get(pk, queueMarker, budget) ?? {} : {};
  const floor = marker.consumedThrough;
  const personal = seek && reader && marker.readThrough > (floor ?? '') && await store.get(pk, reader, budget);
  const resume = personal && personal.rewindEpoch === (marker.rewindEpoch ?? 0) && personal.through > (floor ?? '');
  let shared = seek && !resume;
  let start = resume ? personal.through : (after ?? floor);
  if (start && !start.startsWith(prefix)) {
    if (Buffer.compare(Buffer.from(start),Buffer.from(prefix)) > 0) return {items:[]};
    start = undefined;
  }
  let consumed, through, next;
  const items = [];
  try {
    while (budget.available()) {
      budget.remaining--;
      const {Items: rows = [], LastEvaluatedKey} = await store.query(pk, prefix, start, budget);
      next = LastEvaluatedKey?.sk;
      for (const [index, row] of rows.entries()) {
        if (row.data == null) {
          if (shared && row.deleted) consumed = row.sk;
        } else {
          shared = false;
          const item = readRow(row);
          if (!reader || item.pendingFor.includes(recipient)) {
            items.push(item);
            if (items.length === limit) {
              if (index + 1 < rows.length) next = row.sk;
              break;
            }
          }
        }
        if (reader && !items.length && !shared) through = row.sk;
      }
      if (!next || items.length === limit) return {items, ...(next && {next})};
      start = next;
    }
    if (!next) throw new Error('Delivery read budget exhausted.');
    return {items,next};
  } finally {
    if (seek && (consumed || through)) await store.advance(pk, marker, consumed, reader, through, budget.deadline);
  }
}

export function makeSqliteRecords({ filename, db: suppliedDb }) {
  if (!suppliedDb && filename !== ':memory:') {
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    closeSync(openSync(filename, 'a', 0o600));
  }
  const db = suppliedDb ?? new DatabaseSync(filename);
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS foundation_records (
      pk TEXT NOT NULL, sk TEXT NOT NULL, version INTEGER NOT NULL, data TEXT, PRIMARY KEY(pk, sk)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS foundation_live ON foundation_records(pk,sk) WHERE data IS NOT NULL;`);
  const select = db.prepare('SELECT * FROM foundation_records WHERE pk=? AND sk=?');
  const list = db.prepare(`SELECT * FROM foundation_records INDEXED BY foundation_live WHERE pk=? AND sk>=? AND sk>? AND data IS NOT NULL
    AND substr(sk,1,length(?))=? ORDER BY sk LIMIT ?`);
  const put = db.prepare(`INSERT INTO foundation_records (pk,sk,version,data) VALUES (?,?,1,?)
    ON CONFLICT(pk,sk) DO UPDATE SET version=version+1, data=excluded.data`);
  // Cursors are private index metadata, never visible as application records.
  db.exec(`CREATE TABLE IF NOT EXISTS foundation_delivery (
    pk TEXT NOT NULL, sk TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(pk, sk)
  ) WITHOUT ROWID`);
  const getState = db.prepare('SELECT state FROM foundation_delivery WHERE pk=? AND sk=?');
  const putState = db.prepare('INSERT OR REPLACE INTO foundation_delivery VALUES (?,?,?)');
  const scan = db.prepare(`SELECT *, data IS NULL AS deleted FROM foundation_records
    WHERE pk=? AND sk>=? AND sk>? AND substr(sk,1,length(?))=? ORDER BY sk LIMIT 100`);
  const delivery = {
    get(pk, sk) { return JSON.parse(getState.get(pk, sk)?.state ?? '{}'); },
    query(pk, prefix, start) {
      const Items = scan.all(pk, prefix, start ?? '', prefix, prefix);
      return {Items, ...(Items.length === 100 && {LastEvaluatedKey: Items.at(-1)})};
    },
    advance(pk, marker, consumed, reader, through) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = delivery.get(pk, queueMarker);
        const end = through ?? consumed;
        const safe = current.rewindEpoch === marker.rewindEpoch &&
          (current.producerGeneration === marker.producerGeneration || end <= marker.readThrough);
        if (safe) {
          if (consumed && consumed > (current.consumedThrough ?? '')) current.consumedThrough = consumed;
          if (through) {
            const previous = delivery.get(pk, reader);
            const rewindEpoch = current.rewindEpoch ?? 0;
            if (previous.rewindEpoch !== rewindEpoch || through > previous.through)
              putState.run(pk, reader, JSON.stringify({rewindEpoch,through}));
          }
        }
        if (end > (current.readThrough ?? '')) current.readThrough = end;
        putState.run(pk, queueMarker, JSON.stringify(current));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
  // The trusted employee factory uses this inside its existing directory transaction.
  function apply(changes) {
    const rows = writes(changes);
    const first = enqueues(rows);
    if (rows.length + first.size > 100) throw new RangeError('Invalid indexed transaction size.');
    for (const { pk, sk, expect, data, checkOnly } of rows) {
      const row = select.get(pk, sk);
      const version = row?.data == null ? null : row.version;
      if (version !== expect) return false;
      // Tombstones fence stale writers across a later recreation.
      if (!checkOnly && (data !== null || expect !== null)) put.run(pk, sk, data);
    }
    for (const [pk,sk] of first) {
      const marker = delivery.get(pk, queueMarker);
      marker.producerGeneration = (marker.producerGeneration ?? 0) + 1;
      if (marker.consumedThrough >= sk || marker.readThrough >= sk) {
        marker.rewindEpoch = (marker.rewindEpoch ?? 0) + 1;
        delete marker.consumedThrough;
        delete marker.readThrough;
      }
      putState.run(pk, queueMarker, JSON.stringify(marker));
    }
    return true;
  }
  return {
    // The local worker must check the company gate synchronously before scheduling.
    getLocal(pk, sk) { return readRow(select.get(partition(pk), sortKey(sk))); },
    async get(pk, sk) { return readRow(select.get(partition(pk), sortKey(sk))); },
    async list(pk, options) {
      const { prefix, limit, after } = listOptions(options);
      const physical = partition(pk);
      if (deliveryIndex(physical)) return deliveryPage(delivery, physical, {prefix,limit,after}, options);
      return page(list.all(physical, prefix, after ?? '', prefix, prefix, limit + 1), limit);
    },
    applyInTransaction(changes) {
      if (!db.isTransaction) throw new Error('An employee transaction is required.');
      return apply(changes);
    },
    async transact(changes, authorize) {
      db.exec('BEGIN IMMEDIATE');
      try {
        authorize?.();
        if (!apply(changes)) { db.exec('ROLLBACK'); return false; }
        db.exec('COMMIT');
        return true;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    close() { if (!suppliedDb) db.close(); },
  };
}

function dynamoWrite(tableName, { pk, sk, expect, data, checkOnly }) {
  const common = { TableName: tableName, Key: { pk, sk },
    ConditionExpression: expect === null ? '(attribute_not_exists(pk) OR (#gone = :yes AND attribute_not_exists(#d)))'
      : '#v = :expect AND attribute_exists(#d)',
    ExpressionAttributeNames: { '#d': 'data', '#gone': 'deleted' },
    ExpressionAttributeValues: expect === null ? { ':yes': true } : { ':expect': expect } };
  if (data === null && expect === null) return { ConditionCheck: common };
  if (checkOnly) return {ConditionCheck:{...common,ExpressionAttributeNames:{'#d':'data','#v':'version'}}};
  return { Update: { ...common, ExpressionAttributeNames: { ...common.ExpressionAttributeNames, '#v': 'version' },
    UpdateExpression: 'SET #v = if_not_exists(#v,:zero) + :one' + (data === null ? ', #gone = :yes REMOVE #d' : ', #d = :data REMOVE #gone'),
    ExpressionAttributeValues: { ...common.ExpressionAttributeValues, ':zero': 0, ':one': 1,
      ...(data === null ? { ':yes': true } : { ':data': data }) } } };
}

export function dynamoRecordWrites(tableName, changes) {
  const rows = writes(changes);
  const first = enqueues(rows);
  if (rows.length + first.size > 100) throw new RangeError('Invalid indexed transaction size.');
  // An inline hiring transaction cannot retry a late queue insert separately.
  // Invalidate prior reader positions on the touched shard in the same commit.
  return [...rows.map(change => dynamoWrite(tableName, change)), ...enqueueGuards(tableName,first,first)];
}

function transactionGuards(tableName, conditions) {
  if (!Array.isArray(conditions) || conditions.length > 99) throw new TypeError('Invalid foundation guards.');
  const keys = new Set();
  return conditions.map(item => {
    const guard = structuredClone(item.ConditionCheck);
    if (!guard || (guard.TableName !== undefined && guard.TableName !== tableName) ||
        typeof guard.ConditionExpression !== 'string' || !guard.ConditionExpression) throw new TypeError('Invalid foundation guard.');
    const pk = key(guard.Key?.pk, 2048), sk = sortKey(guard.Key?.sk);
    const address = JSON.stringify([pk, sk]);
    if (pk.startsWith(namespace) || keys.has(address)) throw new TypeError('Invalid foundation guard key.');
    keys.add(address);
    return { ConditionCheck: { ...guard, TableName: tableName } };
  });
}

// Guard each shard once, even for an all-company post. Only shards with a late
// insert rewind. Incrementing the epoch invalidates their readers atomically.
function enqueueGuards(tableName, first, rewind) {
  return Array.from(first, ([pk,sk]) => {
    const late = rewind.has(pk);
    return {Update:{
      TableName:tableName, Key:{pk,sk:queueMarker},
      UpdateExpression:'SET #generation = if_not_exists(#generation,:zero) + :one' +
        (late ? ', #epoch = if_not_exists(#epoch,:zero) + :one REMOVE #floor, #read' : ''),
      ExpressionAttributeNames:{'#floor':'consumedThrough','#read':'readThrough','#generation':'producerGeneration',
        ...(late && {'#epoch':'rewindEpoch'})},
      ExpressionAttributeValues:{':zero':0,':one':1,...(!late && {':key':sk})},
      ...(!late && {ConditionExpression:'(attribute_not_exists(#floor) OR #floor < :key) AND ' +
        '(attribute_not_exists(#read) OR #read < :key)'}),
    }};
  });
}

export function makeDynamoRecords({ tableName, client, conditions = [] }) {
  if (!tableName) throw new TypeError('Expected a DynamoDB table name.');
  const guards = transactionGuards(tableName, conditions);
  const raw = client ? null : new DynamoDBClient({});
  const ddb = client ?? DynamoDBDocumentClient.from(raw);
  const delivery = {
    async get(pk, sk, budget) {
      const {Item} = await ddb.send(new GetCommand({TableName:tableName, Key:{pk,sk}, ConsistentRead:true}),
        {abortSignal:AbortSignal.timeout(Math.max(0, budget.readUntil - Date.now()))});
      return Item;
    },
    query(pk, prefix, start, budget) {
      return ddb.send(new QueryCommand({TableName:tableName, ConsistentRead:true, Limit:100,
        KeyConditionExpression:'pk = :pk' + (prefix ? ' AND begins_with(sk,:prefix)' : ''),
        ExpressionAttributeValues:{':pk':pk, ...(prefix && {':prefix':prefix})},
        ...(start && {ExclusiveStartKey:{pk,sk:start}})}),
      {abortSignal:AbortSignal.timeout(Math.max(0, budget.readUntil - Date.now()))});
    },
    async advance(pk, marker, consumed, reader, through, deadline) {
      const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
      const key = {pk,sk:queueMarker}, end = through ?? consumed;
      const extend = end > (marker.readThrough ?? '');
      // A previously protected range survives ordinary appends. Beyond that
      // range, a concurrent producer may have inserted behind the query.
      const field = extend ? 'producerGeneration' : 'rewindEpoch';
      const expected = marker[field];
      const guard = {TableName:tableName, Key:key,
        ConditionExpression:expected === undefined ? 'attribute_not_exists(#guard)' : '#guard = :guard',
        ExpressionAttributeNames:{'#guard':field},
        ...(expected !== undefined && {ExpressionAttributeValues:{':guard':expected}})};
      const actions = [];
      if (extend || consumed) {
        const updates = [];
        for (const [name,attr,value] of [['read','readThrough',extend && end],['floor','consumedThrough',consumed]]) {
          if (!value) continue;
          guard.ConditionExpression += ` AND (attribute_not_exists(#${name}) OR #${name} < :${name})`;
          guard.ExpressionAttributeNames['#'+name] = attr;
          (guard.ExpressionAttributeValues ??= {})[':'+name] = value;
          updates.push(`#${name} = :${name}`);
        }
        actions.push({Update:{...guard, UpdateExpression:'SET '+updates.join(', ')}});
      } else actions.push({ConditionCheck:guard});
      if (through) actions.push({Update:{
        TableName:tableName, Key:{pk,sk:reader},
        ConditionExpression:'attribute_not_exists(#epoch) OR #epoch <> :epoch OR #through < :through',
        UpdateExpression:'SET #epoch = :epoch, #through = :through',
        ExpressionAttributeNames:{'#epoch':'rewindEpoch','#through':'through'},
        ExpressionAttributeValues:{':epoch':marker.rewindEpoch ?? 0,':through':through},
      }});
      if (!await commit(actions, [], signal) && extend) {
        // Fence just the scanned range, without advancing a cursor. Even if
        // producers never stop, the next poll can validate it by epoch alone.
        await commit([{Update:{TableName:tableName, Key:key,
          ConditionExpression:'attribute_not_exists(#read) OR #read < :read',
          UpdateExpression:'SET #read = :read',
          ExpressionAttributeNames:{'#read':'readThrough'}, ExpressionAttributeValues:{':read':end},
        }}], [], signal);
      }
    },
  };

  async function commit(batch, rows=[], signal) {
    const first=enqueues(rows), rewind=new Set();
    if (batch.length+first.size+guards.length>100) throw new RangeError('Invalid indexed transaction size.');
    for(let attempt=0;attempt<2;attempt++) {
      try {
        const indexes=enqueueGuards(tableName,first,rewind);
        await ddb.send(new TransactWriteCommand({ TransactItems: [...batch, ...indexes, ...guards] }),
          signal && {abortSignal:signal});
        return true;
      } catch (error) {
        if (error.name === 'TransactionConflictException') return false;
        if (error.name !== 'TransactionCanceledException') throw error;
        const reasons = error.CancellationReasons ?? [];
        if (reasons.slice(batch.length+first.size).some(r => r.Code === 'ConditionalCheckFailed')) {
          throw Object.assign(new Error('The foundation write is no longer authorized.'), { status: 403, code: 'FOUNDATION_GUARD_DENIED' });
        }
        if (!attempt && reasons.slice(0,batch.length).every(r=>r.Code==='None')) {
          for (const [i,pk] of [...first.keys()].entries())
            if (reasons[batch.length+i]?.Code==='ConditionalCheckFailed') rewind.add(pk);
          if (rewind.size) continue;
        }
        if (reasons.some(r => ['ConditionalCheckFailed', 'TransactionConflict'].includes(r.Code)) &&
            reasons.every(r => ['None', 'ConditionalCheckFailed', 'TransactionConflict'].includes(r.Code))) return false;
        throw error;
      }
    }
  }
  return {
    async get(pk, sk) {
      const { Item } = await ddb.send(new GetCommand({ TableName: tableName, ConsistentRead: true, Key: { pk: partition(pk), sk: sortKey(sk) } }));
      return readRow(Item);
    },
    async list(pk, options) {
      const physical = partition(pk);
      const { prefix, limit, after } = listOptions(options);
      if (deliveryIndex(physical)) return deliveryPage(delivery, physical, {prefix,limit,after}, options);
      // DynamoDB rejects a cursor outside its key condition. Apply the public exclusive cursor
      // before constructing the request so arbitrary after values also work like SQLite.
      if (prefix && after && !after.startsWith(prefix) && Buffer.compare(Buffer.from(after), Buffer.from(prefix)) > 0) return { items: [] };
      let start = after?.startsWith(prefix) ? {pk:physical,sk:after} : undefined;
      const rows = [];
      do {
        const result = await ddb.send(new QueryCommand({ TableName: tableName, ConsistentRead: true,
          KeyConditionExpression: 'pk = :pk' + (prefix ? ' AND begins_with(sk,:prefix)' : ''),
          FilterExpression: 'attribute_exists(#data)', ExpressionAttributeNames: { '#data': 'data' },
          ExpressionAttributeValues: { ':pk': physical, ...(prefix && { ':prefix': prefix }) },
          ExclusiveStartKey: start, Limit: Math.min(1000,limit + 1 - rows.length) }));
        rows.push(...result.Items ?? []);
        start = result.LastEvaluatedKey;
      } while (start && rows.length <= limit);
      return page(rows, limit);
    },
    async transact(changes) {
      const rows=writes(changes,guards.length);
      return commit(rows.map(change => dynamoWrite(tableName, change)),rows);
    },
    close() { raw?.destroy(); },
  };
}
