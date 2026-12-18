import { createHash, randomUUID } from 'node:crypto';
import { eventRows } from './company-events.mjs';
import { inCompanyRun } from './company-run.mjs';

const eventChannels = new Map([
  ['message.posted', 'chat'],
  ['mail.queued', 'email'],
  ['mail.received', 'email'],
]);

function fail(status, message) {
  throw Object.assign(new Error(message), {status});
}

function optionalId(value) {
  return value === undefined || (typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value));
}

// Founder routing capabilities can appear in quoted mail or pasted chat. Keep the
// shared projection limited to business correspondence, including old records.
function sharedMessage(row) {
  if (!row) return null;
  const message = {...row};
  for (const key of ['text','title','subject','from','to']) {
    if (typeof message[key] === 'string')
      message[key] = message[key].replace(/owner-[a-z2-7]{52}(?:@[-.a-z0-9]+)?/gi,'[private owner address]');
  }
  return message;
}

async function audit(actor,records) {
  const kind = actor === 'owner' ? 'admin.communications.read' : 'communications.read';
  if (!await records.transact(eventRows(kind,{actor},randomUUID())))
    fail(503,'Could not record access to company communications.');
}

function currentMessage(run,conversations,mail,actor) {
  const threads = new Map();
  function lookupThread(id,read) {
    if (!threads.has(id)) threads.set(id,read());
    return threads.get(id);
  }
  return async (channel,event) => sharedMessage(channel === 'chat'
    ? await conversations.inspectMessage(event,run,lookupThread,actor==='owner')
    : await mail.inspectMessage(event,run,lookupThread,actor==='owner'));
}

export async function readCompanyMessage({actor,input,records,getRun,conversations,mail}) {
  const {channel,threadId,messageId} = input;
  const idFormat = channel === 'chat' ? /^c-[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/;
  const messageFormat = channel === 'chat' ? /^m-[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/;
  if (!['chat','email'].includes(channel) || typeof threadId !== 'string' || !idFormat.test(threadId) ||
      typeof messageId !== 'string' || !messageFormat.test(messageId)) fail(400,'Invalid company message reference.');
  await audit(actor,records);
  const run = await getRun();
  const message = run && await currentMessage(run,conversations,mail,actor)(channel,
    {conversationId:threadId,threadId,messageId});
  if (!message) fail(404,'Message not found in this company.');
  return {message};
}

// These reads never subscribe an observer, grant posting rights or create a delivery.
export async function companyCommunications({actor,input,records,getRun,conversations,mail}) {
  const {limit = 25, after, channel, employeeId, threadId} = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > 40 ||
      (channel !== undefined && !['chat','email'].includes(channel)) || !optionalId(employeeId) ||
      !optionalId(threadId) || (input.query !== undefined && (typeof input.query !== 'string' ||
      !input.query.isWellFormed() || input.query.length > 200))) fail(400,'Invalid communications filter or page size.');
  const query = input.query?.trim().toLowerCase() ?? '';
  const run = await getRun();
  const filterKey = employeeId || threadId || query ? createHash('sha256')
    .update(JSON.stringify([employeeId,threadId,query])).digest('hex') + ':' : '';
  const prefix = (run?.id ?? 'empty') + ':' + (channel ?? 'all') + ':' + filterKey;
  if (after !== undefined && (typeof after !== 'string' || !after.startsWith(prefix) ||
      !/^\d{13}#[a-f0-9]{64}$/.test(after.slice(prefix.length)))) fail(400,'Invalid communications cursor for this company run and filter.');
  await audit(actor,records);
  const messages = [];
  if (!run) return {messages};
  const read = currentMessage(run,conversations,mail,actor);
  function matches(row) {
    if (employeeId && !row.members.includes(employeeId)) return false;
    return !query || [row.title,row.subject,row.text,row.senderId,row.from,row.to].some(value=>value?.toLowerCase().includes(query));
  }
  let position = after?.slice(prefix.length), responseSize = 0, inspected = 0;
  const more = () => ({messages,next:prefix + position});
  // Bound reads even when a quiet company has thousands of non-message events.
  for (let pageNumber = 0; pageNumber < 5; pageNumber++) {
    const page = await records.list('company-events',{limit:100,...(position && {after:position})});
    const withinRun = page.items.filter(event => inCompanyRun(run,event.at));
    const endOfRun = withinRun.length !== page.items.length;
    const eligible = withinRun.filter(event => {
      const kind = eventChannels.get(event.kind);
      return kind && (!channel || kind === channel) && (!threadId || (event.conversationId ?? event.threadId) === threadId);
    });
    for (let start = 0; start < eligible.length;) {
      // Participant and text filtering require the canonical message. Bound joins
      // for sparse searches and allow clients to continue past an empty page.
      const batchSize = (employeeId || query) ? 8 : Math.min(8,limit-messages.length);
      const batch = eligible.slice(start,start + batchSize);
      const rows = await Promise.all(batch.map(event => read(eventChannels.get(event.kind),event)));
      for (const [i,row] of rows.entries()) {
        if (row && matches(row)) {
          const size = Buffer.byteLength(JSON.stringify(row));
          if (messages.length && responseSize + size > 500_000) return more();
          messages.push(row);
          responseSize += size;
        }
        position = batch[i].sk;
        inspected++;
        if (messages.length === limit || inspected === 100)
          return start+i+1 < eligible.length || (page.next && !endOfRun) ? more() : {messages};
      }
      start += batch.length;
    }
    if (endOfRun || !page.next) return {messages};
    position = page.next;
  }
  return more();
}
