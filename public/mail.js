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
  if(!inspect && routeOption('view')==='exceptions')return exceptionPage(token);
  if(!inspect)actions.append(el('a',{href:routeTo('mail',{view:'exceptions'})},'Outbound exceptions'));
  const selected = routeOption('employeeId') || '';
  let toolbar;
  if (inspect) {
    toolbar = inspectionControls('email');
  } else {
    const employees = optionSelect('employeeId',
      [['', 'All employee mail'], ...roster.map(a => [a.id, a.name + ' · ' + a.role])], selected, false);
    employees.onchange = () => { location.hash = routeTo('mail', employees.value ? {employeeId:employees.value} : {}); };
    toolbar = el('div', {class:'resource-toolbar'}, field('Mailbox', employees),
      el('a', {href:routeTo('admin',{view:'email'})}, 'Inspect email threads'));
    if (roster.some(a => a.desiredState === 'active')) {
      actions.append(btn('Compose email', () => composeEmail(selected), {class:'primary'}));
    }
    if (!selected) return communicationFeed(token, 'email', toolbar);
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

function attachmentPicker() {
  const input = el('input', {type:'file', multiple:true});
  const selected = new WeakMap();
  const fieldNode = field('Attachments', input);
  fieldNode.append(sectionNote('Up to 10 files, 10 MiB total. Selected files are saved in the shared company drive.'));
  async function upload() {
    const files = Array.from(input.files);
    if (files.length > 10 || files.reduce((sum,file)=>sum+file.size,0) > 10 * 1024 * 1024)
      throw Error('Choose up to 10 files totaling 10 MiB or less.');
    const attachments = [];
    for (const file of files) {
      let entry = selected.get(file);
      if (!entry) {
        entry = {path:'mail/outgoing/' + crypto.randomUUID() + '/attachment'};
        selected.set(file,entry);
      }
      if (!entry.reference) {
        const {file:stored} = await uploadBlob(entry.path,file,0);
        entry.reference = {path:stored.path,version:stored.version,filename:file.name,...(file.type && {contentType:file.type})};
      }
      attachments.push(entry.reference);
    }
    return attachments.length ? {attachments} : {};
  }
  return {field:fieldNode,upload};
}

function mailAttachmentList(attachments) {
  if (!attachments?.length) return null;
  return el('ul', {'aria-label':'Email attachments',class:'mail-attachments'}, attachments.map(attachment=>
    el('li', {}, btn('Download ' + attachment.filename, async () => {
      const {file} = await api('files.read',{path:attachment.path,version:attachment.version});
      await downloadFile(file,attachment.filename);
    },{class:'link'}), ' · ' + attachment.size.toLocaleString() + ' bytes')));
}

async function composeEmail(preselected) {
  const senders = activeEmployees().filter(a => a.desiredState === 'active');
  const selected = senders.find(a => a.id === preselected) || senders[0];
  if (!selected) return;
  const { domain, outbound } = await api('mail.list', {employeeId:selected.id, limit:1});
  const sender = optionSelect('employeeId', senders.map(a => [a.id, a.name + ' · ' + a.role]), selected.id);
  const to = textControl('to', '', { type: 'email' });
  const body = textControl('text', '', { multiline: true, rows: 7, required:false });
  const attachments = attachmentPicker();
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
      attachments.field,
      files,
    ],
    'Send email',
    async (data) => {
      const result = await change('mail.send', {...Object.fromEntries(data), ...await attachments.upload()});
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
          m.direction==='inbound' ? sectionNote(m.trustedOwner
            ? 'Verified owner instruction'
            : 'Ordinary email. The employee can reply, but this cannot authorize work.') : null,
          !inspect && m.direction==='inbound' && !m.trustedOwner && senders.length===1
            ? btn('Confirm direction by DM',async()=>{dialog.close();await openDM(senders[0].id);},{class:'link'}) : null,
          sectionNote([date(m.createdAt), label(m.direction), label(m.status),
            m.processingStatus==='deferred' && 'Processing deferred',m.processingStatus==='cancelled' && 'Processing cancelled'].filter(Boolean).join(' · ')),
          el('p', { class: 'mail-text' }, protectedMessageText(m.text)),
          mailAttachmentList(m.attachments),
          !inspect && senders.length ? btn('Reply to this message', () => reply(m), { class: 'link' }) : null,
        ),
      );
  }
  function reply(m) {
    const sender = optionSelect(
      'employeeId',
      senders.map((a) => [a.id, a.name + ' · ' + a.role]),
    );
    const body = textControl('text', '', { multiline: true, rows: 7, required:false });
    const attachments = attachmentPicker();
    form(
      'Reply to email',
      [
        sectionNote(thread.subject + ' · ' + mailModeLabel(result.outbound)),
        field('Reply as', sender),
        field('Email reply', body),
        attachments.field,
        thread.contact ? null : fileLinkPicker(body),
      ],
      'Send reply',
      async (data) => {
        await change('mail.reply', { threadId, messageId: m.id, ...Object.fromEntries(data), ...await attachments.upload() });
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
