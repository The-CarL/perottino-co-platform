import { setTimeout as sleep } from 'node:timers/promises';
import { operationEvent, operationFailure } from './telemetry.mjs';

export const leaseMs = 300_000;
export const heartbeatMs = 120_000;
const channels = { dm:'pulseSeconds', group:'groupPollSeconds', mail:'emailPollSeconds' };

// Keep independent deadlines. Checking a fast mailbox must not postpone a
// slower mailbox, nor should a reminder create a second polling loop.
export function inboxClock() {
  const last = new Map();
  function deadline(name,settings) {
    const interval = settings[channels[name]] ?? settings.pulseSeconds ?? 15;
    return (last.get(name) ?? -Infinity) + interval*1000;
  }
  return {
    due: (time,settings) => Object.keys(channels).filter(name=>deadline(name,settings)<=time),
    checked: (names,time) => names.forEach(name=>last.set(name,time)),
    next: settings => Math.min(...Object.keys(channels).map(name=>deadline(name,settings))),
    reset: () => last.clear(),
  };
}

export function personalTime(agenda) {
  return Object.hasOwn(agenda,'personalWakeAt') ? agenda.personalWakeAt : agenda.nextWakeAt;
}

// A legacy checkpoint cannot distinguish a requested deadline from automatic
// standby. Honor either once on cutover. A missing deadline never creates work.
export function nativePulseDue(agenda,nowMs) {
  return Number.isSafeInteger(agenda.nextWakeAt) && agenda.nextWakeAt<=nowMs;
}

// Only consume the timer being served. In particular a DM can arrive during
// an outage, while a different reminder is overdue and still needs attention.
export function nativeReminders(unit,choice,time) {
  const cancel=['agenda.save','pass'].includes(choice.op) && choice.input.cancelReminder;
  const personal=unit.timer==='personal' || cancel ? null : personalTime(unit.agenda) ?? null;
  const manager=unit.timer==='direction' || unit.directionDue ? null : unit.agenda.waitingForDirection?.checkAt ?? null;
  const requested=choice.input.nextWakeAt;
  if (requested!=null && (!Number.isSafeInteger(requested) || requested<=time || requested>8640000000000000))
    throw Object.assign(new Error('Choose a future reminder time in epoch milliseconds.'),{status:400});
  // A clarification starts a fresh wait, independent of the previous question.
  if (choice.op==='ask.manager')
    return {nextWakeAt:personal,nextCheckAt:requested ?? null};
  return {nextWakeAt:requested ?? personal,nextCheckAt:manager};
}

export function reminders(unit,choice,time) {
  const {initiativeSeconds=120,dependencySeconds=120,standbySeconds=900,autoContinue=true}=unit.runtime.settings;
  const normal=time+initiativeSeconds*1000;
  const requested=choice.input.nextWakeAt===undefined ? undefined : Math.max(time+5_000,choice.input.nextWakeAt);
  const manager=unit.timer==='direction' && choice.op==='ask.manager';
  const existing=unit.timer==='personal' ? null : personalTime(unit.agenda);
  let nextWakeAt=(manager ? undefined : requested) ?? existing ?? normal;
  // An unrelated delivery (including an external email) leaves the employee's
  // personal deadline intact. Only a fresh plan or a personal timer resets it.
  const state=choice.input.state ?? (unit.timer==='personal' && choice.op!=='ask.manager' ? unit.agenda.state : undefined);
  if (state==='working' && autoContinue) {
    const stalled=unit.agenda.signals?.some(s=>s==='unchanged_work'||s==='repeated_failure') &&
      (!choice.input.nextAction || unit.agenda.nextAction===choice.input.nextAction);
    nextWakeAt=stalled ? normal : time+1000;
  } else if (state==='waiting') {
    const unchanged=unit.agenda.signals?.includes('repeated_wait') &&
      (!choice.input.waitEvidence || unit.agenda.waitEvidence===choice.input.waitEvidence);
    const check=time+dependencySeconds*1000;
    nextWakeAt=unchanged ? check : Math.min(requested ?? Infinity,check);
  } else if (state==='standby') {
    const backoff=initiativeSeconds*2**Math.min(16,unit.agenda.standbyCount ?? 0);
    nextWakeAt=requested ?? time+Math.min(standbySeconds,backoff)*1000;
  }
  return {nextWakeAt,...((unit.timer==='direction' || unit.directionDue) &&
    {nextCheckAt:(manager ? requested : undefined) ?? time+dependencySeconds*1000})};
}

