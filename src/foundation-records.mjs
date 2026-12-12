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
  // The trusted employee factory uses this inside its existing directory transaction.
  function apply(changes) {
    for (const { pk, sk, expect, data, checkOnly } of writes(changes)) {
      const row = select.get(pk, sk);
      const version = row?.data == null ? null : row.version;
      if (version !== expect) return false;
      // Tombstones fence stale writers across a later recreation.
      if (!checkOnly && (data !== null || expect !== null)) put.run(pk, sk, data);
    }
    return true;
  }
  return {
    async get(pk, sk) { return readRow(select.get(partition(pk), sortKey(sk))); },
    async list(pk, options) {
      const { prefix, limit, after } = listOptions(options);
      return page(list.all(partition(pk), prefix, after ?? '', prefix, prefix, limit + 1), limit);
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
  return writes(changes).map(change => dynamoWrite(tableName, change));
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

// Delivery indexes are append-mostly. Retain tombstones for version fencing, but
// remember their contiguous consumed prefix. The metadata item never has data,
// so it stays invisible to readers (including earlier deployments).
const queueMarker = '!consumed';
function deliveryIndex(pk) {
  return /^V2#(?:QUEUE#[0-9a-f]|mail-inbox#.+|mail-outbox|mail-attempts)$/.test(pk);
}

function enqueueGuards(tableName, rows, rewind=false) {
  const first = new Map();
  for (const {pk,sk,expect,data} of rows) {
    if (!deliveryIndex(pk)) continue;
    if (sk===queueMarker) throw new TypeError('Reserved delivery index key.');
    if (expect===null && data!==null && (!first.has(pk) || sk<first.get(pk))) first.set(pk,sk);
  }
  // New work and a change to the producer generation commit together. A delayed
  // insert behind the cursor retries once, clearing the cursor in that same write.
  return Array.from(first,([pk,sk])=>({Update:{
    TableName:tableName, Key:{pk,sk:queueMarker},
    UpdateExpression:'SET #generation = if_not_exists(#generation,:zero) + :one'+(rewind?' REMOVE #floor':''),
    ExpressionAttributeNames:{'#floor':'consumedThrough','#generation':'producerGeneration'},
    ExpressionAttributeValues:{':zero':0,':one':1,...(!rewind && {':key':sk})},
    ...(!rewind && {ConditionExpression:'attribute_not_exists(#floor) OR #floor < :key'}),
  }}));
}

export function makeDynamoRecords({ tableName, client, conditions = [] }) {
  if (!tableName) throw new TypeError('Expected a DynamoDB table name.');
  const guards = transactionGuards(tableName, conditions);
  const raw = client ? null : new DynamoDBClient({});
  const ddb = client ?? DynamoDBDocumentClient.from(raw);
  async function advanceFloor(key, generation, floor) {
    const marker = {Update:{
      TableName:tableName,Key:key,
      ConditionExpression:'(attribute_not_exists(#floor) OR #floor < :floor) AND '+
        (generation===undefined ? 'attribute_not_exists(#generation)' : '#generation = :generation'),
      UpdateExpression:'SET #floor = :floor',
      ExpressionAttributeNames:{'#floor':'consumedThrough','#generation':'producerGeneration'},
      ExpressionAttributeValues:{':floor':floor,...(generation!==undefined && {':generation':generation})},
    }};
    // Losing this race just leaves the next reader some more history to skip.
    await commit([marker]);
  }

  async function commit(batch, rows=[]) {
    const markers=enqueueGuards(tableName,rows);
    if (batch.length+markers.length+guards.length>100) throw new RangeError('Invalid indexed transaction size.');
    for(let attempt=0;attempt<2;attempt++) {
      try {
        const indexes=attempt ? enqueueGuards(tableName,rows,true) : markers;
        await ddb.send(new TransactWriteCommand({ TransactItems: [...batch, ...indexes, ...guards] }));
        return true;
      } catch (error) {
        if (error.name === 'TransactionConflictException') return false;
        if (error.name !== 'TransactionCanceledException') throw error;
        const reasons = error.CancellationReasons ?? [];
        if (reasons.slice(batch.length+markers.length).some(r => r.Code === 'ConditionalCheckFailed')) {
          throw Object.assign(new Error('The foundation write is no longer authorized.'), { status: 403, code: 'FOUNDATION_GUARD_DENIED' });
        }
        if (!attempt && reasons.slice(batch.length,batch.length+markers.length).some(r=>r.Code==='ConditionalCheckFailed') &&
            reasons.slice(0,batch.length).every(r=>r.Code==='None')) continue;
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
      // DynamoDB rejects a cursor outside its key condition. Apply the public exclusive cursor
      // before constructing the request so arbitrary after values also work like SQLite.
      if (prefix && after && !after.startsWith(prefix) && Buffer.compare(Buffer.from(after), Buffer.from(prefix)) > 0) return { items: [] };
      const seek = deliveryIndex(physical) && !after && (!prefix || (prefix==='P#' && pk.startsWith('QUEUE#')));
      const markerKey = {pk:physical,sk:queueMarker};
      const marker = seek && (await ddb.send(new GetCommand({TableName:tableName,Key:markerKey,ConsistentRead:true}))).Item;
      const cursor = marker?.consumedThrough ?? after;
      let start = cursor && cursor.startsWith(prefix) ? { pk: physical, sk: cursor } : undefined;
      const rows = [];
      let consumed, checkpoints = 0;
      do {
        const result = await ddb.send(new QueryCommand({ TableName: tableName, ConsistentRead: true,
          KeyConditionExpression: 'pk = :pk' + (prefix ? ' AND begins_with(sk,:prefix)' : ''),
          ...(!seek && {FilterExpression: 'attribute_exists(#data)', ExpressionAttributeNames: { '#data': 'data' }}),
          ExpressionAttributeValues: { ':pk': physical, ...(prefix && { ':prefix': prefix }) },
          ExclusiveStartKey: start, Limit: Math.min(1000,Math.max(seek ? 100 : 1,limit + 1 - rows.length)) }));
        for(const row of result.Items ?? []) {
          if (row.data!=null) rows.push(row);
          else if (seek && !rows.length && row.deleted===true) consumed=row.sk;
        }
        start = result.LastEvaluatedKey;
        // A cold deployment may inherit years of tombstones. Persist progress
        // while walking them so a bounded invocation can resume on its next poll.
        if (start && consumed && !rows.length && ++checkpoints % 4===0) {
          await advanceFloor(markerKey,marker?.producerGeneration,consumed);
          consumed=undefined;
        }
      } while (start && rows.length <= limit);
      if (consumed) await advanceFloor(markerKey,marker?.producerGeneration,consumed);
      return page(rows, limit);
    },
    async transact(changes) {
      const rows=writes(changes,guards.length);
      return commit(rows.map(change => dynamoWrite(tableName, change)),rows);
    },
    close() { raw?.destroy(); },
  };
}
