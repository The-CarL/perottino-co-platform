import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { filePartBytes, maxMailAttachmentBytes } from '../src/file-limits.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { createCompanyMail, retireMailDeliveries } from '../src/company-mail.mjs';
import { createLocalMailTransport,dispatchCompanyMail,recordMailReceipt } from '../src/company-mail-outbox.mjs';
import { createSesMailTransport,createMailSender } from '../src/company-mail-ses.mjs';
import { createMailAttachments } from '../src/mail-attachments.mjs';
import { createCompanyFiles } from '../src/company-files.mjs';
import { createWork } from '../src/company-work.mjs';
import { deliverNextGoalNotice } from '../src/company-notifications.mjs';

const domain='office.example.org';
function fixture(t,options={}) {
  const records=makeSqliteRecords({filename:':memory:'});t.after(()=>records.close());
  const persons=[{id:'ceo',handle:'mara',name:'Mara',role:'CEO',desiredState:'active'},
    {id:'eng',handle:'kai',name:'Kai',role:'Engineer',managerId:'ceo',desiredState:'active'}];
  const store={employee:async id=>persons.find(p=>p.id===id),listEmployees:async()=>persons};
  let time=Date.now();const now=()=>time;
  const transport=options.capture?createLocalMailTransport({records}):undefined;
  const bytes=new Map();
  const files=createCompanyFiles({records,employee:store.employee,blobs:{
    put:async (key,body)=>bytes.set(key,body), get:async key=>bytes.get(key),
  }});
  const attachments=createMailAttachments(files);
  const mail=createCompanyMail({records,store,domain,transport,attachments,externalEnabled:true,now});
  const inbound=(more={})=>mail.receive({employeeId:'ceo',to:'ceo@'+domain,from:'customer@example.net',subject:'Preview',text:'First question.',
    rfcMessageId:'<a@example.net>',providerId:'receipt-1',...more});
  return {records,store,persons,files,attachments,now,mail,inbound,advance:ms=>{time+=ms;},
    dispatch:transport=>dispatchCompanyMail({records,store,domain,now,transport,attachments})};
}
test('same external thread survives ingress replay and provider-ID routing; bystanders cannot read or splice it',async t=>{
  const {mail,records,inbound}=fixture(t,{capture:true});
  const a=await inbound();assert.deepEqual(await inbound(),a);
  const d=(await mail.execute('ceo','mail.claim',{})).delivery;
  assert.equal(d.external,true);assert.equal(d.trustedOwner,false);
  const sent=await mail.execute('ceo','mail.finish',{deliveryId:d.id,token:d.token,replyText:'Here is your preview.'});
  assert.equal((await mail.execute('ceo','mail.finish',{deliveryId:d.id,token:d.token,replyText:'retry'})).ok,true);
  const outbound=await records.get('mail-messages',sent.messageId);
  assert.equal(outbound.from,'ceo@'+domain);assert.equal(outbound.to,'customer@example.net');assert.equal(outbound.status,'sent');
  assert.equal(outbound.inReplyTo,'<a@example.net>');
  const headers=await records.get('mail-capture',outbound.providerId);assert.deepEqual(headers.references,['<a@example.net>']);
  const reference='<'+outbound.providerId+'@email.amazonses.com>';
  const follow=await inbound({providerId:'receipt-2',rfcMessageId:'<b@example.net>',references:[reference],text:'New change.'});
  assert.equal(follow.threadId,a.threadId);
  assert.equal((await mail.execute('owner','mail.get',{threadId:a.threadId})).messages.length,3);
  const history=await mail.execute('ceo','mail.get',{threadId:a.threadId,throughMessageId:sent.messageId,limit:1});
  assert.deepEqual(history.messages.map(m=>m.id),[sent.messageId]);
  assert.equal(history.next,undefined);
  const stranger=await inbound({from:'else@example.net',providerId:'else',references:[reference]});
  assert.notEqual(stranger.threadId,a.threadId);
  await assert.rejects(mail.execute('eng','mail.get',{threadId:a.threadId}),{status:404});
  await assert.rejects(mail.execute('ceo','mail.reply',{threadId:a.threadId,messageId:a.messageId,to:'else@example.net',text:'x',requestId:'forge'}),{status:400});
});
test('owner can inspect a retained employee mailbox and page past external threads to internal correspondence', async t=>{
  const {mail,records,persons,advance}=fixture(t);
  const sent=await mail.execute('eng','mail.send',{to:'ceo@'+domain,subject:'Internal review',text:'Please check this.',requestId:'inside'});
  advance(1);
  await mail.execute('eng','mail.send',{to:'contact@example.net',subject:'Outside',text:'External update',requestId:'outside'});
  persons.splice(persons.findIndex(e=>e.id==='eng'),1);
  const query={employeeId:'eng',internalOnly:true,limit:1};
  const first=await mail.execute('owner','mail.list',query);
  assert.deepEqual(first.threads,[]);
  const next=await mail.execute('owner','mail.list',{...query,after:first.next});
  assert.deepEqual(next.threads.map(t=>t.id),[sent.threadId]);
  const result=await mail.execute('owner','mail.get',{threadId:sent.threadId});
  assert.deepEqual(result.messages.map(m=>[m.from,m.to,m.text]),[['kai@'+domain,'ceo@'+domain,'Please check this.']]);
  await assert.rejects(mail.execute('ceo','mail.list',query),{status:403});
  await assert.rejects(mail.execute('other','mail.get',{threadId:sent.threadId}),{status:404});
  await assert.rejects(mail.execute('owner','mail.list',{employeeId:'unknown'}),{status:404});
  const reads=(await records.list('company-events')).items.filter(e=>e.kind.startsWith('admin.mail.'));
  assert.ok(reads.some(e=>e.kind==='admin.mail.folders.read' && e.employeeId==='eng' && e.actor==='owner'));
  assert.ok(reads.some(e=>e.kind==='admin.mail.thread.read' && e.threadId===sent.threadId && e.actor==='owner'));
});

