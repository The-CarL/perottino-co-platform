import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { hashPassword } from '../src/auth.mjs';
import { createCloudHandler } from '../src/cloud-api.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { eventRows } from '../src/company-events.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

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

  const origin='https://owner.example.test';
  const password='local synthetic owner';
  const passwordHash=await hashPassword(password);
  const handle=createCloudHandler({company,publicOrigin:origin,readOwner:async()=>({username:'owner',passwordHash})});
  const browser=await chromium.launch({executablePath:process.env.PEROTTINO_CHROMIUM_PATH || undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1250,height:840},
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
  assert.deepEqual(errors,[]);
});
