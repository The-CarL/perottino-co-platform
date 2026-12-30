'use strict';

function reorgRoute(id) {
  return routeTo('directory', {reorg:id});
}

function reorgLink(message) {
  return message.reorgId ? el('a', {href:reorgRoute(message.reorgId)}, 'View reorg') : null;
}

function reorgImpact(moves, affectedEmployeeIds) {
  const others = affectedEmployeeIds.filter(id => !moves.some(move => move.employeeId === id));
  return el('div', {class:'reorg-impact'},
    el('h3', {}, 'Reporting changes'),
    el('ul', {class:'rows'}, moves.map(({employeeId, fromManagerId, toManagerId}) =>
      el('li', {}, el('strong', {}, summaryName(employeeId)),
        el('span', {}, 'From ' + summaryName(fromManagerId)),
        el('span', {}, 'To ' + summaryName(toManagerId))))),
    others.length ? el('p', {class:'sub'}, 'Moving with their current manager · ' + others.map(summaryName).join(', ')) : null);
}

function proposeReorg() {
  const employees = activeEmployees().sort((a,b) => nameOf(a.id).localeCompare(nameOf(b.id)));
  const reports = reportsByManager(employees);
  const choices = el('fieldset', {class:'reorg-choices'}, el('legend', {}, 'Employees or team leads to move'));
  const checkboxes = [];
  for (const employee of employees) {
    if (isChiefExecutive(employee)) continue;
    const team = new Set([employee.id]);
    for (const id of team) for (const child of reports.get(id) || []) team.add(child.id);
    const checkbox = el('input', {type:'checkbox', name:'employeeIds', value:employee.id});
    checkboxes.push({checkbox, employee, team});
    choices.append(el('label', {}, checkbox, el('span', {}, summaryName(employee.id),
      team.size > 1 ? ' and ' + (team.size - 1) + ' more' : null,
      el('small', {}, employee.role + ' · Reports to ' + summaryName(employee.managerId)))));
  }
  const managers = employees.filter(employee => employee.desiredState === 'active');
  const manager = select('newManagerId', [['', 'Choose a new manager'],
    ...managers.map(employee => [employee.id, summaryName(employee.id) + ' · ' + employee.role])]);
  const preview = el('div', {'aria-live':'polite'});
  let expectedMoves, expectedAffectedEmployeeIds;
  function update() {
    const selected = checkboxes.filter(({checkbox}) => checkbox.checked);
    const affected = new Set(selected.flatMap(item => [...item.team]));
    for (const {checkbox, team} of checkboxes)
      checkbox.disabled = !checkbox.checked && (selected.length >= 12 || [...team].some(id => affected.has(id)));
    const targets = new Set(managers.filter(employee => !affected.has(employee.id) &&
      !selected.some(item => item.employee.managerId === employee.id)).map(employee => employee.id));
    manager.disabled = !selected.length || !targets.size;
    for (const option of manager.options)
      option.disabled = Boolean(option.value) && !targets.has(option.value);
    if (manager.selectedOptions[0]?.disabled) manager.value = '';
    expectedMoves = selected.map(({employee}) => ({
      employeeId:employee.id, fromManagerId:employee.managerId, toManagerId:manager.value,
    }));
    expectedAffectedEmployeeIds = [...affected].sort();
    preview.replaceChildren();
    if (!selected.length) return;
    if (!targets.size) return preview.append(el('p', {class:'error'}, 'No new manager is available for this group. Try a different selection.'));
    if (manager.value) preview.append(reorgImpact(expectedMoves, expectedAffectedEmployeeIds));
  }
  choices.addEventListener('change', update);
  manager.addEventListener('change', update);
  update();
  form('New reorg', [
    el('p', {}, 'Choose up to 12 people, each with their team. As owner, you can authorize the proposal now and apply it in a separate step.'),
    choices, field('New manager', manager), preview,
    field('Reason', textControl('reason', '', {max:1500, multiline:true, rows:3})),
  ], 'Authorize reorg', async data => {
    const employeeIds = data.getAll('employeeIds');
    const newManagerId = data.get('newManagerId');
    const reason = data.get('reason').trim();
    if (!employeeIds.length || !newManagerId) throw new Error('Choose who to move and a new manager.');
    if (!reason) throw new Error('Explain the reason for the move.');
    const {proposal} = await change('reorg.propose', {employeeIds, newManagerId, reason, expectedMoves, expectedAffectedEmployeeIds});
    if (dialog.open && choices.isConnected) location.hash = reorgRoute(proposal.id);
  });
}

// Reload the proposal after a decision race or a change to the reporting lines.
async function updateReorg(command, input, current) {
  const token = revision;
  try {
    await change(command, input);
  } catch (error) {
    if (token !== revision || !current()) return;
    if (error.status !== 409) throw error;
    await render();
    if (revision === token + 1) notify(error.message);
    return;
  }
  if (token === revision && current()) await render();
}

