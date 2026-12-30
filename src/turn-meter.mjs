import { createHash, randomUUID } from 'node:crypto';
import { openCodexTraces } from './codex-traces.mjs';

// A receipt is stable across exporter redelivery. Neither the raw thread nor
// the provider turn ID belongs in the ledger, activity stream or log.
function receipt({threadId,turnId}) {
  const hash=createHash('sha256').update('codex-turn-v1/'+threadId+'/'+turnId).digest('hex');
  return [hash.slice(0,8),hash.slice(8,12),hash.slice(12,16),hash.slice(16,20),hash.slice(20,32)].join('-');
}

// Pseudonym shared by the SDK callback and the metered helper. Never export a
// provider thread ID, the assignment, result or collaboration state.
export function helperRef(threadId) {
  if (typeof threadId==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(threadId))
    return createHash('sha256').update('helper-v1/'+threadId).digest('hex').slice(0,24);
}

const fields=['input_tokens','output_tokens','cached_input_tokens','cache_write_input_tokens','reasoning_output_tokens'];
// The pinned CLI reports a cumulative parent summary on resume. Falling back
// to the full summary would charge every preceding decision again.
function difference(current,previous) {
  const usage={};
  for (const key of fields) {
    const next=current?.[key], prior=previous===null ? 0 : previous?.[key];
    if (Number.isSafeInteger(next) && Number.isSafeInteger(prior) && prior>=0 && next>=prior)
      usage[key]=next-prior;
  }
  if (usage.input_tokens===undefined || usage.output_tokens===undefined) return;
  return usage;
}

export async function openTurnMeter(traces) {
  traces??=await openCodexTraces();
  let previous=null, helpers, expected, failed, incomplete;
  const seen=new Set();
  return {
    config:traces.config, close:traces.close,
    begin() {
      helpers=new Set();
      expected=new Map();
      failed=new Set();
      incomplete=false;
      traces.begin();
    },
    observe(item) {
      // Only collaboration targets observed by this parent can contribute
      // helper usage. Waiting repeatedly on a helper incurs no extra turns.
      if (item.type!=='collab_tool_call') return;
      const expecting=['spawn_agent','send_input'].includes(item.tool) && item.status==='completed';
      const ids=Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [];
      if (expecting && !ids.length) incomplete=true;
      for (const id of ids) {
        if (typeof id!=='string' || id.length!==36 || helpers.size>=1024) {incomplete=true;continue;}
        helpers.add(id);
        if (expecting) expected.set(id,(expected.get(id)??0)+1);
        if (['errored','failed'].includes(item.agents_states?.[id]?.status)) failed.add(id);
      }
    },
    async finish(parentId,summary) {
      const fallback=difference(summary,previous);
      previous=summary ?? undefined;
      let batch;
      try { batch=await traces.finish(); }
      catch { batch={turns:[],partial:true}; }
      const {turns,partial}=batch;
      const children=[];
      let parent;
      for (const turn of turns) {
        const {threadId,model,reasoningEffort,usage}=turn;
        if (threadId!==parentId && !helpers.has(threadId)) {incomplete=true;continue;}
        const callId=receipt(turn);
        if (seen.has(callId)) continue;
        seen.add(callId);
        const row={callId,usage,model,reasoningEffort};
        if (turn.startedMs!==undefined) Object.assign(row,{startedMs:turn.startedMs,finishedMs:turn.finishedMs});
        if (threadId===parentId) {
          if (parent) incomplete=true;
          else parent=row;
        } else {
          const remaining=expected.get(threadId)??0;
          if (remaining>1) expected.set(threadId,remaining-1);
          else expected.delete(threadId);
          if (failed.has(threadId)) row.failed=true;
          row.helperRef=helperRef(threadId);
          children.push(row);
        }
      }
      return {parent:parent??{callId:randomUUID(),usage:fallback},children,
        partial:partial || !parent || !summary || incomplete || expected.size>0};
    },
  };
}
