import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createCloudStore } from '../src/cloud-store.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { dynamoRecordWrites, makeDynamoRecords, makeSqliteRecords } from '../src/foundation-records.mjs';
import { createStore } from '../src/store.mjs';

function local(t) {
  const dir = mkdtempSync(join(tmpdir(),'employee-communications-'));
  const store = createStore(dir);
  const records = makeSqliteRecords({filename:join(dir,'company.sqlite')});
  t.after(() => { records.close(); store.close(); rmSync(dir,{recursive:true,force:true}); });
  return {store,records,hire:(actor,input,permit)=>store.hireCompanyEmployee(actor,1,input,permit)};
}

async function lostResponse({store,records,hire}) {
  let created;
  const control = async (actor,op,input,permit) => {
    assert.equal(op,'employee.hire');
    assert.equal(input.assignment,undefined);
    assert.equal(created,undefined);
    created = await hire(actor,input,permit);
    throw new Error('Simulated lost hire response');
  };
  const {execute} = createCompanyService({records,store,control});
  const request = {role:'Designer',assignment:'Verify the live customer flow.',requestId:'designer'};
  await assert.rejects(execute('ceo','employee.hire',request),/Simulated lost hire response/);
  const id = created.id;
  assert.equal(created.managerId,'ceo');
  // The new employee can read the brief before the manager retries.
  const pending = await execute(id,'worker.peek',{channels:['dm']});
  assert.equal(pending.unread.dm,1);
  const {conversationId,messageId} = pending.messages[0];
  const post = (await execute(id,'messages.get',{conversationId,messageId})).message;
  assert.equal(post.text,request.assignment);
  assert.equal(post.senderId,'ceo');
  assert.deepEqual(post.responders,[id]);
  assert.equal((await execute('ceo','employee.hire',request)).employee.id,id);
  await assert.rejects(execute('ceo','employee.hire',{...request,assignment:'A different job.'}),{status:409});
  assert.equal((await execute('ceo','conversations.dm',{peerId:id})).conversation.id,conversationId);
  assert.deepEqual((await execute(id,'messages.list',{conversationId})).messages,[post]);
  assert.equal((await store.listEmployees()).length,2);
  const {delivery} = await execute(id,'deliveries.claim',{workerId:'new-hire'});
  assert.equal(delivery.messageId,messageId);
  await execute(id,'deliveries.ack',delivery);
  assert.equal((await execute('ceo','employee.hire',request)).employee.id,id);
  assert.equal((await execute(id,'deliveries.claim',{workerId:'again'})).delivery,null);
  const events = (await records.list('company-events')).items;
  assert.equal(events.filter(row=>row.kind==='message.posted').length,1);
  assert.ok(!JSON.stringify(events).includes(request.assignment));
}

test('a first assignment commits with its hire and survives lost responses without another wake',async t=>{
  const env = local(t);
  await lostResponse(env);
  const [report] = env.store.listEmployees().filter(row=>row.managerId==='ceo');
  assert.deepEqual(env.store.listGoals(report.id),[]);
});

