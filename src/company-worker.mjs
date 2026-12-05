import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkCompanyDecision, companySdkDecision, localCompanyDecision } from './company-decisions.mjs';
import { capabilitiesFor, useCapability, capabilityFields } from './company-capabilities.mjs';
import { withSpan, operationEvent } from './telemetry.mjs';
import { isChiefExecutive } from './executive.mjs';

const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const leaseMs = 150_000;
const checkoutPulseMs = 600_000;
const heartbeatMs = 120_000;
const maxSteps = 6; // journal slots per record
const maxReviewPages = 3;
const pick = (row, keys) => Object.fromEntries(keys.filter(key => row?.[key] != null).map(key => [key, row[key]]));
const employee = row => ({...pick(row, ['id','handle','name','role','managerId','canHire']),isCeo:isChiefExecutive(row)});
const goal = row => pick(row, ['id','outcome','successCriteria','accountableId','taskCount','openTaskCount','status']);
const task = row => pick(row, ['id','goalId','assigneeId','reviewerId','title','acceptance','dependencies','status','progress','clarification','evidence','review','workStep']);
const message = row => pick(row, ['id','senderId','text','seq','replyTo']);
const shared = ['dm.send','group.create','group.send','conversations.list','browse'];
const workActions = {
  plan: ['task.create','employee.hire','pass', ...shared],
  task: ['task.progress','task.wait','task.block','task.submit','task.create','employee.hire', ...shared],
  review: ['task.review','pass','browse'],
  blocker: ['pass'],
  close: ['goal.close','task.create','pass','browse'],
};

function permitted(ctx) {
  let ops;
  if(ctx.kind==='mail') {
    ops=ctx.trustedOwner?['reply','pass','goal.create','task.create','employee.hire','employee.fire',...shared]:['reply','pass'];
    if(!ctx.message.canReply) ops=ops.filter(op=>op!=='reply');
  } else if (ctx.kind === 'message') {
    const trusted = ctx.message.senderId === 'owner' ||
      (Boolean(ctx.agent.managerId) && ctx.message.senderId === ctx.agent.managerId);
    ops = trusted ? ['reply','pass','goal.create','task.create','employee.hire','employee.fire','memory.list','memory.save', ...shared]
      : ['reply','pass'];
  } else ops = workActions[ctx.kind];
  ops=[...ops,...capabilitiesFor(ctx)];
  if(ctx.runtime?.settings?.networkAccess===false) ops=ops.filter(op=>!['browse','search'].includes(op)&&!op.startsWith('browser.'));
  if (!ctx.agent.canHire) ops = ops.filter(op => !['employee.hire','employee.fire'].includes(op));
  if (ctx.kind === 'task' && ctx.task.workStep >= 12) ops = ['task.block','task.submit'];
  return ops;
}

// A journal key describes an input or a logical work step, independently of
// process generation or lease token. Retried effects retain their request IDs.
function unitId(actorId, unit) {
  return digest('company-pulse-v1', actorId, unit.kind, unit.message?.id ?? unit.mail?.messageId ?? unit.task?.id ?? unit.goal.id,
    unit.task?.workStep ?? unit.goal?.taskCount ?? 0);
}
// Carry verified identifiers and outcomes into a fresh journal page. Source,
// private messages and browser content stay in the original worker journal.
function priorReviewStep({decision:{op,input},result}) {
  const summary = pick(result,['error','path','offset','nextOffset','commitSha','projectId','taskId','status','testsPassed','url']);
  if (result.review) {
    summary.review = pick(result.review,['reviewerId','decision','commitSha','taskId','prNumber','publicationStatus','reason']);
    if (result.review.note) summary.review.note = result.review.note.slice(0,500);
    if (result.review.publication) summary.review.publication = pick(result.review.publication,['id','state','sha','prNumber','url']);
  }
  if (result.build) summary.build = pick(result.build,['buildId','commitSha','taskId','status','testsPassed','reason']);
  if (result.preview) summary.preview = pick(result.preview,['projectId','taskId','commitSha','buildId','url','expiresAt']);
  if (result.merge) summary.merge = pick(result.merge,['mergedBy','confirmedBy','sha','mergeSha','prNumber','status']);
  return {op,input:pick(input,['projectId','taskId','commitSha','path','offset','decision']),result:summary};
}

