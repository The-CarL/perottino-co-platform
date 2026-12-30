'use strict';
const byId = (id) => document.getElementById(id);
const content = byId('content');
const actions = byId('page-actions');
const dialog = byId('dialog');
const sections = {
  dashboard: 'Dashboard',
  agenda: 'Employee agenda',
  goals: 'Recorded goals',
  tasks: 'Recorded tasks',
  activity: 'Activity',
  chat: 'Team communications',
  messages: 'My chats',
  directory: 'Org chart & directory',
  admin: 'Inspect threads',
  files: 'Files',
  settings: 'Settings',
  projects: 'Projects',
  board: 'Shared board',
  mail: 'Mailboxes',
  browsers: 'Browsers',
};
let page = '',
  revision = 0,
  roster = [],
  chat = null,
  refreshTimer;
const drafts = new Map();
const requestKeys = new Map();

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'onClick') node.addEventListener('click', () => run(value));
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  node.append(...children.flat().filter((child) => child !== undefined && child !== null));
  return node;
}
const btn = (label, onClick, options = {}) => el('button', { type: 'button', onClick, ...options }, label);
const link = (pageName, label) => el('a', { href: '#' + pageName }, label);
const empty = (text) => el('p', { class: 'empty' }, text);
function notify(message = '') {
  const notice = byId('notice');
  notice.textContent = message;
  notice.hidden = !message;
}
async function run(fn) {
  try {
    await fn();
  } catch (error) {
    notify(error.message || 'The request could not be completed.');
  }
}
async function api(op, input = {}) {
  return request('/api/company/' + op, input);
}
async function request(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'owner-console' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || 'Unable to load this record. Please retry.');
    error.status = response.status;
    if (data.code === 'BROWSER_ACTION_UNCERTAIN' || data.code === 'BROWSER_ACTION_REJECTED')
      Object.assign(error, { outcome: data.outcome, actionId: data.actionId });
    throw error;
  }
  return data;
}
// An ambiguous response can be retried without creating a duplicate record.
async function change(op, input, transport = api) {
  const key = JSON.stringify([op, input]);
  const requestId = requestKeys.get(key) || crypto.randomUUID();
  const browserInput = op === 'browser.input' || op === 'browser.navigate';
  requestKeys.set(key, requestId);
  try {
    const result = await transport(op, { ...input, requestId });
    if (browserInput && result.outcome !== 'succeeded') throw new Error('Missing browser receipt.');
    requestKeys.delete(key);
    if (op === 'browser.resolve') {
      for (const [pending, id] of requestKeys)
        if (id === input.actionId) requestKeys.delete(pending);
    }
    return result;
  } catch (error) {
    // A lost HTTP response can also hide a successful provider submission.
    if (browserInput && !error.outcome && (!error.status || error.status >= 500))
      Object.assign(error, { outcome: 'unknown', actionId: requestId });
    // Only a confirmed rejection makes a fresh attempt safe.
    if (error.outcome === 'rejected') requestKeys.delete(key);
    throw error;
  }
}
const person = (id) => roster.find((a) => a.id === id);
const isChiefExecutive = (agent) => agent?.isCeo === true || (agent?.isCeo === undefined && agent?.id === 'ceo');
const nameOf = (id) => (id === 'owner' ? 'Owner' : person(id)?.name || id || 'Unassigned');
function summaryName(id) {
  const name = nameOf(id);
  return name === id && /^e-[a-f\d]{24}$/.test(id) ? 'Unlisted employee (' + id.slice(-6) + ')' : name;
}
const label = (value) =>
  String(value || '')
    .replace(/[_.-]/g, ' ')
    .replace(/^./, (c) => c.toUpperCase());
