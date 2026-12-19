import { infrastructureNames } from '../infra/naming.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { App, Stack } from 'aws-cdk-lib';
import { CfnInclude } from 'aws-cdk-lib/cloudformation-include';
import { Template } from 'aws-cdk-lib/assertions';
import { createEmailIngress, hostedIngressMail } from '../src/email-ingress.mjs';
import { createCompanyMail } from '../src/company-mail.mjs';
import { createLocalMailTransport } from '../src/company-mail-outbox.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

const domain='office.example.org',topicArn='arn:aws:sns:us-east-1:111111111111:inbound';
const employees=[
  {id:'ceo',handle:'mara',role:'CEO',desiredState:'active'},
  {id:'sam',handle:'sam',role:'Engineer',desiredState:'paused'},
  {id:'jo',handle:'jo',role:'Engineer',desiredState:'active'},
  {id:'former',handle:'former',role:'Former',desiredState:'fired'}];
const token='a'.repeat(51)+'q',capability='owner-'+token+'@'+domain;
const store={listEmployees:async()=>employees};
function fixture(recipients,extraHeaders=[],body='Review draft',from='founder@example.net') {
  return {notificationType:'Received',receipt:{recipients,spamVerdict:{status:'PASS'},virusVerdict:{status:'PASS'},
    dkimVerdict:{status:'PASS'},dmarcVerdict:{status:'PASS'},spfVerdict:{status:'PASS'}},mail:{messageId:'receipt-123',timestamp:new Date().toISOString(),source:from},
  content:Buffer.from(['From: '+from,'To: mara@'+domain,'Subject: =?UTF-8?B?UmV2aWV3IOKckw==?=','Message-ID: <this@example.net>',
    ...extraHeaders,'Content-Type: text/plain; charset=utf-8','',body].join('\r\n')).toString('base64')};
}
const event=m=>({Records:[{EventSource:'aws:sns',Sns:{TopicArn:topicArn,Message:JSON.stringify(m)}}]});
function setup(mail) { return createEmailIngress({store,domain,topicArn,mail,readOwnerIdentity:async()=>({address:'founder@example.net',token})}); }