// Page zero uses the original work key so deployed reviews can recover their
// receipts. Page names depend only on the submitted revision, even if the
// operator changes the decision allowance between consecutive pulses.
async function reviewJournal(id, entry, execute) {
  const priorSteps = [];
  let journalId = id;
  let page = 0;
  while (page + 1 < maxReviewPages && entry.steps.length === maxSteps &&
    entry.steps.every(s => s.result && !s.result.finished)) {
    priorSteps.push(...entry.steps.map(priorReviewStep));
    journalId = digest(id,'review-page',++page);
    entry = (await execute('journal.get',{id:journalId})).entry;
  }
  return {entry,journalId,priorSteps,page};
}
async function choose(actor, execute, workerId, now,onSettings,nativeWorkspace) {
  let queues = await execute('worker.poll', { workerId, leaseMs });
  onSettings(queues.runtimeSettings);
  if (queues.inbox?.delivery) return { kind:'message', ...queues.inbox, runtime:queues.runtimeSettings };
  if (queues.mail?.delivery) return {kind:'mail',mail:queues.mail.delivery,runtime:queues.runtimeSettings};
  while (queues) {
    const candidate = await chooseFromPage(actor, execute, queues, now,nativeWorkspace);
    if (candidate) return {...candidate,runtime:queues.runtimeSettings};
    queues = queues.next && Object.values(queues.next).some(Boolean)
      ? await execute('worker.poll',{workerId,leaseMs,continuation:true,after:queues.next}) : null;
  }
  return null;
}

async function chooseFromPage(actor, execute, queues, now,nativeWorkspace) {
  for (const [kind, rows, field] of [
    ['review',queues.reviews,'task'], ['blocker',queues.blockedTasks,'task'], ['plan',queues.unplanned,'goal'],
    ['task',queues.readyTasks,'task'], ['close',queues.closable,'goal'],
  ]) {
    for (const row of rows ?? []) {
      const unit = { kind, [field]: row };
      const id = unitId(actor.id, unit);
      let { entry } = await execute('journal.get', { id });
      if (kind === 'review') {
        Object.assign(unit,await reviewJournal(id,entry,execute));
        entry = unit.entry;
      }
      if (entry.retryAt > now() || entry.failures >= 3 || entry.steps.at(-1)?.result?.finished) continue;
      if (kind === 'task') {
        try {
          const claim = await execute('task.claim', { taskId:row.id, requestId:randomUUID(),
            ...(nativeWorkspace && queues.runtimeSettings?.settings?.networkAccess === true && {checkout:true}) });
          Object.assign(unit, claim);
        } catch (error) { if (error.status === 409) continue; throw error; }
      }
      return { ...unit, entry };
    }
  }
  return null;
}

