import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {hashPassword} from '../src/auth.mjs';
import {createCloudHandler} from '../src/cloud-api.mjs';
import {createManagedBrowser} from '../src/company-browser.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {pollChannel} from '../src/inbox-health.mjs';

test('owner sees independent employee health, reviews an uncertain browser action and records evidence without resubmitting', async t => {
  const records = makeSqliteRecords({filename:':memory:'});
  t.after(() => records.close());
  const people = Array.from({length:13}, (_,i) => ({
    id:i ? 'e-'+i : 'ceo', name:i ? 'Employee '+i : 'Mara', handle:'member-'+i, role:i?'QA':'CEO',
    desiredState:'active', managerId:i?'ceo':null,
  }));
  const last = people.at(-1);
  Object.assign(last,{name:'Zoe',desiredState:'paused',taskArn:'unconfirmed'});
  const store = {
    listEmployees:()=>people, employee:id=>people.find(p=>p.id===id),
    getPulse:()=>({at:Date.now(),summary:'idle'}),
  };
  let attempts=0;
  const provider = {
    start:async ()=>'test-session',
    action:async (_,op) => {
      if (op==='browser.frame') return {width:1,height:1,
        dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='};
      if (++attempts===1) throw Object.assign(new Error('Rejected before dispatch'),{actionRejected:true});
      throw new Error('Lost the response after submission');
    },
  };
  const company = createCompanyService({records,store,adapters:{browser:options=>createManagedBrowser({...options,provider})}});
  const owner = (op,input)=>company.execute('owner',op,input);
  const askedAt=Date.parse('2026-12-13T09:00:00Z');
  await company.execute('ceo','agenda.save',{
    requestId:'plan',expectedRevision:0,goals:['Verify the delivery'],tasks:['Check the receipt'],
    focus:'Verify the delivery',decision:'Check the receipt',reason:'The confirmation is missing.',
    personalWakeAt:askedAt+60_000,nextWakeAt:askedAt+60_000,
    waitingForDirection:{managerId:'owner',conversationId:'dm',messageId:'question',askedAt,checkAt:askedAt+120_000},
  });
  const {session} = await owner('browser.start',{employeeId:'ceo',requestId:'open'});
  await owner('browser.takeover',{sessionId:session.id,requestId:'takeover'});
  await pollChannel(records,'ceo','inbox',async()=>({}));
  await pollChannel(records,'ceo','mail',async()=>{ throw new Error('Mail unavailable'); });
  const origin='https://portal.example.org',password='synthetic owner password';
  const passwordHash=await hashPassword(password);
  const handle=createCloudHandler({company,publicOrigin:origin,readOwner:async()=>({username:'owner',passwordHash})});
  const browser=await chromium.launch({executablePath:process.env.PEROTTINO_CHROMIUM_PATH || undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage({locale:'en-US',timezoneId:'UTC',
    extraHTTPHeaders:{authorization:'Basic '+Buffer.from('owner:'+password).toString('base64')}});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(6000);
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if (url.origin!==origin) return route.abort();
    const result=await handle({version:'2.0',rawPath:url.pathname,rawQueryString:url.search.slice(1),body:req.postData(),
      headers:{...await req.allHeaders(),host:url.hostname},requestContext:{domainName:url.hostname,http:{method:req.method(),sourceIp:'192.0.2.1'}}});
    await route.fulfill({status:result.statusCode,headers:result.headers,body:result.body});
  });
  await page.clock.install();
  await page.goto(origin+'/chat#dashboard');
  const row=page.locator('.agenda-summary').first();
  const warning=page.getByText('Waiting for task shutdown · Zoe');
  await warning.waitFor();
  assert.equal(await page.getByRole('link',{name:'Zoe'}).count(),0);
  await row.getByText('Next check Dec 13, 9:02 AM').waitFor();
  await row.getByText('Next initiative Dec 13, 9:01 AM').waitFor();
  for (const text of ['Idle','Chat available','Mail delayed','None']) await row.getByText(text,{exact:true}).waitFor();
  // Health changes independently of the agenda revision or the employee's heartbeat.
  last.taskArn=null;
  await pollChannel(records,'ceo','mail',async()=>({}));
  await page.clock.fastForward(61000);
  await row.getByText('Mail available').waitFor();
  assert.equal(await warning.isVisible(),false);
  await page.locator('#nav-browsers').click();
  await page.getByRole('button',{name:/Mara.*Clean profile/}).click();
  const dialog=page.locator('#dialog');
  const send=dialog.getByRole('button',{name:'Send key'});
  await send.click();
  await dialog.getByText(/^Rejected · Action ID/).waitFor();
  await send.click();
  await dialog.getByText(/^Unknown · Action ID/).waitFor();
  assert.equal(await send.isVisible(),false);
  assert.equal(attempts,2);
  const [hold]=(await owner('browser.list',{employeeId:'ceo'})).holds;
  await page.locator('#dialog-close').click();
  await page.locator('#nav-dashboard').click();
  await row.getByText(hold.actionId,{exact:true}).waitFor();
  await page.setViewportSize({width:360,height:760});
  const fits=()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth);
  assert.ok(await fits());
  await row.getByRole('link',{name:'Mara'}).click();
  await page.locator('.agenda-detail').getByText(hold.actionId,{exact:true}).waitFor();
  await page.locator('.agenda-detail').getByText('Next check Dec 13, 9:02 AM').waitFor();
  await page.locator('.agenda-detail').getByText('Dec 13, 9:01 AM',{exact:true}).waitFor();
  await page.getByRole('link',{name:/1 unknown.*Review/}).click();
  const review=page.getByRole('button',{name:'Review outcome'});
  await review.click();
  await dialog.getByText(hold.actionId,{exact:true}).waitFor();
  assert.equal(await dialog.getByLabel('Verified outcome').inputValue(),'');
  assert.ok(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth));
  await dialog.getByRole('button',{name:'Cancel'}).click();
  await review.click();
  await dialog.getByLabel('Verified outcome').selectOption('succeeded');
  await dialog.getByLabel('Evidence').fill('  ');
  const save=dialog.getByRole('button',{name:'Record outcome'});
  await save.click();
  await dialog.getByText('Describe the evidence for this result.').waitFor();
  const evidence='Provider confirmed synthetic receipt 123';
  await dialog.getByLabel('Evidence').fill(evidence);
  await save.click();
  await dialog.waitFor({state:'hidden'});
  await page.getByRole('heading',{name:'Employee sessions'}).waitFor();
  await page.getByText('Outcome recorded · Succeeded').waitFor();
  assert.equal(await review.count(),0);
  assert.equal(attempts,2);
  const receipt=await records.get('browser-actions#'+session.id,hold.actionId);
  assert.equal(receipt.outcome,'succeeded');
  assert.equal(receipt.evidence,evidence);
  assert.equal(receipt.resolvedBy,'owner');
  assert.ok(!JSON.stringify(await owner('activity.timeline')).includes(evidence));
  assert.deepEqual(errors,[]);
});
