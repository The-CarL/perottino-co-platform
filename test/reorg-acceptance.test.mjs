import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createCloudStore } from '../src/cloud-store.mjs';
import { localBlobs } from '../src/company-files.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { makeDynamoRecords, makeSqliteRecords } from '../src/foundation-records.mjs';
import { createStore } from '../src/store.mjs';

const endpoint = process.env.PEROTTINO_DDB_TEST_ENDPOINT;
if (endpoint && !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/?$/.test(endpoint)) throw Error('Local DynamoDB endpoint required.');

async function database(t, dir, dynamo) {
  if (!dynamo) {
    const store = createStore(dir);
    const records = makeSqliteRecords({filename:join(dir,'company.sqlite')});
    t.after(() => { records.close(); store.close(); });
    return {store,records};
  }
  const raw = new DynamoDBClient({endpoint,region:'us-east-1',credentials:{accessKeyId:'test',secretAccessKey:'test'}});
  const client = DynamoDBDocumentClient.from(raw), tableName = 'reorg-'+randomUUID();
  await raw.send(new CreateTableCommand({TableName:tableName,BillingMode:'PAY_PER_REQUEST',
    AttributeDefinitions:['pk','sk'].map(AttributeName=>({AttributeName,AttributeType:'S'})),
    KeySchema:[{AttributeName:'pk',KeyType:'HASH'},{AttributeName:'sk',KeyType:'RANGE'}]}));
  t.after(async () => {
    try { await raw.send(new DeleteTableCommand({TableName:tableName})); } finally { raw.destroy(); }
  });
  const store = createCloudStore({tableName,client});
  await store.ensureCEO();
  return {store,records:makeDynamoRecords({tableName,client})};
}

