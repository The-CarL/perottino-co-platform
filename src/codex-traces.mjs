import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { reasoningEfforts } from './inference-settings.mjs';
import { knownModel } from './telemetry.mjs';
import { supportedEfforts } from './bedrock-models.mjs';

// The pinned CLI emits batches of ~1.2 MiB even for short sessions. Never
// forward or store these envelopes. Extract only per-turn token accounting.
const maxBytes=4*1024*1024, maxTurns=1024;
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const counts=['input_tokens','output_tokens','cached_input_tokens','cache_write_input_tokens','reasoning_output_tokens'];

const accepted=new Set(['thread.id','turn.id','model','codex.turn.reasoning_effort',
  ...counts.map(field=>'codex.turn.token_usage.'+field)]);

function readTurn(attributes,selection) {
  if (!Array.isArray(attributes) || attributes.length>128) return;
  const values=new Map();
  for (const attr of attributes) {
    if (!accepted.has(attr?.key)) continue;
    // thread.id appears twice. The integer identifies an OS thread.
    if (attr.key==='thread.id' && attr.value?.intValue!==undefined) continue;
    if (values.has(attr.key)) return;
    values.set(attr.key,attr.value);
  }
  const word=key=>values.get(key)?.stringValue;
  const threadId=word('thread.id'), turnId=word('turn.id'), model=word('model');
  // The pinned CLI reports "default" for a request without an effort.
  const effortKey='codex.turn.reasoning_effort', reasoningEffort=word(effortKey);
  if (typeof threadId!=='string' || !uuid.test(threadId) || typeof turnId!=='string' || !uuid.test(turnId) ||
      !knownModel(model) || (values.has(effortKey) && reasoningEffort!=='default' && !reasoningEfforts.includes(reasoningEffort))) return;
  const usage={};
  for (const field of counts) {
    const key='codex.turn.token_usage.'+field;
    // Omitted provider-specific counters are unknown. Keep observed zeros distinct.
    if (field!=='input_tokens' && field!=='output_tokens' && !values.has(key)) continue;
    const raw=values.get(key)?.intValue;
    // OTLP JSON normally encodes 64-bit counters as decimal strings.
    const n=typeof raw==='string' && /^\d{1,10}$/.test(raw) ? Number(raw) : raw;
    if (!Number.isSafeInteger(n) || n<0 || n>1_000_000_000) return;
    usage[field]=n;
  }
  if (usage.cached_input_tokens>usage.input_tokens || usage.cache_write_input_tokens>usage.input_tokens ||
      usage.reasoning_output_tokens>usage.output_tokens) return;
  const capability=selection?.model===model ? selection.capability : undefined;
  const selected=reasoningEffort!=='default' && supportedEfforts(model,capability).includes(reasoningEffort);
  return {threadId,turnId,model,...(selected && {reasoningEffort}),usage};
}

// Keep only the observed turn interval. OTLP JSON nanoseconds exceed safe
// integer precision. Missing or invalid clocks must never acquire synthetic times.
function spanWindow({startTimeUnixNano:start,endTimeUnixNano:end}) {
  if (![start,end].every(value=>typeof value==='string' && /^[1-9]\d{18}$/.test(value))) return;
  const startedMs=Number(start.slice(0,-6)),finishedMs=Number(end.slice(0,-6));
  if (end>=start && finishedMs-startedMs<=86_400_000) return {startedMs,finishedMs};
}

function collect(batch,state) {
  function list(value) {
    if (Array.isArray(value)) return value;
    state.partial=true;
    return [];
  }
  for (const resource of list(batch?.resourceSpans)) for (const scope of list(resource?.scopeSpans)) for (const span of list(scope?.spans)) {
    // handle_responses also carries counts for the same work.
    if (span?.name!=='session_task.turn') continue;
    const turn=readTurn(span.attributes,state.selection);
    if (!turn) { state.partial=true; continue; }
    Object.assign(turn,spanWindow(span));
    const key=turn.threadId+'/'+turn.turnId;
    const prior=state.turns.get(key);
    if (prior) {
      if (JSON.stringify(turn)!==JSON.stringify(prior)) state.partial=true;
    } else if (state.turns.size<maxTurns) state.turns.set(key,turn);
    else state.partial=true;
  }
}

// One private listener per CLI home, reused for sequential SDK invocations.
// The exporter flushes before process exit. Never block work on a late batch.
export async function openCodexTraces(selection) {
  const path='/'+randomUUID();
  let active;
  const server=createServer({maxHeaderSize:4096,headersTimeout:3000,requestTimeout:5000,connectionsCheckingInterval:1000},
    async (req,res)=>{
      const state=active;
      const reject=status=>res.writeHead(status,{connection:'close'}).end();
      if (!state || req.method!=='POST' || req.url!==path) return reject(404);
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type']??'')) return reject(415);
      state.pending++;
      try {
        const capacity=Number(req.headers['content-length']??maxBytes);
        if (capacity>maxBytes) { state.partial=true; return reject(413); }
        const body=Buffer.alloc(capacity);
        let size=0;
        for await (const chunk of req) {
          if (size+chunk.length>capacity) { state.partial=true; return reject(413); }
          size+=chunk.copy(body,size);
        }
        if (state===active) collect(JSON.parse(body.toString('utf8',0,size)),state);
        res.writeHead(200,{'content-type':'application/json'}).end('{}');
      } catch {
        state.partial=true;
        reject(400);
      } finally { state.pending--; }
    });
  server.maxConnections=4;
  server.unref();
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
  } catch {
    // The SDK can still run and report its parent usage without a listener.
    return {config:undefined,begin(){},async finish(){return {turns:[],partial:true};},async close(){}};
  }
  server.on('error',()=>{if (active) active.partial=true;});
  const endpoint='http://127.0.0.1:'+server.address().port+path;
  return {
    config:{log_user_prompt:false,trace_exporter:{'otlp-http':{endpoint,protocol:'json'}}},
    begin(){active={selection,turns:new Map(),partial:false,pending:0};},
    async finish() {
      const state=active;
      active=undefined;
      if (!state) return {turns:[],partial:true};
      return {turns:[...state.turns.values()],partial:state.partial || state.pending>0};
    },
    async close() {
      active=undefined;
      await new Promise(resolve=>{ server.close(()=>resolve()); server.closeAllConnections(); });
    },
  };
}