test('handles and role aliases work for internal mail, public sender cannot be forged and staff auto-replies stop at the originating inbox',async t=>{
  const {mail,records}=fixture(t);
  const msg={to:'engineer@'+domain,subject:'Work',text:'Please review.',requestId:'start'};
  const a=await mail.execute('ceo','mail.send',msg);
  assert.deepEqual(await mail.execute('ceo','mail.send',msg),a);
  await assert.rejects(mail.execute('ceo','mail.send',{...msg,text:'different'}),{status:409});
  await assert.rejects(mail.execute('eng','mail.send',{...msg,employeeId:'ceo'}),{status:403});
  const d=(await mail.execute('eng','mail.claim',{})).delivery;
  assert.equal(d.senderId,'ceo'); assert.equal(d.external,false);
  await mail.execute('eng','mail.finish',{deliveryId:d.id,token:d.token,replyText:'Reviewed.'});
  assert.equal((await mail.execute('ceo','mail.claim',{})).delivery,null);
  const page=await mail.execute('owner','mail.get',{threadId:a.threadId,limit:1});
  assert.equal(page.messages[0].text,'Please review.');
  const next=await mail.execute('owner','mail.get',{threadId:a.threadId,after:page.next});
  assert.equal(next.messages[0].text,'Reviewed.');
  assert.equal((await mail.execute('eng','mail.list',{})).threads.length,1);
  const logged=(await records.list('company-events')).items.filter(e=>e.kind==='mail.received');
  assert.equal(logged.length,2);
  assert.ok(logged.some(e=>e.threadId===a.threadId&&e.messageId===a.messageId&&e.actor==='ceo'&&e.employeeId==='eng'&&e.status==='delivered'));
});
test('uncertain send is not transmitted again; tagged provider events reconcile it without downgrading delivery',async t=>{
  const {mail,dispatch,records,advance,now}=fixture(t);
  const m=await mail.execute('ceo','mail.send',{to:'customer@example.net',subject:'Hello',text:'Hi',requestId:'id'});
  let sends=0;
  const transport={async send(){sends++;throw Error('timeout after request');}};
  await dispatch(transport);advance(900000);await dispatch(transport);
  assert.equal(sends,1);assert.equal((await records.get('mail-messages',m.messageId)).status,'uncertain');
  const handler=createMailSender({records,domain,topicArn:'trusted',configurationSet:'configured'});
  const event=kind=>({Records:[{EventSource:'aws:sns',Sns:{TopicArn:'trusted',Message:JSON.stringify({eventType:kind,mail:{
    messageId:'provider-id',source:'mara@'+domain,destination:['customer@example.net'],tags:{'ses:configuration-set':['configured'],'company-mail-id':[m.messageId]}}})}}]});
  await handler(event('Delivery'));await handler(event('Send'));await handler(event('Delivery'));
  assert.equal((await records.get('mail-messages',m.messageId)).status,'delivered');
  const events=(await records.list('company-events')).items.filter(e=>e.kind==='mail.status');
  assert.deepEqual(events.map(e=>e.status).sort(),['delivered','uncertain']);
  assert.equal(await recordMailReceipt({records,id:m.messageId,provider:'forged',status:'bounced',from:'mara@'+domain,to:'wrong@example.org',at:now()}),false);
});
test('a rejected send records an actionable provider code without publishing addresses or error text',async t=>{
  const {mail,dispatch,records}=fixture(t);
  const {threadId,messageId}=await mail.execute('ceo','mail.send',{to:'customer@example.net',subject:'Test',text:'A reply.',requestId:'rejected'});
  const requestId='7994375a-43bf-4ba3-9309-3c4d0876fa4d';
  let sends=0;
  const transport={async send(){sends++;throw Object.assign(new Error('Email address is not verified: private@example.net'),{
    name:'MessageRejected',$metadata:{requestId}});}};
  await dispatch(transport);
  await dispatch(transport);
  assert.equal(sends,1);
  const {messages:[message]}=await mail.execute('owner','mail.get',{threadId});
  assert.equal(message.id,messageId);
  assert.equal(message.status,'failed');
  assert.deepEqual(message.deliveryError,{code:'MessageRejected',cause:'unverifiedIdentity',requestId});
  const event=(await records.list('company-events')).items.find(e=>e.kind==='mail.status');
  assert.equal(event.reasonCode,'unverifiedIdentity');
  assert.doesNotMatch(JSON.stringify([event,message.deliveryError]),/private@example.net/);
});

