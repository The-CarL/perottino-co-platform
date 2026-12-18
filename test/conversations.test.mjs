import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createConversations, retireChatDeliveries } from '../src/conversations.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

function fixture(t) {
  const records = makeSqliteRecords({ filename: ':memory:' });
  t.after(() => records.close());
  let clock = 1_800_000_000_000;
  const members = new Map(['ceo', 'ada', 'ben', 'lee', ...Array.from({ length: 100 }, (_, i) => 'seat-' + i)]
    .map(id => [id, { id, desiredState: 'active' }]));
  const transactions = [];
  const traced = { ...records, transact: async rows => {
    const result = await records.transact(rows);
    if (result) transactions.push(rows);
    return result;
  } };
  const company = createConversations({ records: traced, employee: async id => members.get(id), now: () => clock });
  return { run: company.execute, records, members, transactions, advance: ms => { clock += ms; } };
}

const fail = (promise, status) => assert.rejects(promise, error => error.status === status);
const dm = async (run, actor, peerId) => (await run(actor, 'conversations.dm', { peerId })).conversation;
const send = async (run, actor, conversationId, text, requestId, extra) =>
  (await run(actor, 'messages.post', { conversationId, text, requestId, ...extra })).message;
const read = async (run, actor, conversationId, extra) => (await run(actor, 'messages.list', { conversationId, ...extra })).messages;

test('owner can filter historical employee DMs and groups without joining or widening member access', async t => {
  const { run, members, records } = fixture(t);
  const direct = await dm(run, 'ada', 'ben');
  const group = (await run('ada', 'conversations.group', {members:['ben','lee'], title:'Quality review', requestId:'group'})).conversation;
  await dm(run, 'owner', 'ada');
  await dm(run, 'ceo', 'lee');
  members.delete('ada');
  const filter = {employeeId:'ada',employeeOnly:true,limit:1};
  let after;
  const found=[],pages=[];
  do {
    const page=await run('owner','admin.conversations',{...filter,...(after && {after})});
    found.push(...page.conversations.map(c=>c.id));
    pages.push(page);
    after=page.next;
  } while(after);
  assert.deepEqual(found.sort(), [direct.id, group.id].sort());
  assert.ok(pages.some(page=>page.conversations.length===0));
  await fail(run('ben','admin.conversations',filter),403);
  await fail(run('ben','conversations.list',filter),403);
  assert.equal((await run('owner','conversations.list')).conversations.some(c=>c.id===direct.id), false);
  const reads = (await records.list('company-events')).items.filter(x=>x.kind==='admin.conversations.read');
  assert.equal(reads.length,pages.length);
  assert.ok(reads.every(x=>x.actor==='owner' && x.employeeId==='ada'));
});

test('DM identity is symmetric and group visibility is restricted, including founder administrative reads', async t => {
  const { run, transactions } = fixture(t);
  const [first, second] = await Promise.all([dm(run, 'ada', 'ben'), dm(run, 'ben', 'ada')]);
  assert.equal(first.id, second.id);
  const message = await send(run, 'ada', first.id, 'Private review memo.', 'note');
  assert.deepEqual((await run('owner', 'conversations.list')).conversations, []);
  await fail(read(run, 'owner', first.id), 404);
  await fail(read(run, 'lee', first.id), 404);
  assert.deepEqual((await run('ben', 'conversations.get', {conversationId:first.id})).conversation, first);
  assert.deepEqual((await run('ada', 'messages.get', {conversationId:first.id,messageId:message.id})).message, message);
  await fail(run('owner', 'messages.get', {conversationId:first.id,messageId:message.id}),404);
  await fail(run('ceo', 'admin.messages', { conversationId: first.id }), 403);
  const before = transactions.length;
  assert.equal((await run('owner', 'admin.conversations')).conversations[0].id, first.id);
  assert.deepEqual((await run('owner', 'admin.messages', {conversationId:first.id})).messages, [message]);
  assert.equal(transactions.length, before + 2);
  assert.doesNotMatch(JSON.stringify(transactions.slice(-2)), /Private review memo/);
  await fail(send(run, 'ada', first.id, 'impersonation', 'imp', { senderId: 'owner' }), 400);
  await fail(run('ada', 'conversations.dm', {peerId:'missing'}), 404);
});

