'use strict';

const boardStates = ['To Do', 'In Progress', 'Closed'];
const boardChoices = (rows) => rows.map(row => [row.id, row.title || row.name]);
const boardPeople = () => [['unassigned', 'Unassigned'], ...boardChoices(activeEmployees())];

function boardEpicForm(projects, projectId) {
  form('New epic', [
    field('Epic title', input('title', 300)),
    field('Project', optionSelect('projectId', [['', 'No project'], ...boardChoices(projects)], projectId, false)),
  ], 'Create epic', async data => {
    const projectId = data.get('projectId');
    const { epic } = await change('board.epic', { title: data.get('title'), ...(projectId && { projectId }) });
    location.hash = routeTo('board', { epicId: epic.id, ...(projectId && { projectId }) });
  });
}

function boardTaskForm(epics, epicId) {
  form('New task', [
    field('Epic', optionSelect('epicId', boardChoices(epics), epicId || epics[0].id)),
    field('Task title', input('title', 300)),
    field('Assignee', optionSelect('assigneeId', boardPeople())),
    el('small', {}, 'Assigning a task sends a direct message to the employee.'),
  ], 'Create task', async data => {
    const { task } = await change('board.task', Object.fromEntries(data));
    const target = routeTo('board', { epicId: task.epicId, ...(task.projectId && { projectId: task.projectId }) });
    if (target === location.hash) await render();
    else location.hash = target;
  });
}

function boardEdit(task) {
  const people = boardPeople();
  if (task.assigneeId && !people.some(([id]) => id === task.assigneeId))
    people.push([task.assigneeId, summaryName(task.assigneeId) + ' (departed)']);
  const current = task.assigneeId || 'unassigned';
  form('Edit task', [
    el('strong', {}, task.title),
    field('Status', optionSelect('status', boardStates.map(s => [s, s]), task.status)),
    field('Assignee', optionSelect('assigneeId', people, current)),
    el('small', {}, 'A new assignee gets a direct message. Status changes are silent.'),
  ], 'Save changes', saveAndClose(async data => {
    const assigneeId = data.get('assigneeId');
    await change('board.update', {
      taskId: task.id, expectedVersion: task.revision, status: data.get('status'),
      ...(assigneeId !== current && { assigneeId }),
    });
  }));
}

function boardComment(task) {
  form('Add comment', [
    el('strong', {}, task.title),
    field('Comment', textControl('text', '', { multiline: true, max: 3000 })),
    el('small', {}, 'Use @handle to send a direct message to up to four employees.'),
  ], 'Post comment', saveAndClose(async data => {
    await change('board.comment', {
      taskId: task.id, expectedVersion: task.revision, text: data.get('text'),
    });
  }));
}

async function boardDetail(taskId, projects, token) {
  const [{ task, epic, assigneeState }, entries] = await Promise.all([
    api('board.get', { taskId }), collect('board.history', 'entries', { taskId }),
  ]);
  if (token !== revision) return;
  if (entries[0]?.revision !== task.revision) throw new Error('This task changed. Open it again to refresh.');
  const departed = ['fired', 'departed'].includes(assigneeState);
  showDialog(task.title, facts([
    ['Project', projects.find(p => p.id === task.projectId)?.name],
    ['Epic', epic.title],
    ['Status', task.status],
    ['Assignee', summaryName(task.assigneeId) + (departed ? ' (departed)' : '')],
    ['Task ID', task.id],
  ]), el('div', { class: 'form-actions' },
    btn('Edit task', () => boardEdit(task)),
    btn('Add comment', () => boardComment(task), { class: 'primary' })),
  el('h3', {}, 'History'),
  el('ol', { class: 'board-history' }, entries.map(entry => el('li', {},
    el('strong', {}, summaryName(entry.actor)),
    el('small', {}, date(entry.at) + ' · v' + entry.revision),
    el('p', {}, entry.text || (entry.action === 'task' ? 'Created' : 'Updated') +
      ' · ' + entry.status + ' · ' + summaryName(entry.assigneeId)),
  ))));
}

async function boardPage(token) {
  const projectId = routeOption('projectId') || '';
  const filters = Object.fromEntries(['projectId', 'epicId', 'assigneeId', 'status']
    .map(key => [key, routeOption(key)]).filter(([, value]) => value));
  const [projects, epics, tasks] = await Promise.all([
    collect('project.list', 'projects'),
    collect('board.list', 'items', { kind: 'epic', ...(projectId && { projectId }) }),
    collect('board.list', 'items', { kind: 'task', ...filters }),
  ]);
  if (token !== revision) return;
  actions.append(btn('New epic', () => boardEpicForm(projects, projectId)),
    btn('New task', () => boardTaskForm(epics, filters.epicId), { class: 'primary', disabled: !epics.length }));
  function filter(key, label, choices) {
    const control = optionSelect(key, [['', 'All'], ...choices], filters[key] || '', false);
    control.addEventListener('change', () => {
      if (key === 'projectId') delete filters.epicId;
      if (control.value) filters[key] = control.value;
      else delete filters[key];
      location.hash = routeTo('board', filters);
    });
    return field(label, control);
  }
  const epicNames = new Map(boardChoices(epics));
  const people = [['unassigned', 'Unassigned'], ...boardChoices(roster)];
  const controls = el('div', { class: 'board-filters' },
    filter('projectId', 'Project', boardChoices(projects)), filter('epicId', 'Epic', boardChoices(epics)),
    filter('assigneeId', 'Assignee', people), filter('status', 'Status', boardStates.map(s => [s, s])));
  const states = filters.status ? [filters.status] : boardStates;
  tasks.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
  content.replaceChildren(controls, epics.length
    ? el('div', { class: 'board-columns' }, states.map(state => {
      const cards = tasks.filter(t => t.status === state);
      return el('section', { class: 'board-column', 'aria-label': state },
        el('h2', {}, state, el('small', {}, String(cards.length))),
        cards.length ? cards.map(task => el('button', {
          class: 'board-card', type: 'button', onClick: () => boardDetail(task.id, projects, token),
        }, el('small', {}, epicNames.get(task.epicId)), el('strong', {}, task.title),
        el('span', {}, summaryName(task.assigneeId)), el('small', {}, date(task.updatedAt))))
          : empty('No tasks'));
    }))
    : empty('Create an epic to group related tasks. Employees can also work directly from chat and email.'));
}