function reorgDecision(proposal, decision, title) {
  const required = decision !== 'approve';
  const note = textControl('note', '', {multiline:true, max:1000, required});
  form(title, [
    reorgImpact(proposal.moves, proposal.affectedEmployeeIds),
    el('p', {}, required ? 'Reporting lines will stay the same.' :
      'Only ' + summaryName(proposal.proposerId) + ' can apply this change after approval.'),
    field(required ? 'Note to proposer' : 'Note to proposer (optional)', note),
  ], title, async data => {
    const text = data.get('note').trim();
    if (required && !text) throw new Error('Explain your decision to the proposer.');
    await updateReorg('reorg.decide', {proposalId:proposal.id, decision, ...(text && {note:text})},
      () => dialog.open && note.isConnected);
  });
}

function reorgDetail(proposal) {
  const {proposerId, approverId, status:state, moves, affectedEmployeeIds} = proposal;
  const proposer = summaryName(proposerId);
  const history = el('div', {class:'panel-pad reorg-detail'},
    el('p', {class:'sub'}, 'Proposed ' + date(proposal.createdAt) +
      (approverId ? ' · Sent to ' + summaryName(approverId) + ' for review' : ' · Authorized by owner')),
    proposal.replacesId ? el('a', {href:reorgRoute(proposal.replacesId)}, 'Previous proposal') : null,
    proposal.supersededBy ? el('a', {href:reorgRoute(proposal.supersededBy)}, 'Revised proposal') : null,
    el('p', {class:'reorg-text'}, proposal.reason),
    reorgImpact(moves, affectedEmployeeIds),
    proposal.decidedAt ? el('p', {class:'sub'}, 'Reviewed ' + date(proposal.decidedAt)) : null,
    proposal.note ? el('p', {class:'reorg-text'}, el('strong', {}, 'Reviewer note · '), proposal.note) : null);
  if (state === 'pending' && approverId === 'owner') {
    history.append(el('div', {class:'actions'},
      btn('Approve', () => reorgDecision(proposal, 'approve', 'Approve reorg'), {class:'primary'}),
      btn('Return for changes', () => reorgDecision(proposal, 'return', 'Return for changes')),
      btn('Decline', () => reorgDecision(proposal, 'decline', 'Decline reorg'), {class:'danger'})));
  } else if (state === 'approved' && proposerId === 'owner') {
    const apply = btn('Apply reorg', async () => {
      apply.disabled = true;
      try {
        await updateReorg('reorg.apply', {proposalId:proposal.id}, () => apply.isConnected);
      } finally {
        apply.disabled = false;
      }
    }, {class:'primary'});
    history.append(el('p', {}, 'Applying updates the org chart and announces the change in team chat.'), apply);
  } else {
    const explanation = {
      pending:'Waiting for ' + summaryName(approverId) + ' to review.',
      approved:proposer + ' can now apply the change. Reporting lines have not changed yet.',
      returned:'Returned to ' + proposer + ' for changes.',
      declined:'Declined. Reporting lines stayed the same.',
      stale:'The organization changed. A new proposal is required.',
      applied:'Applied ' + date(proposal.appliedAt),
    };
    history.append(el('p', {class:'information', role:'status'}, explanation[state],
      proposal.announcementConversationId ? [' · ', el('a', {
        href:routeTo('chat', {channel:'chat', threadId:proposal.announcementConversationId}),
      }, 'View team announcement')] : null));
  }
  return panel('Reorg by ' + proposer, history, status(state));
}

async function reorgPage(id, token) {
  actions.append(link('directory', 'Org chart'));
  if (id !== 'list') {
    actions.append(el('a', {href:reorgRoute('list')}, 'All reorgs'));
    const {proposal} = await api('reorg.get', {proposalId:id});
    if (token === revision) content.replaceChildren(reorgDetail(proposal));
    return;
  }
  const list = el('ul', {class:'rows reorg-list'});
  const more = btn('Load older proposals', load, {hidden:true});
  const body = el('div', {}, list, more);
  let after;
  async function load() {
    more.disabled = true;
    try {
      const result = await api('reorg.list', after ? {after} : {});
      if (token !== revision) return;
      for (const proposal of result.proposals) {
        const {moves, newManagerId, proposerId, approverId, status:state} = proposal;
        const waiting = state === 'pending' && approverId === 'owner';
        list.append(el('li', {class:'row'},
          el('div', {class:'item-line'},
            el('a', {href:reorgRoute(proposal.id)},
              moves.map(move => summaryName(move.employeeId)).join(', ') + ' to ' + summaryName(newManagerId)),
            waiting ? status('needs_review') : status(state)),
          el('p', {}, 'Proposed by ' + summaryName(proposerId) + ' · ' + date(proposal.createdAt))));
      }
      after = result.next;
      more.hidden = !after;
      if (!list.childElementCount) body.append(empty('No reorg proposals yet.'));
    } finally {
      more.disabled = false;
    }
  }
  const canMove = activeEmployees().length >= 3;
  await load();
  if (token !== revision) return;
  if (!canMove) body.prepend(el('p', {class:'panel-pad'}, 'A reorg needs an employee and a different manager to report to.'));
  content.replaceChildren(panel('Reorg proposals', body, btn('New reorg', proposeReorg, {class:'primary', disabled:!canMove})));
}