test('explicit throttling permits safe bounded retry; fired employees cannot dispatch queued mail',async t=>{
  const {mail,dispatch,store,persons,advance,records}=fixture(t);
  const msg=await mail.execute('ceo','mail.send',{to:'customer@example.net',subject:'Hello',text:'Hi',requestId:'one'});
  let calls=0;const transport={async send(){if(++calls===1)throw Object.assign(Error(),{name:'TooManyRequestsException'});return{providerId:'ok'};}};
  await dispatch(transport);await dispatch(transport);assert.equal(calls,1);advance(61000);await dispatch(transport);
  assert.equal(calls,2);assert.equal((await records.get('mail-messages',msg.messageId)).status,'sent');
  const next=await mail.execute('ceo','mail.send',{to:'customer@example.net',subject:'bye',text:'Bye',requestId:'two'});
  persons[0].desiredState='fired';await dispatch(transport);
  assert.equal(calls,2);assert.equal((await records.get('mail-messages',next.messageId)).status,'failed');
});

test('IAM failures identify the operation and resource class without retaining recipient details',async t=>{
  const {mail,dispatch}=fixture(t);
  const {threadId}=await mail.execute('ceo','mail.send',{to:'customer@example.net',subject:'Test',text:'A reply.',requestId:'denied'});
  await dispatch({async send(){throw Object.assign(new Error('Not authorized to perform ses:SendEmail on resource: '+
    'arn:aws:ses:us-east-1:111111111111:identity/customer@example.net because no identity-based policy allows the action'),
    {name:'AccessDeniedException'});}});
  const {messages:[message]}=await mail.execute('owner','mail.get',{threadId});
  assert.deepEqual(message.deliveryError,{code:'AccessDeniedException',cause:'permissionDenied',target:'recipientIdentity',
    policy:'identityPolicy',operation:'ses:SendEmail'});
});
test('trusted owner source allows bounded goal handoff to original email; unsigned source cannot attach and private goals do not send',async t=>{
  const {mail,records,store,inbound}=fixture(t,{capture:true});
  const source=await inbound(),trust=await inbound({providerId:'auth',rfcMessageId:'<owner@example.net>',trustedOwner:true});
  const work=createWork({records,employee:store.employee,canUseMailSource:mail.canUseSource});
  const content={accountableId:'ceo',outcome:'ship',successCriteria:'reviewed'};
  await assert.rejects(work.execute('ceo','goal.create',{...content,requestId:'deny',sourceMail:{threadId:source.threadId,messageId:source.messageId}}),{status:404});
  const sourceMail={threadId:trust.threadId,messageId:trust.messageId};
  const {goal}=await work.execute('ceo','goal.create',{...content,requestId:'allow',sourceMail});
  assert.equal(goal.sourceMail,undefined);
  const {task}=await work.execute('ceo','task.create',{goalId:goal.id,assigneeId:'eng',title:'Deploy preview',acceptance:'URL responds',requestId:'build'});
  const {claimToken}=await work.execute('eng','task.claim',{taskId:task.id,requestId:'claim'});
  await work.execute('eng','task.submit',{taskId:task.id,claimToken,evidence:['Internal raw notes'],requestId:'test'});
  const close={goalId:goal.id,requestId:'close',requesterReply:'The reviewed preview is ready at https://preview.example.org.'};
  await assert.rejects(work.execute('ceo','goal.close',close),{status:409});
  await work.execute('ceo','task.review',{taskId:task.id,decision:'accept',note:'Verified',requestId:'review'});
  await work.execute('ceo','goal.close',close);
  await work.execute('ceo','goal.close',close);
  await deliverNextGoalNotice({actor:'ceo',records,mail});
  const thread=await mail.execute('owner','mail.get',{threadId:trust.threadId});
  assert.doesNotMatch(thread.messages.at(-1).text,/Internal raw notes/);
  assert.match(thread.messages.at(-1).text,/https:\/\/preview.example.org/);
  assert.equal(thread.messages.at(-1).to,'customer@example.net');assert.equal(thread.messages.at(-1).status,'sent');
  assert.equal(await deliverNextGoalNotice({actor:'ceo',records,mail}),false);
});
test('SES adapter binds sender/recipient/tags, sets RFC reply headers, and adds owner routing only on verified owner replies',async()=>{
  const sent=[];class C{constructor(input){this.input=input;}}
  const transport=createSesMailTransport({client:{send:async c=>{sent.push(c.input);return {MessageId:'id'};}},SendEmailCommand:C,
    domain,identityArn:'arn:aws:ses:us-east-1:111111111111:identity/'+domain,
    configurationSet:'configured',readOwnerIdentity:async()=>({address:'owner@example.net',token:'a'.repeat(52)})});
  const m={id:'a'.repeat(64),from:'ceo@'+domain,to:'owner@example.net',subject:'Re: Work',text:'Done',inReplyTo:'<in@example.net>',references:['<first@example.net>','<in@example.net>']};
  await transport.send(m);await transport.send({...m,ownerReplyRoute:true});
  assert.equal(sent[0].ReplyToAddresses,undefined);assert.ok(sent[1].ReplyToAddresses[0].startsWith('owner-'));
  assert.equal(sent[1].FromEmailAddressIdentityArn,'arn:aws:ses:us-east-1:111111111111:identity/'+domain);
  assert.deepEqual(sent[0].Destination.ToAddresses,['owner@example.net']);assert.equal(sent[0].EmailTags[0].Value,m.id);
  assert.ok(sent[0].Content.Simple.Headers.some(h=>h.Name==='References'&&h.Value==='<first@example.net> <in@example.net>'));
});

