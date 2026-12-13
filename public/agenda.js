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
    if (token === revision && !document.hidden) refreshTimer = setTimeout(update, 60000);
  }
  async function update() {
    if (busy || token !== revision) return;
    clearTimeout(refreshTimer);
    busy = true;
    try {
      if (available()) await refresh(available);
    } catch (error) {
      if (available()) notify(error.message);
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
      measure('Unresolved actions', pending
        ? el('a', { href: routeTo('browsers', { employeeId: employee.id }) }, pending + ' unknown · Review')
        : pending === 0 ? 'None' : 'Unknown')),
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
        el('span', { class: 'sub' }, employee.role)),
      el('p', { class: 'agenda-focus' }, agenda.focus || (agenda.revision ? 'No current focus.' : 'No agenda recorded yet.')),
      directionWait(agenda),
      agenda.revision ? el('small', { class: 'sub' },
        [agenda.goalCount + (agenda.goalCount === 1 ? ' goal' : ' goals'),
          agenda.taskCount + (agenda.taskCount === 1 ? ' task' : ' tasks'),
          reminder && 'Next initiative ' + date(reminder)].filter(Boolean).join(' · ')) : null,
      employee.desiredState === 'paused' && employee.health?.compute !== 'paused'
        ? el('span', { class: 'badge paused' }, 'Pause requested') : null,
      employeeHealth(employee))];
  });
}

async function dashboard(token) {
  const pageSize = 12;
  let visibleCount = pageSize, version = 0, lastRows, lastActivity;
  const list = el('ul', { class: 'rows', 'aria-label': 'Employee agendas' });
  const blank = empty('No current employees.');
  const shutdown = el('div', { class: 'shutdown-pending', role: 'status', hidden: true });
  const activity = el('div');
  const more = btn('More employees', async () => {
    const count = visibleCount + pageSize;
    more.disabled = true;
    try { await load(roster, count); } finally { more.disabled = false; }
  });
  async function load(people, count, available = () => true) {
    const request = ++version;
    const employees = people.filter((employee) => employee.desiredState !== 'fired').sort((a, b) =>
      Number(isChiefExecutive(b)) - Number(isChiefExecutive(a)) || a.name.localeCompare(b.name));
    const visible = employees.slice(0, count);
    const batches = [];
    for (let i = 0; i < visible.length; i += pageSize)
      batches.push(api('agenda.summaries', { employeeIds: visible.slice(i, i + pageSize).map((employee) => employee.id) }));
    const [pages, feed] = await Promise.all([Promise.all(batches), api('activity.timeline', { limit: 8 })]);
    if (token !== revision || request !== version || !available()) return;
    roster = people;
    visibleCount = count;
    // Include the whole roster, even former employees and pages not yet opened.
    const pending = people.filter((employee) => employee.health?.compute === 'stop_pending');
    const warning = pending.length ? 'Waiting for task shutdown · ' + pending.map((p) => p.name).join(', ') : '';
    if (warning !== shutdown.textContent) shutdown.textContent = warning;
    shutdown.hidden = !warning;
    const summaries = new Map(pages.flatMap(({agendas}) => agendas.map((agenda) => [agenda.employeeId, agenda])));
    const rows = JSON.stringify(visible.map(({id,name,role,desiredState,health}) => [id,name,role,desiredState,health,summaries.get(id)]));
    if (rows !== lastRows) {
      const focusHref = list.contains(document.activeElement) && document.activeElement.getAttribute('href');
      list.replaceChildren(...dashboardRows(visible, summaries));
      if (focusHref) {
        const focus = [...list.querySelectorAll('a')].find((a) => a.getAttribute('href') === focusHref);
        (focus || content.querySelector('a[href="#directory"]')).focus({ preventScroll: true });
      }
      lastRows = rows;
    }
    blank.hidden = list.childElementCount > 0;
    more.hidden = visible.length >= employees.length;
    const events = JSON.stringify(feed.events);
    if (events !== lastActivity && !activity.contains(document.activeElement)) {
      activity.replaceChildren(eventList(feed.events, false, true));
      lastActivity = events;
    }
  }
  blank.hidden = more.hidden = true;
  content.replaceChildren(shutdown, el('div', { class: 'dashboard-grid' },
    panel('Employee agendas', el('div', {}, list, blank, el('div', { class: 'page-more' }, more)), link('directory', 'Org chart')),
    panel('Recent activity', activity, link('activity', 'View activity'))));
  await load(roster, visibleCount);
  if (token === revision) observeAgendaView(token, async (available) => {
    const { agents } = await api('directory');
    if (available() && !more.disabled) await load(agents, visibleCount, available);
  });
}

function decisionContent(entry) {
  const source=entry.source;
  return [
    el('time', { class: 'sub', datetime: entry.at }, date(entry.at)),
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
  actions.append(message, el('a', {class:'button',href:routeTo('activity',{employeeId})}, 'Activity'), btn('Effective settings', () => effectiveSettingsDialog(employeeId)), btn('SOUL.md', () => showSoul(employeeId)), btn('Memory', () => knowledgeDialog(employeeId)));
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
  function agendaItems(items, blank) {
    return items.length
      ? el('ul', { class: 'agenda-items' }, items.map((item) => el('li', {}, item)))
      : empty(blank);
  }
  const focus = el('div', { class: 'panel-pad agenda-detail' }), goals = el('div'), tasks = el('div');
  let lastRevision, lastStatus;
  function draw(current, person) {
    message.hidden = person.desiredState === 'fired';
    const status = JSON.stringify([person.lastPulseAt, person.pulseState, person.health]);
    if (current.revision !== lastRevision || status !== lastStatus) {
      const reminder = personalReminder(current);
      focus.replaceChildren(
        el('p', {}, current.focus || (current.revision ? 'No current focus.' : 'No agenda recorded yet.')),
        ...(current.waitingForDirection ? [directionWait(current)] : []),
        employeeHealth(person),
        facts([
          ['Role', person.role],
          ['Last pulse', [person.lastPulseAt && date(person.lastPulseAt), person.pulseState && label(person.pulseState)].filter(Boolean).join(' · ')],
          ['Agenda updated', current.updatedAt && date(current.updatedAt)],
          ['Next initiative', reminder ? date(reminder) : 'None scheduled'],
        ]));
      lastStatus = status;
    }
    if (current.revision !== lastRevision) {
      goals.replaceChildren(agendaItems(current.goals, 'No goals recorded.'));
      tasks.replaceChildren(agendaItems(current.tasks, 'No tasks recorded.'));
      lastRevision = current.revision;
    }
  }
  draw(agenda, employee);
  addEntries(history.entries);
  content.replaceChildren(el('div', { class: 'dashboard-grid' },
    el('div', { class: 'stack' }, panel('Current focus', focus), panel('Goals', goals), panel('Tasks', tasks)),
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
