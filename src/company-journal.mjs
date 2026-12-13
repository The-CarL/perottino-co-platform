import {createHash} from 'node:crypto';
import { paymentDecisionInput } from './payment-request-input.mjs';
import { knownActivityAction } from './telemetry.mjs';
import { eventRows } from './company-events.mjs';

const maxSteps = 6;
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
// A terminal step closes its delivery and agenda in one transaction. The same
// commit must also settle the journal, even if the worker loses the response.
export async function terminalReceiptWrites(records,actor,requestId,{id,index},result) {
  if (!/^[a-f0-9]{64}$/.test(id) || !Number.isInteger(index) || index<0 || index>=maxSteps ||
      createToolId(id,index)!==requestId) throw bad('Invalid terminal receipt.');
  const pk='JOURNAL#'+actor;
  const row=await records.get(pk,id);
  const entry=row?.entry;
  const step=entry?.steps[index];
  if (!step || index!==entry.steps.length-1 || !['agenda.save','ask.manager','pass','reply'].includes(step.decision.op))
    throw bad('Missing terminal decision.',409);
  if (step.result) throw bad('Terminal decision already confirmed.',409);
  if (step.agendaRevision!==undefined && step.agendaRevision!==result.revision-1)
    throw bad('The staged agenda decision belongs to an older revision.',409);
  step.result=result;
  entry.failures=entry.retryAt=0;
  return [{pk,sk:id,expect:row.version,value:{entry}},...toolEvent(actor,id,index,step,'succeeded',result)];
}

// Private to the bound worker. Model decisions are durable before any external
// write. Results contain only bounded, projected receipts, never credentials.
export function makeCompanyJournal({ records, decisionChecks, now = Date.now }) {
  return { async execute(actor, op, input = {}) {
    const id = typeof actor === 'string' ? actor : actor?.id;
    if (!id || id === 'owner') throw bad('Worker identity required.', 403);
    if (!/^[a-f0-9]{64}$/.test(input.id ?? '')) throw bad('Invalid journal ID.');
    const pk = 'JOURNAL#' + id;
    const sk = input.id;
    for (let attempt = 0; attempt < 8; attempt++) {
      const row = await records.get(pk, sk);
      const entry = row?.entry ?? { steps: [], failures: 0, retryAt: 0 };
      if (op === 'journal.get') return { entry };
      const next = structuredClone(entry);
      const events = [];
      let checks = [];
      if (op === 'journal.fail') {
        if (typeof input.attemptId !== 'string' || input.attemptId.length > 100) throw bad('Invalid attempt.');
        if (next.lastAttempt === input.attemptId || next.steps.at(-1)?.result?.finished) return { entry };
        next.lastAttempt = input.attemptId;
        next.failures++;
        next.retryAt = now() + Math.min(300_000, 2000 * 2 ** Math.min(8, next.failures));
        if (next.failures===3) {
          const index=next.steps.findIndex(step=>!Object.hasOwn(step,'result'));
          if (index>=0) events.push(...toolEvent(id,sk,index,next.steps[index],'unknown'));
        }
        if (next.failures === 3 && ['plan','close','task','review','blocker'].includes(input.kind)) {
          const resource = ['plan','close'].includes(input.kind) ? 'goal' : 'task';
          events.push(...eventRows(resource + '.worker_failed', { actor:id, [resource+'Id']:input.workId,
            status:'failed', reasonCode:'retry_limit' },'worker-failure-'+input.id));
        }
      } else {
        const { index } = input;
        if (!Number.isInteger(index) || index < 0 || index >= maxSteps) throw bad('Invalid step.');
        if (op === 'journal.stage') {
          const prior=entry.steps[index];
          // Completed receipts survive guidance changes. An unresolved step
          // needs a fresh authorization even though it produces no new event.
          if (prior?.result) return { entry };
          checks=await decisionChecks(actor,input);
          if (!checks) return {stale:true};
          const {ownerVersion,soulVersion}=input.guidance;
          if (prior) {
            if (prior.guidance?.ownerVersion!==ownerVersion || prior.guidance?.soulVersion!==soulVersion ||
                (prior.agendaRevision!==undefined && prior.agendaRevision!==input.expectedRevision)) return {stale:true};
            if (await records.transact([{pk,sk,expect:row.version,checkOnly:true,value:null},...checks])) return {entry};
            continue;
          }
          if (index !== entry.steps.length || (index > 0 && !Object.hasOwn(entry.steps[index - 1], 'result'))) throw bad('Step is not ready.', 409);
          if (!input.decision || typeof input.decision.op !== 'string' || Buffer.byteLength(JSON.stringify(input.decision)) > 20_000) throw bad('Invalid decision.');
          const {op:action,input:details}=input.decision;
          const decision=action.startsWith('payment.') ? {op:action,input:paymentDecisionInput(action,details)} : input.decision;
          const step={decision,agendaRevision:input.expectedRevision,guidance:{ownerVersion,soulVersion}};
          next.steps.push(step);
          events.push(...toolEvent(id,sk,index,step,'started'));
        } else if (op === 'journal.confirm') {
          if (!entry.steps[index]) throw bad('Step has not been staged.', 409);
          if (Object.hasOwn(entry.steps[index], 'result')) return { entry };
          if (!input.result || Buffer.byteLength(JSON.stringify(input.result)) > 24_000) throw bad('Invalid receipt.');
          next.steps[index].result = input.result;
          events.push(...toolEvent(id,sk,index,next.steps[index],input.result.outcome==='unknown' ? 'unknown' : input.result.error ? 'failed' : 'succeeded',input.result));
          next.failures = 0;
          next.retryAt = 0;
        } else throw bad('Unknown journal command.', 404);
      }
      if (await records.transact([{ pk, sk, expect: row?.version ?? null, value: { entry: next } },...events,...checks])) return { entry: next };
    }
    throw bad('Concurrent worker journal update.', 503);
  } };
}