// Maintenance is private to one already running employee. It never claims a
// second delivery, acknowledges mail, starts a model or schedules another task.
export function watchTurn({actor,workerId,turn,command,signal,abort,settings,now,workspace,trusted,pollClock,
  onInbox,onCheckpoint,wait=(ms,signal)=>sleep(ms,undefined,{signal})}) {
  const stop=new AbortController();
  const live=AbortSignal.any([signal,stop.signal]);
  const jobs=[];
  const identity={agent_id:actor.id,work_id:turn.id};
  const call=(op,input)=>command(op,input,AbortSignal.any([live,AbortSignal.timeout(20_000)]));
  const started=now();
  let stale=false, inbox, lastProgress=started;
  const activeCommands=new Set();
  const partial={}, detected=new Set();
  function repeat(delay,action,immediate=false) {
    jobs.push((async()=>{
      try {
        if (immediate) await action();
        while (!live.aborted) {
          await wait(delay(),live);
          if (!live.aborted) await action();
        }
      } catch(error) {
        if (!live.aborted) abort(error);
      }
    })());
  }
  let committing;
  async function snapshot(reason,required=false) {
    if (!workspace || !trusted || !onCheckpoint) return;
    try {
      const deadline=AbortSignal.timeout(30_000);
      const revision=await onCheckpoint({employeeId:actor.id,turnId:turn.id,reason,settings,
        signal:required ? AbortSignal.any([signal,deadline]) : deadline});
      if (required && (!Number.isSafeInteger(revision) || revision<0))
        throw Object.assign(new Error('Unconfirmed workspace checkpoint.'),{status:503});
      return revision;
    } catch (error) {
      if (error.code==='MANAGER_DENIED') throw error;
      operationFailure('resident.checkpoint',{...identity,httpStatus:error.status,
        reason:error.status===409 ? 'conflict' : [413,422].includes(error.status) ? 'rejected' : 'checkpoint_unavailable'});
      if (required) throw error;
    }
  }
  if (workspace || pollClock) {
    repeat(()=>heartbeatMs,async()=>{
      const {active}=await call('worker.heartbeat',{summary:'busy',nextPulseAt:now()+heartbeatMs});
      if (!active) throw Object.assign(new Error('Inactive employee binding.'),{code:'MANAGER_DENIED'});
      operationEvent('resident.heartbeat',{...identity,ecsTaskId:workerId.split('/').at(-1),status:'busy'});
    },true);
    if (workspace && onCheckpoint) repeat(()=>(settings.checkpointSeconds ?? 60)*1000,()=>snapshot('periodic'));
  }
  if (turn.source.channel!=='timer') {
    // Independent of heartbeat and snapshots. Stop the model on lease loss.
    repeat(()=>60_000,async()=>{
      const {expiresAt}=await call('worker.renew',{id:turn.id,source:turn.source,leaseMs});
      if (!(expiresAt>now())) throw Object.assign(new Error('Delivery renewal failed.'),{status:409});
    });
  }
  if (trusted) {
    repeat(()=>(settings.configPollSeconds ?? 30)*1000,async()=>{
      if (turn.guidance && !stale) stale=(await call('journal.guidance',turn)).stale;
    });
    if (settings.inboxAwareness!==false) {
      if (workspace) onInbox?.({active:true,turnId:turn.id});
      const clock=pollClock ?? inboxClock();
      if (!pollClock) clock.checked(Object.keys(channels),started);
      repeat(()=>Math.max(1,clock.next(settings)-now()),async()=>{
        const checkedAt=now(), due=clock.due(checkedAt,settings);
        if (!due.length) return;
        clock.checked(due,checkedAt);
        let result;
        try {
          result=await call('worker.peek',{channels:due});
        } catch(error) {
          if (error.code==='MANAGER_DENIED' || live.aborted) throw error;
          result={unavailable:due};
        }
        if (live.aborted) return;
        if (result.unavailable?.length) operationFailure('resident.inbox',{...identity,reason:'service_unavailable'});
        for (const name of due) {
          partial[name]={unread:result.unread?.[name] ?? 0,
            messages:(result.messages ?? []).filter(m=>m.channel===name),
            unavailable:result.unavailable?.includes(name),more:result.more,checkedAt};
        }
        const messages=Object.values(partial).flatMap(x=>x.messages);
        inbox={turnId:turn.id,checkedAt,messages,urgent:messages.some(m=>m.urgent),
          unread:Object.fromEntries(Object.keys(partial).map(k=>[k,partial[k].unread])),
          unavailable:Object.keys(partial).filter(k=>partial[k].unavailable),
          more:Object.values(partial).some(x=>x.more)};
        if (workspace) onInbox?.(inbox);
        // A poll is not a read. Record only newly noticed priority items,
        // without blocking the independent lease renewal loop.
        if (workspace && onInbox) await Promise.all(messages.filter(m=>m.urgent && !detected.has(m.messageId)).slice(-3).map(async m=>{
          try {
            const result=await call('worker.presented',{action:'detect',turnId:turn.id,messageId:m.messageId});
            if (result?.recorded) detected.add(m.messageId);
          } catch { /* A later poll can retry. */ }
        }));
      });
    }
  }
  const inactivity=(settings.inactivitySeconds ?? 300)*1000;
  if (settings.inactivityRecovery!==false) {
    repeat(()=>Math.min(inactivity,15_000),async()=>{
      if (now()-lastProgress<inactivity || activeCommands.size) return;
      operationFailure('resident.inactive',{...identity,reason:'timeout'});
      throw new DOMException('No employee model progress.','TimeoutError');
    });
  }
  async function stopWatching() {
    if (!stop.signal.aborted) {
      stop.abort();
      onInbox?.(null);
    }
    await Promise.all(jobs);
  }
  return {
    stop:stopWatching,
    // Drain periodic writes before recording this revision in a delivery
    // receipt. A failed save leaves the delivery open for journal recovery.
    commit() {
      return committing ??= stopWatching().then(()=>{
        signal.throwIfAborted();
        return snapshot('completed',true);
      });
    },
    currentInbox:()=>inbox,
    stale:()=>stale,
    progress(event) {
      lastProgress=now();
      // Only a live shell command can suspend inactivity recovery.
      if (event?.kind!=='native.shell') return;
      if (event.status==='started') activeCommands.add(event.itemId);
      else activeCommands.delete(event.itemId);
    },
    async close(reason) {
      await stopWatching();
      if (!committing) await snapshot(reason);
    },
  };
}
