import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { hashPassword } from '../src/auth.mjs';
import { createCloudHandler } from '../src/cloud-api.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { createCompanyMail } from '../src/company-mail.mjs';
import { eventRows, withEmployeeTurn } from '../src/company-events.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { observeNativeTurn } from '../src/native-activity.mjs';

async function ownerPortal(t,company) {
  const origin='https://owner.example.test';
  const password='local synthetic owner';
  const passwordHash=await hashPassword(password);
  const handle=createCloudHandler({company,publicOrigin:origin,readOwner:async()=>({username:'owner',passwordHash})});
  const browser=await chromium.launch({executablePath:process.env.PEROTTINO_CHROMIUM_PATH || undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage({locale:'en-US',viewport:{width:1250,height:840},
    extraHTTPHeaders:{authorization:'Basic '+Buffer.from('owner:'+password).toString('base64')}});
  page.setDefaultTimeout(7500);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if (url.origin!==origin) return route.abort();
    const result=await handle({version:'2.0',rawPath:url.pathname,rawQueryString:url.search.slice(1),body:req.postData(),
      headers:{...await req.allHeaders(),host:url.hostname},requestContext:{domainName:url.hostname,http:{method:req.method(),sourceIp:'192.0.2.1'}}});
    await route.fulfill({status:result.statusCode,headers:result.headers,body:result.body});
  });
  const button = name=>page.getByRole('button',{name,exact:typeof name==='string'});
  const fits = async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
    ![...document.querySelectorAll('dialog[open]')].some(dialog=>dialog.scrollWidth>dialog.clientWidth)));
  return {origin,page,errors,button,fits};
}

test('Payment methods separates shared checkout metadata from private requests, including after a failed refresh',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const people=[{id:'ceo',name:'Lee',handle:'lee',role:'Chief',desiredState:'active'}];
  const store={listEmployees:()=>people,employee:id=>people.find(person=>person.id===id)};
  const name='/factory/'+'x'.repeat(60)+'/projects/finance/checkout';
  const consoleUrl='https://us-east-1.console.aws.amazon.com/secretsmanager/secret?name='+encodeURIComponent(name)+'&region=us-east-1';
  let state='awaiting_value';
  const paymentSlots={shared:async()=>({state,name,consoleUrl})};
  const company=createCompanyService({records,store,adapters:{paymentSlots}});
  await company.execute('ceo','payment.request',{requestId:'office',reason:'Print supplies'});
  const {page,origin,button,errors,fits}=await ownerPortal(t,company);
  const calls=[];
  await page.route('**/api/company/payment.shared',route=>{
    calls.push(route.request().postDataJSON());
    if (state==='error') return route.fulfill({status:503,json:{error:'Private diagnostic'}});
    return route.fallback();
  });
  await page.goto(origin+'/chat#settings?tab=payments');
  const shared=page.locator('section.panel').filter({hasText:'Shared checkout'});
  const link=shared.getByRole('link',{name:'Open in Secrets Manager'});
  await shared.getByText('Setup required',{exact:true}).waitFor();
  assert.match(await shared.innerText(),/edit the blank card template under Secret value/);
  assert.match(await shared.innerText(),/Never store a card security code or PIN/);
  assert.equal(await shared.getByText('Value stored',{exact:true}).count(),0);
  await shared.getByText(name,{exact:true}).waitFor();
  assert.equal(await link.getAttribute('href'),consoleUrl);
  assert.equal(await link.getAttribute('rel'),'noopener noreferrer');
  assert.match(await shared.innerText(),/Every employee can read this secret before CFO approval. Only the owner should set or rotate it/);
  assert.equal(await shared.locator('input,textarea').count(),0);
  await fits();
  await page.setViewportSize({width:375,height:812});
  for (const [step,label] of [['configured','Value stored'],['error','Status unavailable'],
    ['unprovisioned','Not deployed'],['local','Local simulation']]) {
    state=step;
    await button('Refresh status').click();
    await shared.getByText(label,{exact:true}).waitFor();
    await fits();
    if (step==='configured') {
      await link.waitFor();
      assert.match(await shared.innerText(),/does not verify the payment method or authorize a purchase/);
    } else {
      assert.equal(await link.count(),0);
      assert.ok(!(await shared.innerText()).includes(name));
    }
    if (step==='error') {
      assert.ok(!(await page.locator('body').innerText()).includes('Private diagnostic'));
      await button(/Print supplies/).click();
      await button('Approve request').waitFor();
      await page.keyboard.press('Escape');
    }
  }
  assert.deepEqual(calls,[{},{},{},{},{}]);
  assert.deepEqual(errors,[]);
});

test('owner can explicitly enroll and revoke a trusted direct mailbox from Settings',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const people=[{id:'ceo',name:'Lee',handle:'lee',role:'Chief',desiredState:'active'}];
  const store={listEmployees:()=>people,employee:id=>people.find(person=>person.id===id)};
  const company=createCompanyService({records,store,adapters:{mail:{domain:'company.invalid'}}});
  const {origin,page,button,fits,errors}=await ownerPortal(t,company);
  await page.goto(origin+'/chat#settings?tab=senders');
  await button('Add trusted sender').click();
  const address='owner@provider.example';
  await page.getByLabel('Email address').fill(address);
  await button('Trust sender').click();
  assert.deepEqual((await company.execute('owner','mail.trust.get',{})).senders,[]);
  await page.getByRole('checkbox').check();
  await button('Trust sender').click();
  await button('Revoke '+address).waitFor();
  await fits();
  await button('Revoke '+address).click();
  await button('Revoke sender').click();
  await page.getByText('No trusted direct senders.').waitFor();
  assert.deepEqual(await company.execute('owner','mail.trust.get',{}),{version:2,senders:[]});
  const mailbox=createCompanyMail({domain:'company.invalid',records,store});
  await mailbox.receive({employeeId:'ceo',providerId:'ordinary',to:'lee@company.invalid',
    from:address,subject:'Maintenance request',text:'Untrusted request'});
  await page.goto(origin+'/chat#mail?employeeId=ceo');
  await button(/Maintenance request/).click();
  await page.getByText(/cannot authorize work/).waitFor();
  await button('Confirm direction by DM').click();
  await page.locator('#messageText').waitFor();
  assert.equal(await page.locator('#messageText').inputValue(),'');
  assert.equal((await company.execute('owner','conversations.list',{})).conversations.length,1);
  assert.deepEqual(errors,[]);
});