test('the scheduled SES drain retains due mail until its domain is verified and sends each intent once',async t=>{
  const {mail,records,store,now,advance}=fixture(t);
  const {GetEmailIdentityCommand,SendEmailCommand}=await import('@aws-sdk/client-sesv2');
  let lookups=0;
  const sent=[];
  const client={async send(command){
    if(command instanceof GetEmailIdentityCommand) {
      assert.deepEqual(command.input,{EmailIdentity:domain});
      lookups++;
      if(lookups===2) throw new Error('identity lookup unavailable');
      return {VerifiedForSendingStatus:lookups>2};
    }
    assert.ok(command instanceof SendEmailCommand);
    sent.push(command.input.EmailTags[0].Value);
    return {MessageId:'provider-'+sent.length};
  }};
  const transport=createSesMailTransport({client,GetEmailIdentityCommand,SendEmailCommand,domain,configurationSet:'configured',now});
  const handler=createMailSender({records,store,transport,domain});
  const drain=()=>handler({operation:'dispatch'});
  await drain();
  assert.equal(lookups,0);
  const ids=[];
  for(const requestId of ['first','second']) {
    const result=await mail.execute('ceo','mail.send',{requestId,to:'customer@example.net',subject:'Hello',text:'Hi'});
    ids.push(result.messageId);
  }
  const queued=await records.list('mail-outbox');
  for(const expectedLookups of [1,2]) {
    await drain();
    await drain();
    assert.equal(lookups,expectedLookups);
    assert.deepEqual(sent,[]);
    assert.deepEqual(await records.list('mail-outbox'),queued);
    assert.deepEqual((await records.list('mail-attempts')).items,[]);
    for(const id of ids) assert.equal((await records.get('mail-messages',id)).status,'queued');
    advance(60_000);
  }
  await drain();
  advance(60_000);
  await drain();
  assert.equal(lookups,3);
  assert.deepEqual(sent.sort(),ids.sort());
  for(const id of ids) {
    const message=await records.get('mail-messages',id);
    assert.equal(message.status,'sent');
    assert.equal(message.attempts,1);
  }
});