async function contextFor(actor, unit, execute, nativeWorkspace) {
  if (unit.kind === 'blocker') {
    // A direct manager can receive the task even when its goal and related
    // tasks are private to other employees.
    const ctx = {kind:'blocker',agent:employee(actor),task:task(unit.task),runtime:unit.runtime};
    return {...ctx,allowed:permitted(ctx)};
  }
  if(unit.kind==='mail' && !unit.mail.trustedOwner) {
    const ctx={kind:'mail',agent:employee(actor),trustedOwner:false,message:pick(unit.mail,['subject','text','canReply'])};
    ctx.allowed=permitted(ctx);return ctx;
  }
  const { agents,canReadAwsCosts } = await execute('directory.list', {});
  const people = agents.filter(person => person.desiredState !== 'fired').map(employee);
  const ctx = { kind:unit.kind, canReadAwsCosts:canReadAwsCosts===true, agent:people.find(person => person.id === actor.id) ?? {...employee(actor),isCeo:false,canHire:false}, directory:people };
  if(unit.kind==='mail') {
    ctx.trustedOwner=true;
    ctx.message=pick(unit.mail,['threadId','messageId','subject','text','canReply']);
    const thread=await execute('mail.get',{threadId:unit.mail.threadId,throughMessageId:unit.mail.messageId,limit:24});
    ctx.history=(thread.messages??[]).filter(m=>m.id!==unit.mail.messageId && (m.trustedOwner||m.direction==='outbound')).slice(-12)
      .map(m=>({id:m.id,text:m.text.slice(0,1800),sender:m.trustedOwner?'owner':'employee'}));
  } else if (unit.kind === 'message') {
    ctx.conversation = pick(unit.conversation, ['id','title','type','members']);
    ctx.message = message(unit.message);
    ctx.history = (unit.history ?? []).slice(-16).map(row => ({ ...message(row), text:row.text.slice(0,2000) }));
  } else {
    ctx.goal = goal(unit.goal ?? (await execute('goal.get', { goalId:unit.task.goalId })).goal);
    if (unit.task) ctx.task = task(unit.task);
    if (unit.kind === 'close') {
      let after;
      ctx.results = [];
      ctx.verifiedTaskCount = 0;
      do {
        const page = await execute('task.list', { goalId:ctx.goal.id,limit:24,...(after && {after}) });
        for (const row of page.tasks) {
          if (row.status === 'done' && row.review?.decision === 'accept' && row.evidence?.length) ctx.verifiedTaskCount++;
          if (ctx.results.length < 16) ctx.results.push({ id:row.id,title:row.title,status:row.status,
            review:row.review?.note?.slice(0,500),progress:row.progress?.slice(0,500),
            evidence:row.evidence?.slice(0,3).map(line => line.slice(0,350)) });
        }
        after = page.next;
      } while (after);
      ctx.partialResults = ctx.goal.taskCount > ctx.results.length;
    }
    if (ctx.task?.dependencies?.length) {
      const rows = await Promise.all(ctx.task.dependencies.slice(0,8).map(async taskId => {
        try { return (await execute('task.get', { taskId })).task; }
        catch (error) { if ([403,404].includes(error.status)) return { id:taskId }; throw error; }
      }));
      ctx.dependencies = rows.map(row => ({ id:row.id, title:row.title, status:row.status,
        evidence:row.evidence?.slice(0,3).map(value => value.slice(0,500)) }));
    }
  }
  if (nativeWorkspace && ['task','review'].includes(unit.kind)) ctx.nativeWorkspace = true;
  if(unit.runtime) {
    ctx.runtime=unit.runtime;
    if(unit.kind!=='message'||ctx.message.senderId==='owner'||ctx.message.senderId===ctx.agent.managerId) {
      try {const {file}=await execute('soul.get',{}); ctx.soul={version:file.version,text:file.text?.slice(0,4000)};}
      catch(e) {if(![404,503].includes(e.status))throw e;}
    }
  }
  ctx.allowed = permitted(ctx);
  return ctx;
}

