import { createHash } from 'node:crypto';
import { validModelUsage } from './model-usage.mjs';
import { inCompanyRun } from './company-run.mjs';
import { activeEmployeeTurn, eventRows } from './company-events.mjs';
import { validBedrockId } from './bedrock-models.mjs';

import {modelRateCard,profilesOn,readModelRates} from './model-rates.mjs';
export {modelRateCard};

const reportDimensions = ['employee','model','reasoningEffort','inferenceActivity','activity','trigger','project'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const partition = run => 'billing:usage#'+run.id;
const fail = (status,message) => { throw Object.assign(new Error(message),{status}); };
const empty = () => ({calls:0, failedCalls:0, missingUsageCalls:0, missingCacheCalls:0, missingWriteCalls:0, missingReasoningCalls:0,
  inputTokens:0, cachedInputTokens:0, cacheWriteInputTokens:0, outputTokens:0, reasoningOutputTokens:0, unallocatedCalls:0});
function add(totals, counts) {
  for (const key of Object.keys(totals)) totals[key] += counts[key] ?? 0;
}

// Pre-upgrade daily records can omit a breakdown completely. Preserve that
// uncertainty when extending an existing counter as well as when reading it.
function rawCounts(raw) {
  const counts={...empty(),...raw};
  if(raw.missingUsageCalls==null && (raw.inputTokens==null || raw.outputTokens==null))
    counts.missingUsageCalls=counts.calls;
  const measured=counts.calls-counts.missingUsageCalls;
  for(const [field,missing] of [['cachedInputTokens','missingCacheCalls'],['cacheWriteInputTokens','missingWriteCalls'],
    ['reasoningOutputTokens','missingReasoningCalls']])
    if(raw[field]==null && raw[missing]==null) counts[missing]=measured;
  return counts;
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
  const trace={...(input.helperRef && {helperRef:input.helperRef}),
    ...(input.startedMs!==undefined && {startedMs:input.startedMs,finishedMs:input.finishedMs})};
  const signature = digest([model,activity,trigger,projectId,status,inputTokens,outputTokens,cachedInputTokens,cacheWriteInputTokens,
    reasoningOutputTokens,...Object.entries(routing),...Object.entries(link),...Object.entries(trace)]);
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
  // Per-turn evidence shares the existing receipt's transaction and idempotency.
  // No provider IDs or helper dimensions enter the daily aggregates.
  const scope=activeEmployeeTurn();
  const breakdown=scope?.employeeId===actor ? [{
    pk:'activity-usage#'+run.id+'#'+scope.turnId,sk:new Date(at).toISOString()+'#'+digest([actor,callId]),expect:null,
    value:{...dimensions,...trace,decisionRef:digest([actor,input.parentCallId ?? callId]).slice(0,16),at:new Date(at).toISOString(),status,totals:counts},
  }] : [];
  // Durable per-day counters keep report reads proportional to the number of
  // groups. Commit the receipt atomically so retries across midnight are safe.
  const pk = partition(run), sk = new Date(at).toISOString().slice(0,10)+'#'+digest(dimensions);
  for (let attempt=0;attempt<4;attempt++) {
    const current = await records.get(pk,sk);
    const totals = current ? rawCounts(current.totals) : empty();
    add(totals,counts);
    if (await records.transact([receipt,...failure,...breakdown,{pk,sk,expect:current?.version ?? null,value:{...dimensions,totals}}]))
      return {recorded:true};
    const replay = await records.get(receipt.pk,receipt.sk);
    if (replay) {
      if (replay.signature !== signature) fail(409,'Conflicting model usage receipt.');
      return {recorded:true};
    }
  }
  fail(503,'Model usage write conflicted.');
}

const bucket = () => ({counts:empty(),priced:0,tokenRateSum:0,incomplete:false,unpricedTokens:0});
const accumulator = () => ({direct:bucket(),subagent:bucket(),partialCalls:0,legacyCalls:0});
function include(group,row,price) {
  const counts=row.totals, measured=counts.calls-counts.missingUsageCalls;
  const helper=row.usageKind==='subagent', usage=helper ? group.subagent : group.direct;
  add(usage.counts,counts);
  if(!row.usageKind) group.legacyCalls+=counts.calls;
  if(!helper && row.partial) group.partialCalls+=counts.calls;
  if(counts.missingUsageCalls || row.partial) usage.incomplete=true;
  if(!measured)return;
  const total=counts.inputTokens+counts.outputTokens;
  if(!price) {
    usage.incomplete=true;
    usage.unpricedTokens+=total;
    return;
  }
  // Counts missing from some providers are treated as ordinary input for
  // this estimate and explicitly flagged. Reported reads and writes are
  // disjoint subsets of normalized input. Reasoning is already in output.
  const ordinary=counts.inputTokens-counts.cachedInputTokens-counts.cacheWriteInputTokens;
  const amounts={output:counts.outputTokens};
  if(ordinary>=0) {
    Object.assign(amounts,{input:ordinary,cachedInput:counts.cachedInputTokens,cacheWrite:counts.cacheWriteInputTokens});
    if(counts.inputTokens && (counts.missingCacheCalls || counts.missingWriteCalls)) usage.incomplete=true;
  } else {
    usage.incomplete=true;
    usage.unpricedTokens+=counts.inputTokens;
  }
  let covered=false;
  for(const [component,count] of Object.entries(amounts)) {
    if(!count)continue;
    if(price[component]==null) {
      usage.incomplete=true;
      usage.unpricedTokens+=count;
    } else {
      covered=true;
      usage.tokenRateSum+=count*price[component];
    }
  }
  if(covered || !total)usage.priced+=measured;
}
const tokens = counts => counts.calls>counts.missingUsageCalls ? counts.inputTokens+counts.outputTokens : null;
const dollars = ({priced,tokenRateSum}) => priced ? Number((tokenRateSum/1_000_000).toPrecision(15)) : null;
function breakdown(usage) {
  const c=usage.counts, measured=c.calls-c.missingUsageCalls;
  const uncached=c.inputTokens-c.cachedInputTokens-c.cacheWriteInputTokens;
  const uncachedInputTokens=measured && !c.missingCacheCalls && !c.missingWriteCalls && uncached>=0 ? uncached : null;
  return {...c,uncachedInputTokens,totalTokens:tokens(c),estimatedUsd:dollars(usage),unpricedTokens:usage.unpricedTokens,
    pricingStatus:!c.calls?'no_usage':!usage.priced?'unpriced':usage.incomplete?'partial':'complete',
    ...(!measured && {inputTokens:null,outputTokens:null}),
    ...(measured===c.missingCacheCalls && {cachedInputTokens:null}),
    ...(measured===c.missingWriteCalls && {cacheWriteInputTokens:null}),
    ...(measured===c.missingReasoningCalls && {reasoningOutputTokens:null})};
}
function summary({direct,subagent,partialCalls,legacyCalls}) {
  const counts={...direct.counts};
  add(counts,subagent.counts);
  const both=breakdown({counts,priced:direct.priced+subagent.priced,tokenRateSum:direct.tokenRateSum+subagent.tokenRateSum,
    unpricedTokens:direct.unpricedTokens+subagent.unpricedTokens,incomplete:direct.incomplete||subagent.incomplete});
  const directUsage=breakdown(direct),subagentUsage=breakdown(subagent);
  // Historical root counters count employee decisions; the nested fields use
  // the complete measurement for the employee and each employee's helpers.
  const {calls,failedCalls,missingUsageCalls,unallocatedCalls}=direct.counts;
  return {...both,calls,failedCalls,missingUsageCalls,unallocatedCalls,partialCalls,legacyCalls,directUsage,subagentUsage,
    subagentTurns:subagent.counts.calls,missingSubagentTurns:subagent.counts.missingUsageCalls,
    pricedCalls:direct.priced,pricedSubagentTurns:subagent.priced,
    unpricedCalls:calls-missingUsageCalls-direct.priced,
    unpricedSubagentTurns:subagent.counts.calls-subagent.counts.missingUsageCalls-subagent.priced,
    directTokens:directUsage.totalTokens,subagentTokens:subagentUsage.totalTokens,
    directEstimatedUsd:directUsage.estimatedUsd,subagentEstimatedUsd:subagentUsage.estimatedUsd};
}

// Owner turn inspector only. Current rate corrections apply to both the daily
// report and this view. A truncated or unobserved window can never imply zero.
export async function turnUsage(records,run,turnId,rateCard=modelRateCard) {
  const {items,next}=await records.list('activity-usage#'+run.id+'#'+turnId,{limit:100});
  if (!items.length) return null;
  const catalog=await readModelRates(records,rateCard);
  const all=accumulator(),prices=new Map();
  const calls=items.map(row=>{
    const day=row.at.slice(0,10);
    if (!prices.has(day)) prices.set(day,profilesOn(catalog.rates,day));
    const unit=accumulator(),price=prices.get(day)[row.model];
    include(unit,row,price);
    include(all,row,price);
    const {estimatedUsd,pricingStatus,totalTokens}=summary(unit);
    const {employee,model,status,reasoningEffort,helperRef,decisionRef,startedMs,finishedMs,at,usageKind}=row;
    return {employee,model,status,reasoningEffort,helperRef,decisionRef,startedMs,finishedMs,at,usageKind,
      estimatedUsd,pricingStatus,totalTokens};
  });
  const totals=summary(all);
  const direct=new Set(calls.filter(c=>c.usageKind==='direct').map(c=>c.decisionRef));
  return {calls,totals,truncated:Boolean(next),partial:Boolean(next || !totals.calls ||
    calls.some(c=>c.usageKind==='subagent' && !direct.has(c.decisionRef)) ||
    totals.partialCalls || totals.legacyCalls || totals.pricingStatus!=='complete')};
}

export async function modelUsageReport({records,run,input,period,rateCard=modelRateCard}) {
  const {Start:start,End:end} = period;
  const groupBy = input.groupBy ?? 'employee';
  if (!reportDimensions.includes(groupBy)) fail(400,'Choose an employee, model, reasoning effort, inference activity, activity, trigger or project breakdown.');
  const prefix = digest([run?.id,start,end,groupBy])+':';
  const validKey=key=>groupBy==='model' ? key==='unknown' || validBedrockId(key) : /^[\w.:-]{1,160}$/.test(key);
  if (input.after !== undefined && (typeof input.after !== 'string' || !input.after.startsWith(prefix) ||
      !validKey(input.after.slice(prefix.length)))) fail(400,'Invalid model report cursor.');
  const catalog=await readModelRates(records,rateCard);
  const all=accumulator(),groups=new Map();
  let pricedDay,prices;
  let after = start;
  if (run) {
    for (let page=0; ;page++) {
      if (page>=40) fail(400,'Too many usage groups. Choose a shorter report period.');
      const result = await records.list(partition(run),{after,limit:1000});
      for (const row of result.items) {
        if (row.sk >= end) break;
        const key = row[groupBy] ?? 'unknown';
        const day=row.sk.slice(0,10);
        if(day!==pricedDay) { prices=profilesOn(catalog.rates,day); pricedDay=day; }
        const price=prices[row.model];
        const normalized={...row,totals:rawCounts(row.totals)};
        if (!groups.has(key)) groups.set(key,accumulator());
        include(groups.get(key),normalized,price);
        include(all,normalized,price);
      }
      if (!result.next || result.next>=end) break;
      after = result.next;
    }
  }
  const last = input.after?.slice(prefix.length);
  const keys = [...groups.keys()].sort().filter(key=>!last || key>last);
  const rows = keys.slice(0,12).map(key=>({key,...summary(groups.get(key))}));
  return {source:'Employee SDK decisions',start,end,groupBy,
    rateCard:{version:rateCard.version,provisional:catalog.rates.some(rate=>rate.provisional),...catalog,
      profiles:profilesOn(catalog.rates,new Date(Date.parse(end+'T00:00:00Z')-1).toISOString().slice(0,10))},
    totals:summary(all),
    rows,groupCount:groups.size,...(keys.length>rows.length && {nextAfter:prefix+rows.at(-1).key})};
}
