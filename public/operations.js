'use strict';

const agendaSignalLabels = {
  repeated_wait: 'Repeated wait',
  unchanged_work: 'No change in recent work',
  repeated_failure: 'Repeated failures',
  missing_evidence: 'Missing completion evidence',
  overdue_check: 'Overdue check',
  missing_reminder: 'Work has no reminder',
};

function agendaState(agenda,employee) {
  if (employee.desiredState==='paused' || employee.desiredState==='fired') return employee.desiredState;
  if(employee.health?.compute==='suspended')return 'suspended';
  return agenda.state || (agenda.waitingForDirection ? 'waiting' : 'unreported');
}

function needsAttention(employee,agenda) {
  const {compute,chat,mail,unresolved} = employee.health || {};
  if(employee.health?.unavailable?.length)return true;
  if(compute==='suspended')return Boolean(unresolved?.length);
  return Boolean(agenda.recoveries?.length || agenda.lastDecision?.deferred || agenda.signals?.length || unresolved?.length ||
    [compute,chat,mail].some(value=>['overdue','delayed','uncertain','stop_pending'].includes(value)));
}

function nextWakeReason(agenda) {
  if (agenda.signals?.includes('missing_reminder')) return 'No reminder scheduled';
  if (agenda.recoveries?.length) return 'Pending recovery';
  const personal=personalReminder(agenda);
  const check=agenda.waitingForDirection?.checkAt;
  if (check!=null && (personal==null || check<personal))
    return 'On reply or at the next direction check'+(personal==null ? '' : ' · Personal reminder '+date(personal));
  if (personal!=null) return 'Reminder ' + date(personal) + ' or an earlier message';
  if (agenda.waitingForDirection) return 'On reply or a new message';
  if (agenda.state==='standby') return 'Quiet until a message arrives';
  return 'On a new message';
}

function agendaReference(agenda,entry) {
  return btn([entry.preview,entry.count>1 ? ' (+'+(entry.count-1)+' more)' : '',
    el('small',{class:'sub'},' · '+date(entry.at))],
    ()=>showAgendaEntry(agenda.employeeId,entry.revision),{class:'link'});
}

function workSummary(agenda,full,employee) {
  const lines = [];
  for (const {turnId,channel,failures,retryAt} of agenda.recoveries ?? []) {
    const retry=failures>=3 ? 'Retry limit reached' : retryAt>Date.now() ? 'Retry after '+clockTime(retryAt) : 'Recovery pending';
    lines.push(['Turn interrupted',el('a',{href:routeTo('activity',{turnId})},
      ({mail:'Email',chat:'Chat',timer:'Reminder'})[channel]+' · '+failures+' of 3 attempts failed · '+retry)]);
  }
  if (agenda.eventDriven) {
    if (agenda.lastDecision?.reasonCode==='retry_limit') lines.push(['Retry limit','3 attempts failed. Review the recovery note.']);
    if (agenda.lastDecision) lines.push([agenda.lastDecision.deferred ? 'Deferred' : 'Last decision',
      agendaReference(agenda,agenda.lastDecision)]);
    if (agenda.lastEvidence) lines.push(['Employee evidence',agendaReference(agenda,agenda.lastEvidence)]);
    if (employee.desiredState==='active') lines.push(['Next wake',nextWakeReason(agenda)]);
  }
  const task = agenda.tasks?.indexOf(agenda.nextAction) ?? -1;
  if (agenda.nextAction) lines.push(['Next action',task<0 ? agenda.nextAction : 'Task '+(task+1)]);
  if (agenda.waitReason && agenda.waitEvidence!==agenda.waitingForDirection?.messageId) {
    lines.push(['Reason for wait',agenda.waitReason]);
    if (agenda.waitOwner) lines.push(['Responsible',nameOf(agenda.waitOwner)]);
    if (agenda.waitEvidence) lines.push(['Evidence',agenda.waitEvidence]);
  }
  if (!agenda.eventDriven && agenda.waitReason && agenda.nextWakeAt && agenda.nextWakeAt!==personalReminder(agenda))
    lines.push(['Recheck',date(agenda.nextWakeAt)]);
  if (agenda.nextActivity) lines.push(['Next activity',label(agenda.nextActivity)]);
  if (agenda.acceptanceCriteria?.length) lines.push(['Acceptance criteria',full
    ? el('ul',{},agenda.acceptanceCriteria.map(item=>el('li',{},item))) : agenda.acceptanceCriteria.length]);
  if (!lines.length && !agenda.signals?.length) return null;
  return el('div',{class:'work-summary'},
    agenda.signals?.length ? el('div',{class:'signal-list'},
      agenda.signals.map(code=>el('span',{class:'badge blocked'},agendaSignalLabels[code] || label(code)))) : null,
    lines.length ? facts(lines) : null);
}

