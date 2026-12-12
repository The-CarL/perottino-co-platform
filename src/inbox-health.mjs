import {eventRows} from './company-events.mjs';
import {operationFailure} from './telemetry.mjs';

// A transport error can arrive after the lease was committed. Only the holder
// of this attempt's random token may use it. Never skip to another channel
// when both the write and its verification are inconclusive.
const uncertain = new WeakSet();
export async function commitClaim(records,changes) {
  try { return await records.transact(changes); }
  catch (error) {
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

export async function pollChannel(records,actor,channel,claim) {
  try {return await claim();}
  catch(error) {
    if (error.code==='MANAGER_DENIED' || [401,403].includes(error.status)) throw error;
    operationFailure('work.failure',{agentId:actor,reason:'store'});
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
