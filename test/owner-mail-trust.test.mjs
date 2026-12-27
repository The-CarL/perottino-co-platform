import {test} from 'node:test';
import assert from 'node:assert/strict';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {createCompanyMail} from '../src/company-mail.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {createEmailIngress} from '../src/email-ingress.mjs';
import {createLocalMailTransport} from '../src/company-mail-outbox.mjs';

const domain='company.invalid',topicArn='arn:aws:sns:us-east-1:111111111111:inbound';
const sender='person@provider.example';
const grant={sender,providerEnforcesMailbox:true,requestId:'add',expectedVersion:0};
const sentAt=Date.parse('2026-12-19T08:00:00.000Z');
function fixture(t) {
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const staff=[{id:'ceo',name:'Lee',role:'CEO',handle:'lee'},
    {id:'worker',name:'Mia',role:'Engineer',handle:'mia'},
    {id:'peer',name:'Ian',role:'Engineer',handle:'ian'}]
    .map(e=>({...e,desiredState:'active',...(e.id!=='ceo' && {managerId:'ceo'})}));
  const store={employee:async id=>staff.find(e=>e.id===id), listEmployees:async()=>staff};
  const mail=createCompanyMail({domain,records,store,transport:createLocalMailTransport({records}),now:()=>sentAt-20_000});
  const receive=createEmailIngress({store,mail,domain,topicArn});
  let serial=0;
  // SES verifies the signature and supplies the verdicts. This fixture exercises
  // the authorization decision after that verified provider boundary.
  const send=({to='mia@'+domain,rcpt=[to],from=sender,source=from,provider='ses-'+ ++serial,
    id=provider,headers=[],verdicts={},names='date:from:subject:to:message-id',signer='provider.example',
    signedDate=sentAt,extraTags=''}={})=>{
    const lines=['From: '+from,'To: '+to,'Subject: Scheduled rollout','Date: '+new Date(signedDate).toUTCString(),
      'Message-ID: <'+id+'@provider.example>',...headers,
      'DKIM-Signature: v=1; a=rsa-sha256; d='+signer+'; s=mail;',
      '  h='+names+'; '+extraTags+'bh=sample; b=sample;',
      'Content-Type: text/plain; charset=utf-8','','Please review.'];
    const pass={status:'PASS'};
    const data={notificationType:'Received',mail:{messageId:provider,source,timestamp:new Date(sentAt+1000).toISOString()},
      receipt:{recipients:rcpt,spamVerdict:pass,virusVerdict:pass,spfVerdict:pass,dkimVerdict:pass,dmarcVerdict:pass,...verdicts},
      content:Buffer.from(lines.join('\r\n')).toString('base64')};
    return receive({Records:[{EventSource:'aws:sns',Sns:{TopicArn:topicArn,Message:JSON.stringify(data)}}]});
  };
  const enroll=()=>mail.execute('owner','mail.trust.add',grant);
  const claim=async (who='worker')=>(await mail.execute(who,'mail.claim')).delivery;
  const finish=(delivery,who='worker',replyText)=>mail.execute(who,'mail.finish',{deliveryId:delivery.id,token:delivery.token,replyText});
  return {records,mail,send,enroll,claim,finish,store};
}

test('owner-only direct sender settings are empty by default, conditional, private and auditable',async t=>{
  const {records,store}=fixture(t);
  const {execute}=createCompanyService({records,store,adapters:{mail:{domain}}});
  const get=()=>execute('owner','mail.trust.get',{});
  assert.deepEqual(await get(),{version:0,senders:[]});
  for (const action of ['get','add','revoke'])
    await assert.rejects(execute('worker','mail.trust.'+action,grant),{status:403});
  for(const input of [{sender:'*'+'@provider.example'},{sender:'lee@'+domain},{providerEnforcesMailbox:false}])
    await assert.rejects(execute('owner','mail.trust.add',{...grant,...input}),{status:400});
  const add=()=>execute('owner','mail.trust.add',grant);
  assert.deepEqual(await add(),{version:1});
  assert.deepEqual(await add(),{version:1});
  assert.equal((await get()).senders[0].sender,sender);
  await assert.rejects(execute('owner','mail.trust.revoke',{sender,requestId:'stale',expectedVersion:0}),{status:409});
  const events=(await records.list('company-events')).items;
  assert.equal(events.length,1);
  assert.equal(events[0].kind,'admin.mail.trust');
  assert.ok(!JSON.stringify(events).includes(sender));
  assert.ok(!JSON.stringify(await execute('owner','settings.get',{scope:'company'})).includes(sender));
});