// Run the actual directory, messaging, governance and reorganization commands with
// a separate worker binding per employee. No ECS, email or inference calls.
async function company(t,dynamo) {
  const dir = mkdtempSync(join(tmpdir(),'reorg-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const {store,records} = await database(t,dir,dynamo);
  const adapters = {blobs:localBlobs(join(dir,'files'))};
  const context = id => ({companyGate:false,binding:dynamo ?
    {agentId:id,generation:1,taskArn:'arn:test:'+id} : {id,generation:1}});
  async function bind(id) {
    if (dynamo) assert.equal(await store.bindEmployeeTask(context(id).binding),true);
  }
  await bind('ceo');
  async function control(actor,op,input,governancePermit) {
    const {role,agentId,requestId,expectedEmployeeIds} = input;
    const lifecycle = {callerId:actor,requestId,governancePermit};
    if (op === 'employee.hire') {
      const employee = dynamo ? await store.hireEmployee({...lifecycle,...context(actor),role,
        name:'Employee '+requestId,handle:'staff-'+requestId,generatedIdentity:true}) :
        store.hireCompanyEmployee(actor,1,input,governancePermit);
      await bind(employee.id);
      return {employee};
    }
    assert.equal(op,'employee.fire');
    const firing = {...lifecycle,agentId,expectedEmployeeIds};
    return {employee:dynamo ? await store.setEmployeeState({...firing,...context(actor),desiredState:'fired'}) :
      store.setEmployeeState({...firing,generation:1,operation:'fire'}).employee};
  }
  const run = (actor,op,input) => createCompanyService({store,records,adapters,control,
    reorgContext:actor === 'owner' ? {} : context(actor)}).execute(actor,op,input);
  const hire = async (manager,role,requestId,authority) => (await run(manager,'employee.hire',
    {role,requestId,projectId:'arcade',...authority})).employee.id;
  await run('owner','policy.set',{requestId:'policy',maxDirectReports:12,allowCeoPromotions:false,allowHiringDelegation:true});
  return {store,run,hire};
}

async function acknowledgeNotice(run,recipient,sender,proposalId) {
  const {message,delivery} = await run(recipient,'deliveries.claim',{workerId:'worker-'+recipient});
  assert.equal(message.senderId,sender);
  assert.equal(message.reorgId,proposalId);
  await run(recipient,'deliveries.ack',delivery);
}

async function reviewAndMove({store,run,hire}) {
  const director = await hire('ceo','Director','director',
    {hiringRoles:['Lead','Engineer','Designer'],maxDirectReports:10,delegationDepth:1});
  const authority = {hiringRoles:['Engineer'],maxDirectReports:5};
  const lead = await hire(director,'Lead','lead',authority);
  const engineer = await hire(lead,'Engineer','engineer');
  const designer = await hire(director,'Designer','designer');
  const recipient = await hire(director,'Lead','recipient',authority);
  const {conversation:{id:conversationId}} = await run(director,'conversations.dm',{peerId:lead});
  const {message} = await run(director,'messages.post',{conversationId,requestId:'context',text:'Ship on Friday.',informational:true});
  await run(lead,'memory.save',{conversationId,requestId:'remember',text:'Release date',sourceMessageId:message.id});
  const {message:question} = await run(lead,'messages.post',{conversationId,requestId:'question',text:'Which region?'});
  const {delivery} = await run(director,'deliveries.claim',{workerId:'manager'});
  assert.equal(delivery.messageId,question.id);
  await run(director,'deliveries.ack',delivery);
  await run(lead,'agenda.save',{requestId:'plan',expectedRevision:0,focus:'Launch',goals:[],tasks:[],
    nextWakeAt:null,decision:'Wait for direction.',reason:'Need a region.',eventDriven:true,
    waitingForDirection:{managerId:director,conversationId,messageId:question.id,askedAt:Date.parse(question.createdAt)}});
  const personalState = async () => ({
    memory:await run(lead,'memory.list',{conversationId}),soul:await run(lead,'soul.get'),
    grants:await run(lead,'governance.get'),agenda:(await run(lead,'agenda.get')).agenda,
  });
  const before = await personalState();
  const original = await store.employee(lead);
  const brief = {employeeIds:[lead,designer],newManagerId:recipient,reason:'Combine delivery and design.',requestId:'combine'};
  const {proposal} = await run(director,'reorg.propose',brief);
  const ref = {proposalId:proposal.id};
  assert.equal(proposal.proposerId,director);
  assert.equal(proposal.approverId,'ceo');
  assert.equal(proposal.status,'pending');
  assert.deepEqual(new Set(proposal.affectedEmployeeIds),new Set([lead,engineer,designer]));
  assert.deepEqual(new Set(proposal.moves),new Set(brief.employeeIds.map(employeeId =>
    ({employeeId,fromManagerId:director,toManagerId:recipient}))));
  assert.deepEqual((await run(director,'reorg.propose',brief)).proposal,proposal);
  await assert.rejects(run(director,'reorg.propose',{...brief,reason:'Different instruction.'}),{code:'REORG_CONFLICT'});
  assert.deepEqual((await run('ceo','reorg.list')).proposals,[proposal]);
  assert.deepEqual((await run('owner','reorg.get',ref)).proposal,proposal);
  assert.deepEqual((await run(recipient,'reorg.list')).proposals,[]);
  await assert.rejects(run(recipient,'reorg.get',ref),{status:403});
  const approval = {...ref,decision:'approve',requestId:'approval'};
  const apply = {...ref,requestId:'move'};
  await assert.rejects(run(director,'reorg.decide',approval),{status:403});
  await assert.rejects(run(director,'reorg.apply',apply),{status:409});
  await acknowledgeNotice(run,'ceo',director,proposal.id);
  const {proposal:approved} = await run('ceo','reorg.decide',approval);
  assert.equal(approved.status,'approved');
  assert.deepEqual((await run('ceo','reorg.decide',approval)).proposal,approved);
  await acknowledgeNotice(run,director,'ceo',proposal.id);
  await assert.rejects(run('ceo','reorg.apply',apply),{status:403});
  assert.deepEqual(await store.employee(lead),original);
  assert.equal((await store.employee(designer)).managerId,director);

  // The same apply arriving twice concurrently must still produce only one announcement.
  const [first,retry] = await Promise.all([run(director,'reorg.apply',apply),run(director,'reorg.apply',apply)]);
  assert.equal(first.proposal.status,'applied');
  assert.deepEqual(retry,first);
  assert.deepEqual(await store.employee(lead),{...original,managerId:recipient});
  assert.equal((await store.employee(designer)).managerId,recipient);
  assert.equal((await store.employee(engineer)).managerId,lead);
  const {agents} = await run(engineer,'directory.list');
  assert.equal(agents.find(person=>person.id===lead).managerId,recipient);
  assert.deepEqual(await personalState(),before);
  const {conversations} = await run(engineer,'conversations.list');
  assert.equal(conversations.length,1);
  assert.equal(conversations[0].type,'group');
  assert.equal(conversations[0].id,first.proposal.announcementConversationId);
  const {messages} = await run(engineer,'messages.list',{conversationId:conversations[0].id});
  assert.equal(messages.length,1);
  assert.equal(messages[0].reorgId,proposal.id);
  assert.equal(messages[0].id,first.proposal.announcementId);
  assert.equal(messages[0].informational,true);
  assert.deepEqual(messages[0].responders,[]);
  const {events} = await run('owner','admin.activity',{limit:100});
  const history = events.filter(event=>event.proposalId===proposal.id && event.kind.startsWith('reorg.'));
  assert.equal(history.length,3);
  assert.deepEqual(Object.fromEntries(history.map(event=>[event.kind,event.actor])),
    {'reorg.proposed':director,'reorg.approved':'ceo','reorg.applied':director});
  for (const id of ['ceo',director,lead,designer,recipient,engineer]) {
    assert.equal((await run(id,'deliveries.claim',{workerId:'idle-'+id})).delivery,null);
  }

  // The announcement is silent. The employee's own next pulse should route
  // an unanswered question once, without forwarding the other DM history.
  const pulse = () => run(lead,'worker.pulse',{workerId:'moved'});
  const {agenda} = await pulse();
  assert.equal(agenda.waitingForDirection.managerId,recipient);
  assert.equal(agenda.revision,before.agenda.revision);
  assert.deepEqual((await pulse()).agenda,agenda);
  const pending = await run(recipient,'deliveries.claim',{workerId:'receiver'});
  assert.equal(pending.message.id,agenda.waitingForDirection.messageId);
  assert.equal(pending.message.senderId,lead);
  assert.equal(pending.message.text,question.text);
  await run(recipient,'deliveries.ack',pending.delivery);
  assert.equal((await run(recipient,'deliveries.claim',{workerId:'receiver'})).delivery,null);

  const retire = {agentId:lead,expectedEmployeeIds:[lead,engineer],requestId:'retire'};
  await assert.rejects(run(director,'employee.fire',retire),{status:403});
  await run(recipient,'employee.fire',retire);
  for (const id of [lead,engineer]) assert.equal((await store.employee(id)).desiredState,'fired');
  assert.equal((await store.employee(designer)).desiredState,'active');
}

async function chiefAndOwner({store,run,hire}) {
  const lead = await hire('ceo','Lead','lead',{hiringRoles:['Engineer'],maxDirectReports:5});
  const engineer = await hire(lead,'Engineer','engineer');
  const recipient = await hire('ceo','Director','director');
  const brief = {employeeIds:[lead],newManagerId:recipient,reason:'Consolidate teams.',requestId:'first'};
  const {proposal:draft} = await run('ceo','reorg.propose',brief);
  assert.equal(draft.approverId,'owner');
  assert.equal(draft.status,'pending');
  const revise = {proposalId:draft.id,decision:'return',requestId:'return-draft'};
  await assert.rejects(run('owner','reorg.decide',revise),{status:400});
  const {proposal:returned} = await run('owner','reorg.decide',{...revise,note:'Explain the benefit.'});
  assert.equal(returned.status,'returned');
  await assert.rejects(run('ceo','reorg.apply',{proposalId:draft.id,requestId:'early'}),{status:409});
  const {proposal:revision} = await run('ceo','reorg.propose',{...brief,requestId:'revision',
    replacesId:draft.id,reason:'Put release decisions under one manager.'});
  assert.equal(revision.replacesId,draft.id);
  assert.notEqual(revision.id,draft.id);
  assert.equal((await run('ceo','reorg.get',{proposalId:draft.id})).proposal.supersededBy,revision.id);
  await assert.rejects(run('ceo','reorg.propose',{...brief,requestId:'duplicate',replacesId:draft.id}),{status:409});
  const ref = {proposalId:revision.id};
  await run('owner','reorg.decide',{...ref,decision:'approve',requestId:'approve'});
  assert.equal((await store.employee(lead)).managerId,'ceo');

  // The approval covered one engineer. A new hire under the lead changes
  // the team even though every reporting line in the original proposal matches.
  const another = await hire(lead,'Engineer','second');
  await assert.rejects(run('ceo','reorg.apply',{...ref,requestId:'late'}),{status:409});
  assert.equal((await run('owner','reorg.get',ref)).proposal.status,'stale');
  assert.equal((await store.employee(lead)).managerId,'ceo');
  assert.deepEqual((await run(engineer,'conversations.list')).conversations,[]);

  const {proposal:current} = await run('owner','reorg.propose',{...brief,requestId:'owner'});
  assert.equal(current.approverId,null);
  assert.equal(current.status,'approved');
  assert.deepEqual(new Set(current.affectedEmployeeIds),new Set([lead,engineer,another]));
  const {proposal:moved} = await run('owner','reorg.apply',{proposalId:current.id,requestId:'apply-owner'});
  assert.equal(moved.status,'applied');
  assert.equal((await store.employee(lead)).managerId,recipient);
  for (const id of [engineer,another]) assert.equal((await store.employee(id)).managerId,lead);
  // Receiving a team does not silently grant hiring powers.
  await assert.rejects(hire(recipient,'Engineer','extra'),{status:403});
}

async function transferOrHire({store,run,hire}) {
  const lead = await hire('ceo','Lead','lead',{hiringRoles:['Engineer'],maxDirectReports:1});
  const engineer = await hire('ceo','Engineer','engineer');
  const {proposal} = await run('owner','reorg.propose',{employeeIds:[engineer],newManagerId:lead,
    reason:'Seat an engineer on the team.',requestId:'transfer'});
  const results = await Promise.allSettled([
    run('owner','reorg.apply',{proposalId:proposal.id,requestId:'move'}),
    hire(lead,'Engineer','concurrent'),
  ]);
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(results.find(result=>result.status==='rejected').reason.status,409);
  const reports = (await store.listEmployees()).filter(employee=>employee.managerId===lead);
  assert.equal(reports.length,1);
  const moved = results[0].status==='fulfilled';
  assert.equal(reports[0].id,moved ? engineer : results[1].value);
  assert.equal((await run(engineer,'conversations.list')).conversations.length,moved ? 1 : 0);
}

test('proposal history paginates, retries reject changed intent and unrelated hires leave approval valid',async t => {
  const {store,run,hire}=await company(t,false);
  const designer=await hire('ceo','Designer','design');
  const lead=await hire('ceo','Art lead','art');
  const brief={employeeIds:[designer],newManagerId:lead,reason:'Keep design reviews together.',requestId:'art-team'};
  const {proposal:plan}=await run('ceo','reorg.propose',brief);
  await assert.rejects(run('ceo','reorg.propose',{...brief,reason:'Changed intent.'}),{code:'REORG_CONFLICT'});
  const vote={proposalId:plan.id,decision:'approve',requestId:'vote'};
  await run('owner','reorg.decide',vote);
  await assert.rejects(run('owner','reorg.decide',{...vote,decision:'decline',note:'No.'}),{code:'REORG_CONFLICT'});
  const writer=await hire('ceo','Writer','writing');
  const {proposal:separate}=await run('owner','reorg.propose',{...brief,employeeIds:[writer],requestId:'writing-team'});
  const first=await run('owner','reorg.list',{limit:1});
  assert.ok(first.next);
  const last=await run('owner','reorg.list',{limit:1,after:first.next});
  assert.equal(last.next,undefined);
  assert.deepEqual(new Set([...first.proposals,...last.proposals].map(p=>p.id)),new Set([plan.id,separate.id]));
  assert.deepEqual((await run('ceo','reorg.list')).proposals.map(p=>p.id),[plan.id]);
  await run('ceo','reorg.apply',{proposalId:plan.id,requestId:'execute'});
  assert.equal((await store.employee(designer)).managerId,lead);
  assert.equal((await store.employee(writer)).managerId,'ceo');
});

test('invalid reorganization proposals cannot change the directory or notify anyone',async t => {
  const {store,run,hire} = await company(t,false);
  const lead = await hire('ceo','Lead','lead',{hiringRoles:['Engineer'],maxDirectReports:5});
  const first = await hire(lead,'Engineer','first');
  const second = await hire(lead,'Engineer','second');
  const peer = await hire('ceo','Partner','partner');
  const before = await store.listEmployees();
  const propose = (actor,employeeIds,newManagerId,fields={}) => run(actor,'reorg.propose',
    {employeeIds,newManagerId,reason:'Combine teams.',requestId:randomUUID(),...fields});
  for (const [ids,manager] of [
    [[lead],first], [[first],lead], [[lead,first],peer], [[first,first],peer], [[],peer], [['ceo'],peer],
  ]) await assert.rejects(propose('owner',ids,manager),{status:400});
  await assert.rejects(propose(lead,[first],peer),{status:403});
  await assert.rejects(propose(lead,[peer],second),{status:403});
  await assert.rejects(propose(first,[second],peer),{status:403});
  await assert.rejects(propose(lead,[first],second,{approverId:peer}),{status:400});
  assert.deepEqual(await store.listEmployees(),before);
  assert.deepEqual((await run('owner','reorg.list')).proposals,[]);
  for (const {id} of before) assert.deepEqual((await run(id,'conversations.list')).conversations,[]);
});

test('a change in the proposer’s reporting line requires fresh approval by their new manager',async t => {
  const {store,run,hire} = await company(t,false);
  const lead = await hire('ceo','Lead','lead',{hiringRoles:['Engineer'],maxDirectReports:5});
  const first = await hire(lead,'Engineer','first');
  const second = await hire(lead,'Engineer','second');
  const peer = await hire('ceo','Partner','partner');
  const move = {employeeIds:[first],newManagerId:second,reason:'Align project ownership.',requestId:'team'};
  const {proposal:team} = await run(lead,'reorg.propose',move);
  assert.equal(team.approverId,'ceo');
  const approve = {proposalId:team.id,decision:'approve',requestId:'sign'};
  await run('ceo','reorg.decide',approve);
  const {proposal:transfer} = await run('owner','reorg.propose',
    {employeeIds:[lead],newManagerId:peer,reason:'Align departments.',requestId:'departments'});
  await run('owner','reorg.apply',{proposalId:transfer.id,requestId:'transfer'});
  await assert.rejects(run(lead,'reorg.apply',{proposalId:team.id,requestId:'execute'}),{status:409});
  assert.equal((await store.employee(first)).managerId,lead);
  const {proposal:replacement} = await run(lead,'reorg.propose',{...move,requestId:'fresh'});
  assert.equal(replacement.approverId,peer);
  const decision = {proposalId:replacement.id,decision:'decline',note:'Keep these peers independent.',requestId:'decline'};
  await assert.rejects(run('ceo','reorg.decide',decision),{status:403});
  assert.equal((await run(peer,'reorg.decide',decision)).proposal.status,'declined');
  await assert.rejects(run(lead,'reorg.apply',{proposalId:replacement.id,requestId:'apply-declined'}),{status:409});
  assert.equal((await store.employee(first)).managerId,lead);
});

for (const dynamo of [false,true]) {
  const backend = dynamo ? 'DynamoDB Local' : 'SQLite';
  test(backend+' reorganization moves complete teams once and transfers firing authority',
    {skip:dynamo&&!endpoint},async t => reviewAndMove(await company(t,dynamo)));
  test(backend+' CEO needs owner approval and changes to the affected subtree invalidate it',
    {skip:dynamo&&!endpoint},async t => chiefAndOwner(await company(t,dynamo)));
  test(backend+' a concurrent hire and transfer cannot both take the last place in a hiring grant',
    {skip:dynamo&&!endpoint},async t => transferOrHire(await company(t,dynamo)));
}
