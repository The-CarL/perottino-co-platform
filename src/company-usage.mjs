import { createHash } from 'node:crypto';
import { validModelUsage } from './model-usage.mjs';
import { inCompanyRun } from './company-run.mjs';
import { eventRows } from './company-events.mjs';
import { validBedrockId } from './bedrock-models.mjs';

import {modelRateCard} from './model-rates.mjs';
export {modelRateCard};

const reportDimensions = ['employee','model','reasoningEffort','inferenceActivity','activity','trigger','project'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const partition = run => 'billing:usage#'+run.id;
const fail = (status,message) => { throw Object.assign(new Error(message),{status}); };
const empty = () => ({calls:0, failedCalls:0, missingUsageCalls:0, missingCacheCalls:0, missingWriteCalls:0, missingReasoningCalls:0,
  inputTokens:0, cachedInputTokens:0, cacheWriteInputTokens:0, outputTokens:0, reasoningOutputTokens:0, unallocatedCalls:0});
function add(totals, counts) {
  for (const key of Object.keys(totals)) totals[key] += counts[key];
}

export async function recordModelUsage({records,actor,run,input,at}) {
  if (actor === 'owner') fail(403,'Only a bound employee can record model usage.');
  if (!validModelUsage(input)) fail(400,'Invalid model usage metadata.');
  if (!run) fail(409,'No active company.');
  const {callId,model,activity,trigger,projectId,status,inputTokens,outputTokens,cachedInputTokens,cacheWriteInputTokens,reasoningOutputTokens} = input;
  // Including usage kind only when present preserves old receipt signatures
  // and separates historical counters whose helper coverage is unknown.
  const routing = {...(input.reasoningEffort && {reasoningEffort:input.reasoningEffort}),
    ...(input.inferenceActivity && {inferenceActivity:input.inferenceActivity}),
    ...(input.usageKind && {usageKind:input.usageKind}),...(input.partial && {partial:true})};
  // A helper can finish before its parent. Bind it to that decision on the
  // receipt without creating a separate daily counter for every parent.
  const link = input.parentCallId ? {parentCallId:input.parentCallId} : {};
  const signature = digest([model,activity,trigger,projectId,status,inputTokens,outputTokens,cachedInputTokens,cacheWriteInputTokens,
    reasoningOutputTokens,...Object.entries(routing),...Object.entries(link)]);
  const receipt = {pk:'billing:usage-receipts#'+run.id+'#'+actor,sk:callId,expect:null,value:{signature,...link}};
  // Record failures even if the delivery was already committed. Keep them
  // distinct from retries and deferrals, which are outcomes of the journal.
  const failure=input.usageKind==='direct' && status==='failed'
    ? eventRows('model.failed',{actor,employeeId:actor,runId:run.id,status},[run.id,callId],at) : [];
  const ref = projectId && await records.get('projects:catalog',projectId);
  const project = ref && inCompanyRun(run,ref.createdAt,ref.runId) ? projectId : 'unallocated';
  const dimensions = {employee:actor,model,activity,trigger,project,...routing};
  const counts = {calls:1,failedCalls:Number(status === 'failed'),missingUsageCalls:Number(inputTokens === undefined),
    missingCacheCalls:Number(inputTokens !== undefined && cachedInputTokens === undefined),
    missingWriteCalls:Number(inputTokens !== undefined && cacheWriteInputTokens === undefined),
    missingReasoningCalls:Number(outputTokens !== undefined && reasoningOutputTokens === undefined),
    inputTokens:inputTokens ?? 0, cachedInputTokens:cachedInputTokens ?? 0, cacheWriteInputTokens:cacheWriteInputTokens ?? 0,
    outputTokens:outputTokens ?? 0, reasoningOutputTokens:reasoningOutputTokens ?? 0,
    unallocatedCalls:Number(project === 'unallocated')};
  // Durable per-day counters keep report reads proportional to the number of
  // groups. Commit the receipt atomically so retries across midnight are safe.
  const pk = partition(run), sk = new Date(at).toISOString().slice(0,10)+'#'+digest(dimensions);
  for (let attempt=0;attempt<4;attempt++) {
    const current = await records.get(pk,sk);
    const totals = current?.totals ?? empty();
    add(totals,counts);
    if (await records.transact([receipt,...failure,{pk,sk,expect:current?.version ?? null,value:{...dimensions,totals}}]))
      return {recorded:true};
    const replay = await records.get(receipt.pk,receipt.sk);
    if (replay) {
      if (replay.signature !== signature) fail(409,'Conflicting model usage receipt.');
      return {recorded:true};
    }
  }
  fail(503,'Model usage write conflicted.');
}

const bucket = () => ({counts:empty(),priced:0,estimatedCentsPerMillion:0});
const accumulator = () => ({direct:bucket(),subagent:bucket(),partialCalls:0,legacyCalls:0});
function include(group,row,price) {
  const counts = row.totals;
  const helper = row.usageKind === 'subagent';
  const usage = helper ? group.subagent : group.direct;
  add(usage.counts,counts);
  if (!row.usageKind) group.legacyCalls += counts.calls;
  if (!helper && row.partial) group.partialCalls += counts.calls;
  if (!price) return;
  usage.priced += counts.calls-counts.missingUsageCalls;
  // Cached tokens are a subset of input. Reasoning tokens are already in output.
  // An absent cache count earns no discount.
  usage.estimatedCentsPerMillion +=
    (counts.inputTokens-counts.cachedInputTokens)*Math.round(price.input*100) +
    counts.cachedInputTokens*Math.round(price.cachedInput*100) +
    counts.outputTokens*Math.round(price.output*100);
}
const tokens = counts => counts.calls>counts.missingUsageCalls ? counts.inputTokens+counts.outputTokens : null;
const dollars = ({priced,estimatedCentsPerMillion}) => priced ? estimatedCentsPerMillion/100_000_000 : null;
function summary({direct,subagent,partialCalls,legacyCalls}) {
  const counts = {...direct.counts};
  add(counts,subagent.counts);
  const measured = counts.calls-counts.missingUsageCalls;
  // Preserve decision counts for existing readers. Token and cache coverage
  // use both streams, even for a model used exclusively by helpers.
  const {calls,failedCalls,missingUsageCalls,unallocatedCalls} = direct.counts;
  return {...counts,calls,failedCalls,missingUsageCalls,unallocatedCalls,partialCalls,legacyCalls,
    subagentTurns:subagent.counts.calls,missingSubagentTurns:subagent.counts.missingUsageCalls,
    pricedCalls:direct.priced,pricedSubagentTurns:subagent.priced,
    unpricedCalls:calls-missingUsageCalls-direct.priced,
    unpricedSubagentTurns:subagent.counts.calls-subagent.counts.missingUsageCalls-subagent.priced,
    directTokens:tokens(direct.counts),subagentTokens:tokens(subagent.counts),totalTokens:tokens(counts),
    directEstimatedUsd:dollars(direct),subagentEstimatedUsd:dollars(subagent),
    estimatedUsd:dollars({priced:direct.priced+subagent.priced,
      estimatedCentsPerMillion:direct.estimatedCentsPerMillion+subagent.estimatedCentsPerMillion}),
    ...(!measured && {inputTokens:null,outputTokens:null}),
    ...(measured === counts.missingCacheCalls && {cachedInputTokens:null}),
    ...(measured === counts.missingWriteCalls && {cacheWriteInputTokens:null}),
    ...(measured === counts.missingReasoningCalls && {reasoningOutputTokens:null})};
}

export async function modelUsageReport({records,run,input,period,rateCard=modelRateCard}) {
  const {Start:start,End:end} = period;
  const groupBy = input.groupBy ?? 'employee';
  if (!reportDimensions.includes(groupBy)) fail(400,'Choose an employee, model, reasoning effort, inference activity, activity, trigger or project breakdown.');
  const prefix = digest([run?.id,start,end,groupBy])+':';
  const validKey=key=>groupBy==='model' ? key==='unknown' || validBedrockId(key) : /^[\w.:-]{1,160}$/.test(key);
  if (input.after !== undefined && (typeof input.after !== 'string' || !input.after.startsWith(prefix) ||
      !validKey(input.after.slice(prefix.length)))) fail(400,'Invalid model report cursor.');
  const all = accumulator(), groups = new Map();
  let after = start;
  if (run) {
    for (let page=0; ;page++) {
      if (page>=40) fail(400,'Too many usage groups. Choose a shorter report period.');
      const result = await records.list(partition(run),{after,limit:1000});
      for (const row of result.items) {
        if (row.sk >= end) break;
        const key = row[groupBy] ?? 'unknown';
        const price = Object.hasOwn(rateCard.profiles,row.model) ? rateCard.profiles[row.model] : undefined;
        if (!groups.has(key)) groups.set(key,accumulator());
        include(groups.get(key),row,price);
        include(all,row,price);
      }
      if (!result.next || result.next>=end) break;
      after = result.next;
    }
  }
  const last = input.after?.slice(prefix.length);
  const keys = [...groups.keys()].sort().filter(key=>!last || key>last);
  const rows = keys.slice(0,12).map(key=>({key,...summary(groups.get(key))}));
  return {source:'Employee SDK decisions',start,end,groupBy,rateCard,totals:summary(all),
    rows,groupCount:groups.size,...(keys.length>rows.length && {nextAfter:prefix+rows.at(-1).key})};
}
