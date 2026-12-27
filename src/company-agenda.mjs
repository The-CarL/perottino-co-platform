import { createHash } from 'node:crypto';
import { eventRows } from './company-events.mjs';
import { requestId as checkRequestId } from './request-id.mjs';
import { inferenceActivities } from './inference-settings.mjs';
import { directionGuard } from './reorg-direction.mjs';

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
export const agendaStates = Object.freeze(['working','waiting','standby']);
const waitFields = ['waitReason','waitOwner','waitEvidence'];
// The worker and broker validate the same declaration. Old checkpoints, simple
// replies and failure receipts can omit it without replacing the employee's plan.
export function agendaProgress(input) {
  const {state,nextAction,nextActivity,acceptanceCriteria}=input;
  const waiting=waitFields.some(key=>input[key]!=null);
  if (state==null && !waiting && nextAction==null && nextActivity==null && acceptanceCriteria==null) return {};
  if (!agendaStates.includes(state)) throw problem(400,'Invalid employee agenda state.');
  const update={state};
  if (nextActivity!=null) {
    if (!inferenceActivities.includes(nextActivity)) throw problem(400,'Invalid next activity.');
    update.nextActivity=nextActivity;
  }
  if (acceptanceCriteria!=null) update.acceptanceCriteria=list(acceptanceCriteria,16,'acceptance criteria');
  if (state!=='standby') update.nextAction=text(nextAction,500,'next action');
  else if (nextAction!=null) throw problem(400,'A standby employee cannot have a pending next action.');
  if (state==='waiting') {
    const eventOnly=input.eventDriven===true && input.nextWakeAt==null;
    if (!eventOnly && (!Number.isSafeInteger(input.nextWakeAt) || input.nextWakeAt<=0 || input.nextWakeAt>8640000000000000))
      throw problem(400,'A dependency needs a check time.');
    for (const key of waitFields) update[key]=text(input[key],500,key);
  } else if (waiting) throw problem(400,'Only waiting employees can record a dependency.');
  return update;
}

function carryPlan(row,agenda) {
  agenda.acceptanceCriteria ??= row?.acceptanceCriteria ?? [];
  if (agenda.state) return;
  // An unrelated delivery must not change a person's plans. A separate
  // manager question can also coexist with explicitly declared runnable work.
  const wait=agenda.waitingForDirection;
  const priorQuestion=row?.waitingForDirection?.messageId;
  if (wait && (wait.messageId!==priorQuestion || !row?.state)) {
    agenda.state='waiting';
    agenda.waitReason='Awaiting direction';
    agenda.waitOwner=wait.managerId;
    agenda.waitEvidence=wait.messageId;
    agenda.nextAction='Check for direction and resume the assignment.';
  } else if (row?.state && !(priorQuestion && !wait && row.waitEvidence===priorQuestion) &&
      JSON.stringify([row.focus,row.goals,row.tasks])===JSON.stringify([agenda.focus,agenda.goals,agenda.tasks])) {
    for (const key of ['state','nextAction','nextActivity',...waitFields])
      if (row[key]!=null) agenda[key]=row[key];
  } else {
    agenda.state=agenda.tasks.length || agenda.goals.length ? 'working' : 'standby';
    if (agenda.state==='working') agenda.nextAction=agenda.tasks[0] ?? agenda.goals[0];
  }
}

// Keep a small owner-only projection next to the employee's private progress
// counters. Dashboard polls need no extra history reads, even after a restart.
function preview(value) {
  const chars=Array.from(value.replace(/\s+/gu,' '));
  return chars.length>140 ? chars.slice(0,139).join('')+'…' : chars.join('');
}