test('idempotent group sends preserve one sequence and order under concurrent writers and retries', async t => {
  const { run } = fixture(t);
  const group = { members:['ada','ben'], title:'Release', requestId:'create' };
  const { conversation } = await run('ceo', 'conversations.group', group);
  assert.deepEqual((await run('ceo', 'conversations.group', {...group,members:['ben','ada']})).conversation,conversation);
  await fail(run('ceo','conversations.group',{...group,title:'Other'}),409);
  const id = conversation.id;
  const duplicate = await Promise.all(Array.from({length:8},()=>send(run,'ada',id,'Reviewed','same')));
  assert.equal(new Set(duplicate.map(row=>row.id)).size,1);
  assert.deepEqual(duplicate[0].responders,[]);
  await fail(send(run,'ada',id,'Changed','same'),409);
  await Promise.all(Array.from({length:13},(_,i)=>send(run,'ben',id,'Checkpoint '+i,'step-'+i)));
  const rows=await read(run,'ada',id);
  assert.deepEqual(rows.map(row=>row.seq),Array.from({length:14},(_,i)=>i+1));
  const latest=await run('ada','messages.list',{conversationId:id,latest:true,limit:4});
  assert.deepEqual(latest.messages.map(r=>r.seq),[11,12,13,14]);
  const older=await run('ada','messages.list',{conversationId:id,beforeSeq:latest.previousBeforeSeq,limit:4});
  assert.deepEqual(older.messages.map(r=>r.seq),[7,8,9,10]);
  const page=await run('ada','messages.list',{conversationId:id,limit:2});
  assert.equal((await read(run,'ada',id,{after:page.next,limit:1}))[0].seq,3);
  const only=await dm(run,'ada','ben');
  await fail(send(run,'ada',only.id,'Wrong thread','bad',{replyTo:rows[0].id}),404);
});

test('group mentions resolve exact member handles, deduplicate explicit targets and freeze recipients on retry', async t=>{
  const {run,members}=fixture(t);
  for (const id of ['ada','ben','lee','ceo']) members.get(id).handle=id+'-team';
  const {conversation:{id}}=await run('owner','conversations.group',{
    members:['ada','ben','lee'],title:'Quality',requestId:'quality'});
  const context='Email test@ada-team.example, https://example.test/@lee-team, @scope/package and @lee-team.test';
  assert.deepEqual((await send(run,'owner',id,context,'context')).responders,[]);
  const text='@ADA-team, check with (@ben-team). Thanks @ada-team!';
  const post=(responders=['ben'])=>send(run,'owner',id,text,'check',{responders,informational:true});
  const message=await post();
  assert.deepEqual(message.responders,['ada','ben']);
  assert.equal((await run('lee','deliveries.claim',{workerId:'passive'})).delivery,null);
  for (const actor of message.responders) {
    const {delivery}=await run(actor,'deliveries.claim',{workerId:actor});
    assert.equal(delivery.messageId,message.id);
    await run(actor,'deliveries.ack',delivery);
  }
  members.get('ada').handle='old-handle';
  members.get('lee').handle='ada-team';
  assert.deepEqual(await post(),message);
  await fail(post(['lee']),409);
  for (const actor of ['ada','ben','lee'])
    assert.equal((await run(actor,'deliveries.claim',{workerId:actor})).delivery,null);
  assert.deepEqual((await send(run,'ben',id,'@owner @ben-team looks good.','owner')).responders,[]);
});

