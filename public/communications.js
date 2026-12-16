'use strict';

function communicationPeople(message) {
  const employee = id => ({key: 'employee:' + id, name: correspondenceName(id)});
  const address = email => ({key: 'email:' + email.toLowerCase(), name: email});
  const sender = message.senderId ? employee(message.senderId) : address(message.from);
  const recipients = message.channel === 'email' && message.direction === 'outbound'
    ? [address(message.to)] : message.members.filter(id => id !== message.senderId).map(employee);
  const group = message.conversationType === 'group';
  const peers = [sender, ...recipients].sort((a,b) => a.key.localeCompare(b.key));
  return {
    sender, recipients, group,
    target: group ? message.title : recipients.map(p => p.name).join(', '),
    exchange: group ? message.conversationId : JSON.stringify(peers.map(p => p.key)),
    label: group ? message.title : peers.map(p => p.name).join(' & '),
  };
}

function communicationCard(message, people) {
  const email = message.channel === 'email';
  const time = new Date(message.at);
  const who = el('div', {class:'feed-route'},
    el('strong', {}, people.sender.name),
    el('span', {class:'feed-arrow', 'aria-hidden':'true'}, '→'),
    el('span', {class:'sr-only'}, ' to '), el('strong', {}, people.target));
  const meta = el('div', {class:'feed-meta'},
    el('span', {class:email ? 'feed-kind email' : 'feed-kind'}, email ? 'Email' : people.group ? 'Group chat' : 'Direct message'),
    el('time', {dateTime:message.at, title:date(message.at)}, time.toLocaleTimeString(undefined, {hour:'numeric',minute:'2-digit'})));
  const group = people.group ? el('small', {class:'feed-address'}, message.members.map(correspondenceName).join(' · ')) : null;
  const address = email ? el('small', {class:'feed-address'}, message.from + ' → ' + message.to) : null;
  const delivery = email && message.direction === 'outbound' && message.status !== 'sent'
    ? el('span', {class:'feed-delivery'}, 'Delivery · ' + label(message.status)) : null;
  const statuses = new Map();
  for(const row of message.deliveries ?? []) {
    if(!statuses.has(row.status)) statuses.set(row.status,[]);
    statuses.get(row.status).push(correspondenceName(row.recipientId));
  }
  const outcomes = [...statuses].map(([status,names]) => el('span', {class:'feed-delivery'},
    (status==='retired' ? 'Employee retired' : label(status)) + ' · ' + names.join(', ')));
  return el('article', {class:'feed-message', 'data-feed-id':message.id},
    meta, who, group, address,
    ...outcomes,
    ['cancelled','deferred'].includes(message.processingStatus)
      ? el('span',{class:'feed-delivery'},'Processing ' + message.processingStatus) : null,
    email ? el('h3', {class:'feed-subject'}, message.subject || '(No subject)') : null,
    el('p', {class:'feed-body'}, protectedMessageText(message.text)), reorgLink(message),
    mailAttachmentList(message.attachments), delivery);
}

async function communicationsPage(token) {
  const selected = routeOption('channel');
  const channel = ['chat','email'].includes(selected) ? selected : '';
  const query = routeOption('query') || '', employeeId = routeOption('employeeId') || '', threadId = routeOption('threadId') || '';
  const filters = Object.fromEntries(Object.entries({query,employeeId,threadId}).filter(([,value])=>value));
  const search = textControl('query', query, {type:'search',required:false,max:200});
  const member = optionSelect('employeeId', [['','All employees'], ...roster.map(a=>[a.id,a.name+' · '+a.role])], employeeId, false);
  const find = el('form', {class:'portal-filters','aria-label':'Search correspondence'},
    field('Search messages',search),field('Participant',member),el('button',{type:'submit'},'Search'),
    Object.keys(filters).length ? el('a',{href:channel ? routeTo('chat',{channel}) : '#chat'},'Clear filters') : null);
  find.addEventListener('submit',e=>{
    e.preventDefault();
    const params = Object.fromEntries(Object.entries({channel,query:search.value.trim(),employeeId:member.value,threadId}).filter(([,v])=>v));
    location.hash = routeTo('chat',params);
  });
  const channels = el('nav', {class:'feed-channels', 'aria-label':'Message channels'},
    [['','All messages'],['chat','Chat'],['email','Email']].map(([key,name]) => {
      const params = {...filters};
      if (key) params.channel=key;
      if (key!==channel) delete params.threadId;
      return el('a', {href:Object.keys(params).length ? routeTo('chat',params) : '#chat', 'aria-current':key === channel ? 'page' : null}, name);
    }));
  await communicationFeed(token, channel, el('div',{},channels,find,
    threadId ? el('p',{class:'sub'},'Showing one conversation. ',el('a',{href:routeTo('chat',{...(channel && {channel})})},'See all correspondence')) : null),filters);
}

async function communicationFeed(token, channel, toolbar, filters = {}) {
  const list = el('div', {class:'feed-transcript', 'aria-label':'Company messages'});
  const exchanges = el('ol', {class:'feed-exchanges'});
  const scope = el('p', {class:'feed-count'});
  const overview = el('details', {class:'feed-overview', open:matchMedia('(min-width: 931px)').matches, hidden:true},
    el('summary', {}, el('h2', {}, 'Working together')), scope, exchanges);
  const more = btn('Load older messages', load, {hidden:true});
  const emptyState = empty('');
  const feed = el('div', {class:'feed-layout'}, overview, el('div', {class:'feed-content'}, list, emptyState, more));
  const seen = new Set(), pairs = new Map();
  let after, lastDay, groupList;
  content.replaceChildren(toolbar, feed);

  function append(message) {
    const id = message.channel + '/' + message.id;
    if (seen.has(id)) return;
    seen.add(id);
    const people = communicationPeople(message);
    const pair = pairs.get(people.exchange) || {label:people.label, count:0};
    pair.count++;
    pairs.set(people.exchange, pair);
    const day = new Date(message.at).toLocaleDateString(undefined,{weekday:'short',month:'long',day:'numeric',year:'numeric'});
    if (day !== lastDay) {
      groupList = el('div', {class:'feed-day'});
      list.append(el('h2', {class:'feed-date'}, day), groupList);
      lastDay = day;
    }
    groupList.append(communicationCard(message, people));
  }
  function summarize() {
    overview.hidden = !seen.size;
    scope.textContent = 'Most active conversations across ' + seen.size + (seen.size === 1 ? ' message shown' : ' messages shown');
    const top = [...pairs.values()].sort((a,b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0,5);
    exchanges.replaceChildren(...top.map(pair => el('li', {},
      el('div', {class:'feed-pair'}, el('span', {}, pair.label), el('strong', {}, String(pair.count))),
      el('meter', {min:0,max:top[0].count,value:pair.count,'aria-label':pair.label + ' message count'}))));
  }
  async function load() {
    more.disabled = true;
    try {
      for (let i = 0; i < 4; i++) {
        const result = await api('admin.communications', {limit:24, ...filters, ...(channel && {channel}), ...(after && {after})});
        if (token !== revision) return;
        result.messages.forEach(append);
        after = result.next;
        if (result.messages.length || !after) break;
      }
      emptyState.hidden = !!seen.size;
      emptyState.textContent = after ? 'No messages in this part of the timeline.' :
        Object.keys(filters).length ? 'No messages match these filters.' : channel === 'email' ? 'No email yet in this company run.' : channel === 'chat' ? 'No chats yet in this company run.' : 'No messages yet in this company run.';
      more.hidden = !after;
      summarize();
    } finally {
      more.disabled = false;
    }
  }
  await load();
}
