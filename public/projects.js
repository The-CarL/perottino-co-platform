'use strict';

async function projectsPage(token) {
  const { projects, next } = await api('project.list', { limit: 40 });
  if (token !== revision) return;
  actions.append(btn('Create project', () => projectForm(), { class: 'primary' }));
  const rows = el('ul', { class: 'resource-list' });
  function append(projects) {
    for (const p of projects)
      rows.append(
        rowChoice(
          p.name,
          nameOf(p.ownerId) + ' · ' + p.repo,
          () => projectDialog(p.id),
          p.latestSha ? p.latestSha.slice(0, 8) : null,
        ),
      );
  }
  append(projects);
  let after = next;
  const more = btn('More projects', async () => {
    const page = await api('project.list', { limit: 40, after });
    append(page.projects);
    after = page.next;
    more.hidden = !after;
  });
  more.hidden = !after;
  content.replaceChildren(
    panel(
      'Company projects',
      el(
        'div',
        {},
        rows,
        rows.children.length ? null : empty('Projects link company goals to source code and reviewed handoffs.'),
        el('div', { class: 'page-more' }, more),
      ),
    ),
  );
}
async function projectForm(project) {
  const goals = (await collect('goal.list', 'goals', { status: 'active' })).filter(
    (g) => !project?.goalIds?.includes(g.id),
  );
  if (!goals.length) {
    showDialog(
      'Project goals',
      empty('Create an active goal before linking it to a project.'),
      btn('Create goal', goalForm),
    );
    return;
  }
  form(
    project ? 'Link another goal' : 'Create project',
    [
      ...(project ? [] : [field('Project name', textControl('name', '', { max: 160 }))]),
      field(
        'Goal',
        optionSelect(
          'goalId',
          goals.map((g) => [g.id, g.outcome]),
        ),
      ),
    ],
    project ? 'Link goal' : 'Create project',
    async (data) => {
      const result = await change(project ? 'project.attach' : 'project.create', {
        ...Object.fromEntries(data),
        ...(project && { projectId: project.id }),
      });
      await render();
      await projectDialog(result.project.id);
    },
  );
}
async function projectDialog(projectId) {
  const { project: p } = await api('project.get', { projectId });
  const handoffs = await collect('project.history', 'handoffs', { projectId });
  const body = el('div', { class: 'stack' });
  showDialog(
    p.name,
    facts([
      ['Accountable employee', nameOf(p.ownerId)],
      ['Project ID', p.id],
      ['Repository', p.repo],
      ['Directory', p.path],
    ]),
    el(
      'div',
      { class: 'actions' },
      btn('Project conversation', () => projectConversations(p)),
      btn('Project decisions', () => knowledgeDialog(null, p.id)),
      btn('Link goal', () => projectForm(p)),
    ),
    el('h3', {}, 'Linked goals'),
    el(
      'div',
      { class: 'actions' },
      (p.goalIds || [p.goalId]).map((id, i) => btn('Open goal ' + (i + 1), () => showWork('goals', id))),
    ),
    el('h3', {}, 'Source handoffs'),
    resourceList(
      handoffs,
      (h) =>
        rowChoice(
          h.sha.slice(0, 12),
          [h.branch, nameOf(h.agentId), date(h.createdAt)].filter(Boolean).join(' · '),
          () => handoffDialog(p, h),
          label(h.status),
        ),
      'No committed handoffs yet.',
    ),
    body,
  );
  if (p.latestSha && p.latestTaskId) await reviewPanel(p, p.latestTaskId, p.latestSha, body);
}
async function projectConversations(project) {
  const conversations = await collect('conversations.list', 'conversations');
  const matches = conversations.filter((c) => c.type === 'group' && c.title === project.name);
  if (!matches.length) return groupForm(project.name);
  showDialog(
    'Project conversations',
    sectionNote(project.name),
    resourceList(
      matches,
      (c) =>
        rowChoice(c.title, c.members.map(nameOf).join(', '), () => {
          pendingConversation = c;
          return navigate('messages');
        }),
      'No matching groups.',
    ),
    btn('Create another group', () => groupForm(project.name)),
  );
}

async function handoffDialog(p, h) {
  const sourceUrl = h.native && !h.pr?.local ? 'https://github.com/'+h.repo+'/tree/'+h.sha+'/'+h.path : null;
  let snapshot;
  let snapshotError;
  if (!sourceUrl) {
    try {
      snapshot = await api('project.snapshot', { projectId: p.id, taskId: h.taskId, commitSha: h.sha });
    } catch (error) {
      snapshotError = error.message;
    }
  }
  const body = el('div', { class: 'stack' });
  showDialog(
    'Source handoff',
    sectionNote(p.name),
    facts([
      ['Commit', h.sha],
      ['Base commit', h.baseSha],
      ['Branch', h.branch],
      ['Employee', nameOf(h.agentId)],
      [
        'Pull request',
        h.pr?.local ? 'Local PR ' + h.pr.number : h.pr?.url && webLink(h.pr.url, 'Open PR ' + h.pr.number),
      ],
    ]),
    el('h3', {}, 'Committed files'),
    sourceUrl ? webLink(sourceUrl, 'View files at this commit') : snapshotError ? sectionNote(snapshotError) : resourceList(
      snapshot.files,
      (f) =>
        rowChoice(f.path, null, () =>
          showDialog(
            f.path,
            el('pre', { class: 'file-content' }, f.content),
            btn('Back to handoff', () => handoffDialog(p, h)),
          ),
        ),
      'Empty snapshot.',
    ),
    body,
  );
  await reviewPanel(p, h.taskId, h.sha, body);
}
async function reviewPanel(p, taskId, commitSha, body) {
  const args = { projectId: p.id, taskId, commitSha };
  const { review, merge } = await api('project.review.status', args);
  const reviewDetails = [
    ['Decision', review ? (review.decision === 'approve' ? 'Approved' : 'Changes requested') : 'Awaiting review'],
    ['Reviewer', review && nameOf(review.reviewerId)],
    ['Reviewed', review && date(review.at)],
    ['Review note', review?.note],
    ['GitHub publication', review?.reason === 'reviewer_unconfigured' ? 'Reviewer App enrollment required' : review?.publicationStatus && label(review.publicationStatus)],
    ['GitHub decision', review?.publication?.url && label(review.publication.state.toLowerCase())],
    ['GitHub review', review?.publication?.url && webLink(review.publication.url, 'View review on GitHub')],
    ['Merge', merge && label(merge.status)],
    ['Merged by', merge?.mergedBy && nameOf(merge.mergedBy)],
    ['Confirmed by', merge?.confirmedBy && nameOf(merge.confirmedBy)],
    ['Merge commit', merge?.mergeSha],
  ];
  body.replaceChildren(el('h3', {}, 'Pull request review'), facts(reviewDetails));
}