function applyDecision({ unit, ctx, execute, browse, signal, requestId }, { op, input }) {
  const key = suffix => digest(requestId, suffix);
  const call = (name, args) => execute(name, { ...args,
    ...(unit.task && /^(employee\.(hire|fire)|promotion\.|grant\.revoke)/.test(name) && {taskId:unit.task.id}),
    requestId: key(name) });
  const receipt = (result, finished = false) => ({ ...result, ...(finished && { finished:true }) });
  return withSpan('tool.execute', { action:op.split('.').at(-1),command:op }, async () => {
    if (!ctx.allowed.includes(op)) return { error:'This action is outside the scope of this work.' };
    if (['reply','pass'].includes(op)) {
      if (unit.kind === 'message') await execute('deliveries.ack', { ...deliveryKey(unit), ...(op === 'reply' && { reply:input.text }) });
      if(unit.kind==='mail') await execute('mail.finish',{deliveryId:unit.mail.id,token:unit.mail.token,...(op==='reply'&&{replyText:input.text})});
      return receipt({}, true);
    }
    if((op==='browse'||op==='search') && unit.runtime) {
      const runtime=await execute('settings.effective',{});
      if(runtime.settings.networkAccess===false)return {error:'Public network access is disabled for this employee.'};
    }
    const readDocument = (url, opts) => browse(url, {...opts, requestId:key('document')});
    if(Object.hasOwn(capabilityFields,op)) return useCapability(op,input,{ctx,unit,execute,call,browse:readDocument,signal});
    if (op === 'browse') {
      const page = await readDocument(input.url, { signal });
      return { url:page.url, title:String(page.title ?? '').slice(0,300), text:String(page.text ?? '').slice(0,4000) };
    }
    if (op === 'goal.create') {
      const accountableId = input.accountableId || ctx.agent.id;
      const source = unit.delivery && unit.conversation.members.includes(accountableId)
        ? { conversationId:unit.conversation.id, messageId:unit.message.id } : undefined;
      const created = await call(op, { ...input, accountableId, ...(source && {source}),...(unit.mail?.trustedOwner && accountableId===ctx.agent.id && {sourceMail:{threadId:unit.mail.threadId,messageId:unit.mail.messageId}}) });
      return { goal:goal(created.goal) };
    }
    if (op === 'task.create' || op === 'employee.hire') {
      if (ctx.goal && input.goalId && input.goalId !== ctx.goal.id) return { error:'That task belongs to a different goal.' };
      let person;
      if (op === 'employee.hire') {
        if (unit.kind === 'plan' && !input.goalId) return { error:'Specify the linked first task while planning a goal.' };
        if (input.title?.length > 320 || input.acceptance?.length > 4000) return { error:'The proposed first task exceeds its size limit.' };
        if (input.goalId) await execute('goal.get',{goalId:input.goalId});
        person = employee((await call(op, pick(input,['role','projectId']))).employee);
        if (!input.goalId) return { employee:person };
      }
      const args = { goalId:input.goalId, assigneeId:person?.id ?? input.assigneeId,
        title:input.title, acceptance:input.acceptance, dependencies:input.dependencies ?? [],
        ...(unit.kind === 'plan' && !person && { ifUnplanned:true }) };
      const created = await call('task.create', args);
      return receipt({ task:task(created.task), ...(person && { employee:person }) }, ['plan','close'].includes(unit.kind));
    }
    if (op === 'employee.fire') return { employee:employee((await call(op,input)).employee) };
    if (op === 'conversations.list') {
      const page = await execute(op,{limit:30});
      return { conversations:page.conversations.map(row => pick(row,['id','title','type'])) };
    }
    if (op === 'group.send') {
      const { conversation } = await execute('conversations.get',{conversationId:input.conversationId});
      if (conversation.type !== 'group') return { error:'Choose a group conversation.' };
      const { message } = await call('messages.post', input);
      return { conversationId:conversation.id,messageId:message.id };
    }
    if (op === 'dm.send' || op === 'group.create') {
      const group = op === 'group.create';
      const { conversation } = group ? await call('conversations.group', { title:input.title, members:input.members })
        : await execute('conversations.dm', { peerId:input.peerId });
      const responders = group ? input.responders : (input.requestReply && input.peerId !== 'owner' ? [input.peerId] : []);
      const result = await call('messages.post', { conversationId:conversation.id, text:input.text, responders });
      return { conversationId:conversation.id, messageId:result.message.id };
    }
    if (op.startsWith('memory.')) {
      const args = { conversationId:ctx.conversation.id };
      if (op === 'memory.save') {
        const saved = await call(op,{ ...args, text:input.text, sourceMessageId:ctx.message.id });
        return { id:saved.memory.id };
      }
      return { memories:(await execute(op,args)).memories.slice(0,12).map(row => ({ id:row.id, text:row.text.slice(0,600) })) };
    }
    if (op === 'task.review') {
      if (input.decision === 'accept' && !ctx.task.evidence?.length) return { error:'The task has no submitted evidence to accept.' };
      const reviewed = await call(op, { ...input,taskId:unit.task.id,ifWorkStep:unit.task.workStep });
      return receipt({ taskId:reviewed.task.id, status:reviewed.task.status },true);
    }
    if (op === 'goal.close') {
      if (!ctx.goal.taskCount || ctx.goal.taskCount !== ctx.verifiedTaskCount) return { error:'A submitted result and independent acceptance are required for each task.' };
      return receipt({ goal:goal((await call(op,{goalId:unit.goal.id,...(input.requesterReply && {requesterReply:input.requesterReply})})).goal) },true);
    }
    const result = await call(op,{ ...input, taskId:unit.task.id, claimToken:unit.claimToken, ...(op === 'task.progress' && { release:true }) });
    return receipt({ taskId:result.task.id, status:result.task.status },true);
  });
}