test('verified envelope routes aliases once, preserves RFC threading, and keeps ordinary sender authority external',async()=>{
  const seen=[],ingress=setup({receive:async m=>seen.push(m)});
  const m=fixture(['ceo@'+domain,'mara@'+domain,'jo@'+domain,'engineer@'+domain,'former@'+domain,'sam@elsewhere.test'],
    ['References: <one@example.net>','In-Reply-To: <two@example.net>']);
  assert.deepEqual(await ingress(event(m)),{delivered:2,ignored:0});
  assert.deepEqual(seen.map(m=>m.employeeId),['ceo','jo']);
  assert.deepEqual(seen[0],{employeeId:'ceo',to:'ceo@'+domain,from:'founder@example.net',subject:'Review ✓',text:'Review draft',
    providerId:'receipt-123',rfcMessageId:'<this@example.net>',references:['<one@example.net>','<two@example.net>'],trustedOwner:false,canReply:true,allowThreading:true,notify:true});
});
test('only the private capability, pinned single From and SES DKIM/DMARC together confer founder authority',async()=>{
  const received=[],ingress=setup({receive:async m=>received.push(m)});
  const m=fixture(['ceo@'+domain,capability],[], 'I sent this to '+capability);
  await ingress(event(m));
  assert.equal(received[0].trustedOwner,true);
  assert.equal(received[0].to,'mara@'+domain);
  assert.ok(!JSON.stringify(received[0]).includes(token));
  for(const candidate of [
    fixture(['mara@'+domain]),
    fixture([capability],[],'Spoof','other@example.net'),
    fixture([capability],['From: other@example.net']),
    fixture([capability],[],'two senders','founder@example.net, other@example.net'),
    fixture([capability],['Auto-Submitted: auto-replied']),
    {...m,receipt:{...m.receipt,dkimVerdict:{status:'FAIL'}}},
    {...m,receipt:{...m.receipt,dmarcVerdict:{status:'FAIL'}}}
  ]) {
    received.length=0; await ingress(event(candidate)); assert.ok(received.every(row=>!row.trustedOwner));
  }
});
test('ingress rejects untrusted events, malformed MIME encoding, spam and viruses; automatic replies never wake an employee',async()=>{
  const rows=[],ingress=setup({receive:async m=>rows.push(m)});
  const m=fixture(['ceo@'+domain]),forged=event(m); forged.Records[0].Sns.TopicArn+='-forged';
  await assert.rejects(ingress(forged),/source/);
  const setupEvent={Records:[{EventSource:'aws:sns',Sns:{TopicArn:topicArn,Subject:'Amazon SES Setup Notification'}}]};
  assert.deepEqual(await ingress(setupEvent),{delivered:0,ignored:1});
  for(const bad of ['spamVerdict','virusVerdict']) {
    const invalid=structuredClone(m);invalid.receipt[bad].status='FAIL';assert.equal((await ingress(event(invalid))).delivered,0);
  }
  await assert.rejects(ingress(event({...m,content:'x+'.repeat(120000)})),/size/);
  await assert.rejects(ingress(event({...m,content:'+'})),/encoding/);
  await ingress(event(fixture(['mara@'+domain],['Auto-Submitted: auto-replied'])));
  assert.equal(rows[0].notify,false); assert.equal(rows[0].canReply,false);
  const unverified=structuredClone(m);for(const k of ['spfVerdict','dkimVerdict','dmarcVerdict']) delete unverified.receipt[k];
  await ingress(event(unverified));assert.equal(rows[1].notify,false);
});
test('SES S3 setup receipts without an SNS subject are ignored alongside ordinary deliveries',async()=>{
  const rows=[],rawBucket='company-raw-mail',messageId='AMAZON_SES_SETUP_NOTIFICATION';
  const ingress=createEmailIngress({store,domain,topicArn,rawBucket,
    mail:{receive:async m=>rows.push(m)},getRawMail:async()=>assert.fail('setup read the raw object')});
  const notice={notificationType:'Received',mail:{messageId,source:'no-reply-aws@amazon.com'},
    receipt:{recipients:['ceo@'+domain],spamVerdict:{status:'PASS'},virusVerdict:{status:'PASS'},
      action:{type:'S3',topicArn,bucketName:rawBucket,objectKey:'incoming/'+messageId}}};
  const forged=event(notice);forged.Records[0].Sns.TopicArn+='-other';
  await assert.rejects(ingress(forged),/Unexpected mail event source/);
  await assert.rejects(ingress(event({...notice,notificationType:'Other'})),/Malformed receipt/);
  await assert.rejects(ingress(event({...notice,mail:{messageId:messageId+'-1'}})),/Malformed receipt/);
  const ordinary=fixture(['ceo@'+domain]);
  ordinary.mail.commonHeaders={subject:'Amazon SES Setup Notification'};
  const batch=event(notice);
  batch.Records.push(...event(ordinary).Records);
  assert.deepEqual(await ingress(batch),{delivered:1,ignored:1});
  assert.deepEqual(rows.map(m=>m.providerId),['receipt-123']);
});
test('each employee delivery retains its SES receipt through partial retries',async()=>{
  const collected=new Set();let ready=false;
  const ingress=setup({receive:async m=>{if(m.employeeId==='sam'&&!ready) throw Error('offline');collected.add(m.employeeId+'/'+m.providerId);}});
  const incoming=event(fixture(['ceo@'+domain,'sam@'+domain]));
  await assert.rejects(ingress(incoming),/offline/);ready=true;await ingress(incoming);
  assert.deepEqual([...collected],['ceo/receipt-123','sam/receipt-123']);
});