// Queue snapshots are explicit reads. Refreshing activity never reads employee messages.
function unreadButton(token,employees) {
  function page(people,offset) {
    const group = people.slice(offset,offset+12);
    const results = el('div',{class:'unread-results','aria-live':'polite'});
    const refresh = btn('Check again',check);
    async function check() {
      refresh.disabled=true;
      results.replaceChildren(sectionNote('Checking inboxes…'));
      try {
        const {unread} = await api('admin.unread',{employeeIds:group.map(p=>p.id)});
        if (token!==revision || !results.isConnected) return;
        const table = el('table',{class:'unread-table','aria-label':'Unread messages'},
          el('thead',{},el('tr',{},['Employee','DMs','Groups','Email'].map(text=>el('th',{scope:'col'},text)))));
        const rows = el('tbody');
        for (const employee of group) {
          const counts = unread.find(item=>item.employeeId===employee.id);
          rows.append(el('tr',{},el('th',{scope:'row'},employeeAgendaLink(employee)),
            ['dm','group','mail'].map(channel=>el('td',{},
              !counts || counts.unavailable?.includes(channel) ? 'Unknown' :
                counts.more && counts[channel]===10 ? '10+' : counts[channel]))));
        }
        table.append(rows);
        results.replaceChildren(sectionNote('Checked at ' + clockTime(Date.now()) +
          '. Counts exclude messages already being handled.'),table);
        if (unread.some(row=>row.more)) results.append(sectionNote('Some queues have more messages. Counts show up to 10 per channel.'));
      } catch (error) {
        results.replaceChildren(el('p',{class:'error'},error.message));
      } finally { refresh.disabled=false; }
    }
    showDialog('Unread messages', results, el('div',{class:'form-actions'},
      offset ? btn('Previous employees',()=>page(people,offset-12)) : null,
      offset+12<people.length ? btn('Next employees',()=>page(people,offset+12)) : null, refresh));
    return check();
  }
  return btn('Check unread',()=>{
    const people = employees().filter(employee=>employee.desiredState!=='fired');
    if (!people.length) return showDialog('Unread messages',empty('No employees in this view.'));
    return page(people,0);
  });
}

function timelineLink(employeeId) {
  return el('a',{class:'button',href:routeTo('dashboard',{tab:'timeline',...(employeeId && {employeeId})})},'Turn timeline');
}

function clockTime(value) {
  return new Date(value).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit',second:'2-digit'});
}

// A turn can contain actions targeting someone else. Attribute it to the initiating
// employee. Never infer continued work or a successful outcome between observations.
function observedTurns(events,employeeId) {
  const byId = new Map();
  for (const event of events) {
    if (!event.turnId || !Number.isFinite(Date.parse(event.at))) continue;
    if (!byId.has(event.turnId)) byId.set(event.turnId,[]);
    byId.get(event.turnId).push(event);
  }
  const turns = [];
  for (const [id,items] of byId) {
    const start = items.find(event=>event.kind==='turn.started');
    const actor = start?.actor || items.find(event=>person(event.actor))?.actor || items[0].actor || items[0].employeeId;
    if (employeeId && employeeId!==actor) continue;
    const first = Date.parse(items.at(-1).at);
    const last = Date.parse(items[0].at);
    const interrupted=items.find(event=>['turn.interrupted','model.failed'].includes(event.kind));
    const saved=items.find(event=>event.kind==='agenda.saved');
    const failures = items.some(event=>event.denialCount || event.kind!=='model.failed' && ['failed','denied','unknown','rejected'].includes(event.status) ||
      ['aws.denied','turn.deferred'].includes(event.kind));
    const result = items.some(event=>event.kind==='turn.deferred') ? 'Deferred'
      : interrupted && (!saved || saved.at<interrupted.at) ? 'Interrupted'
      : failures ? 'Check actions' : interrupted ? 'Recovered' : saved ? 'Agenda saved' : 'Observed';
    turns.push({id,items,actor,first,last,result,failures:failures || result==='Interrupted'});
  }
  return turns;
}

