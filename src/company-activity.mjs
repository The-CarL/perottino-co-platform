import { createHash } from 'node:crypto';
import { activeEmployeeTurn, eventRows, validGuidance } from './company-events.mjs';
import { operationFailure } from './telemetry.mjs';
import { nativeActionNames, subagentActions } from './native-activity.mjs';
import { isCommandName, isShellReason } from './command-observation.mjs';
import { validDenials } from './aws-denials.mjs';
import { inCompanyRun } from './company-run.mjs';

const hash = /^[a-f0-9]{64}$/;
const sortKey = /^\d{13}#[a-f0-9]{64}$/;
const problem=(status,message)=>Object.assign(new Error(message),{status});
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Only a provider rejection of a real AWS operation belongs in this index.
// Validation errors, missing configuration and employee policy checks stay separate.
export async function recordApplicationDenial({records,actor,op,requestId,error}) {
  const report=error?.awsDenial;
  if (error?.status!==403 || !validDenials([report],{sdk:true})) return;
  const services=op==='application.role' ? ['iam'] : op==='application.mapping' ? ['lambda','sqs'] : ['ecs','ec2','elasticloadbalancing'];
  if (!services.includes(report.action.split(':')[0])) return;
  const {iamAction,...denial}=report;
  denial.actionSource=iamAction ? 'iam' : 'api';
  if (iamAction && iamAction!==report.action) {
    denial.apiAction=report.action;
    denial.action=iamAction;
  }
  const turnId=activeEmployeeTurn()?.turnId;
  operationFailure('aws.denied',{agent_id:actor,work_id:turnId,turnId,status:'denied',command:op,
    awsAction:denial.action,awsResource:denial.resourceId,reason:denial.reasonCode,reasonCode:denial.reasonCode,
    awsRequestId:denial.awsRequestId,
    awsActionId:denial.actionId,awsPrincipal:denial.principalId,awsPrincipalType:denial.principalType,
    awsResourceScope:denial.resourceScope,awsActionSource:denial.actionSource,awsApiAction:denial.apiAction});
  const rows=eventRows('aws.denied',{actor,employeeId:actor,status:'denied',...denial},
    [op,denial.awsRequestId ?? requestId,denial.actionId ?? denial.action,denial.resourceId]);
  // Preserve the original rejection even if activity storage is unavailable.
  try {
    if (!await records.transact(rows) && !await records.get(rows[0].pk,rows[0].sk)) throw problem(503,'Activity conflict.');
  } catch {
    operationFailure('tool.execute',{command:'activity.record',reason:'service_unavailable',agent_id:actor});
  }
}

export async function recordNativeActivity({records,actor,input}) {
  if (actor==='owner') throw problem(403,'Only a bound employee can report native activity.');
  const {kind,itemId,turnId,status,exitCode,fileCount,action,guidance,denials,commandName,reasonCode,durationMs}=input;
  const shellEnd=kind==='native.shell' && status!=='started';
  if (typeof turnId!=='string' || !hash.test(turnId) || typeof itemId!=='string' || !hash.test(itemId) ||
      !['native.shell','native.file','native.subagent'].includes(kind) ||
      !['started','succeeded','failed','unknown'].includes(status) ||
      Object.keys(input).some(k=>!['kind','itemId','turnId','status','exitCode','fileCount','action','guidance','denials','commandName','reasonCode','durationMs'].includes(k)) ||
      (denials!==undefined && (!shellEnd || !validDenials(denials))) ||
      (commandName!==undefined && (kind!=='native.shell' || !isCommandName(commandName))) ||
      (reasonCode!==undefined && (!shellEnd || status==='succeeded' || !isShellReason(reasonCode))) ||
      (durationMs!==undefined && (!shellEnd || !Number.isSafeInteger(durationMs) || durationMs<0)) ||
      (guidance!==undefined && !validGuidance(guidance)) ||
      (kind==='native.subagent' ? !subagentActions.has(action) :
        action!==undefined && (kind!=='native.shell' || !nativeActionNames.has(action))) ||
      (exitCode!==undefined && (!shellEnd || !Number.isInteger(exitCode) || Math.abs(exitCode)>255 || (status==='succeeded' && exitCode!==0))) ||
      (fileCount!==undefined && (kind!=='native.file' || !Number.isSafeInteger(fileCount) || fileCount<0)))
    throw problem(400,'Invalid native activity metadata.');
  const result={kind,status,...(action && {action}),...(exitCode!==undefined && {exitCode}),...(fileCount!==undefined && {fileCount}),
    commandName,reasonCode,durationMs,...(denials && {denials}),
    ...(guidance && {guidance:{ownerVersion:guidance.ownerVersion,soulVersion:guidance.soulVersion}})};
  const pk='activity-native#'+actor+'#'+turnId;
  const key=itemId+'#'+(status==='started'?'start':'end');
  const same=async()=> {
    const old=await records.get(pk,key);
    if (!old) return false;
    if (old.signature!==digest(result)) throw problem(409,'Conflicting native activity receipt.');
    return true;
  };
  if (await same()) return {recorded:true};
  const context={actor,employeeId:actor,turnId,itemId,guidance,commandName,exitCode,durationMs};
  const attributes={...context,status,action,fileCount,reasonCode,denialCount:denials?.length};
  // Commit diagnostics in the same transaction as the native receipt. A retried
  // callback cannot double count a denial or lose its associated command.
  const observed=(denials ?? []).flatMap((denial,index)=>eventRows('aws.denied',
    {...context,status:'denied',shellStatus:status,...denial},[turnId,itemId,index]));
  const done=await records.transact([{pk,sk:key,expect:null,value:{signature:digest(result)}},
    ...eventRows(kind,attributes,[turnId,itemId,key]),...observed]);
  if (!done && !await same()) throw problem(503,'Native activity write conflicted.');
  return {recorded:true};
}