test('owner MIME brief and follow-up run through the same persistent SQLite records and local transport after a restart',async t=>{
  const [{mkdtemp,rm},{tmpdir},{join},{createEmailIngress}]=await Promise.all([
    import('node:fs/promises'),import('node:os'),import('node:path'),import('../src/email-ingress.mjs')]);
  const dir=await mkdtemp(join(tmpdir(),'company-mail-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const ceo={id:'ceo',handle:'mara',role:'CEO',desiredState:'active'};
  const store={employee:async id=>id==='ceo'?ceo:null,listEmployees:async()=>[ceo]};
  const token='b'.repeat(51)+'a',owner='founder@example.net';
  const make=()=>{
    const records=makeSqliteRecords({filename:join(dir,'company.sqlite')});
    const mail=createCompanyMail({records,domain,store,transport:createLocalMailTransport({records})});
    const receive=createEmailIngress({mail,domain,store,topicArn:'fixture',readOwnerIdentity:async()=>({address:owner,token})});
    return {records,mail,receive};
  };
  const mime=(provider,rfc,subject,text,reference)=>{
    const raw=['From: '+owner,'To: owner-'+token+'@'+domain,'Message-ID: '+rfc,'Subject: '+subject,
      ...(reference?['In-Reply-To: '+reference,'References: '+reference]:[]),'Content-Type: text/plain','',''+text].join('\r\n');
    const item={notificationType:'Received',mail:{timestamp:new Date().toISOString(),messageId:provider,source:owner},receipt:{recipients:['owner-'+token+'@'+domain],
      ...Object.fromEntries(['virusVerdict','spamVerdict','dkimVerdict','dmarcVerdict'].map(k=>[k,{status:'PASS'}]))},content:Buffer.from(raw).toString('base64')};
    return {Records:[{EventSource:'aws:sns',Sns:{TopicArn:'fixture',Message:JSON.stringify(item)}}]};
  };
  let instance=make();
  try {
    const initial=mime('ses-one','<one@example.net>','Public data app','Please prepare a preview.');
    await instance.receive(initial);await instance.receive(initial);
    const {delivery}=await instance.mail.execute('ceo','mail.claim',{});
    assert.equal(delivery.trustedOwner,true);
    assert.ok(!JSON.stringify(delivery).includes(token));
    const result=await instance.mail.execute('ceo','mail.finish',{deliveryId:delivery.id,token:delivery.token,replyText:'The preview is ready.'});
    const sent=await instance.records.get('mail-messages',result.messageId);
    assert.equal(sent.status,'sent');
    instance.records.close();instance=make();
    const wire='<'+sent.providerId+'@email.amazonses.com>';
    await instance.receive(mime('ses-two','<follow@example.net>','Re: Public data app','Please update it.',wire));
    const next=(await instance.mail.execute('ceo','mail.claim',{})).delivery;
    assert.equal(next.threadId,delivery.threadId);assert.equal(next.trustedOwner,true);
    const view=await instance.mail.execute('owner','mail.get',{threadId:next.threadId});
    assert.deepEqual(view.messages.map(m=>m.text),['Please prepare a preview.','The preview is ready.','Please update it.']);
  } finally {instance.records.close();}
});

test('mail activity links receipt, queue, each dispatch, and provider outcomes without exposing correspondence',async t=>{
  const {mail,inbound,records,dispatch,advance}=fixture(t);
  const first=await inbound();
  await inbound();
  const input={employeeId:'ceo',threadId:first.threadId,messageId:first.messageId,requestId:'owner-reply',text:'Private reply'};
  const outgoing=await mail.execute('owner','mail.reply',input);
  await mail.execute('owner','mail.reply',input);
  await dispatch({async send(){throw Object.assign(Error(),{name:'ThrottlingException'});}});
  advance(61000);
  await dispatch({async send(){return {providerId:'sensitive-provider-id'};}});
  const proof={records,id:outgoing.messageId,provider:'sensitive-provider-id',status:'delivered',from:'ceo@'+domain,to:'customer@example.net'};
  await recordMailReceipt(proof);
  await recordMailReceipt(proof);
  await mail.execute('ceo','mail.get',{threadId:first.threadId});
  await mail.execute('owner','mail.list',{employeeId:'ceo'});
  await mail.execute('owner','mail.get',{threadId:first.threadId});
  const {items}=await records.list('company-events');
  const transitions=items.filter(e=>e.kind.startsWith('mail.'));
  assert.deepEqual(transitions.map(e=>[e.kind,e.status].join('/')).sort(),[
    'mail.received/received','mail.queued/queued','mail.dispatched/sending','mail.status/queued',
    'mail.dispatched/sending','mail.status/sent','mail.status/delivered'].sort());
  for(const event of transitions) {
    assert.equal(event.threadId,first.threadId);
    assert.equal(event.employeeId,'ceo');
    const received=event.kind==='mail.received';
    assert.equal(event.messageId,received?first.messageId:outgoing.messageId);
    assert.equal(event.actor,received?'external':event.kind==='mail.queued'?'owner':'mail-sender');
  }
  const reads=items.filter(e=>e.kind.startsWith('admin.mail.'));
  assert.equal(reads.length,2);
  assert.ok(reads.some(e=>e.kind==='admin.mail.thread.read'&&e.threadId===first.threadId&&e.actor==='owner'));
  assert.ok(reads.some(e=>e.kind==='admin.mail.folders.read'&&e.employeeId==='ceo'&&e.actor==='owner'));
  assert.doesNotMatch(JSON.stringify(items),/@|sensitive-provider-id|First question|Private reply|Preview|owner-reply/i);
});

test('an unavailable audit write blocks storing a message, issuing a send, and administrative disclosure',async t=>{
  const {records,mail,store,inbound}=fixture(t);
  const blocked={...records,transact:changes=>changes.some(c=>c.pk==='company-events')?false:records.transact(changes)};
  const audited=createCompanyMail({records:blocked,store,domain,externalEnabled:true});
  await assert.rejects(audited.execute('ceo','mail.send',{to:'other@example.net',subject:'Review',text:'Private request',requestId:'blocked'}),{status:503});
  assert.equal((await records.list('mail-outbox')).items.length,0);
  assert.equal((await records.list('mail-messages')).items.length,0);
  const first=await inbound();
  const reply=await mail.execute('ceo','mail.reply',{threadId:first.threadId,messageId:first.messageId,text:'Private reply',requestId:'ok'});
  let sends=0;
  await dispatchCompanyMail({records,store,domain,claimRecordsFor:()=>blocked,transport:{send:async()=>{sends++;}}});
  assert.equal(sends,0);
  assert.equal((await records.get('mail-messages',reply.messageId)).status,'queued');
  await assert.rejects(audited.execute('owner','mail.get',{threadId:first.threadId}),{status:503});
  await assert.rejects(audited.execute('owner','mail.list',{employeeId:'ceo'}),{status:503});
  await assert.rejects(audited.execute('eng','mail.get',{threadId:first.threadId}),{status:404});
  assert.equal((await audited.execute('ceo','mail.get',{threadId:first.threadId})).messages.length,2);
});


test('thread reads, the company feed and the employee inbox expose the same pinned attachment',async t=>{
  const {mail,records,files}=fixture(t);
  const path='projects/review/brief.txt';
  await files.execute('ceo','files.write',{path,text:'First edition.',requestId:'first-edition'});
  const input={to:'engineer@'+domain,subject:'Please review',requestId:'with-file',
    attachments:[{path,filename:'Brief.txt',contentType:'text/plain'}]};
  const sent=await mail.execute('ceo','mail.send',input);
  await files.execute('ceo','files.write',{path,text:'Updated.',requestId:'second-edition'});
  await mail.execute('ceo','mail.send',{...input,attachments:[{contentType:'text/plain',filename:'Brief.txt',path}]});
  await assert.rejects(mail.execute('ceo','mail.send',{...input,attachments:[{path,version:2}]}),{status:409});
  await assert.rejects(mail.execute('ceo','mail.send',{...input,text:'Changed text',attachments:[]}),{status:409});
  await assert.rejects(mail.execute('ceo','mail.send',{...input,requestId:'empty-message',attachments:[]}),{status:400});
  assert.equal((await records.list('mail-messages')).items.length,1);
  const thread=await mail.execute('eng','mail.get',{threadId:sent.threadId});
  const {delivery}=await mail.execute('eng','mail.claim',{});
  const feed=await mail.inspectMessage({threadId:sent.threadId,messageId:sent.messageId},{id:'ceo'},(_id,fn)=>fn());
  const expected=[{path,version:1,filename:'Brief.txt',contentType:'text/plain',size:14}];
  for (const m of [thread.messages[0],delivery,feed]) {
    assert.deepEqual(m.attachments,expected);
    assert.equal(m.text,'');
  }
  await mail.execute('eng','mail.reply',{threadId:sent.threadId,messageId:sent.messageId,text:'  ',
    attachments:[{path}],requestId:'reply-with-file'});
  assert.equal((await mail.execute('ceo','mail.claim',{})).delivery.attachments[0].version,2);
  const newest=(await mail.execute('owner','mail.get',{threadId:sent.threadId})).messages.at(-1);
  assert.equal(newest.attachments[0].filename,'brief.txt');
});

test('scheduled SES delivery retries a read and sends the pinned 10 MiB multipart file with the installed SDK',async t=>{
  const {mail,files,attachments,records,store,now,advance}=fixture(t);
  const path='projects/output/picture.png';
  const original=Buffer.alloc(maxMailAttachmentBytes);
  const parts=[];
  for (let start=0;start<original.length;start+=filePartBytes) {
    const slab=original.subarray(start,start+filePartBytes);
    slab.fill(parts.length & 255);
    const {sha256}=await files.execute('ceo','files.part',{contentBase64:slab.toString('base64')});
    parts.push(sha256);
  }
  await files.execute('ceo','files.commit',{path,parts,requestId:'image-one'});
  const input={to:'recipient@example.net',subject:'Output',requestId:'external-file',
    attachments:[{path,contentType:'image/png'}]};
  const out=await mail.execute('ceo','mail.send',input);
  await files.execute('ceo','files.write',{path,text:'Changed after queuing',requestId:'image-two'});
  assert.deepEqual(await mail.execute('ceo','mail.send',input),out);
  const {SESv2Client,SendEmailCommand,GetEmailIdentityCommand}=await import('@aws-sdk/client-sesv2');
  const requests=[];
  const client=new SESv2Client({region:'us-east-1',credentials:{accessKeyId:'test',secretAccessKey:'test'},
    requestHandler:{async handle(request){
      if(request.method==='POST') requests.push(JSON.parse(new TextDecoder().decode(request.body)));
      const result=request.method==='POST' ? {MessageId:'attached-email'} : {VerifiedForSendingStatus:true};
      return {response:{statusCode:200,headers:{'content-type':'application/json'},body:Buffer.from(JSON.stringify(result))}};
    }}});
  const transport=createSesMailTransport({domain,configurationSet:'test',SendEmailCommand,GetEmailIdentityCommand,client});
  let unavailable=true;
  const dispatch=()=>dispatchCompanyMail({records,store,domain,now,transport,attachments:{load:async item=>{
    if (unavailable) throw Error('connection failure');
    return attachments.load(item);
  }}});
  await dispatch();
  assert.equal(requests.length,0);
  const delayed=await records.get('mail-messages',out.messageId);
  assert.equal(delayed.status,'queued');
  assert.equal(delayed.deliveryError.code,'AttachmentReadFailed');
  unavailable=false;advance(61000);
  await dispatch();await dispatch();
  assert.equal(requests.length,1);
  assert.equal(requests[0].Content.Simple.Body.Text.Data.trim(),'');
  assert.equal(requests[0].Content.Simple.Attachments.length,1);
  const {RawContent,...metadata}=requests[0].Content.Simple.Attachments[0];
  assert.deepEqual(metadata,{FileName:'picture.png',ContentType:'image/png',ContentDisposition:'ATTACHMENT',ContentTransferEncoding:'BASE64'});
  const received=Buffer.from(RawContent,'base64');
  assert.equal(received.length,maxMailAttachmentBytes);
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
  assert.equal(digest(received),digest(original));
  assert.equal((await records.get('mail-messages',out.messageId)).status,'sent');
});


test('time spent reading attachments and a concurrent pause leave the mail queued until a later active drain',async t=>{
  const {mail,files,attachments,records,store}=fixture(t);
  const path='projects/review/note.txt';
  await files.execute('eng','files.write',{path,text:'Draft',requestId:'note'});
  const sent=await mail.execute('eng','mail.send',{to:'client@example.net',subject:'Draft',text:'Attached.',
    attachments:[{path}],requestId:'draft'});
  let remaining=120000,slowRead=true,paused=true,reads=0,writes=0;
  const sender=createMailSender({records,store,domain,attachments:{async load(ref){
    reads++;
    if(slowRead) remaining=5000;
    return attachments.load(ref);
  }},claimRecordsFor:()=>({...records,transact:changes=>{
    if(paused) throw Object.assign(Error('paused'),{code:'FOUNDATION_GUARD_DENIED'});
    return records.transact(changes);
  }}),transport:{async send(){writes++;return {providerId:'resumed-email'};}}});
  const tick=()=>sender({operation:'dispatch'},{getRemainingTimeInMillis:()=>remaining});
  await tick();
  assert.equal(reads,1);
  assert.equal((await records.get('mail-messages',sent.messageId)).status,'queued');
  remaining=120000;slowRead=false;
  await tick();
  assert.equal(reads,2);
  assert.equal(writes,0);
  assert.equal((await records.list('mail-attempts')).items.length,0);
  paused=false;
  await tick();await tick();
  assert.equal(writes,1);
  assert.equal((await records.get('mail-messages',sent.messageId)).status,'sent');
});

test('an internal thread follows the original employee through ambiguous and reassigned aliases',async t=>{
  const {mail,persons,records,store}=fixture(t);
  const to='engineer@'+domain;
  const sent=await mail.execute('ceo','mail.send',{to,subject:'Review',text:'Please review.',requestId:'review'});
  persons.push({id:'new',name:'Nina',handle:'nina',role:'Engineer',desiredState:'active'});
  await assert.rejects(mail.execute('ceo','mail.send',{to,subject:'New request',text:'Hi.',requestId:'new'}),{status:404});
  const reply=(requestId)=>mail.execute('ceo','mail.reply',{threadId:sent.threadId,messageId:sent.messageId,text:'Follow up.',requestId});
  const second=await reply('second');
  assert.deepEqual(await reply('second'),second);
  persons[1].role='Lead';
  const third=await reply('third');
  for(const r of [second,third]) {
    const message=await records.get('mail-messages',r.messageId);
    assert.equal(message.recipient,'eng');
    assert.equal(message.to,'kai@'+domain);
    assert.equal(r.threadId,sent.threadId);
  }
  assert.equal((await mail.execute('new','mail.claim')).delivery,null);
  const {delivery}=await mail.claimForPulse('eng',{});
  assert.equal(delivery.createdAt,(await records.get('mail-messages',delivery.messageId)).createdAt);
  const moved=createCompanyMail({records,store,domain:'new.example.org',externalEnabled:true});
  const changed=await moved.execute('ceo','mail.reply',{threadId:sent.threadId,messageId:sent.messageId,text:'New domain.',requestId:'moved'});
  const message=await records.get('mail-messages',changed.messageId);
  assert.equal(message.to,'kai@new.example.org');
  assert.equal(message.direction,'internal');
  assert.equal((await records.list('mail-outbox')).items.length,0);
  persons[1].desiredState='fired';
  await assert.rejects(reply('fourth'),{status:404});
  assert.equal((await mail.execute('new','mail.claim')).delivery,null);
});

test('founder lookup failure before SendEmail queues a retry with no uncertain dispatch or routing secret in storage',async t=>{
  const {inbound,mail,records,dispatch,advance,now}=fixture(t);
  const {GetEmailIdentityCommand,SendEmailCommand}=await import('@aws-sdk/client-sesv2');
  const {threadId,messageId}=await inbound({trustedOwner:true});
  const pending=await mail.execute('ceo','mail.reply',{threadId,messageId,text:'Status report',requestId:'reply'});
  const token='g'.repeat(52),sent=[];
  let count=0;
  const transport=createSesMailTransport({domain,now,configurationSet:'test',GetEmailIdentityCommand,SendEmailCommand,
    async readOwnerIdentity(){
      if(++count===1) throw Error('Secrets Manager timeout '+token);
      return {address:'customer@example.net',token};
    },
    client:{async send(command){
      if(command instanceof GetEmailIdentityCommand) return {VerifiedForSendingStatus:true};
      assert.ok(command instanceof SendEmailCommand);
      sent.push(command.input);
      return {MessageId:'founder-1'};
    }}});
  await dispatch(transport);await dispatch(transport);
  const msg=await records.get('mail-messages',pending.messageId);
  assert.equal(msg.status,'queued');
  assert.equal(msg.attempts,1);
  assert.equal(msg.deliveryError.code,'MailPreparationFailed');
  assert.equal(sent.length,0);
  assert.equal((await records.list('mail-attempts')).items.length,0);
  assert.equal((await records.list('mail-outbox')).items[0].at,now()+60_000);
  const events=async()=>(await records.list('company-events')).items;
  assert.equal((await events()).some(e=>e.kind==='mail.dispatched'),false);
  advance(60_001);
  await dispatch(transport);await dispatch(transport);
  assert.equal(count,2);
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].ReplyToAddresses,['owner-'+token+'@'+domain]);
  assert.equal((await events()).filter(e=>e.kind==='mail.dispatched').length,1);
  assert.equal((await records.get('mail-messages',pending.messageId)).status,'sent');
  for(const pk of ['mail-attempts','mail-outbox','mail-messages','company-events'])
    assert.equal(JSON.stringify(await records.list(pk)).includes(token),false);
});