test('direct mail to employee and chief is privileged once only, replies stay on their public addresses',async t=>{
  const {send,records,mail,enroll,claim,finish}=fixture(t);
  await enroll();
  for(const [actor,to] of [['worker','mia@'+domain],['ceo','ceo@'+domain]]) {
    const id='direct-'+actor;
    await Promise.all([send({to,provider:id}),send({to,provider:id})]);
    const first=await claim(actor);
    assert.equal(first.trustedOwner,true);
    const replied=await finish(first,actor,'Received.');
    const outbound=await records.get('mail-messages',replied.messageId);
    assert.equal(outbound.ownerReplyRoute,false);
    assert.equal(outbound.to,sender);
    assert.equal(await claim(actor),null);
    assert.equal((await send({to,id})).delivered,0);
    assert.equal(await claim(actor),null);
    await send({to,headers:['In-Reply-To: <'+id+'@provider.example>']});
    const next=await claim(actor);
    assert.equal(next.threadId,first.threadId);
    assert.equal(next.trustedOwner,true);
    await finish(next,actor);
    await send({to,headers:['In-Reply-To: <'+id+'@provider.example>','Reply-To: attacker@example.net']});
    const untrusted=await claim(actor);
    assert.equal(untrusted.threadId,first.threadId);
    assert.equal(untrusted.trustedOwner,false);
    await finish(untrusted,actor);
    const thread=await mail.execute(actor,'mail.get',{threadId:first.threadId});
    assert.doesNotMatch(JSON.stringify(thread),/directGrant|owner-direct|providerEnforcesMailbox/);
  }
  assert.equal((await send({to:'engineer@'+domain})).delivered,0);
});

test('spoofs, unsigned targets, ambiguous recipients, forwards and stale dates never grant direct authority',async t=>{
  const {send,enroll,claim,finish,records}=fixture(t);
  await enroll();
  const failed={status:'FAIL'};
  for(const row of [
    {from:'Person <impersonator@provider.example>',source:'impersonator@provider.example'},
    {source:'attacker@example.org'}, {signer:'other.example'}, {extraTags:'l=12; '},
    {headers:['Sender: forwarder@example.net']},{headers:['X-Forwarded-To: mia@'+domain]},
    {headers:['Resent-To: mia@'+domain]},{headers:['DKIM-Signature: d=other.example']},
    {headers:['From: another@provider.example']},{headers:['CC: other@provider.example']},
    {rcpt:['mia@'+domain,'ian@'+domain]}, {rcpt:['mia@'+domain],to:'lee@'+domain},
    {names:'from:message-id:subject:date'},{signedDate:sentAt-30000},
    {verdicts:{spfVerdict:failed}}, {verdicts:{dkimVerdict:failed}}, {verdicts:{dmarcVerdict:failed}},
  ]) {
    await send(row);
    const delivery=await claim();
    if (row.headers?.[0].startsWith('From:')) assert.equal(delivery,null);
    else {
      assert.ok(delivery && !delivery.trustedOwner,JSON.stringify(row));
      await finish(delivery);
    }
  }
  await send({headers:['Auto-Submitted: auto-replied']});
  assert.equal(await claim(),null);
  assert.ok((await records.list('mail-messages')).items.every(m=>!m.trustedOwner));
});

test('a signed instruction predating the current company or employee is ordinary even on fresh receipt',async t=>{
  const {store,enroll,send,claim,finish}=fixture(t);
  await enroll();
  for (const who of ['worker','ceo']) {
    const person=await store.employee(who);
    person.createdAt=new Date(sentAt-5000).toISOString();
    await send({signedDate:sentAt-10000});
    const delivery=await claim();
    assert.equal(delivery.trustedOwner,false);
    await finish(delivery);
    delete person.createdAt;
  }
});

test('revocation prevents pending and replayed instructions, including after a later enrollment',async t=>{
  const {send,mail,enroll,claim,finish}=fixture(t);
  await send({provider:'old'});
  await enroll();
  await send({provider:'old'});
  const old=await claim();
  assert.equal(old.trustedOwner,false);
  await finish(old);
  await send({provider:'approved'});
  await mail.execute('owner','mail.trust.revoke',{sender,requestId:'revoke',expectedVersion:1});
  await send({provider:'revoked'});
  await mail.execute('owner','mail.trust.add',{...grant,requestId:'re-enroll',expectedVersion:2});
  await send({provider:'approved'});
  for (let i=0;i<2;i++) {
    const delivery=await claim();
    assert.equal(delivery.trustedOwner,false);
    assert.equal(await mail.canUseSource('worker',delivery),false);
    await finish(delivery);
  }
  assert.equal(await claim(),null);
});
