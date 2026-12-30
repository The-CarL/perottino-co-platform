import {eventRows} from './company-events.mjs';
import {operationFailure} from './telemetry.mjs';

// A transport error can arrive after the lease was committed. Only the holder
// of this attempt's random token may use it. Never skip to another channel
// when both the write and its verification are inconclusive.
const uncertain = new WeakSet();
export async function commitClaim(records,changes) {
  try { return await records.transact(changes); }
  catch (error) {
    if (error.code==='MANAGER_DENIED' || [401,403].includes(error.status)) throw error;
    const claim=changes.find(change=>change.value?.token);
    if (claim) {
      try {
        const row=await records.get(claim.pk,claim.sk);
        if (row?.token===claim.value.token) return true;
      } catch { /* surface the first error */ }
    }
    const failure=new Error('Delivery claim outcome is unknown.',{cause:error});
    uncertain.add(failure);
    throw failure;
  }
}

// Persist changes only. A health read or write must never change the result
// of a lease acquisition, including one which has already committed.
async function observe(records,actor,channel,status) {
  const pk='inbox-health#'+(channel==='inbox'?'chat':'mail');
  try {
    const old=await records.get(pk,actor);
    if(old?.status===status)return;
    const at=Date.now();
    const changes=[{pk,sk:actor,expect:old?.version??null,value:{status,at}}];
    if(old && status==='available')changes.push(...eventRows('inbox.recovered',
      {actor,employeeId:actor,action:channel,status:'succeeded'},[channel,old.version],at));
    await records.transact(changes);
  } catch { operationFailure('work.failure',{agentId:actor,reason:'store'}); }
}

export async function pollChannel(records,actor,channel,claim) {
  try {
    const result=await claim();
    await observe(records,actor,channel,'available');
    return result;
  } catch(error) {
    if (error.code==='MANAGER_DENIED' || [401,403].includes(error.status)) throw error;
    operationFailure('work.failure',{agentId:actor,reason:'store'});
    await observe(records,actor,channel,uncertain.has(error)?'uncertain':'delayed');
    // Coalesce a sustained outage. A failed activity write must not make the
    // employee's other inbox unavailable.
    try {
      await records.transact(eventRows('inbox.unavailable',{actor,employeeId:actor,status:'failed',action:channel,
        reasonCode:uncertain.has(error)?'claim_unknown':'poll_failed'},[channel,Math.floor(Date.now()/300000)]));
    } catch { /* the worker log also records this incident */ }
    if (uncertain.has(error)) throw error;
    return {unavailable:true};
  }
}

// Batch by partition for the owner only. The normal directory read on every
// employee turn should never load the company's pending action references.
async function byEmployee(records,pk) {
  try {
    const rows=new Map();
    let after;
    do {
      const page=await records.list(pk,{limit:100,after});
      for(const row of page.items)rows.set(row.sk,row);
      after=page.next;
    } while(after);
    return rows;
  } catch {return null;}
}

export async function directoryHealth(records,agents,profiles,loadStopPending) {
  const [chat,mail,holds,pending]=await Promise.all([
    byEmployee(records,'inbox-health#chat'),byEmployee(records,'inbox-health#mail'),
    byEmployee(records,'browser-holds'),
    loadStopPending ? Promise.resolve().then(loadStopPending).catch(()=>null) : undefined,
  ]);
  for(const [i,agent] of agents.entries()) {
    const {id,desiredState,pulseState}=agent;
    let compute=desiredState==='active' ? pulseState??'unknown' : desiredState;
    if (loadStopPending) {
      if (profiles[i].taskArn || pending?.has(id))compute='stop_pending';
      else if (pending===null)compute='unknown';
      else if(desiredState==='active')compute='suspended';
    } else if (profiles[i].taskArn && desiredState!=='active')compute='stop_pending';
    const hold=holds?.get(id);
    const unresolved=hold ? [{
      employeeId:id,sessionId:hold.sessionId,actionId:hold.actionId,op:hold.op,at:hold.at,
      outcome:'unknown',...(hold.busyUntil>Date.now() && {busyUntil:hold.busyUntil}),
    }] : holds ? [] : null;
    const unavailable=[pulseState==='unavailable'&&compute!=='suspended'&&'Pulse',!chat&&'Chat',!mail&&'Mail',!holds&&'Browsers',pending===null&&'Shutdown'].filter(Boolean);
    agent.health={compute,chat:chat?.get(id)?.status??'unknown',mail:mail?.get(id)?.status??'unknown',unresolved,
      ...(unavailable.length&&{unavailable})};
  }
}
