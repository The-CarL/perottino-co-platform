import { createHash } from 'node:crypto';
import { eventRows } from './company-events.mjs';
import { requestId as checkRequestId } from './request-id.mjs';

function problem(status, message) { return Object.assign(new Error(message), {status}); }
function text(value, limit, field, empty = false) {
  if (typeof value !== 'string' || !value.isWellFormed() || value.length > limit || (!empty && !value.trim()))
    throw problem(400, 'Invalid agenda ' + field + '.');
  return value.trim();
}
function list(value, limit, field) {
  if (!Array.isArray(value) || value.length > limit) throw problem(400, 'Invalid agenda ' + field + '.');
  return value.map(item => text(item,500,field));
}
function directionWait(value) {
  if (value === undefined || value === null) return value;
  if (!Number.isSafeInteger(value.askedAt) || value.askedAt < 0 || value.askedAt > 8640000000000000)
    throw problem(400,'Invalid direction request time.');
  return {managerId:text(value.managerId,160,'manager ID'),conversationId:text(value.conversationId,160,'conversation ID'),
    messageId:text(value.messageId,160,'message ID'),askedAt:value.askedAt};
}
function entryKey(revision) {
  return String(Number.MAX_SAFE_INTEGER - revision).padStart(16,'0');
}
function fields(row) {
  const {pk,sk,version,...data} = row;
  return data;
}
export async function getAgendaEntry(records, employeeId, revision) {
  if (!Number.isSafeInteger(revision) || revision < 1 || revision >= Number.MAX_SAFE_INTEGER) return null;
  const row = await records.get('agenda-history#'+employeeId,entryKey(revision));
  return row ? fields(row) : null;
}
function current(row, employeeId) {
  if (!row) return {employeeId,revision:0,focus:'',goals:[],tasks:[],nextWakeAt:null,updatedAt:null};
  const {activeTurn,pollOrder,...snapshot} = fields(row);
  return snapshot;
}
function turnSource(input) {
  if (input?.channel === 'timer') return {channel:'timer'};
  if (input?.channel === 'chat') return {channel:'chat',conversationId:text(input.conversationId,160,'conversation ID'),
    messageId:text(input.messageId,160,'message ID')};
  if (input?.channel === 'mail') return {channel:'mail',deliveryId:text(input.deliveryId,160,'delivery ID')};
  throw problem(400,'Invalid agenda turn source.');
}
function deliveryInfo(input) {
  if (input === undefined) return undefined;
  if (!input || !['chat','mail'].includes(input.channel)) throw problem(400,'Invalid agenda delivery.');
  return {...turnSource(input),token:text(input.token,160,'lease token'),
    ...(input.reply !== undefined && {reply:text(input.reply,16000,'delivery reply')})};
}