test('a manager receives a report’s no-reply DM once and can finish silently', async t=>{
  const {store,records,hire} = local(t);
  const {execute} = createCompanyService({store,records,control:(actor,op,input,permit)=>({employee:hire(actor,input,permit)})});
  const {conversation} = await execute('owner','conversations.dm',{peerId:'ceo'});
  await execute('owner','messages.post',{conversationId:conversation.id,text:'Plan the menu.',requestId:'brief'});
  const turns=[];
  const run = (id,respond) => runCompanyPulse({
    actor:store.employee(id),execute:(op,input)=>execute(id,op,input),signal:t.signal,mode:'bedrock',
    nativeWorkspace:true,workspace:{path:join(tmpdir(),id),bindCompanyTools(){return async()=>{};}},
    decide:()=>assert.fail('Unexpected legacy decision'),
    employeeSession:{async run(ctx,signal,impl,{input,tool}) {
      turns.push(id);
      assert.ok(respond,'Unexpected inference during quiet time');
      await respond(JSON.parse(input).message,tool);
    }},
  });
  let report;
  assert.equal(await run('ceo',async (message,tool)=>{
    assert.equal(message.text,'Plan the menu.');
    const result = await tool('employee.hire',{role:'Cook',assignment:'Choose a lunch special.'});
    report=result.employee.id;
    await tool('pass');
  }),'worked');
  assert.equal(await run(report,async (message,tool)=>{
    assert.equal(message.text,'Choose a lunch special.');
    const commands=(await tool('help')).commands;
    assert.deepEqual(commands['employee.hire'],{role:'string',projectId:'?string',assignment:'string'});
    assert.equal(commands['employee.fire'],undefined);
    assert.deepEqual(commands['dm.send'],{peerId:'string',text:'string',replyTo:'?string'});
    for(const op of ['group.create','group.send']) assert.ok(!('informational' in commands[op]));
    assert.equal(commands['promotion.propose'],undefined);
    const staff=await tool('employee.hire',{role:'Counter service',assignment:'Prepare the lunch line.'});
    assert.equal(staff.employee.managerId,report);
    assert.ok((await tool('help')).commands['employee.fire']);
    const {hiringCapacity}=await tool('directory.list');
    assert.equal(hiringCapacity.directReports,1);
    assert.equal(hiringCapacity.remainingHires,97);
    const result=await tool('dm.send',{peerId:'ceo',text:'Lunch special is soup.',informational:true});
    assert.ok(result.messageId);
    await tool('pass');
  }),'worked');
  assert.equal(await run('ceo',async (message,tool)=>{
    assert.equal(message.text,'Lunch special is soup.');
    await tool('pass');
  }),'worked');
  assert.equal(await run('ceo'),'idle');
  assert.equal(await run(report),'idle');
  assert.deepEqual(turns,['ceo',report,'ceo']);
  const {conversation:dm}=await execute('ceo','conversations.dm',{peerId:report});
  const {messages}=await execute('ceo','messages.list',{conversationId:dm.id});
  assert.deepEqual(messages.map(x=>x.text),['Choose a lunch special.','Lunch special is soup.']);
  assert.equal(messages[1].informational,true);
});

test('pause racing onboarding rolls back the new employee, DM and delivery together',async t=>{
  const {store,records,hire} = local(t);
  const {execute} = createCompanyService({store,records,async control(actor,op,input,permit) {
    store.setEmployeeState({operation:'pause',agentId:actor,requestId:'stop-hiring'});
    return {employee:hire(actor,input,permit)};
  }});
  await assert.rejects(execute('ceo','employee.hire',{requestId:'race',role:'Baker',assignment:'Plan the menu.'}),
    {status:403});
  assert.equal(store.listEmployees().length,1);
  assert.deepEqual((await records.list('CONVERSATIONS')).items,[]);
  assert.ok(!(await records.list('company-events')).items.some(row=>row.kind==='message.posted'));
  for (const shard of '0123456789abcdef')
    assert.deepEqual((await records.list('QUEUE#'+shard,{prefix:'P#'})).items,[]);
});

test('any active hire can send a first assignment and unbriefed hires remain compatible',async t=>{
  const {store,records,hire} = local(t);
  const {execute} = createCompanyService({store,records,control:(actor,op,input,permit)=>({employee:hire(actor,input,permit)})});
  const args = {requestId:'first',role:'Shift manager',projectId:'cafe'};
  for (const assignment of ['  ',null,{},'x'.repeat(16_001)])
    await assert.rejects(execute('ceo','employee.hire',{...args,assignment}),{status:400});
  assert.equal(store.listEmployees().length,1);
  const {employee:manager} = await execute('ceo','employee.hire',args);
  assert.deepEqual((await execute(manager.id,'conversations.list')).conversations,[]);
  const order = {role:'Cook',projectId:'other',requestId:'chef',assignment:'Choose a menu.'};
  assert.equal(store.listEmployees().length,2);
  const {employee:cook} = await execute(manager.id,'employee.hire',order);
  const {message} = await execute(cook.id,'deliveries.claim',{workerId:'cook'});
  assert.equal(message.senderId,manager.id);
  assert.equal(message.text,order.assignment);
  assert.deepEqual((await execute('ceo','conversations.list')).conversations,[]);
  assert.equal((await execute(cook.id,'employee.hire',order)).employee.managerId,cook.id);
  assert.equal((await execute(manager.id,'employee.hire',{...order,requestId:'another'})).employee.managerId,manager.id);
});

