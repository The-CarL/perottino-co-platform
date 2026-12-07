import { randomUUID } from 'node:crypto';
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

// The message-create audit entries are already written atomically with each
// private message. Read the content from its canonical record only after auditing.
export async function companyCommunications({actor,input,records,getRun,conversations,mail}) {
  if (actor !== 'owner') fail(403,'Only the owner can inspect company communications.');
  const {limit = 25, after, channel} = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > 40 ||
      (channel !== undefined && !['chat','email'].includes(channel))) fail(400,'Invalid communications filter or page size.');
  const run = await getRun();
  const prefix = (run?.id ?? 'empty') + ':' + (channel ?? 'all') + ':';
  if (after !== undefined && (typeof after !== 'string' || !after.startsWith(prefix) ||
      !/^\d{13}#[a-f0-9]{64}$/.test(after.slice(prefix.length)))) fail(400,'Invalid communications cursor for this company run and filter.');
  if (!await records.transact(eventRows('admin.communications.read',{actor},randomUUID())))
    fail(503,'Could not record access to company communications.');
  const messages = [];
  if (!run) return {messages};
  const threads = new Map();
  function lookupThread(id,read) {
    if (!threads.has(id)) threads.set(id,read());
    return threads.get(id);
  }
  let position = after?.slice(prefix.length), responseSize = 0;
  const more = () => ({messages,next:prefix + position});
  // Bound reads even when a quiet company has thousands of non-message events.
  for (let pageNumber = 0; pageNumber < 5; pageNumber++) {
    const page = await records.list('company-events',{limit:100,...(position && {after:position})});
    const withinRun = page.items.filter(event => inCompanyRun(run,event.at));
    const endOfRun = withinRun.length !== page.items.length;
    const eligible = withinRun.filter(event => {
      const kind = eventChannels.get(event.kind);
      return kind && (!channel || kind === channel);
    });
    for (let start = 0; start < eligible.length;) {
      const batch = eligible.slice(start,start + Math.min(8,limit-messages.length));
      const rows = await Promise.all(batch.map(event => event.kind === 'message.posted' ?
        conversations.inspectMessage(event,run,lookupThread) : mail.inspectMessage(event,run,lookupThread)));
      for (const [i,row] of rows.entries()) {
        if (row) {
          const size = Buffer.byteLength(JSON.stringify(row));
          if (messages.length && responseSize + size > 500_000) return more();
          messages.push(row);
          responseSize += size;
        }
        position = batch[i].sk;
      }
      start += batch.length;
      if (messages.length === limit)
        return start < eligible.length || (page.next && !endOfRun) ? more() : {messages};
    }
    if (endOfRun || !page.next) return {messages};
    position = page.next;
  }
  return more();
}
