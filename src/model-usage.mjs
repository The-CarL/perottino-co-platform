import { randomUUID } from 'node:crypto';
import { knownModel, knownModelActivity, operationEvent, operationFailure, spanAttributes } from './telemetry.mjs';
import { inferenceActivities, reasoningEfforts } from './inference-settings.mjs';
import { nativeCodexModel } from './bedrock-models.mjs';

const triggers = new Set(['message','mail','pulse','timer','review','blocker','task','goal','other']);
const tokenFields = ['inputTokens','outputTokens','cachedInputTokens','cacheWriteInputTokens','reasoningOutputTokens'];
const receiptId = id => typeof id==='string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);
const fields = new Set(['callId','parentCallId','helperRef','startedMs','finishedMs','usageKind','partial','model','status','activity','trigger','projectId','reasoningEffort','inferenceActivity',...tokenFields]);
const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000;
const project = id => typeof id === 'string' && /^p-[0-9a-f]{32}$/.test(id);

function activity(items, op, trigger) {
  // Attribute a decision once, even when one SDK turn uses several tools.
  if (items?.some(item => ['command_execution','file_change'].includes(item.type))) return 'workspace';
  if (!op) return 'other';
  if (/^project\.(review|merge)/.test(op)) return 'review';
  if (op.startsWith('project.')) return 'project';
  if (op.startsWith('browser.') || ['search','browse'].includes(op)) return 'browser';
  if (op.startsWith('mail.') || (op === 'reply' && trigger === 'mail')) return 'mail';
  if (/^(dm|group|communications|messages)\./.test(op) || ['reply','ask.manager'].includes(op)) return 'chat';
  if (/^(employee|promotion|governance|grant)\./.test(op)) return 'staffing';
  if (op.startsWith('files.')) return 'files';
  if (op.startsWith('agenda.')) return 'planning';
  if (op === 'pass' && ['pulse','timer'].includes(trigger)) return 'standby';
  return 'other';
}

function projectOf(context, decision) {
  // Never infer a project from a prompt, folder name or the employee's job title.
  const ids = new Set([context.project?.id,context.projectId,context.goal?.projectId,context.task?.projectId,
    decision?.input?.projectId,...(context.steps ?? []).flatMap(step =>
      [step.input?.projectId,step.result?.projectId,step.result?.project?.id])].filter(project));
  return ids.size === 1 ? [...ids][0] : undefined;
}

export function validModelUsage(input) {
  return Object.keys(input).every(key=>fields.has(key)) &&
    receiptId(input.callId) &&
    (input.helperRef===undefined || (input.usageKind==='subagent' && typeof input.helperRef==='string' && /^[a-f0-9]{24}$/.test(input.helperRef))) &&
    ((input.startedMs===undefined && input.finishedMs===undefined) ||
      (Number.isSafeInteger(input.startedMs) && Number.isSafeInteger(input.finishedMs) && input.startedMs>=1_000_000_000_000 &&
       input.finishedMs<=9_999_999_999_999 && input.finishedMs>=input.startedMs && input.finishedMs-input.startedMs<=86_400_000)) &&
    (input.usageKind==='subagent' ? receiptId(input.parentCallId) && input.parentCallId!==input.callId :
      (input.usageKind===undefined || input.usageKind==='direct') && input.parentCallId===undefined) &&
    (input.partial===undefined || (input.usageKind==='direct' && typeof input.partial==='boolean')) &&
    (input.model === 'unknown' || knownModel(input.model)) &&
    (input.reasoningEffort === undefined || reasoningEfforts.includes(input.reasoningEffort)) &&
    (input.inferenceActivity === undefined || inferenceActivities.includes(input.inferenceActivity)) &&
    ['succeeded','failed'].includes(input.status) && knownModelActivity(input.activity) && triggers.has(input.trigger) &&
    (input.projectId === undefined || project(input.projectId)) &&
    tokenFields.every(key=>input[key] === undefined || count(input[key])) &&
    (input.inputTokens === undefined) === (input.outputTokens === undefined) &&
    (input.cachedInputTokens === undefined || input.cachedInputTokens <= input.inputTokens) &&
    (input.cacheWriteInputTokens === undefined || input.cacheWriteInputTokens <= input.inputTokens) &&
    (input.reasoningOutputTokens === undefined || input.reasoningOutputTokens <= input.outputTokens);
}

