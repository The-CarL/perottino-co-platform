'use strict';

function employeeAgendaLink(employee, title = employee.name) {
  return el('a', { href: routeTo('agenda', { employeeId: employee.id }) }, title);
}

// A single owner tab polls only the view being read. Modals and text selection suspend
// refresh so that inspecting evidence or composing a message keeps its place.
let refreshAgendaVisibility;
function observeAgendaView(token, refresh) {
  let busy = false;
  const available = () => token === revision && !document.hidden && !dialog.open && !window.getSelection()?.toString();
  function schedule() {
    if (token === revision && !document.hidden) refreshTimer = setTimeout(update, 15000);
  }
  async function update() {
    if (busy || token !== revision) return;
    clearTimeout(refreshTimer);
    busy = true;
    try {
      if (available()) await refresh(available);
    } catch (error) {
      if (available()) { markStale(); notify(error.message); }
    } finally {
      busy = false;
      schedule();
    }
  }
  refreshAgendaVisibility = () => {
    clearTimeout(refreshTimer);
    if (!document.hidden) void update();
  };
  schedule();
}
document.addEventListener('visibilitychange', () => refreshAgendaVisibility?.());

function directionWait(agenda) {
  const waiting = agenda.waitingForDirection;
  if (!waiting) return null;
  const checkAt = waiting.checkAt === undefined ? agenda.nextWakeAt : waiting.checkAt;
  return el('div', {class:'agenda-wait'},
    el('strong', {}, 'Waiting for direction from ' + nameOf(waiting.managerId)),
    el('small', {}, 'Asked ' + date(waiting.askedAt) +
      (checkAt ? ' · Next check ' + date(checkAt) : '')),
    el('a', {href:routeTo('chat', {channel:'chat',threadId:waiting.conversationId})}, 'Open conversation'));
}

function personalReminder(agenda) {
  // Before separate timers, the only wake during a wait was the manager check.
  if (agenda.personalWakeAt !== undefined) return agenda.personalWakeAt;
  return agenda.waitingForDirection ? null : agenda.nextWakeAt;
}

function employeeHealth(employee) {
  const { compute, chat, mail, unresolved } = employee.health || {};
  const signal = (value, prefix = '') => {
    const warn = ['overdue', 'stop_pending', 'delayed', 'uncertain'].includes(value);
    return el('span', { class: warn ? 'health-warning' : null },
      prefix ? prefix + ' ' + (value || 'unknown') : label(value || 'unknown'));
  };
  const measure = (title, ...value) => el('div', {}, el('dt', {}, title), el('dd', {}, ...value));
  const pending = unresolved?.length;
  return el('div', { class: 'employee-health' },
    el('dl', {},
      measure('Compute', signal(compute)),
      measure('Inboxes', signal(chat, 'Chat'), ' · ', signal(mail, 'Mail')),
      measure('Unresolved browser actions', pending
        ? el('a', { href: routeTo('browsers', { employeeId: employee.id }) }, pending + ' unknown · Review')
        : pending === 0 ? 'None' : 'Unknown')),
    employee.health?.unavailable?.length ? el('p',{class:'health-warning'},'Health data unavailable · '+employee.health.unavailable.join(', '),' · ',link('activity','Review activity')) : null,
    pending ? el('ul', { class: 'action-ids' }, unresolved.map((action) =>
      el('li', {}, label(action.op), ' · ', date(action.at), ' · Action ID ', el('code', {}, action.actionId)))) : null);
}

function dashboardRows(employees, summaries) {
  return employees.flatMap((employee) => {
    const agenda = summaries.get(employee.id);
    if (!agenda) return [];
    const reminder = personalReminder(agenda);
    return [el('li', { class: 'row agenda-summary' },
      el('div', { class: 'item-line' },
        el('strong', {}, employeeAgendaLink(employee)),
        el('span', { class: 'sub' }, employee.role),
        status(agendaState(agenda,employee))),
      agenda.focus || !agenda.eventDriven
        ? el('p', { class: 'agenda-focus' }, agenda.focus || (agenda.revision ? 'No current focus.' : 'No agenda recorded yet.'))
        : null,
      workSummary(agenda,false,employee),
      directionWait(agenda),
      agenda.revision ? el('small', { class: 'sub' },
        [agenda.goalCount && agenda.goalCount + (agenda.goalCount === 1 ? ' goal' : ' goals'),
          agenda.taskCount && agenda.taskCount + (agenda.taskCount === 1 ? ' task' : ' tasks'),
          agenda.eventDriven && 'Event-driven',
          !agenda.eventDriven && employee.desiredState==='active' && reminder && 'Next initiative ' + date(reminder),
          employee.lastPulseAt && 'Last pulse ' + date(employee.lastPulseAt)].filter(Boolean).join(' · ')) : null,
      employee.desiredState === 'paused' && employee.health?.compute !== 'paused'
        ? el('span', { class: 'badge paused' }, 'Pause requested') : null,
      employeeHealth(employee))];
  });
}

