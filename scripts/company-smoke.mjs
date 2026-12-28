import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCompanyService } from '../src/company-service.mjs';
import { createConversations } from '../src/conversations.mjs';
import { createPayments } from '../src/company-payments.mjs';
import { createStore } from '../src/store.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright-core';
import { checkBoard, checkBoardMobile } from './board-smoke.mjs';
import { checkCostReport } from './cost-report-smoke.mjs';
import { checkPortalFileLinks } from './portal-links-smoke.mjs';
import {
  checkOwnerTools,
  checkProjectCreation,
  prepareProjectHandoff,
  checkHandoffAndCapacity,
  checkBrowserControl,
} from './portal-smoke.mjs';

export async function runCompanySmoke() {
  // Exercise the documented entry points with a temporary owner and a real browser.
  const dataDir = await mkdtemp(join(tmpdir(), 'perottino-smoke-'));
  const username = 'smoke-owner';
  const password = randomBytes(32).toString('base64url');
  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    HOST: '127.0.0.1',
    PORT: '0',
    NODE_ENV: 'test',
    PEROTTINO_AGENT_MODE: 'local',
    // The browser fixture below opens only about:blank inside the isolated test runner.
    PEROTTINO_BROWSER_EXTERNAL_SANDBOX: '1',
    PEROTTINO_BROWSER_PROFILES: JSON.stringify([
      { id: 'smokelocal-0123456789', label: 'Offline smoke', origins: ['https://example.org'] },
    ]),
  };
  for (const key of ['OWNER_USERNAME', 'OWNER_PASSWORD', 'OWNER_PASSWORD_HASH', 'PUBLIC_ORIGIN'])
    delete env[key];
  const screenshots = process.env.PEROTTINO_SCREENSHOT_DIR;
  let service;
  let browser;

  async function prepareOwner() {
    const child = spawn(process.execPath, ['scripts/init-owner.mjs', '--password-stdin'], {
      env: { ...env, OWNER_USERNAME: username },
      stdio: ['pipe', 'ignore', 'inherit'],
    });
    const exited = once(child, 'exit');
    child.stdin.end(password + '\n');
    assert.equal((await exited)[0], 0, 'owner initialization failed');
  }

  async function startServer() {
    service = spawn(process.execPath, ['src/server.mjs'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    const child = service;
    return new Promise((ok, fail) => {
      let output = '';
      const timer = setTimeout(() => {
        child.kill();
        fail(new Error('Server startup timeout.'));
      }, 15000);
      child.once('error', (error) => {
        clearTimeout(timer);
        fail(error);
      });
      child.once('exit', () => {
        clearTimeout(timer);
        fail(new Error('Server exited before listening.'));
      });
      child.stdout.on('data', (data) => {
        output += data;
        const match = output.match(/Owner console listening on 127\.0\.0\.1 (\d+)/);
        if (match) {
          clearTimeout(timer);
          ok('http://127.0.0.1:' + match[1]);
        }
      });
    });
  }

  async function stopServer() {
    if (!service || service.exitCode !== null || service.signalCode !== null) return;
    const child = service;
    const done = once(child, 'exit');
    child.kill('SIGTERM');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 6000);
    try {
      await done;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function snapshot(page, name) {
    if (!screenshots) return;
    await mkdir(screenshots, { recursive: true });
    await page.screenshot({ path: resolve(screenshots, name + '.png') });
  }

  async function openPage(baseURL, viewport, path = '/') {
    const context = await browser.newContext({ baseURL, viewport, httpCredentials: { username, password } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(path);
    await page.locator('#content:not([aria-busy])').waitFor();
    return { context, page, errors };
  }
  async function nav(page, section) {
    const link = page.locator('#nav-' + section);
    if (!(await link.isVisible())) await page.locator('#menu').click();
    await link.click();
    await page.locator('#nav-' + section + '[aria-current=page]').waitFor({ state: 'attached' });
    await page.locator('#content:not([aria-busy])').waitFor();
  }
  async function send(page, text) {
    await page.locator('#messageText').fill(text);
    await page.locator('#send').click();
    await page.locator('#timeline .own .bubble').filter({ hasText: text }).first().waitFor();
  }
  const note = 'The test release needs a documented preview URL.';
  const goal = [
    'Document the release and the steps another employee needs to reproduce it.',
    'Cover the public page, the internal issue board, and the decision behind each change.',
    'Include the verification result, the release reference, and a handoff for the next reviewer.',
  ].join(' ');
  const title = 'Review the release notes';
  const releaseUrl = 'https://example.org/releases/test';
  const group = 'Release planning';
  const privateText = 'Employee-only conversation fixture.';
  try {
    await prepareOwner();
    const baseURL = await startServer();
    assert.equal((await fetch(baseURL + '/')).status, 401);
    assert.equal(
      (await fetch(baseURL + '/api/company/directory', { method: 'POST', headers: { Origin: baseURL } }))
        .status,
      401,
    );
    browser = await chromium.launch({
      executablePath: process.env.PEROTTINO_CHROMIUM_PATH || undefined,
      headless: true,
    });
    const first = await openPage(baseURL, { width: 1200, height: 820 });
    const { page } = first;
    const authenticatedApi = async (op, input = {}) => {
      const r = await first.context.request.post('/api/company/' + op, {
        headers: { 'X-Requested-With': 'owner-console' },
        data: input,
      });
      assert(r.ok(), op + ' returned ' + r.status());
      return r.json();
    };

    const chief = (await authenticatedApi('directory')).agents.find(employee => employee.isCeo || employee.id === 'ceo');
    await page.getByRole('heading', { name: 'Dashboard', exact: true }).waitFor();
    await page.getByRole('list', { name: 'Employee agendas' }).getByRole('link', { name: chief.name, exact: true }).waitFor();
    assert.equal(await page.locator('#nav-goals, #nav-tasks').count(), 0);
    await nav(page, 'settings');
    await page.getByRole('button', { name: 'Payment methods', exact: true }).click();
    await page.getByText('No employees have requested a payment method.', { exact: true }).waitFor();
    // Change pages while the previous request is still in flight.
    let releaseActivity;
    const activityGate = new Promise((resolve) => { releaseActivity = resolve; });
    await page.route('**/api/company/activity.timeline', async (route) => {
      await activityGate;
      await route.continue();
    }, { times: 1 });
    await page.locator('#nav-activity').click();
    await page.getByRole('heading', { name: 'Company events', exact: true }).waitFor();
    await nav(page, 'files');
    const activityFinished = page.waitForResponse((response) => response.url().endsWith('/api/company/activity.timeline'));
    releaseActivity();
    await activityFinished;
    await page.waitForLoadState('networkidle');
    assert.equal(await page.getByRole('button', { name: 'New document', exact: true }).count(), 1);
    await nav(page, 'directory');
    await page.locator('#directory-search').fill('@ceo');
    await page.getByRole('button', { name: 'Message ' + chief.name, exact: true }).click();
    await send(page, 'Hello, ' + chief.name + '.');
    await page.locator('#timeline .employee .bubble').first().waitFor();
    const noWork = await authenticatedApi('company.overview');
    assert.deepEqual(noWork.goals, []);
    assert.deepEqual(noWork.tasks, []);
    await send(page, 'remember ' + note);
    await page.locator('#timeline .employee .bubble').filter({ hasText: 'saved that note' }).waitFor();
    await page.locator('#memoryButton').click();
    await page.locator('#dialog').getByText(note, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Source message' }).click();
    await page
      .locator('#dialog .bubble')
      .filter({ hasText: 'remember ' + note })
      .waitFor();
    await page.locator('#dialog-close').click();
    await snapshot(page, 'desktop-chat');
    await send(page, 'hire Engineer');
    await page
      .locator('#timeline .employee .bubble')
      .filter({ hasText: /hir(ed|e)/i })
      .waitFor();
    const employees = (await authenticatedApi('directory')).agents;
    const engineer = employees.find((a) => a.role.toLowerCase() === 'engineer');
    assert(engineer && engineer.managerId === 'ceo', 'CEO hire should be a distinct direct report');

    // The request crosses the same employee domain boundary used by the company broker.
    const paymentRecords = makeSqliteRecords({ filename: join(dataDir, 'company.sqlite') });
    try {
      await createPayments({records:paymentRecords}).execute(engineer.id, 'payment.request', {
        reason:'A provider subscription for the project audit.',requestId:'smoke-method',
      });
    } finally { paymentRecords.close(); }
    await checkOwnerTools({ page, nav, employeeId: engineer.id });
    await checkCostReport(page);
    await checkPortalFileLinks({ page, nav, api: authenticatedApi, employeeId: engineer.id });
    // Seed an employee-to-employee exchange through the real domain boundary.
    // The public owner API intentionally cannot impersonate either employee.
    const records = makeSqliteRecords({ filename: join(dataDir, 'company.sqlite') });
    let hidden;
    try {
      const service = createConversations({
        records,
        employee: async (id) => employees.find((a) => a.id === id),
      });
      hidden = (await service.execute('ceo', 'conversations.dm', { peerId: engineer.id })).conversation;
      await service.execute('ceo', 'messages.post', {
        conversationId: hidden.id,
        text: privateText,
        responders: [],
        requestId: 'browser-fixture',
      });
    } finally {
      records.close();
    }
    await nav(page, 'chat');
    const latestChat = page.locator('.feed-message').filter({has:page.getByText(privateText,{exact:true})});
    await latestChat.waitFor();
    await latestChat.locator('.feed-route').getByText(engineer.name,{exact:true}).waitFor();
    await page.getByText('The follow-up stays in this thread.', {exact:true}).waitFor();
    await page.getByRole('heading', {name:'Working together'}).waitFor();
    assert.equal(await page.locator('#composer').count(), 0);
    const channels = page.getByRole('navigation', {name:'Message channels'});
    await channels.getByRole('link', {name:'Email',exact:true}).click();
    await channels.locator('a[aria-current="page"]').filter({hasText:/^Email$/}).waitFor();
    await page.locator('.feed-kind.email').first().waitFor();
    assert.equal(await page.locator('.feed-message').getByText(privateText,{exact:true}).count(),0);
    await channels.getByRole('link', {name:'Chat',exact:true}).click();
    await channels.locator('a[aria-current="page"]').filter({hasText:/^Chat$/}).waitFor();
    await latestChat.waitFor();
    assert.equal(await page.locator('.feed-kind.email').count(),0);
    await nav(page, 'mail');
    await page.getByText('The follow-up stays in this thread.', {exact:true}).waitFor();
    assert.equal(await page.getByLabel('Mailbox',{exact:true}).inputValue(),'');
    await nav(page, 'directory');
    const chart = page.getByRole('list', { name: 'Reporting lines' });
    const ceoTeam = chart.locator(':scope > li').filter({has: page.locator('.directory-person strong', {hasText:chief.name})});
    assert.equal(await ceoTeam.locator(':scope > .directory-person strong').textContent(), chief.name);
    await ceoTeam.locator(':scope > details > ul > li').getByText(engineer.name, {exact:true}).waitFor();
    await ceoTeam.locator(':scope > details > summary').click();
    assert.equal(await ceoTeam.locator(':scope > details > ul').isVisible(), false);
    await page.getByRole('button', {name:'Employee list',exact:true}).click();
    await page.getByText('Reports to ' + chief.name, {exact:true}).waitFor();
    await page.locator('#directory-search').fill(engineer.name);
    await page.getByRole('button', { name: 'Profile', exact: true }).click();
    const profileModal = page.locator('#dialog');
    await profileModal.getByRole('link', {name:'Inspect chats'}).waitFor();
    assert.equal(await profileModal.getByRole('link', {name:'Inspect email'}).getAttribute('href'),
      '#admin?view=email&employeeId=' + encodeURIComponent(engineer.id));
    await profileModal.getByRole('link', {name:'Inspect email'}).click();
    const emailEmployee = page.getByLabel('Employee', {exact:true});
    await emailEmployee.waitFor();
    assert.equal(await emailEmployee.inputValue(),engineer.id);
    await nav(page, 'directory');
    await page.locator('#directory-search').fill(engineer.name);
    await page.getByRole('button', { name: 'Profile', exact: true }).click();
    await page.getByRole('button', { name: 'Pause employee', exact: true }).click();
    await page.locator('#dialog').waitFor({ state: 'hidden' });

    await nav(page, 'dashboard');
    await page.getByRole('list', { name: 'Employee agendas' }).getByRole('link', { name: engineer.name, exact: true }).click();
    await page.getByRole('heading', { name: engineer.name, exact: true }).waitFor();
    await page.getByRole('button', { name: 'Message ' + engineer.name }).waitFor();
    await page.getByRole('heading', { name: 'Decision journal' }).waitFor();
    await nav(page, 'dashboard');
    await snapshot(page, 'desktop-dashboard');
    await checkBoard({page,nav,chief});
    const sourceProject = await checkProjectCreation({
      page,
      nav,
      send,
      api: authenticatedApi,
      engineer,
    });
    await nav(page, 'messages');
    assert.equal(await page.locator('[data-conversation-id="' + hidden.id + '"]').count(), 0);
    await page.getByRole('button', { name: 'New group', exact: true }).click();
    await page.getByLabel('Group name').fill(group);
    await page.locator('#dialog').getByRole('checkbox', { name: new RegExp(chief.name) }).check();
    await page
      .locator('#dialog')
      .getByRole('checkbox', { name: new RegExp(engineer.name) })
      .check();
    await page.getByRole('button', { name: 'Create group', exact: true }).click();
    await page.getByRole('heading', { name: group, exact: true }).waitFor();
    await send(page, 'Shared release update.');
    assert.equal(await page.locator('#timeline .employee').count(), 0);
    await nav(page, 'admin');
    await page.getByLabel('Employee', {exact:true}).selectOption(engineer.id);
    await page.getByLabel('Audience', {exact:true}).selectOption('internal');
    await page.waitForURL(url => url.hash.includes('scope=internal') && url.hash.includes('employeeId=' + engineer.id));
    assert.equal(await page.locator('#composer').count(), 0);
    await page.locator('[data-conversation-id="' + hidden.id + '"]').click();
    await page.getByText(privateText, { exact: true }).waitFor();
    assert.equal(await page.locator('#composer').count(), 0);
    await page.getByRole('button', { name: 'Audit log', exact: true }).click();
    await page.locator('#dialog').getByText('Admin messages read', { exact: true }).first().waitFor();
    await page.locator('#dialog-close').click();
    await nav(page, 'messages');
    assert.equal(await page.getByText(privateText, { exact: true }).count(), 0);
    assert.equal(await page.locator('[data-conversation-id="' + hidden.id + '"]').count(), 0);
    assert.deepEqual(first.errors, []);
    await first.context.close();
    await stopServer();

    // Seed the employee's own checkpoint and a native handoff before restarting the local app.
    const storedEmployees = createStore(dataDir);
    const workRecords = makeSqliteRecords({ filename: join(dataDir, 'company.sqlite') });
    const employeeState = (operation) => storedEmployees.setEmployeeState({ operation, agentId: engineer.id, requestId: crypto.randomUUID() });
    try {
      assert.ok(employeeState('resume').ok);
      const handoff = await prepareProjectHandoff({
        records: workRecords,
        store: storedEmployees,
        dataDir,
        project: sourceProject,
        employeeId: engineer.id,
      });
      const agendas = createCompanyService({ records: workRecords, store: storedEmployees });
      const { agenda } = await agendas.execute(engineer.id, 'agenda.get', {});
      await agendas.execute(engineer.id, 'agenda.save', {
        expectedRevision: agenda.revision, requestId: crypto.randomUUID(),
        focus: goal, goals: ['Verify the published release'], tasks: [title],
        nextWakeAt: Date.now() + 60 * 60 * 1000,
        decision: 'Inspect the published release record', reason: 'The reviewer needs a reproducible handoff.',
        evidence: [releaseUrl, 's3://evidence-records/release%20report.txt', 'javascript:alert(1)', handoff.sha],
      });
      assert.ok(employeeState('pause').ok);
    } finally {
      workRecords.close();
      storedEmployees.close();
    }

    const second = await openPage(await startServer(), { width: 390, height: 844 }, '/chat');
    const mobile = second.page;
    await checkBoardMobile({page:mobile,nav});
    await checkHandoffAndCapacity({ page: mobile, nav });
    await checkBrowserControl({ page: mobile, nav });
    await nav(mobile, 'messages');
    await mobile.locator('#conversation-list').getByRole('button', { name: chief.name, exact: true }).click();
    await mobile
      .locator('#timeline')
      .getByText('remember ' + note, { exact: true })
      .waitFor();
    await send(mobile, 'recall release');
    await mobile.locator('#timeline .employee .bubble').filter({ hasText: note }).last().waitFor();
    await mobile.locator('#memoryButton').click();
    await mobile.locator('#dialog').getByText(note, { exact: true }).waitFor();
    await mobile.locator('#dialog-close').click();
    assert(
      await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'mobile transcript overflows',
    );
    await snapshot(mobile, 'mobile-chat');
    await nav(mobile, 'dashboard');
    const agendaSummary = mobile.locator('.agenda-summary').filter({ has: mobile.getByRole('link', { name: engineer.name, exact: true }) });
    await agendaSummary.getByText(goal, { exact: true }).waitFor();
    assert(await agendaSummary.locator('.agenda-focus').evaluate((node) => node.clientHeight < node.scrollHeight));
    await agendaSummary.getByRole('link', { name: engineer.name, exact: true }).click();
    await mobile.getByRole('heading', { name: engineer.name, exact: true }).waitFor();
    for (const text of [goal, title, 'Verify the published release', 'Inspect the published release record',
      'The reviewer needs a reproducible handoff.', 'Next initiative'])
      await mobile.getByText(text, { exact: true }).waitFor();
    assert.equal(await mobile.getByRole('link', { name: releaseUrl }).getAttribute('href'), releaseUrl);
    const artifactLink = mobile.getByRole('link', { name: 's3://evidence-records/release%20report.txt' });
    const artifactUrl = new URL(await artifactLink.getAttribute('href'));
    assert.equal(artifactUrl.hostname, 's3.console.aws.amazon.com');
    assert.equal(artifactUrl.searchParams.get('prefix'), 'release report.txt');
    assert.equal(await mobile.getByRole('link', { name: 'javascript:alert(1)' }).count(), 0);
    assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile agenda overflows');
    await mobile.getByRole('button', { name: 'Message ' + engineer.name }).click();
    await mobile.locator('#composer').waitFor();
    await mobile.getByRole('heading', { name: engineer.name, exact: true }).waitFor();
    await nav(mobile, 'directory');
    await mobile.locator('#directory-search').fill(engineer.name);
    await mobile.getByRole('button', { name: 'Profile', exact: true }).click();
    await mobile.getByRole('button', { name: 'Resume employee', exact: true }).click();
    await mobile.locator('#dialog').waitFor({ state: 'hidden' });
    await mobile.locator('#directory-search').fill(engineer.name);
    await mobile.getByRole('button', { name: 'Profile', exact: true }).click();
    // Simulate a team hired since this page loaded, then a concurrent roster change.
    const report = {id:'qa', name:'Jo Garcia', role:'QA', desiredState:'paused', managerId:engineer.id};
    const nested = {id:'analyst', name:'Lee Shah', role:'Analyst', desiredState:'active', managerId:report.id};
    const previous = {...report, id:'former', name:'Former report', desiredState:'fired'};
    const sibling = {...report, id:'finance', name:'Unrelated peer', managerId:chief.id};
    await mobile.route('**/api/company/directory', route => route.fulfill({
      json: {agents:[chief, engineer, nested, sibling, report, previous]},
    }), {times: 2});
    let attemptedTeam;
    await mobile.route('**/api/company/employee.fire', route => {
      attemptedTeam = route.request().postDataJSON();
      return route.fulfill({status:409, json:{error:'Team changed. Review the affected employees and try again.'}});
    }, {times: 1});
    await mobile.getByRole('button', { name: 'Fire employee', exact: true }).click();
    const firing = mobile.locator('#dialog');
    await firing.getByText(/will also fire 2 employees/).waitFor();
    assert.deepEqual(await firing.getByRole('list', {name:'Affected reports'}).getByRole('listitem').allTextContents(),
      ['Jo Garcia · QA (paused)', 'Lee Shah · Analyst']);
    const confirmTeam = firing.getByRole('button', {name:'Fire all 3 employees'});
    await confirmTeam.click();
    await firing.getByRole('alert').filter({hasText:/Team changed/}).waitFor();
    assert.equal(attemptedTeam.agentId, engineer.id);
    assert.deepEqual(attemptedTeam.expectedEmployeeIds, [engineer.id, report.id, nested.id].sort());
    await confirmTeam.click();
    await firing.getByText(/The team changed/).waitFor();
    await firing.getByRole('button', {name:'Confirm firing'}).waitFor();
    await mobile.getByRole('button', { name: 'Cancel', exact: true }).click();
    await mobile.getByRole('button', { name: 'Profile', exact: true }).click();
    await mobile.getByRole('button', { name: 'Fire employee', exact: true }).click();
    await mobile.getByRole('button', { name: 'Confirm firing', exact: true }).click();
    await mobile.locator('#dialog').waitFor({ state: 'hidden' });
    await nav(mobile, 'dashboard');
    assert(
      await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'mobile dashboard overflows',
    );
    await snapshot(mobile, 'mobile-dashboard');
    assert.deepEqual(second.errors, []);
    await second.context.close();
    console.log(
      'Company portal smoke passed for desktop, mobile, restart recovery, employee-owned agendas and evidence, private chat and mail, protected file versions, model configuration, hiring capacity, payment-method enrollment and revocation, Git handoffs and browser takeover.',
    );
  } finally {
    await browser?.close();
    await stopServer();
    await rm(dataDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await runCompanySmoke();
