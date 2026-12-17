import { browserOutcome } from './browser-outcome.mjs';
import { withEmployeeTurn } from './company-events.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkCompanyDecision, companySdkDecision, localCompanyDecision } from './company-decisions.mjs';
import { capabilitiesFor, useCapability, capabilityFields } from './company-capabilities.mjs';
import { withSpan, operationEvent, operationFailure, spanAttributes } from './telemetry.mjs';
import { isDeepStrictEqual } from 'node:util';
import { roleDiagnostics } from './role-diagnostics.mjs';
import { ecsDiagnostics } from './ecs-diagnostics.mjs';
import { retirementTeam } from './headcount.mjs';
import { isChiefExecutive } from './executive.mjs';
import { inferenceSettings, inferenceActivity, settingRanges } from './company-settings.mjs';
import { heartbeatMs, leaseMs, inboxClock, personalTime, reminders, nativePulseDue, nativeReminders, watchTurn } from './resident-cadence.mjs';
import { earliestWake } from './company-agenda.mjs';
import { runEmployeeTurn } from './employee-turn.mjs';

export { inferenceSettings };

const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const pick = (row,keys) => Object.fromEntries(keys.filter(key => row?.[key] != null).map(key => [key,row[key]]));
const employee = row => ({...pick(row,['id','handle','name','role','managerId','canHire']),isCeo:isChiefExecutive(row)});
const message = row => pick(row,['id','senderId','text','seq','replyTo','reorgId']);
const terminal = ['agenda.save','ask.manager','reply','pass'];
const stepOffset = entry => entry.offset ?? 0;
const stepCount = entry => entry.count ?? entry.steps.length;
const stepAt = (entry,index) => entry.steps[index-stepOffset(entry)];
const stateFields = ['state','nextAction','nextActivity','acceptanceCriteria','waitReason','waitOwner','waitEvidence'];
// Only known broker codes can provide an explanation to the model. Never
// forward arbitrary exception text from a provider or the employee store.
const hiringErrors = new Map([
  ['DIRECT_REPORT_LIMIT','Direct report limit reached. Replan with the existing team.'],
  ['EMPLOYEE_LIMIT','Company headcount limit reached. Replan with the existing team.'],
  ['HIRING_DELEGATION_DENIED','Check hiringCapacity.canDelegateHiring. If unavailable, hire an individual contributor or use the promotion process.'],
  ['HIRING_DELEGATION_LIMIT','Use the same project, a subset of granted roles and a smaller delegationDepth. Check maxDirectReports.'],
  ['HIRING_GRANT_SCOPE','The project or role is outside your hiring grant. Check the allowed project and roles.'],
  ['HIRING_GRANT_INACTIVE','You no longer have an active hiring grant.'],
  ['GOVERNANCE_CHANGED','Hiring authority changed during the request. Check the current directory and grant.'],
  ['EMPLOYEE_IDENTITY_TAKEN','The generated employee identity is already in use.'],
]);
const reorgErrors = new Map([
  ['REORG_INVALID','Check the employee IDs, reporting lines and reason. Move distinct teams without overlap or cycles.'],
  ['REORG_DENIED','Managers propose within their organization. Only their immediate manager can decide and only the proposer can apply.'],
  ['REORG_STALE','Reporting lines changed. Inspect the proposal and current directory before proposing again.'],
  ['REORG_STATE','Check reorg.get for the current status. Decide a pending proposal or apply an approved proposal.'],
  ['REORG_LIMIT','Check the proposed team size and destination capacity.'],
  ['REORG_CONFLICT','Review reorg.get and the current directory before retrying.'],
  ['REORG_MISSING','Check the exact proposal ID with reorg.list.'],
]);

const directionManager = agent => agent.isCeo ? 'owner' : agent.managerId;

function rosterContext(actor,directory) {
  const people=directory.agents.filter(person=>person.desiredState!=='fired').map(employee);
  return {agent:people.find(p=>p.id===actor.id) ?? {...employee(actor),isCeo:false,canHire:false},
    directory:people,hiringCapacity:directory.hiringCapacity};
}

function permitted(ctx) {
  if (ctx.kind === 'mail' && ctx.externalMail && !ctx.trustedOwner) return ctx.message.canReply ? ['reply','pass'] : ['pass'];
  let ops = ['agenda.save','pass','dm.send','conversations.list','group.create','group.send','browse',...capabilitiesFor(ctx)];
  if (ctx.eventDriven && ctx.nativeWorkspace) ops.push('directory.list');
  if (ctx.agent.managerId || ctx.agent.isCeo) ops.push('ask.manager');
  if (ctx.kind === 'message') ops.push('reply','memory.save','memory.list');
  if (ctx.kind === 'mail' && ctx.message.canReply) ops.push('reply');
  if (ctx.agent.canHire) ops.push('employee.hire','employee.fire');
  if (ctx.runtime.settings.networkAccess === false) ops = ops.filter(op => !['search','browse'].includes(op) && !op.startsWith('browser.'));
  return ops;
}

function inputFor(pulse) {
  if (pulse.inbox?.delivery) return {kind:'message',...pulse.inbox};
  if (pulse.mail?.delivery) return {kind:'mail',mail:pulse.mail.delivery};
  return {kind:'pulse'};
}