test('unknown, out-of-group, ambiguous and retired mentions reject the entire post with a useful error',async t=>{
  const {run,members}=fixture(t);
  members.get('ceo').handle='external';
  members.get('ada').handle='ops';
  members.get('ben').handle='ops';
  members.get('lee').handle='lee';
  const {conversation:{id}}=await run('owner','conversations.group',{
    members:['ada','ben','lee'],title:'Review',requestId:'review'});
  const post=handle=>send(run,'owner',id,'@'+handle+' check this.','review',{responders:['ben']});
  members.get('lee').desiredState='fired';
  for (const handle of ['op','ops','external','lee']) {
    await assert.rejects(post(handle),{status:400,code:'GROUP_MENTION_UNRESOLVED'});
  }
  assert.deepEqual(await read(run,'ben',id),[]);
  assert.equal((await run('ben','deliveries.claim',{workerId:'ben'})).delivery,null);
  members.get('ben').handle='engineer';
  assert.deepEqual((await post('ops')).responders,['ada','ben']);
});

test('retrying a pre-upgrade DM with no delivery preserves its original receipt and history',async t=>{
  const {run,records,transactions}=fixture(t);
  const {id:conversationId}=await dm(run,'ada','ben');
  const requestId='old-post', text='Earlier update.';
  const id='m-'+createHash('sha256').update(JSON.stringify(['post',conversationId,'ada',requestId])).digest('hex').slice(0,40);
  const pk='CONVERSATION#'+conversationId;
  const message={id,conversationId,seq:1,createdAt:new Date(0).toISOString(),senderId:'ada',text,responders:[],informational:true};
  const {pk:catalog,sk,version,...conversation}=await records.get('CONVERSATIONS','C#'+conversationId);
  assert.equal(await records.transact([
    {pk:catalog,sk,expect:version,value:{...conversation,lastSeq:1}},
    {pk,sk:'ID#'+id,expect:null,value:{seq:1}},
    {pk,sk:'S#0000000000000001',expect:null,value:message},
  ]),true);
  const before=transactions.length;
  assert.deepEqual(await send(run,'ada',conversationId,text,requestId,{informational:true,responders:[]}),message);
  assert.equal(transactions.length,before);
  await fail(send(run,'ada',conversationId,'Other',requestId,{informational:true}),409);
  assert.equal((await run('ben','deliveries.claim',{workerId:'ben'})).delivery,null);
  const update=await send(run,'ada',conversationId,text,'new-post',{informational:true,responders:[]});
  const {delivery}=await run('ben','deliveries.claim',{workerId:'ben'});
  assert.equal(delivery.messageId,update.id);
  const reply=await run('ben','deliveries.ack',{...delivery,reply:'Evidence received.'});
  assert.equal((await run('ada','deliveries.claim',{workerId:'ada'})).delivery.messageId,reply.message.id);
});