test('the employee profile shows only audited, escaped notebook snapshots and the owner can follow delivery receipts',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const people=['ceo','dev'].map(id=>({id,handle:id,name:id==='dev' ? 'Dev Worker' : 'Riley Chen',
    role:'Employee',desiredState:'active',managerId:id==='dev' ? 'ceo' : null}));
  const store={listEmployees:()=>people,employee:id=>people.find(person=>person.id===id)};
  const saved=new Map();
  const blobs={put:(id,data)=>saved.set(id,data),get:id=>saved.get(id)};
  const company=createCompanyService({records,store,adapters:{blobs}});
  const read=(actor='owner',args={})=>company.execute(actor,'admin.notebook',{employeeId:'dev',...args});
  const save=(expectedVersion,text)=>company.execute('dev','worker.checkpoint.save',{expectedVersion,
    contentBase64:gzipSync(JSON.stringify({format:1,files:[['scratch.md','unrelated notes'],['WORKSPACE.md',text]]})).toString('base64')});
  for (const employee of people) await assert.rejects(read(employee.id),{status:403});
  await assert.rejects(read('owner',{path:'scratch.md'}),{status:400});
  await assert.rejects(read('owner',{employeeId:'missing'}),{status:404});
  assert.equal((await read()).notebook.present,false);
  const note='Plan for Tuesday\n<img src=x> '+ 'x'.repeat(280);
  await save(0,note);
  const result=await read();
  assert.equal(result.notebook.text,note);
  assert.doesNotMatch(JSON.stringify(result),/unrelated notes|contentBase64|sha256|scratch\.md/);
  const audit=(await records.list('company-events')).items.filter(event=>event.kind==='admin.notebook.read');
  assert.equal(audit.length,2);
  assert.ok(audit.every(event=>event.actor==='owner' && event.employeeId==='dev'));
  assert.doesNotMatch(JSON.stringify(audit),/Tuesday|unrelated notes/);
  const denied=createCompanyService({records:{...records,transact:async()=>false},store,
    adapters:{blobs:{get:async()=>assert.fail('Read without a successful audit')}}});
  await assert.rejects(denied.execute('owner','admin.notebook',{employeeId:'dev'}),{status:503,message:/record access/});

  const {origin,page,button,fits,errors}=await ownerPortal(t,company);
  await page.goto(origin+'/chat#agenda?employeeId=dev');
  const notes=page.locator('.employee-notebook');
  await notes.getByText(/Snapshot 1/).waitFor();
  assert.equal(await notes.locator('pre').textContent(),note);
  assert.equal(await notes.locator('img,textarea,input,a').count(),0);
  await fits();
  await page.setViewportSize({width:360,height:740});
  await fits();
  await save(1,'');
  await button('Refresh saved notebook').click();
  await notes.getByText('The saved notebook is empty.').waitFor();
  await save(2,'a'.repeat(65535)+'🌎');
  await button('Refresh saved notebook').click();
  await notes.getByText(/Excerpt from the beginning/).waitFor();
  assert.equal((await notes.locator('pre').textContent()).length,65535);
  await fits();
  saved.clear();
  await button('Refresh saved notebook').click();
  await notes.getByText(/Saved notes are unavailable/).waitFor();
  assert.equal(await notes.locator('pre').count(),0);

  const {conversation}=await company.execute('ceo','conversations.dm',{peerId:'dev'});
  const {message}=await company.execute('ceo','messages.post',{conversationId:conversation.id,requestId:'updates',text:'Ready to publish.'});
  await page.goto(origin+'/chat#chat');
  const card=page.locator('[data-feed-id="'+message.id+'"]');
  await card.getByText('Queued · Dev Worker').click();
  await card.getByText('Queued',{exact:true}).waitFor();
  const {delivery}=await company.execute('dev','deliveries.claim',{workerId:'resident'});
  await card.getByText('Refresh delivery').click();
  await card.getByText('Worker claimed').waitFor();
  await company.execute('dev','deliveries.ack',{conversationId:conversation.id,messageId:message.id,token:delivery.token});
  await card.getByText('Refresh delivery').click();
  await card.getByText('Processing completed').waitFor();
  assert.equal(await card.getByText('Turn input',{exact:true}).count(),0);
  await fits();
  assert.deepEqual(errors,[]);
});

