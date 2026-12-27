import { createHash } from 'node:crypto';
import { eventRows } from './company-events.mjs';

const firstReadKey = (employeeId,messageId,action='read') => createHash('sha256')
  .update(JSON.stringify(['inbox-'+action,employeeId,messageId])).digest('hex');

// Owner-only projection. Presentation says nothing about acknowledgment or action.
export async function previewTime(records,employeeId,messageId) {
  const [read,seen]=await Promise.all(['read','detect'].map(action=>records.get('event-id',firstReadKey(employeeId,messageId,action))));
  return {...(seen && {detectedAt:seen.at}),...(read && {presentedAt:read.at,previewTurnId:read.turnId})};
}

// Only suggest prior replies linked to this message by this employee. A
// provider handoff, missing link, or unavailable index cannot prove receipt.
export async function priorReplies(records,actor,messageId) {
  try {
    const page=await records.list('event-id',{prefix:'message#'+messageId+'#',limit:24});
    const matches=page.items.filter(e=>e.actor===actor && e.replyTo===messageId &&
      ['message.posted','mail.queued','mail.received'].includes(e.kind));
    return matches.slice(0,3).map(({messageId,at,kind})=>({messageId,at,kind}));
  } catch { return []; } // Telemetry must never block delivery.
}

export async function recordPresentation(records,inbox,caller,{turnId,action,messageId}) {
  if (!/^[a-f0-9]{64}$/.test(turnId??'') || !['list','read','detect'].includes(action) ||
      typeof messageId!=='string' || !messageId || messageId.length>100)
    throw Object.assign(new Error('Invalid inbox observation.'),{status:400});
  const actor=caller.id;
  const agenda=await records.get('agenda#'+actor,'current');
  if (agenda?.activeTurnId!==turnId || (agenda.activeLease && agenda.activeLease.expiresAt<=Date.now()))
    throw Object.assign(new Error('Observation outside the active turn.'),{status:409});
  const {messages}=await inbox.peek(actor,undefined,caller.managerId);
  const item=messages.find(m=>m.messageId===messageId);
  if (!item) return {recorded:false};
  const reference=item.channel==='mail' ? {threadId:item.threadId} : {conversationId:item.conversationId};
  const rows=eventRows(action==='detect'?'inbox.detected':'inbox.presented',{actor,employeeId:actor,turnId,messageId,...reference,
    status:action==='detect'?'detected':'presented',action},[turnId,messageId,action]);
  const id=rows[0].value.id;
  if (await records.get('event-id',id)) return {recorded:true};
  if (action!=='list') {
    const sk=firstReadKey(actor,messageId,action);
    if (!await records.get('event-id',sk))
      rows.push({pk:'event-id',sk,expect:null,value:{at:rows[1].value.at,turnId}});
  }
  // Do not race an expired turn or copy any inbox text into telemetry.
  const committed=await records.transact([...rows,{pk:agenda.pk,sk:agenda.sk,expect:agenda.version,checkOnly:true,value:null}]);
  return {recorded:committed || Boolean(await records.get('event-id',id))};
}