test('delivery resumes its staged work, fences expired workers, and atomically replies without waking another agent', async t => {
  const { run, advance } = fixture(t);
  const secret=await dm(run,'owner','ceo');
  const note=await send(run,'owner',secret.id,'Founder private note','private',{responders:[]});
  const {delivery}=await run('ceo','deliveries.claim',{workerId:'task-for-ceo'});
  assert.equal(delivery.messageId,note.id);
  await run('ceo','deliveries.ack',delivery);
  const {conversation}=await run('ceo','conversations.group',{title:'Quarterly review',members:['ada','ben'],requestId:'g'});
  const id=conversation.id;
  await send(run,'ben',id,'Starting group review','intro');
  const msg=await send(run,'ada',id,'Please check totals','check',{responders:['ceo'],traceparent:'forged-by-client'});
  const claimer=id=>run(id,'deliveries.claim',{workerId:'task-for-'+id,leaseMs:10});
  const initial=await claimer('ceo');
  assert.equal(initial.message.id,msg.id);
  assert.notEqual(initial.delivery.traceparent,'forged-by-client');
  assert.deepEqual(initial.history.map(row=>row.text),['Starting group review']);
  assert.equal((await claimer('ceo')).delivery,null);
  assert.equal((await claimer('ben')).delivery,null);
  const scope={conversationId:id,messageId:msg.id};
  const first={...scope,token:initial.delivery.token};
  assert.deepEqual(await run('ceo','deliveries.stage',{...first,plan:{receipt:'stable'}}),{plan:{receipt:'stable'}});
  assert.deepEqual(await run('ceo','deliveries.stage',{...first,plan:{receipt:'new'}}),{plan:{receipt:'stable'}});
  advance(11);
  const recovered=await claimer('ceo');
  assert.notEqual(recovered.delivery.token,initial.delivery.token);
  assert.deepEqual(recovered.delivery.plan,{receipt:'stable'});
  await fail(run('ceo','deliveries.ack',{...first,reply:'Discard stale completion'}),409);
  await fail(run('ben','deliveries.ack',first),404);
  const done={...scope,token:recovered.delivery.token,reply:'The totals match.'};
  const acks=await Promise.all([run('ceo','deliveries.ack',done),run('ceo','deliveries.ack',done)]);
  assert.deepEqual(acks[0],acks[1]);
  assert.equal(acks[0].message.replyTo,msg.id);
  assert.equal(acks[0].message.senderId,'ceo');
  assert.deepEqual(acks[0].message.responders,[]);
  assert.equal((await read(run,'ada',id)).length,3);
  assert.equal((await claimer('ada')).delivery,null);
  assert.deepEqual((await run('ada','messages.status',scope)).deliveries,[{recipientId:'ceo',attempts:2,status:'done'}]);
});

test('group fanout reaches a full company through one atomic post, with independent recipient claims', async t => {
  const { run, transactions } = fixture(t);
  const seats=Array.from({length:100},(_,i)=>'seat-'+i);
  const {conversation}=await run('owner','conversations.group',{title:'Company',members:seats,requestId:'all'});
  const msg=await send(run,'owner',conversation.id,'Check your assignments.','broadcast',{responders:seats});
  assert.ok(transactions.at(-1).length < 100);
  assert.equal(transactions.at(-1).filter(row=>row.value?.text===msg.text).length,1);
  const employees=seats.slice(0,16);
  const received=await Promise.all(employees.map(id=>run(id,'deliveries.claim',{workerId:'task'})));
  assert.ok(received.every(entry=>entry.message.id===msg.id));
  await Promise.all(employees.map((id,i)=>run(id,'deliveries.ack',{conversationId:conversation.id,messageId:msg.id,token:received[i].delivery.token})));
  const statuses=await run('owner','messages.status',{conversationId:conversation.id,messageId:msg.id});
  assert.equal(statuses.deliveries.filter(row=>row.status==='done').length,16);
  assert.equal(statuses.deliveries.filter(row=>row.status==='queued').length,84);
});

test('failed delivery unblocks following messages and never fabricates a response', async t => {
  const { run, members }=fixture(t);
  const {id}=await dm(run,'owner','ceo');
  const first=await send(run,'owner',id,'first','1');
  const next=await send(run,'owner',id,'next','2');
  for (let attempts=1;attempts<=3;attempts++) {
    const {delivery}=await run('ceo','deliveries.claim',{workerId:'task'});
    assert.equal(delivery.messageId,first.id);assert.equal(delivery.attempts,attempts);
    await run('ceo','deliveries.release',{...delivery});
  }
  const {deliveries}=await run('owner','messages.status',{conversationId:id,messageId:first.id});
  assert.deepEqual(deliveries,[{recipientId:'ceo',attempts:3,status:'failed',
    queuedAt:first.createdAt,claimedAt:first.createdAt,finishedAt:first.createdAt}]);
  assert.equal((await run('ceo','deliveries.claim',{workerId:'fresh'})).message.id,next.id);
  assert.equal((await read(run,'owner',id)).length,2);
  members.get('ceo').desiredState='paused';
  await fail(run('ceo','messages.list',{conversationId:id}),403);
});