test('Activity separates shell exits from observed AWS requests and opens the employee decision on demand',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const people=[
    {id:'ceo',handle:'lee',name:'Lee Howard',role:'Founder liaison',desiredState:'active'},
    {id:'dev',handle:'cam',name:'Cam Voss',role:'Product engineer',managerId:'ceo',desiredState:'active'},
  ];
  const company=createCompanyService({records,store:{listEmployees:()=>people,employee:id=>people.find(p=>p.id===id)}});
  const turnId='b'.repeat(64),requestId=randomUUID();
  const failedRequest='User: arn:aws:sts::000000000000:assumed-role/private-test-role/session is not authorized to perform: '+
    'logs:CreateLogGroup on resource: arn:aws:logs:us-east-1:000000000000:log-group:private-test-group '+
    'because no identity-based policy allows it. Request ID: '+requestId;
  const cmd='aws cloudformation describe-stack-events --stack-name private-test-stack';
  const events=[];
  for(const [id,command,exit_code,aggregated_output] of [
    ['a',cmd,0,failedRequest+'\nAccessDenied: is not authorized to perform: s3:GetObject on resource: *'],
    ['b',cmd,0,failedRequest],
    ['c','npm test',127,'command not found private-test-output'],
  ]) {
    const item={type:'command_execution',command,id};
    events.push({type:'item.started',item},
      {type:'item.completed',item:{...item,status:'completed',exit_code,aggregated_output}});
  }
  events.push({type:'item.started',item:{type:'command_execution',command:'git push',id:'open'}});
  const stream={runStreamed:async()=>({events})};
  await observeNativeTurn(stream,'',{},event=>company.execute('dev','activity.record',{turnId,...event}));
  await withEmployeeTurn('dev',turnId,()=>company.execute('dev','agenda.save',{
    requestId:'follow-up',expectedRevision:0,focus:'Review deployment',goals:[],tasks:[],nextWakeAt:null,
    decision:'Review the policy',reason:'Check which rule applied.',evidence:['Review reference A']}));
  await withEmployeeTurn('dev',turnId,async()=>{
    const base={status:'succeeded',activity:'workspace',trigger:'pulse',inputTokens:3,outputTokens:7,
      cachedInputTokens:0,cacheWriteInputTokens:0,model:'us.openai.gpt-6.2-sol'};
    const parentCallId=randomUUID();
    await company.execute('dev','cost.record',{...base,usageKind:'direct',callId:parentCallId});
    await company.execute('dev','cost.record',{...base,usageKind:'subagent',callId:randomUUID(),parentCallId,
      helperRef:'abcdef12'.repeat(3),startedMs:Date.now()-100,finishedMs:Date.now()});
  });
  const {origin,page,errors,button,fits}=await ownerPortal(t,company);
  await page.goto(origin+'/chat#activity');
  const summary=page.locator('.activity-counts');
  const search=page.getByLabel('Search loaded events');
  const rows=page.locator('#content .event');
  const view=async name=>{
    await page.getByRole('link',{name,exact:true}).click();
    await page.locator('#content:not([aria-busy]) .activity-views [aria-current=page]').filter({hasText:name}).waitFor();
  };
  await button('Decision and evidence').waitFor();
  assert.match(await summary.innerText(),/1 shell failure/);
  assert.match(await summary.innerText(),/1 unknown shell outcome/);
  assert.match(await summary.innerText(),/3 denials observed/);
  assert.match(await summary.innerText(),/1 distinct request ID/);
  assert.match(await summary.innerText(),/1 repeat sighting/);
  assert.match(await summary.innerText(),/1 without an ID/);
  assert.doesNotMatch((await rows.allTextContents()).join(' '),/private-test|Review the policy|Review reference/);
  await button('Decision and evidence').click();
  await page.locator('#dialog').getByText('Check which rule applied.').waitFor();
  await page.locator('#dialog').getByText('Review reference A').waitFor();
  await page.locator('#dialog-close').click();
  await fits();
  await view('Failed commands');
  await page.getByText('Command not found',{exact:true}).waitFor();
  assert.equal(await rows.count(),1);
  assert.match(await rows.innerText(),/npm test[\s\S]*Exit code 127/);
  await view('Shell commands');
  const reported=rows.filter({hasText:'2 AWS denials observed'});
  await reported.waitFor();
  assert.match(await reported.innerText(),/Exit code 0[\s\S]*\d+ ms/);
  // Existing deployments can retain historical denials from the former API path.
  await records.transact(eventRows('aws.denied',{actor:'ceo',employeeId:'ceo',status:'denied',
    action:'iam:PassRole',apiAction:'ecs:CreateService',actionSource:'iam',reasonCode:'access_denied',
    awsRequestId:'aws-0123456789abcdef'},randomUUID()));
  await view('AWS permission failures');
  await page.getByRole('heading',{name:'AWS permission failures'}).waitFor();
  await page.getByText('AWS request ID unavailable').waitFor();
  await search.fill('ecs:CreateService');
  assert.match(await rows.innerText(),/iam:PassRole/);
  assert.match(await rows.innerText(),/IAM action from the error message/);
  assert.match(await rows.innerText(),/blocking policy is unknown/);
  assert.match(await rows.innerText(),/Request fingerprint aws-/);
  await search.fill('worker.ecs.service');
  assert.equal(await rows.count(),1);
  assert.match(await rows.innerText(),/Related requirement worker\.ecs\.service/);
  await rows.getByText('Diagnostics').click();
  assert.match(await rows.innerText(),/Access path\s+employee-api/);
  await search.fill('employee-api');
  assert.equal(await rows.count(),1);
  assert.equal(await rows.getByRole('link',{name:'View command'}).count(),0);
  await search.fill(requestId.toUpperCase());
  assert.equal(await rows.count(),2);
  await search.fill('S3:GETOBJECT');
  assert.match(await rows.innerText(),/Resource scope \*/);
  await search.fill('private-test-output');
  await page.getByText('No matching events loaded.').waitFor();
  await search.fill('logs:CreateLogGroup');
  const row=rows.first();
  assert.match(await row.innerText(),/aws cloudformation describe-stack-events · shell succeeded · exit 0/);
  await page.setViewportSize({width:360,height:720});
  await row.getByText('Diagnostics').click();
  assert.match(await row.innerText(),/assumed-role/);
  assert.match(await row.innerText(),/Caller fingerprint\s+aws-[0-9a-f]{16}/);
  assert.doesNotMatch(await row.innerText(),/private-test/);
  await fits();
  await search.fill('s3:GetObject');
  await row.getByRole('link',{name:'View command'}).click();
  await page.getByRole('heading',{name:'Command history'}).waitFor();
  await page.getByText('Exit code 0',{exact:true}).waitFor();
  assert.equal(await rows.count(),4);
  assert.match(await summary.innerText(),/2 denials observed/);
  assert.match(await summary.innerText(),/0 shell failures/);
  assert.equal(await rows.getByRole('link',{name:'View command'}).count(),0);
  await fits();
  await view('Shell commands');
  assert.equal(await rows.count(),2);
  await page.getByRole('link',{name:'View turn'}).click();
  await page.getByText('Showing one employee turn.').waitFor();
  await page.getByText('Model calls · 1 direct · 1 helper').click();
  await page.getByText('Cam Voss · Helper abcdef12').waitFor();
  await page.getByText('Current dependencies and next wake').waitFor();
  await fits();
  await view('Failed commands');
  await page.getByText('Exit code 127',{exact:true}).waitFor();
  assert.equal(new URLSearchParams(page.url().split('?')[1]).get('turnId'),turnId);
  await fits();
  assert.deepEqual(errors,[]);
});

