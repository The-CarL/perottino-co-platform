import { previewTime } from './inbox-observation.mjs';
import { directionsFirst } from './resident-inbox.mjs';
import { deliveryBudget } from './foundation-records.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { commitClaim } from './inbox-health.mjs';
import { eventRows } from './company-events.mjs';
import { inCompanyRun } from './company-run.mjs';
import { directionGuard } from './reorg-direction.mjs';
import { traceCarrier } from './telemetry.mjs';

const owner = 'owner';
const catalog = 'CONVERSATIONS';
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const dmId = members => 'c-' + hash('dm', members).slice(0, 40);
const indexKey = id => 'C#' + id;
const messageIndex = id => 'ID#' + id;
const bucket = id => 'PARTICIPANT#' + hash(id).slice(0, 1);
const stream = id => 'CONVERSATION#' + id;
const inbox = actor => 'INBOX#' + actor;
const sequence = n => 'S#' + String(n).padStart(16, '0');
const queued = msg => 'P#' + msg.createdAt + '#' + msg.conversationId + '#' + sequence(msg.seq);
const deliveryKey = id => 'DELIVERY#' + id;
const queue = id => 'QUEUE#' + hash(id).slice(0, 1);
const insert = (pk, sk, value) => ({ pk, sk, expect: null, value });
const update = (row, value) => ({ pk: row.pk, sk: row.sk, expect: row.version, value });
const strip = ({ pk, sk, version, ...data }) => data;
const publicConversation = ({ id, type, title, members, createdBy, createdAt }) => ({ id, type, title, members, createdBy, createdAt });