// The employee owns the snapshot. Each successful compare-and-swap also records
// the employee's stated decision and, if applicable, consumes its incoming message.
export function createAgenda({records,employee,finishDelivery,checkLease,terminalReceiptWrites,now = Date.now}) {
  async function target(actor, requested) {
    const id = requested ?? actor;
    if (actor !== 'owner' && id !== actor) throw problem(403,'This agenda belongs to another employee.');
    if (typeof id !== 'string' || !id.length || id.length > 160 || id === 'owner') throw problem(400,'Supply an employee ID.');
    if (!await employee(id)) throw problem(404,'Employee not found.');
    return id;
  }
  async function state(id) {
    const row = await records.get('agenda#'+id,'current');
    return {agenda:current(row,id),activeTurn:row?.activeTurn,pollOrder:row?.pollOrder};
  }
  // Pin the selected source before any inference or externally visible effect.
  // Replacement workers recover this private reference even if new mail arrives.
  async function begin(actor,input) {
    const source = turnSource(input.source);
    const pk = 'agenda#'+actor;
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)
      throw problem(400,'Invalid expected agenda revision.');
    const reference = source.channel === 'timer' ? undefined : await checkLease(actor,source,input.source.token);
    for (let attempt=0; attempt<3; attempt++) {
      const row = await records.get(pk,'current');
      const agenda = current(row,actor);
      if (agenda.revision !== input.expectedRevision) throw problem(409,'The agenda revision has changed.');
      if (row?.activeTurn) {
        if (JSON.stringify(row.activeTurn) !== JSON.stringify(source)) throw problem(409,'Another agenda turn is in progress.');
        return;
      }
      const events=eventRows('turn.started',{actor,employeeId:actor,turnId:input.id,status:'started',...reference},input.id);
      const pinned = {...agenda,...(row?.pollOrder && {pollOrder:row.pollOrder}),activeTurn:source};
      if (await records.transact([{pk,sk:'current',expect:row?.version ?? null,value:pinned},...events])) return;
    }
    throw problem(409,'The agenda changed concurrently.');
  }
  async function get(id) { return (await state(id)).agenda; }
  async function save(actor,input) {
    if (actor === 'owner') throw problem(403,'Only the employee can write its agenda.');
    if (input.employeeId !== undefined && input.employeeId !== actor) throw problem(403,'This agenda belongs to another employee.');
    const requestId = checkRequestId(input.requestId);
    const {expectedRevision,nextWakeAt} = input;
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER-1)
      throw problem(400,'Invalid expected agenda revision.');
    if (nextWakeAt !== null && (!Number.isSafeInteger(nextWakeAt) || nextWakeAt < 0 || nextWakeAt > 8640000000000000))
      throw problem(400,'Invalid next wake time.');
    const snapshot = {focus:text(input.focus,2000,'focus',true), goals:list(input.goals,40,'goals'),
      tasks:list(input.tasks,80,'tasks'), nextWakeAt,
      ...(input.waitingForDirection !== undefined && {waitingForDirection:directionWait(input.waitingForDirection)})};
    const entry = {decision:text(input.decision,2000,'decision'), reason:text(input.reason,2000,'reason'),
      evidence:list(input.evidence ?? [],16,'evidence')};
    if (snapshot.waitingForDirection) entry.requestedDirection=true;
    if (input.deferral !== undefined) {
      const {turnId,reasonCode} = input.deferral ?? {};
      if (typeof turnId !== 'string' || !/^[a-f0-9]{64}$/.test(turnId) ||
          !['retry_limit','guidance_changed'].includes(reasonCode) || input.delivery?.reply !== undefined)
        throw problem(400,'Invalid deferred turn.');
      entry.deferral = {turnId,reasonCode};
    }
    // Plan and journal are independent records. A full personal plan must still allow
    // a subsequent failure receipt and a new reminder without losing existing work.
    if (Buffer.byteLength(JSON.stringify([snapshot.focus,snapshot.goals,snapshot.tasks])) > 24576 ||
        Buffer.byteLength(JSON.stringify(entry)) > 24576) throw problem(400,'Agenda checkpoint is too large.');
    const delivery = deliveryInfo(input.delivery);
    // A replacement task obtains a fresh lease for the same source message.
    const {token,...source} = delivery ?? {};
    const signature = createHash('sha256').update(JSON.stringify([expectedRevision,snapshot,entry,source])).digest('hex');
    const requests = 'agenda-requests#'+actor;
    async function replay() {
      const prior = await records.get(requests,requestId);
      if (!prior) return null;
      if (prior.signature !== signature) throw problem(409,'Agenda request ID already used.');
      return {agenda:prior.agenda};
    }
    const previous = await replay();
    if (previous) return previous;
    const pk = 'agenda#'+actor;
    const row = await records.get(pk,'current');
    if ((row?.revision ?? 0) !== expectedRevision) {
      const raced = await replay();
      if (raced) return raced;
      throw problem(409,'The agenda revision has changed.');
    }
    if (row?.activeTurn && JSON.stringify(row.activeTurn) !== JSON.stringify(turnSource(delivery ?? {channel:'timer'})))
      throw problem(409,'Finish the active agenda turn before changing its source.');
    const revision = expectedRevision+1;
    const at = new Date(now()).toISOString();
    const agenda = {employeeId:actor,revision,...(row?.waitingForDirection && {waitingForDirection:row.waitingForDirection}),...snapshot,updatedAt:at};
    // Advance the private cursor only when the turn and any delivery commit together.
    const pollOrder = {
      lastInbound:delivery?.channel ?? row?.pollOrder?.lastInbound ?? null,
      lastWasTimer:row?.activeTurn?.channel === 'timer',
    };
    if (input.terminal && !terminalReceiptWrites) throw problem(400,'Terminal receipts require the company journal.');
    const terminal = input.terminal ? await terminalReceiptWrites(records,actor,requestId,input.terminal,
      {revision,nextWakeAt,finished:true}) : [];
    const changes = reference => [
      ...terminal,
      {pk,sk:'current',expect:row?.version ?? null,value:{...agenda,pollOrder}},
      {pk:'agenda-history#'+actor,sk:entryKey(revision),expect:null,value:{revision,at,...entry,...(reference && {source:reference})}},
      {pk:requests,sk:requestId,expect:null,value:{signature,agenda}},
      ...eventRows(entry.deferral ? 'turn.deferred' : 'agenda.saved', {
        actor,employeeId:actor,...reference,...(entry.deferral && {...entry.deferral,status:'failed',agendaRevision:revision}),
      },requestId),
    ];
    if (delivery) {
      try { await finishDelivery(actor,{...delivery,deferral:entry.deferral},changes); }
      catch (error) {
        const raced = await replay();
        if (raced) return raced;
        throw error;
      }
    } else if (await records.transact(changes())) return {agenda};
    const committed = await replay();
    if (committed) return committed;
    throw problem(409,'Agenda or delivery changed. Read the latest agenda before retrying.');
  }
  async function summaries(actor,input) {
    if (actor !== 'owner') throw problem(403,'Owner access required.');
    if (!Array.isArray(input.employeeIds) || input.employeeIds.length > 12 ||
        !input.employeeIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 160 && id !== 'owner'))
      throw problem(400,'Supply up to twelve employee IDs.');
    const results = await Promise.all([...new Set(input.employeeIds)].map(async id => {
      if (!await employee(id)) return null;
      const {employeeId,revision,focus,goals,tasks,nextWakeAt,updatedAt,waitingForDirection} = await get(id);
      return {employeeId,revision,focus,goalCount:goals.length,taskCount:tasks.length,nextWakeAt,updatedAt,...(waitingForDirection && {waitingForDirection})};
    }));
    return {agendas:results.filter(Boolean)};
  }
  async function execute(actor,op,input) {
    if (op === 'agenda.save') return save(actor,input);
    if (op === 'agenda.summaries') return summaries(actor,input);
    const id = await target(actor,input.employeeId);
    if (op === 'agenda.get') return {agenda:await get(id)};
    if (op === 'agenda.entry') {
      const entry = await getAgendaEntry(records,id,input.revision);
      if (!entry) throw problem(404,'Agenda decision not found.');
      return {entry};
    }
    if (op === 'agenda.history') {
      const {limit=20,after} = input;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (after !== undefined && (typeof after !== 'string' || !/^\d{16}$/.test(after))))
        throw problem(400,'Invalid agenda history page.');
      const page = await records.list('agenda-history#'+id,{limit,after});
      return {entries:page.items.map(fields),...(page.next && {next:page.next})};
    }
    throw problem(404,'Unknown agenda operation.');
  }
  return {begin,state,execute};
}