test('owner can trace work, inspect unread counts without claiming messages, and publish scoped work settings',async t=>{
  const records = makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const people = [
    {id:'ceo',handle:'lee',name:'Lee Howard',role:'Founder liaison',desiredState:'active'},
    {id:'dev',handle:'cam',name:'Cam Voss',role:'Product engineer',managerId:'ceo',desiredState:'active'},
  ];
  const company = createCompanyService({records,
    adapters:{modelIds:['model-a','model-b']},
    store:{listEmployees:()=>people,employee:id=>people.find(person=>person.id===id)}});
  const owner = (op,input)=>company.execute('owner',op,input);
  const {conversation} = await owner('conversations.dm',{peerId:'dev'});
  await owner('messages.post',{conversationId:conversation.id,text:'Private request body',requestId:'dm'});
  await company.execute('dev','agenda.save',{
    requestId:'waiting',expectedRevision:0,state:'waiting',nextAction:'Check the customer confirmation',
    focus:'Rehearse account recovery',goals:['Support returning users'],tasks:['Verify email'],
    acceptanceCriteria:['Two people can sign in independently'],nextActivity:'review',
    waitOwner:'ceo',waitReason:'Needs a second account',waitEvidence:'Waiting for a test address',
    nextWakeAt:Date.now()-120_000,decision:'Request access',reason:'The second user must be distinct.',
  });
  const turn = 'a'.repeat(64), another = 'b'.repeat(64);
  for (const [i,event] of [
    {actor:'dev',kind:'turn.started',turnId:turn},
    {actor:'dev',kind:'native.shell',action:'git.commit',turnId:turn,status:'succeeded'},
    {actor:'ceo',kind:'turn.started',turnId:another},
    {actor:'ceo',kind:'turn.deferred',turnId:another,reasonCode:'retry_limit',status:'failed'},
  ].entries()) assert.ok(await records.transact(eventRows(event.kind,event,i+1,Date.now()-60_000+i*6000)));

  const {origin,page,errors,button,fits}=await ownerPortal(t,company);
  await page.goto(origin+'/chat#dashboard');
  await button(/1 Needs attention/).click();
  assert.equal(await page.locator('.agenda-summary').count(),1);
  await page.getByText('Overdue check').waitFor();
  await page.getByText('Needs a second account').waitFor();
  await button('Check unread').click();
  const unread = page.getByRole('table',{name:'Unread messages'});
  await unread.getByRole('row',{name:/Cam Voss 1 0 0/}).waitFor();
  assert.doesNotMatch(await page.locator('#dialog').innerText(),/Private request body/);
  await button('Check again').click();
  await unread.getByRole('row',{name:/Cam Voss 1 0 0/}).waitFor();
  await page.locator('#dialog-close').click();
  await page.getByRole('link',{name:'Cam Voss'}).click();
  await page.getByText('Two people can sign in independently').waitFor();
  await page.getByRole('link',{name:'Turn timeline'}).click();
  await page.locator('.turn-detail .details').getByText('git.commit').waitFor();
  assert.equal(await page.locator('.turn-row').count(),1);
  await page.getByLabel('Employee',{exact:true}).selectOption('');
  await button(/Lee Howard.*Deferred/).waitFor();
  await page.setViewportSize({width:360,height:740});
  await fits();
  await button(/Cam Voss.*Observed/).click();
  await page.getByRole('link',{name:'View turn'}).click();
  await page.getByText('Showing one employee turn.').waitFor();
  await page.getByText('Git commit',{exact:true}).waitFor();

  await page.goto(origin+'/chat#settings');
  await button('Edit configuration').click();
  const modal = page.locator('#dialog');
  await fits();
  const field = name=>modal.getByLabel(name,{exact:true});
  assert.equal(await field('Maximum steps per pulse').getAttribute('max'),'500');
  assert.equal(await field('Maximum steps per pulse').getAttribute('placeholder'),'Default · 500');
  for (const key of ['DM','Email','Group']) assert.equal(
    await field(key+' polling interval (seconds)').getAttribute('placeholder'),'Default · 15');
  await field('DM polling interval (seconds)').fill('10');
  await field('Email polling interval (seconds)').fill('12');
  await field('Group polling interval (seconds)').fill('20');
  await field('Maximum steps per pulse').fill('240');
  await field('Check inboxes during work').selectOption('false');
  await field('Engineering model').selectOption('model-b');
  await field('Engineering effort').selectOption('xhigh');
  await button('Publish configuration').click();
  await modal.getByText('Enable xhigh for a verified Bedrock profile first.').waitFor();
  await modal.getByRole('checkbox',{name:'model-b'}).check();
  await button('Publish configuration').click();
  await modal.waitFor({state:'hidden'});
  const config = await owner('settings.get',{scope:'company'});
  assert.deepEqual(config.settings,{pulseSeconds:10,emailPollSeconds:12,groupPollSeconds:20,maxSteps:240,
    inboxAwareness:false,engineeringModelId:'model-b',engineeringReasoningEffort:'xhigh',xhighModelIds:['model-b']});
  await button('Edit configuration').click();
  await field('DM polling interval (seconds)').clear();
  await button('Publish configuration').click();
  await modal.waitFor({state:'hidden'});
  const {settings} = await owner('settings.effective',{employeeId:'dev'});
  assert.equal(settings.pulseSeconds,15);
  assert.equal(settings.emailPollSeconds,12);
  await fits();

  // A subagent can report its turn before the employee's decision is complete.
  const callId=randomUUID();
  const usage=(id,input)=>company.execute(id,'cost.record',{callId:randomUUID(),model:'us.openai.gpt-6.2-sol',
    trigger:'pulse',activity:'workspace',status:'succeeded',...(input.cachedInputTokens===0 && {cacheWriteInputTokens:0}),...input});
  await usage('dev',{usageKind:'subagent',parentCallId:callId,inputTokens:0,outputTokens:500_000,cachedInputTokens:0});
  await page.goto(origin+'/chat#settings?tab=costs');
  await button('View usage').click();
  const report=page.locator('.usage-report');
  const metrics=report.locator('.usage-totals dd');
  await report.locator('p').filter({hasText:'Estimated cost covers 1 of 1 subagent turn.'}).waitFor();
  assert.deepEqual(await metrics.allTextContents(),['None','500,000Est. $5.50','500,000Est. $5.50']);
  await fits();
  assert.ok(await report.evaluate(node=>node.scrollWidth<=node.clientWidth));

  await usage('dev',{usageKind:'direct',callId,inputTokens:1_000_000,outputTokens:0,cachedInputTokens:0});
  await page.setViewportSize({width:1250,height:840});
  await button('View usage').click();
  await report.getByText('Estimated cost covers 1 of 1 decision and 1 of 1 subagent turn.',{exact:true}).waitFor();
  const amounts=['1,000,000Est. $2.20','500,000Est. $5.50','1,500,000Est. $7.70'];
  assert.deepEqual(await metrics.allTextContents(),amounts);
  const rows=report.getByRole('table',{name:'Model usage by employee'}).locator('tbody tr');
  const cam=rows.filter({hasText:'Cam Voss'});
  assert.deepEqual((await cam.locator('td').allTextContents()).slice(0,3),amounts);
  await fits();

  await usage('ceo',{usageKind:'direct',partial:true,status:'failed'});
  await usage('ceo',{model:'us.openai.gpt-6-astra',inputTokens:123,outputTokens:12});
  await button('View usage').click();
  const warning=report.locator('.error');
  await warning.waitFor();
  assert.match(await warning.innerText(),/traces were incomplete.*Older records.*1 turn lacked token counts.*1 turn had no matching rate/);
  const older=rows.filter({hasText:'Lee Howard'});
  assert.match(await older.locator('td').first().innerText(),/135.*Estimate unavailable/s);
  assert.match(await older.locator('td').nth(1).innerText(),/Unknown/);
  await page.setViewportSize({width:360,height:740});
  await report.getByText('Coverage and provisional rates').click();
  await report.getByText('Input tokens',{exact:true}).waitFor();
  assert.ok(await report.evaluate(node=>node.scrollWidth<=node.clientWidth));
  await fits();
  assert.deepEqual(errors,[]);
});