test('receipt pages include only participant metadata, support old posts and do not create DMs',async t=>{
  const {run,transactions}=fixture(t);
  const before=transactions.length;
  await fail(run('ada','messages.receipts',{peerId:'ben'}),404);
  assert.equal(transactions.length,before);
  const {id}=await dm(run,'ada','ben');
  const posts=[];
  for(let i=0;i<14;i++)posts.push(await send(run,'ada',id,'private note '+i,'receipt-'+i,{responders:[]}));
  const latest=await run('ben','messages.receipts',{peerId:'ada',expectedText:'private note 13'});
  assert.equal(latest.receipts.length,12);
  assert.equal(latest.receipts.at(-1).textMatches,true);
  assert.equal(latest.receipts[0].textMatches,false);
  assert.deepEqual(Object.keys(latest.receipts[0]).sort(),['messageId','postedAt','senderId','textMatches']);
  const older=await run('ada','messages.receipts',{conversationId:id,beforeSeq:latest.previousBeforeSeq});
  assert.deepEqual(older.receipts.map(r=>r.messageId),posts.slice(0,2).map(m=>m.id));
  for(const actor of ['owner','ceo','lee'])await fail(run(actor,'messages.receipts',{conversationId:id,messageId:posts[0].id}),404);
  const group=(await run('ben','conversations.group',{members:['lee'],title:'New group',requestId:'receipt-group'})).conversation;
  await fail(run('ben','messages.receipts',{conversationId:group.id,messageId:posts[0].id}),404);
  await fail(run('ada','messages.receipts',{peerId:'ben',conversationId:id}),400);
});


test('retiring a recipient settles claimed and queued deliveries across pages without dropping a live group peer',async t=>{
  const {records,run,members}=fixture(t);
  const ownerRoster=[...members.keys()].filter(id=>id.startsWith('seat-'));
  const thread=(await run('owner','conversations.group',{members:ownerRoster,title:'Whole team',requestId:'forum'})).conversation;
  const posted=await send(run,'owner',thread.id,'Please check','post',{responders:ownerRoster});
  const peer=ownerRoster[0], retired=ownerRoster.slice(1);
  const leased=(await run(retired[0],'deliveries.claim',{workerId:'worker'})).delivery;
  const backlog=[];
  const direct=await dm(run,'owner',retired[0]);
  for(let i=0;i<65;i++)backlog.push(await send(run,'owner',direct.id,'Update '+i,'msg-'+i));
  for(const id of retired)members.get(id).desiredState='fired';
  let after,passes=0;
  do{
    ({next:after}=await retireChatDeliveries(records,retired,{after}));
    assert.ok(++passes<25);
  }while(after);
  assert.ok(passes>1);
  // A repeat is idempotent, including across empty shards. Each pass visits
  // at most four physical pages even when all 16 shards have already drained.
  let repeated=0;
  do {
    ({next:after}=await retireChatDeliveries(records,retired,{after}));
    assert.ok(++repeated<=4);
  } while (after);
  assert.equal(repeated,4);
  const {deliveries}=await run('owner','messages.status',{conversationId:thread.id,messageId:posted.id});
  assert.equal(deliveries.filter(r=>r.status==='retired').length,99);
  assert.equal(deliveries.find(r=>r.recipientId===retired[0]).attempts,1);
  assert.equal(deliveries.find(r=>r.recipientId===peer).status,'queued');
  assert.equal(leased.messageId,posted.id);
  const live=(await run(peer,'deliveries.claim',{workerId:'replacement'})).delivery;
  assert.equal(live.messageId,posted.id);
  await run(peer,'deliveries.ack',live);
  const {receipts}=await run('owner','messages.receipts',{conversationId:thread.id,messageId:posted.id});
  assert.equal(receipts[0].deliveries.find(r=>r.recipientId===peer).status,'done');
  assert.equal((await read(run,'owner',direct.id,{limit:100})).length,65);
  for(const row of backlog) {
    const {deliveries}=await run('owner','messages.status',{conversationId:direct.id,messageId:row.id});
    assert.equal(deliveries[0].status,'retired');
  }
});

