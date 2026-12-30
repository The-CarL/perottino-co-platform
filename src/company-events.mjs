import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { traceCarrier } from './telemetry.mjs';
import { isCommandName, validShellDetail } from './command-observation.mjs';
import { awsActivityLink, isAwsAction, isAwsActionSource, isAwsRequestId, isPrincipalType, isResourceRef } from './aws-denials.mjs';

const turnContext = new AsyncLocalStorage();
export function withEmployeeTurn(employeeId,turnId,fn,generation) {
  if (employeeId==='owner' || typeof employeeId!=='string' || !/^[a-f0-9]{64}$/.test(turnId??'')) return fn();
  return turnContext.run({employeeId,turnId,...(Number.isSafeInteger(generation) && generation>=0 && {generation})},fn);
}
export const activeEmployeeTurn = () => turnContext.getStore();

export function validGuidance(value) {
  return typeof value?.ownerVersion==='string' && /^[a-f0-9]{64}$/.test(value.ownerVersion) &&
    (value.soulVersion===null || (Number.isSafeInteger(value.soulVersion) && value.soulVersion>0)) &&
    Object.keys(value).length===2;
}

const fields = ['runId','actor','threadId','browserSessionId','browserProfileId','browserActionId','resourceId','managerId','proposalId','reservationId','purpose','amountKind','amountCents', 'projectId', 'commitSha', 'mergeSha', 'prNumber', 'jobId', 'buildId', 'grantId', 'fundingGrantId', 'policyVersion', 'conversationId', 'messageId', 'goalId', 'taskId', 'employeeId', 'assigneeId', 'reviewerId', 'accountableId', 'status', 'reasonCode', 'turnId', 'agendaRevision', 'itemId', 'action', 'exitCode', 'fileCount', 'fileSha256', 'fileVersion'];

// This allowlist is the public audit schema. Business content belongs in its
// access-controlled record, never inside a company activity row.
export function eventRows(kind, attributes, eventId, timestamp = Date.now()) {
  if (!/^[a-z][a-z0-9_.-]{1,79}$/.test(kind) || !eventId) throw new Error('Invalid company event');
  const id = createHash('sha256').update(JSON.stringify([kind, attributes.actor, eventId])).digest('hex');
  const scope = activeEmployeeTurn();
  const value = { id, kind, at: new Date(timestamp).toISOString(), ...(scope && {turnId:scope.turnId}),...(scope?.generation!=null && {taskGeneration:scope.generation}) };
  if (validGuidance(attributes.guidance)) {
    const {ownerVersion,soulVersion}=attributes.guidance;
    value.guidance={ownerVersion,soulVersion};
  }
  for (const key of fields) {
    const item = attributes[key];
    if (key==='exitCode' && Number.isSafeInteger(item) && item>=-255 && item<=255) value[key]=item;
    else if (['amountCents','policyVersion','prNumber','fileCount','fileVersion','agendaRevision'].includes(key) && Number.isSafeInteger(item) && item>=0) value[key]=item;
    else if (typeof item === 'string' && /^[A-Za-z0-9_.:/#-]{1,180}$/.test(item)) value[key] = item;
  }
  if (typeof attributes.replyTo==='string' && /^(?:m-[a-f0-9]{40}|[a-f0-9]{64})$/.test(attributes.replyTo))
    value.replyTo=attributes.replyTo;
  // Keep the broader command grammar and wildcard scope out of generic fields.
  if (kind==='native.shell' || kind==='aws.denied') {
    if (isCommandName(attributes.commandName)) value.commandName=attributes.commandName;
    if (Number.isSafeInteger(attributes.durationMs) && attributes.durationMs>=0) value.durationMs=attributes.durationMs;
    if (kind==='native.shell' && Number.isSafeInteger(attributes.denialCount) && attributes.denialCount>0)
      value.denialCount=attributes.denialCount;
  }
  if (kind==='native.shell' && validShellDetail(attributes.shellDetail)) value.shellDetail=attributes.shellDetail;
  if (kind==='native.subagent' && typeof attributes.helperRef==='string' && /^[a-f0-9]{24}$/.test(attributes.helperRef))
    value.helperRef=attributes.helperRef;
  if (kind==='aws.denied') {
    if (isAwsActionSource(attributes.actionSource)) value.actionSource=attributes.actionSource;
    if (isAwsAction(attributes.apiAction)) value.apiAction=attributes.apiAction;
    if (isAwsRequestId(attributes.awsRequestId)) value.awsRequestId=attributes.awsRequestId;
    if (isPrincipalType(attributes.principalType)) value.principalType=attributes.principalType;
    if (isResourceRef(attributes.principalId)) value.principalId=attributes.principalId;
    if (isResourceRef(attributes.actionId)) value.actionId=attributes.actionId;
    if (attributes.resourceScope==='*') value.resourceScope='*';
    if (['succeeded','failed','unknown'].includes(attributes.shellStatus)) value.shellStatus=attributes.shellStatus;
  }
  Object.assign(value,awsActivityLink(kind,value));
  const traceId = traceCarrier()?.traceparent?.split('-')[1];
  if (traceId && /^[a-f0-9]{32}$/.test(traceId)) value.traceId = traceId;
  const sk = String(9999999999999 - timestamp).padStart(13, '0') + '#' + id;
  // Existing event receipt partition is writable by both mail adapters. Index
  // only public activity metadata, never mail bodies or provider headers.
  const messages=new Set([value.messageId,value.replyTo].filter(key=>/^(?:m-[a-f0-9]{40}|[a-f0-9]{64})$/.test(key)));
  return [
    { pk: 'event-id', sk: id, expect: null, value: { id } },
    { pk: 'company-events', sk, expect: null, value },
    ...(kind==='aws.denied' ? [{pk:'activity-aws-denials',sk,expect:null,value}] : []),
    ...(value.turnId ? [{pk:'activity-turn#'+value.turnId,sk,expect:null,value}] : []),
    ...(kind==='turn.deferred' || /^(?:agenda|board|goal|task|employee|project|build|delivery|infra|payment|promotion|reorg|budget|grant|policy|settings)\./.test(kind) ? [{ pk: 'work-events', sk, expect: null, value }] : []),
    ...Array.from(messages,key=>({pk:'event-id',sk:'message#'+key+'#'+sk,expect:null,value})),
  ];
}