test('persistent pre-send failures terminate visibly and never require provider reconciliation',async t=>{
  const {mail,records,dispatch,advance}=fixture(t);
  const {messageId}=await mail.execute('ceo','mail.send',{to:'example@example.net',subject:'Hello',text:'Hi',requestId:'send'});
  let sends=0,prepares=0;
  const transport={async prepare(){prepares++;throw Error('prepare failed');},async send(){sends++;}};
  for(let i=0;i<5;i++) {
    await dispatch(transport);
    advance(60_000*2**i);
  }
  assert.equal(prepares,4);
  assert.equal(sends,0);
  assert.equal((await records.get('mail-messages',messageId)).status,'failed');
  for(const pk of ['mail-outbox','mail-attempts']) assert.deepEqual((await records.list(pk)).items,[]);
});

test('retiring an employee cancels queued and leased messages in bounded batches while preserving prior mail and other recipients',async t=>{
  const {mail,persons,records,advance}=fixture(t);
  const post=(requestId)=>mail.execute('ceo','mail.send',{to:'kai@'+domain,subject:'Review',text:'Brief',requestId});
  const finished=await post('finished');
  const d=(await mail.execute('eng','mail.claim')).delivery;
  await mail.execute('eng','mail.finish',{deliveryId:d.id,token:d.token});
  const pending=[];
  for(let i=0;i<17;i++) {
    advance(10);
    pending.push(await post('work-'+i));
  }
  const leased=(await mail.claimForPulse('eng',{})).delivery;
  await mail.execute('eng','mail.send',{to:'ceo@'+domain,subject:'FYI',text:'Other',requestId:'other'});
  persons[1].desiredState='fired';
  assert.equal(await retireMailDeliveries(records,'eng'),false);
  assert.equal((await records.list('mail-inbox#eng')).items.length,1);
  assert.equal(await retireMailDeliveries(records,'eng'),true);
  assert.equal(await retireMailDeliveries(records,'eng'),true);
  assert.equal((await records.list('mail-inbox#eng')).items.length,0);
  assert.equal((await records.list('mail-inbox#ceo')).items.length,1);
  await assert.rejects(mail.execute('eng','mail.finish',{deliveryId:leased.id,token:leased.token}),{status:409});
  assert.equal((await records.get('mail-messages',finished.messageId)).processingStatus,undefined);
  for(const {threadId} of pending) {
    const {messages:[message]}=await mail.execute('owner','mail.get',{threadId});
    assert.equal(message.processingStatus,'cancelled');
    assert.equal(message.status,'delivered');
    assert.equal(message.text,'Brief');
  }
  assert.equal((await records.list('company-events')).items.filter(e=>e.kind==='mail.processing').length,17);
});