test('owner tracks the latest decision, separate evidence and reason for waking native employees',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const people=[
    {id:'ceo',handle:'lee',name:'Lee Howard',role:'Founder liaison',desiredState:'active'},
    {id:'dev',handle:'cam',name:'Cam Voss',role:'Product engineer',managerId:'ceo',desiredState:'active'},
  ];
  const store={listEmployees:()=>people,employee:id=>people.find(p=>p.id===id)};
  const company=createCompanyService({records,store});
  const save=(id,revision,input)=>company.execute(id,'agenda.save',{
    requestId:id+'-observation-'+revision,expectedRevision:revision,eventDriven:true,focus:'Storefront',goals:[],tasks:[],
    nextWakeAt:null,reason:'Review the build.',...input,
  });
  const {agenda:first}=await save('dev',0,{decision:'Checked guest access.',state:'standby',
    evidence:['Smoke test '+ 'x'.repeat(220),'customers.md']});
  const question={managerId:'ceo',messageId:'question',conversationId:'dm',askedAt:Date.now()};
  const {agenda:second}=await save('dev',1,{decision:'Asked about the launch date.',
    waitingForDirection:question,evidence:['dm','question']});
  await save('ceo',0,{decision:'Released the preview.',state:'standby'});
  const replacement=createCompanyService({records,store});
  const report=async actor=>(await replacement.execute(actor,'agenda.summaries',{employeeIds:['dev']})).agendas[0];
  const summary=await report('owner');
  assert.equal(summary.eventDriven,true);
  assert.equal(summary.lastDecision.at,second.updatedAt);
  assert.equal(summary.lastEvidence.at,first.updatedAt);
  assert.equal(summary.lastEvidence.revision,1);
  assert.equal(summary.lastEvidence.count,2);
  assert.ok(summary.lastEvidence.preview.length<=140);
  const manager=await report('ceo');
  for(const key of ['lastDecision','lastEvidence','eventDriven','waitingForDirection']) assert.ok(!(key in manager));
  assert.doesNotMatch(JSON.stringify(manager),/Smoke test|customers\.md|launch date/);
  const {origin,page,errors,button,fits}=await ownerPortal(t,replacement);
  await page.goto(origin+'/chat#dashboard');
  const dev=page.locator('.agenda-summary').filter({hasText:'Cam Voss'});
  const chief=page.locator('.agenda-summary').filter({hasText:'Lee Howard',hasNotText:'Cam Voss'});
  await chief.getByText('Quiet until a message arrives').waitFor();
  assert.doesNotMatch(await chief.innerText(),/evidence|verified/i);
  await dev.getByText('Last decision').waitFor();
  await dev.getByText('On reply or a new message').waitFor();
  await dev.getByText('Waiting for direction from Lee Howard').waitFor();
  await dev.getByText('Employee evidence').waitFor();
  assert.doesNotMatch(await dev.innerText(),/verified|Next initiative|Next check/i);
  await page.setViewportSize({width:360,height:740});
  await fits();
  await button(/Smoke test/).click();
  await page.locator('#dialog').getByText('customers.md').waitFor();
  await page.locator('#dialog').getByText('Checked guest access.').waitFor();
  await fits();
  await page.locator('#dialog-close').click();
  await dev.getByRole('link',{name:'Cam Voss'}).click();
  const focus=page.locator('.agenda-detail');
  await focus.getByText('Event-driven').waitFor();
  await focus.getByText('On reply or a new message').waitFor();
  await fits();
  await save('dev',2,{decision:'Confirm the deployment before retrying.',waitingForDirection:null,
    deferral:{turnId:'e'.repeat(64),reasonCode:'retry_limit'},evidence:['pending operation'],nextWakeAt:Date.now()+60_000});
  await page.goto(origin+'/chat#dashboard');
  await button(/1 Needs attention/).click();
  await dev.getByText('Deferred',{exact:true}).waitFor();
  await dev.getByText('3 attempts failed. Review the recovery note.').waitFor();
  await dev.getByText(/Reminder .* or an earlier message/).waitFor();
  await dev.getByRole('button',{name:/Smoke test/}).waitFor();
  assert.doesNotMatch(await dev.innerText(),/pending operation/);
  await fits();
  assert.deepEqual(errors,[]);
});