async function contextFor(actor,unit,execute,nativeWorkspace) {
  const externalMail = unit.kind === 'mail' && unit.mail.external !== false;
  if (externalMail && !unit.mail.trustedOwner) {
    const ctx = {kind:'mail',externalMail:true,trustedOwner:false,agent:employee(actor),
      message:{...pick(unit.mail,['subject','text','canReply']),...(unit.mail.attachments?.length && {attachments:unit.mail.attachments.map(a=>pick(a,['filename','contentType','size']))})}};
    return {...ctx,allowed:permitted(ctx)};
  }
  const [directory,memory,history,soul] = await Promise.all([
    execute('directory.list',{}), execute('knowledge.list',{limit:8}), execute('agenda.history',{limit:6}),
    // Embedded services may omit storage. A failed read from configured storage must retry.
    execute('soul.get',{}).catch(error => { if (error.code !== 'FILES_NOT_CONFIGURED') throw error; }),
  ]);
  const ctx = {kind:unit.kind,...rosterContext(actor,directory),
    ...(unit.eventDriven && {eventDriven:true}),
    runtime:unit.runtime,canReadAwsCosts:directory.canReadAwsCosts === true,agenda:unit.agenda,...(unit.timer && {timer:unit.timer}),
    recentDecisions:history.entries,memories:memory.memories.map(m=>({...pick(m,['id','pinned']),text:m.text.slice(0,800)})),
    ...(soul && {soul:{version:soul.file.version,text:soul.file.text}}),
    ...(nativeWorkspace && {nativeWorkspace:true})};
  if (unit.kind === 'mail') {
    ctx.trustedOwner=unit.mail.trustedOwner === true;
    ctx.externalMail=externalMail;
    ctx.message=pick(unit.mail,['threadId','messageId','senderId','subject','text','canReply','attachments']);
    const thread=await execute('mail.get',{threadId:unit.mail.threadId,throughMessageId:unit.mail.messageId,limit:24});
    ctx.history=(thread.messages ?? []).filter(m=>m.id!==unit.mail.messageId && (m.trustedOwner || ['internal','outbound'].includes(m.direction))).slice(-12)
      .map(m=>({id:m.id,text:m.text.slice(0,1800),from:m.from}));
  } else if (unit.kind === 'message') {
    ctx.conversation=pick(unit.conversation,['id','title','type','members']);
    ctx.message=message(unit.message);
    ctx.history=(unit.history ?? []).slice(-16).map(row=>({...message(row),text:row.text.slice(0,2000)}));
  }
  return {...ctx,allowed:permitted(ctx)};
}

function sourceDelivery(unit) {
  if (unit.kind === 'message') return {channel:'chat',...pick(unit.delivery,['messageId','conversationId','token'])};
  if (unit.kind === 'mail') return {channel:'mail',deliveryId:unit.mail.id,token:unit.mail.token};
}

async function release(unit,execute) {
  const delivery = sourceDelivery(unit);
  if (!delivery) return;
  const {channel,...input} = delivery;
  await execute(channel === 'chat' ? 'deliveries.release' : 'mail.release',input);
}

function isManagerResponse(unit, wait) {
  if (!wait) return false;
  if (unit.kind === 'mail') {
    // Use the immutable sender ID or verified founder route, never a From string.
    const sender = unit.mail.trustedOwner ? 'owner' : unit.mail.external === false ? unit.mail.senderId : null;
    return sender === wait.managerId && Date.parse(unit.mail.createdAt) >= wait.askedAt;
  }
  return unit.kind === 'message' && unit.message.senderId === wait.managerId &&
    unit.conversation.id === wait.conversationId && (!unit.message.replyTo || unit.message.replyTo === wait.messageId);
}

async function checkpoint(unit,execute,id,decision,extra={}) {
  const {op,input}=decision;
  const state = op === 'agenda.save' ? input : unit.agenda;
  const delivery = sourceDelivery(unit);
  const reply = op === 'reply' ? input.text : op === 'agenda.save' ? input.reply : undefined;
  const wait=unit.agenda.waitingForDirection;
  const addressedReply=unit.kind==='message' && isManagerResponse(unit,wait) && unit.message.replyTo===wait.messageId;
  const trusted=unit.kind!=='mail' || unit.mail.trustedOwner===true || unit.mail.external===false;
  const resolved=wait && trusted && (input.directionResolved ?? addressedReply);
  const direction=extra.waitingForDirection ?? wait;
  const checking=wait && (unit.timer==='direction' || unit.directionDue);
  const managerCheckMs=(unit.runtime.settings.dependencySeconds ?? 120)*1000;
  const personalWakeAt=unit.timer==='direction' && decision.nextCheckAt===undefined ? personalTime(unit.agenda) : decision.nextWakeAt;
  const eventDriven=unit.eventDriven || decision.eventDriven;
  const waitingForDirection=resolved && !extra.waitingForDirection ? null : direction && {...direction,
    checkAt:eventDriven ? decision.nextCheckAt ?? null :
      checking && direction.messageId===wait?.messageId ? decision.nextCheckAt ?? decision.nextWakeAt :
      direction.checkAt ?? direction.askedAt+managerCheckMs};
  const nextWakeAt=earliestWake(personalWakeAt,waitingForDirection);
  if (reply && (!delivery || (unit.kind === 'mail' && !unit.mail.canReply))) throw Object.assign(new Error('No reply route on this pulse.'),{status:400});
  const note = op === 'reply' ? 'Replied to the incoming message.' : delivery ? 'Read the incoming message.' : 'Checked the personal agenda.';
  const reason = op === 'reply' ? 'The message called for a response.' : 'No further action selected this turn.';
  const {agenda} = await execute('agenda.save',{requestId:id,expectedRevision:unit.agenda.revision,
    ...(eventDriven && {eventDriven:true}),
    ...(decision.terminal && {terminal:decision.terminal}),
    focus:state.focus,goals:state.goals,tasks:state.tasks,nextWakeAt,personalWakeAt,decision:input.decision ?? note,
    ...(op==='agenda.save' && pick(input,stateFields)),
    reason:input.reason ?? reason,...(input.evidence && {evidence:input.evidence}),...extra,
    ...((resolved || checking || extra.waitingForDirection) && {waitingForDirection}),
    ...(delivery && {delivery:{...delivery,...(reply && {reply})}})});
  return {revision:agenda.revision,nextWakeAt:agenda.nextWakeAt,finished:true};
}

