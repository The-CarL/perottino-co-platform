import {createHash} from 'node:crypto';
import { paymentDecisionInput } from './payment-request-input.mjs';
import { knownActivityAction } from './telemetry.mjs';
import { eventRows } from './company-events.mjs';
import { settingRanges } from './company-settings.mjs';

const maxSteps=settingRanges.maxSteps[1];
const stepKey=index=>String(index).padStart(3,'0');
const history=(actor,id)=>'JOURNAL-STEPS#'+actor+'#'+id;
const createToolId=(turnId,index)=>createHash('sha256').update(JSON.stringify([turnId,index])).digest('hex');

function bad(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function toolEvent(actor,turnId,index,step,status,result={}) {
  const {decision:{op:action},guidance}=step;
  const receipt=result.handoff??result.review??result.merge??{};
  const reference=(value,shape)=>typeof value==='string' && shape.test(value) ? value : undefined;
  const sha=receipt.sha??receipt.commitSha;
  return eventRows('tool.executed',{actor,employeeId:actor,turnId,status,guidance,...(knownActivityAction(action) && {action}),
    itemId:createToolId(turnId,index),projectId:reference(receipt.projectId??result.project?.id,/^p-[a-f0-9]{32}$/),
    commitSha:reference(sha,/^[a-f0-9]{40}$/),
    prNumber:Number.isSafeInteger(receipt.pr?.number??receipt.prNumber) ? receipt.pr?.number??receipt.prNumber : undefined,
    conversationId:reference(result.conversationId,/^c-[a-f0-9]{40}$/),messageId:reference(result.messageId,/^(?:m-[a-f0-9]{40}|[a-f0-9]{64})$/),
    threadId:reference(result.threadId,/^[a-f0-9]{64}$/),fileSha256:reference(result.file?.sha256,/^[a-f0-9]{64}$/),
    fileVersion:Number.isSafeInteger(result.file?.version) ? result.file.version : undefined},
    [turnId,index,status]);
}

// A header owns one outstanding decision, its absolute cursor and retry state.
// Confirmed decisions are immutable, so a header snapshot and strongly
// consistent range read are sufficient even if another worker advances it.
// Old headers (no count) carried up to six steps. Migrate their confirmed
// prefix in the first successful write, without replaying any tool events.
function open(row) {
  const entry=row ? structuredClone(row.entry) : {steps:[],count:0,failures:0,retryAt:0};
  if (entry.count!==undefined) return {entry};
  const count=entry.steps.length;
  const last=entry.steps.at(-1);
  const steps=last && !last.result ? [last] : [];
  return {entry:{...entry,count,steps,...(last?.result?.finished && {finished:true})},
    legacy:entry.steps.slice(0,count-steps.length)};
}

function settle(entry,result) {
  entry.steps[0].result=result;
  // Reads and intermediate actions in a streamed turn are not evidence that
  // the employee recovered and finished the delivery. Keep its retry budget.
  entry.retryAt=0;
  if (result.finished || !entry.steps[0].decision.eventDriven) entry.failures=0;
  if (result.finished) entry.finished=true;
}

function writes(actor,id,row,{entry,legacy=[]}) {
  const archive=(step,index)=>({pk:history(actor,id),sk:stepKey(index),expect:null,value:{step}});
  const receipts=legacy.map(archive);
  const pending=entry.steps[0];
  if (pending?.result) {
    receipts.push(archive(pending,entry.count-1));
    entry={...entry,steps:[]};
  }
  return [{pk:'JOURNAL#'+actor,sk:id,expect:row?.version ?? null,value:{entry}},...receipts];
}

// Routine calls get the newest decisions, always including any unresolved
// action. Explicit inspection reads forward from an absolute offset. Bound
// both row count and serialized bytes even for large browser or file results.
async function page(records,actor,id,{entry,legacy},limit,offset) {
  const end=offset===undefined ? entry.count : Math.min(entry.count,offset+limit);
  let start=offset ?? Math.max(0,end-limit);
  // Keep the just-written step in memory for the response. In particular,
  // staging and confirming the first step never require a second read.
  const archived=entry.count-entry.steps.length;
  const size=Math.min(archived,end)-start;
  let steps=[];
  if (size>0) {
    if (legacy) steps=legacy.slice(start,start+size);
    else {
      const {items}=await records.list(history(actor,id),{limit:size,after:start ? stepKey(start-1) : undefined});
      if (items.length!==size || items.some((row,i)=>row.sk!==stepKey(start+i) || !row.step?.result))
        throw bad('Incomplete journal history.',503);
      steps=items.map(row=>row.step);
    }
  }
  if (end>archived && start<end) steps.push(entry.steps[0]);
  const sizes=steps.map(step=>Buffer.byteLength(JSON.stringify(step))+1);
  let bytes=sizes.reduce((a,b)=>a+b,0);
  while (bytes>220_000 && steps.length>1) {
    if (offset===undefined) { bytes-=sizes.shift(); steps.shift(); start++; }
    else { bytes-=sizes.pop(); steps.pop(); }
  }
  return {entry:{...entry,offset:start,steps}};
}

// A terminal step closes its delivery and agenda in one transaction. The same
// commit must also settle the journal, even if the worker loses the response.
export async function terminalReceiptWrites(records,actor,requestId,{id,index},result) {
  if (!/^[a-f0-9]{64}$/.test(id) || !Number.isInteger(index) || index<0 || index>=maxSteps ||
      createToolId(id,index)!==requestId) throw bad('Invalid terminal receipt.');
  const row=await records.get('JOURNAL#'+actor,id);
  const journal=open(row);
  const step=journal.entry.steps[0];
  if (!step || index!==journal.entry.count-1 || !['agenda.save','ask.manager','pass','reply'].includes(step.decision.op))
    throw bad('Missing terminal decision.',409);
  if (step.agendaRevision!==undefined && step.agendaRevision!==result.revision-1)
    throw bad('The staged agenda decision belongs to an older revision.',409);
  settle(journal.entry,result);
  return [...writes(actor,id,row,journal),...toolEvent(actor,id,index,step,'succeeded',result)];
}

// Private to the bound worker. Model decisions are durable before any external
// write. Results contain only bounded, projected receipts, never credentials.
export function makeCompanyJournal({ records, decisionChecks, now = Date.now }) {
  return { async execute(actor, op, input = {}) {
    const id = typeof actor === 'string' ? actor : actor?.id;
    if (!id || id === 'owner') throw bad('Worker identity required.', 403);
    if (!/^[a-f0-9]{64}$/.test(input.id ?? '')) throw bad('Invalid journal ID.');
    const {recentSteps=20,offset}=input;
    if (!Number.isInteger(recentSteps) || recentSteps<1 || recentSteps>settingRanges.recentSteps[1] ||
        (offset!==undefined && (op!=='journal.get' || !Number.isInteger(offset) || offset<0 || offset>=maxSteps)))
      throw bad('Invalid journal page.');
    const pk = 'JOURNAL#' + id;
    const sk = input.id;
    const read=(journal,start)=>page(records,id,sk,journal,recentSteps,start);
    for (let attempt = 0; attempt < 8; attempt++) {
      const row = await records.get(pk, sk);
      const journal=open(row);
      const {entry}=journal;
      if (op === 'journal.get') return read(journal,offset);
      const pending=entry.steps[0];
      const events = [];
      let checks = [];
      if (op === 'journal.fail') {
        if (typeof input.attemptId !== 'string' || input.attemptId.length > 100) throw bad('Invalid attempt.');
        if (entry.lastAttempt === input.attemptId || entry.finished) return read(journal);
        entry.lastAttempt = input.attemptId;
        entry.failures++;
        entry.retryAt = now() + Math.min(300_000, 2000 * 2 ** Math.min(8, entry.failures));
        if (['mail','message','pulse'].includes(input.kind)) events.push(...eventRows('turn.interrupted',{
          actor:id,employeeId:id,turnId:sk,status:'interrupted',reasonCode:entry.failures>=3 ? 'retry_limit' : 'retry_pending',
        },[sk,input.attemptId]));
        if (entry.failures===3 && pending) events.push(...toolEvent(id,sk,entry.count-1,pending,'unknown'));
        if (entry.failures === 3 && ['plan','close','task','review','blocker'].includes(input.kind)) {
          const resource = ['plan','close'].includes(input.kind) ? 'goal' : 'task';
          events.push(...eventRows(resource + '.worker_failed', { actor:id, [resource+'Id']:input.workId,
            status:'failed', reasonCode:'retry_limit' },'worker-failure-'+input.id));
        }
      } else {
        const { index } = input;
        if (!Number.isInteger(index) || index < 0 || index >= maxSteps) throw bad('Invalid step.');
        if (!['journal.stage','journal.confirm'].includes(op)) throw bad('Unknown journal command.', 404);
        // An older request may be retried even after it left the recent window.
        // Return its actual receipt without authorizing another write.
        if (index<entry.count-entry.steps.length) return read(journal,index===entry.count-1 ? undefined : index);
        if (op === 'journal.stage') {
          if (entry.finished || index!==entry.count-entry.steps.length) throw bad('Step is not ready.',409);
          checks=await decisionChecks(actor,input);
          if (!checks) return {stale:true};
          const {ownerVersion,soulVersion}=input.guidance;
          if (pending) {
            if (pending.guidance?.ownerVersion!==ownerVersion || pending.guidance?.soulVersion!==soulVersion ||
                (pending.agendaRevision!==undefined && pending.agendaRevision!==input.expectedRevision)) return {stale:true};
            if (await records.transact([{pk,sk,expect:row.version,checkOnly:true,value:null},...checks])) return read(journal);
            continue;
          }
          if (!input.decision || typeof input.decision.op !== 'string' || Buffer.byteLength(JSON.stringify(input.decision)) > 20_000) throw bad('Invalid decision.');
          const {op:action,input:details}=input.decision;
          const decision=action.startsWith('payment.') ? {op:action,input:paymentDecisionInput(action,details),
            ...(input.decision.eventDriven && {eventDriven:true})} : input.decision;
          const step={decision,agendaRevision:input.expectedRevision,guidance:{ownerVersion,soulVersion}};
          entry.steps.push(step);
          entry.count++;
          events.push(...toolEvent(id,sk,index,step,'started'));
        } else {
          if (!pending || index!==entry.count-1) throw bad('Step has not been staged.',409);
          if (!input.result || Buffer.byteLength(JSON.stringify(input.result)) > 24_000) throw bad('Invalid receipt.');
          const status=input.result.outcome==='unknown' ? 'unknown' : input.result.error ? 'failed' : 'succeeded';
          // The third failed attempt already recorded an unknown outcome.
          if (status!=='unknown' || entry.failures<3) events.push(...toolEvent(id,sk,index,pending,status,input.result));
          settle(entry,input.result);
        }
      }
      const changes=writes(id,sk,row,journal);
      if (await records.transact([...changes,...events,...checks])) return read(journal);
    }
    throw bad('Concurrent worker journal update.', 503);
  } };
}