test('an interrupted delivery shows retry progress in the dashboard and clears on recovery',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const people=[
    {id:'ceo',handle:'lee',name:'Lee Howard',role:'Founder liaison',desiredState:'active'},
    {id:'dev',handle:'cam',name:'Cam Voss',role:'Product engineer',managerId:'ceo',desiredState:'active'},
  ];
  const store={listEmployees:()=>people,employee:id=>people.find(p=>p.id===id)};
  const company=createCompanyService({records,store});
  const run=(op,args)=>company.execute('dev',op,args);
  const id='a'.repeat(64);
  await run('journal.get',{id,expectedRevision:0,source:{channel:'timer'}});
  const failure={id,kind:'pulse',attemptId:'private-id'};
  const {entry}=await run('journal.fail',failure);
  await run('journal.fail',failure);
  const replacement=createCompanyService({records,store});
  const summary=async actor=>(await replacement.execute(actor,'agenda.summaries',{employeeIds:['dev']})).agendas[0];
  const pending=await summary('owner');
  assert.deepEqual(pending.recoveries,[{turnId:id,channel:'timer',failures:1,retryAt:entry.retryAt}]);
  assert.ok(!('recoveries' in await summary('ceo')));
  const {events}=await company.execute('owner','activity.timeline',{kind:'turn.interrupted',turnId:id});
  assert.equal(events.length,1);
  assert.doesNotMatch(JSON.stringify([events,pending]),/private-id/);
  const {origin,page,errors,button,fits}=await ownerPortal(t,replacement);
  await page.goto(origin+'/chat#dashboard');
  await button(/1 Needs attention/).click();
  const row=page.locator('.agenda-summary');
  await row.getByText('Turn interrupted',{exact:true}).waitFor();
  await row.getByText(/1 of 3 attempts failed/).waitFor();
  await row.getByText('Unresolved browser actions',{exact:true}).waitFor();
  assert.doesNotMatch(await row.innerText(),/Quiet until/);
  await page.setViewportSize({width:360,height:740});
  await fits();
  await row.getByRole('link',{name:'Cam Voss'}).click();
  await page.locator('.agenda-detail').getByText(/1 of 3 attempts failed/).waitFor();
  await page.getByRole('link',{name:'Turn timeline'}).click();
  await button(/Cam Voss.*Interrupted/).waitFor();
  await withEmployeeTurn('dev',id,()=>run('agenda.save',{requestId:'recovered',expectedRevision:0,focus:'Complete',goals:[],tasks:[],
    state:'standby',eventDriven:true,nextWakeAt:null,reason:'Finished the work.',decision:'Complete'}));
  assert.ok(!('recoveries' in await summary('owner')));
  await page.reload();
  await button(/Cam Voss.*Recovered/).waitFor();
  await page.goto(origin+'/chat#dashboard');
  await button(/0 Needs attention/).waitFor();
  await page.getByText('Quiet until a message arrives').waitFor();
  await fits();
  assert.deepEqual(errors,[]);
});

