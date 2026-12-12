import {retirementKey} from './company-governance.mjs';
import {eventRows} from './company-events.mjs';
import {retireMailDeliveries} from './company-mail.mjs';
import {retireChatDeliveries} from './conversations.mjs';
import {operationFailure} from './telemetry.mjs';

const pending='governance:retirements';
async function settle(records,store,row) {
  const {pk,sk,version,actor,requestId,root,affected,at,turnId,eventsDone,after,chatDone,mailOffset=0}=row;
  // A large tree may still be finishing a second transaction, managers last.
  if (root && (await store.employee(root))?.desiredState!=='fired') return;
  if (!eventsDone) {
    for(let i=0;i<affected.length;i+=20) {
      const batch=affected.slice(i,i+20).flatMap(employeeId=>{
        const report=employeeId!==root;
        return eventRows('employee.fired',{actor,employeeId,status:'fired',turnId,...(report && {resourceId:root})},
          report ? [requestId,employeeId] : requestId,at);
      });
      if(!await records.transact(batch) && !await records.get(batch[0].pk,batch[0].sk))
        throw new Error('Retirement activity is pending.');
    }
  }
  const chat=chatDone ? {} : await retireChatDeliveries(records,affected,{after});
  let offset=mailOffset;
  const end=Math.min(offset+8,affected.length);
  const done=await Promise.all(affected.slice(offset,end).map(employeeId=>retireMailDeliveries(records,employeeId)));
  offset+=done.includes(false)?done.indexOf(false):done.length;
  const value=chat.next || offset<affected.length
    ? {actor,requestId,root,affected,at,...(turnId && {turnId}),eventsDone:true,mailOffset:offset,
      ...(chat.next?{after:chat.next}:{chatDone:true})} : null;
  await records.transact([{pk,sk,expect:version,value}]);
}
export async function finishRetirementEffects(records,store,actor,requestId) {
  const row=await records.get(pending,retirementKey(actor,requestId));
  if (row) await settle(records,store,row);
}
export async function repairRetirements(records,store) {
  if (!records?.list || !store.listEmployees) return;
  // Backfill pre-upgrade fired employees once, without inventing audit entries.
  const marker='retired-deliveries-v1';
  if (!await records.get('maintenance',marker)) {
    const old=(await store.listEmployees()).filter(person=>person.desiredState==='fired').map(person=>person.id);
    // Batch independently so even a large historical directory can be upgraded.
    for(let i=0;i<old.length;i+=100) {
      const sk=marker+'-'+i;
      if(!await records.get(pending,sk)) await records.transact([{pk:pending,sk,expect:null,
        value:{actor:'owner',requestId:marker,root:null,affected:old.slice(i,i+100),at:Date.now(),eventsDone:true}}]);
    }
    await records.transact([{pk:'maintenance',sk:marker,expect:null,value:{count:old.length}}]);
  }
  const cursor=await records.get('maintenance','retired-deliveries-cursor');
  const page=await records.list(pending,{limit:4,after:cursor?.after});
  // Move on even when an earlier job times out. Pending work is still
  // discoverable when the next sweep wraps to the beginning.
  if(page.next || cursor) await records.transact([{pk:'maintenance',sk:'retired-deliveries-cursor',
    expect:cursor?.version ?? null,value:page.next?{after:page.next}:null}]);
  await Promise.all(page.items.map(async row=>{
    try {await settle(records,store,row);}
    catch { operationFailure('factory.reconcile',{action:'retry',reason:'store'}); }
  }));
}
