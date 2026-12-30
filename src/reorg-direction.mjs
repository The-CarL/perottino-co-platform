import { eventRows } from './company-events.mjs';
import { isChiefExecutive } from './executive.mjs';

const routeKey = 'reorg:routes';
const manager = person => isChiefExecutive(person) ? 'owner' : person?.managerId;
const routeCheck = (actor,route) => ({
  pk:routeKey,sk:actor,expect:route?.version ?? null,checkOnly:true,value:null,
});

// Read the fence before resolving the manager. A move after either read must
// invalidate the transaction, including an employee's very first move.
export async function directionGuard(records,employee,actor,expectedManagerId) {
  const route=await records.get(routeKey,actor);
  const current=manager(await employee(actor));
  if (!current || current!==expectedManagerId || (route && current!==route.managerId))
    throw Object.assign(new Error('Your manager changed. Check the directory before asking for direction.'),
      {status:409,code:'MANAGER_CHANGED'});
  return routeCheck(actor,route);
}

// Use the original authored question only. Neither quoted history nor a
// manager's reply can become a message authored by the transferred employee.
async function questionText(conversations,actor,wait) {
  try {
    const {conversation}=await conversations.execute(actor,'conversations.get',wait);
    if (conversation.type!=='dm' || !conversation.members.includes(wait.managerId)) return;
    const {message}=await conversations.execute(actor,'messages.get',wait);
    if (message.senderId===actor && message.responders?.includes(wait.managerId)) return message.text;
  } catch (error) {
    if (![400,404].includes(error.status)) throw error;
  }
}

// A pulse may follow several moves or an unconfirmed earlier handoff. Re-read
// the live wait and route together on contention. Only the storage version
// advances here. The employee's plan, agenda revision and turn pins survive.
export async function handoffDirection({records,employee,actor,agenda,conversations,runId}) {
  if (!agenda?.waitingForDirection || !runId) return;
  for (let attempt=0;attempt<4;attempt++) {
    const route=await records.get(routeKey,actor);
    if (!route?.proposalId) return;
    const person=await employee(actor);
    const managerId=manager(person);
    if (person?.desiredState!=='active' || !managerId) return;
    if (managerId!==route.managerId) continue;
    const row=await records.get('agenda#'+actor,'current');
    const wait=row?.waitingForDirection;
    if (!wait || wait.managerId===managerId) return;
    const {pk,sk,version,...next}=row;
    const {proposalId}=route;
    const event={actor,employeeId:actor,managerId,proposalId,runId,agendaRevision:row.revision};
    const check=routeCheck(actor,route);
    const text=await questionText(conversations,actor,wait);
    if (!text) {
      // A broken historical reference cannot receive an answer. Retain the
      // personal reminder or wake an idle employee to reconsider the request.
      next.waitingForDirection=null;
      next.personalWakeAt ??= Date.now();
      next.nextWakeAt=next.personalWakeAt;
      if (next.waitEvidence===wait.messageId) {
        delete next.waitEvidence;
        delete next.waitOwner;
        delete next.waitReason;
        next.state='working';
        next.nextAction='The previous manager question could not be recovered. Check whether to ask your current manager.';
      }
      if (await records.transact([check,{pk,sk,expect:version,value:next},
        ...eventRows('agenda.direction_handoff',{...event,status:'failed',reasonCode:'question_unavailable'},
          [proposalId,wait.messageId,version])])) return;
      continue;
    }
    const {changes,conversationId,messageId,createdAt}=await conversations.reorgMessageWrites(records,{
      actor,recipients:[managerId],runId,proposalId,event:'handoff',text,requestId:'handoff:'+wait.messageId,at:new Date().toISOString(),
    });
    next.waitingForDirection={...wait,managerId,conversationId,messageId,askedAt:Date.parse(createdAt)};
    if (next.waitEvidence===wait.messageId) {
      next.waitEvidence=messageId;
      if (next.waitOwner===wait.managerId) next.waitOwner=managerId;
    }
    if (await records.transact([check,{pk,sk,expect:version,value:next},...changes,
      ...eventRows('agenda.direction_handoff',{...event,status:'succeeded',conversationId,messageId},messageId)])) return;
  }
  throw Object.assign(new Error('The reporting line or agenda changed during handoff.'),{status:409});
}