// Validate while the parent can still choose an alternative, then recheck on
// commit. A replacement can also reach the commit through a staged receipt.
async function questionConflict(unit,execute,managerId,question) {
  const wait=unit.agenda.waitingForDirection;
  if (!unit.eventDriven || wait?.managerId!==managerId || isManagerResponse(unit,wait)) return;
  const {message}=await execute('messages.get',{conversationId:wait.conversationId,messageId:wait.messageId});
  if (message.text!==question.trim())
    return {error:'A different question is still open. Use dm.send for a separate decision or wait for the original answer.'};
}

// Both the manager DM and checkpoint use the staged decision's stable identity.
async function askManager(unit,execute,id,decision) {
  const managerId=decision.managerId;
  const conflict=await questionConflict(unit,execute,managerId,decision.input.question);
  if (conflict) return conflict;
  let wait=unit.agenda.waitingForDirection;
  const responding=wait?.managerId===managerId && isManagerResponse(unit,wait);
  let alreadyAsked=wait?.managerId===managerId;
  if (responding) {
    const {message}=await execute('messages.get',{conversationId:wait.conversationId,messageId:wait.messageId});
    alreadyAsked=(unit.kind==='message' && unit.message.seq <= message.seq) || message.text===decision.input.question.trim();
  }
  if (!alreadyAsked) {
    const {conversation}=await execute('conversations.dm',{peerId:managerId});
    const {message}=await execute('messages.post',{conversationId:conversation.id,text:decision.input.question,
      expectedManagerId:managerId,
      requestId:digest(id,'direction'),responders:managerId==='owner' ? [] : [managerId],
      ...(responding && unit.kind==='message' && {replyTo:unit.message.id})});
    wait={managerId,conversationId:conversation.id,messageId:message.id,askedAt:Date.parse(message.createdAt)};
  }
  return checkpoint(unit,execute,id,decision,{waitingForDirection:wait,
    decision:alreadyAsked ? 'Continued waiting for direction.' : 'Asked for direction.',
    reason:alreadyAsked ? 'The original question is still open.' : 'I need guidance for my next step.',
    evidence:[wait.conversationId,wait.messageId]});
}

async function applyTool(unit,ctx,execute,browse,signal,requestId,{op,input}) {
  const key=suffix=>digest(requestId,suffix);
  const call=(name,args)=>execute(name,{...args,requestId:key(name)});
  if (op==='browse'||op==='search') {
    const {settings}=await execute('settings.effective',{});
    if(settings.networkAccess===false) return {error:'Public network access is disabled for this employee.'};
  }
  const readDocument=(url,options)=>browse(url,{...options,requestId:key('document')});
  if(Object.hasOwn(capabilityFields,op)) return useCapability(op,input,{ctx,unit,execute,call,browse:readDocument,signal});
  if (op==='browse') {
    const page=await readDocument(input.url,{signal});
    return {url:page.url,title:String(page.title??'').slice(0,300),text:String(page.text??'').slice(0,4000)};
  }
  if (op==='employee.hire'||op==='employee.fire') return {employee:employee((await call(op,input)).employee)};
  if (op==='directory.list') {
    const query=(input.query ?? '').trim().toLowerCase().replace(/^@/,'');
    const {directory}=rosterContext(ctx.agent,await execute(op,{}));
    const matches=directory.filter(p=>(!input.after || p.id>input.after) &&
      [p.id,p.name,p.role,p.handle].some(v=>v?.toLowerCase().includes(query)))
      .sort((a,b)=>a.id<b.id ? -1 : a.id>b.id ? 1 : 0);
    const employees=matches.slice(0,12);
    return {employees,...(matches.length>employees.length && {nextAfter:employees.at(-1).id})};
  }
  if (op==='conversations.list') {
    const page=await execute(op,{limit:30,...(input.after && {after:input.after})});
    return {conversations:page.conversations.map(row=>pick(row,['id','title','type'])),...(page.next && {next:page.next})};
  }
  if (op==='group.send') {
    const {conversation}=await execute('conversations.get',{conversationId:input.conversationId});
    if (conversation.type!=='group') return {error:'Choose a group conversation.'};
    const {message}=await call('messages.post',input);
    return {conversationId:conversation.id,messageId:message.id};
  }
  if (op === 'dm.send' || op === 'group.create') {
    const group=op==='group.create';
    const {conversation}=group ? await call('conversations.group',{title:input.title,members:input.members})
      : await execute('conversations.dm',{peerId:input.peerId});
    const responders=input.informational ? [] : group ? input.responders : input.peerId!=='owner' ? [input.peerId] : [];
    const {message}=await call('messages.post',{conversationId:conversation.id,text:input.text,responders,
      ...(input.replyTo && {replyTo:input.replyTo}),...(input.informational && {informational:true})});
    return {conversationId:conversation.id,messageId:message.id};
  }
  if (op==='memory.save') {
    const {memory}=await call(op,{conversationId:ctx.conversation.id,text:input.text,sourceMessageId:ctx.message.id});
    return {id:memory.id};
  }
  if (op==='memory.list') {
    const {memories}=await execute(op,{conversationId:ctx.conversation.id});
    return {memories:memories.slice(0,12).map(row=>({id:row.id,text:row.text.slice(0,600)}))};
  }
  throw new Error('Unknown company operation.');
}