test('QA evidence sent during an active turn and before sleep reaches each intended employee once',async t=>{
  const {store,records,hire} = local(t);
  const {execute} = createCompanyService({store,records,control:(actor,op,input,permit)=>({employee:hire(actor,input,permit)})});
  const enlist=async role=>(await execute('ceo','employee.hire',{role,requestId:role})).employee.id;
  const ops=await enlist('Operations'), qa=await enlist('QA');
  const run=(id,respond)=>runCompanyPulse({
    actor:store.employee(id),execute:(op,input)=>execute(id,op,input),signal:t.signal,mode:'bedrock',
    nativeWorkspace:true,workspace:{path:join(tmpdir(),id),bindCompanyTools(){return async()=>{};}},
    decide:()=>assert.fail('Unexpected legacy decision'),
    employeeSession:{async run(ctx,signal,impl,{input,tool}) {
      assert.ok(respond,'Unexpected inference');
      await respond(JSON.parse(input).message,tool);
    }},
  });
  const brief=async id=>{
    const {conversation}=await execute('owner','conversations.dm',{peerId:id});
    await execute('owner','messages.post',{conversationId:conversation.id,text:'Wait for the QA result.',requestId:'brief'});
  };
  const deliveries=new Map();
  async function sendResult(id) {
    const {conversation:{id:conversationId}}=await execute(qa,'conversations.dm',{peerId:id});
    const input={conversationId,text:'The release passed.',informational:true,responders:[],requestId:'result'};
    const {message}=await execute(qa,'messages.post',input);
    assert.deepEqual(message.responders,[id]);
    assert.deepEqual((await execute(qa,'messages.post',input)).message,message);
    deliveries.set(id,{conversationId,messageId:message.id});
  }
  await brief('ceo');
  await brief(ops);
  assert.equal(await run('ceo',async (_,tool)=>{
    await sendResult('ceo');
    const pending=await execute('ceo','worker.peek',{channels:['dm']});
    assert.ok(pending.messages.some(row=>row.messageId===deliveries.get('ceo').messageId));
    await tool('pass');
  }),'worked');
  assert.equal(await run(ops,async (_,tool)=>{
    await tool('pass');
    await sendResult(ops); // The SDK is finishing, the resident has not committed yet.
  }),'worked');
  for (const id of ['ceo',ops]) {
    const source=deliveries.get(id);
    const status=async ()=>(await execute('owner','messages.status',source)).deliveries[0];
    assert.equal((await status()).status,'queued');
    assert.equal(await run(id,async (message,tool)=>{
      assert.equal(message.id,source.messageId);
      assert.equal(message.senderId,qa);
      assert.equal(message.text,'The release passed.');
      assert.equal((await status()).status,'working');
      await tool('pass');
    }),'worked');
    const outcome=await status();
    assert.equal(outcome.status,'done');
    assert.equal(outcome.attempts,1);
    assert.ok(outcome.queuedAt<=outcome.claimedAt && outcome.claimedAt<=outcome.turnInputAt &&
      outcome.turnInputAt<=outcome.finishedAt);
    assert.equal((await execute(id,'messages.list',source)).messages.length,1);
    assert.equal(await run(id),'idle');
  }
  assert.equal(await run(qa),'idle');
});

test('worker can correct an unresolved group mention and notify a member without supplying target IDs',async t=>{
  const {store,records,hire}=local(t);
  const {execute}=createCompanyService({store,records,control:(actor,op,input,permit)=>({employee:hire(actor,input,permit)})});
  const {employee:{id,handle}}=await execute('ceo','employee.hire',{role:'Operations',requestId:'ops'});
  const {conversation}=await execute('owner','conversations.dm',{peerId:'ceo'});
  await execute('owner','messages.post',{conversationId:conversation.id,text:'Share the release.',requestId:'brief'});
  const state=await runCompanyPulse({
    actor:store.employee('ceo'),execute:(op,input)=>execute('ceo',op,input),signal:t.signal,mode:'bedrock',
    nativeWorkspace:true,workspace:{path:join(tmpdir(),'ceo'),bindCompanyTools(){return async()=>{};}},
    decide:()=>assert.fail('Unexpected legacy decision'),
    employeeSession:{async run(ctx,signal,impl,{tool}) {
      const bad=await tool('group.create',{title:'Release',members:[id],text:'@missing-person check this.'});
      assert.equal(bad.code,'GROUP_MENTION_UNRESOLVED');
      assert.deepEqual((await execute(id,'conversations.list')).conversations,[]);
      const {conversationId}=await tool('group.create',{title:'Release',members:[id],text:'Release notes'});
      const failure=await tool('group.send',{conversationId,text:'@missing-person review the notes.'});
      assert.equal(failure.code,'GROUP_MENTION_UNRESOLVED');
      assert.match(failure.error,/not sent/);
      assert.ok((await tool('group.send',{conversationId,text:'@'+handle+' review the notes.'})).messageId);
      await tool('pass');
    }},
  });
  assert.equal(state,'worked');
  const {message,history}=await execute(id,'deliveries.claim',{workerId:'operations'});
  assert.equal(message.text,'@'+handle+' review the notes.');
  assert.deepEqual(history.map(item=>item.text),['Release notes']);
});

