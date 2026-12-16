import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {hashPassword} from '../src/auth.mjs';
import {createCloudHandler} from '../src/cloud-api.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {createStore} from '../src/store.mjs';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'reorg-ui-'));
  const store = createStore(dir);
  const records = makeSqliteRecords({filename:join(dir,'company.sqlite')});
  t.after(() => { records.close(); store.close(); rmSync(dir,{recursive:true,force:true}); });
  function control(actor, op, input, permit) {
    assert.equal(op, 'employee.hire');
    return {employee:store.hireCompanyEmployee(actor, 1, input, permit)};
  }
  const company = createCompanyService({store, records, control});
  const run = (actor, op, data) => createCompanyService({store, records, control,
    reorgContext:actor === 'owner' ? {} : {companyGate:false, binding:{id:actor,generation:1}},
  }).execute(actor, op, {requestId:randomUUID(), ...data});
  const hire = async (manager, role, grant) => (await run(manager, 'employee.hire', {
    role, projectId:'edition', ...grant,
  })).employee;
  await run('owner','policy.set',{maxDirectReports:5, allowCeoPromotions:false, allowHiringDelegation:true});
  const lead = await hire('ceo','Editor',{hiringRoles:['Writer'], maxDirectReports:2});
  const writer = await hire(lead.id,'Writer');
  const designer = await hire('ceo','Designer');
  const receiver = await hire('ceo','Producer');

  const origin = 'https://owner.example.test';
  const password = 'local synthetic owner';
  const passwordHash = await hashPassword(password);
  const handle = createCloudHandler({company, publicOrigin:origin, readOwner:async()=>({username:'owner', passwordHash})});
  const browser = await chromium.launch({executablePath:process.env.PEROTTINO_CHROMIUM_PATH || undefined});
  t.after(() => browser.close());
  const page = await browser.newPage({locale:'en-US', reducedMotion:'reduce',
    extraHTTPHeaders:{authorization:'Basic ' + Buffer.from('owner:' + password).toString('base64')}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(7500);
  await page.route('**/*',async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const result = await handle({version:'2.0',rawPath:url.pathname,rawQueryString:url.search.slice(1),body:req.postData(),
      headers:{...await req.allHeaders(),host:url.hostname},requestContext:{domainName:url.hostname,http:{method:req.method(),sourceIp:'192.0.2.1'}}});
    await route.fulfill({status:result.statusCode,headers:result.headers,body:result.body});
  });
  const button = name => page.getByRole('button',{name,exact:true});
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
    ![...document.querySelectorAll('dialog[open]')].some(dialog => dialog.scrollWidth > dialog.clientWidth)));
  return {page, origin, errors, button, fits, lead, writer, designer, receiver, store, run, hire};
}

test('owner can move multiple teams after preview, reject stale rosters and see the updated org chart', async t => {
  const {page, origin, errors, button, fits, lead, writer, designer, receiver, store, hire} = await fixture(t);
  await page.setViewportSize({width:360,height:740});
  await page.goto(origin + '/chat#directory');
  await button('Reorg').click();
  await page.getByText('No reorg proposals yet.').waitFor();
  await fits();
  const compose = async () => {
    await button('New reorg').click();
    const check = employee => page.getByRole('checkbox',{name:new RegExp('^' + employee.name)});
    assert.equal(await page.getByRole('checkbox').count(),4 + Number(Boolean(extra)));
    await check(lead).focus();
    await page.keyboard.press('Space');
    assert.ok(await check(writer).isDisabled());
    await check(designer).check();
    const manager = page.getByLabel('New manager',{exact:true});
    const available = await manager.locator('option').evaluateAll(options =>
      options.filter(option => option.value && !option.disabled).map(option => option.value));
    assert.deepEqual(available,[receiver.id]);
    await manager.selectOption(receiver.id);
    const impact = page.locator('.reorg-impact');
    assert.equal(await impact.getByRole('listitem').count(),2);
    await impact.getByText(writer.name,{exact:false}).waitFor();
    if (extra) await impact.getByText(extra.name,{exact:false}).waitFor();
    await page.getByLabel('Reason',{exact:true}).fill('Keep the editorial team together.');
    await fits();
  };
  let extra;
  await compose();
  extra = await hire(lead.id,'Writer');
  await button('Authorize reorg').click();
  await page.locator('dialog [role="alert"]').waitFor();
  await button('Cancel').click();
  await button('Refresh').click();
  await compose();
  await button('Authorize reorg').click();
  await button('Apply reorg').waitFor();
  assert.equal(store.employee(lead.id).managerId,'ceo');
  await fits();
  await button('Apply reorg').click();
  await page.getByText('Applied',{exact:true}).waitFor();
  assert.equal(store.employee(lead.id).managerId,receiver.id);
  assert.equal(store.employee(designer.id).managerId,receiver.id);
  for (const child of [writer, extra]) assert.equal(store.employee(child.id).managerId,lead.id);
  await page.getByRole('link',{name:'View team announcement'}).click();
  await page.locator('.feed-message').getByText(/Keep the editorial team together/).waitFor();
  await page.getByRole('link',{name:'View reorg'}).click();
  await page.getByRole('link',{name:'Org chart',exact:true}).click();
  await page.getByText('Reporting structure').waitFor();
  await button('Employee list').click();
  await page.locator('.directory-person').filter({hasText:lead.name}).getByText('Reports to ' + receiver.name).waitFor();
  assert.deepEqual(errors,[]);
});

