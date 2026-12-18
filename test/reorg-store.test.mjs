import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createCloudStore } from '../src/cloud-store.mjs';
import { makeDynamoRecords, makeSqliteRecords } from '../src/foundation-records.mjs';
import { createStore } from '../src/store.mjs';

const endpoint = process.env.PEROTTINO_DDB_TEST_ENDPOINT;
if (endpoint && !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/?$/.test(endpoint)) throw Error('Local DynamoDB endpoint required.');

async function cloud(t) {
  const raw = new DynamoDBClient({endpoint,region:'us-east-1',credentials:{accessKeyId:'test',secretAccessKey:'test'}});
  const client = DynamoDBDocumentClient.from(raw), tableName = 'reorg-'+randomUUID();
  await raw.send(new CreateTableCommand({TableName:tableName,BillingMode:'PAY_PER_REQUEST',
    AttributeDefinitions:['pk','sk'].map(AttributeName=>({AttributeName,AttributeType:'S'})),
    KeySchema:[{AttributeName:'pk',KeyType:'HASH'},{AttributeName:'sk',KeyType:'RANGE'}]}));
  t.after(async () => { await raw.send(new DeleteTableCommand({TableName:tableName})); raw.destroy(); });
  const store = createCloudStore({tableName,client});
  const binding = {agentId:'ceo',generation:1,taskArn:'arn:test:chief'};
  await store.ensureCEO();
  assert.equal(await store.bindEmployeeTask(binding),true);
  return {store,client,tableName,binding,records:makeDynamoRecords({tableName,client}),
    hire:role=>store.hireEmployee({callerId:'owner',role,requestId:role,name:role,handle:role}),
    state:(agentId,desiredState)=>store.setEmployeeState({callerId:'owner',agentId,desiredState,requestId:randomUUID()})};
}

function local(t) {
  const dir = mkdtempSync(join(tmpdir(),'reorg-'));
  const store = createStore(dir), records = makeSqliteRecords({filename:join(dir,'company.sqlite')});
  t.after(() => { records.close(); store.close(); rmSync(dir,{recursive:true,force:true}); });
  return {store,records,binding:{id:'ceo',generation:1},
    hire:role=>store.hireCompanyEmployee('owner',1,{role,requestId:role}),
    state:(agentId,state)=>store.setEmployeeState({agentId,operation:{fired:'fire',paused:'pause',active:'resume'}[state],requestId:randomUUID()})};
}

const add = sk => ({pk:'reorg',sk,expect:null,value:{state:sk}});
const move = (employeeId,toManagerId) => ({employeeId,fromManagerId:'ceo',toManagerId});
for (const setup of [local,cloud]) {
  test(setup.name+' reorg atomically moves reports with their announcement and preserves workers', {skip:setup===cloud && !endpoint}, async t=>{
    const {store,records,binding,hire,state,client,tableName} = await setup(t);
    const {id:lead} = await hire('lead'), {id:first} = await hire('first'), {id:second} = await hire('second');
    if (client) {
      await store.bindEmployeeTask({agentId:first,generation:1,taskArn:'arn:test:first'});
      await client.send(new PutCommand({TableName:tableName,Item:{pk:'V2#QUEUE#1',sk:'!consumed',consumedThrough:'P#9999'}}));
    }
    const before = await store.employee(first);
    const {version,people:guards} = await store.reorgSnapshot();
    const proposal = {version,guards,binding,companyGate:false,moves:[],changes:[add('proposed')]};
    assert.equal(await store.commitReorg({...proposal,binding:{...binding,generation:3}}),false);
    assert.equal(await store.commitReorg(proposal),true);
    assert.equal((await store.reorgSnapshot()).version,version);
    const apply = {...proposal,moves:[move(first,lead),move(second,lead)],changes:[
      add('applied'),{pk:'QUEUE#1',sk:'P#1',expect:null,value:{recipient:lead}}]};
    // Even the first record must roll back if a later record loses its race.
    assert.equal(await store.commitReorg({...apply,changes:[...apply.changes,add('proposed')]}),false);
    assert.equal(await records.get('reorg','applied'),null);
    assert.equal(await records.get('QUEUE#1','P#1'),null);
    assert.deepEqual(await store.employee(first),before);
    await state(second,'paused');
    assert.equal(await store.commitReorg(apply),false);
    assert.equal(await store.commitReorg({...apply,guards:(await store.reorgSnapshot()).people}),true);
    assert.deepEqual(await store.employee(first),{...before,managerId:lead});
    assert.equal((await store.employee(second)).desiredState,'paused');
    assert.equal((await store.employee(second)).managerId,lead);
    assert.equal((await records.list('QUEUE#1',{prefix:'P#'})).items[0].recipient,lead);
    assert.equal((await store.reorgSnapshot()).version,version+1);
    assert.equal(await store.commitReorg({...proposal,guards:[],changes:[add('obsolete')]}),false);
    assert.equal(await records.get('reorg','obsolete'),null);
    await state(lead,'fired');
    assert.deepEqual((await store.reorgSnapshot()).people.map(row=>row.id),['ceo']);
    assert.equal((await store.employee(first)).desiredState,'fired');
    assert.equal((await store.employee(second)).desiredState,'fired');
  });
}

test('DynamoDB reorg fences company epoch, superseded workers, stale firing rights and split retirement', {skip:!endpoint}, async t=>{
  const {store,client,tableName,binding,hire} = await cloud(t);
  const {id:lead} = await hire('lead'), {id:report} = await hire('engineer');
  const {version,people:guards} = await store.reorgSnapshot();
  const apply = {version,guards,binding,companyGate:true,companyVersion:2,moves:[move(report,lead)],changes:[add('moved')]};
  await client.send(new PutCommand({TableName:tableName,Item:{pk:'COMPANY#GATE',sk:'STATE',running:true,version:2}}));
  assert.equal(await store.commitReorg({...apply,companyVersion:1}),false);
  assert.equal(await store.commitReorg({...apply,binding:{...binding,taskArn:'arn:test:old'}}),false);
  // Transfer after the former manager read the target, before it read the roster.
  let transferred = false;
  const stale = createCloudStore({tableName,client:{async send(command) {
    const result = await client.send(command);
    if (!transferred && command.input.Key?.sk === 'AGENT#'+report) {
      assert.equal(await store.commitReorg(apply),true);
      transferred = true;
    }
    return result;
  }}});
  await assert.rejects(stale.setEmployeeState({callerId:'ceo',agentId:report,desiredState:'fired',
    requestId:'stale-fire',binding,companyGate:false}),{status:403});
  assert.equal(transferred,true);
  assert.equal((await store.employee(report)).desiredState,'active');
  const latest = await store.reorgSnapshot();
  await client.send(new UpdateCommand({TableName:tableName,Key:{pk:'FACTORY#ROSTER',sk:'COUNT'},
    UpdateExpression:'SET pendingFire=:pending',ExpressionAttributeValues:{':pending':{root:lead,ids:[lead]}}}));
  assert.equal(await store.commitReorg({...apply,version:latest.version,guards:latest.people,moves:[],changes:[add('blocked')]}),false);
  await assert.rejects(store.reorgSnapshot(),{status:409});
});