test('owner conversation index tracks latest activity on posts and automatic replies',async t=>{
  const {run,advance}=fixture(t);
  const {id}=await dm(run,'owner','ceo');
  const q=await send(run,'owner',id,'Review this','q');
  const [first]=(await run('owner','conversations.list')).conversations;
  assert.equal(first.lastSeq,1);
  assert.equal(first.lastMessageAt,q.createdAt);
  assert.equal(first.lastSenderId,'owner');
  advance(3000);
  const {delivery}=await run('ceo','deliveries.claim',{workerId:'worker'});
  const {message}=await run('ceo','deliveries.ack',{...delivery,reply:'Ready'});
  const [second]=(await run('owner','conversations.list')).conversations;
  assert.equal(second.lastSeq,2);
  assert.equal(second.lastSenderId,'ceo');
  assert.equal(second.lastMessageAt,message.createdAt);
});

test('a recipient retired between the employment read and enqueue cannot acquire a stranded delivery',async t=>{
  const {records,members,run}=fixture(t);
  const {id}=await dm(run,'owner','ben');
  const raced=createConversations({records,employee:async id=>{
    const person=members.get(id);
    if (id==='ben' && person.desiredState==='active') {
      const before={...person};
      person.desiredState='fired';
      await retireChatDeliveries(records,['ben']);
      return before;
    }
    return person;
  }});
  await fail(send(raced.execute,'owner',id,'Should never enqueue','race'),404);
  assert.deepEqual(await read(run,'owner',id),[]);
});

test('retirement resumes empty pages and a partly retired shared row only after its writes commit',async t=>{
  const {records}=fixture(t);
  const pk='QUEUE#a', retired=[];
  for (let i=0;retired.length<42;i++) {
    const id='member-'+i;
    if (createHash('sha256').update(JSON.stringify([id])).digest('hex')[0]==='a') retired.push(id);
  }
  const key=n=>'P#'+String(n).padStart(6,'0');
  const schedule=(n,pendingFor)=>({pk,sk:key(n),expect:null,value:{pendingFor,conversationId:'thread',messageId:'mail-'+n}});
  for(let i=1;i<=800;i+=80) {
    const batch=Array.from({length:80},(_,j)=>schedule(i+j,['other']));
    assert.equal(await records.transact(batch),true);
    assert.equal(await records.transact(batch.map(c=>({...c,expect:1,value:null}))),true);
  }
  assert.equal(await records.transact([schedule(801,['other']),schedule(802,[...retired,'other'])]),true);
  let {next:after}=await retireChatDeliveries(records,retired);
  assert.deepEqual(after,{pk,sk:key(400)});
  ({next:after}=await retireChatDeliveries(records,retired,{after}));
  assert.deepEqual(after,{pk,sk:key(800)});
  const interrupted={...records,transact:async()=>{throw Error('interrupted');}};
  await assert.rejects(retireChatDeliveries(interrupted,retired,{after}),/interrupted/);
  assert.equal((await records.get(pk,key(802))).pendingFor.length,43);
  ({next:after}=await retireChatDeliveries(records,retired,{after}));
  assert.deepEqual(after,{pk,sk:key(801)});
  assert.deepEqual((await records.get(pk,key(802))).pendingFor,[...retired.slice(40),'other']);
  assert.deepEqual(await retireChatDeliveries(records,retired,{after}),{});
  assert.deepEqual((await records.get(pk,key(802))).pendingFor,['other']);
  for (const actor of retired) {
    const receipt=await records.get('INBOX#'+actor,'DELIVERY#mail-802');
    assert.equal(receipt.status,'retired');
    assert.equal(receipt.version,1);
  }
});