function turnChart(turns) {
  const first = Math.min(...turns.map(turn=>turn.first));
  const last = Math.max(...turns.map(turn=>turn.last));
  const position = time=>2+96*(time-first)/Math.max(1,last-first);
  const title = time=>new Date(time).toLocaleDateString(undefined,{month:'short',day:'numeric'})+' · '+clockTime(time);
  const rows = el('div',{class:'turn-rows',role:'group','aria-label':'Select a turn'});
  const detail = el('section',{class:'turn-detail','aria-live':'polite'});
  function select(turn,button) {
    rows.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed','false');
    button.setAttribute('aria-pressed','true');
    const latest = turn.items[0];
    const action = turn.items.find(event=>event.action || event.commandName);
    const trigger = turn.items.find(event=>event.kind==='turn.started');
    const cause = trigger?.conversationId ? 'Chat' : trigger?.threadId ? 'Email' : undefined;
    detail.replaceChildren(
      el('div',{class:'turn-title'},el('h3',{},summaryName(turn.actor)),
        el('a',{href:routeTo('activity',{turnId:turn.id})},'View turn')),
      facts([['First observation',title(turn.first)],['Last observation',title(turn.last)],
        ['Source',cause],['Latest event',label(latest.kind)],['Latest action',action?.action || action?.commandName],
        ['Result',turn.result],['Recorded events',turn.items.length]]),
      eventList(turn.items.slice(0,5),false,true));
  }
  for (const turn of turns) {
    const chart = document.createElementNS('http://www.w3.org/2000/svg','svg');
    chart.setAttribute('aria-hidden','true');
    chart.setAttribute('width','100%');
    chart.setAttribute('height','20');
    const line = document.createElementNS(chart.namespaceURI,'line');
    line.setAttribute('x1',position(turn.first)+'%');
    line.setAttribute('x2',position(turn.last)+'%');
    line.setAttribute('y1',10);
    line.setAttribute('y2',10);
    chart.append(line);
    for (const event of turn.items) {
      const point = document.createElementNS(chart.namespaceURI,'circle');
      point.setAttribute('cx',position(Date.parse(event.at))+'%');
      point.setAttribute('cy',10);
      point.setAttribute('r',3);
      chart.append(point);
    }
    const row = btn([el('span',{},el('strong',{},summaryName(turn.actor)),el('small',{},clockTime(turn.last))),
      chart,el('small',{},turn.result)],()=>select(turn,row),
      {class:'turn-row'+(turn.failures?' flagged':''),'aria-pressed':'false'});
    rows.append(row);
    if (turn===turns[0]) select(turn,row);
  }
  return el('div',{class:'turn-grid'},
    el('div',{class:'turn-chart'},el('div',{class:'turn-scale'},el('span',{},title(first)),el('span',{},title(last))),rows),
    detail);
}

async function turnTimeline(token) {
  byId('page-title').textContent = 'Turn timeline';
  window.scrollTo(0,0);
  document.title = 'Turn timeline · Perottino & Co.';
  actions.append(link('dashboard','Employee agendas'));
  const employeeId = routeOption('employeeId') || '';
  const employee = optionSelect('employee',[['','All employees'],...roster.map(p=>[p.id,p.name+' · '+p.role])],employeeId,false);
  const duration = optionSelect('duration',[['1','Last hour'],['6','Last 6 hours'],['24','Last day'],['all','Current run']],routeOption('duration') || 'all');
  const filter = () => { location.hash = routeTo('dashboard',{tab:'timeline',employeeId:employee.value,duration:duration.value}); };
  employee.onchange = filter;
  duration.onchange = filter;
  const board = el('div');
  const summary = el('p',{class:'section-note'});
  const more = btn('Earlier events',load,{hidden:true});
  const events = [];
  const since = duration.value==='all' ? undefined : new Date(Date.now()-Number(duration.value)*3600000).toISOString();
  let after;
  async function load() {
    more.disabled=true;
    try {
      const page = await api('activity.timeline',{limit:100,employeeId:employeeId || undefined,since,after});
      if (token!==revision) return;
      events.push(...page.events);
      after=page.next;
      more.hidden=!after;
      const turns = observedTurns(events,employeeId);
      summary.textContent = turns.length+' '+(turns.length===1?'turn':'turns')+' across '+events.length+' loaded events.'+
        (after ? ' Earlier events may extend these turns.' : '');
      board.replaceChildren(turns.length ? turnChart(turns) : empty('No employee turns in the loaded events.'));
    } finally { more.disabled=false; }
  }
  content.replaceChildren(
    el('div',{class:'resource-toolbar'},field('Employee',employee),field('Time range',duration)),
    panel('Employee turns',el('div',{class:'panel-pad'},
      sectionNote('Select a turn for details. Dots show recorded events. Lines connect events from the same turn and can include idle time.'),
      summary,board,el('div',{class:'form-actions'},more))));
  await load();
}
