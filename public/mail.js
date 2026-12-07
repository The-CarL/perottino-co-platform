'use strict';
function mailModeLabel(mode) {
  return (
    {
      capture: 'External messages are captured locally.',
      disabled: 'External sending is disabled.',
      ses: 'External mail is sent through Amazon SES.',
    }[mode] || ''
  );
}
async function mailPage(token, inspect = false) {
  const selected = routeOption('employeeId') || '';
  let toolbar;
  if (inspect) {
    toolbar = inspectionControls('email');
  } else {
    const employees = optionSelect('employeeId',
      [['', 'Select an employee'], ...roster.map(a => [a.id, a.name + ' · ' + a.role])], selected, false);
    employees.onchange = () => { location.hash = routeTo('mail', employees.value ? {employeeId:employees.value} : {}); };
    toolbar = el('div', {class:'resource-toolbar'}, field('Mailbox', employees),
      el('a', {href:routeTo('admin',{view:'email'})}, 'Inspect all employee mail'));
    if (roster.some(a => a.desiredState === 'active')) {
      actions.append(btn('Compose email', () => composeEmail(selected), {class:'primary'}));
    }
    if (!selected) {
      content.replaceChildren(toolbar, empty('Select an employee mailbox to read or reply to its email.'));
      return;
    }
  }
  const rows = el('ul', { class: 'resource-list' }),
    list = el('div', {}, rows),
    mode = sectionNote('');
  let after;
  const more = btn('More threads', load);
  async function load() {
    more.disabled = true;
    try {
      const result = await api('mail.list', {
        ...(selected && { employeeId: selected }),
        ...(inspect && routeOption('scope') === 'internal' && {internalOnly:true}),
        limit: 40,
        ...(after && { after }),
      });
      if (token !== revision) return;
      list.querySelector('.empty')?.remove();
      mode.textContent = [result.domain, mailModeLabel(result.outbound)].filter(Boolean).join(' · ');
      for (const t of result.threads)
        rows.append(
          rowChoice(
            t.subject || '(No subject)',
            [...t.members.map(correspondenceName), ...(t.contact ? [t.contact] : [])].join(' · '),
            () => mailThread(t.id, inspect),
            date(t.updatedAt),
          ),
        );
      if (!rows.children.length) list.prepend(empty(result.next ? 'No matching threads on this page.' : 'No email threads for this selection.'));
      after = result.next;
      more.hidden = !after;
    } finally {
      more.disabled = false;
    }
  }
  list.append(el('div', { class: 'page-more' }, more));
  content.replaceChildren(
    toolbar,
    ...(inspect ? [] : [mode]),
    panel('Email threads', list),
  );
  await load();
}

async function composeEmail(preselected) {
  const senders = activeEmployees().filter(a => a.desiredState === 'active');
  const selected = senders.find(a => a.id === preselected) || senders[0];
  if (!selected) return;
  const { domain, outbound } = await api('mail.list', {employeeId:selected.id, limit:1});
  const sender = optionSelect('employeeId', senders.map(a => [a.id, a.name + ' · ' + a.role]), selected.id);
  const to = textControl('to', '', { type: 'email' });
  const body = textControl('text', '', { multiline: true, rows: 7 });
  const files = fileLinkPicker(body);
  files.hidden = true;
  to.addEventListener('input', () => {
    files.hidden = !to.value
      .trim()
      .toLowerCase()
      .endsWith('@' + domain);
  });
  form(
    'Compose email',
    [
      sectionNote([domain, mailModeLabel(outbound)].filter(Boolean).join(' · ')),
      field('Send as', sender),
      field('To', to),
      field('Subject', textControl('subject', '', { max: 200 })),
      field('Email message', body),
      files,
    ],
    'Send email',
    async (data) => {
      const result = await change('mail.send', Object.fromEntries(data));
      await render();
      await mailThread(result.threadId);
    },
  );
}

async function mailThread(threadId, inspect = false) {
  const view = revision;
  const result = await api('mail.get', { threadId, limit: 60 });
  if (view !== revision) return;
  const thread = result.thread,
    messages = el('div', { class: 'stack' });
  const senders = activeEmployees().filter(
    (a) => a.desiredState === 'active' && thread.members.includes(a.id),
  );
  let after = result.next;
  function add(batch) {
    for (const m of batch.messages)
      messages.append(
        el(
          'article',
          { class: 'panel panel-pad' },
          el('h3', {}, m.from),
          sectionNote('To ' + m.to),
          sectionNote([date(m.createdAt), label(m.direction), label(m.status)].filter(Boolean).join(' · ')),
          el('p', { class: 'mail-text' }, protectedMessageText(m.text)),
          !inspect && senders.length ? btn('Reply to this message', () => reply(m), { class: 'link' }) : null,
        ),
      );
  }
  function reply(m) {
    const sender = optionSelect(
      'employeeId',
      senders.map((a) => [a.id, a.name + ' · ' + a.role]),
    );
    const body = textControl('text', '', { multiline: true, rows: 7 });
    form(
      'Reply to email',
      [
        sectionNote(thread.subject + ' · ' + mailModeLabel(result.outbound)),
        field('Reply as', sender),
        field('Email reply', body),
        thread.contact ? null : fileLinkPicker(body),
      ],
      'Send reply',
      async (data) => {
        await change('mail.reply', { threadId, messageId: m.id, ...Object.fromEntries(data) });
        await mailThread(threadId);
      },
    );
  }
  add(result);
  const more = btn('More messages', async () => {
    const batch = await api('mail.get', { threadId, limit: 60, after });
    add(batch);
    after = batch.next;
    more.hidden = !after;
  });
  more.hidden = !after;
  showDialog(
    thread.subject || 'Email thread',
    sectionNote([thread.contact, mailModeLabel(result.outbound)].filter(Boolean).join(' · ')),
    messages,
    more,
    btn('Refresh thread', () => mailThread(threadId, inspect)),
  );
}