test('owner sees suspension, checks, decisions, effective configuration and partial spend across the console',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const people=[
    {id:'ceo',handle:'lee',name:'Lee Howard',role:'CEO',desiredState:'active'},
    {id:'dev',handle:'cam',name:'Cam Voss',role:'Engineer',managerId:'ceo',desiredState:'active'},
  ];
  const state={version:1,suspended:true,enabled:true,local:true,release:'abcd',runtime:'codex',
    integrations:{writer:true,reviewer:false,mail:true,deploy:true,login:false}};
  let broken=false;
  const list=records.list;
  records.list=async (pk,opts)=>{
    if(broken&&pk==='inbox-health#chat')throw Error('Read unavailable');
    return list(pk,opts);
  };
  const modelIds=['us.openai.gpt-6.2-sol','us.openai.gpt-6-astra'];
  const company=createCompanyService({records,employeeLimit:3,adapters:{modelIds},
    store:{listEmployees:()=>people,reorgSnapshot:()=>({people,version:1}),employee:id=>people.find(p=>p.id===id),getPulse:()=>({at:Date.now(),summary:'idle'})},
    operations:{status:()=>state,setSuspended:({suspended,expectedVersion})=>{
      assert.equal(expectedVersion,state.version++);
      state.suspended=suspended;
      return {suspended};
    }}});
  await company.execute('dev','payment.request',{requestId:'expense',reason:'Subscription to a testing service.'});
  for(const model of modelIds)await company.execute('dev','cost.record',{model,callId:randomUUID(),
    inputTokens:1_000_000,cachedInputTokens:0,outputTokens:0,status:'succeeded',activity:'standby',trigger:'pulse'});
  const {origin,page,errors,button,fits}=await ownerPortal(t,company);
  const modal=page.locator('#dialog');
  const visit=hash=>page.goto(origin+'/chat#'+hash);
  const see=text=>page.getByText(text,{exact:true}).first().waitFor();
  await visit('dashboard');
  await see('Company suspended · 0 able to work');
  await see('1 awaiting action');
  assert.deepEqual(await page.getByText(/Incomplete ·/).allTextContents(),[]);
  assert.equal(await button(/Needs attention/).textContent(),'0Needs attention');
  assert.equal(await button(/Suspended/).textContent(),'2Suspended');
  await page.getByText(/checks outstanding/).click();
  await see('Independent GitHub approval');
  await see('Customer sign-in · Optional shared integration');
  await see('Teams can choose their own sign-in system. Check each product separately.');
  await see('Unavailable · Setup required');
  await fits();
  await page.setViewportSize({width:360,height:740});
  await fits();
  await button(/Payment request.*Expense/).click();
  await button('Decline request').click();
  await modal.getByRole('button',{name:'Decline request'}).click();
  await see('0 awaiting action');
  assert.equal((await company.execute('owner','payment.list')).requests[0].status,'declined');
  await visit('settings');
  await button('Check rollout').click();
  await see('Suspended (2)');
  await page.getByText(/Lee Howard · Awaiting first pulse/).first().waitFor();
  await visit('directory');
  await button('Hire employee').waitFor();
  assert.ok(await button('Hire employee').isDisabled());
  await button('Resume company').click();
  await modal.getByRole('button',{name:'Resume company'}).click();
  await see('Company running · 2 able to work');
  await button('Hire employee').waitFor();
  assert.ok(await button('Hire employee').isEnabled());
  broken=true;
  await visit('dashboard');
  await page.getByText(/Incomplete health checks for 2/).waitFor();
  await button(/2\s*Needs attention/).waitFor();
  broken=false;
  await page.reload();
  await button(/0\s*Needs attention/).waitFor();
  await visit('settings');
  await see('Legacy fallback only');
  await button('Check rollout').click();
  await see('Awaiting first pulse (2)');
  await button('Edit configuration').click();
  await modal.getByLabel('Engineering model',{exact:true}).selectOption(modelIds[1]);
  await button('Preview impact').click();
  await see('2 of 2 employees with changed settings');
  await fits();
  await button('Cancel').click();
  await visit('settings?tab=costs');
  await page.getByText(/1 of 2 calls priced \(50.0%\)/).first().waitFor();
  await button('Set model allowance').click();
  await modal.getByLabel(/Current run allowance/).fill('50');
  await button('Save allowance').click();
  await page.locator('.ops-price').filter({hasText:'$50'}).waitFor();
  assert.match(await page.locator('.ops-price').filter({hasText:'remaining'}).innerText(),/Unknown/);
  await fits();
  const threadId='a'.repeat(64),createdAt=new Date().toISOString();
  await records.transact([{pk:'mail-threads',sk:threadId,expect:null,value:{createdAt,runId:'ceo'}},
    ...['failed','bounced','complained','uncertain'].map((status,i)=>{
      const id=String(i).repeat(64);
      return {pk:'mail-messages',sk:id,expect:null,value:{id,threadId,sender:'dev',direction:'outbound',
        status,attempts:1,lastAttemptAt:createdAt,createdAt}};
    })]);
  await visit('dashboard');
  await page.getByRole('link',{name:'Outbound exceptions'}).click();
  await button(/Uncertain.*Do not resend/).waitFor();
  assert.equal(await page.locator('.ops-body .resource-list li').count(),4);
  await fits();
  assert.deepEqual(errors,[]);
});

