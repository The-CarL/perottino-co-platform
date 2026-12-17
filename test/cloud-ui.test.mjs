import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { hashPassword } from '../src/auth.mjs';
import { createCloudHandler } from '../src/cloud-api.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { createWork } from '../src/company-work.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { eventRows } from '../src/company-events.mjs';

test('shipping Gateway handler scopes My chats to the owner and audits inspection of employee communications',async t => {
  const origin = 'https://owner.example.test';
  const password = 'synthetic portal test credentials';
  const passwordHash = await hashPassword(password);
  const records = makeSqliteRecords({filename:':memory:'});
  t.after(() => records.close());
  const people = [
    {id:'ceo',handle:'mara',name:'Mara',role:'CEO',managerId:null,desiredState:'active'},
    {id:'kai',handle:'kai',name:'Kai Costa',role:'Engineer',managerId:'ceo',desiredState:'active'},
  ];
  const company = createCompanyService({records,store:{listEmployees:()=>people, reorgSnapshot:()=>({people,version:1}), employee:id=>people.find(p=>p.id===id)}});
  const command = (actor,op,input) => company.execute(actor,op,input);
  const mara = (await command('owner','conversations.dm',{peerId:'ceo'})).conversation;
  const kai = (await command('ceo','conversations.dm',{peerId:'kai'})).conversation;
  await command('owner','messages.post',{conversationId:mara.id,text:'Owner conversation',requestId:'own'});
  // A terminal employee failure must be inspectable from the actual source chat.
  let time=Date.now();
  const fail=()=>runCompanyPulse({actor:people[0],mode:'local',now:()=>time,
    execute:(op,input)=>command('ceo',op,input),decide:()=>{throw new Error('Synthetic failure');}});
  for(let i=0;i<2;i++) {await assert.rejects(fail(),/Synthetic failure/);time+=60_000;}
  assert.equal(await fail(),'deferred');
  const message = (await command('ceo','messages.post',{conversationId:kai.id,text:'Private team discussion',requestId:'private'})).message;
  await command('kai','memory.save',{conversationId:kai.id,sourceMessageId:message.id,text:'Team context',requestId:'remember'});
  await assert.rejects(command('owner','memory.list',{conversationId:kai.id,employeeId:'kai'}),{status:404});
  // Simulate records retained from an installation that used platform-managed work.
  const archive = createWork({records, employee: id => people.find(person => person.id === id)});
  const { goal } = await archive.execute('owner', 'goal.create', {
    outcome:'Audit the reporting change', successCriteria:'Reviewed deliverable', accountableId:'ceo',requestId:'ui-goal',
  });
  const { task } = await archive.execute('owner', 'task.create', {
    goalId:goal.id, title:'Reconcile the ledger', acceptance:'Evidence recorded', assigneeId:'kai',requestId:'ui-task',
  });
  await command('kai','agenda.save',{expectedRevision:0,requestId:'first-agenda',focus:'Verify the release',
    goals:['Publish service bulletin'],tasks:['Review the staging page'],nextWakeAt:Date.now()+120000,
    waitingForDirection:{managerId:'ceo',conversationId:kai.id,messageId:message.id,askedAt:Date.now()},
    decision:'Test the published page',reason:'Readers need the latest timetable.',evidence:['https://example.org/timetable']});
  const turnId='e'.repeat(64);
  const auditEvents = [
    ['native.shell',{actor:'kai',employeeId:'kai',action:'git.commit',status:'succeeded',turnId,exitCode:0}],
    ['budget.settle', {employeeId:'kai', policyVersion:3, projectId:'p-9', fundingGrantId:'g-2',
      amountKind:'spend', amountCents:125, purpose:'model', taskId:task.id}],
    ['delivery.build', {projectId:'p-9', buildId:'b-8', taskId:task.id, status:'passed'}],
    ['infra.active', {projectId:'p-9', resourceId:'i-7', status:'active'}],
    ['browser.started', {browserSessionId:'bs-6', browserProfileId:'profile-5', status:'active'}],
    ['mail.sent', {threadId:'th-4', messageId:'m-3', subject:'Excluded subject'}],
  ];
  for (const [kind, metadata] of auditEvents) {
    assert(await records.transact(eventRows(kind, {actor:'ceo', ...metadata}, 'ui-audit-'+kind)));
  }
  await command('kai','activity.record',{kind:'native.shell',turnId:'b'.repeat(64),itemId:'7'.repeat(64),
    status:'failed',exitCode:254,denials:[{action:'logs:CreateLogGroup',reasonCode:'no_identity_policy',
      resourceId:'aws-abcdef1234567890'}]});
  const handle = createCloudHandler({company,publicOrigin:origin,readOwner:async()=>({username:'owner',passwordHash})});
  const browser = await chromium.launch({executablePath:process.env.PEROTTINO_CHROMIUM_PATH || undefined});
  t.after(()=>browser.close());
  const auth = 'Basic ' + Buffer.from('owner:'+password).toString('base64');
  const page = await browser.newPage({extraHTTPHeaders:{authorization:auth}});
  const errors = [];
  page.on('pageerror',err=>errors.push(err.message));
  await page.route('**/*',async route=>{
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const result = await handle({version:'2.0',rawPath:url.pathname,rawQueryString:url.search.slice(1),body:req.postData(),
      headers:{...await req.allHeaders(),host:url.hostname},requestContext:{domainName:url.hostname,http:{method:req.method(),sourceIp:'192.0.2.1'}}});
    await route.fulfill({status:result.statusCode,headers:result.headers,body:result.body});
  });
  await page.goto(origin+'/chat#messages');
  await page.locator('#timeline').getByText('Owner conversation',{exact:true}).waitFor();
  assert.equal(await page.getByText('Private team discussion').count(),0);
  assert.equal(await page.locator('[data-conversation-id="'+kai.id+'"]').count(),0);
  assert.equal((await records.list('company-events')).items.some(e=>e.kind.startsWith('admin.')),false);
  const denied = await page.evaluate(async id => {
    const options={method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'owner-console'},body:JSON.stringify({conversationId:id})};
    return [(await fetch('/api/company/messages.list',options)).status,(await fetch('/api/agents/kai/messages')).status];
  },kai.id);
  assert.deepEqual(denied,[404,404]);
  await page.locator('#nav-admin').click();
  await page.locator('[data-conversation-id="'+kai.id+'"]').click();
  await page.locator('#timeline').getByText('Private team discussion',{exact:true}).waitFor();
  assert.equal(await page.locator('#composer').count(),0);
  const audits = (await records.list('company-events')).items.filter(e=>e.kind.startsWith('admin.'));
  assert.ok(audits.some(e=>e.kind==='admin.messages.read' && e.actor==='owner' && e.conversationId===kai.id));
  assert.doesNotMatch(JSON.stringify(audits),/Private team discussion|Team context/);
  await page.getByRole('button',{name:'Audit log'}).click();
  const audit = page.locator('#dialog');
  async function inspectEvent(name, labels, values) {
    const row = audit.locator('.event').filter({has:page.getByText(name,{exact:true})});
    await row.getByText('Audit details',{exact:true}).click();
    for (const title of labels) await row.getByText(title,{exact:true}).waitFor();
    for (const value of values) await row.getByText(value,{exact:true}).waitFor();
    return row;
  }
  await inspectEvent('Delivery build',['Build ID'],['b-8']);
  await inspectEvent('Infra active',['Resource ID'],['i-7']);
  await inspectEvent('Browser started',['Browser session ID','Browser profile ID'],['bs-6','profile-5']);
  await inspectEvent('Mail sent',['Email thread ID','Message ID'],['th-4','m-3']);
  assert.doesNotMatch(await audit.innerText(),/Private team discussion|Team context|Excluded subject/);
  const spending = await inspectEvent('Budget settle',['Policy revision','Project ID','Funding grant','Amount type','Amount (USD)','Purpose'],
    ['3','p-9','g-2','Spend','$1.25','Model']);
  await spending.getByRole('button',{name:'Open task'}).click();
  await audit.getByRole('heading',{name:'Reconcile the ledger'}).waitFor();
  await page.locator('#dialog-close').click();
  await page.locator('#nav-activity').click();
  await page.locator('#content').getByText('Delivery build',{exact:true}).waitFor();
  const headline = await page.locator('#content').innerText();
  assert.doesNotMatch(headline,/bs-6|th-4|profile-5|Private team discussion|Excluded subject|Audit details/);
  await page.getByLabel('Employee',{exact:true}).selectOption('kai');
  await page.getByLabel('Event type').fill('native.shell');
  await page.getByLabel('Outcome').selectOption('succeeded');
  await page.getByRole('button',{name:'Apply filters'}).click();
  await page.getByRole('link',{name:'Clear filters',exact:true}).waitFor();
  await page.getByText('Shell command',{exact:true}).waitFor();
  await page.getByText('Git commit',{exact:true}).waitFor();
  await page.getByText('Exit code 0',{exact:true}).waitFor();
  assert.equal(await page.locator('#content').getByText('Delivery build',{exact:true}).count(),0);
  await page.getByRole('link',{name:'View turn'}).click();
  await page.getByText('Showing one employee turn.').waitFor();
  await page.getByText('Shell command',{exact:true}).waitFor();
  await page.locator('#nav-dashboard').click();
  await page.getByRole('link',{name:'AWS permission failures'}).click();
  await page.getByRole('heading',{name:'AWS permission failures'}).waitFor();
  const denial=page.locator('#content .event');
  await denial.getByText('logs:CreateLogGroup',{exact:true}).waitFor();
  assert.match(await denial.innerText(),/Kai Costa/);
  assert.match(await denial.innerText(),/No identity policy allows this action/);
  assert.match(await denial.innerText(),/aws-abcdef1234567890/);
  assert.equal(await page.getByLabel('Event type').inputValue(),'aws.denied');
  await page.setViewportSize({width:360,height:720});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
  await denial.getByRole('link',{name:'View turn'}).click();
  await page.getByText('Showing one employee turn.').waitFor();
  await page.getByText('Exit code 254',{exact:true}).waitFor();
  await page.setViewportSize({width:1280,height:720});
  await page.locator('#nav-messages').click();
  await page.locator('#timeline').getByText('Owner conversation',{exact:true}).waitFor();
  assert.equal(await page.getByText('Private team discussion').count(),0);
  await page.getByRole('button',{name:'Delivery',exact:true}).click();
  await page.locator('#dialog').getByText('Deferred · 3 attempts · Retry limit').waitFor();
  await page.locator('#dialog').getByRole('link',{name:'View turn'}).click();
  await page.getByText('Turn deferred',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Recovery note'}).click();
  await page.locator('#dialog').getByText(/Inspect the receipts/).waitFor();
  await page.locator('#dialog-close').click();
  await page.goto(origin+'/chat');
  await page.getByRole('heading',{name:'Team communications',exact:true}).waitFor();
  await page.locator('.feed-body').filter({hasText:'Private team discussion'}).waitFor();
  await page.locator('.feed-body').filter({hasText:'Owner conversation'}).waitFor();
  assert.equal(await page.locator('#composer').count(),0);
  await page.getByRole('heading',{name:'Working together',exact:true}).waitFor();
  await page.getByLabel('Search messages').fill('team discussion');
  await page.getByLabel('Participant').selectOption('kai');
  await page.getByRole('button',{name:'Search',exact:true}).click();
  await page.waitForURL(/query=team/);
  // Hash navigation finishes before the filtered transcript replaces the previous result.
  await page.locator('.feed-body').filter({hasText:'Owner conversation'}).waitFor({state:'detached'});
  await page.locator('.feed-body').filter({hasText:'Private team discussion'}).waitFor();
  assert.equal(await page.locator('.feed-body').filter({hasText:'Owner conversation'}).count(),0);
  await page.getByRole('navigation',{name:'Message channels'}).getByRole('link',{name:'Email',exact:true}).click();
  await page.getByText('No messages match these filters.').waitFor();
  const reads = (await records.list('company-events')).items.filter(event => event.kind === 'admin.communications.read');
  assert.ok(reads.some(event => event.actor === 'owner'));
  assert.doesNotMatch(JSON.stringify(reads),/Private team discussion|Owner conversation/);
  // The current dashboard reads employee agendas. Legacy work records remain accessible from audit history.
  await page.clock.install();
  const visited = [];
  page.on('request', request => visited.push(new URL(request.url()).pathname));
  for (let i = 0; i < 12; i++) people.push({id:'qa'+i,name:'Tester '+i,role:'QA',managerId:'ceo',desiredState:'active'});
  await page.locator('#nav-dashboard').click();
  const agendas = page.getByRole('list', {name:'Employee agendas'});
  await agendas.getByText('No agenda recorded yet.',{exact:true}).first().waitFor();
  assert.equal(await agendas.locator('.item-line a').count(), 12);
  await page.getByRole('button', {name:'More employees'}).click();
  await page.waitForFunction(() => document.querySelectorAll('.agenda-summary').length === 14);
  await agendas.getByText('Verify the release',{exact:true}).waitFor();
  const wait=agendas.locator('.agenda-wait');
  await wait.getByText('Waiting for direction from Mara').waitFor();
  assert.equal(await wait.getByRole('link',{name:'Open conversation'}).getAttribute('href'),'#chat?channel=chat&threadId='+kai.id);
  async function recordUpdate(expectedRevision,focus) {
    return command('kai','agenda.save',{expectedRevision,requestId:'agenda-'+expectedRevision,focus,
      goals:['Publish service bulletin'],tasks:['Review the staging page'],nextWakeAt:null,
      ...(expectedRevision===2 && {waitingForDirection:null}),
      decision:focus,reason:'The timetable was updated.',evidence:['https://example.org/verification']});
  }
  await recordUpdate(1,'Verify the updated timetable');
  const agendaLink = agendas.getByRole('link',{name:'Kai Costa'});
  await agendaLink.focus();
  await page.evaluate(() => {
    Object.defineProperty(document,'hidden',{configurable:true,value:true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const beforeHidden = visited.length;
  await command('kai','payment.request',{requestId:'hidden-queue',reason:'Renew testing subscription.'});
  await page.clock.fastForward(120000);
  assert.equal(visited.length,beforeHidden,'a hidden dashboard should stay idle');
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await agendas.getByText('Verify the updated timetable',{exact:true}).waitFor();
  assert.equal(await agendas.locator('.item-line a').count(),14,'the loaded second page survives a refresh');
  assert.equal(await agendaLink.evaluate(link=>link===document.activeElement),true);
  // A stale decision queue is refreshed alongside the agendas. No mailbox,
  // approval action or live GitHub check is needed to discover the new item.
  await page.getByText('1 awaiting action',{exact:true}).waitFor();
  const expected=['directory','agenda.summaries','activity.timeline','payment.list','promotion.list','reorg.list','project.list'];
  assert.deepEqual(new Set(visited.slice(beforeHidden)),new Set(expected.map(op=>'/api/company/'+op)));
  await agendaLink.click();
  await page.getByText('Publish service bulletin',{exact:true}).waitFor();
  await page.getByText('Review the staging page',{exact:true}).waitFor();
  await page.getByText('Readers need the latest timetable.',{exact:true}).waitFor();
  assert.equal(await page.getByRole('link',{name:'https://example.org/timetable'}).getAttribute('href'), 'https://example.org/timetable');
  await recordUpdate(2,'Publish the verified timetable');
  await page.getByText('Waiting for direction from Mara').waitFor();
  const evidenceLink = page.getByRole('link',{name:'https://example.org/timetable'});
  await evidenceLink.focus();
  await page.clock.fastForward(60000);
  await page.getByRole('heading',{name:'Publish the verified timetable',exact:true}).waitFor();
  assert.equal(await page.getByText('Waiting for direction from Mara').count(),0);
  assert.equal(await evidenceLink.evaluate(link=>link===document.activeElement),true);
  await page.getByRole('button',{name:'Message Kai Costa'}).click();
  await page.getByRole('heading',{name:'Kai Costa',exact:true}).waitFor();
  await page.locator('#composer').waitFor();
  await page.locator('#composer textarea').fill('Draft for the engineer');
  const afterLeavingAgenda = visited.length;
  await page.clock.fastForward(120000);
  await page.waitForLoadState('networkidle');
  assert.equal(await page.locator('#composer textarea').inputValue(),'Draft for the engineer');
  assert.ok(!visited.slice(afterLeavingAgenda).some(path=>path.includes('/agenda.')));
  assert.ok(!visited.some(path => /\/(company.overview|task.list|goal.list|goal.create|task.create)$/.test(path)));
  assert.equal(await page.getByText('Private team discussion',{exact:true}).count(),0);
  assert.deepEqual(errors,[]);
});