async function dashboard(token) {
  if (routeOption('tab')==='timeline') return turnTimeline(token);
  const pageSize = 12;
  let visibleCount = pageSize, version = 0, lastRows, lastActivity, current = [], plans = new Map(), filter = 'all';
  const stats = el('div', {class:'agenda-filters', role:'group', 'aria-label':'Filter employee agendas'});
  const metrics = [['all','Employees'],['working','Working'],['waiting','Waiting'],['standby','Standby'],['suspended','Suspended'],['paused','Paused'],['attention','Needs attention']];
  const counts = new Map();
  for (const [key,name] of metrics) {
    const count = el('strong');
    const control = btn([count,el('span',{},name)], () => {
      filter = key;
      visibleCount = pageSize;
      draw();
    });
    stats.append(control);
    counts.set(key,{control,count});
  }
  actions.append(unreadButton(token, () => matching()), timelineLink());
  const list = el('ul', { class: 'rows', 'aria-label': 'Employee agendas' });
  const blank = empty('No current employees.');
  const shutdown = el('div', { class: 'shutdown-pending', role: 'status', hidden: true });
  const activity = el('div');
  const more = btn('More employees', () => {
    visibleCount += pageSize;
    draw();
  });
  const matches = (employee,key) => {
    const agenda = plans.get(employee.id);
    return key==='all' || (key==='attention' ? needsAttention(employee,agenda) : agendaState(agenda,employee)===key);
  };
  const matching = () => current.filter(employee => matches(employee,filter));
  function draw() {
    for (const [key,{control,count}] of counts) {
      count.textContent = current.filter(employee=>matches(employee,key)).length;
      control.setAttribute('aria-pressed',String(filter===key));
    }
    const selected = matching();
    const visible = selected.slice(0,visibleCount);
    const rows = JSON.stringify(visible.map(({id,name,role,desiredState,health,lastPulseAt}) =>
      [id,name,role,desiredState,health,lastPulseAt,plans.get(id)]));
    if (rows !== lastRows) {
      const focusHref = list.contains(document.activeElement) && document.activeElement.getAttribute('href');
      list.replaceChildren(...dashboardRows(visible, plans));
      if (focusHref) {
        const focus = [...list.querySelectorAll('a')].find((a) => a.getAttribute('href') === focusHref);
        (focus || counts.get(filter).control).focus({preventScroll:true});
      }
      lastRows = rows;
    }
    blank.hidden = list.childElementCount > 0;
    blank.textContent = current.length ? 'No employees match this filter.' : 'No current employees.';
    more.hidden = visible.length >= selected.length;
  }
  async function load(people, available = () => true) {
    const request = ++version;
    const employees = people.filter(employee=>employee.desiredState!=='fired').sort((a,b)=>
      Number(isChiefExecutive(b))-Number(isChiefExecutive(a)) || a.name.localeCompare(b.name));
    // Fetch only summary batches so counts and filters cover the entire roster.
    const batches = [];
    for (let i=0; i<employees.length; i+=pageSize)
      batches.push(api('agenda.summaries',{employeeIds:employees.slice(i,i+pageSize).map(employee=>employee.id)}));
    const [pages,feed] = await Promise.all([Promise.all(batches),api('activity.timeline',{limit:40})]);
    if (token!==revision || request!==version || !available()) return;
    roster = people;
    const pending = people.filter(employee=>employee.health?.compute==='stop_pending');
    const warning = pending.length ? 'Waiting for task shutdown · ' + pending.map(p=>p.name).join(', ') : '';
    if (warning!==shutdown.textContent) shutdown.textContent = warning;
    shutdown.hidden = !warning;
    plans = new Map(pages.flatMap(({agendas})=>agendas.map(agenda=>[agenda.employeeId,agenda])));
    current = employees.filter(employee=>plans.has(employee.id));
    draw();
    // Keep repeated audit reads out of the employee feed. The Activity page includes every record.
    const recent = feed.events.filter(event=>!event.kind.startsWith('admin.')).slice(0,8);
    const events = JSON.stringify(recent);
    if (events !== lastActivity && !activity.contains(document.activeElement)) {
      activity.replaceChildren(recent.length ? eventList(recent, false, true) : empty('No recent employee activity.'));
      lastActivity = events;
    }
  }
  blank.hidden = more.hidden = true;
  const overview=ownerOverview(token);
  content.replaceChildren(shutdown, stats, overview.wrapper, el('div', { class: 'dashboard-grid' },
    panel('Employee agendas', el('div', {}, list, blank, el('div', { class: 'page-more' }, more)), link('directory', 'Org chart')),
    panel('Recent activity', activity, link('activity', 'View activity'))));
  await load(roster);
  if (token === revision) observeAgendaView(token, async (available) => {
    const { agents, operations } = await api('directory');
    if (available()) {
      await load(agents,available);
      if(available()) {
        showWorkforce(operations);
        void overview.refresh();
      }
    }
  });
}