test('owner reviews a CEO proposal from chat, returns it with a note, then approves the revision without applying it', async t => {
  const {page, origin, errors, button, fits, designer, receiver, store, run} = await fixture(t);
  const move = {employeeIds:[designer.id], newManagerId:receiver.id, reason:'Design and production should plan together.'};
  const {proposal:first} = await run('ceo','reorg.propose',move);
  await page.goto(origin + '/chat#messages');
  await page.getByRole('link',{name:'View reorg'}).click();
  await page.getByText(move.reason).waitFor();
  await button('Return for changes').click();
  const note = page.getByLabel('Note to proposer',{exact:true});
  await note.fill('   ');
  await page.locator('dialog').getByRole('button',{name:'Return for changes'}).click();
  await page.getByText('Explain your decision to the proposer.').waitFor();
  await note.fill('Include the launch date.');
  await page.locator('dialog').getByRole('button',{name:'Return for changes'}).click();
  await page.getByText('Returned',{exact:true}).waitFor();
  const reason = move.reason + ' Launch on Friday.';
  const {proposal} = await run('ceo','reorg.propose',{...move, replacesId:first.id, reason});
  await page.getByRole('link',{name:'All reorgs'}).click();
  await page.locator('.reorg-list li').filter({hasText:'Needs review'}).getByRole('link').click();
  await page.getByText(reason).waitFor();
  await page.setViewportSize({width:360,height:740});
  await fits();
  await button('Approve').click();
  await fits();
  await button('Approve reorg').click();
  await page.getByText('Approved',{exact:true}).waitFor();
  assert.equal(await button('Apply reorg').count(),0);
  assert.equal(store.employee(designer.id).managerId,'ceo');
  await run('ceo','reorg.apply',{proposalId:proposal.id});
  await button('Refresh').click();
  await page.getByText('Applied',{exact:true}).waitFor();
  assert.equal(store.employee(designer.id).managerId,receiver.id);
  await page.getByRole('link',{name:'Previous proposal'}).click();
  await page.getByText('Include the launch date.',{exact:false}).waitFor();
  assert.deepEqual(errors,[]);
});

test('owner can inspect internal reviews, decline a CEO request and recover after concurrent changes', async t => {
  const {page, origin, errors, button, fits, lead, writer, designer, receiver, store, run, hire} = await fixture(t);
  const peer = await hire(lead.id,'Writer');
  const {proposal:internal} = await run(lead.id,'reorg.propose',{
    employeeIds:[writer.id], newManagerId:peer.id, reason:'Join the weekend desk.',
  });
  const move = {employeeIds:[designer.id], newManagerId:receiver.id, reason:'Join the production team.'};
  await run('ceo','reorg.propose',move);
  await page.goto(origin + '/chat#directory');
  await button('Reorg').click();
  await fits();
  await page.locator('.reorg-list a').filter({hasText:writer.name}).click();
  await page.getByText(internal.reason).waitFor();
  assert.equal(await button('Approve').count(),0);
  assert.equal(await button('Decline').count(),0);
  await page.getByRole('link',{name:'All reorgs'}).click();
  await page.locator('.reorg-list li').filter({hasText:'Needs review'}).getByRole('link').click();
  await button('Decline').click();
  await page.getByLabel('Note to proposer').fill('Keep the design role independent.');
  await button('Decline reorg').click();
  await page.getByText('Declined',{exact:true}).waitFor();
  assert.equal(store.employee(designer.id).managerId,'ceo');

  const {proposal} = await run('owner','reorg.propose',move);
  await page.goto(origin + '/chat#directory?reorg=' + proposal.id);
  await button('Apply reorg').waitFor();
  const {proposal:other} = await run('owner','reorg.propose',{...move,newManagerId:writer.id});
  await run('owner','reorg.apply',{proposalId:other.id});
  await button('Apply reorg').click();
  await page.getByText('Stale',{exact:true}).waitFor();
  assert.equal(await button('Apply reorg').count(),0);
  assert.equal(store.employee(designer.id).managerId,writer.id);
  assert.deepEqual(errors,[]);
});