function error(status, message) { return Object.assign(new Error(message), { status }); }
function string(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw error(400, 'Invalid ' + label + '.');
  return value.trim();
}
function participant(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw error(400, 'Invalid participant ID.');
  return value;
}
function reference(value, prefix) {
  if (typeof value !== 'string' || !new RegExp('^' + prefix + '-[a-f0-9]{40}$').test(value)) throw error(400, 'Invalid record ID.');
  return value;
}
export function mentionedHandles(text) {
  // Match standalone handles, not email addresses, URLs or scoped packages.
  const tokens = text.matchAll(/(?:^|[\s,;([{"'“‘])@([a-z][a-z0-9_-]*)(?=$|[\s,!?;:)}\]"'’”]|\.(?![\w-]))/gi);
  return new Set(Array.from(tokens, m=>m[1].toLowerCase()));
}
function participants(value, label) {
  if (!Array.isArray(value) || value.length > 101) throw error(400, 'Invalid ' + label + '.');
  return [...new Set(value.map(participant))].sort();
}
function pageSize(value) {
  if (value === undefined) return 50;
  if (!Number.isInteger(value) || value < 1 || value > 100) throw error(400, 'Invalid page size.');
  return value;
}
function cursor(value, pattern) {
  if (value !== undefined && (typeof value !== 'string' || !pattern.test(value))) throw error(400, 'Invalid cursor.');
  return value;
}

// Keep the initial message and the new conversation in one transaction. Each
// index key may appear only once, including when both members share a bucket.
function conversationWrites(row, first) {
  const { id, members, createdBy:actor } = row;
  const indexes = [...new Set(members.map(bucket))].map(pk => insert(pk, indexKey(id),
    first && members.includes(owner) && pk === bucket(owner)
      ? { ...row, lastMessageAt:first.createdAt, lastSenderId:actor, lastSeq:first.seq } : row));
  return [insert(catalog, indexKey(id), { ...row, lastSeq:first?.seq ?? 0,
    ...(first && {lastAt:Date.parse(first.createdAt)}) }), ...indexes,
    ...eventRows('conversation.created', { actor, conversationId: id }, 'conversation-' + id)];
}

// Only the internal notice writers set automation. Old rows and copied text
// have no provenance marker. Keep reorgId for existing clients.
function noticeMetadata({automation,reorgId}) {
  return {...(automation && {automation}), ...(reorgId && {reorgId})};
}

function messageWrites(conv, msg, explicitTargets) {
  const { id, seq, senderId:actor, responders } = msg;
  const pk = stream(conv.id);
  const traceparent = traceCarrier()?.traceparent;
  const recipients = new Map();
  for (const id of responders) {
    const pk = queue(id);
    if (!recipients.has(pk)) recipients.set(pk, []);
    recipients.get(pk).push(id);
  }
  // Preserve the caller's original group selection for idempotent retries.
  // Replaying a post must never resolve a handle against a changed directory.
  const index = explicitTargets ? {seq,explicitTargets} : {seq};
  return [insert(pk, sequence(seq), msg), insert(pk, messageIndex(id), index),
    ...Array.from(recipients, ([pk, pendingFor]) => insert(pk, queued(msg), {
      conversationId: conv.id, messageId: id, pendingFor, channel:conv.type, senderId:actor, at:msg.createdAt,
      ...noticeMetadata(msg),
      ...(conv.runId && {runId:conv.runId}), ...(traceparent && {traceparent}),
    })), ...eventRows('message.posted', {actor, conversationId:conv.id, messageId:id, replyTo:msg.replyTo, proposalId:msg.reorgId}, 'post-' + id)];
}

async function buildMessage(records, conv, fields, timestamp, explicitTargets) {
  const seq = conv.lastSeq + 1;
  const at = Math.max(timestamp, conv.lastAt ?? 0);
  const msg = { ...fields, conversationId:conv.id, seq, createdAt:new Date(at).toISOString() };
  const changes = [update(conv, { ...strip(conv), lastSeq:seq, lastAt:at }), ...messageWrites(conv,msg,explicitTargets)];
  // Owner inbox refresh can order by new activity, independently of DM ID.
  if (conv.members.includes(owner)) {
    const index = await records.get(bucket(owner),indexKey(conv.id));
    if (index) changes.push(update(index,{...strip(index),lastMessageAt:msg.createdAt,lastSenderId:msg.senderId,lastSeq:seq}));
  }
  return { msg, changes };
}

// Changes to shared records can include chat delivery in the same guarded
// transaction. On contention the caller rebuilds against the current DM sequence.
export function reorgMessageWrites(records, {proposalId,event,...args}) {
  return noticeWrites(records,{...args,automation:{source:'reorg',event,proposalId}});
}
export function boardMessageWrites(records, {actor, recipient, requestId, runId, taskId, event, text, at}) {
  return noticeWrites(records,{automation:{source:'board',event,taskId},actor,recipients:[recipient],requestId,runId,text,at});
}
async function noticeWrites(records, {
  automation,
  actor, recipients, requestId, runId, text, informational = false, groupTitle, at,
}) {
  const {source,taskId}=automation;
  const referenceId=taskId ?? automation.proposalId;
  const group = groupTitle !== undefined;
  const peers = participants(recipients, 'notification recipients');
  if (peers.includes(participant(actor)) || peers.length > 100 || !peers.length || (!group && peers.length !== 1))
    throw error(400, 'Invalid notification recipients.');
  const members = [actor,...peers].sort();
  const conversationId = group ? 'c-' + hash('reorg',runId,referenceId).slice(0,40) : dmId(members);
  const messageId = 'm-' + hash(source,referenceId,conversationId,actor,requestId).slice(0,40);
  const fields = {id:messageId, senderId:actor, text:string(text,16_000,'message'), automation,
    ...(source==='reorg' && {reorgId:referenceId}),
    responders:group || peers[0]===owner ? [] : peers, ...((group || informational) && {informational:true})};
  const prior = !group && await records.get(catalog,indexKey(conversationId));
  if (prior) {
    if (prior.runId != null && prior.runId !== runId) throw error(409,'DM belongs to another company run.');
    const {changes,msg} = await buildMessage(records,prior,fields,Date.parse(at));
    return {changes,conversationId,messageId,createdAt:msg.createdAt};
  }
  const conv = {id:conversationId, type:group ? 'group' : 'dm', members,
    title:group ? string(groupTitle,160,'group title') : '', createdBy:actor, createdAt:at, runId};
  const msg = {...fields, conversationId, seq:1, createdAt:at};
  return {changes:[...conversationWrites(conv,msg), ...messageWrites(conv,msg)], conversationId, messageId, createdAt:msg.createdAt};
}

// Only the hiring transaction knows the new ID. Insert the delivery before
// the factory can start the employee, using the authenticated hiring actor.
export function firstAssignmentWrites(actor, employeeId, runId, requestId, text) {
  const members = participants([actor, employeeId], 'DM participants');
  if (members.length !== 2 || employeeId === owner) throw error(400, 'Invalid assignment recipient.');
  const id = dmId(members);
  const createdAt = new Date().toISOString();
  const conv = {id, type:'dm', members, title:'', createdBy:actor, createdAt, runId};
  const msg = {id:'m-' + hash('hire', id, actor, requestId).slice(0,40), conversationId:id,
    senderId:actor, seq:1, text, responders:[employeeId], createdAt};
  return [...conversationWrites(conv,msg), ...messageWrites(conv,msg)];
}

async function retry(action) {
  for (let i = 0; i < 12; i++) {
    const result = await action();
    if (result !== undefined) return result;
    await new Promise(resolve => setTimeout(resolve, Math.random() * Math.min(16, 2 ** i)));
  }
  throw error(409, 'The conversation changed concurrently. Retry this operation.');
}

// Read before checking a responder's employment. A dismissal that finishes
// scanning the queue before this post commits forces a fresh employment check.
async function retirementGuard(records) {
  const pk='chat-retirement',sk='epoch';
  const row=await records.get(pk,sk);
  return {pk,sk,expect:row?.version ?? null,checkOnly:true,value:null};
}

// Retirement changes live scheduling only. Keep the transcript and one durable
// outcome per recipient. Co-located live responders keep their original order.
export async function retireChatDeliveries(records, employeeIds, {after,deadline}={}) {
  const budget = deliveryBudget({deadline});
  if (!after && employeeIds.length) await retry(async()=>{
    const {pk,sk,expect}=await retirementGuard(records);
    if (await records.transact([{pk,sk,expect,value:{}}])) return true;
  });
  const retired = new Set(employeeIds);
  const buckets = [...new Set(employeeIds.map(queue))].sort();
  let remaining = 40;
  for (const pk of buckets) {
    if (after && pk < after.pk) continue;
    const start = pk === after?.pk ? after.sk : undefined;
    if (!budget.available()) return {next:{pk,...(start && {sk:start})}};
    const page = await records.list(pk,{prefix:'P#',after:start,limit:25,budget});
    const result = await retry(async () => {
      let left = remaining, cursor = start, partial = false;
      const changes = [];
      for (const initial of page.items) {
        if (Date.now() >= budget.deadline) {partial=true;break;}
        if (!initial.pendingFor.some(id=>retired.has(id))) {cursor=initial.sk;continue;}
        const pending = await records.get(pk,initial.sk);
        if (!pending) {cursor=initial.sk;continue;}
        const ids = pending.pendingFor.filter(id=>retired.has(id));
        const selected = ids.slice(0,left);
        if (selected.length) {
          const pendingFor = pending.pendingFor.filter(id=>!selected.includes(id));
          changes.push(update(pending,pendingFor.length ? {...strip(pending),pendingFor} : null));
          const rows = await Promise.all(selected.map(id=>records.get(inbox(id),deliveryKey(pending.messageId))));
          for(const [i,row] of rows.entries()) {
            if (row && !['working','queued'].includes(row.status)) continue;
            const recipientId=selected[i];
            const outcome = {recipientId,conversationId:pending.conversationId,messageId:pending.messageId,
              attempts:row?.attempts ?? 0,status:'retired',finishedAt:new Date().toISOString(),
              ...(row?.claimedAt && {claimedAt:row.claimedAt})};
            changes.push(row ? update(row,outcome) : insert(inbox(recipientId),deliveryKey(pending.messageId),outcome));
          }
          left-=selected.length;
        }
        if (selected.length<ids.length) {partial=true;break;}
        cursor=initial.sk;
      }
      if (changes.length && !await records.transact(changes)) return;
      // A physical page can end in tombstones, or contain no deliveries.
      // Only publish its continuation after every selected write has committed.
      return {left,partial,cursor:partial ? cursor : page.next};
    });
    remaining=result.left;
    if (result.partial || result.cursor)
      return {next:{pk,...(result.cursor && {sk:result.cursor})}};
    if (!remaining) {
      const next = buckets[buckets.indexOf(pk)+1];
      return next ? {next:{pk:next}} : {};
    }
  }
  return {};
}

export function createConversations({ records, employee, getRun, now = Date.now }) {
  async function available(id) {
    if (id === owner) return {id,handle:owner};
    const person = await employee(id);
    if (!person || person.desiredState === 'fired') throw error(404, 'Participant unavailable.');
    return person;
  }
  async function actorAllowed(actor) {
    participant(actor);
    if (actor === owner) return;
    const person = await employee(actor);
    if (!person || person.desiredState !== 'active') throw error(403, 'Employee is inactive.');
  }
  async function conversation(actor, id, admin = false) {
    reference(id, 'c');
    const row = await records.get(catalog, indexKey(id));
    if (!row || (!admin && (!row.members.includes(actor) || (getRun && !inCompanyRun(await getRun(),row.createdAt,row.runId))))) throw error(404, 'Conversation not found.');
    return row;
  }
  async function message(conv, id) {
    reference(id, 'm');
    const index = await records.get(stream(conv.id), messageIndex(id));
    if (!index) throw error(404, 'Message not found.');
    const row = await records.get(stream(conv.id), sequence(index.seq));
    if (!row || row.id !== id) throw error(404, 'Message not found.');
    return strip(row);
  }
  async function auditRead(actor, kind, ids) {
    const id = randomUUID();
    if (!await records.transact(eventRows(kind, { actor, ...ids }, id))) throw error(503, 'Could not record administrative access.');
  }
  async function create(actor, input, type) {
    const group = type === 'group';
    const members = group ? [...new Set([actor, ...participants(input.members, 'group members')])].sort()
      : participants([actor, participant(input.peerId)], 'DM participants');
    if (members.length > 101) throw error(400, 'Group exceeds the company participant limit.');
    if (members.length < 2) throw error(400, 'A conversation needs another participant.');
    const title = group ? string(input.title, 160, 'group title') : '';
    const id = group ? 'c-' + hash('group', actor, string(input.requestId, 160, 'request ID')).slice(0, 40) : dmId(members);
    const run = getRun && await getRun();
    if (getRun && !run) throw error(409,'A company run is required to start a conversation.');
    return retry(async () => {
      const prior = await records.get(catalog, indexKey(id));
      if (prior) {
        if (getRun && !inCompanyRun(run,prior.createdAt,prior.runId)) throw error(404,'Conversation not found in this company run.');
        if (prior.title !== title || JSON.stringify(prior.members) !== JSON.stringify(members)) throw error(409, 'Request ID already used.');
        return { conversation: publicConversation(prior) };
      }
      const people = await Promise.all(members.map(available));
      // group.create posts its first message separately. A misspelled handle
      // should not leave an empty group each time the sender corrects it.
      if (group && input.initialText!==undefined)
        await groupTargets({members},actor,string(input.initialText,16_000,'message'),[],people);
      const row = { id, type, members, title, createdBy: actor, createdAt: new Date(now()).toISOString(), ...(run && {runId:run.id}) };
      if (await records.transact(conversationWrites(row))) return { conversation: publicConversation(row) };
    });
  }
  async function listConversations(actor, input, admin) {
    let after = cursor(input.after, /^C#c-[a-f0-9]{40}$/);
    const limit = pageSize(input.limit), conversations = [];
    const run = getRun && await getRun();
    const current = row => !getRun || inCompanyRun(run,row.createdAt,row.runId);
    if (admin) {
      const member = input.employeeId === undefined ? null : participant(input.employeeId);
      if (input.employeeOnly !== undefined && typeof input.employeeOnly !== 'boolean') throw error(400, 'Invalid employee chat filter.');
      await auditRead(actor, 'admin.conversations.read', member ? {employeeId:member} : {});
      const page = await records.list(member ? bucket(member) : catalog, {prefix:'C#',after,limit});
      const matching = page.items.filter(row => current(row) && (!member || row.members.includes(member)) &&
        (!input.employeeOnly || !row.members.includes(owner)));
      return {conversations:matching.map(publicConversation), ...(page.next && {next:page.next})};
    }
    if (input.employeeId !== undefined || input.employeeOnly !== undefined) throw error(403, 'Employee filters require the owner inspector.');
    for (;;) {
      const page = await records.list(bucket(actor), { prefix: 'C#', after, limit: Math.min(100, limit + 1) });
      for (const row of page.items) {
        if (!row.members.includes(actor) || !current(row)) continue;
        if (conversations.length === limit) return { conversations, next: indexKey(conversations.at(-1).id) };
        conversations.push({...publicConversation(row), ...(actor===owner && row.lastMessageAt && {
          lastMessageAt:row.lastMessageAt,lastSeq:row.lastSeq,lastSenderId:row.lastSenderId,
        })});
      }
      if (!page.next) return { conversations };
      after = page.next;
    }
  }
  async function listMessages(actor, input, admin) {
    const conv = await conversation(actor, input.conversationId, admin), limit = pageSize(input.limit);
    const after = cursor(input.after, /^S#\d{16}$/);
    if (input.latest !== undefined && typeof input.latest !== 'boolean') throw error(400, 'Invalid latest flag.');
    const before = input.beforeSeq;
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1 || before > conv.lastSeq + 1)) {
      throw error(400, 'Invalid message sequence boundary.');
    }
    if ([Boolean(input.latest), Boolean(after), before !== undefined].filter(Boolean).length > 1) {
      throw error(400, 'Choose a single pagination direction.');
    }
    if (admin) await auditRead(actor, 'admin.messages.read', { conversationId: conv.id });
    const last = before !== undefined ? before - 1 : input.latest ? conv.lastSeq : null;
    if (last === 0) return { messages: [] };
    const page = await records.list(stream(conv.id), { prefix: 'S#', limit: last === null ? limit : Math.min(limit, last),
      after: last === null ? after : sequence(Math.max(0, last - limit)) });
    const messages = page.items.map(strip);
    return { messages, ...(last === null && page.next && { next: page.next }),
      ...(messages[0]?.seq > 1 && { previousBeforeSeq: messages[0].seq }) };
  }
  async function messageReceipts(actor, input) {
    const { conversationId, peerId, messageId, beforeSeq, expectedText } = input;
    if ((conversationId === undefined) === (peerId === undefined)) throw error(400, 'Choose a conversation or DM peer.');
    if (messageId !== undefined && beforeSeq !== undefined) throw error(400, 'Choose a message or a page.');
    const id = peerId === undefined ? conversationId : dmId(participants([actor, participant(peerId)], 'DM participants'));
    const expected = expectedText === undefined ? undefined : string(expectedText, 16_000, 'expected text');
    const page = messageId === undefined
      ? await listMessages(actor, { conversationId:id, limit:12, ...(beforeSeq === undefined ? { latest:true } : { beforeSeq }) }, false)
      : { messages:[await message(await conversation(actor,id),messageId)] };
    // A post receipt records when the broker persisted the message.
    const receipts = await Promise.all(page.messages.map(async row => ({
      messageId:row.id, senderId:row.senderId, postedAt:row.createdAt,
      ...(row.automation && {automation:row.automation}),
      ...(row.informational && {informational:true}),
      ...(expected !== undefined && { textMatches:row.text === expected }),
      ...(row.senderId===actor && row.responders.length && {deliveries:await deliveryOutcomes(row)}),
    })));
    return { conversationId:id, receipts, ...(page.previousBeforeSeq && { previousBeforeSeq:page.previousBeforeSeq }) };
  }
  async function groupTargets(conv, actor, text, explicit, people) {
    const handles = mentionedHandles(text);
    if (!handles.size) return explicit;
    const members = people ?? await Promise.all(conv.members.map(id=>id===owner ? {id,handle:owner} : employee(id)));
    const targets = new Set(explicit);
    for (const handle of handles) {
      const matches = members.filter(person=>person?.handle?.toLowerCase()===handle);
      if (matches.length!==1 || matches[0].desiredState==='fired')
        throw Object.assign(error(400,'Message not sent. Check @'+handle.slice(0,48)+' against this group’s member handles.'),
          {code:'GROUP_MENTION_UNRESOLVED'});
      const {id}=matches[0];
      if (id!==owner && id!==actor) targets.add(id);
    }
    return [...targets].sort();
  }
  async function post(actor, input) {
    const text = string(input.text, 16_000, 'message'), requestId = string(input.requestId, 160, 'request ID');
    if ('senderId' in input || 'author' in input) throw error(400, 'Message sender is assigned by the service.');
    if ('automation' in input) throw error(400, 'Only the service can mark automated notices.');
    if ('reorgId' in input) throw error(400, 'Reorg references are assigned by the service.');
    const {informational = false} = input;
    if (typeof informational !== 'boolean') throw error(400, 'Invalid informational flag.');
    return retry(async () => {
      const conv = await conversation(actor, input.conversationId);
      let managerGuard;
      if (input.expectedManagerId !== undefined) {
        if (conv.type !== 'dm' || conv.members.find(id => id !== actor) !== participant(input.expectedManagerId))
          throw error(400, 'A direction request must be a DM to the expected manager.');
        managerGuard = await directionGuard(records,employee,actor,input.expectedManagerId);
      }
      const replyTo = input.replyTo === undefined ? undefined : reference(input.replyTo, 'm');
      const explicit = input.responders === undefined ? [] : participants(input.responders, 'responders');
      if (explicit.some(id => id === actor || id === owner || !conv.members.includes(id))) throw error(400, 'Invalid responder.');
      const id = 'm-' + hash('post', conv.id, actor, requestId).slice(0, 40);
      const existing = await records.get(stream(conv.id), messageIndex(id));
      if (existing) {
        const prior = await message(conv, id);
        // DMs have one peer, even if older clients asked for a quiet post.
        // Never retroactively queue old messages or change their receipts.
        if (prior.text !== text || prior.replyTo !== replyTo || Boolean(prior.informational) !== informational ||
            (conv.type==='group' && JSON.stringify(existing.explicitTargets ?? prior.responders) !== JSON.stringify(explicit))) {
          throw error(409, 'Request ID already used for a different message.');
        }
        return { message: prior };
      }
      // "responders" is the persisted delivery list. A recipient is always
      // free to finish silently, regardless of how the sender phrased a DM.
      const responders = conv.type==='dm' ? conv.members.filter(id=>id!==actor && id!==owner)
        : await groupTargets(conv,actor,text,explicit);
      const guard = responders.length && await retirementGuard(records);
      await Promise.all(responders.map(available));
      if (replyTo) await message(conv, replyTo);
      const { msg, changes } = await buildMessage(records,conv,{id,senderId:actor,text,responders,
        ...(replyTo && {replyTo}), ...(informational && {informational:true})},now(),
        conv.type==='group' && responders.length!==explicit.length ? explicit : undefined);
      if (managerGuard) changes.push(managerGuard);
      if (guard) changes.push(guard);
      if (await records.transact(changes)) return { message: msg };
    });
  }
  async function deliverable(actor, input) {
    if (actor === owner) throw error(403, 'Employee delivery requires a bound employee.');
    const conv = await conversation(actor, input.conversationId);
    const msg = await message(conv, input.messageId);
    if (!msg.responders.includes(actor)) throw error(404, 'Delivery not found.');
    return { conv, msg };
  }
  function activeLease(row, token) {
    if (!row || row.status !== 'working' || row.token !== token || row.expiresAt <= now()) throw error(409, 'Delivery lease lost.');
  }
  function endRows(schedule, row, status, extra = {}) {
    const pendingFor = schedule.pendingFor.filter(id => id !== row.recipientId);
    return [update(schedule, pendingFor.length ? { ...strip(schedule), pendingFor } : null), update(row, {
      conversationId: row.conversationId, messageId: row.messageId, recipientId: row.recipientId,
      status, attempts: row.attempts, ...(row.claimedAt && {claimedAt:row.claimedAt}),
      finishedAt:new Date(now()).toISOString(), ...extra,
    })];
  }
  // A group post is pending only for its named responders. The delivery index
  // already enforces this, even for coworkers sharing a queue shard. Filtering
  // after the personal read leaves the cursor before the first unhandled item.
  async function notice(actor,schedule) {
    const {conversationId,messageId}=schedule;
    let {channel,senderId,at}=schedule;
    let metadata=schedule;
    if (!channel) { // Previously enqueued items have no summary on the index.
      const {conv,msg}=await deliverable(actor,schedule);
      channel=conv.type;
      senderId=msg.senderId;
      at=msg.createdAt;
      metadata=msg;
    }
    return {channel,conversationId,threadId:conversationId,messageId,senderId,at,urgent:senderId===owner,
      ...noticeMetadata(metadata)};
  }
  async function nextSchedule(actor,channels,budget,{prioritizeDirection,managerId}) {
    const selected=channels?.filter(channel=>channel!=='mail');
    const one=selected?.length===1;
    const {items}=await records.list(queue(actor),{prefix:'P#',recipient:actor,
      limit:one || prioritizeDirection ? 400 : 1,budget});
    for (const row of prioritizeDirection ? directionsFirst(items,managerId) : items) {
      if (!one || (row.channel ?? (await notice(actor,row)).channel)===selected[0]) return {row,expedited:row!==items[0]};
    }
  }
  async function peek(actor,channels,limit,managerId) {
    const page=await records.list(queue(actor),{prefix:'P#',recipient:actor,limit:400,budget:deliveryBudget()});
    const run=page.items.length && getRun ? await getRun() : null;
    const candidates=[], seen={dm:0,group:0};
    let more=Boolean(page.next);
    for (const row of directionsFirst(page.items,managerId)) {
      if (!row.pendingFor.includes(actor) || (row.channel && !channels.includes(row.channel))) continue;
      if (row.channel && getRun && !inCompanyRun(run,row.at,row.runId)) continue;
      const item=await notice(actor,row);
      if (!channels.includes(item.channel)) continue;
      if (++seen[item.channel]>limit+1) { more=true; continue; }
      candidates.push(managerId && item.senderId===managerId ? {...item,urgent:true} : item);
    }
    const available=await Promise.all(candidates.map(async item=>{
      const delivery=await records.get(inbox(actor),deliveryKey(item.messageId));
      if (delivery && delivery.status!=='queued' && !(delivery.status==='working' && delivery.expiresAt<=now())) return null;
      return item;
    }));
    return {messages:available.filter(Boolean),more};
  }
  async function claim(actor, input, {durable = false, source, reserve} = {}) {
    if (actor === owner) throw error(403, 'Employee delivery requires a bound employee.');
    const workerId = string(input.workerId, 512, 'worker ID');
    const leaseMs = input.leaseMs ?? 150_000;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 300_000) throw error(400, 'Invalid lease duration.');
    const budget = deliveryBudget();
    return retry(async () => {
      if (!source && !budget.available()) return {delivery:null};
      const {row:schedule,expedited}=source
        ? {row:await records.get(queue(actor),queued((await deliverable(actor,source)).msg))}
        : await nextSchedule(actor,durable ? input.channels : undefined,budget,durable ? input : {}) ?? {};
      if (!schedule?.pendingFor.includes(actor)) return { delivery: null };
      const pk = inbox(actor), key = deliveryKey(schedule.messageId);
      const row = await records.get(pk, key);
      if (row?.status === 'working' && row.expiresAt > now()) return { delivery: null };
      if (['done','failed','deferred'].includes(row?.status)) return;
      const { conv, msg } = await deliverable(actor, schedule);
      if (!durable && row && !row.durable && row.attempts >= 3) {
        await records.transact([...endRows(schedule, row, 'failed'), ...eventRows('delivery.failed',
          { actor, conversationId: conv.id, messageId: msg.id, status: 'failed' }, 'failed-' + msg.id + '-' + actor)]);
        return;
      }
      const token = randomUUID(), expiresAt = now() + leaseMs, attempts = (row?.attempts ?? 0) + 1;
      const next = { ...(row && strip(row)), conversationId: conv.id, messageId: msg.id, recipientId: actor,
        attempts, token, workerId, expiresAt, status: 'working', claimedAt:new Date(now()).toISOString(),
        ...(durable && {durable:true}) };
      const history = msg.seq === 1 ? [] : (await records.list(stream(conv.id), { prefix: 'S#',
        after: sequence(Math.max(0, msg.seq - 17)), limit: Math.min(16, msg.seq - 1) })).items.map(strip);
      if (await commitClaim(records,[row ? update(row, next) : insert(pk, key, next),
          ...(reserve ? [reserve(token,expiresAt,
            msg.senderId===owner || msg.senderId===input.managerId
              ? {channel:conv.type,messageId:msg.id,conversationId:conv.id,at:msg.createdAt,...noticeMetadata(msg)} : null,expedited)] : [])])) return { delivery: { id: msg.id, messageId: msg.id,
        conversationId: conv.id, token, attempts, expiresAt, ...(schedule.traceparent && { traceparent: schedule.traceparent }),
        ...(row?.plan !== undefined && { plan: row.plan }) },
        message: msg, conversation: publicConversation(conv), history };
    });
  }
  async function finish(actor, input, operation, checkpoint = []) {
    const token = string(input.token, 160, 'lease token');
    const reply = input.reply === undefined ? undefined : string(input.reply, 16_000, 'reply');
    const plan = operation === 'stage' ? input.plan : undefined;
    if (operation === 'stage' && (!plan || typeof plan !== 'object' || Array.isArray(plan) ||
        Buffer.byteLength(JSON.stringify(plan)) > 16_384)) throw error(400, 'Invalid delivery plan.');
    return retry(async () => {
      const { conv, msg } = await deliverable(actor, input);
      const row = await records.get(inbox(actor), deliveryKey(msg.id));
      if (operation === 'ack' && !checkpoint.length && row?.status === 'done' && row.receipt === hash(token, reply ?? null)) {
        return { ok: true, ...(row.replyId && { message: await message(conv, row.replyId) }) };
      }
      activeLease(row, token);
      const schedule = await records.get(queue(actor), queued(msg));
      if (!schedule?.pendingFor.includes(actor)) throw error(409, 'Delivery is no longer scheduled.');
      if (operation === 'stage') {
        if (row.plan !== undefined) return { plan: row.plan };
        if (await records.transact([update(row, { ...strip(row), plan })])) return { plan };
      } else if (operation === 'ack' && checkpoint.length && input.deferral) {
        // The agenda and turn.deferred event commit with consuming this delivery.
        if (await records.transact([...endRows(schedule,row,'deferred',input.deferral), ...checkpoint])) return {ok:true};
      } else if (operation === 'ack') {
        // Explicit replies can deliver a new message. A silent completion
        // closes only the current delivery and never generates another turn.
        const guard = reply && await retirementGuard(records);
        const sender = reply && msg.senderId!==owner && (conv.type==='dm' || checkpoint.length)
          ? await employee(msg.senderId) : null;
        const targets = sender && sender.desiredState !== 'fired' ? [sender.id] : [];
        const responders = reply && conv.type==='group' ? await groupTargets(conv,actor,reply,targets) : targets;
        const delivery = reply ? await buildMessage(records,conv,{
          id:'m-' + hash('auto-reply', msg.id, actor).slice(0,40), senderId:actor, text:reply, responders, replyTo:msg.id,
        },now()) : { changes: [] };
        if (responders.length) delivery.changes.push(guard);
        const changes = [...endRows(schedule, row, 'done', { receipt: hash(token, reply ?? null),
          ...(checkpoint.length && input.turnId && {turnId:input.turnId}),
          ...(checkpoint.length && input.turnInputAt && {turnInputAt:input.turnInputAt}),
          ...(delivery.msg && { replyId: delivery.msg.id }) }),
          ...delivery.changes, ...eventRows('delivery.completed', { actor, conversationId: conv.id, messageId: msg.id, status: 'done' },
            'delivered-' + msg.id + '-' + actor), ...checkpoint];
        if (await records.transact(changes)) return { ok: true, ...(delivery.msg && { message: delivery.msg }) };
      } else if (input.terminal === true || (!row.durable && row.attempts >= 3)) {
        if (await records.transact([...endRows(schedule, row, 'failed'), ...eventRows('delivery.failed',
          { actor, conversationId: conv.id, messageId: msg.id, status: 'failed' }, 'failed-' + msg.id + '-' + actor)])) return { ok: true };
      } else {
        const { token: oldToken, workerId, expiresAt, ...data } = strip(row);
        if (await records.transact([update(row, { ...data, status: 'queued' }), ...checkpoint])) return { ok: true };
      }
    });
  }
  async function deliveryOutcomes(msg, includeReference=false, timeline=false) {
    const deliveries = [];
    for(let i=0;i<msg.responders.length;i+=8) {
      deliveries.push(...await Promise.all(msg.responders.slice(i,i+8).map(async recipientId=>{
        const row = await records.get(inbox(recipientId), deliveryKey(msg.id));
        return {recipientId,status:row?.status ?? 'queued',attempts:row?.attempts ?? 0,
          ...(timeline && {queuedAt:msg.createdAt,...await previewTime(records,recipientId,msg.id),...(row?.claimedAt && {claimedAt:row.claimedAt}),
            ...(row?.turnId && {turnId:row.turnId}),...(row?.turnInputAt && {turnInputAt:row.turnInputAt}),
            ...(row?.finishedAt && {finishedAt:row.finishedAt})}),
          ...(includeReference && row?.status==='deferred' && {turnId:row.turnId,reasonCode:row.reasonCode})};
      })));
    }
    return deliveries;
  }
  async function status(actor, input) {
    const conv = await conversation(actor, input.conversationId, actor===owner);
    if (actor===owner && !conv.members.includes(owner))
      await auditRead(actor,'admin.messages.read',{conversationId:conv.id});
    const msg = await message(conv, input.messageId);
    return {deliveries:await deliveryOutcomes(msg,true,actor===owner)};
  }
  async function execute(actor, op, input = {}) {
    await actorAllowed(actor);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw error(400, 'Invalid conversation input.');
    if (op.startsWith('admin.') && actor !== owner) throw error(403, 'Administrative access requires the owner.');
    switch (op) {
      case 'conversations.get': return { conversation: publicConversation(await conversation(actor, input.conversationId)) };
      case 'messages.get': return { message: await message(await conversation(actor, input.conversationId), input.messageId) };
      case 'conversations.list': return listConversations(actor, input, false);
      case 'conversations.dm': return create(actor, input, 'dm');
      case 'conversations.group': return create(actor, input, 'group');
      case 'messages.list': return listMessages(actor, input, false);
      case 'messages.receipts': return messageReceipts(actor, input);
      case 'messages.post': return post(actor, input);
      case 'messages.status': return status(actor, input);
      case 'admin.conversations': return listConversations(actor, input, true);
      case 'admin.messages': return listMessages(actor, input, true);
      case 'deliveries.claim': return claim(actor, input);
      case 'deliveries.stage': return finish(actor, input, 'stage');
      case 'deliveries.release': return finish(actor, input, 'release');
      case 'deliveries.ack': return finish(actor, input, 'ack');
      default: throw error(404, 'Unknown conversation operation.');
    }
  }
  async function inspectMessage(event,run,lookup,admin=false) {
    const thread = await lookup(event.conversationId,()=>conversation(owner,event.conversationId,true));
    if (!inCompanyRun(run,thread.createdAt,thread.runId)) return null;
    const msg = await message(thread,event.messageId);
    if (!inCompanyRun(run,msg.createdAt)) return null;
    return {channel:'chat',id:msg.id,at:event.at ?? msg.createdAt,text:msg.text,senderId:msg.senderId,
      members:thread.members,conversationId:thread.id,conversationType:thread.type,title:thread.title,
      ...noticeMetadata(msg),
      ...(msg.informational && {informational:true}),
      ...(admin && msg.responders.length && {deliveries:await deliveryOutcomes(msg,false,true)})};
  }
  // Recover a committed post by the stable key of its original tool step.
  // This is a read only. A missing receipt never authorizes a second post.
  async function stagedPost(actor,turnId,index,decision) {
    const asking=decision.op==='ask.manager';
    if (!asking && !['dm.send','group.send'].includes(decision.op)) return;
    const peer=asking ? decision.managerId : decision.input.peerId;
    const conversationId=decision.op==='group.send' ? decision.input.conversationId : dmId([actor,peer].sort());
    const requestId=hash(hash(turnId,index),asking?'direction':'messages.post');
    const messageId='m-'+hash('post',conversationId,actor,requestId).slice(0,40);
    if (!await records.get(stream(conversationId),messageIndex(messageId))) return;
    const posted=await message(await conversation(actor,conversationId),messageId);
    const expected=asking ? decision.input.question : decision.input.text;
    if (posted.senderId!==actor || posted.text!==expected.trim()) return;
    return {index,conversationId,messageId,...(asking && {managerId:peer,askedAt:Date.parse(posted.createdAt)})};
  }
  return {execute,inspectMessage,stagedPost,peek,reorgMessageWrites,
    async renewal(actor,source,token,expiresAt) {
      const row=await records.get(inbox(actor),deliveryKey(source.messageId));
      activeLease(row,token);
      if (row.recipientId!==actor || row.conversationId!==source.conversationId) throw error(409,'Delivery changed.');
      return update(row,{...strip(row),expiresAt});
    },
    claimForPulse:(actor,input,source,reserve) => claim(actor,input,{durable:true,source,reserve}),
    releaseForPulse:(actor,input,changes) => finish(actor,input,'release',changes),
    async checkLease(actor,source,token) {
      const {msg} = await deliverable(actor,source);
      const delivery=await records.get(inbox(actor),deliveryKey(msg.id));
      activeLease(delivery,token);
      return {conversationId:source.conversationId,messageId:msg.id,restricted:false,expiresAt:delivery.expiresAt,
        check:{pk:delivery.pk,sk:delivery.sk,expect:delivery.version,checkOnly:true,value:null}};
    },
    finishWithAgenda:(actor,input,changes) => finish(actor,input,'ack',changes),
  };
}