function decisionContent(entry) {
  const source=entry.source;
  return [
    el('time', { class: 'sub', datetime: entry.at }, date(entry.at)),
    entry.checkpointVersion ? el('span',{class:'sub'}, ' · Workspace snapshot '+entry.checkpointVersion) : null,
    el('h3', {}, entry.decision),
    el('p', {}, entry.reason),
    entry.deferral && entry.deferral.turnId!==routeOption('turnId')
      ? el('a',{href:routeTo('activity',{turnId:entry.deferral.turnId})},'View deferred turn') : null,
    source && btn(source.threadId ? 'Read source email' : 'Read source message', async () => {
      const channel=source.threadId ? 'email' : 'chat';
      const {message}=await api('communications.read',{channel,threadId:source.threadId || source.conversationId,messageId:source.messageId});
      showDialog(channel==='email'?'Email':'Chat message',communicationCard(message,communicationPeople(message)));
    }, {class:'link'}),
    entry.evidence?.length ? evidence(entry.evidence) : null,
  ];
}

async function showAgendaEntry(employeeId, entryRevision) {
  const { entry } = await api('agenda.entry', { employeeId, revision: entryRevision });
  showDialog(nameOf(employeeId) + ' · Journal entry ' + entryRevision, ...decisionContent(entry));
}

// Load only the selected employee's saved notebook. A routine dashboard
// refresh never opens a private archive or records an extra notebook read.
function notebookPanel(token, employeeId) {
  const body=el('div',{class:'panel-pad employee-notebook'},'Loading saved notes…');
  const refresh=btn('Refresh',load,{class:'link','aria-label':'Refresh saved notebook'});
  let version;
  async function load() {
    if (refresh.disabled || token!==revision) return;
    refresh.disabled=true;
    body.setAttribute('aria-busy','true');
    try {
      const {notebook}=await api('admin.notebook',{employeeId});
      if (token!==revision) return;
      version=notebook.version;
      body.replaceChildren(
        el('p',{class:'sub'},notebook.path,' · Read only'),
        notebook.updatedAt ? el('p',{class:'sub'},'Snapshot '+version+' · Saved ',
          el('time',{datetime:notebook.updatedAt},date(notebook.updatedAt))) : null,
        notebook.truncated ? el('p',{class:'health-warning'},
          'Excerpt from the beginning of the notebook · '+notebook.bytes.toLocaleString()+' bytes total') : null,
        notebook.text ? el('pre',{tabindex:0,'aria-label':'Saved notebook text'},notebook.text)
          : el('p',{},notebook.present ? 'The saved notebook is empty.' : 'No notebook saved yet.'),
      );
    } catch {
      version=undefined;
      if (token===revision) body.replaceChildren(el('p',{role:'status',class:'health-warning'},
        'Saved notes are unavailable. Refresh to try again.'));
    } finally {
      body.removeAttribute('aria-busy');
      refresh.disabled=false;
    }
  }
  void load();
  return {view:panel('Notebook',body,refresh),check(current) {
    if (version!==undefined && current.checkpointVersion>version &&
        !body.contains(document.activeElement)) void load();
  }};
}

