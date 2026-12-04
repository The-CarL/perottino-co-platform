import test from 'node:test';
import assert from 'node:assert/strict';
import { runGitWorker } from '../src/project-git.mjs';
import { handler as build } from '../src/build-lambda.mjs';
import { createEmailIngress } from '../src/email-ingress.mjs';
import { createMailSender } from '../src/company-mail-ses.mjs';
import { createCompanyMail } from '../src/company-mail.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

test('provider operations record confirmed outcomes and safe correlation, including rejected and ambiguous sends',async t=>{
  // Test files run in isolated processes. The runtime singleton is created on first use.
  process.env.PEROTTINO_TELEMETRY='logs';
  process.env.PEROTTINO_SERVICE='git';
  const rows=[],original=process.stdout.write;
  const log=t.mock.method(process.stdout,'write',function(line,...args) {
    if(typeof line!=='string' || !line.startsWith('{"operation":')) return original.call(this,line,...args);
    rows.push(JSON.parse(line));
    return true;
  });
  const privateText='private-sentinel-recipient@example.invalid';
  const ids={projectId:'p-'+'a'.repeat(32),jobId:'j-'+'b'.repeat(32),taskId:'c'.repeat(64),agentId:'ceo'};
  const sha='d'.repeat(40),pr={number:3,url:privateText};
  const git={
    inspectPull:()=>({sha,pr}),
    publishReview:()=>({sha,prNumber:3,state:'APPROVED',url:privateText}),
    confirmMerge:()=>{throw Object.assign(new Error(privateText),{status:409,reason:'review_required'});},
  };
  await runGitWorker({operation:'inspectPull',job:{...ids,files:[{path:privateText,content:privateText}]}},()=>git);
  await runGitWorker({operation:'publishReview',job:{...ids,sha,pr},actors:{reviewerId:'ceo',note:privateText}},()=>git);
  await runGitWorker({operation:'confirmMerge',job:{...ids,sha,pr},actors:{mergedBy:'ceo'}},()=>git);
  await runGitWorker({operation:privateText},()=>git);
  assert.equal(rows[0].commitSha,sha);assert.equal(rows[0].jobId,ids.jobId);assert.equal(rows[0].prNumber,3);
  assert.equal(rows[1].status,'approved');
  assert.equal(rows[2].reason,'review_required');assert.equal(rows[2].Failures,1);
  assert.equal(rows[3].operation,'git.reject');

  const observation={...ids,buildId:'b-'+'b'.repeat(32),commitSha:sha};
  const file={path:'public/index.html',content:privateText};
  await build({template:'static-site-v1',observation,files:[file]});
  await build({template:'static-site-v1',observation,files:[file,{path:'test/example.test.mjs',
    content:"import test from 'node:test'; test('private test name',()=>{});"}]});
  assert.equal(rows[4].reason,'missing_tests');assert.equal(rows[4].projectId,ids.projectId);
  assert.equal(rows[5].testsPassed,1);assert.equal(rows[5].buildId,observation.buildId);

  const domain='example.org',topicArn='inbound-topic',configurationSet='test-set';
  const records=makeSqliteRecords({filename:':memory:'});t.after(()=>records.close());
  const person={id:'ceo',handle:'mara',role:'CEO',desiredState:'active'};
  const store={employee:async()=>person,listEmployees:async()=>[person]};
  const mail=createCompanyMail({records,store,domain,externalEnabled:true});
  const sns=(item)=>({Records:[{EventSource:'aws:sns',Sns:{TopicArn:topicArn,Message:JSON.stringify(item)}}]});
  const received=sns({notificationType:'Received',receipt:{recipients:['mara@'+domain],
    virusVerdict:{status:'PASS'},spamVerdict:{status:'PASS'},spfVerdict:{status:'PASS'}},
    mail:{source:privateText,messageId:'private-provider-id'},
    content:Buffer.from('From: '+privateText+'\r\nSubject: '+privateText+'\r\n\r\n'+privateText).toString('base64')});
  await createEmailIngress({mail,store,domain,topicArn})(received);
  assert.equal(rows.at(-1).operation,'mail.ingress');assert.match(rows.at(-1).messageId,/^[a-f0-9]{64}$/);
  const sender=transport=>createMailSender({records,store,domain,configurationSet,topicArn,transport});
  const send=rid=>mail.execute('ceo','mail.send',{requestId:rid,to:privateText,subject:privateText,text:privateText});
  const clock={operation:'dispatch'};
  const sent=await send('successful');
  await sender({isReady:async()=>false})(clock);
  assert.equal(rows.at(-1).reason,'sender_unready');assert.equal(rows.at(-1).messageId,sent.messageId);
  await sender({send:async()=>({providerId:'secret-provider-id'})})(clock);
  assert.equal(rows.at(-1).status,'sent');assert.equal(rows.at(-1).attempt,1);
  await sender({})(sns({eventType:'Delivery',mail:{source:'mara@'+domain,destination:[privateText],messageId:'secret-provider-id',
    tags:{'company-mail-id':[sent.messageId],'ses:configuration-set':[configurationSet]}}}));
  assert.equal(rows.at(-1).operation,'mail.receipt');assert.equal(rows.at(-1).status,'delivered');
  await send('ambiguous');
  await sender({send:()=>{throw new Error(privateText);}})(clock);
  assert.equal(rows.at(-1).status,'uncertain');assert.equal(rows.at(-1).Failures,1);
  const before=rows.length;
  await sender({})(clock);
  assert.equal(rows.length,before);
  log.mock.restore();
  assert.doesNotMatch(JSON.stringify(rows),/private-|secret-provider-id|example\.org|_aws/);
});