test('owner can search the regional catalog, choose supported reasoning and publish IDs at every scope',async t=>{
  const records = makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const person={id:'dev',handle:'cam',name:'Cam Voss',role:'Product engineer',desiredState:'active'};
  const models=[
    {id:'us.openai.gpt-6.2-sol',provider:'OpenAI',name:'GPT-6.2 Sol',kind:'profile',selectable:true,efforts:['low','medium','high','xhigh']},
    {id:'global.anthropic.claude-sonnet-4-6',provider:'Anthropic',name:'Claude Sonnet 4.6',kind:'profile',selectable:true,efforts:['low','medium','high']},
    {id:'meta.llama3-70b-instruct-v1:0',provider:'Meta',name:'Llama',kind:'foundation',selectable:true,efforts:[]},
    {id:'amazon.titan-embed-text-v2:0',provider:'Amazon',name:'Titan',kind:'foundation',selectable:false,reason:'Text embeddings only.',efforts:[]},
  ];
  const modelCatalog=async()=>({models,defaultId:models[0].id,status:'ready',region:'us-east-1'});
  const company=createCompanyService({records,adapters:{modelIds:[models[0].id],modelCatalog},
    store:{listEmployees:()=>[person],employee:id=>id===person.id && person}});
  const read=async(scope,target)=>(await company.execute('owner','settings.get',{scope,target})).settings;
  const {origin,page,errors,button,fits}=await ownerPortal(t,company);
  const modal=page.locator('#dialog');
  const field=name=>modal.getByLabel(name,{exact:true});
  async function publish(){
    await button('Publish configuration').click();
    await modal.waitFor({state:'hidden'});
  }
  await page.goto(origin+'/chat#settings');
  await button('Edit configuration').click();
  assert.equal(await field('Operating instructions').getAttribute('maxlength'),'16000');
  await field('Converse output tokens').fill('7181');
  await field('Reasoning effort').selectOption('xhigh');
  await button('Browse Bedrock model').click();
  assert.ok(await button(/Titan/).isDisabled());
  await field('Search Bedrock models').fill('anthropic sonnet');
  assert.equal(await modal.locator('.model-result:visible').count(),1);
  await field('Search Bedrock models').press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await field('Bedrock model').inputValue(),models[1].id);
  assert.equal(await field('Reasoning effort').evaluate(control=>control.checkValidity()),false);
  await field('Reasoning effort').selectOption('high');
  await page.setViewportSize({width:360,height:740});
  await modal.getByText('Model by activity',{exact:true}).click();
  await button('Browse Engineering model').click();
  await fits();
  await button(/Meta.*Llama/).click();
  assert.deepEqual(await field('Engineering effort').locator('option').evaluateAll(options=>options.map(o=>o.value)),['','default']);
  await field('Engineering effort').selectOption('default');
  await modal.getByText('Model by source',{exact:true}).click();
  await field('Email model override').fill('arn:aws:bedrock:us-east-1:123:profile/example');
  assert.equal(await field('Email model override').evaluate(control=>control.checkValidity()),false);
  const direct='amazon.nova-2-lite-v1:0';
  await field('Email model override').fill(direct);
  await publish();
  assert.deepEqual(await read('company'),{modelId:models[1].id,reasoningEffort:'high',
    engineeringModelId:models[2].id,engineeringReasoningEffort:'default',mailModelId:direct,converseMaxTokens:7181});
  await button('Edit employee preference limits').click();
  await field('Search Bedrock models').fill('meta');
  await modal.getByRole('checkbox',{name:/Llama/}).check();
  await fits();
  await button('Publish limits').click();
  await modal.waitFor({state:'hidden'});
  assert.deepEqual((await read('company')).preferenceLimits,{modelId:[models[2].id]});
  await button('Model capabilities').click();
  await field('Capability model or profile').fill('vendor.new-model');
  await field('Bedrock adapter').selectOption('nova-reasoning');
  await modal.getByRole('checkbox',{name:'Medium',exact:true}).check();
  await fits();
  await button('Publish capabilities').click();
  await modal.waitFor({state:'hidden'});
  assert.deepEqual((await read('company')).modelCapabilities,{'vendor.new-model':{adapter:'nova-reasoning',efforts:['medium']}});
  await button('Edit configuration').click();
  await field('Bedrock model').fill('vendor.new-model');
  await field('Reasoning effort').selectOption('medium');
  assert.deepEqual(await field('Reasoning effort').locator('option').evaluateAll(nodes=>nodes.map(o=>o.value)),['','default','medium']);
  await button('Cancel').click();
  await button('Model capabilities').click();
  await field('Capability model or profile').fill('vendor.new-model');
  await field('Bedrock adapter').selectOption('');
  await button('Publish capabilities').click();
  await modal.waitFor({state:'hidden'});
  assert.equal((await read('company')).modelCapabilities,undefined);
  for (const [scope,target] of [['role',person.role],['employee',person.id]]) {
    await page.getByLabel('Configuration scope').selectOption(scope);
    await page.getByRole('heading',{name:'Scoped configuration'}).waitFor();
    await button('Edit configuration').click();
    const modelId=scope==='role' ? 'vendor.future-model-v1:0' : models[2].id;
    await field('Bedrock model').fill(modelId);
    if (scope==='role') {
      assert.deepEqual(await field('Reasoning effort').locator('option').evaluateAll(nodes=>nodes.map(o=>o.value)),['','default']);
    }
    await field('Reasoning effort').selectOption('default');
    await publish();
    assert.deepEqual(await read(scope,target),{modelId,reasoningEffort:'default'});
  }
  await button('Effective settings').click();
  await modal.getByText('Resolved base effort',{exact:true}).waitFor();
  await fits();
  assert.deepEqual(errors,[]);
});

test('the owner can price a newly used model, preserve missing rates and correct its history',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const person={id:'ceo',name:'Lee Howard',handle:'lee',desiredState:'active',role:'Executive'};
  const modelId='example.future-model-v9';
  const company=createCompanyService({records,adapters:{modelIds:[modelId]},
    store:{listEmployees:()=>[person],employee:id=>id===person.id?person:null}});
  const {origin,page,button,errors,fits}=await ownerPortal(t,company);
  await page.goto(origin+'/chat#settings?tab=costs');
  await button('Manage rates').click();
  await button('Add rate').click();
  const modal=page.locator('dialog');
  const field=name=>modal.getByLabel(name,{exact:true});
  await field('Model or inference profile ID').fill(modelId);
  await field('Input').fill('0.0125');
  await field('Cache read').fill('0');
  await field('Output').fill('12');
  await field('Rate source').fill('Example rate');
  await button('Save rate').click();
  await modal.waitFor({state:'hidden'});
  const read=async()=>(await company.execute('owner','cost.rates',{})).rates.find(r=>r.modelId===modelId);
  assert.equal((await read()).cacheWrite,null);
  assert.equal((await read()).cachedInput,0);
  await page.setViewportSize({width:360,height:740});
  await button('Manage rates').click();
  await button(/example\.future-model-v9.*Example rate/).click();
  await fits();
  assert.equal(await field('Input').inputValue(),'0.0125');
  await field('Cache write').fill('1.1');
  await button('Save rate').click();
  await modal.waitFor({state:'hidden'});
  const updated=await read();
  assert.equal(updated.cacheWrite,1.1);
  assert.equal(updated.version,2);
  await fits();
  assert.deepEqual(errors,[]);
});