async function agendaPage(token) {
  const employee = person(routeOption('employeeId'));
  if (!employee) {
    content.replaceChildren(empty('Employee not found.'), link('directory', 'Open directory'));
    return;
  }
  const employeeId = employee.id;
  const [{ agenda }, history] = await Promise.all([
    api('agenda.get', { employeeId }),
    api('agenda.history', { employeeId, limit: 20 }),
  ]);
  if (token !== revision) return;
  byId('page-title').textContent = employee.name;
  document.title = employee.name + ' · Employee agenda · Perottino & Co.';
  const message = btn('Message ' + employee.name, () => openDM(employeeId), { class: 'primary' });
  const unread = unreadButton(token,()=>[person(employeeId) || employee]);
  actions.append(message, timelineLink(employeeId), unread, el('a', {class:'button',href:routeTo('activity',{employeeId})}, 'Activity'), btn('Effective settings', () => effectiveSettingsDialog(employeeId)), btn('SOUL.md', () => showSoul(employeeId)), btn('Memory', () => knowledgeDialog(employeeId)));
  const journal = el('ol', { class: 'rows agenda-decisions' });
  const noDecisions = empty('No decisions recorded.');
  const entries = new Map();
  let after = history.next;
  const earlier = btn('Earlier decisions', async () => {
    earlier.disabled = true;
    try {
      const page = await api('agenda.history', { employeeId, limit: 20, after });
      if (token !== revision) return;
      addEntries(page.entries);
      after = page.next;
      earlier.hidden = !after;
    } finally {
      earlier.disabled = false;
    }
  });
  earlier.hidden = !after;
  function addEntries(batch) {
    // Insert immutable revisions in order. An evidence link the owner is reading
    // remains the same DOM node when the employee records another decision.
    for (const entry of batch) {
      if (entries.has(entry.revision)) continue;
      const row = el('li', { class: 'row', 'data-revision': entry.revision }, ...decisionContent(entry));
      const next = [...journal.children].find((node) => Number(node.dataset.revision) < entry.revision);
      journal.insertBefore(row, next ?? null);
      entries.set(entry.revision, row);
    }
    noDecisions.hidden = entries.size > 0;
  }
  function agendaItems(items, blank, tag='ul') {
    return items.length
      ? el(tag, { class: 'agenda-items' }, items.map((item) => el('li', {}, item)))
      : empty(blank);
  }
  const notebook = notebookPanel(token,employeeId);
  const focus = el('div', { class: 'panel-pad agenda-detail' }), goals = el('div'), tasks = el('div');
  const goalPanel=panel('Goals',goals), taskPanel=panel('Tasks',tasks);
  let lastRevision, lastStatus;
  function draw(current, person) {
    notebook.check(current);
    unread.hidden = message.hidden = person.desiredState === 'fired';
    const healthSnapshot = JSON.stringify([person.desiredState,person.lastPulseAt,person.pulseState,person.health,
      current.state,current.signals,current.nextWakeAt,current.waitingForDirection,current.recoveries]);
    if (current.revision !== lastRevision || healthSnapshot !== lastStatus) {
      const reminder = personalReminder(current);
      const work=workSummary(current,true,person);
      focus.replaceChildren(
        status(agendaState(current,person)),
        current.focus ? el('p', {}, current.focus) : null,
        ...(work ? [work] : []),
        ...(current.waitingForDirection ? [directionWait(current)] : []),
        employeeHealth(person),
        facts([
          ['Role', person.role],
          ['Last pulse', [person.lastPulseAt && date(person.lastPulseAt), person.pulseState && label(person.pulseState)].filter(Boolean).join(' · ')],
          ...(current.eventDriven ? [['Runtime','Event-driven']] : [
            ['Agenda updated', current.updatedAt && date(current.updatedAt)],
            ['Next initiative', reminder ? date(reminder) : 'None scheduled'],
          ]),
        ]));
      lastStatus = healthSnapshot;
    }
    if (current.revision !== lastRevision) {
      goalPanel.hidden=!current.goals.length;
      taskPanel.hidden=!current.tasks.length;
      goals.replaceChildren(agendaItems(current.goals, 'No goals recorded.'));
      tasks.replaceChildren(agendaItems(current.tasks, 'No tasks recorded.', 'ol'));
      lastRevision = current.revision;
    }
  }
  draw(agenda, employee);
  addEntries(history.entries);
  content.replaceChildren(el('div', { class: 'dashboard-grid' },
    el('div', { class: 'stack' }, panel('Current work', focus), notebook.view, goalPanel, taskPanel),
    panel('Decision journal', el('div', {}, journal, noDecisions, el('div', { class: 'page-more' }, earlier)))));
  observeAgendaView(token, async (available) => {
    const [{ agenda: current }, { agents }] = await Promise.all([api('agenda.get', { employeeId }), api('directory')]);
    if (!available()) return;
    const person = agents.find((member) => member.id === employeeId);
    if (!person) { await render(); return; }
    const latest = current.revision !== lastRevision ? await api('agenda.history', { employeeId, limit: 20 }) : null;
    if (!available() || earlier.disabled) return;
    roster = agents;
    if (latest) {
      // If a tab missed a whole page while hidden, page through the gap on demand.
      // Retain the entries and old pages already on screen.
      if (!latest.entries.some((entry) => entries.has(entry.revision))) after = latest.next;
      addEntries(latest.entries);
      earlier.hidden = !after;
    }
    draw(current, person);
  });
}