const reverseTime=ms=>String(9999999999999-ms).padStart(13,'0');
const timeFilter=value=>{
  if(value===undefined) return null;
  if(typeof value!=='string' || !/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value)) ||
    Date.parse(value)<0 || Date.parse(value)>9999999999999) throw problem(400,'Invalid activity time filter.');
  return new Date(value).toISOString();
};

export async function activityTimeline({actor,input,records,getRun}) {
  if (actor!=='owner') throw problem(403,'Owner access required.');
  const {employeeId,turnId,itemId,kind,status,after,limit=40}=input;
  const since=timeFilter(input.since),until=timeFilter(input.until);
  if (!Number.isInteger(limit) || limit<1 || limit>100 || (since && until && since>until) ||
      (employeeId!==undefined && (typeof employeeId!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(employeeId))) ||
      (turnId!==undefined && (typeof turnId!=='string' || !hash.test(turnId))) ||
      (itemId!==undefined && (!turnId || typeof itemId!=='string' || !hash.test(itemId))) ||
      (kind!==undefined && !/^[a-z][a-z0-9_.-]{1,79}$/.test(kind)) ||
      (status!==undefined && !/^[a-z][a-z0-9_-]{0,40}$/.test(status)))
    throw problem(400,'Invalid activity filter.');
  const run=await getRun();
  if (!run) return {events:[]};
  const fingerprint=digest([run.id,employeeId,turnId,kind,status,since,until,...(itemId?[itemId]:[])]);
  let cursor=until ? reverseTime(Date.parse(until))+'#' : undefined;
  if (after!==undefined) {
    if(typeof after!=='string' || !after.startsWith(fingerprint+':') || !sortKey.test(after.slice(65)))
      throw problem(400,'Activity cursor does not match these filters.');
    cursor=after.slice(65);
  }
  const events=[];
  const partition=turnId ? 'activity-turn#'+turnId : kind==='aws.denied' ? 'activity-aws-denials' : 'company-events';
  const pageResult=more=>({events,...(more && {next:fingerprint+':'+cursor})});
  // Read a fixed-size range of the chronological partition per request. Older rows
  // have no turn index; employee, time and kind queries still include those rows.
  for(let pageNo=0;pageNo<4;pageNo++) {
    const page=await records.list(partition,{after:cursor,limit:100});
    for (const row of page.items) {
      const {pk,sk,version,...event}=row;
      cursor=sk;
      if ((since && event.at<since) || (run.startedAt && event.at<run.startedAt)) return pageResult(false);
      if (!inCompanyRun(run,event.at,event.runId) || (itemId && event.itemId!==itemId) ||
          (kind && event.kind!==kind) || (status && event.status!==status) ||
          (employeeId && event.actor!==employeeId && event.employeeId!==employeeId)) continue;
      events.push(event);
      if (events.length===limit) return pageResult(Boolean(page.next || sk!==page.items.at(-1).sk));
    }
    if (!page.next) return pageResult(false);
  }
  return pageResult(true);
}