test('untargeted groups stay quiet and addressed group updates deliver even without a reply request',async t=>{
  const {store,records,hire} = local(t);
  const {execute} = createCompanyService({store,records,control:(actor,op,input,permit)=>({employee:hire(actor,input,permit)})});
  const {employee:{id}} = await execute('ceo','employee.hire',{role:'Coordinator',requestId:'coordinator'});
  const {conversation:{id:conversationId}} = await execute('ceo','conversations.group',{members:[id,'owner'],title:'Launch',requestId:'team'});
  const input = {conversationId,text:'The release passed.',informational:true,requestId:'info'};
  const {message} = await execute('ceo','messages.post',input);
  assert.deepEqual(message.responders,[]);
  assert.deepEqual((await execute('ceo','messages.post',input)).message,message);
  assert.deepEqual((await execute(id,'messages.list',{conversationId})).messages,[message]);
  const shared = await execute('owner','communications.read',{channel:'chat',threadId:conversationId,messageId:message.id});
  assert.equal(shared.message.informational,true);
  assert.equal((await execute(id,'deliveries.claim',{workerId:'reader'})).delivery,null);
  assert.deepEqual((await execute(id,'worker.peek')).messages,[]);
  await assert.rejects(execute('ceo','messages.post',{...input,informational:'true'}),{status:400});
  await assert.rejects(execute('ceo','messages.post',{...input,informational:false}),{status:409});
  const {message:notice} = await execute('ceo','messages.post',{...input,requestId:'addressed',replyTo:message.id,responders:[id]});
  const {delivery} = await execute(id,'deliveries.claim',{workerId:'reader'});
  assert.equal(delivery.messageId,notice.id);
  await execute(id,'deliveries.ack',delivery);
});

test('DynamoDB inline delivery inserts atomically invalidate the touched shard cursor',()=>{
  const rows = dynamoRecordWrites('company',[{pk:'QUEUE#0',sk:'P#first',expect:null,value:{pendingFor:['employee']}}]);
  assert.equal(rows.length,2);
  const marker = rows[1].Update;
  assert.deepEqual(marker.Key,{pk:'V2#QUEUE#0',sk:'!consumed'});
  assert.match(marker.UpdateExpression,/#epoch.*REMOVE #floor, #read/);
});

const endpoint = process.env.PEROTTINO_DDB_TEST_ENDPOINT;
if (endpoint && !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/?$/.test(endpoint)) throw Error('Local DynamoDB endpoint required.');
test('DynamoDB hire delivers despite a concurrent reader that has passed the new message', {skip:!endpoint}, async()=>{
  const raw = new DynamoDBClient({endpoint,region:'us-east-1',credentials:{accessKeyId:'test',secretAccessKey:'test'}});
  const client = DynamoDBDocumentClient.from(raw), tableName='assignments-'+randomUUID();
  await raw.send(new CreateTableCommand({TableName:tableName,BillingMode:'PAY_PER_REQUEST',
    AttributeDefinitions:['pk','sk'].map(AttributeName=>({AttributeName,AttributeType:'S'})),
    KeySchema:[{AttributeName:'pk',KeyType:'HASH'},{AttributeName:'sk',KeyType:'RANGE'}]}));
  try {
    const store=createCloudStore({tableName,client}), records=makeDynamoRecords({tableName,client});
    const binding={agentId:'ceo',generation:1,taskArn:'arn:test:ceo'};
    await store.ensureCEO();
    assert.equal(await store.bindEmployeeTask(binding),true);
    const markers = Array.from('0123456789abcdef',shard=>({PutRequest:{Item:{
      pk:'V2#QUEUE#'+shard,sk:'!consumed',readThrough:'P#9999',consumedThrough:'P#9999',
    }}}));
    await client.send(new BatchWriteCommand({RequestItems:{[tableName]:markers}}));
    await lostResponse({store,records,hire:(actor,input,governancePermit)=>store.hireEmployee({
      callerId:actor,binding,companyGate:false,governancePermit,...input,name:'Employee',handle:'employee',generatedIdentity:true})});
  } finally {
    await raw.send(new DeleteTableCommand({TableName:tableName})); raw.destroy();
  }
});