// A permanently failing input must not occupy the employee's next turn forever.
// Keep the original private journal, including any write whose outcome is unknown.
async function deferFailedTurn(unit,entry,execute,id,{reason='retry_limit'}={}) {
  const pending = entry.steps.findIndex(step=>!Object.hasOwn(step,'result'));
  const unfinished = pending < 0 ? 'No final employee decision was confirmed.'
    : 'The outcome of '+entry.steps[pending].decision.op+' at step '+(stepOffset(entry)+pending+1)+' is unknown.';
  const source = unit.kind==='mail' ? 'mail '+unit.mail.threadId+' / '+unit.mail.messageId
    : unit.kind==='message' ? 'chat '+unit.conversation.id+' / '+unit.message.id : 'a scheduled initiative';
  const check = 'Inspect the receipts for turn '+id+' and verify external state before repeating unfinished work.';
  const tasks = [...unit.agenda.tasks];
  // Keep manually authored, full-size agendas intact. The failure record also
  // carries the reconciliation reference when the personal task list is full.
  if (tasks.length<80 && !tasks.includes(check) &&
    Buffer.byteLength(JSON.stringify([unit.agenda.focus,unit.agenda.goals,tasks,check]))<23_500) tasks.push(check);
  const guidanceChanged = reason === 'guidance_changed';
  const wakeAt = reason !== 'retry_limit' ? entry.steps[pending]?.decision.continueAt ?? entry.steps[pending]?.decision.nextWakeAt ?? entry.retryAt
    : entry.retryAt+(unit.runtime.settings.initiativeSeconds ?? 120)*1000;
  // Deferring an inbound message must never delay the employee's own reminder.
  // A failed reminder itself still needs its backoff.
  const nextWakeAt = unit.kind!=='pulse' && personalTime(unit.agenda)!=null
    ? Math.min(personalTime(unit.agenda),wakeAt) : wakeAt;
  const decision = {op:'pass',input:{directionResolved:false},nextWakeAt};
  // An exhausted recovery is a visible failure. Keep any unrelated reminder,
  // but do not turn a failed timer into a perpetual new assignment.
  if (unit.eventDriven) Object.assign(decision,nativeReminders(unit,decision,entry.retryAt));
  const saved=await checkpoint(unit,execute,digest(id,'defer'),decision,{
    tasks,deferral:{turnId:id,reasonCode:reason},
    decision:'Deferred '+source+(guidanceChanged ? ' because operating guidance changed.' :
      reason==='agenda_changed' ? ' because the agenda changed before an effect was confirmed.' : ' after repeated failures.'),
    reason:unfinished+' '+check,
    evidence:['turnId='+id,...entry.steps.map((s,i)=>(stepOffset(entry)+i+1)+' '+s.decision.op+': '+
      (!Object.hasOwn(s,'result') || s.result.outcome==='unknown'?'unconfirmed':s.result.error?'declined':'confirmed')).slice(-15)],
  });
  spanAttributes({outcome:'error',status:'deferred',reason,attempt:entry.failures});
  return saved;
}

async function adoptSettings(runtime,execute) {
  for (let attempt=0;attempt<3;attempt++) {
    if (!runtime.desiredVersion || runtime.desiredVersion===runtime.appliedVersion) return runtime;
    const adoption=await execute('settings.applied',{version:runtime.desiredVersion});
    if (adoption.recorded) return {...runtime,appliedVersion:runtime.desiredVersion,appliedAt:adoption.appliedAt};
    if (attempt<2) runtime=await execute('settings.effective',{});
  }
}