// Only compare this employee's own timer decisions. Incoming correspondence
// and routine heartbeat checks are not attempts at advancing the plan.
function progressFor(row,agenda,entry,timer) {
  const state=agenda.state;
  const previous=row?.progress ?? {};
  const progress={...previous};
  if (agenda.eventDriven) {
    const ref={revision:agenda.revision,at:agenda.updatedAt};
    progress.lastDecision={...ref,preview:preview(entry.decision),deferred:Boolean(entry.deferral),
      ...(entry.deferral && {reasonCode:entry.deferral.reasonCode})};
    // Direction requests and recovery receipts carry internal references.
    // Neither one replaces the employee's most recent reported evidence.
    if (entry.evidence.length && !entry.deferral && !entry.requestedDirection)
      progress.lastEvidence={...ref,count:entry.evidence.length,preview:preview(entry.evidence[0])};
  }
  if (state!==row?.state || state==='standby') {
    delete progress.fingerprint;
    progress.repeats=0;
  }
  if (state!=='standby' && timer) {
    const fingerprint=createHash('sha256').update(JSON.stringify([
      agenda.focus,agenda.goals,agenda.tasks,agenda.nextAction,agenda.acceptanceCriteria,
      agenda.waitOwner,agenda.waitReason,agenda.waitEvidence,entry.evidence,
    ])).digest('hex');
    progress.repeats=progress.fingerprint===fingerprint ? progress.repeats+1 : 1;
    progress.fingerprint=fingerprint;
  }
  if (entry.deferral) progress.failures=(previous.failures ?? 0)+1;
  else if (timer || entry.evidence.length) progress.failures=0;
  if (state!=='standby' || entry.evidence.length) progress.missingEvidence=false;
  else if (row?.acceptanceCriteria?.length && !agenda.acceptanceCriteria.length) progress.missingEvidence=true;
  const signals=[];
  if (progress.repeats>=3) signals.push(state==='waiting' ? 'repeated_wait' : 'unchanged_work');
  if (progress.failures>=3) signals.push('repeated_failure');
  if (progress.missingEvidence) signals.push('missing_evidence');
  agenda.signals=signals;
  agenda.standbyCount=state==='standby' ? (row?.standbyCount ?? 0)+Number(timer) : 0;
  return progress;
}

