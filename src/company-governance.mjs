import { createHash } from 'node:crypto';
import { eventRows, activeEmployeeTurn } from './company-events.mjs';
import { createWork } from './company-work.mjs';
import { maxCompanyEmployees } from './headcount.mjs';
import { firstAssignmentWrites } from './conversations.mjs';

// The legacy standalone recruiter may only run before this installation uses
// the audited company broker. Keep the existing marker for upgrades. Its old
// policy fields and all historical grants are inert.
const brokerMarker = ['governance:policy','company'];
const permits = new WeakMap();
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const error = (status,message,code) => Object.assign(new Error(message), {status,code});
const deny = code => { throw error(403,'Governance authority denied.',code); };
const requireThat = (condition,status,message) => { if (!condition) throw error(status,message); };
function id(value) {
  requireThat(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(value),400,'Invalid governance identifier.');
  return value;
}
function text(value,max) {
  requireThat(typeof value === 'string' && !!value.trim() && value.length <= max,400,'Invalid governance text.');
  return value.trim();
}
function write([pk,sk],value) {
  return {pk,sk,expect:null,value};
}
function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])]));
  return value;
}
// The store validates the live caller, capacity and reporting line inside
// the same transaction that writes the employment receipt and first DM.
export function employmentWrites(permit,actor,op,employeeId,hire,chiefId = 'ceo') {
  if (!permit) {
    // Commissioned installations only accept brokered employment changes.
    if (chiefId !== 'ceo') deny();
    return [write(brokerMarker,null)];
  }
  const data = permits.get(permit);
  if (!data || data.actor !== actor || data.op !== op) deny();
  if (data.chiefId !== chiefId) throw governanceChanged();
  if (op === 'employee.hire' && (hire?.requestId !== data.requestId || hire?.role?.trim().toLowerCase() !== data.role)) deny();
  return data.changes(employeeId,hire?.affected);
}
export const retirementKey=(actor,requestId)=>digest([actor,requestId]);

// This intent commits in the same transaction as the immutable team and
// governance receipt. Keep only IDs and the original timestamp for replay.
function retirementIntent(actor,requestId,root,affected) {
  const turnId=activeEmployeeTurn()?.turnId;
  return {pk:'governance:retirements',sk:retirementKey(actor,requestId),expect:null,
    value:{actor,requestId,root,affected,at:Date.now(),...(turnId && {turnId})}};
}
export function governanceChanged() {
  return error(409,'Concurrent governance change; retry with the original request ID.','GOVERNANCE_CHANGED');
}

