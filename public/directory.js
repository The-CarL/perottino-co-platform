'use strict';

function reportsByManager(current) {
  const reports = new Map();
  for (const employee of current) {
    const siblings = reports.get(employee.managerId) || [];
    siblings.push(employee);
    reports.set(employee.managerId, siblings);
  }
  return reports;
}

async function firingTeam(employeeId) {
  const {agents} = await api('directory');
  const current = agents.filter((employee) => employee.desiredState !== 'fired');
  const manager = current.find((employee) => employee.id === employeeId);
  if (!manager || isChiefExecutive(manager)) throw new Error('Refresh the directory to check this employee’s status.');
  const reports = reportsByManager(agents);
  const team = new Map([[manager.id, manager]]);
  for (const member of team.values()) {
    for (const report of reports.get(member.id) || []) {
      if (!isChiefExecutive(report)) team.set(report.id, report);
    }
  }
  for (const [id, person] of team) if (person.desiredState === 'fired') team.delete(id);
  return team;
}

async function confirmFiring(employeeId) {
  const loading = el('p', {role: 'status'}, 'Checking reporting lines…');
  showDialog('Fire employee', loading);
  try {
    const team = await firingTeam(employeeId);
    if (dialog.open && loading.isConnected) review(team, false);
  } catch (error) {
    loading.textContent = error.message;
  }

  function review(team, changed) {
    const [manager, ...reports] = team.values();
    const description = el('p', {}, reports.length
      ? 'Firing ' + manager.name + ' will also fire ' + reports.length +
        (reports.length === 1 ? ' employee' : ' employees') + ' reporting directly or indirectly to them. Everyone listed will lose access to company work.'
      : 'End employment for ' + manager.name + '? This employee will lose access to company work.');
    const fields = [description];
    if (changed) fields.unshift(el('p', {class: 'error', role: 'alert'}, 'The team changed. Review the updated list before confirming.'));
    if (reports.length) {
      fields.push(el('ul', {'aria-label': 'Affected reports'}, reports.map((report) =>
        el('li', {}, report.name + ' · ' + report.role, report.desiredState === 'paused' ? ' (paused)' : null))));
    }
    form('Fire employee', fields, reports.length ? 'Fire all ' + team.size + ' employees' : 'Confirm firing', async () => {
      const latest = await firingTeam(employeeId);
      if (!dialog.open || !description.isConnected) return;
      if (latest.size !== team.size || [...latest.keys()].some(id => !team.has(id))) return review(latest, true);
      await change('employee.fire', {agentId: employeeId, expectedEmployeeIds: [...team.keys()].sort()});
      await render();
    });
  }
}

function directoryPage(token) {
  const reorg = routeOption('reorg');
  if (reorg) return reorgPage(reorg, token);
  const displayName = (employee) => employee.name || employee.handle || employee.id;
  const byName = (a, b) => displayName(a).localeCompare(displayName(b)) || a.id.localeCompare(b.id);
  const employees = [...roster].sort(byName);
  const current = employees.filter((employee) => employee.desiredState !== 'fired');
  const currentIds = new Set(current.map((employee) => employee.id));
  const reports = reportsByManager(current);

  const search = el('input', {
    type: 'search', class: 'search', id: 'directory-search',
    'aria-label': 'Find employees', placeholder: 'Find by name, role or @handle',
  });
  const view = el('section', {class: 'directory-body', 'aria-labelledby': 'directory-view-title'});
  let mode = 'chart';
  const chartButton = btn('Org chart', () => setMode('chart'));
  const listButton = btn('Employee list', () => setMode('list'));
  function setMode(next) {
    mode = next;
    search.value = '';
    draw();
  }

  function personRow(employee, showManager = false) {
    const manager = person(employee.managerId);
    const labels = [employee.role, employee.handle && '@' + employee.handle.replace(/^@/, '')].filter(Boolean);
    const secondary = showManager && employee.managerId
      ? el('span', {class: 'directory-manager'}, manager ? 'Reports to ' + displayName(manager) : 'Manager unavailable') : null;
    const identity = el('div', {class: 'directory-identity'},
      el('strong', {}, displayName(employee)), el('span', {}, labels.join(' · ')), secondary);
    const controls = el('div', {class: 'directory-actions'}, employeeAgendaLink(employee, 'Agenda'), btn('Profile', () => profile(employee)));
    if (employee.desiredState !== 'fired') {
      controls.append(btn('Message', () => openDM(employee.id), {'aria-label': 'Message ' + displayName(employee)}));
    }
    return el('div', {class: 'directory-person'},
      el('span', {class: 'avatar', 'aria-hidden': 'true'}, displayName(employee).slice(0, 1)),
      identity, employee.desiredState !== 'active' ? status(employee.desiredState) : null, controls);
  }

  function orgChart() {
    if (!current.length) return empty('No current employees.');
    const seen = new Set();
    function branch(employee, showManager) {
      if (seen.has(employee.id)) return null;
      seen.add(employee.id);
      const item = el('li', {}, personRow(employee, showManager));
      const children = (reports.get(employee.id) || []).map((child) => branch(child, false)).filter(Boolean);
      if (children.length) {
        item.append(el('details', {open: true, class: 'directory-team'},
          el('summary', {}, children.length + (children.length === 1 ? ' direct report' : ' direct reports')),
          el('ul', {class: 'directory-children'}, children)));
      }
      return item;
    }
    const tree = el('ul', {class: 'directory-tree', 'aria-label': 'Reporting lines'});
    const roots = current.filter((employee) => !currentIds.has(employee.managerId))
      .sort((a, b) => Number(isChiefExecutive(b)) - Number(isChiefExecutive(a)) || byName(a, b));
    for (const employee of roots) tree.append(branch(employee, true));
    // A malformed historical reporting cycle must not hide employees or recurse indefinitely.
    for (const employee of current) if (!seen.has(employee.id)) tree.append(branch(employee, true));
    return tree;
  }

  function draw() {
    const query = search.value.trim().toLowerCase().replace(/^@/, '');
    const showingChart = mode === 'chart' && !query;
    chartButton.setAttribute('aria-pressed', String(showingChart));
    listButton.setAttribute('aria-pressed', String(!showingChart));
    const matching = query ? employees.filter((a) =>
      [a.name, a.role, a.handle].some((value) => value?.toLowerCase().includes(query))) : employees;
    const count = showingChart ? current.length : matching.length;
    const title = showingChart ? 'Reporting structure' : query ? 'Search results' : 'Employees';
    const heading = el('div', {class: 'directory-heading'}, el('h2', {id: 'directory-view-title'}, title),
      el('span', {}, count + (count === 1 ? ' employee' : ' employees')));
    view.replaceChildren(heading, showingChart ? orgChart() : matching.length
      ? el('ul', {class: 'directory-list'}, matching.map((a) => el('li', {}, personRow(a, true))))
      : empty('No employees found.'));
  }

  search.addEventListener('input', draw);
  actions.append(btn('Reorg', () => { location.hash = reorgRoute('list'); }), btn('Hire employee', () =>
    form('Hire employee', [field('Role', input('role', 120))], 'Hire employee', async (data) => {
      await change('employee.hire', {role: data.get('role')});
      await render();
    }), {disabled:Boolean(hiringBlocked()),title:hiringBlocked() || undefined}));
  if(hiringBlocked())actions.append(sectionNote(hiringBlocked()));
  content.replaceChildren(el('div', {class: 'directory-tools'},
    el('div', {class: 'directory-toggle', role: 'group', 'aria-label': 'Directory view'}, chartButton, listButton), search), view);
  draw();
}
