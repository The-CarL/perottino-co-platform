import { randomUUID } from 'node:crypto';
import { knownModel, knownModelActivity, operationFailure, spanAttributes } from './telemetry.mjs';
import { inferenceActivities, reasoningEfforts } from './inference-settings.mjs';

const triggers = new Set(['message','mail','pulse','timer','review','blocker','task','goal','other']);
const tokenFields = ['inputTokens','outputTokens','cachedInputTokens','cacheWriteInputTokens','reasoningOutputTokens'];
const fields = new Set(['callId','model','status','activity','trigger','projectId','reasoningEffort','inferenceActivity',...tokenFields]);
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
    typeof input.callId === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(input.callId) &&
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

export async function publishModelUsage(publish, {model,reasoningEffort,inferenceActivity,context,result,decision}) {
  try {
    const trigger = context.kind === 'pulse' && context.timer ? 'timer' : triggers.has(context.kind) ? context.kind : 'other';
    const projectId = projectOf(context,decision);
    const input = {callId:randomUUID(), model:knownModel(model) ? model : 'unknown',
      ...(reasoningEfforts.includes(reasoningEffort) && {reasoningEffort}),
      ...(inferenceActivities.includes(inferenceActivity) && {inferenceActivity}),
      status:decision ? 'succeeded' : 'failed', trigger, activity:activity(result?.items,decision?.op,trigger),
      ...(projectId && {projectId})};
    spanAttributes({work_kind:trigger,modelActivity:input.activity,projectId,command:decision?.op,reasoningEffort,inferenceActivity});
    const u = result?.usage;
    if (count(u?.input_tokens) && count(u?.output_tokens)) {
      input.inputTokens = u.input_tokens;
      input.outputTokens = u.output_tokens;
      if (count(u.cached_input_tokens) && u.cached_input_tokens <= input.inputTokens) input.cachedInputTokens = u.cached_input_tokens;
      if (count(u.cache_write_input_tokens) && u.cache_write_input_tokens <= input.inputTokens) input.cacheWriteInputTokens = u.cache_write_input_tokens;
      if (count(u.reasoning_output_tokens) && u.reasoning_output_tokens <= input.outputTokens) input.reasoningOutputTokens = u.reasoning_output_tokens;
    }
    await publish(input);
  } catch {
    // Observation is best effort. Never replace a decision or its original error.
    operationFailure('tool.execute',{command:'cost.record',reason:'service_unavailable'});
  }
}