test('racing inbound mail cannot repopulate a permanently retired inbox',async t=>{
  const {mail,records,persons}=fixture(t);
  const transact=records.transact;
  let raced=false;
  records.transact=async changes=>{
    if(!raced && changes.some(row=>row.pk==='mail-inbox#eng')) {
      raced=true;
      persons[1].desiredState='fired';
      assert.equal(await retireMailDeliveries(records,'eng'),true);
    }
    return transact(changes);
  };
  await assert.rejects(mail.receive({employeeId:'eng',to:'kai@'+domain,from:'sender@example.org',
    subject:'Late request',text:'Late.',providerId:'late'}),{status:410});
  assert.equal(raced,true);
  assert.deepEqual((await records.list('mail-inbox#eng')).items,[]);
  assert.deepEqual((await records.list('mail-messages')).items,[]);
});

test('a lost inbox claim response is verified using the committed token',async t=>{
  const {mail,records,inbound}=fixture(t);
  const first=await inbound();
  const transact=records.transact;
  let lost=false;
  records.transact=async changes=>{
    const committed=await transact(changes);
    if(committed && changes.some(row=>row.pk==='mail-inbox#ceo' && row.value?.token)) {
      lost=true;
      throw Error('Response lost.');
    }
    return committed;
  };
  const {delivery}=await mail.claimForPulse('ceo',{});
  assert.equal(lost,true);
  assert.equal(delivery.messageId,first.messageId);
  assert.equal((await records.get('mail-inbox#ceo',delivery.id)).attempts,1);
  assert.equal((await mail.claimForPulse('ceo',{})).delivery,null);
  await mail.execute('ceo','mail.finish',{deliveryId:delivery.id,token:delivery.token});
});