test('the reserved office and founder routes follow the commissioned chief without transferring archived correspondence',async t=>{
  const previous={...employees[0]};
  const successor={id:'e-12345678',handle:'mara-12345678',role:'Chief Executive Officer',isCeo:true,desiredState:'active'};
  const pretender={id:'staff',handle:'ceo',role:'CEO',desiredState:'active'};
  const people=[previous,pretender];
  const directory={listEmployees:async()=>people,employee:async id=>people.find(person=>person.id===id)};
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const mail=createCompanyMail({domain,store:directory,records,transport:createLocalMailTransport({records})});
  const receive=createEmailIngress({store:directory,mail,domain,topicArn,readOwnerIdentity:async()=>({address:'founder@example.net',token})});
  let time=Date.now();
  const receiptTimes=new Map();
  const route=(provider,recipients,body,references=[])=>{
    const message=fixture(recipients,references,body);
    message.mail.messageId=provider;
    if(!receiptTimes.has(provider)) receiptTimes.set(provider,new Date(++time).toISOString());
    message.mail.timestamp=receiptTimes.get(provider);
    return receive(event(message));
  };
  const office='ceo@'+domain;
  const previousMail=()=>route('before-change',[capability],'Original private assignment');
  assert.equal((await previousMail()).delivered,1);
  const archived=(await mail.execute(previous.id,'mail.claim',{})).delivery;
  const response=await mail.execute(previous.id,'mail.finish',{deliveryId:archived.id,token:archived.token,replyText:'Original private reply'});
  const oldReply=await records.get('mail-messages',response.messageId);
  people.splice(0,1);
  assert.deepEqual(await route('no-chief',[office,capability],'No chief'),{delivered:0,ignored:1});
  assert.equal((await mail.execute(pretender.id,'mail.list',{})).threads.length,0);

  successor.createdAt=new Date(++time).toISOString();
  people.push(successor);
  assert.deepEqual(await previousMail(),{delivered:0,ignored:1});
  assert.deepEqual(await route('no-chief',[office,capability],'No chief'),{delivered:0,ignored:1});
  await assert.rejects(mail.execute(successor.id,'mail.get',{threadId:archived.threadId}),{status:404});
  const personal=successor.handle+'@'+domain;
  assert.equal((await route('public-office',[office,personal],'Office correspondence')).delivered,1);
  const ordinary=(await mail.execute(successor.id,'mail.claim',{})).delivery;
  assert.equal(ordinary.trustedOwner,false);
  const publicResult=await mail.execute(successor.id,'mail.finish',{deliveryId:ordinary.id,token:ordinary.token,replyText:'Office reply'});
  const publicReply=await records.get('mail-messages',publicResult.messageId);
  assert.equal(publicReply.from,office);
  assert.equal(publicReply.ownerReplyRoute,false);

  const formerWire='<'+oldReply.providerId+'@email.amazonses.com>';
  assert.equal((await route('new-chief',[capability],'Fresh private assignment',['In-Reply-To: '+formerWire])).delivered,1);
  const fresh=(await mail.execute(successor.id,'mail.claim',{})).delivery;
  assert.equal(fresh.trustedOwner,true);
  assert.notEqual(fresh.threadId,archived.threadId);
  const sent=await mail.execute(successor.id,'mail.finish',{deliveryId:fresh.id,token:fresh.token,replyText:'Fresh private reply'});
  const newReply=await records.get('mail-messages',sent.messageId);
  assert.equal(newReply.from,personal);
  assert.equal(newReply.ownerReplyRoute,true);
  assert.equal(newReply.status,'sent');
  const thread=await mail.execute(successor.id,'mail.get',{threadId:fresh.threadId});
  assert.deepEqual(thread.messages.map(m=>m.text),['Fresh private assignment','Fresh private reply']);
  assert.equal((await mail.execute('owner','mail.get',{threadId:archived.threadId})).messages.length,2);
});
test('late SES mail for the CEO cannot seed a clean run, including before and during commissioning',async t=>{
  const since='2026-12-07T20:00:00.000Z';
  const successor={id:'e-next',name:'Alex',handle:'alex',role:'CEO',isCeo:true,createdAt:since,desiredState:'paused'};
  const people=[];
  const directory={listEmployees:async()=>people,employee:async id=>people.find(p=>p.id===id)};
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const mail=createCompanyMail({records,store:directory,domain});
  const receive=createEmailIngress({store:directory,mail,domain,topicArn,readOwnerIdentity:async()=>({address:'founder@example.net',token})});
  const delayed=fixture(['ceo@'+domain,capability],['Date: Sat, 12 Dec 2026 11:00:00 +0000']);
  delayed.mail.timestamp='2026-12-07T19:59:59.999Z';
  const notification=event(delayed);
  notification.Records[0].Sns.Timestamp='2026-12-09T21:11:10.000Z';
  assert.deepEqual(await receive(notification),{delivered:0,ignored:1});
  assert.deepEqual((await records.list('mail-routing')).items,[]);
  people.push(successor);
  assert.deepEqual(await receive(notification),{delivered:0,ignored:1});
  const noTimestamp=structuredClone(delayed);delete noTimestamp.mail.timestamp;
  assert.deepEqual(await receive(event(noTimestamp)),{delivered:0,ignored:1});
  for (const pk of ['mail-routing','mail-messages','mail-threads','company-events','mail-inbox#e-next'])
    assert.deepEqual((await records.list(pk)).items,[]);
  const fresh=fixture(['ceo@'+domain]);fresh.mail.timestamp=since;fresh.mail.messageId='new-receipt';
  assert.deepEqual(await receive(event(fresh)),{delivered:1,ignored:0});
  assert.deepEqual(await receive(event(fresh)),{delivered:1,ignored:0});
  assert.equal((await records.list('mail-messages')).items.length,1);
  const routing=(await records.list('mail-routing')).items;
  assert.deepEqual(routing.map(r=>r.sk),['new-receipt']);
  assert.equal(routing[0].routes[0].employeeId,successor.id);
});