function counters(u,model) {
  if (!count(u?.input_tokens) || !count(u?.output_tokens)) return {};
  const data={inputTokens:u.input_tokens,outputTokens:u.output_tokens};
  if (count(u.cached_input_tokens) && u.cached_input_tokens<=data.inputTokens) data.cachedInputTokens=u.cached_input_tokens;
  if (count(u.cache_write_input_tokens) && u.cache_write_input_tokens<=data.inputTokens) data.cacheWriteInputTokens=u.cache_write_input_tokens;
  // Converse reports total output without a reasoning breakdown. The CLI
  // fills that missing field with a synthetic zero in SDK and OTLP usage.
  if (count(u.reasoning_output_tokens) && u.reasoning_output_tokens<=data.outputTokens &&
      (u.reasoning_output_tokens>0 || nativeCodexModel(model))) data.reasoningOutputTokens=u.reasoning_output_tokens;
  return data;
}

function reportFailure() {
  operationFailure('tool.execute',{command:'cost.record',reason:'service_unavailable'});
}

export async function publishModelUsage(publish, {model,reasoningEffort,inferenceActivity,context,result,decision,measured,succeeded=Boolean(decision)}) {
  try {
    const trigger = context.kind === 'pulse' && context.timer ? 'timer' : triggers.has(context.kind) ? context.kind : 'other';
    const projectId = projectOf(context,decision);
    const common={trigger,activity:activity(result?.items,decision?.op,trigger),
      ...(inferenceActivities.includes(inferenceActivity) && {inferenceActivity}),...(projectId && {projectId})};
    const parent=measured?.parent;
    const directModel=parent?.model??(knownModel(model)?model:'unknown');
    const timing=row=>row?.startedMs===undefined ? {} : {startedMs:row.startedMs,finishedMs:row.finishedMs};
    const direct={...common,...timing(parent),usageKind:'direct',callId:parent?.callId??randomUUID(),
      model:directModel,status:succeeded?'succeeded':'failed',
      ...(reasoningEfforts.includes(reasoningEffort) && {reasoningEffort}),...counters(parent ? parent.usage : result?.usage,directModel)};
    const children=measured?.children??[];
    let partial=measured?.partial??false;
    const totals={};
    const add=row=>{
      for (const key of tokenFields) if (row[key]!==undefined) totals[key]=(totals[key]??0)+row[key];
    };
    add(direct);
    let subagentTokens=0, failures=0;
    // Each broker call already has a two-second timeout. Bound the total
    // delay too, leaving the decision receipt its own attempt.
    const deadline=performance.now()+8000;
    // Serialize writes to each employee's daily counters. A child report that
    // fails must neither drop its siblings nor conceal partial coverage.
    for (const child of children) {
      const row={...common,...timing(child),...(child.helperRef && {helperRef:child.helperRef}),usageKind:'subagent',parentCallId:direct.callId,callId:child.callId,
        model:child.model,...(reasoningEfforts.includes(child.reasoningEffort) && {reasoningEffort:child.reasoningEffort}),
        status:child.failed?'failed':'succeeded',...counters(child.usage,child.model)};
      add(row);
      subagentTokens+=row.inputTokens+row.outputTokens;
      operationEvent('model.subagent',{agent_id:context.agent?.id,work_id:context.turnId,
        callId:row.callId,parentCallId:direct.callId,helperRef:row.helperRef,model:row.model,reasoningEffort:row.reasoningEffort,
        subagentTokens:row.inputTokens+row.outputTokens});
      if (failures>=2 || performance.now()>=deadline) { partial=true; continue; }
      try { await publish?.(row); failures=0; }
      catch { failures++;partial=true;reportFailure(); }
    }
    if (partial) direct.partial=true;
    // Only the enclosing decision emits token metrics, once per observation.
    spanAttributes({work_kind:trigger,modelActivity:common.activity,projectId,command:decision?.op,reasoningEffort,inferenceActivity,
      callId:direct.callId,subagentTurns:children.length,partialCalls:Number(partial),...totals,
      ...(direct.inputTokens!==undefined && {directTokens:direct.inputTokens+direct.outputTokens}),
      ...((children.length || !partial) && {subagentTokens}),
      ...(totals.inputTokens!==undefined && {totalTokens:totals.inputTokens+totals.outputTokens})});
    await publish?.(direct);
  } catch {
    // Observation is best effort. Never replace a decision or its original error.
    reportFailure();
  }
}