function deliveryKey(unit) {
  return pick(unit.delivery, ['messageId','conversationId','token']);
}

export async function runCompanyPulse({ actor, execute:command, decide, browse, signal:parentSignal,
  mode = 'bedrock', workerId = actor.id, now = Date.now, onSettings=()=>{}, nativeWorkspace = false }) {
  const deadline = AbortSignal.timeout(120_000);
  let signal = parentSignal ? AbortSignal.any([parentSignal,deadline]) : deadline;
  const execute = (op,input) => { signal.throwIfAborted(); return command(op,input,signal); };
  if (!['local','bedrock'].includes(mode)) throw new Error('Invalid company worker mode.');
  decide ??= mode === 'local' ? localCompanyDecision : companySdkDecision;
  const unit = await choose(actor,execute,workerId,now,onSettings,nativeWorkspace);
  if (!unit) return 'idle';
  const workId = unitId(actor.id,unit);
  const id = unit.journalId ?? workId;
  const kind = ['plan','close'].includes(unit.kind) ? 'goal' : unit.kind;
  let checkout, heartbeat;
  if (nativeWorkspace && ['task','review'].includes(kind) && unit.runtime?.settings?.networkAccess === true) {
    checkout = new AbortController();
    signal = AbortSignal.any([checkout.signal, AbortSignal.timeout(checkoutPulseMs), ...(parentSignal ? [parentSignal] : [])]);
    // Recheck the resident binding even during long test runs. Stop shell work
    // promptly when the company pauses the employee or the task loses its binding.
    heartbeat = (async () => {
      try {
        while (!signal.aborted) {
          const { active } = await execute('worker.heartbeat',{summary:'busy',nextPulseAt:now()+heartbeatMs});
          if (!active) throw Object.assign(new Error('Inactive employee binding.'),{code:'MANAGER_DENIED'});
          operationEvent('resident.heartbeat',{agent_id:actor.id,ecsTaskId:workerId.split('/').at(-1),status:'busy'});
          await sleep(heartbeatMs,undefined,{signal});
        }
      } catch (error) { if (!signal.aborted) checkout.abort(error); }
    })();
  }
  return withSpan('work.process', { work_id:workId, agent_id:actor.id, work_kind:kind,
    taskId:unit.task?.id, goalId:unit.goal?.id ?? unit.task?.goalId, ecsTaskId:workerId.split('/').at(-1),
    attempt:unit.delivery?.attempts ?? unit.task?.attempt }, async () => {
    const attemptId = randomUUID();
    try {
      if (unit.delivery) await execute('deliveries.stage', { ...deliveryKey(unit), plan:{ journalId:id } });
      const ctx = await contextFor(actor,unit,execute,nativeWorkspace);
      let entry = unit.entry ?? (await execute('journal.get', { id })).entry;
      const limit=unit.runtime?.settings?.maxSteps??maxSteps;
      const review = unit.kind === 'review';
      const resumable = review || unit.kind === 'blocker';
      const start = resumable ? entry.steps.filter(step => step.result).length : 0;
      const end = resumable ? Math.min(start + limit,maxSteps) : limit;
      for (let index = start; index < end; index++) {
        const prior = entry.steps[index];
        if (prior?.result) { if (prior.result.finished) return 'worked'; continue; }
        if (!prior) {
          const steps = entry.steps.map(step => ({ op:step.decision.op, input:step.decision.input, result:step.result }));
          const modelContext={...ctx,steps:review ? [...unit.priorSteps,...steps] : steps,remainingDecisions:end-index,
            ...(review && {reviewDecisionsRemaining:(maxReviewPages-unit.page)*maxSteps-index})};
          const settings = unit.runtime?.settings;
          if (mode === 'bedrock' && !settings?.modelId) throw new Error('Missing model configuration.');
          // Use the authenticated settings even when inbound mail receives a restricted prompt.
          const options = settings && { settings: { modelId:settings.modelId, reasoningEffort:settings.reasoningEffort } };
          // An unresolved blocker stays available for a human. After five
          // decisions, persist a pass so future idle polls spend no model calls.
          const choice = unit.kind === 'blocker' && index === maxSteps - 1
            ? {op:'pass',input:{}} : checkCompanyDecision(await decide(modelContext, signal, options));
          entry = (await execute('journal.stage',{ id,index,decision:choice })).entry;
        }
        let result;
        try {
          result = await applyDecision({ unit,ctx,execute,browse,signal,requestId:digest(id,index) },entry.steps[index].decision);
        } catch (error) {
          // Retry ambiguous writes using the staged input. A definitive policy or
          // validation denial can inform the next decision without a fake reply.
          const declined = [400,403,404,409,422].includes(error.status);
          if (!declined || error.code === 'MANAGER_DENIED') throw error;
          const unreadable = error.code === 'BROWSER_DOCUMENT_UNREADABLE' && ['browse','search'].includes(entry.steps[index].decision.op);
          result = { error:unreadable
            ? 'This URL did not provide a readable document. Choose a public HTML or plain-text page. For a GitHub pull request, use the PR page or its /files page. For a company project, inspect the producing task and commit with project.snapshot and review the current SHA when authorized.'
            : 'The service declined this action (' + error.status + ').' };
        }
        entry = (await execute('journal.confirm',{id,index,result})).entry;
        if (entry.steps[index].result.finished) return 'worked';
      }
      if (review && (end < maxSteps || unit.page + 1 < maxReviewPages)) return 'worked';
      if (unit.kind === 'blocker') return 'worked';
      if(unit.kind==='task' && ctx.task.workStep<12) {
        // A task can exceed the per-pulse decision limit. Persist only bounded
        // receipts; never copy file contents, email text or browser bodies.
        const receipts=entry.steps.filter(s=>s.result&&!s.result.error).map(s=>{
          const r=s.result;
          return {op:s.decision.op,...(r.project?.id&&{project:r.project.id}),
            ...(r.handoff?.sha&&{sha:r.handoff.sha,branch:r.handoff.branch,pr:r.handoff.pr?.url??r.handoff.pr?.number}),
            ...(r.review?.commitSha && {review:pick(r.review,['reviewerId','decision','commitSha','taskId','publicationStatus','reason'])}),
            ...(r.merge?.mergeSha && {merge:pick(r.merge,['mergedBy','confirmedBy','sha','mergeSha','prNumber'])}),
            ...pick(r,['projectId','commitSha','taskId','buildId','url','testsPassed','status']),
            ...(r.session?.id&&{session:r.session.id}),...(r.file?.path&&{file:r.file.path,version:r.file.version})};
        });
        await execute('task.progress',{taskId:unit.task.id,claimToken:unit.claimToken,release:true,
          note:('Completed actions: '+JSON.stringify(receipts)).slice(0,3000),requestId:digest(id,'checkpoint')});
        return 'worked';
      }
      throw new Error('Company decision step limit reached.');
    } catch (error) {
      if (!parentSignal?.aborted) {
        const { entry } = await command('journal.fail',{id,attemptId,kind:unit.kind,
          workId:unit.message?.id ?? unit.mail?.messageId ?? unit.task?.id ?? unit.goal.id});
        if(unit.mail) await command('mail.release',{deliveryId:unit.mail.id,token:unit.mail.token});
        else if (unit.delivery) await command('deliveries.release',{ ...deliveryKey(unit), terminal:entry.failures >= 3 });
        else if (unit.kind === 'task' && entry.failures >= 3) await command('task.block',{ taskId:unit.task.id,
          claimToken:unit.claimToken,note:'Execution could not complete after repeated attempts.',requestId:digest(id,'retry-limit') });
      }
      throw error;
    }
  }, { links:[unit.delivery?.traceparent ? { traceparent:unit.delivery.traceparent }
    : unit.task?.traceContext ?? unit.goal?.traceContext] }).finally(async () => {
    checkout?.abort();
    await heartbeat;
  });
}