test('an in-flight SES routing write cannot outlive the enrolled chief',async()=>{
  const chief={id:'e-next',handle:'alex',isCeo:true,role:'CEO',desiredState:'active',createdAt:'2026-12-07T19:00:00.000Z'};
  const directory={listEmployees:async()=>[chief],employee:async id=>id===chief.id?chief:null};
  let checked=0;
  const client={async send(command) {
    if(command.constructor.name==='GetCommand') return {};
    assert.equal(command.constructor.name,'TransactWriteCommand');
    const items=command.input.TransactItems;
    assert.equal(items[0].Update.Key.pk,'V2#mail-routing');
    const guard=items[1].ConditionCheck;
    assert.deepEqual(guard.Key,{pk:'DIRECTORY',sk:'AGENT#'+chief.id});
    assert.equal(guard.ExpressionAttributeValues[':appointment'],chief.createdAt);
    assert.equal(guard.ExpressionAttributeValues[':fired'],'fired');
    checked++;
    throw Object.assign(new Error('Directory changed'),{name:'TransactionCanceledException',
      CancellationReasons:[{Code:'None'},{Code:'ConditionalCheckFailed'}]});
  }};
  const receive=createEmailIngress({store:directory,domain,topicArn,
    mailForChief:chief=>hostedIngressMail({tableName:'Company',client,store:directory,domain,chief})});
  const current=fixture(['ceo@'+domain]);
  current.mail.timestamp='2026-12-07T20:10:02.000Z';
  assert.deepEqual(await receive(event(current)),{delivered:0,ignored:1});
  assert.equal(checked,1);
});
test('SES S3 receipts load only their exact object and expose attachments after a current recipient is established',async()=>{
  const blob=Buffer.alloc(180*1024,0x92);
  const bytes=Buffer.from([
    'From: founder@example.net','To: mara@'+domain,'Subject: New diagram','MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="example-test"','','--example-test','Content-Type: text/plain','','See attached.',
    '--example-test','Content-Type: application/pdf','Content-Disposition: attachment; filename="diagram.pdf"',
    'Content-Transfer-Encoding: base64','',blob.toString('base64'),'--example-test--',''
  ].join('\r\n'));
  const m=fixture(['ceo@'+domain]);
  delete m.content;
  const rawBucket='private-mail';
  m.receipt.action={type:'S3',bucketName:rawBucket,objectKey:'incoming/'+m.mail.messageId};
  let reads=0,publication=0;
  let chief=employees[0];
  const delivered=[];
  let storeError;
  const descriptor={path:'mail/test/1',version:1,filename:'diagram.pdf',contentType:'application/pdf',size:blob.length};
  const receive=createEmailIngress({store:{listEmployees:async()=>[chief]},domain,topicArn,rawBucket,
    getRawMail:async key=>{assert.equal(key,'incoming/receipt-123');reads++;return bytes;},
    attachments:{async storeInbound(id,parts) {
      publication++;
      if(storeError) throw storeError;
      assert.equal(id,'receipt-123');assert.equal(parts.length,1);
      assert.equal(parts[0].filename,'diagram.pdf');assert.deepEqual(Buffer.from(parts[0].content),blob);
      return [descriptor];
    }},mail:{receive:async row=>{delivered.push(row);return {};}}});
  assert.deepEqual(await receive(event(m)),{delivered:1,ignored:0});
  assert.deepEqual(delivered[0].attachments,[descriptor]);assert.equal(delivered[0].text.trim(),'See attached.');
  for(const changed of [{bucketName:'other'},{objectKey:'incoming/other'},{objectKey:'secret/document'}]) {
    const invalid=structuredClone(m);
    Object.assign(invalid.receipt.action,changed);
    await assert.rejects(receive(event(invalid)),/object location/);
  }
  assert.equal(reads,1);assert.equal(publication,1);
  const unknown=structuredClone(m);unknown.receipt.recipients=['unknown@'+domain];
  assert.deepEqual(await receive(event(unknown)),{delivered:0,ignored:1});
  assert.equal(publication,1);
  storeError=Object.assign(new Error('Attachment limit'),{status:413});
  assert.deepEqual(await receive(event(m)),{delivered:1,ignored:0});
  assert.match(delivered[1].text,/See attached.[\s\S]*Attachments omitted/);
  assert.equal(delivered[1].attachments,undefined);
  storeError=Object.assign(new Error('Retired'),{code:'FOUNDATION_GUARD_DENIED'});
  assert.deepEqual(await receive(event(m)),{delivered:0,ignored:1});
  const before=reads;
  chief={...employees[0],createdAt:'2099-01-01T00:00:00.000Z'};
  assert.deepEqual(await receive(event(m)),{delivered:0,ignored:1});
  assert.equal(reads,before);
});