export async function runCompanyPulse({actor,execute:invoke,decide,browse,signal:parentSignal,
  mode='bedrock',workerId=actor.id,now=Date.now,onSettings=()=>{},onWakeAt=()=>{},nativeWorkspace=false,
  channels,onInbox,onCheckpoint,maintenanceWait,pollClock,employeeSession,workspace}) {
  if (!['local','bedrock'].includes(mode)) throw new Error('Invalid company worker mode.');
  decide ??= mode === 'local' ? localCompanyDecision : companySdkDecision;
  const lifetime=new AbortController();
  const signals=parentSignal ? [parentSignal,lifetime.signal] : [lifetime.signal];
  let signal=AbortSignal.any([...signals,AbortSignal.timeout(30_000)]);
  // Lease renewals and receipt transactions touch the same delivery version.
  // Order them without making renewal wait behind tools, snapshots or inference.
  let gate=Promise.resolve();
  function command(op,input,cancel) {
    if (!['worker.renew','agenda.save','mail.release','deliveries.release'].includes(op) && !op.startsWith('journal.'))
      return invoke(op,input,cancel);
    const pending=gate.then(()=>{cancel?.throwIfAborted();return invoke(op,input,cancel);});
    gate=pending.catch(()=>{});
    return pending;
  }
  const execute=(op,input)=>{signal.throwIfAborted();return command(op,input,signal);};
  const {agenda,runtimeSettings:polled,...inboxes}=await execute('worker.pulse',{workerId,leaseMs,...(channels && {channels})});
  const unit={...inputFor(inboxes),agenda,eventDriven:Boolean(employeeSession),workspaceBase:workspace?.base};
  const source=unit.message?.id ?? unit.mail?.messageId ?? agenda.revision;
  const id=inboxes.turnId ?? digest('employee-turn-v2',actor.id,unit.kind,source);
  const processTurn=fn=>withEmployeeTurn(actor.id,id,()=>withSpan('work.process',{
    work_id:id,agent_id:actor.id,work_kind:unit.kind,ecsTaskId:workerId.split('/').at(-1),
  },fn,{links:unit.delivery?.traceparent ? [{traceparent:unit.delivery.traceparent}] : []}));
  let runtimeSettings,entry;
  try {
    runtimeSettings=await adoptSettings(polled,execute);
    await onSettings(runtimeSettings);
    if (!runtimeSettings) {
      await release(unit,execute);
      onWakeAt(now()+1000);
      return 'idle';
    }
    if (inboxes.waitingForDelivery) {
      if (inboxes.retryAt) onWakeAt(inboxes.retryAt);
      return 'idle';
    }
    unit.runtime=runtimeSettings;
    if (unit.kind === 'pulse') {
      const due=unit.eventDriven ? nativePulseDue(agenda,now()) : !(agenda.nextWakeAt > now());
      if (!inboxes.resume && !due) {
        const next=Math.min(agenda.nextWakeAt ?? Infinity,inboxes.retryAt ?? Infinity);
        if (Number.isFinite(next)) onWakeAt(next);
        return 'idle';
      }
      const checkAt=agenda.waitingForDirection?.checkAt ?? Infinity;
      unit.timer=checkAt < (personalTime(agenda) ?? Infinity) ? 'direction' : 'personal';
      unit.directionDue=checkAt<=now();
    }
    ({entry}=await execute('journal.get',{id,expectedRevision:agenda.revision,source:sourceDelivery(unit) ?? {channel:'timer'},
      recentSteps:runtimeSettings.settings.recentSteps ?? 20}));
    if (entry.failures >= 3) {
      const saved=await processTurn(()=>deferFailedTurn(unit,entry,execute,id));
      onWakeAt(saved.nextWakeAt);
      return 'deferred';
    }
    if (entry.retryAt > now()) {
      await release(unit,execute);
      onWakeAt(entry.retryAt);
      return 'idle';
    }
  } catch (error) {
    // The original signal may have timed out after the claim or agenda pin.
    // Only release this token. A surviving pin will reclaim the same source.
    if (error.code==='MANAGER_DENIED') throw error;
    try {await release(unit,(op,input)=>command(op,input,AbortSignal.timeout(5000)));}
    catch (cleanup) {
      if (cleanup.code==='MANAGER_DENIED') throw cleanup;
      if (![404,409].includes(cleanup.status)) throw new AggregateError([error,cleanup],'Turn setup and lease release failed.');
    }
    throw error;
  }
  const settings=runtimeSettings.settings, recentSteps=settings.recentSteps ?? 20;
  const trusted=!(unit.kind==='mail' && unit.mail.external !== false && !unit.mail.trustedOwner);
  const usableWorkspace=nativeWorkspace && settings.networkAccess === true && trusted;
  const session={}, sessionMs=(settings.sessionSeconds ?? 1800)*1000, deadline=now()+sessionMs;
  const remainingMs=()=>Math.max(0,deadline-now());
  signal=AbortSignal.any([...signals,AbortSignal.timeout(sessionMs)]);
  let monitor, completed=false;
  return processTurn(async()=>{
    try {
      const turn={id,expectedRevision:agenda.revision,source:sourceDelivery(unit) ?? {channel:'timer'}};
      monitor=watchTurn({actor,workerId,turn,command,signal,abort:e=>lifetime.abort(e),settings,now,
        workspace:usableWorkspace,trusted,pollClock,onInbox,onCheckpoint,wait:maintenanceWait});
      const ctx=await contextFor(actor,unit,execute,usableWorkspace);
      async function toolCommand(op,input) {
        const result=await execute(op,input);
        if (op==='directory.list') {
          Object.assign(ctx,rosterContext(actor,result));
          ctx.allowed=permitted(ctx);
        }
        return result;
      }
      function managerChanged() {
        const managerId=directionManager(ctx.agent);
        const oldWait=unit.agenda.waitingForDirection;
        if (oldWait && oldWait.managerId!==managerId) {
          // Leave the stored wait for the broker to hand off on the next
          // pulse. Never checkpoint an obsolete direction timer over it.
          delete unit.agenda.waitingForDirection;
        }
        return {code:'MANAGER_CHANGED',managerId,
          error:'Your manager changed during this turn. Check directory.team and reconsider the question for your current manager.'};
      }
      if (ctx.agenda) {
        ctx.turnId=id;
        ctx.resuming=Boolean(inboxes.resume || entry.steps.length || entry.failures || unit.delivery?.attempts>1 || unit.mail?.attempts>1);
      }
      const guidance={ownerVersion:runtimeSettings.ownerVersion,soulVersion:ctx.soul?.version ?? null};
      turn.guidance=guidance;
      if (mode==='bedrock' && !settings.modelId) throw new Error('Missing model configuration.');
      // The legacy model-decision budget and storage's receipt limit are
      // independent. A native turn can run many shell tools without a receipt.
      const maxSteps=settings.maxSteps ?? settingRanges.maxSteps[1];
      const limit=employeeSession && usableWorkspace ? settingRanges.maxSteps[1] : Math.max(2,maxSteps,Math.min(settingRanges.maxSteps[1],stepCount(entry)+1));
      const hooks={
        onModelUsage:input=>command('cost.record',input,AbortSignal.timeout(2000)),
        onNativeActivity:event=>{
          monitor.progress(event);
          for (const denial of event.denials ?? []) {
            operationFailure('aws.denied',{agent_id:actor.id,work_id:id,status:'denied',awsAction:denial.action,
              awsResource:denial.resourceId,reason:denial.reasonCode});
          }
          return command('activity.record',{...event,turnId:id,guidance},AbortSignal.timeout(5000));
        }
      };
      // The legacy protocol and the employee CLI share the same effects.
      // Keep exactly one outstanding write and its original request identity.
      async function perform(index,staged,choiceToStage) {
        const earlier=entry.steps;
        if (!staged?.result) {
          // Rechecking a pending step is idempotent. The broker verifies the
          // owner revisions even on recovery, after the poll and context reads.
          const stage=await execute('journal.stage',{...turn,index,recentSteps:1,decision:staged?.decision ?? choiceToStage});
          if (stage.stale && !staged) {
            // No broker action was staged. Reconsider the same input on the
            // next pulse, keeping receipts and the native-work resume flag.
            await release(unit,execute);
            onWakeAt(now()+1000);
            return {state:'idle'};
          }
          if (!stage.stale) entry=stage.entry;
          staged=stepAt(entry,index);
          // A missing receipt is ambiguous, including for legacy decisions
          // without version stamps. Preserve them for reconciliation, never
          // substitute a fresh decision under a previously used request ID.
          if (!staged.result && (stage.stale || staged.guidance?.ownerVersion!==guidance.ownerVersion ||
              staged.guidance?.soulVersion!==guidance.soulVersion)) {
            const saved=await deferFailedTurn(unit,entry,execute,id,{reason:'guidance_changed'});
            onWakeAt(saved.nextWakeAt);
            return {state:'deferred'};
          }
        }
        if (!staged.result) {
          const {decision}=staged;
          const requestId=digest(id,index);
          const result=await withSpan('tool.execute',{command:decision.op,action:decision.op.split('.').at(-1)},async()=>{
            if (!ctx.allowed.includes(decision.op)) return {error:'This operation is no longer permitted for this employee.'};
            try {
              if (terminal.includes(decision.op)) {
                // A staged question can survive replacement of the task. Never
                // silently redirect a draft addressed to the previous manager.
                if (decision.op==='ask.manager' && decision.managerId!==directionManager(ctx.agent))
                  return managerChanged();
                const finish={...decision,terminal:{id,index}};
                return decision.op==='ask.manager' ? await askManager(unit,execute,requestId,finish)
                  : await checkpoint(unit,execute,requestId,finish);
              }
              if (decision.op==='employee.fire' && !decision.input.expectedEmployeeIds)
                return {error:'The previous dismissal lacked a confirmed team. Check the directory before deciding again.'};
              // Deterministic field failures are safe to reuse within this turn.
              // Never infer success or suppress a retry from an uncertain write.
              if (decision.op==='application.role' || decision.op==='application.ecs') {
                const roles=decision.op==='application.role';
                const diagnostics=roles ? roleDiagnostics : ecsDiagnostics;
                const prior=earlier.find(step=>step.decision.op===decision.op &&
                  Object.hasOwn(diagnostics,step.result?.code) &&
                  (roles ? !['ROLE_DENIED','ROLE_CONFLICT'].includes(step.result.code) : step.result.code==='ECS_INPUT') &&
                  isDeepStrictEqual(step.decision.input,decision.input));
                if (prior) return {code:prior.result.code,...(!roles && {outcome:'rejected'}),
                  error:'Same invalid request. Change the field before retrying. '+diagnostics[prior.result.code]};
              }
              return await applyTool(unit,ctx,toolCommand,browse,signal,requestId,decision);
            }
            catch (error) {
              if (trusted && error.code==='MANAGER_CHANGED' && error.status===409 && terminal.includes(decision.op)) {
                await toolCommand('directory.list',{});
                return managerChanged();
              }
              // A terminal conflict may be a lease race. Let the resident reclaim
              // the original source before changing anything else.
              if (![400,403,404,409,415,422].includes(error.status) || error.code==='MANAGER_DENIED' ||
                (terminal.includes(decision.op) && error.status!==400)) throw error;
              const outcome=browserOutcome(error);
              if (outcome.outcome) {
                spanAttributes({outcome:outcome.outcome==='unknown'?'uncertain':'error'});
                return {...outcome,error:outcome.outcome==='unknown'
                  ? 'The browser action may have succeeded. Verify its outcome before any repeat. Read browser.list for open actions.'
                  : 'The browser rejected this action before it took effect.'};
              }
              if (decision.op==='application.role' && Object.hasOwn(roleDiagnostics,error.code))
                return {code:error.code,error:roleDiagnostics[error.code]};
              if (decision.op==='application.ecs' && Object.hasOwn(ecsDiagnostics,error.code)) {
                const outcome=error.code==='ECS_UNKNOWN' ? 'unknown' : 'rejected';
                spanAttributes({outcome:outcome==='unknown'?'uncertain':'error'});
                return {code:error.code,outcome,error:ecsDiagnostics[error.code]};
              }
              if (decision.op==='employee.hire' && hiringErrors.has(error.code))
                return {code:error.code,error:hiringErrors.get(error.code)};
              if (decision.op.startsWith('reorg.') && reorgErrors.has(error.code))
                return {code:error.code,error:reorgErrors.get(error.code)};
              if (decision.op==='employee.fire' && error.status===409)
                return {error:'Dismissal conflicted with the current team. Review the refreshed directory before deciding again.'};
              return {error:error.code==='BROWSER_DOCUMENT_UNREADABLE' ? 'The URL did not return a readable document. Choose another source.' : 'The service declined this action ('+error.status+').'};
            }
          });
          // The agenda transaction already confirmed the terminal step.
          if (terminal.includes(decision.op) && result.finished) return {result};
          entry=(await execute('journal.confirm',{id,index,result,recentSteps})).entry;
          monitor.progress();
          staged=stepAt(entry,index);
          // Record the receipt first. A failed refresh must never lose a
          // successful hire, dismissal or reporting-line change.
          if (ctx.directory && index+1<limit && ['employee.hire','employee.fire','reorg.apply'].includes(decision.op))
            await toolCommand('directory.list',{});
        }
        return {result:staged.result};
      }
      function prepare(choice) {
        if (choice.op==='employee.fire')
          choice.input.expectedEmployeeIds=retirementTeam(ctx.directory,choice.input.agentId).sort();
        const chosenAt=now();
        const schedule=unit.eventDriven ? nativeReminders(unit,choice,chosenAt) : reminders(unit,choice,chosenAt);
        return {...choice,...schedule,...(unit.eventDriven && {eventDriven:true}),
          continueAt:chosenAt+settings.pulseSeconds*1000,
          ...(choice.op==='ask.manager' && {managerId:directionManager(ctx.agent)})};
      }
      const native=usableWorkspace && employeeSession;
      async function nativeTurn() {
        // Read older receipts only on recovery. A dropped socket response must
        // not post the same message or hire a second employee on resumption.
        const receipts=[];
        while (receipts.length<stepOffset(entry)) {
          const {entry:page}=await execute('journal.get',{id,offset:receipts.length,recentSteps});
          if (!page.steps.length) throw new Error('Missing recovery receipts.');
          receipts.push(...page.steps.slice(0,stepOffset(entry)-receipts.length));
        }
        receipts.push(...entry.steps);
        let interrupted;
        try {
          async function dispatch(choice) {
            const {state,result}=await perform(stepCount(entry),undefined,prepare(choice));
            if (state) {
              interrupted=state;
              lifetime.abort();
              signal.throwIfAborted();
            }
            return result;
          }
          const result=await runEmployeeTurn({session:employeeSession,workspace,signal,ctx,now,receipts,dispatch,
            options:{...hooks,remainingMs,settings:inferenceSettings(runtimeSettings,ctx.kind,inferenceActivity(ctx))},
            remaining:()=>settingRanges.maxSteps[1]-stepCount(entry),
            async checkManager(question) {
              const previous=directionManager(ctx.agent);
              await toolCommand('directory.list',{});
              if (previous!==directionManager(ctx.agent)) return managerChanged();
              return questionConflict(unit,execute,previous,question);
            },
            async finish(choice) {
              // No lease renewal or guidance check may race the final transaction.
              // The broker still validates the current lease and revisions on stage.
              await monitor.stop();
              signal.throwIfAborted();
              const {nextWakeAt}=choice.input;
              if (nextWakeAt!=null && nextWakeAt<=now()) choice.input.nextWakeAt=now()+1000;
              return dispatch(choice);
            }});
          onWakeAt(result.nextWakeAt);
          return 'worked';
        } catch (error) {
          if (interrupted) return interrupted;
          throw error;
        }
      }
      // Resolve the sole outstanding effect before granting a new model turn.
      // The same recovery works across a release or a rollback.
      const lastIndex=stepCount(entry)-1;
      const staged=stepAt(entry,lastIndex);
      if (staged?.result?.finished) {onWakeAt(staged.result.nextWakeAt);return 'worked';}
      if (staged && !staged.result) {
        const index=lastIndex;
        // The delivery is still open, so a staged agenda/reply transaction
        // never committed. A separate post may have. Keep its verified receipt
        // and ask for a fresh decision against the latest agenda.
        if (staged.decision.eventDriven && staged.decision.op==='reply') {
          // A pre-upgrade native reply was part of the closing transaction.
          // An open delivery proves it was never sent. Resume the assignment
          // instead of replaying the old implicit close.
          const result={superseded:true,error:'The previous reply did not commit. Reconsider it while resuming the request.'};
          entry=(await execute('journal.confirm',{id,index,result,recentSteps})).entry;
        } else if ((staged.agendaRevision ?? inboxes.originalRevision ?? agenda.revision)!==agenda.revision) {
          const receipt=inboxes.postReceipt?.index===index ? inboxes.postReceipt : null;
          if (!receipt && !['agenda.save','pass','reply'].includes(staged.decision.op)) {
            const saved=await deferFailedTurn(unit,entry,execute,id,{reason:'agenda_changed'});
            onWakeAt(saved.nextWakeAt);
            return 'deferred';
          }
          const result=receipt ?? {superseded:true,error:'Agenda changed. Reconsider this uncommitted decision using the current plan.'};
          entry=(await execute('journal.confirm',{id,index,result,recentSteps})).entry;
        } else {
          const {state,result}=await perform(index,staged);
          if (state) return state;
          if (result.finished) {onWakeAt(result.nextWakeAt);return 'worked';}
        }
      }
      async function staleGuidance() {
        if (!monitor.stale() && !(await execute('journal.guidance',turn)).stale) return false;
        await release(unit,execute);
        onWakeAt(now()+1000);
        return true;
      }
      if (native) {
        if (await staleGuidance()) return 'idle';
        return await nativeTurn();
      }

      // Restricted correspondence and installations on the prior runtime
      // still use the closed decision schema.
      let yieldReason, sawUnread=false;
      for (let index=stepCount(entry);index<limit;index++) {
        const inbox=monitor.currentInbox();
        const unread=inbox && Object.values(inbox.unread).some(count=>count>0);
        // A timer can yield without acknowledging an inbound delivery. A
        // claimed message instead keeps its token until a closing decision.
        if (unit.kind==='pulse' && index>0) {
          if (inbox?.urgent || (sawUnread && unread)) yieldReason='inbox';
          else if (remainingMs()<15_000) yieldReason='session';
          if (yieldReason) break;
        }
        sawUnread=unread;
        if (unit.kind!=='pulse' && index>0 && remainingMs()<15_000) {
          // Release the lease, not the pinned turn. The next pulse resumes
          // this same input with its receipts and a fresh execution window.
          await release(unit,execute);
          operationEvent('resident.yield',{agent_id:actor.id,work_id:id,reason:'session'});
          onWakeAt(now()+1000);
          return 'idle';
        }
        const remaining=limit-index;
        const allowed=remaining===1 ? ctx.allowed.filter(op=>terminal.includes(op)) : ctx.allowed;
        const steps=entry.steps.map(s=>({op:s.decision.op,input:s.decision.input,result:s.result}));
        const modelContext={...ctx,allowed,steps,remainingDecisions:remaining,now:now(),
          ...(inbox && {inbox}),...(stepOffset(entry) && {stepOffset:stepOffset(entry)}),
          ...(trusted && {remainingMs:remainingMs()})};
        // A reserved closing call after the action budget can only checkpoint
        // or communicate the result. Do not grant another native execution.
        if (index >= maxSteps || remainingMs()<15_000) delete modelContext.nativeWorkspace;
        // Native commands may run inside decide(), before journal.stage.
        // Recheck the owner's settings and SOUL at every SDK boundary.
        if (await staleGuidance()) return 'idle';
        const choice=checkCompanyDecision(await decide(modelContext,signal,{
          settings:inferenceSettings(runtimeSettings,ctx.kind,inferenceActivity(modelContext)),
          session,currentInbox:monitor.currentInbox,remainingMs,
          ...hooks}));
        monitor.progress();
        if (!allowed.includes(choice.op) || (choice.op==='agenda.save' && choice.input.reply && !ctx.allowed.includes('reply'))) throw new Error('Model selected an unavailable operation.');
        const {state,result}=await perform(index,undefined,prepare(choice));
        if (state) return state;
        if (result.finished) {onWakeAt(result.nextWakeAt);return 'worked';}
      }
      // A declined terminal action can exhaust the allowance. Preserve the
      // source and confirmed receipts so the next initiative can continue.
      const brief=unit.kind==='message' ? 'Chat '+unit.conversation.id+' / '+unit.message.id : unit.kind==='mail' ? 'Mail '+unit.mail.threadId+' / '+unit.mail.messageId : 'Personal agenda';
      const evidence=['turnId='+id,...entry.steps.map(({decision:{op},result},i)=>JSON.stringify({step:stepOffset(entry)+i+1,op,...pick(result,['id','messageId','conversationId','url','status','outcome','actionId','sessionId','error']),
        ...(result.employee && {employeeId:result.employee.id}),...(result.file && {path:result.file.path,version:result.file.version}),
        ...(result.project && {projectId:result.project.id}),...(result.handoff && {branch:result.handoff.branch,sha:result.handoff.sha})}).slice(0,500).toWellFormed()).slice(-15)];
      const continueAt=settings.autoContinue!==false ? now()+1000 : entry.steps.at(-1).decision.continueAt ?? now()+30_000;
      const reason=yieldReason==='inbox' ? 'New correspondence needs attention.' :
        yieldReason==='session' ? 'The work session is ending.' : 'The configured decision allowance was used.';
      operationEvent('resident.yield',{agent_id:actor.id,work_id:id,reason:yieldReason ?? 'allowance'});
      const fallback={op:'pass',input:{directionResolved:false},
        nextWakeAt:unit.kind==='pulse' ? continueAt : Math.min(personalTime(agenda) ?? Infinity,continueAt)};
      const saved=await checkpoint(unit,execute,digest(id,'continue'),fallback,{decision:'Continue work from '+brief+'.',
        reason:reason+' Inspect the receipts before continuing.',evidence});
      onWakeAt(saved.nextWakeAt);
      return 'worked';
    } catch (error) {
      if (!parentSignal?.aborted && error.code!=='MANAGER_DENIED') {
        const failed=await command('journal.fail',{id,attemptId:randomUUID(),kind:unit.kind,workId:String(source),recentSteps});
        const committed=failed.entry.steps.at(-1)?.result;
        if (committed?.finished) {onWakeAt(committed.nextWakeAt);return 'worked';}
        if (failed.entry.failures >= 3) {
          const saved=await deferFailedTurn(unit,failed.entry,command,id);
          onWakeAt(saved.nextWakeAt);
          return 'deferred';
        }
        try {await release(unit,command);} catch(releaseError) {if (![404,409].includes(releaseError.status)) throw releaseError;}
      }
      throw error;
    }
  }).then(state=>{completed=state==='worked';return state;}).finally(async()=>{
    lifetime.abort();
    try { await session.close?.(); }
    finally { await monitor?.close(completed ? 'completed' : 'interrupted'); }
  });
}