test('empty physical pages leave retirement pending and let the outbox progress past stale attempts',async t=>{
  const {records,mail,store}=fixture(t);
  for(const pk of ['mail-inbox#eng','mail-attempts','mail-outbox']) {
    for(let i=0;i<450;i+=75) {
      const batch=Array.from({length:75},(_,j)=>({pk,sk:String(i+j).padStart(13,'0'),expect:null,value:{}}));
      assert.equal(await records.transact(batch),true);
      assert.equal(await records.transact(batch.map(c=>({...c,expect:1,value:null}))),true);
    }
  }
  const delivered=await mail.execute('ceo','mail.send',{to:'kai@'+domain,subject:'Review',text:'Brief',requestId:'in'});
  const queued=await mail.execute('ceo','mail.send',{to:'contact@example.net',subject:'Test',text:'Hi',requestId:'out'});
  assert.equal(await retireMailDeliveries(records,'eng'),false);
  assert.equal((await records.get('mail-messages',delivered.messageId)).processingStatus,undefined);
  assert.equal(await retireMailDeliveries(records,'eng'),true);
  assert.equal((await records.get('mail-messages',delivered.messageId)).processingStatus,'cancelled');
  const sent=[];
  const handler=createMailSender({records,store,domain,transport:{async send(m){
    sent.push(m.id);
    return {providerId:'example-provider'};
  }}});
  await handler({operation:'dispatch'});
  assert.deepEqual(sent,[]);
  await handler({operation:'dispatch'});
  await handler({operation:'dispatch'});
  assert.deepEqual(sent,[queued.messageId]);
});