test('optional receiving and sending roles isolate SES, event origins and foundation writes',()=>{
  const stack=new Stack(new App(),'Mail');new CfnInclude(stack,'Records',{templateFile:fileURLToPath(new URL('../infra/inbound-email.yaml',import.meta.url))});
  const {Resources:r,Parameters,Conditions,Rules}=Template.fromStack(stack).toJSON();
  assert.deepEqual(r.Receipt.Properties.Rule.Recipients,[{Ref:'MailDomain'}]);
  assert.deepEqual(r.Receipt.Properties.Rule.Actions,[{
    S3Action:{BucketName:{Ref:'RawMail'},ObjectKeyPrefix:'incoming/',TopicArn:{Ref:'Topic'}},
  }]);
  assert.equal(r.Receipt.Properties.Rule.ScanEnabled,true);
  const rawBucket=r.RawMail.Properties;
  const [namespace,scoped,portable]=rawBucket.BucketName['Fn::If'];
  assert.equal(namespace,'FactoryNamespace');
  assert.equal(scoped['Fn::Sub'][0],'factory-${ProjectScope}-r-${Purpose}${StackSuffix}');
  assert.deepEqual(scoped['Fn::Sub'][1].Purpose,{'Fn::If':['UseCompactNames','','mail']});
  assert.deepEqual(Conditions.UseCompactNames,{'Fn::Equals':[{Ref:'FactoryScopedNames'},'compact']});
  assert.deepEqual(Conditions.FactoryNamespace,{'Fn::Not':[{'Fn::Equals':[{Ref:'FactoryScopedNames'},'false']}]});
  for (const environment of ['dev','prod','staging']) {
    const scope='11111111-1111-4111-8111-111111111111-'+environment;
    const names=infrastructureNames(scope,{factoryScopedNames:true});
    const compact=names.templateMode==='compact';
    const bucket=scoped['Fn::Sub'][0].replace('${ProjectScope}',scope)
      .replace('${Purpose}',compact?'':'mail').replace('${StackSuffix}','ab12cd34');
    assert.ok(bucket.length<=63);
    for (const [fn,logs,purpose] of [[r.MailFunction,r.Logs,'mail-inbound'],[r.Sender,r.SenderLogs,'mail-outbound']]) {
      const resolve=value=>value['Fn::If'][1]['Fn::If'][compact?1:2]['Fn::Sub'].replace('${ProjectScope}',scope);
      assert.equal(resolve(fn.Properties.FunctionName),names.lambda(purpose));
      assert.equal(resolve(logs.Properties.LogGroupName['Fn::If'][2]),'/aws/lambda/'+names.lambda(purpose));
    }
  }
  assert.equal(portable['Fn::Sub'][0],'${ResourceNamePrefix}-mail-receipts-${StackSuffix}');
  assert.equal(rawBucket.VersioningConfiguration.Status,'Enabled');
  assert.ok(Object.values(rawBucket.PublicAccessBlockConfiguration).every(value=>value===true));
  assert.ok(rawBucket.LifecycleConfiguration.Rules.some(rule=>rule.Prefix==='incoming/' && rule.ExpirationInDays===30));
  const sesWrite=r.RawMailPolicy.Properties.PolicyDocument.Statement.find(statement=>statement.Sid==='ReceiveFromCompanyRule');
  assert.deepEqual(sesWrite.Principal,{Service:'ses.amazonaws.com'});
  assert.equal(sesWrite.Action,'s3:PutObject');
  assert.deepEqual(sesWrite.Condition,r.TopicPolicy.Properties.PolicyDocument.Statement[0].Condition);
  assert.deepEqual(sesWrite.Resource,{'Fn::Sub':'${RawMail.Arn}/incoming/*'});
  assert.ok(r.Receipt.DependsOn.includes('RawMailPolicy'));
  assert.deepEqual(r.MailFunction.Properties.Environment.Variables.PEROTTINO_MAIL_RAW_BUCKET,{Ref:'RawMail'});
  assert.equal(r.MailFunction.Properties.Environment.Variables.PEROTTINO_MAIL_RAW_PREFIX,'incoming/');
  assert.deepEqual(r.InvokePermission.Properties.SourceArn,{Ref:'Topic'});assert.deepEqual(r.EventPermission.Properties.SourceArn,{Ref:'EventsTopic'});
  assert.equal([r.ClockPermission.Properties.SourceArn['Fn::GetAtt']].flat().join('.'),'OutboxClock.Arn');
  for(const [fn,service] of [[r.MailFunction,'mail-in'],[r.Sender,'mail-out']]) {
    const env=fn.Properties.Environment.Variables;
    assert.equal(env.PEROTTINO_TELEMETRY,'logs');
    assert.equal(env.PEROTTINO_SERVICE,service);
    assert.deepEqual(env.PEROTTINO_FILES_BUCKET,{Ref:'CorporateFilesBucketName'});
    assert.deepEqual(env.PEROTTINO_SCOPE,{Ref:'ProjectScope'});
  }
  assert.equal(Parameters.ExistingDeployment.Default, undefined);
  for (const role of [r.MailRole, r.SenderRole]) {
    const [condition, generated, regional] = role.Properties.RoleName['Fn::If'];
    assert.equal(condition, 'GeneratedRoleNames');
    assert.deepEqual(generated, {Ref:'AWS::NoValue'});
    assert.ok(regional['Fn::Sub'].endsWith('-${AWS::Region}'));
  }
  const source = r.TopicPolicy.Properties.PolicyDocument.Statement[0].Condition.ArnEquals['aws:SourceArn']['Fn::Sub'];
  assert.ok(source[0].endsWith(':receipt-rule/${ReceiptName}'));
  assert.deepEqual(source[1].ReceiptName, r.Receipt.Properties.Rule.Name);
  for (const [resource, property] of [[r.Topic, 'TopicName'], [r.EventsTopic, 'TopicName'], [r.Failures, 'QueueName']]) {
    assert.deepEqual(resource.Properties[property]['Fn::If'].slice(0, 2), ['PreserveExistingNames', {Ref:'AWS::NoValue'}]);
  }
  assert.deepEqual(r.MailFunction.Properties.LoggingConfig.LogGroup, {Ref:'Logs'});
  assert.deepEqual(r.Sender.Properties.LoggingConfig.LogGroup, {Ref:'SenderLogs'});
  const inbound=JSON.stringify(r.MailRole.Properties.Policies);
  assert.match(inbound,/V2#mail-/);assert.doesNotMatch(inbound,/ses:Send|ses:GetEmailIdentity|ecs:RunTask|FACTORY#CONTROL|mail-outbox/);
  assert.match(inbound,/V2#file-history#mail\/attachments\/\*/);
  assert.match(inbound,/V2#file-parts#mail-ingress/);
  const sender=JSON.stringify(r.SenderRole.Properties.Policies);
  assert.doesNotMatch(sender,/RawMail|s3:PutObject|s3:ListBucket|s3:DeleteObject/);
  assert.match(sender,/V2#file-history#/);
  assert.match(sender,/s3:GetObject/);
  assert.match(sender,/ses:SendEmail/);assert.match(sender,/ses:FromAddress/);assert.doesNotMatch(sender,/SendRawEmail|FACTORY#CONTROL/);
  const identityGrants=r.SenderRole.Properties.Policies[0].PolicyDocument.Statement
    .filter(s=>[s.Action].flat().includes('ses:GetEmailIdentity'));
  assert.deepEqual(identityGrants,[{Effect:'Allow',Action:'ses:GetEmailIdentity',
    Resource:{'Fn::Sub':'arn:${AWS::Partition}:ses:${AWS::Region}:${AWS::AccountId}:identity/${MailDomain}'}}]);
  assert.equal(Parameters.EnableFounderSandboxDelivery.Default,'false');
  assert.deepEqual(Conditions.FounderSandboxDelivery,{'Fn::Equals':[{Ref:'EnableFounderSandboxDelivery'},'true']});
  assert.ok(Rules.FounderEnrollmentRequired);
  const founderAddress='{{resolve:secretsmanager:${OwnerMailSecretArn}:SecretString:address}}';
  const conditional=r.SenderRole.Properties.Policies[0].PolicyDocument.Statement
    .find(s=>s['Fn::If']?.[0]==='FounderSandboxDelivery')['Fn::If'];
  assert.deepEqual(conditional[1],{Effect:'Allow',Action:'ses:SendEmail',
    Resource:{'Fn::Sub':'arn:${AWS::Partition}:ses:${AWS::Region}:${AWS::AccountId}:identity/'+founderAddress},
    Condition:{StringLike:{'ses:FromAddress':{'Fn::Sub':'*@${MailDomain}'}},Null:{'ses:Recipients':'false'},
      'ForAllValues:StringEquals':{'ses:Recipients':{'Fn::Sub':founderAddress}}}});
  assert.deepEqual(conditional[2],{Ref:'AWS::NoValue'});
  for(const role of [r.MailRole,r.SenderRole]) {
    const statements=role.Properties.Policies[0].PolicyDocument.Statement;
    const writes=statements.find(s=>s.Action.includes('dynamodb:UpdateItem'));
    const keys=writes.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys'];
    assert.ok(keys.includes('V2#event-id') && keys.includes('V2#company-events'));
    assert.ok(!keys.includes('V2#*'));
    const reads=statements.find(s=>s.Action.includes('dynamodb:GetItem'));
    assert.ok(!reads.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys'].includes('V2#company-events'));
  }
  assert.equal(r.Sender.Properties.ImageConfig.Command[0],'src/company-mail-ses.handler');
  assert.equal([r.Subscription.Properties.RedrivePolicy.deadLetterTargetArn['Fn::GetAtt']].flat().join('.'),'Failures.Arn');
  assert.doesNotMatch(JSON.stringify(r),/AWS::Route53::RecordSet|AWS::SES::ReceiptRuleSet/);
});
