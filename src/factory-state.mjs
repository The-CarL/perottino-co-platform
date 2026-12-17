import { eventRows } from './company-events.mjs';
import { dynamoRecordWrites } from './foundation-records.mjs';
import { successorRegistration } from './employee-store.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

// Only the factory roles can read this partition. Launch capabilities never enter DIRECTORY,
// inboxes, public employee responses, or an employee's workspace.
const key = sk => ({ pk: 'FACTORY#CONTROL', sk });
const contended = error => error.name === 'ConditionalCheckFailedException';

export function createFactoryState({ tableName = process.env.PEROTTINO_STATE_TABLE, client } = {}) {
  if (!tableName) throw new Error('Missing factory state table');
  const db = client ?? DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const get = async sk => (await db.send(new GetCommand({ TableName: tableName, Key: key(sk), ConsistentRead: true }))).Item;
  async function page(prefix, cursor) {
    return db.send(new QueryCommand({ TableName: tableName, ConsistentRead: true, Limit: 50,
      KeyConditionExpression: 'pk=:pk AND begins_with(sk,:prefix)', ExpressionAttributeValues: { ':pk':'FACTORY#CONTROL', ':prefix':prefix },
      ...(cursor && { ExclusiveStartKey:key(cursor) }) }));
  }
  const pulseCheck = (id, pulse) => ({ConditionCheck:{TableName:tableName, Key:{pk:'AGENT#'+id,sk:'PULSE'},
    ...(pulse ? {ConditionExpression:'#at=:at AND generation=:g AND taskArn=:arn',ExpressionAttributeNames:{'#at':'at'},
      ExpressionAttributeValues:{':at':pulse.at,':g':pulse.generation,':arn':pulse.taskArn}}
      : {ConditionExpression:'attribute_not_exists(pk)'})}});
  const replaceRun = (id,lease,run) => ({Update:{TableName:tableName,Key:key('RUN#'+id),ConditionExpression:'lockOwner=:owner',
    UpdateExpression:'SET #r=:run',ExpressionAttributeNames:{'#r':'run'},ExpressionAttributeValues:{':owner':lease,':run':run}}});
  async function fence(items) {
    try {
      await db.send(new TransactWriteCommand({TransactItems:items}));
      return true;
    } catch (error) {
      if (error.name === 'TransactionCanceledException' &&
          error.CancellationReasons?.some(reason => reason.Code === 'ConditionalCheckFailed')) return false;
      throw error;
    }
  }
  const gate = company => ({ Put: { TableName: tableName, Item: { pk: 'COMPANY#GATE', sk: 'STATE',
    running: company.enabled && !company.suspended, epoch: company.epoch, version: company.version } } });
  return {
    company: () => get('COMPANY'),
    async configure({ stackId, requestId, enabled, deployment, employeeLimit, create, bootstrapCeo }) {
      for (let i = 0; i < 4; i++) {
        if (await get('CF#' + requestId)) return get('COMPANY');
        const old = await get('COMPANY');
        if (old && old.stackId !== stackId) {
          if (!enabled) return null; // A failed create cannot delete someone else's company.
          throw new Error('A different stack owns this company');
        }
        if (!create && enabled && !old?.enabled) throw new Error('Cannot update a disabled company');
        if (create && old && !old.enabled) throw new Error('Company shutdown is already committed');
        const company = { ...key('COMPANY'), stackId, version: (old?.version ?? 0) + 1, enabled, suspended: old?.suspended ?? false,
          epoch: (old?.epoch ?? 1) + Number(Boolean(old && old.enabled !== enabled)) };
        // Issued only for the installation's first Create. A later lifecycle update
        // owns its own configuration and cannot replay an abandoned recruitment.
        if (!old && create && bootstrapCeo && !await get('WORKFORCE_RETIRED')) company.bootstrapRequestId = requestId;
        if (deployment ?? old?.deployment) company.deployment = deployment ?? old.deployment;
        if (employeeLimit ?? old?.employeeLimit) company.employeeLimit = employeeLimit ?? old.employeeLimit;
        if (old?.cursor) company.cursor = old.cursor;
        try {
          await db.send(new TransactWriteCommand({ TransactItems: [
            { Put: { TableName: tableName, Item: company, ConditionExpression: old ? '#v=:v' : 'attribute_not_exists(pk)',
              ...(old && { ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': old.version } }) } },
            { Put: { TableName: tableName, Item: { ...key('CF#' + requestId), stackId },
              ConditionExpression: 'attribute_not_exists(pk)' } },
            gate(company),
          ] }));
          return company;
        } catch (error) {
          if (error.name !== 'TransactionCanceledException') throw error;
        }
      }
      throw new Error('Concurrent company configuration change');
    },
    async commissionCeo(requestId) {
      const conflict = code => { throw Object.assign(new Error(code),{status:409,code}); };
      const receiptKey=key('OWNER#'+requestId);
      const retirementKey=key('WORKFORCE_RETIRED'), chiefKey=key('CHIEF_EXECUTIVE');
      for(let attempt=0;attempt<8;attempt++) {
        const receipt=await get(receiptKey.sk);
        if(receipt) {
          if(receipt.operation!=='commission-ceo') conflict('OWNER_REQUEST_CONFLICT');
          const [chief,retirement]=await Promise.all([get(chiefKey.sk),get(retirementKey.sk)]);
          if(chief?.employeeId!==receipt.employeeId || retirement?.planDigest!==receipt.retirementDigest ||
              retirement.commissionedEmployeeId!==receipt.employeeId) conflict('COMMISSION_RETIRED');
          return receipt.employeeId;
        }
        const [company,retired,chief,directory,workers]=await Promise.all([
          this.company(),get(retirementKey.sk),get(chiefKey.sk),
          db.send(new QueryCommand({TableName:tableName,ConsistentRead:true,Limit:1,Select:'COUNT',
            KeyConditionExpression:'pk=:p AND begins_with(sk,:prefix)',ExpressionAttributeValues:{':p':'DIRECTORY',':prefix':'AGENT#'}})),
          this.runPage(),
        ]);
        if(!company?.enabled || !company.suspended || !retired || retired.stackId!==company.stackId ||
            !/^[a-f0-9]{64}$/.test(retired.planDigest) || retired.commissionedEmployeeId ||
            directory.Count!==0 || workers.ids.length!==0) {
          if(await get(receiptKey.sk)) continue;
          conflict('SUCCESSION_REQUIRES_EMPTY_RETIREMENT');
        }
        const id='e-'+createHash('sha256').update(JSON.stringify(['chief',company.stackId,retired.planDigest,requestId])).digest('hex').slice(0,24);
        const at=new Date().toISOString();
        const next={...company,suspended:false,version:company.version+1,epoch:company.epoch+1};
        delete next.bootstrapRequestId;
        delete next.cursor;
        const lineage={employeeId:id,retirementDigest:retired.planDigest,requestId};
        try {
          await db.send(new TransactWriteCommand({TransactItems:[
            {Put:{TableName:tableName,Item:next,ConditionExpression:'#v=:v AND suspended=:yes AND #enabled=:yes',
              ExpressionAttributeNames:{'#v':'version','#enabled':'enabled'},ExpressionAttributeValues:{':v':company.version,':yes':true}}},
            gate(next),
            {Update:{TableName:tableName,Key:retirementKey,ConditionExpression:'stackId=:stack AND planDigest=:digest AND attribute_not_exists(commissionedEmployeeId)',
              UpdateExpression:'SET commissionedEmployeeId=:id, commissionedRequestId=:req',
              ExpressionAttributeValues:{':stack':company.stackId,':digest':retired.planDigest,':id':id,':req':requestId}}},
            {Put:{TableName:tableName,Item:{...chiefKey,...lineage},ConditionExpression:chief?'employeeId=:old':'attribute_not_exists(pk)',
              ...(chief && {ExpressionAttributeValues:{':old':chief.employeeId}})}},
            {Put:{TableName:tableName,Item:{...receiptKey,...lineage,operation:'commission-ceo',at},ConditionExpression:'attribute_not_exists(pk)'}},
            ...successorRegistration(tableName,id,at),
            ...dynamoRecordWrites(tableName,eventRows('employee.commissioned',{actor:'owner',employeeId:id},id)),
          ]}));
          return id;
        } catch(error) {
          if(error.name!=='TransactionCanceledException' && error.name!=='TransactionConflictException') throw error;
          if(error.CancellationReasons?.some(reason=>!['None','ConditionalCheckFailed','TransactionConflict'].includes(reason.Code)))throw error;
        }
      }
      conflict('SUCCESSION_CONFLICT');
    },
    async suspend(requestId, suspended, expectedVersion) {
      const receipt = key('OWNER#' + requestId);
      for (let i = 0; i < 4; i++) {
        const previous = await get(receipt.sk);
        if (previous) {
          if (previous.suspended !== suspended) throw Object.assign(new Error('Request conflict'), { status: 409 });
          return this.company();
        }
        const company = await this.company();
        if (!company?.enabled) throw Object.assign(new Error('No enabled company'), { status: 409 });
        if (expectedVersion !== undefined && expectedVersion !== company.version)
          throw Object.assign(new Error('Company state changed. Refresh before continuing.'), {status:409});
        const next = { ...company, suspended, version: company.version + 1, epoch: company.epoch + Number(company.suspended !== suspended) };
        try {
          await db.send(new TransactWriteCommand({ TransactItems: [
            { Update: { TableName: tableName, Key: key('COMPANY'), ConditionExpression: '#v=:old',
              UpdateExpression: 'SET suspended=:s, #v=:next, #e=:e'+(suspended?' REMOVE bootstrapRequestId':''), ExpressionAttributeNames: { '#v': 'version', '#e':'epoch' },
              ExpressionAttributeValues: { ':s': suspended, ':old': company.version, ':next': next.version, ':e':next.epoch } } },
            { Put: { TableName: tableName, Item: { ...receipt, suspended }, ConditionExpression: 'attribute_not_exists(pk)' } },
            gate(next),
          ] }));
          return this.company();
        } catch (error) { if (error.name !== 'TransactionCanceledException') throw error; }
      }
      throw new Error('Concurrent owner control change');
    },
    async advance(company, cursor) {
      try {
        await db.send(new UpdateCommand({ TableName: tableName, Key: key('COMPANY'), ConditionExpression: '#v=:v',
          UpdateExpression: cursor ? 'SET #c=:c' : 'REMOVE #c', ExpressionAttributeNames: { '#v': 'version', '#c': 'cursor' },
          ExpressionAttributeValues: { ':v': company.version, ...(cursor && { ':c': cursor }) } }));
      } catch (error) { if (!contended(error)) throw error; }
    },
    async run(id) { return (await get('RUN#' + id))?.run; },
    async runPage(cursor) {
      const rows = await page('RUN#',cursor);
      return { ids: (rows.Items ?? []).map(row => row.sk.slice(4)), cursor: rows.LastEvaluatedKey?.sk };
    },
    async loadStopPending() {
      const ids = new Set();
      for (const prefix of ['RUN#','LOST#']) {
        let cursor;
        do {
          const rows = await page(prefix,cursor);
          for (const {sk,run,pending,id} of rows.Items ?? []) {
            if (run?.arn || run?.capability) ids.add(sk.slice(4));
            if (pending) ids.add(id);
          }
          cursor = rows.LastEvaluatedKey?.sk;
        } while (cursor);
      }
      return ids;
    },
    async lostPage(cursor) {
      const rows = await page('LOST#',cursor);
      return { items:rows.Items ?? [], cursor:rows.LastEvaluatedKey?.sk };
    },
    async lost(arn,token) {
      return await get('LOST#'+arn) ?? (token ? get('LOST#'+token) : null);
    },
    async updateLost(row, next) {
      const guard = { TableName:tableName, ConditionExpression:'revisionId=:old', ExpressionAttributeValues:{':old':row.revisionId} };
      try {
        await db.send(next ? new PutCommand({...guard,Item:{...next,revisionId:randomUUID()}})
          : new DeleteCommand({...guard,Key:key(row.sk)}));
        return true;
      } catch (error) { if (contended(error)) return false; throw error; }
    },
    async lock(id, time) {
      const lease = randomUUID();
      try {
        const { Attributes } = await db.send(new UpdateCommand({ TableName: tableName, Key: key('RUN#' + id),
          ConditionExpression: 'attribute_not_exists(lockUntil) OR lockUntil <= :now',
          UpdateExpression: 'SET lockUntil=:end, lockOwner=:owner',
          ExpressionAttributeValues: { ':now': time, ':end': time + 90_000, ':owner': lease }, ReturnValues: 'ALL_NEW' }));
        return { lease, run: Attributes.run };
      } catch (error) { if (contended(error)) return null; throw error; }
    },
    async save(id, lease, run) {
      await db.send(new UpdateCommand({ TableName: tableName, Key: key('RUN#' + id), ConditionExpression: 'lockOwner=:owner',
        UpdateExpression: 'SET #r=:r', ExpressionAttributeNames: { '#r': 'run' },
        ExpressionAttributeValues: { ':owner': lease, ':r': run } }));
    },
    // Fence both new requests (private run capability) and in-flight writes
    // (directory binding) before stopping a stalled worker. A heartbeat that
    // races the sweep must win or be refused after this transaction.
    async fenceExpired(id, lease, run, pulse) {
      return fence([pulseCheck(id,pulse),
        {Update:{TableName:tableName,Key:{pk:'DIRECTORY',sk:'AGENT#'+id},
          ConditionExpression:'desiredState=:active AND generation=:g AND taskGeneration=:g AND taskArn=:arn',
          UpdateExpression:'SET runtimeStatus=:status REMOVE taskArn, taskGeneration, taskBoundAt',
          ExpressionAttributeValues:{':active':'active',':g':run.generation,':arn':run.arn,':status':'Replacing stalled employee task'}}},
        replaceRun(id,lease,run)]);
    },
    // A missing launch may still exist. Remember how to stop it, never its
    // capability. Remove only the observed binding, even across pause/resume.
    async fenceMissing(id, lease, run, profile, pulse, next, time) {
      const directory = {TableName:tableName,Key:{pk:'DIRECTORY',sk:'AGENT#'+id}};
      const match = {':g':profile?.generation,':state':profile?.desiredState};
      const guard = 'generation=:g AND desiredState=:state AND ';
      const binding = profile?.taskArn
        ? {Update:{...directory,ConditionExpression:guard+'taskGeneration=:tg AND taskArn=:arn',
          ExpressionAttributeValues:{...match,':tg':run.generation,':arn':run.arn},
          UpdateExpression:'REMOVE taskArn, taskGeneration, taskBoundAt'}}
        : {ConditionCheck:{...directory,...(profile
          ? {ConditionExpression:guard+'attribute_not_exists(taskArn)',ExpressionAttributeValues:match}
          : {ConditionExpression:'attribute_not_exists(pk)'})}};
      const {arn,token,generation} = run;
      return fence([pulseCheck(id,pulse),binding,replaceRun(id,lease,next),
        {Put:{TableName:tableName,Item:{...key('LOST#'+(arn ?? token)),id,generation,confirmedAt:time,
          revisionId:randomUUID(),...(arn && {arn}),...(token && {token})}}}]);
    },
    async recordLaunch(id, lease, run, company) {
      try {
        await db.send(new TransactWriteCommand({ TransactItems: [
          { ConditionCheck: { TableName:tableName, Key:key('COMPANY'), ConditionExpression:'#v=:v AND #e=:yes AND #s=:no',
            ExpressionAttributeNames:{ '#v':'version', '#e':'enabled', '#s':'suspended' },
            ExpressionAttributeValues:{ ':v':company.version, ':yes':true, ':no':false } } },
          { ConditionCheck: { TableName:tableName, Key:{pk:'DIRECTORY',sk:'AGENT#'+id},
            ConditionExpression:'desiredState=:active AND generation=:g AND '+
              (run.arn ? 'taskArn=:arn AND taskGeneration=:g' : 'attribute_not_exists(taskArn)'),
            ExpressionAttributeValues:{ ':active':'active', ':g':run.generation, ...(run.arn && {':arn':run.arn}) } } },
          { Update: { TableName:tableName, Key:key('RUN#'+id), ConditionExpression:'lockOwner=:owner',
            UpdateExpression:'SET #r=:r', ExpressionAttributeNames:{ '#r':'run' },
            ExpressionAttributeValues:{ ':owner':lease, ':r':run } } },
        ] }));
        return true;
      } catch (error) {
        if (error.name !== 'TransactionCanceledException') throw error;
        if (error.CancellationReasons?.some(reason => reason.Code === 'ConditionalCheckFailed')) return false;
        // Some DynamoDB clients omit cancellation reasons. Only treat a confirmed
        // lifecycle or lease change as a fence. Retry genuine storage errors.
        const [current, locked, profile] = await Promise.all([get('COMPANY'), get('RUN#'+id),
          db.send(new GetCommand({TableName:tableName,Key:{pk:'DIRECTORY',sk:'AGENT#'+id},ConsistentRead:true}))]);
        if (current?.version !== company.version || !current?.enabled || current.suspended || locked?.lockOwner !== lease ||
            profile.Item?.desiredState !== 'active' || profile.Item.generation !== run.generation) return false;
        throw error;
      }
    },
    async unlock(id, lease, empty) {
      try {
        if (empty) {
          await db.send(new DeleteCommand({ TableName:tableName, Key:key('RUN#' + id), ConditionExpression:'lockOwner=:owner AND (attribute_not_exists(#r) OR attribute_type(#r,:nullType))',
            ExpressionAttributeNames:{'#r':'run'}, ExpressionAttributeValues:{ ':owner':lease, ':nullType':'NULL' } }));
          return;
        }
        await db.send(new UpdateCommand({ TableName: tableName, Key: key('RUN#' + id), ConditionExpression: 'lockOwner=:owner',
          UpdateExpression: 'REMOVE lockUntil, lockOwner', ExpressionAttributeValues: { ':owner': lease } }));
      } catch (error) { if (!contended(error)) throw error; }
    },
  };
}