export function createGovernance({records,store}) {
  const get = key => records.get(...key);
  const ceoId = () => store.ceoId ? store.ceoId() : 'ceo';
  const work = createWork({records,employee:id=>store.employee(id),ceoId});
  async function auditTask(actor,taskId,projectId) {
    if (taskId === undefined) return {};
    // Use the same task visibility check as the normal broker before recording attribution.
    const {task} = await work.execute(actor,'task.get',{taskId:id(taskId)});
    if (projectId && /^p-[a-f0-9]{32}$/.test(projectId)) {
      const project = await records.get('projects:catalog',projectId);
      requireThat(project?.goalIds?.includes(task.goalId),409,'Governance task is outside the project.');
    }
    requireThat(task.id===taskId,409,'Incomplete task attribution.');
    if (projectId === undefined && task.goalId) {
      const page = await records.list('projects:goal:'+task.goalId,{limit:2});
      // A task's goal can be attached to several projects. Choose no project unless the link is unambiguous.
      if (page.items.length === 1 && !page.next) return {taskId:task.id,projectId:page.items[0].id};
    }
    return {taskId:task.id};
  }
  async function person(employeeId) {
    const row = await store.employee(id(employeeId));
    requireThat(row && row.desiredState !== 'fired',404,'Employee is unavailable.');
    return row;
  }
  async function actionReceipt(actor,op,input) {
    const requestId = id(input.requestId);
    const key = ['governance:actions:'+actor,digest([op,requestId])];
    const signature = digest(ordered(input));
    const prior = await get(key);
    if (prior && prior.signature !== signature) {
      // An interrupted pre-upgrade hire may already have committed. Its persisted receipt
      // supplies the exact former field the worker now omits when confirming the same hire.
      const oldAmount = prior.audit?.amountCents;
      const sameLegacyHire = op === 'employee.hire' && input.allocationCents === undefined && Number.isSafeInteger(oldAmount) &&
        prior.signature === digest(ordered({...input,allocationCents:oldAmount}));
      requireThat(sameLegacyHire,409,'Governance request ID already used.');
    }
    return {key,prior,resultWrites(result,employeeId,context) {
      const audit = Object.fromEntries(Object.entries({actor,employeeId,...context}).filter(([,v])=>v !== undefined));
      return [write(key,{signature,result,audit}),...eventRows(op,audit,requestId)];
    }};
  }
  // Occupancy includes paused employees. The store enforces the deployment
  // ceiling again at commit, even for simultaneous hires by different people.
  function hiringCapacity(actor,rows,employeeLimit=maxCompanyEmployees) {
    if (!actor) return;
    const current=rows.filter(row=>row.desiredState!=='fired');
    return {headcount:current.length,employeeLimit,
      directReports:current.filter(row=>row.managerId===actor).length,
      remainingHires:Math.max(0,employeeLimit-current.length)};
  }
  async function employment(actor,op,input,perform) {
    const chiefId = await ceoId();
    const assignment = op === 'employee.hire' && input.assignment !== undefined
      ? text(input.assignment,16_000) : undefined;
    if (op==='employee.fire') requireThat(input.agentId!==chiefId,409,'Use workforce retirement to replace the chief executive.');
    const managerId = actor === 'owner' ? chiefId : actor;
    if (op === 'employee.hire' || actor !== 'owner') {
      const manager = await person(managerId);
      if (manager.desiredState !== 'active') deny();
    }
    for (let i=0;i<10;i++) {
      const receipt = await actionReceipt(actor,op,input);
      if (receipt.prior) {
        if (op==='employee.fire') await store.finishRetirement?.();
        return {employee:await store.employee(receipt.prior.result.employeeId),affected:receipt.prior.result.affected};
      }
      const changes = await get(brokerMarker) ? [] : [write(brokerMarker,{brokered:true})];
      const audit = {managerId};
      if (op === 'employee.hire') {
        text(input.role,120);
        requireThat(!['hiringRoles','maxDirectReports','delegationDepth'].some(k=>input[k]!=null),
          400,'Hiring uses the company headcount limit. Omit obsolete delegation fields.');
        audit.projectId = id(input.projectId ?? 'company');
      } else {
        const target = await store.employee(id(input.agentId));
        requireThat(target,404,'Employee is unavailable.');
        audit.managerId = target.managerId ?? undefined;
        if (actor !== 'owner' && target.managerId !== actor) deny();
      }
      Object.assign(audit,await auditTask(actor,input.taskId,audit.projectId));
      const permit = {};
      permits.set(permit,{actor,op,chiefId,requestId:input.requestId,role:op === 'employee.hire' ? input.role.trim().toLowerCase() : undefined,changes(employeeId,affected) {
        if (op === 'employee.fire' && employeeId !== input.agentId) deny();
        if(op==='employee.fire' && affected?.length)
          changes.push(retirementIntent(actor,input.requestId,employeeId,affected));
        const brief = assignment ? firstAssignmentWrites(actor,employeeId,chiefId,input.requestId,assignment) : [];
        return [...changes,...brief,...receipt.resultWrites({employeeId,...(op==='employee.fire' && affected && {affected})},employeeId,audit)];
      }});
      try {
        const result = await perform(permit);
        // An earlier ungoverned hire cannot satisfy an audited hiring request.
        const committed = (await actionReceipt(actor,op,input)).prior;
        requireThat(committed && committed.result.employeeId === result.employee.id,409,'This employee request predates governance. Use a new request ID.');
        return op==='employee.fire' ? {...result,affected:committed.result.affected} : result;
      }
      catch (err) { if (err.code !== 'GOVERNANCE_CHANGED') throw err; }
      finally { permits.delete(permit); }
    }
    throw governanceChanged();
  }
  return {hiringCapacity,hire:(actor,input,perform)=>employment(actor,'employee.hire',input,perform),
    fire:(actor,input,perform)=>employment(actor,'employee.fire',input,perform)};
}