function date(value) {
  const time = new Date(value);
  return Number.isNaN(time.getTime())
    ? ''
    : time.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function status(value) {
  return el('span', { class: 'badge ' + value }, label(value));
}
function panel(title, body, extra) {
  return el(
    'section',
    { class: 'panel' },
    el('div', { class: 'section-head' }, el('h2', {}, title), extra),
    body,
  );
}
function facts(items) {
  const dl = el('dl', { class: 'details' });
  for (const [key, val] of items)
    if (val !== undefined && val !== '' && val !== null) dl.append(el('dt', {}, key), el('dd', {}, val));
  return dl;
}
let fieldNumber = 0;
function field(name, node) {
  const labelId = 'field-label-' + ++fieldNumber;
  node.setAttribute('aria-labelledby', labelId);
  return el('label', { class: 'field' }, el('span', { id: labelId }, name), node);
}
function input(name, max = 200) {
  return el('input', { name, required: true, maxlength: max });
}
function select(name, options) {
  return el(
    'select',
    { name, required: true },
    options.map(([val, text]) => el('option', { value: val }, text)),
  );
}
function activeEmployees() {
  return roster.filter((a) => a.desiredState !== 'fired');
}
function showDialog(title, ...children) {
  byId('dialog-title').textContent = title;
  byId('dialog-content').replaceChildren(
    ...children.filter((child) => child !== null && child !== undefined),
  );
  if (!dialog.open) dialog.showModal();
}
function form(title, fields, submitLabel, handle) {
  const failure = el('div', { class: 'error', role: 'alert', hidden: true });
  const submit = el('button', { type: 'submit', class: 'primary' }, submitLabel);
  const node = el(
    'form',
    {},
    ...fields,
    failure,
    el(
      'div',
      { class: 'form-actions' },
      btn('Cancel', () => dialog.close()),
      submit,
    ),
  );
  node.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    failure.hidden = true;
    try {
      await handle(new FormData(node));
    } catch (error) {
      failure.hidden = false;
      failure.textContent = error.message;
      failure.scrollIntoView({block:'center'});
    } finally {
      submit.disabled = false;
    }
  });
  showDialog(title, node);
}
function setMenu(open) {
  byId('sidebar').classList.toggle('open', open);
  byId('menu').setAttribute('aria-expanded', String(open));
  byId('menu-shade').hidden = !open;
}
byId('menu').addEventListener('click', () => setMenu(!byId('sidebar').classList.contains('open')));
byId('menu-shade').addEventListener('click', () => {
  setMenu(false);
  byId('menu').focus();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && byId('sidebar').classList.contains('open')) {
    setMenu(false);
    byId('menu').focus();
  }
});
document.querySelector('.skip').addEventListener('click', (event) => {
  event.preventDefault();
  setMenu(false);
  byId('main-content').focus();
});
byId('sidebar').addEventListener('click', (event) => {
  if (event.target.closest('a')) setMenu(false);
});
byId('dialog-close').addEventListener('click', () => dialog.close());
function pageName() {
  const hash = location.hash.slice(1).split('?')[0];
  return Object.hasOwn(sections, hash) ? hash : location.pathname === '/chat' ? 'chat' : 'dashboard';
}
function navigate(target) {
  if (page !== target) location.hash = target;
  else return render();
}
async function render() {
  const token = ++revision;
  clearTimeout(refreshTimer);
  refreshAgendaVisibility = undefined;
  const currentPage = pageName();
  page = currentPage;
  chat = null;
  if (dialog.open) dialog.close();
  notify();
  setMenu(false);
  byId('page-title').textContent = sections[currentPage];
  document.title = sections[currentPage] + ' · Perottino & Co.';
  const selectedNav = currentPage === 'agenda' ? 'dashboard' : currentPage;
  for (const item of document.querySelectorAll('nav [id^="nav-"]')) {
    if (item.id === 'nav-' + selectedNav) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  content.setAttribute('aria-busy', 'true');
  content.replaceChildren(empty('Loading…'));
  actions.replaceChildren();
  try {
    const directory = await api('directory');
    if (token !== revision) return;
    roster = directory.agents || [];
    showWorkforce(directory.operations);
    if (currentPage==='dashboard')
      actions.append(el('a',{href:routeTo('activity',{kind:'aws.denied'})},'AWS permission failures'));
    if (!['messages', 'admin'].includes(currentPage)) actions.append(btn('Refresh', render));
    if (currentPage === 'dashboard') await dashboard(token);
    if (currentPage === 'agenda') await agendaPage(token);
    if (currentPage === 'goals' || currentPage === 'tasks') await workPage(currentPage, token);
    if (currentPage === 'activity') await activityPage(token);
    if (currentPage === 'directory') await directoryPage(token);
    const extraPages = {
      chat: communicationsPage,
      files: filesPage,
      settings: settingsPage,
      projects: projectsPage,
      board: boardPage,
      mail: mailPage,
      browsers: browsersPage,
    };
    if (Object.hasOwn(extraPages, currentPage)) await extraPages[currentPage](token);
    if (currentPage === 'messages' || currentPage === 'admin') await chatPage(currentPage === 'admin', token);
  } catch (error) {
    if (token === revision) {
      markStale();
      content.replaceChildren(empty('The workspace could not be loaded.'), btn('Retry', render));
      notify(error.message);
    }
  } finally {
    if (token === revision) content.removeAttribute('aria-busy');
  }
}
window.addEventListener('hashchange', () => {
  byId('main-content').focus();
  void render();
});
const workOps = { goals: 'goal', tasks: 'task' };
function workRow(kind, row) {
  const task = kind === 'tasks';
  return el(
    'li',
    { class: 'row' },
    btn('', () => showWork(kind, row.id), {
      class: 'row-link',
      'aria-label': (task ? 'Task ' : 'Goal ') + (task ? row.title : row.outcome),
    }),
  );
}
function workList(kind, items, emptyText) {
  if (!items.length) return empty(emptyText);
  const rows = el('ul', { class: 'rows' });
  for (const row of items) {
    const task = kind === 'tasks',
      li = workRow(kind, row);
    li.firstElementChild.append(
      el('div', { class: 'item-line' }, el('strong', {}, task ? row.title : row.outcome), status(row.status)),
      el(
        'p',
        {},
        task
          ? nameOf(row.assigneeId)
          : nameOf(row.accountableId) +
              ' · ' +
              Number(row.taskCount || 0) +
              (row.taskCount === 1 ? ' task' : ' tasks'),
      ),
    );
    rows.append(li);
  }
  return rows;
}
// Business activity shows consequences and relevant work. Identifiers for private
// communications and provider actions appear only on the audited owner read.
function auditEventDetails(event) {
  const rows = [];
  for (const [key, title] of [
    ['policyVersion', 'Policy revision'],
    ['managerId', 'Manager'],
    ['accountableId', 'Accountable employee'],
    ['assigneeId', 'Assignee'],
    ['reviewerId', 'Reviewer'],
    ['amountKind', 'Amount type'],
    ['amountCents', 'Amount (USD)'],
    ['purpose', 'Purpose'],
    ['reasonCode', 'Reason'],
    ['projectId', 'Project ID'],
    ['goalId', 'Goal ID'],
    ['taskId', 'Task ID'],
    ['jobId', 'Job ID'],
    ['buildId', 'Build ID'],
    ['grantId', 'Hiring grant'],
    ['fundingGrantId', 'Funding grant'],
    ['proposalId', 'Proposal ID'],
    ['reservationId', 'Reservation ID'],
    ['resourceId', 'Resource ID'],
    ['threadId', 'Email thread ID'],
    ['conversationId', 'Conversation ID'],
    ['messageId', 'Message ID'],
    ['browserSessionId', 'Browser session ID'],
    ['browserProfileId', 'Browser profile ID'],
    ['browserActionId', 'Browser action ID'],
    ['traceId', 'Trace ID'],
  ]) {
    const value = event[key];
    if (value === undefined || value === null) continue;
    if (key === 'amountCents') rows.push([title, currency(value)]);
    else if (['managerId', 'accountableId', 'assigneeId', 'reviewerId'].includes(key))
      rows.push([title, nameOf(value)]);
    else if (['amountKind', 'reasonCode', 'purpose'].includes(key)) rows.push([title, label(value)]);
    else rows.push([title, el('code', {}, String(value))]);
  }
  if (rows.length)
    return el('details', { class: 'event-trace' }, el('summary', {}, 'Audit details'), facts(rows));
}

const awsDenialReasons={
  access_denied:'The blocking policy is unknown.',
  explicit_deny:'A policy explicitly denies this action.',
  no_identity_policy:'No identity policy allows this action.',
  no_resource_policy:'No resource policy allows this action.',
  permissions_boundary:'AWS cited the permissions boundary.',
  service_control_policy:'AWS cited a service control policy.',
  session_policy:'AWS cited a session policy.',
  resource_control_policy:'AWS cited a resource control policy.',
  vpc_endpoint_policy:'AWS cited a VPC endpoint policy.',
};

// A command can report an older AWS denial even when the command itself succeeds.
// Keep the observed AWS action, its source and the shell result distinct.
function denialSummary(event) {
  const source = {
    iam:'IAM action from the error message',
    api:'AWS API operation',
    cli:'Operation inferred from the CLI command',
    unknown:'Operation unknown',
  }[event.actionSource];
  const shell = event.itemId && [
    event.commandName || 'command output',
    event.shellStatus && 'shell '+event.shellStatus,
    event.exitCode !== undefined && 'exit '+event.exitCode,
  ].filter(Boolean).join(' · ');
  return el('div',{class:'denial-summary'},
    source ? el('small',{},source) : null,
    el('p',{},awsDenialReasons[event.reasonCode] || 'The blocking policy is unknown.'),
    event.apiAction ? el('small',{},'API operation ',el('code',{},event.apiAction)) : null,
    el('small',{},shell ? ['Observed in ',el('code',{},shell)] : 'Reported by the application API.'),
    event.resourceId ? el('small',{},'Resource fingerprint ',el('code',{},event.resourceId)) :
      event.resourceScope==='*' ? el('small',{},'Resource scope ',el('code',{},'*')) : null,
    el('small',{},event.awsRequestId ? [event.awsRequestId.startsWith('aws-')?'Request fingerprint ':'AWS request ID ',
      el('code',{},event.awsRequestId)] : 'AWS request ID unavailable'));
}

// Only render known metadata. Read employee decisions from the journal on demand.
function eventDiagnostics(event) {
  const rows=[
    ['Observed at',event.at],['Employee ID',event.employeeId],['Turn ID',event.turnId],
    ['Task generation',event.taskGeneration],['Item ID',event.itemId],['Trace ID',event.traceId],['Event ID',event.id],
    ['Configuration revision',event.guidance?.ownerVersion],['SOUL revision',event.guidance?.soulVersion],
    ['Reason code',event.reasonCode],['Action fingerprint',event.actionId],
    ['Access path',event.accessPath],['Target class',event.targetClass],
    ['Caller type',event.principalType],['Caller fingerprint',event.principalId],
    ['Duration (ms)',event.durationMs],['Helper reference',event.helperRef],
    ['Message ID',event.messageId],['In reply to',event.replyTo],['Commit',event.commitSha],
  ].filter(([,value])=>value!=null);
  if (rows.length) return el('details',{class:'event-trace'},
    el('summary',{},'Diagnostics'),facts(rows.map(([title,value])=>[title,el('code',{},value)])));
}

function denialCountNote(event) {
  if (event.denialCount) return el('small',{class:'shell-denials'},
    event.denialCount===1 ? '1 AWS denial observed' : event.denialCount+' AWS denials observed');
}

function eventList(events, audited = false, compact = false, links) {
  if (!events.length) return empty('Company activity will appear here.');
  const employeeName = compact ? summaryName : nameOf;
  return el(
    'ol',
    { class: 'rows' },
    events.map((event) => {
      const denial = event.kind==='aws.denied';
      const shell = event.kind==='native.shell';
      const title = ({'aws.denied':'AWS permission failure','native.shell':'Shell command','native.file':'File edit','native.subagent':'SDK subagent','tool.executed':'Tool call',
        'inbox.detected':'Detected during a turn',
        'inbox.presented':event.action==='read'?'Opened during a turn':'Shown in an inbox list'})[event.kind] || label(event.kind);
      const who = event.actor ? employeeName(event.actor) : '';
      const people = [who, event.employeeId && event.employeeId!==event.actor && employeeName(event.employeeId)].filter(Boolean).join(' → ');
      const time=event.at || event.createdAt;
      const details = [people, compact ? date(time) : new Date(time).toLocaleString(undefined,
        {month:'short',day:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit'}), event.status && label(event.status),
        ['turn.deferred','turn.interrupted'].includes(event.kind) && label(event.reasonCode)]
        .filter(Boolean)
        .join(' · ');
      if (compact) {
        // The complete event and trace links remain available in Activity.
        const subject = event.taskId ? 'View related task' : event.goalId && 'View related goal';
        return el('li', { class: 'row event' },
          el('div', {},
            el('strong', {}, event.turnId ? el('a',{href:routeTo('activity',{turnId:event.turnId})},title) : title),
            event.action || event.commandName ? el('code',{class:'event-action'},denial ? event.action : event.commandName || event.action) : null,
            denialCountNote(event),
            subject && btn(subject, () => event.taskId ? showWork('tasks', event.taskId) : showWork('goals', event.goalId), {
              class: 'link event-subject',
            }),
            el('small', {}, details),
          ),
        );
      }
      const related = el('div', { class: 'actions' });
      if (event.kind==='turn.deferred' && event.employeeId && event.agendaRevision)
        related.append(btn('Recovery note',()=>showAgendaEntry(event.employeeId,event.agendaRevision),{class:'link'}));
      if (!audited && event.kind==='agenda.saved' && event.employeeId && event.agendaRevision)
        related.append(btn('Decision and evidence',()=>showAgendaEntry(event.employeeId,event.agendaRevision),{class:'link'}));
      if (!audited && (event.threadId || event.conversationId)) {
        const channel=event.threadId ? 'email' : 'chat';
        const threadId=event.threadId || event.conversationId;
        related.append(el('a',{href:routeTo('chat',{channel,threadId})},channel==='email'?'Email thread':'Conversation'));
        if (event.messageId) related.append(btn('Read message',async ()=>{
          const {message}=await api('communications.read',{channel,threadId,messageId:event.messageId});
          showDialog(channel==='email'?'Email':'Chat message',communicationCard(message,communicationPeople(message)));
        },{class:'link'}));
      }
      if (!audited && /^(?:m-[a-f0-9]{40}|[a-f0-9]{64})$/.test(event.messageId) && event.messageId!==routeOption('messageId'))
        related.append(el('a',{href:routeTo('activity',{messageId:event.messageId})},'Message history'));
      if (!audited && event.replyTo && event.replyTo!==routeOption('messageId'))
        related.append(el('a',{href:routeTo('activity',{messageId:event.replyTo})},'Original message history'));
      if (!audited && event.projectId && (event.prNumber || event.commitSha))
        related.append(btn(event.prNumber ? 'PR #'+event.prNumber : 'Project commit',()=>projectDialog(event.projectId),{class:'link'}));
      if (!audited && (shell || denial) && event.turnId && event.itemId && event.itemId!==routeOption('itemId'))
        related.append(el('a',{href:routeTo('activity',{turnId:event.turnId,itemId:event.itemId})},'View command'));
      if (!audited && event.turnId && event.turnId!==routeOption('turnId'))
        related.append(el('a',{href:routeTo('activity',{turnId:event.turnId})},'View turn'));
      if (!audited && event.traceId && links?.logs && /^[a-f0-9]{32}$/.test(event.traceId)) {
        const trace = new URL(links.logs);
        trace.hash = 'xray:traces/1-'+event.traceId.slice(0,8)+'-'+event.traceId.slice(8);
        related.append(webLink(trace.href,'Open trace'));
      }
      if (event.taskId)
        related.append(btn('Open task', () => showWork('tasks', event.taskId), { class: 'link' }));
      if (event.goalId)
        related.append(btn('Open goal', () => showWork('goals', event.goalId), { class: 'link' }));
      return el(
        'li',
        { class: 'row event' },
        el('span', { class: denial || event.status==='failed' ? 'event-mark denied' : 'event-mark', 'aria-hidden': 'true' }),
        el(
          'div',
          {},
          el('strong', {}, title),
          denial || (shell && event.commandName) ? el('code',{class:'event-action'},denial ? event.action : event.commandName) :
            event.action ? el('span',{class:'event-action'},label(event.action)) : null,
          event.requirementId ? el('small',{},'Related requirement ',el('code',{},event.requirementId)) : null,
          denial ? denialSummary(event) : null,
          event.helperRef ? el('small',{},'Helper '+event.helperRef.slice(0,8)) : null,
          shell && event.shellDetail ? el('small',{},[
            event.shellDetail.options.join(' '),
            event.shellDetail.omitted && 'Arguments or shell syntax omitted',
            ({workspace:'Workspace',changed:'Directory changed · path withheld',unknown:'Directory unknown'})[event.shellDetail.directory],
          ].filter(Boolean).join(' · ')) : null,
          shell ? el('div',{class:'shell-result'},
            event.exitCode !== undefined ? el('small',{},'Exit code '+event.exitCode) : null,
            event.durationMs !== undefined ? el('small',{},event.durationMs.toLocaleString()+' ms') : null,
            event.reasonCode && event.reasonCode!=='aws_denied' ? el('small',{},label(event.reasonCode)) : null,
            denialCountNote(event)) : null,
          event.fileCount !== undefined ? el('small',{},event.fileCount+' '+(event.fileCount===1 ? 'file' : 'files')+' affected') : null,
          event.fileSha256 ? el('details',{class:'event-trace'},el('summary',{},'File receipt'),facts([['Version',event.fileVersion],['SHA-256',el('code',{},event.fileSha256)]])) : null,
          el('small', {}, details),
          related.childElementCount ? related : null,
          audited ? auditEventDetails(event) : eventDiagnostics(event),
        ),
      );
    }),
  );
}
async function workPage(kind, token) {
  const states =
    kind === 'tasks' ? ['ready', 'running', 'waiting', 'blocked', 'submitted', 'done'] : ['active', 'done'];
  const pick = select('status', [['', 'All statuses'], ...states.map((s) => [s, label(s)])]);
  const rows = el('div');
  const more = btn('Load more', load);
  const records = [];
  let after,
    loading = false;
  function draw() {
    rows.replaceChildren(
      workList(
        kind,
        records.filter((r) => !pick.value || r.status === pick.value),
        'No ' + kind + ' match this view.',
      ),
    );
  }
  pick.addEventListener('change', draw);
  async function load() {
    if (loading) return;
    loading = true;
    more.disabled = true;
    try {
      const res = await api(workOps[kind] + '.list', { limit: 50, ...(after ? { after } : {}) });
      if (token !== revision) return;
      records.push(...res[kind]);
      after = res.next;
      more.hidden = !after;
      draw();
    } finally {
      loading = false;
      more.disabled = false;
    }
  }
  content.replaceChildren(
    el('div', { class: 'tools' }, el('label', {}, 'Status', pick)),
    el('section', { class: 'panel' }, rows, el('div', { class: 'page-more' }, more)),
  );
  await load();
}
function activityViews({kind,status,...scope}) {
  const views=[['All events',{}],['Shell commands',{kind:'native.shell'}],
    ['Failed commands',{kind:'native.shell',status:'failed'}],['AWS permission failures',{kind:'aws.denied'}]];
  return el('div',{class:'activity-views',role:'group','aria-label':'Activity views'},views.map(([title,view])=>
    el('a',{href:routeTo('activity',{...scope,...view}),
      'aria-current':view.kind===kind && view.status===status ? 'page' : null},title)));
}

function matchesActivity(event,query) {
  return [event.kind,event.status,event.commandName,event.action,event.apiAction,event.reasonCode,event.principalType,
    event.requirementId,event.accessPath,event.targetClass,event.helperRef,
    event.messageId,event.replyTo,event.commitSha,event.shellDetail?.options.join(' '),
    label(event.kind),label(event.reasonCode),event.shellStatus,
    event.exitCode!==undefined ? 'exit code '+event.exitCode : undefined,
    event.actor,event.employeeId,summaryName(event.actor || event.employeeId),event.turnId,event.itemId,
    event.actionId,event.awsRequestId,event.principalId,event.resourceId,event.traceId,event.id]
    .some(value=>typeof value==='string' && value.toLowerCase().includes(query));
}

function activityCounts(events,total,more) {
  const shells=events.filter(event=>event.kind==='native.shell');
  const denials=events.filter(event=>event.kind==='aws.denied');
  const requests=denials.map(event=>event.awsRequestId).filter(Boolean);
  const distinct=new Set(requests).size;
  const count=(n,title,plural=title)=>el('span',{},el('strong',{},n),' '+(n===1?title:plural));
  const stats=[count(events.length,'shown')];
  if(shells.length) stats.push(count(shells.filter(e=>e.status==='failed').length,'shell failure','shell failures'),
    count(shells.filter(e=>e.status==='unknown').length,'unknown shell outcome','unknown shell outcomes'));
  if(denials.length) stats.push(count(denials.length,'denial observed','denials observed'),
    count(distinct,'distinct request ID','distinct request IDs'),
    count(requests.length-distinct,'repeat sighting','repeat sightings'),count(denials.length-requests.length,'without an ID','without IDs'));
  return el('div',{},
    el('div',{class:'activity-counts'},stats),
    el('small',{},'Based on '+total+' loaded '+(total===1?'event.':'events.')+(more?' Earlier events are available.':''),
      denials.length?' Commands may report past denials. Requests without IDs cannot be deduplicated.':''));
}

// Never turn receipt, model usage or a successful tool call into a claim
// about what a customer experienced. Narrow this summary to loaded evidence.
function turnEvidence(events,usage,more) {
  const [turn]=observedTurns(events);
  if (!turn) return null;
  const saved=events.find(e=>e.kind==='agenda.saved' || e.kind==='turn.deferred');
  const helperSpans=usage?.calls.filter(call=>call.usageKind==='subagent' && call.startedMs!=null) || [];
  const during=events.filter(event=>['native.shell','native.file','inbox.presented','tool.executed'].includes(event.kind)
    && helperSpans.some(span=>span.startedMs<=Date.parse(event.at) && span.finishedMs>=Date.parse(event.at)));
  const receipt=events.find(e=>e.fileSha256 || e.mergeSha || e.kind==='mail.status');
  const work=person(turn.actor);
  const runTime=(turn.last-turn.first)/1000;
  return el('div',{class:'turn-evidence'},
    el('strong',{},summaryName(turn.actor)+' · '+turn.result),
    el('small',{},(more?'Loaded observations span ':'Observed span ')+runTime.toLocaleString()+' s',
      receipt ? ' · Latest receipt '+label(receipt.kind)+' '+(receipt.status || '') : ' · No linked provider receipt in these events'),
    el('small',{},!helperSpans.length?'Helper overlap unknown.':
      during.length+' parent events timestamped during helper spans. Timestamps alone cannot establish useful parallel work.'),
    el('div',{class:'actions'},
      saved && btn('Employee’s account',()=>showAgendaEntry(saved.employeeId,saved.agendaRevision),{class:'link'}),
      work && employeeAgendaLink(work,'Current dependencies and next wake')));
}

function executionSummary(data) {
  const usage=data.usage;
  if (!usage) return sectionNote(data.usageUnavailable ? 'Turn usage could not be loaded.' :
    'No usage receipts linked yet. The turn may still be running or predate turn metering.');
  const totals=usage.totals;
  const billing=usageSplit(totals).map(part=>el('div',{},el('strong',{},part.label),
    el('span',{},part.tokens),part.estimate));
  const stamp=ms=>new Date(ms).toISOString().slice(11,23);
  const calls=usage.calls.slice().sort((a,b)=>(a.startedMs ?? Date.parse(a.at))-(b.startedMs ?? Date.parse(b.at)));
  return el('section',{class:'turn-usage','aria-label':'Turn usage'},
    el('div',{class:'turn-totals'},billing),
    el('small',{},usage.truncated?'First 100 calls only. ':usage.partial?'Partial coverage. ':'',
      priceCoverage(totals).text+'. Full turn estimate includes each observed helper call once. AWS billing may differ.'),
    el('details',{},el('summary',{},'Model calls · '+totals.calls+' direct · '+totals.subagentTurns+' helper'),
      el('small',{},'Model spans in UTC. Matching decision numbers link helpers to their parent.'),
      el('ol',{class:'rows'},calls.map(call=>el('li',{class:'row'},el('div',{},
        el('strong',{},summaryName(call.employee)+' · '+(call.usageKind==='subagent'?
          'Helper '+(call.helperRef?.slice(0,8) || 'unidentified'):'Direct')),
        el('small',{},['Decision '+call.decisionRef.slice(0,8),call.model,call.reasoningEffort,label(call.status),usageCount(call.totalTokens)+' tokens',
          usageDollars(call.estimatedUsd),call.pricingStatus!=='complete' && label(call.pricingStatus)].filter(Boolean).join(' · ')),
        el('small',{},call.startedMs ? stamp(call.startedMs)+' – '+stamp(call.finishedMs)+' · '+
          (call.finishedMs-call.startedMs).toLocaleString()+' ms' : 'Span unavailable · recorded '+date(call.at))))))));
}

async function activityPage(token) {
  const filters = Object.fromEntries(['employeeId','kind','status','turnId','itemId','messageId','since','until']
    .map(key=>[key,routeOption(key)]).filter(([,value])=>value));
  const employee=optionSelect('employeeId',[['','All employees'],['owner','Owner'],...roster.map(a=>[a.id,a.name+' · '+a.role])],filters.employeeId,false);
  const kinds=['turn.started','turn.interrupted','turn.deferred','model.failed','aws.denied','native.shell','native.file','native.subagent','tool.executed','message.posted','inbox.detected','inbox.presented','mail.queued','mail.dispatched','mail.status','file.written','agenda.saved','browser.action','browser.resolved'];
  const kind=textControl('kind',filters.kind,{required:false,max:80});
  kind.setAttribute('list','activity-kinds');
  const statuses=['started','detected','presented','succeeded','rejected','failed','interrupted','denied','unknown','queued','sending','sent','delivered','bounced','complained','uncertain','refused'];
  if(filters.status&&!statuses.includes(filters.status)) statuses.push(filters.status);
  const outcome=optionSelect('status',[['','All outcomes'],...statuses.map(s=>[s,label(s)])],filters.status,false);
  const timeInput = key => {
    const control = textControl(key,'',{type:'datetime-local',required:false});
    const instant = new Date(filters[key]);
    if (Number.isFinite(instant.getTime())) control.value = new Date(instant.getTime()-instant.getTimezoneOffset()*60000).toISOString().slice(0,16);
    return control;
  };
  const since=timeInput('since'), until=timeInput('until');
  const bar=el('form',{class:'portal-filters activity-filters','aria-label':'Activity filters'},field('Employee',employee),field('Event type',kind),
    el('datalist',{id:'activity-kinds'},kinds.map(value=>el('option',{value}))),field('Outcome',outcome),
    field('From',since),field('To',until),
    el('div',{class:'actions'},el('button',{type:'submit'},'Apply filters'),
      Object.keys(filters).length ? link('activity','Clear filters') : null));
  bar.addEventListener('submit',event=>{
    event.preventDefault();
    if (since.value && until.value && since.value>until.value) { notify('Choose an end time after the start time.'); return; }
    const next=Object.fromEntries(Object.entries({...filters,employeeId:employee.value,kind:kind.value.trim(),status:outcome.value,
      since:since.value && new Date(since.value).toISOString(),until:until.value && new Date(until.value).toISOString()}).filter(([,v])=>v));
    location.hash=routeTo('activity',next);
  });
  const rows=el('div'),events=[], execution=el('div'), destinations=el('div',{class:'actions'});
  const search=textControl('search','',{type:'search',max:180,required:false});
  search.placeholder='Command, action, employee or ID';
  const counts=el('div',{'aria-live':'polite'}),evidence=el('div');
  let after,links,usage;
  function draw() {
    const query=search.value.trim().toLowerCase();
    const matches=query ? events.filter(event=>matchesActivity(event,query)) : events;
    counts.replaceChildren(activityCounts(matches,events.length,after));
    const ordered=filters.turnId || filters.messageId ? matches.slice().reverse() : matches;
    rows.replaceChildren(matches.length ? eventList(ordered,false,false,links) :
      empty(query || after ? 'No matching events loaded.' : 'No activity matches this view.'));
  }
  search.addEventListener('input',draw);
  const more=btn('Load more activity',load,{hidden:true});
  async function load() {
    more.disabled=true;
    try {
      const data=await api('activity.timeline',{limit:40,...filters,...(after && {after})});
      if(token!==revision) return;
      if(!after && filters.turnId && !filters.itemId) {
        usage=data.usage;
        execution.replaceChildren(evidence,executionSummary(data));
      }
      events.push(...data.events);
      after=data.next;
      if(filters.turnId && !filters.itemId && !filters.kind && !filters.status && events.length)
        evidence.replaceChildren(turnEvidence(events,usage,after));
      more.hidden=!after;
      draw();
    } finally {more.disabled=false;}
  }
  const denials=filters.kind==='aws.denied';
  const filterBox=matchMedia('(max-width:600px)').matches ?
    el('details',{class:'activity-options'},el('summary',{},'Filters',
      filters.employeeId ? ' · '+summaryName(filters.employeeId) : '',
      filters.since || filters.until ? ' · Time range applied' : ''),bar) : bar;
  const scope=filters.itemId ? el('p',{class:'section-note'},'Showing one command. ',
    el('a',{href:routeTo('activity',{turnId:filters.turnId})},'View turn')) :
    filters.turnId ? sectionNote('Showing one employee turn. Exit codes and tool results describe execution. Check employee decisions and independent evidence for the actual outcome.') :
    filters.messageId ? sectionNote('Message and directly linked replies, oldest first. A list preview or completed turn does not establish that the request was fulfilled.') : null;
  const diagnostics=el('div',{class:'activity-summary'},field('Search loaded events',search),counts);
  content.replaceChildren(activityViews(filters),filterBox,...(scope?[scope]:[]),...(filters.turnId && !filters.itemId?[execution]:[]),
    panel(denials?'AWS permission failures':filters.itemId?'Command history':'Company events',el('div',{},diagnostics,rows),destinations),
    el('div',{class:'page-more'},more));
  const readLinks=api('telemetry.links').then(result=>{
    if(token!==revision || !result.links) return;
    links=result.links;
    for(const [key,name] of [['logs','CloudWatch logs'],['dashboard','Operations dashboard'],['ecs','ECS tasks']])
      if(links[key]) destinations.append(webLink(links[key],name));
    if(events.length) draw();
  }).catch(()=>{
    if(token===revision) destinations.replaceChildren(el('small',{},'AWS console links unavailable.'));
  });
  await Promise.all([load(),readLinks]);
}
async function collect(op, key, input = {}) {
  const all = [];
  let after;
  do {
    const result = await api(op, { ...input, limit: 100, ...(after ? { after } : {}) });
    all.push(...result[key]);
    after = result.next;
  } while (after);
  return all;
}
function checks(title, name, options) {
  return el(
    'fieldset',
    { class: 'checks' },
    el('legend', {}, title),
    options.map(([value, text]) => el('label', {}, el('input', { type: 'checkbox', name, value }), text)),
  );
}
function evidence(values) {
  const list = el('ul', { class: 'evidence' });
  for (const value of values || []) {
    const item = el('li');
    let offset = 0;
    for (const match of value.matchAll(/\b(?:https?|s3):\/\/[^\s<>"'`]+/gi)) {
      let address = match[0].replace(/[.,!;:]+$/, '');
      if (address.endsWith(')') && !address.includes('(')) address = address.slice(0, -1);
      try {
        let url = new URL(address);
        if (url.username || url.password) continue;
        if (url.protocol === 's3:') {
          if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(url.hostname)) continue;
          const object = new URL('https://s3.console.aws.amazon.com/s3/object/' + url.hostname);
          object.searchParams.set('prefix', decodeURIComponent(url.pathname.slice(1)));
          url = object;
        }
        item.append(value.slice(offset, match.index), el('a', { href: url.href, rel: 'noopener noreferrer', target: '_blank' }, address));
        offset = match.index + address.length;
      } catch {
        // Keep an invalid address in the original evidence text.
      }
    }
    item.append(value.slice(offset));
    list.append(item);
  }
  return list;
}
async function showWork(kind, id) {
  const goal = kind === 'goals',
    key = workOps[kind],
    prop = goal ? 'goalId' : 'taskId',
    cur = revision;
  const res = await api(key + '.get', { [prop]: id });
  if (cur !== revision) return;
  const row = res[key];
  if (goal) {
    const tasks = await collect('task.list', 'tasks', { goalId: id });
    if (cur !== revision) return;
    showDialog(
      'Goal details',
      el('h3', {}, row.outcome),
      facts([
        ['Status', status(row.status)],
        ['Accountable', nameOf(row.accountableId)],
        ['Success criteria', row.successCriteria],
      ]),
      el('h3', {}, 'Tasks'),
      workList('tasks', tasks, 'No tasks assigned.'),
    );
  } else {
    const goalRecord = (await api('goal.get', { goalId: row.goalId })).goal;
    if (cur !== revision) return;
    const depRows = await Promise.all(
      (row.dependencies || []).map(async (dep) => (await api('task.get', { taskId: dep })).task),
    );
    if (cur !== revision) return;
    showDialog(
      'Task details',
      el('h3', {}, row.title),
      facts([
        ['Status', status(row.status)],
        ['Goal', btn(goalRecord.outcome, () => showWork('goals', row.goalId), { class: 'link' })],
        ['Assignee', nameOf(row.assigneeId)],
        ['Reviewer', nameOf(row.reviewerId)],
        ['Acceptance criteria', row.acceptance],
        ['Dependencies', depRows.length ? depRows.map((d) => d.title).join(', ') : null],
        ['Attempt', row.attempt],
        ['Progress', row.progress],
        ['Latest clarification', row.clarification?.text],
        ['Clarified by', row.clarification && nameOf(row.clarification.by) + ' · ' + date(row.clarification.at)],
        [
          'Review',
          row.review ? [label(row.review.decision), row.review.note].filter(Boolean).join(' · ') : null,
        ],
      ]),
      ...(row.evidence?.length ? [el('h3', {}, 'Evidence'), evidence(row.evidence)] : []),
      btn('Task history', () => taskHistory(row), { class: 'link' }),
    );
  }
}
async function taskHistory(task) {
  const list = el('ol', { class: 'rows' });
  let after;
  const more = btn('More history', load);
  async function load() {
    more.disabled = true;
    try {
      const res = await api('task.history', { taskId: task.id, limit: 40, ...(after ? { after } : {}) });
      for (const entry of res.entries)
        list.append(
          el(
            'li',
            { class: 'row' },
            el('strong', {}, label(entry.kind || entry.status)),
            el('p', {}, nameOf(entry.actor) + ' · ' + date(entry.at)),
            entry.note ? el('p', {}, entry.note) : null,
            entry.evidence?.length ? evidence(entry.evidence) : null,
          ),
        );
      after = res.next;
      more.hidden = !after;
    } finally {
      more.disabled = false;
    }
  }
  showDialog('Task history', el('h3', {}, task.title), list, more);
  await load();
}
async function profile(a) {
  const controls = el('div', { class: 'actions' });
  if (a.desiredState !== 'fired') {
    const operation = a.desiredState === 'paused' ? 'resume' : 'pause';
    controls.append(
      btn(label(operation) + ' employee', async () => {
        await change('employee.' + operation, { agentId: a.id });
        await render();
      },{disabled:operation==='resume' && workforce?.suspended}),
    );
    if (!isChiefExecutive(a))
      controls.append(btn('Fire employee', () => confirmFiring(a.id), {class: 'danger'}));
  }
  controls.append(
    el('a', {class:'button',href:routeTo('agenda',{employeeId:a.id})}, 'Open agenda'),
    el('a', {class:'button',href:routeTo('admin',{employeeId:a.id}),onClick:() => dialog.close()}, 'Inspect chats'),
    el('a', {class:'button',href:routeTo('admin',{view:'email',employeeId:a.id}),onClick:() => dialog.close()}, 'Inspect email'),
    btn('SOUL.md', () => showSoul(a.id)),
    btn('Employee memory', () => knowledgeDialog(a.id)),
    btn('Effective settings', () => effectiveSettingsDialog(a.id)),
  );
  const runtimeSettings=el('div');
  showDialog(
    a.name,
    facts([
      ['Role', a.role],
      ['Handle', a.handle],
      ['Manager', nameOf(a.managerId || 'owner')],
      ['Employment', label(a.desiredState || 'active')],
      ['Runtime', a.health ? null : a.runtimeStatus],
      ['Last pulse', [a.lastPulseAt && date(a.lastPulseAt), a.pulseState].filter(Boolean).join(' · ')],
    ]),
    employeeHealth(a), runtimeSettings,controls,
  );
  const {summary}=await api('settings.summary',{employeeId:a.id});
  if(runtimeSettings.isConnected) runtimeSettings.append(facts([['Model',summary.modelId],
    ['Configuration',summary.appliedVersion===summary.desiredVersion ? 'Applied' : 'Waiting for next pulse']]));
}
let pendingConversation;
async function openDM(peerId) {
  const { conversation } = await api('conversations.dm', { peerId });
  pendingConversation = conversation;
  await navigate('messages');
}
function groupForm(title = '') {
  const options = activeEmployees().map((a) => [a.id, a.name + ' · ' + a.role]);
  form(
    'New group',
    [field('Group name', textControl('title', title, { max: 160 })), checks('Members', 'members', options)],
    'Create group',
    async (data) => {
      const members = data.getAll('members');
      if (!members.length) throw new Error('Choose at least one employee.');
      const result = await change('conversations.group', { title: data.get('title'), members });
      pendingConversation = result.conversation;
      await navigate('messages');
    },
  );
}
function correspondenceName(id) {
  if (id === 'owner' || person(id)) return nameOf(id);
  return /^e-[a-f0-9]{24}$/.test(id) ? 'Former employee (' + id.slice(2, 10) + ')' : nameOf(id);
}
function automationBadge({ automation }) {
  if (!automation) return null;
  let label;
  if (automation.source === 'board' && automation.event === 'assignment') label = 'Board assignment';
  if (automation.source === 'board' && automation.event === 'mention') label = 'Board mention';
  if (automation.source === 'reorg') label = 'Reorg';
  return label ? el('span', { class: 'badge automation' }, 'Automated · ' + label) : null;
}
function inspectionControls(view) {
  const employee = routeOption('employeeId') || '';
  const internal = routeOption('scope') === 'internal';
  function updateFilter(key, value) {
    // Several controls can change before the hashchange render replaces them.
    const params = new URLSearchParams(location.hash.split('?')[1] || '');
    if (value) params.set(key, value);
    else params.delete(key);
    location.hash = routeTo('admin', params);
  }
  const choices = [['', 'All employees'], ...roster.map(a => [a.id, a.name + ' · ' + a.role])];
  if (employee && !choices.some(([id]) => id === employee)) choices.push([employee, correspondenceName(employee)]);
  const employees = optionSelect('employeeId', choices, employee, false);
  employees.onchange = () => updateFilter('employeeId', employees.value);
  const audience = optionSelect('scope', [
    ['', view === 'email' ? 'All correspondence' : 'All conversations'],
    ['internal', 'Between employees'],
  ], internal ? 'internal' : '', false);
  audience.onchange = () => updateFilter('scope', audience.value);
  return el('div', {},
    el('div', {class:'resource-tabs', role:'group', 'aria-label':'Inspect communications'},
      ...[['chat','Chats'],['email','Email']].map(([key, title]) =>
        btn(title, () => updateFilter('view', key), {'aria-pressed': String(view === key)}))),
    el('div', {class:'resource-toolbar'}, field('Employee', employees), field('Audience', audience)),
    sectionNote('Read-only inspection. Each list and thread you open is recorded in the audit log.'),
  );
}
function convoTitle(c, admin) {
  if (c.type === 'group') return c.title;
  const members = admin ? c.members : c.members.filter((m) => m !== 'owner');
  return members.map(correspondenceName).join(' & ');
}
function threadRow(state, c) {
  const active = state.id === c.id;
  return btn('', () => selectThread(state, c), {
    class: 'thread',
    'data-conversation-id': c.id,
    'aria-label': convoTitle(c, state.admin),
    'aria-current': active ? 'true' : undefined,
  });
}
function drawThreads(state) {
  state.list.replaceChildren(
    ...state.threads.map((c) => {
      const b = threadRow(state, c);
      b.append(
        el('strong', {}, convoTitle(c, state.admin)),
        el('small', {}, c.type === 'group' ? 'Group · ' + c.members.length + ' members' : 'Direct message'),
        !state.admin && c.lastMessageAt ? el('small', {},
          state.unread.has(c.id) ? el('strong', {}, 'New message') : null,
          correspondenceName(c.lastSenderId) + ' · ' + date(c.lastMessageAt),
        ) : null,
      );
      return b;
    }),
  );
  if (!state.threads.length)
    state.list.append(
      empty(state.admin ? (state.cursor ? 'No matching chats on this page.' : 'No conversations to inspect.') : 'Your direct messages and groups appear here.'),
    );
  if (state.cursor)
    state.list.append(btn('Load more conversations', () => loadThreads(state, true), { class: 'link' }));
}
async function loadThreads(state, more = false) {
  if (state !== chat) return;
  if (!state.admin) {
    // Participant pages are keyed by conversation ID. New activity can occur on
    // any page. Fetch metadata only, keeping the selected transcript and draft.
    const conversations = await collect('conversations.list', 'conversations');
    if (state !== chat) return;
    const old = new Map(state.threads.map(c => [c.id, c.lastSeq || 0]));
    const next = conversations.filter(c => c.members.includes('owner')).sort((a,b) =>
      (b.lastMessageAt || b.createdAt).localeCompare(a.lastMessageAt || a.createdAt) || a.id.localeCompare(b.id));
    const changed = !state.lastDirectoryCheck || next.length !== state.threads.length ||
      next.some((c,i) => c.id !== state.threads[i].id || c.lastSeq !== state.threads[i].lastSeq);
    for (const c of next) {
      if (c.lastSenderId === 'owner' || c.id === state.id) state.unread.delete(c.id);
      else if (state.lastDirectoryCheck && c.lastSeq > (old.get(c.id) || 0)) state.unread.add(c.id);
    }
    state.threads = next;
    state.lastDirectoryCheck = Date.now();
    if (changed) drawThreads(state);
    return;
  }
  const out = await api('admin.conversations', {
    limit: 50,
    ...(routeOption('employeeId') && {employeeId:routeOption('employeeId')}),
    ...(routeOption('scope') === 'internal' && {employeeOnly:true}),
    ...(more && state.cursor ? { after: state.cursor } : {}),
  });
  if (state !== chat) return;
  const entries = new Map((more ? state.threads : []).map((c) => [c.id, c]));
  for (const c of out.conversations) entries.set(c.id, c);
  state.threads = [...entries.values()];
  state.cursor = out.next;
  state.lastDirectoryCheck = Date.now();
  drawThreads(state);
}
async function chatPage(admin, token) {
  if (admin) {
    actions.append(btn('Refresh', render), btn('Audit log', auditLog));
    if (routeOption('view') === 'email') return mailPage(token, true);
  }
  const list = el('div', { id: 'conversation-list' }),
    detail = el('section', {
      class: 'panel conversation',
      'aria-label': admin ? 'Inspected conversation' : 'Selected conversation',
    });
  const state = { admin, threads: [], list, detail, selection: 0, unread: new Set() };
  chat = state;
  if (!admin)
    actions.append(
      btn('New DM', () => navigate('directory')),
      btn('New group', groupForm, { class: 'primary' }),
    );
  content.replaceChildren(
    ...(admin ? [inspectionControls('chat')] : []),
    el(
      'div',
      { class: 'chat-layout' },
      panel(admin ? 'All conversations' : 'Your conversations', list),
      detail,
    ),
  );
  detail.append(
    empty(
      admin
        ? 'Select a conversation to inspect its messages.'
        : 'Choose a conversation or start a DM from Directory.',
    ),
  );
  await loadThreads(state);
  if (token !== revision) return;
  // An explicit selection is required before any administrative transcript read.
  if (!admin) {
    const target = pendingConversation || state.threads[0];
    pendingConversation = null;
    if (target?.members.includes('owner')) {
      if (!state.threads.some((c) => c.id === target.id)) state.threads.unshift(target);
      await selectThread(state, target);
    } else scheduleRefresh(state, 15000);
  }
}
async function auditLog() {
  const rows = el('div');
  const events = [];
  let after;
  const more = btn('Load more events', load);
  async function load() {
    more.disabled = true;
    try {
      const result = await api('admin.activity', { limit: 40, ...(after ? { after } : {}) });
      events.push(...result.events);
      after = result.next;
      more.hidden = !after;
      rows.replaceChildren(eventList(events, true));
    } finally {
      more.disabled = false;
    }
  }
  showDialog(
    'Audit log',
    el('p', { class: 'section-note' }, 'Company-wide event metadata. Each read is audited.'),
    rows,
    more,
  );
  await load();
}
async function deliveryStatus(message) {
  const result = await api('messages.status', {
    conversationId: message.conversationId,
    messageId: message.id,
  });
  showDialog(
    'Message delivery',
    el(
      'ul',
      { class: 'rows' },
      result.deliveries.map((delivery) =>
        el(
          'li',
          { class: 'row' },
          el('strong', {}, nameOf(delivery.recipientId)),
          el(
            'p',
            {},
            label(delivery.status) +
              ' · ' +
              delivery.attempts +
              ' attempt' +
              (delivery.attempts === 1 ? '' : 's') +
              (delivery.reasonCode ? ' · ' + label(delivery.reasonCode) : ''),
          ),
          deliveryEvents(delivery),
          delivery.turnId && el('a',{href:routeTo('activity',{turnId:delivery.turnId})},'View turn'),
        ),
      ),
    ),
    btn('Refresh', () => deliveryStatus(message)),
  );
}
function transcriptMessage(msg, showDelivery = false, onReply) {
  const own = msg.senderId === 'owner';
  return el(
    'article',
    { class: 'message ' + (own ? 'own' : 'employee'), 'data-message-id': msg.id },
    el(
      'header',
      {},
      correspondenceName(msg.senderId),
      ' · ',
      el('time', { datetime: msg.createdAt }, date(msg.createdAt)),
      automationBadge(msg),
    ),
    el('p', { class: 'bubble' }, protectedMessageText(msg.text)),
    reorgLink(msg),
    onReply && !own ? btn('Reply', () => onReply(msg), { class: 'link' }) : null,
    showDelivery && msg.responders?.length
      ? btn('Delivery', () => deliveryStatus(msg), { class: 'link delivery' })
      : null,
  );
}
function renderMessages(state, keepScroll = false) {
  const transcript = state.timeline;
  if (!transcript) return;
  const bottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 50;
  const first = transcript.firstElementChild,
    offset = first?.getBoundingClientRect().top;
  const prevId = first?.dataset.messageId;
  const rows = [...state.messages.values()].sort((a, b) => a.seq - b.seq);
  transcript.replaceChildren(
    ...(rows.length ? rows.map((msg) => transcriptMessage(msg, true, state.onReply)) : [empty('No messages yet.')]),
  );
  if (keepScroll && prevId) {
    const next = [...transcript.children].find((n) => n.dataset.messageId === prevId);
    if (next) transcript.scrollTop += next.getBoundingClientRect().top - offset;
  } else if (bottom || state.scrollAfterSend) transcript.scrollTop = transcript.scrollHeight;
  state.scrollAfterSend = false;
}
async function readMessages(state, older = false) {
  const selection = state.selection;
  const payload = { conversationId: state.id, ...(older ? { beforeSeq: state.before } : { latest: true }) };
  const data = await api(state.admin ? 'admin.messages' : 'messages.list', payload);
  if (chat !== state || state.selection !== selection) return;
  const beforeCount = state.messages.size;
  const oldMin = beforeCount ? Math.min(...[...state.messages.values()].map((m) => m.seq)) : Infinity;
  for (const m of data.messages) state.messages.set(m.id, m);
  if (older || !beforeCount || !data.messages.length || data.messages[0].seq <= oldMin)
    state.before = data.previousBeforeSeq;
  // A long absence can leave a gap between the cached transcript and the latest window.
  let reset = false;
  if (!older && data.messages.length && beforeCount) {
    const first = data.messages[0].seq,
      min = Math.min(first, oldMin);
    if (first > min && ![...state.messages.values()].some((m) => m.seq === first - 1)) {
      reset = true;
      state.messages = new Map(data.messages.map((m) => [m.id, m]));
      state.before = data.previousBeforeSeq;
    }
  }
  state.earlier.hidden = !state.before;
  if (older || reset || state.messages.size !== beforeCount || !beforeCount || state.scrollAfterSend)
    renderMessages(state, older);
}
function scheduleRefresh(state, ms = 10000) {
  clearTimeout(refreshTimer);
  if (state.admin || chat !== state) return;
  refreshTimer = setTimeout(async () => {
    if (chat !== state) return;
    try {
      if (!document.hidden && !dialog.open) {
        if (!state.lastDirectoryCheck || Date.now() - state.lastDirectoryCheck >= 15000)
          await loadThreads(state);
        if (chat !== state) return;
        if (state.id) await readMessages(state);
      }
    } catch (error) {
      if (chat === state) notify(error.message);
    } finally {
      if (chat === state) scheduleRefresh(state, Date.now() < (state.fastUntil || 0) ? 1600 : 30000);
    }
  }, ms);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && chat && !chat.admin) scheduleRefresh(chat, 100);
});
async function selectThread(state, c) {
  if (chat !== state || (!state.admin && !c.members.includes('owner'))) return;
  const selection = ++state.selection;
  clearTimeout(refreshTimer);
  state.id = c.id;
  state.unread.delete(c.id);
  state.onReply = undefined;
  state.messages = new Map();
  state.before = null;
  drawThreads(state);
  const earlier = btn(
    'Load earlier messages',
    async () => {
      earlier.disabled = true;
      try {
        await readMessages(state, true);
      } finally {
        earlier.disabled = false;
      }
    },
    { class: 'link', hidden: true },
  );
  const timeline = el('div', { id: 'timeline', class: 'transcript', tabindex: 0, 'aria-label': 'Messages' });
  state.earlier = earlier;
  state.timeline = timeline;
  const peer = c.members.find((id) => id !== 'owner');
  const head = el(
    'div',
    { class: 'section-head' },
    el(
      'div',
      {},
      el('h2', {}, convoTitle(c, state.admin)),
      el('small', {}, c.members.map(correspondenceName).join(' · ')),
    ),
    !state.admin && c.type === 'dm' ? btn('Memory', () => showMemory(c, peer), { id: 'memoryButton' }) : null,
  );
  const foot = el('div', { class: 'chat-tools' }, earlier);
  state.detail.replaceChildren(head, foot, timeline);
  if (!state.admin) {
    const archived = c.type === 'dm' && c.members.some((id) => person(id)?.desiredState === 'fired');
    if (archived) state.detail.append(empty('This conversation is archived.'));
    else state.detail.append(composer(state, c));
  }
  await readMessages(state);
  if (chat === state && selection === state.selection && !state.admin) scheduleRefresh(state);
}
function composer(state, c) {
  const form = byId('compose-template').content.firstElementChild.cloneNode(true);
  const text = form.querySelector('textarea'),
    send = form.querySelector('#send');
  const current = drafts.get(c.id) || { text: '', responders: [] };
  text.value = current.text;
  let reply = current.reply;
  const banner = el('div', { role: 'status' });
  const showReply = () => {
    banner.replaceChildren();
    if (reply) banner.append(
      el('small', {}, 'Replying to ' + correspondenceName(reply.senderId) + ' · ' + date(reply.createdAt)),
      btn('Cancel reply', () => state.onReply(null), { class: 'link' }),
    );
    banner.hidden = !reply;
  };
  if (c.type === 'dm') {
    form.prepend(banner);
    state.onReply = (message) => {
      if (text.readOnly || state.id !== c.id) return;
      reply = message && {id: message.id, senderId: message.senderId, createdAt: message.createdAt};
      showReply();
      cache();
      text.focus();
    };
    showReply();
  }
  form.querySelector('.composer-foot').before(fileLinkPicker(text));
  if (c.type === 'group') {
    const options = c.members
      .filter((id) => id !== 'owner' && person(id)?.desiredState !== 'fired')
      .map((id) => [id, nameOf(id)]);
    form.querySelector('#responders').append(checks('Notify group members', 'responders', options),
      el('small',{class:'sub'},'Select members or use @handles. Unrecognized group mentions prevent sending.'));
    for (const check of form.querySelectorAll('[name=responders]'))
      check.checked = current.responders.includes(check.value);
  }
  const responders = () => [...form.querySelectorAll('[name=responders]:checked')].map((b) => b.value);
  const cache = () => {
    drafts.set(c.id, { text: text.value, responders: responders(), reply });
    send.disabled = !text.value.trim();
  };
  cache();
  form.addEventListener('input', cache);
  text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (send.disabled || !text.value.trim()) return;
    const message = text.value.trim(),
      selection = state.selection;
    send.disabled = true;
    text.readOnly = true;
    try {
      await change('messages.post', {
        conversationId: c.id,
        text: message,
        ...(reply && { replyTo: reply.id }),
        ...(c.type === 'group' ? { responders: responders() } : {}),
      });
      drafts.delete(c.id);
      reply = null;
      showReply();
      text.value = '';
      state.scrollAfterSend = true;
      if (chat === state && state.selection === selection) {
        state.fastUntil = Date.now() + 60000;
        await readMessages(state);
        scheduleRefresh(state, 500);
        text.focus();
      }
    } catch (error) {
      notify(error.message);
    } finally {
      text.readOnly = false;
      send.disabled = !text.value.trim();
    }
  });
  return form;
}
async function showMemory(conversation, employeeId) {
  let after;
  const list = el('ul', { class: 'rows' }),
    more = btn('More notes', load);
  async function load() {
    more.disabled = true;
    try {
      const result = await api('memory.list', {
        conversationId: conversation.id,
        employeeId,
        limit: 30,
        ...(after ? { after } : {}),
      });
      for (const item of result.memories) {
        const source = btn(
          'Source message',
          async () => {
            const { message } = await api('messages.get', {
              conversationId: conversation.id,
              messageId: item.sourceMessageId,
            });
            showDialog(
              'Source message',
              transcriptMessage(message),
              btn('Back to memory', () => showMemory(conversation, employeeId), { class: 'link' }),
            );
          },
          { class: 'link' },
        );
        list.append(el('li', { class: 'row' }, el('p', {}, item.text), source));
      }
      if (!list.childElementCount)
        list.append(el('li', { class: 'empty' }, 'No notes saved in this conversation.'));
      after = result.next;
      more.hidden = !after;
    } finally {
      more.disabled = false;
    }
  }
  showDialog(
    'Conversation memory',
    el('p', { class: 'section-note' }, nameOf(employeeId) + '’s notes from this direct message.'),
    list,
    more,
  );
  await load();
}
void render();