function visible(agenda,person,time) {
  if (person?.desiredState==='paused') return {...agenda,state:'paused'};
  if (agenda.state==='waiting' && agenda.nextWakeAt!=null && agenda.nextWakeAt+60_000<time && !agenda.signals?.includes('overdue_check'))
    return {...agenda,signals:[...(agenda.signals ?? []),'overdue_check']};
  return agenda;
}
export function earliestWake(personalWakeAt,waitingForDirection) {
  const checkAt=waitingForDirection?.checkAt;
  if (checkAt==null) return personalWakeAt ?? null;
  return personalWakeAt==null ? checkAt : Math.min(personalWakeAt,checkAt);
}
function directionWait(value,eventDriven=false) {
  if (value === undefined || value === null) return value;
  if (!Number.isSafeInteger(value.askedAt) || value.askedAt < 0 || value.askedAt > 8640000000000000)
    throw problem(400,'Invalid direction request time.');
  const checkAt=value.checkAt ?? (eventDriven ? null : value.askedAt+120_000);
  if (checkAt!==null && (!Number.isSafeInteger(checkAt) || checkAt < 0 || checkAt > 8640000000000000))
    throw problem(400,'Invalid direction check time.');
  return {managerId:text(value.managerId,160,'manager ID'),conversationId:text(value.conversationId,160,'conversation ID'),
    messageId:text(value.messageId,160,'message ID'),askedAt:value.askedAt,checkAt};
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
  if (!row) return {employeeId,revision:0,focus:'',goals:[],tasks:[],nextWakeAt:null,updatedAt:null,
    state:'standby',acceptanceCriteria:[],standbyCount:0,signals:[]};
  const {activeTurn,activeTurnId,activeRevision,activeLease,activePost,parkedTurns,pollOrder,progress,...snapshot} = fields(row);
  if (!snapshot.state) {
    // Existing employees upgrade on their next checkpoint, with no reset.
    carryPlan(null,snapshot);
    snapshot.signals=[];
    snapshot.standbyCount=0;
  }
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
    return {agenda:visible(current(row,id),null,now()),row};
  }
  const write=(actor,row,value)=>({pk:'agenda#'+actor,sk:'current',expect:row?.version ?? null,value});
  // Commit this reservation with the inbox claim. Even if the claim response
  // and its readback are both lost, another pulse can see the lease deadline.
  function reserve(actor,row,channel,token,expiresAt,direction,expedited) {
    const next=row ? fields(row) : current(null,actor);
    const parked=next.parkedTurns?.[channel];
    if (parked) {
      next.activeTurn=parked.source;
      next.activeTurnId=parked.turnId;
      next.activeRevision=parked.revision;
      if (parked.receipt) next.activePost=parked.receipt;
      next.parkedTurns={...next.parkedTurns};
      delete next.parkedTurns[channel];
    }
    // Reserve one FIFO slot only when this claim actually skipped older work.
    // Renewals and recovered leases preserve the existing cursor.
    if (typeof expedited==='boolean')
      next.pollOrder={...next.pollOrder,oldestNext:{...next.pollOrder?.oldestNext,[channel]:expedited}};
    // Keep only a reference. A later claim of an older item must know to
    // recheck newer direction without importing the content into its prompt.
    if (direction && direction.at>(next.pollOrder?.latestDirection?.at ?? ''))
      next.pollOrder={...next.pollOrder,latestDirection:direction};
    return write(actor,row,{...next,activeLease:{token,expiresAt}});
  }
  async function releaseWrites(actor,token) {
    const row=await records.get('agenda#'+actor,'current');
    if (!row?.activeLease || row.activeLease.token!==token) return [];
    const {activeLease,...next}=fields(row);
    return [write(actor,row,next)];
  }
  // A turn ID is also the key of its private journal. Leave the journal and
  // the original delivery intact. A legacy pin without a known lease must
  // first be reclaimed before we have enough evidence to set it aside.
  async function park(actor,row,retryAt,findPost) {
    if (!row.activeTurnId || row.activeLease?.expiresAt>now()) return false;
    const {activeTurn:source,activeTurnId:turnId,activeRevision,activeLease,activePost,...next}=fields(row);
    const journal=await records.get('JOURNAL#'+actor,turnId);
    const steps=journal?.entry.steps ?? [];
    const last=steps.at(-1);
    let receipt;
    if (last && !last.result) {
      try {
        const index=(journal.entry.count ?? steps.length)-1;
        receipt=activePost?.index===index ? activePost : await findPost(actor,turnId,index,last.decision);
      } catch (error) {
        if (error.code==='MANAGER_DENIED' || [401,403].includes(error.status)) throw error;
        // Chat itself may be unavailable. Keep the unconfirmed step in the
        // original journal for reconciliation without blocking the other inbox.
      }
    }
    const parked={source,turnId,revision:activeRevision ?? row.revision,retryAt,...(receipt && {receipt})};
    // A manager can answer while the original inbox is down. Preserve the
    // actual message, even if the worker never got the post response.
    // A reclaimed post already became a wait when first parked. Re-parking
    // must not restore its former manager after a direction handoff.
    if (receipt?.managerId && receipt!==activePost && (last.agendaRevision ?? parked.revision)===row.revision &&
        next.waitingForDirection?.messageId!==receipt.messageId) {
      const eventDriven=last.decision.eventDriven===true;
      if (eventDriven) next.eventDriven=true;
      next.waitingForDirection=directionWait(eventDriven ? {...receipt,checkAt:last.decision.nextCheckAt} : receipt,eventDriven);
      next.personalWakeAt=Object.hasOwn(row,'personalWakeAt') ? row.personalWakeAt : row.nextWakeAt;
      next.nextWakeAt=earliestWake(next.personalWakeAt,next.waitingForDirection);
    }
    next.parkedTurns={...next.parkedTurns,[source.channel]:parked};
    return records.transact([write(actor,row,next),
      {pk:'JOURNAL#'+actor,sk:turnId,expect:journal?.version ?? null,checkOnly:true,value:null}]);
  }
  async function postpone(actor,row,channel,retryAt) {
    const parkedTurns={...row.parkedTurns,[channel]:{...row.parkedTurns[channel],retryAt}};
    return records.transact([write(actor,row,{...fields(row),parkedTurns})]);
  }
  // Pin the selected source before any inference or externally visible effect.
  // Replacement workers recover this private reference even if new mail arrives.
  async function begin(actor,input) {
    const source = turnSource(input.source);
    const pk = 'agenda#'+actor;
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)
      throw problem(400,'Invalid expected agenda revision.');
    const lease = source.channel === 'timer' ? null : await checkLease(actor,source,input.source.token);
    const {check,restricted,expiresAt,...reference}=lease ?? {};
    for (let attempt=0; attempt<3; attempt++) {
      const row = await records.get(pk,'current');
      const agenda = current(row,actor);
      if (agenda.revision !== input.expectedRevision) throw problem(409,'The agenda revision has changed.');
      if (row?.activeLease?.expiresAt>now() && row.activeLease.token!==input.source.token)
        throw problem(409,'Another delivery is leased.');
      if (row?.parkedTurns?.[source.channel]) throw problem(409,'Reclaim the parked delivery first.');
      if (row?.activeTurn) {
        if (JSON.stringify(row.activeTurn) !== JSON.stringify(source)) throw problem(409,'Another agenda turn is in progress.');
        if (row.activeTurnId && row.activeTurnId!==input.id) throw problem(409,'Another turn owns this delivery.');
        if (row.activeTurnId && (!lease || row.activeLease?.token===input.source.token)) return;
      }
      const events=row?.activeTurn ? [] : eventRows('turn.started',{actor,employeeId:actor,turnId:input.id,status:'started',...reference},input.id);
      const pinned = {...agenda,...(row?.progress && {progress:row.progress}),
        ...(row?.pollOrder && {pollOrder:row.pollOrder}),...(row?.parkedTurns && {parkedTurns:row.parkedTurns}),
        activeTurn:source,activeTurnId:input.id,activeRevision:row?.activeRevision ?? agenda.revision,
        ...(lease && {activeLease:{token:input.source.token,expiresAt}})};
      if (await records.transact([write(actor,row,pinned),...(check ? [check] : []),...events])) return;
    }
    throw problem(409,'The agenda changed concurrently.');
  }
  async function get(id,actor) {
    const row=await records.get('agenda#'+id,'current');
    const result=current(row,id);
    if (actor==='owner' && row) {
      // Only a pinned or parked turn can still be retried. Reading the header
      // avoids scanning the activity feed or exposing any private tool inputs.
      const pending=Object.values(row.parkedTurns ?? {});
      if (row.activeTurnId) pending.push({turnId:row.activeTurnId,source:row.activeTurn});
      const recoveries=await Promise.all(pending.map(async ({source,turnId,retryAt})=>{
        const {entry}=await records.get('JOURNAL#'+id,turnId) ?? {};
        if (entry?.failures && !entry.finished)
          return {turnId,channel:source.channel,failures:entry.failures,retryAt:Math.max(retryAt ?? 0,entry.retryAt ?? 0)};
      }));
      if (recoveries.some(Boolean)) result.recoveries=recoveries.filter(Boolean);
      if (result.eventDriven && result.state==='working' && !row.activeTurn && !result.recoveries &&
          !row.progress?.lastDecision?.deferred) {
        const wake=Object.hasOwn(result,'personalWakeAt') ? result.personalWakeAt : result.nextWakeAt;
        if (wake==null || wake+60_000<now())
          result.signals=[...(result.signals ?? []),wake==null ? 'missing_reminder' : 'overdue_check'];
      }
    }
    if (actor==='owner' && result.eventDriven) {
      if (row.progress?.lastDecision) result.lastDecision=row.progress.lastDecision;
      if (row.progress?.lastEvidence) result.lastEvidence=row.progress.lastEvidence;
    }
    return result;
  }
  async function save(actor,input) {
    if (actor === 'owner') throw problem(403,'Only the employee can write its agenda.');
    if (input.employeeId !== undefined && input.employeeId !== actor) throw problem(403,'This agenda belongs to another employee.');
    const requestId = checkRequestId(input.requestId);
    const {expectedRevision,nextWakeAt,personalWakeAt=nextWakeAt} = input;
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER-1)
      throw problem(400,'Invalid expected agenda revision.');
    if ([nextWakeAt,personalWakeAt].some(time=>time!==null && (!Number.isSafeInteger(time) || time<0 || time>8640000000000000)))
      throw problem(400,'Invalid next wake time.');
    const eventDriven=input.eventDriven===true;
    const {checkpointVersion,turnInputAt}=input;
    if (checkpointVersion!==undefined && (!Number.isSafeInteger(checkpointVersion) || checkpointVersion<0))
      throw problem(400,'Invalid workspace checkpoint version.');
    if (turnInputAt!==undefined && (typeof turnInputAt!=='string' || !Number.isFinite(Date.parse(turnInputAt)) ||
        new Date(turnInputAt).toISOString()!==turnInputAt)) throw problem(400,'Invalid turn input time.');
    const checkpoint=checkpointVersion===undefined ? {} : {checkpointVersion};
    const snapshot = {...checkpoint,...(eventDriven && {eventDriven}),...agendaProgress(input),focus:text(input.focus,2000,'focus',true), goals:list(input.goals,40,'goals'),
      tasks:list(input.tasks,80,'tasks'), nextWakeAt,...(input.personalWakeAt!==undefined && {personalWakeAt}),
      ...(input.waitingForDirection !== undefined && {waitingForDirection:directionWait(input.waitingForDirection,eventDriven)})};
    const entry = {...checkpoint,...(turnInputAt && {turnInputAt}),decision:text(input.decision,2000,'decision'), reason:text(input.reason,2000,'reason'),
      evidence:list(input.evidence ?? [],16,'evidence')};
    if (snapshot.waitingForDirection) entry.requestedDirection=true;
    if (input.deferral !== undefined) {
      const {turnId,reasonCode} = input.deferral ?? {};
      if (typeof turnId !== 'string' || !/^[a-f0-9]{64}$/.test(turnId) ||
          !['retry_limit','guidance_changed','agenda_changed'].includes(reasonCode) || input.delivery?.reply !== undefined)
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
    // The archive is already durable. Link its revision to the actual receipt
    // atomically. On a lost response, replay above wins even after a later save.
    let checkpointGuard;
    if (checkpointVersion!==undefined) {
      const pointer=await records.get('workspace-checkpoint',actor);
      if ((pointer?.revision ?? 0)!==checkpointVersion) {
        const raced=await replay();
        if (raced) return raced;
        throw problem(409,'Workspace changed before the delivery was confirmed.');
      }
      checkpointGuard={pk:'workspace-checkpoint',sk:actor,expect:pointer?.version ?? null,checkOnly:true,value:null};
    }
    const pk = 'agenda#'+actor;
    const row = await records.get(pk,'current');
    if ((row?.revision ?? 0) !== expectedRevision) {
      const raced = await replay();
      if (raced) return raced;
      throw problem(409,'The agenda revision has changed.');
    }
    if ((row?.activeLease?.expiresAt>now() && row.activeLease.token!==token) || row?.parkedTurns?.[delivery?.channel] ||
        (input.terminal && row?.activeTurnId!==input.terminal.id) ||
        (row?.activeTurn && JSON.stringify(row.activeTurn) !== JSON.stringify(turnSource(delivery ?? {channel:'timer'}))))
      throw problem(409,'Finish the active agenda turn before changing its source.');
    const revision = expectedRevision+1;
    const at = new Date(now()).toISOString();
    const agenda = {employeeId:actor,revision,...(row?.waitingForDirection!==undefined && {waitingForDirection:directionWait(row.waitingForDirection,eventDriven)}),
      ...(row?.checkpointVersion!==undefined && {checkpointVersion:row.checkpointVersion}),
      ...snapshot,personalWakeAt,updatedAt:at};
    carryPlan(row,agenda);
    // nextWakeAt remains the earliest timer for older residents and the owner
    // dashboard. Keep its two independent deadlines in the same checkpoint.
    agenda.nextWakeAt=earliestWake(personalWakeAt,agenda.waitingForDirection);
    if (agenda.state==='waiting' && !agenda.nextWakeAt && !eventDriven) throw problem(400,'A dependency needs a check time.');
    const progress=progressFor(row,agenda,entry,!delivery);
    // Advance the private cursor only when the turn and any delivery commit together.
    const pollOrder = {
      ...row?.pollOrder,
      lastInbound:delivery?.channel ?? row?.pollOrder?.lastInbound ?? null,
      lastWasTimer:row?.activeTurn?.channel === 'timer',
    };
    if (input.terminal && !terminalReceiptWrites) throw problem(400,'Terminal receipts require the company journal.');
    const terminal = input.terminal ? await terminalReceiptWrites(records,actor,requestId,input.terminal,
      {revision,nextWakeAt:agenda.nextWakeAt,finished:true,...checkpoint}) : [];
    // Only an explicit direction request needs a route check. An unrelated
    // checkpoint carries the current wait forward for the next pulse to route.
    const guard = () => directionGuard(records,employee,actor,snapshot.waitingForDirection.managerId);
    const route = snapshot.waitingForDirection && await guard();
    const changes = reference => [
      ...terminal,
      ...(checkpointGuard ? [checkpointGuard] : []),
      ...(route ? [route] : []),
      write(actor,row,{...agenda,pollOrder,progress,...(row?.parkedTurns && {parkedTurns:row.parkedTurns})}),
      {pk:'agenda-history#'+actor,sk:entryKey(revision),expect:null,value:{revision,at,...entry,...(reference && {source:reference})}},
      {pk:requests,sk:requestId,expect:null,value:{signature,agenda}},
      ...eventRows(entry.deferral ? 'turn.deferred' : 'agenda.saved', {
        actor,employeeId:actor,agendaRevision:revision,...reference,...(entry.deferral && {...entry.deferral,status:'failed'}),
      },requestId),
    ];
    if (delivery) {
      try { await finishDelivery(actor,{...delivery,...(row?.activeTurnId && {turnId:row.activeTurnId}),...(turnInputAt && {turnInputAt}),deferral:entry.deferral},changes); }
      catch (error) {
        const raced = await replay();
        if (raced) return raced;
        if (route && error.status===409) await guard();
        throw error;
      }
    } else if (await records.transact(changes())) return {agenda};
    const committed = await replay();
    if (committed) return committed;
    if (route) await guard();
    throw problem(409,'Agenda or delivery changed. Read the latest agenda before retrying.');
  }
  async function summaries(actor,input) {
    if (!Array.isArray(input.employeeIds) || input.employeeIds.length > 12 ||
        !input.employeeIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 160 && id !== 'owner'))
      throw problem(400,'Supply up to twelve employee IDs.');
    const results = await Promise.all([...new Set(input.employeeIds)].map(async id => {
      const person=await employee(id);
      if (actor!=='owner' && (!person || person.managerId!==actor || person.desiredState==='fired'))
        throw problem(403,'Only a direct manager can inspect an employee summary.');
      if (!person) return null;
      const {employeeId,revision,focus,goals,tasks,nextWakeAt,personalWakeAt,updatedAt,waitingForDirection,eventDriven,lastDecision,lastEvidence,
        state,nextAction,nextActivity,acceptanceCriteria,waitReason,waitOwner,waitEvidence,signals,recoveries} =
        visible(await get(id,actor),person,now());
      return {employeeId,revision,focus,goalCount:goals.length,taskCount:tasks.length,nextWakeAt,personalWakeAt,updatedAt,
        state,nextAction,nextActivity,acceptanceCriteria,waitReason,waitOwner,waitEvidence,signals,
        ...(recoveries && {recoveries}),
        ...(actor==='owner' && eventDriven && {eventDriven,lastDecision,lastEvidence}),
        ...(actor==='owner' && waitingForDirection && {waitingForDirection})};
    }));
    return {agendas:results.filter(Boolean)};
  }
  async function execute(actor,op,input) {
    if (op === 'agenda.save') return save(actor,input);
    if (op === 'agenda.summaries') return summaries(actor,input);
    const id = await target(actor,input.employeeId);
    if (op === 'agenda.get') return {agenda:visible(await get(id,actor),await employee(id),now())};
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
  return {begin,state,reserve,releaseWrites,park,postpone,execute};
}