export async function runCompanyResident({ actor, execute, workerId, browse, signal, now = Date.now,
  wait = (ms,s) => sleep(ms,undefined,{signal:s}), reportFailure = () => {} }) {
  let heartbeat = 0, failures = 0, idleMs=30_000;
  const startupDeadline = now() + 30_000;
  let bound = false;
  while (!signal.aborted) {
    let delay = 30_000;
    try {
      const state = await runCompanyPulse({ actor,execute,workerId,browse,signal,now,
        nativeWorkspace:Boolean(process.env.PEROTTINO_WORKSPACE),
        onSettings:runtime=>{if(runtime?.settings?.pulseSeconds)idleMs=runtime.settings.pulseSeconds*1000;} });
      bound = true;
      delay = state === 'worked' ? 1000 : idleMs;
      if (now() >= heartbeat) {
        const { active } = await execute('worker.heartbeat',{ summary:state,nextPulseAt:now()+delay },signal);
        if (!active) return;
        operationEvent('resident.heartbeat',{agent_id:actor.id,ecsTaskId:workerId.split('/').at(-1),status:state});
        heartbeat = now()+heartbeatMs;
      }
      failures = 0;
    } catch (error) {
      if (signal.aborted) return;
      // A newly launched task can reach the broker before ECS RunTask and the
      // directory transaction have both published its ARN. All access is gated
      // during this short grace period; later revocation terminates immediately.
      if (error.code === 'MANAGER_DENIED' && (bound || now() >= startupDeadline)) return;
      failures++;
      const status = error?.status ?? error?.$metadata?.httpStatusCode;
      const reasons = { 403:'denied', 409:'conflict', 429:'throttled' };
      let reason = reasons[status] ?? 'other';
      if (error?.code === 'BINDING_PENDING') reason = 'binding';
      else if (error instanceof SyntaxError) reason = 'decision_format';
      else if (error?.name === 'TimeoutError') reason = 'timeout';
      else if (status >= 500) reason = 'service_unavailable';
      reportFailure({category:'company_worker',attempt:failures,reason,httpStatus:status});
      if (failures >= 8) throw new Error('Company worker could not reach a healthy pulse.');
      delay = Math.min(30_000,2 ** failures * 1000);
    }
    try { await wait(delay,signal); } catch (error) { if (!signal.aborted) throw error; }
  }
}