export async function runCompanyResident({ actor, execute:command, workerId, browse, signal, now = Date.now, onWorkspaceAccess,employeeSession,workspace,
  wait = (ms,s) => sleep(ms,undefined,{signal:s}), reportFailure = () => {}, onInbox,onCheckpoint,maintenanceWait }) {
  // A busy turn can lose its binding before the next nominal pulse.
  const execute = async (op,input,abortSignal) => {
    try {
      const result = await command(op,input,abortSignal);
      if (op === 'worker.heartbeat' && !result.active) await onWorkspaceAccess?.(false);
      return result;
    } catch (error) {
      if (error.code === 'MANAGER_DENIED' || error.code === 'BINDING_PENDING') await onWorkspaceAccess?.(false);
      throw error;
    }
  };
  const clock=inboxClock();
  let heartbeat = 0, failures = 0, cadence={pulseSeconds:15};
  const startupDeadline = now() + 30_000;
  let bound = false;
  while (!signal.aborted) {
    let delay = 30_000;
    try {
      let nextWakeAt;
      const started=now(), channels=clock.due(started,cadence);
      clock.checked(channels,started);
      const state = await runCompanyPulse({ actor,execute,workerId,browse,signal,now,channels,onInbox,onCheckpoint,maintenanceWait,pollClock:clock,employeeSession,workspace,
        nativeWorkspace:Boolean(workspace || process.env.PEROTTINO_WORKSPACE),
        onWakeAt:value=>{nextWakeAt=value;},
        onSettings:runtime=>{
          if (runtime?.settings) cadence=runtime.settings;
          return onWorkspaceAccess?.(runtime?.settings?.networkAccess === true);
        } });
      bound = true;
      // Recheck all channels after work to drain backlog. During idle time
      // polling alone neither invokes the model nor moves the personal timer.
      if (state!=='idle') clock.reset();
      const next=Math.min(clock.next(cadence),started+(cadence.configPollSeconds ?? 30)*1000,nextWakeAt ?? Infinity);
      delay=Math.min(heartbeatMs,Math.max(1000,next-now()));
      if (state === 'deferred' || now()+delay >= heartbeat) {
        const { active } = await execute('worker.heartbeat',{ summary:state,nextPulseAt:now()+delay },signal);
        if (!active) return;
        operationEvent('resident.heartbeat',{agent_id:actor.id,ecsTaskId:workerId.split('/').at(-1),status:state});
        heartbeat = now()+heartbeatMs;
      }
      failures = 0;
    } catch (error) {
      if (signal.aborted) return;
      clock.reset();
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
      delay = Math.min(300_000,2 ** Math.min(failures,9) * 1000);
    }
    try { await wait(delay,signal); } catch (error) { if (!signal.aborted) throw error; }
  }
}
