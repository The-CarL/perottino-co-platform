import { createHash } from 'node:crypto';
import { getAgendaEntry } from './company-agenda.mjs';
import { eventRows, activeEmployeeTurn } from './company-events.mjs';
import { createWork } from './company-work.mjs';
import { maxCompanyEmployees } from './headcount.mjs';
import { firstAssignmentWrites } from './conversations.mjs';

const policyKey = ['governance:policy','company'];
const grantKey = id => ['governance:grants',id];
const proposalKey = id => ['governance:proposals',id];
const permits = new WeakMap();
const defaultPolicy = {revision:0,allowCeoPromotions:false,maxDirectReports:maxCompanyEmployees};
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
function integer(value,min,max) {
  requireThat(Number.isSafeInteger(value) && value >= min && value <= max,400,'Invalid governance limit or amount.');
  return value;
}
function clean(row) {
  if (!row) return null;
  const {pk,sk,version,...data} = row;
  return data;
}
// Existing rows may contain retired financial fields. Limit the public authority contract
// while preserving the original data on every compare-and-swap update.
function authorityView(row) {
  if (!row) return null;
  const fields = ['id','employeeId','active','projectId','roles','maxDirectReports','proposalId','proposedBy',
    'evidenceTaskIds','evidenceAgendaRevisions','artifacts','firstHireCase','status','createdAt','approvedBy','approvedAt','revision','allowCeoPromotions',
    'allowHiringDelegation','grantId','grantedBy','delegationDepth'];
  return Object.fromEntries(fields.filter(key=>Object.hasOwn(row,key)).map(key=>[key,row[key]]));
}
function policyFor(row) { return {...defaultPolicy,...authorityView(row)}; }
const grantIdFor = grant => grant?.proposalId ?? grant?.grantId ?? (grant ? 'bootstrap' : undefined);
function write([pk,sk],old,value) {
  return {pk,sk,expect:old?.version ?? null,value:value && {...clean(old),...value}};
}
function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])]));
  return value;
}
function grantFor(id,row,policy,chiefId) {
  // A former chief's stored bootstrap grant never becomes a delegated grant.
  if (id !== chiefId) return row?.proposalId || (row?.grantId && row.grantedBy) ? authorityView(row) : null;
  return {...(authorityView(row) ?? {employeeId:id,active:true,projectId:'*',roles:['*']}),maxDirectReports:policy.maxDirectReports};
}
// grantFor applies the company limit to the chief's bootstrap grant. A
// delegated grant can be narrower, even after an owner updates the policy.
const reportLimit = (policy,grant) => Math.min(policy.maxDirectReports,grant.maxDirectReports);
// Share the governance write fence with concurrent hires, removals and grant
// changes. Receiving reports never creates or expands a hiring grant.
export async function reorgPolicy(records,chiefId,destination) {
  const row = await records.get(...policyKey);
  const policy = policyFor(row);
  const grant = grantFor(destination,await records.get(...grantKey(destination)),policy,chiefId);
  return {limit:grant?.active ? reportLimit(policy,grant) : policy.maxDirectReports,
    change:write(policyKey,row,policy)};
}
function authorityScope(input,policy) {
  const roles = input.roles;
  requireThat(Array.isArray(roles) && roles.length > 0 && roles.length <= 12,400,'Specify allowed hiring roles.');
  const normalized = [...new Set(roles.map(role=>text(role,120).toLowerCase()))];
  requireThat(!normalized.includes('*'),400,'Specify individual hiring roles.');
  return {projectId:id(input.projectId),roles:normalized,maxDirectReports:integer(input.maxDirectReports,1,policy.maxDirectReports)};
}

// Delegation is a separate owner opt-in. The chief can issue a bounded
// grant. A recipient can only pass on a subset and must spend one level.
function canDelegate(policy,grant,isChief) {
  return policy.allowHiringDelegation === true && (isChief || grant?.delegationDepth > 0);
}
function grantAtHire(actor,input,policy,grant,isChief) {
  if ([input.hiringRoles,input.maxDirectReports,input.delegationDepth].every(value=>value === undefined)) return;
  if (!canDelegate(policy,grant,isChief)) deny('HIRING_DELEGATION_DENIED');
  try {
    const scope = authorityScope({...input,roles:input.hiringRoles},policy);
    const delegationDepth = integer(input.delegationDepth ?? 0,0,isChief ? maxCompanyEmployees-1 : grant.delegationDepth-1);
    if (!isChief && (scope.projectId !== grant.projectId || scope.maxDirectReports > grant.maxDirectReports ||
        scope.roles.some(role=>!grant.roles.includes(role)))) deny('HIRING_DELEGATION_LIMIT');
    return {...scope,delegationDepth,active:true,grantedBy:actor,grantId:digest([actor,'employee.hire',input.requestId])};
  } catch (err) {
    if (err.status !== 400) throw err;
    throw error(400,err.message,'HIRING_DELEGATION_LIMIT');
  }
}

// A permit is a process-local capability created by hire/fire after checking the current grant.
// The store joins its version checks and audit writes to the directory transaction.
export function employmentWrites(permit,actor,op,employeeId,hire,chiefId = 'ceo') {
  if (!permit) {
    if (chiefId !== 'ceo' || (actor !== chiefId && actor !== 'owner')) deny();
    // A legacy caller cannot bypass adopted governance, including revocation of the bootstrap CEO.
    return [write(policyKey,null,null)];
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
  async function managerOrSelf(actor,employeeId,chiefId) {
    const employee = await person(employeeId);
    if (actor !== 'owner' && actor !== chiefId && actor !== employeeId && actor !== employee.managerId) deny();
    return employee;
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
      return [write(key,null,{signature,result,audit}),...eventRows(op,audit,requestId)];
    }};
  }
  async function canHire(employeeId) {
    const [row,chiefId] = await Promise.all([get(grantKey(employeeId)),ceoId()]);
    return grantFor(employeeId,row,defaultPolicy,chiefId)?.active === true;
  }
  // A directory snapshot is informative only. Employment commands still
  // condition their writes on current grants, policy and roster versions.
  async function hiringDirectory(actor,rows,employeeLimit=maxCompanyEmployees) {
    const chief=await ceoId();
    const grants=new Map();
    let after;
    do {
      const page=await records.list('governance:grants',{limit:100,after});
      for(const grant of page.items) grants.set(grant.sk,grant);
      after=page.next;
    } while(after);
    const canHire=id=>grantFor(id,grants.get(id),defaultPolicy,chief)?.active===true;
    if (!actor || !canHire(actor)) return {canHire};
    // Reuse the directory and grant snapshot. Only the requesting manager
    // gets their scope. Paused employees still count towards both limits.
    const policy=policyFor(await get(policyKey));
    const grant=grantFor(actor,grants.get(actor),policy,chief);
    const current=rows.filter(row=>row.desiredState!=='fired');
    const directReports=current.filter(row=>row.managerId===actor).length;
    const directReportLimit=reportLimit(policy,grant);
    return {canHire,hiringCapacity:{
      headcount:current.length,employeeLimit,directReports,directReportLimit,
      remainingHires:Math.max(0,Math.min(employeeLimit-current.length,directReportLimit-directReports)),
      ...(canDelegate(policy,grant,actor===chief) && {canDelegateHiring:true}),
      ...(actor===chief ? {canApprovePromotions:policy.allowCeoPromotions}
        : {projectId:grant.projectId,roles:grant.roles,...(grant.proposalId ? {proposalId:grant.proposalId}
          : {grantId:grant.grantId,delegationDepth:grant.delegationDepth})}),
    }};
  }
  async function verifiedWork(subject,projectId,revision,pinned) {
    const entry=await getAgendaEntry(records,subject,revision);
    requireThat(entry?.evidence?.length && !entry.deferral && !entry.requestedDirection,409,
      'Reference a completed outcome in the employee’s journal.');
    for(const ref of entry.evidence) {
      if (pinned && ref!==pinned.ref) continue;
      if (/^[a-f0-9]{40}$/.test(ref)) {
        const result=await records.get('projects:snapshots:'+projectId,ref);
        if (result?.handoff?.agentId===subject && result.handoff.sha===ref && result.handoff.createdAt<=entry.at) return {revision,ref};
      }
      if (Buffer.byteLength(ref)>900 || ref.includes('\0')) continue;
      const file=pinned?.fileVersion
        ? await records.get('file-history#'+ref,String(pinned.fileVersion).padStart(12,'0'))
        : await records.get('file-index',ref);
      if (file?.authorId===subject && file.path===ref && file.size>0 && file.revision && file.updatedAt<=entry.at)
        return {revision,ref,fileVersion:file.revision};
    }
    throw error(409,'Include a nonempty shared file path authored by the employee or a recorded project commit SHA in the evidence.');
  }
  async function execute(actor,op,input = {}) {
    if (actor !== 'owner') requireThat((await person(actor)).desiredState === 'active',403,'Employee is inactive.');
    if (op === 'policy.get') return {policy:policyFor(await get(policyKey))};
    const chiefId = await ceoId();
    if (op === 'governance.get') {
      const employeeId = id(input.employeeId ?? (actor === 'owner' ? chiefId : actor));
      await managerOrSelf(actor,employeeId,chiefId);
      const [p,g] = await Promise.all([get(policyKey),get(grantKey(employeeId))]);
      const policy = policyFor(p);
      return {grant:grantFor(employeeId,g,policy,chiefId),policy};
    }
    if (op === 'promotion.list') {
      // A proposal ID shared in chat is a lookup hint. Apply the same visibility
      // and grant-version checks as a list, including an empty result for a miss.
      let page;
      if (input.proposalId !== undefined) {
        requireThat(input.after === undefined,400,'Use a proposal ID or a page cursor.');
        const row = await get(proposalKey(id(input.proposalId)));
        page = {items:row ? [row] : []};
      } else {
        const limit = integer(input.limit ?? 40,1,100);
        page = await records.list('governance:proposals',{limit,...(input.after && {after:id(input.after)})});
      }
      const proposals = [];
      const grants=new Map();
      for (const row of page.items) {
        if (actor!=='owner' && actor!==chiefId && row.employeeId!==actor && row.proposedBy!==actor &&
            (await store.employee(row.employeeId))?.managerId!==actor) continue;
        const proposal=authorityView(row);
        if (row.status==='pending') {
          if (!grants.has(row.employeeId)) grants.set(row.employeeId,await get(grantKey(row.employeeId)));
          if ((row.grantVersion ?? null)!==(grants.get(row.employeeId)?.version ?? null)) proposal.status='expired';
        }
        proposals.push(proposal);
      }
      return {proposals,...(page.next && {next:page.next})};
    }
    if (!['policy.set','promotion.propose','promotion.approve','grant.restore','grant.revoke'].includes(op))
      throw error(404,'Unknown governance operation.');
    for (let attempt=0; attempt<10; attempt++) {
      const receipt = await actionReceipt(actor,op,input);
      if (receipt.prior) {
        const original = receipt.prior.result;
        return {...Object.fromEntries(Object.entries(original).map(([key,value])=>[key,authorityView(value)])),replayed:true};
      }
      const policyRow = await get(policyKey);
      const policy = policyFor(policyRow);
      const changes = [];
      let result, subject;
      const audit = {policyVersion:policy.revision};
      if (op === 'policy.set') {
        if (actor !== 'owner') deny();
        requireThat(typeof input.allowCeoPromotions === 'boolean',400,'Specify CEO promotion authority.');
        requireThat(input.allowHiringDelegation === undefined || typeof input.allowHiringDelegation === 'boolean',400,'Specify hiring delegation authority.');
        const allowHiringDelegation = input.allowHiringDelegation ?? policy.allowHiringDelegation;
        const next = {revision:policy.revision+1,allowCeoPromotions:input.allowCeoPromotions,
          ...(allowHiringDelegation !== undefined && {allowHiringDelegation}),
          maxDirectReports:integer(input.maxDirectReports,1,maxCompanyEmployees)};
        changes.push(write(policyKey,policyRow,next));
        result = {policy:next}; subject = chiefId;
        audit.policyVersion = next.revision;
      } else if (op === 'promotion.propose') {
        subject = id(input.employeeId);
        const candidate = await person(subject);
        if (subject === chiefId || (actor !== 'owner' && actor !== subject && actor !== candidate.managerId)) deny();
        // The owner may still consider a proposal when CEO approvals are disabled.
        const scope = authorityScope(input,{maxDirectReports:maxCompanyEmployees});
        const firstHireCase = text(input.firstHireCase,2000);
        const evidence=input.evidenceTaskIds??[], revisions=input.evidenceAgendaRevisions??[];
        requireThat(Array.isArray(evidence) && Array.isArray(revisions) && evidence.length+revisions.length>=1 &&
          evidence.length+revisions.length<=12,400,'Reference completed work in the candidate’s agenda or reviewed tasks.');
        const evidenceAgendaRevisions=[...new Set(revisions.map(revision=>integer(revision,1,Number.MAX_SAFE_INTEGER)))];
        const artifacts=await Promise.all(evidenceAgendaRevisions.map(revision=>verifiedWork(subject,scope.projectId,revision)));
        const existing=await get(grantKey(subject));
        const evidenceTaskIds = [...new Set(evidence.map(id))];
        for (const taskId of evidenceTaskIds) {
          const task = await records.get('work:tasks',taskId);
          requireThat(task?.assigneeId === subject && task.status === 'done' && task.review?.decision === 'accept' && task.evidence?.length,
            409,'Evidence must reference reviewed work completed by the candidate.');
        }
        const proposal = {id:digest([actor,op,input.requestId]),employeeId:subject,proposedBy:actor,evidenceTaskIds,...(evidenceAgendaRevisions.length && {evidenceAgendaRevisions}),
          ...(artifacts.length && {artifacts}),firstHireCase,...scope,status:'pending',createdAt:new Date().toISOString()};
        changes.push(write(proposalKey(proposal.id),null,{...proposal,grantVersion:existing?.version ?? null}));
        result = {proposal};
        Object.assign(audit,{managerId:candidate.managerId,proposalId:proposal.id,projectId:proposal.projectId});
      } else if (op === 'promotion.approve') {
        if (actor !== 'owner') {
          if (actor !== chiefId || !policy.allowCeoPromotions) deny();
          const ceo = await get(grantKey(chiefId));
          const authority = grantFor(chiefId,ceo,policy,chiefId);
          if (!authority.active) deny();
          changes.push(write(grantKey(chiefId),ceo,authority));
        }
        const key = proposalKey(id(input.proposalId)), old = await get(key);
        requireThat(old,404,'Promotion proposal not found.');
        requireThat(old.status === 'pending',409,'This proposal is already decided.');
        subject = old.employeeId;
        const candidate = await person(subject);
        const scope = authorityScope(old,policy);
        const g = await get(grantKey(subject));
        requireThat(!g?.active,409,'This employee already holds an active hiring grant.');
        requireThat((old.grantVersion ?? null)===(g?.version ?? null),409,
          'Hiring authority changed. Submit a new proposal with current evidence.');
        for (const revision of old.evidenceAgendaRevisions ?? [])
          await verifiedWork(subject,scope.projectId,revision,old.artifacts?.find(a=>a.revision===revision));
        const proposal = {...authorityView(old),status:'approved',approvedBy:actor,approvedAt:new Date().toISOString()};
        const grant = {employeeId:subject,active:true,...scope,proposalId:proposal.id};
        // A new promotion must not revive delegation rights from a revoked hire.
        const {grantId,grantedBy,delegationDepth,...prior} = g ?? {};
        changes.push(write(policyKey,policyRow,policy),write(key,old,proposal),write(grantKey(subject),prior,grant));
        result = {proposal,grant};
        Object.assign(audit,{managerId:candidate.managerId,proposalId:proposal.id,grantId:proposal.id,projectId:grant.projectId});
      } else if (op === 'grant.restore') {
        if (actor !== 'owner' || input.employeeId !== chiefId) deny();
        await person(chiefId);
        const old = await get(grantKey(chiefId));
        requireThat(old && !old.active,409,'CEO hiring authority is already active.');
        const grant = {...authorityView(old),active:true};
        subject = chiefId;
        changes.push(write(grantKey(subject),old,grant)); result = {grant};
        audit.grantId = grantIdFor(grant);
      } else if (op === 'grant.revoke') {
        subject = id(input.employeeId);
        const employee = await person(subject);
        if (actor !== 'owner' && !(subject !== chiefId && (actor === chiefId || actor === employee.managerId))) deny();
        const old = await get(grantKey(subject)), grant = grantFor(subject,old,policy,chiefId);
        requireThat(grant?.active,409,'This employee has no active grant.');
        grant.active = false;
        changes.push(write(policyKey,policyRow,policy),write(grantKey(subject),old,grant));
        result = {grant};
        Object.assign(audit,{grantId:grantIdFor(grant),projectId:grant.projectId === '*' ? undefined : grant.projectId,managerId:employee.managerId ?? undefined});
      }
      Object.assign(audit,await auditTask(actor,input.taskId,audit.projectId));
      if (!changes.some(c=>c.pk===policyKey[0] && c.sk===policyKey[1])) changes.push(write(policyKey,policyRow,policy));
      if (await records.transact([...changes,...receipt.resultWrites(result,subject,audit)])) return result;
    }
    throw governanceChanged();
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
      const [p,g] = await Promise.all([get(policyKey),get(grantKey(managerId))]);
      const policy = policyFor(p);
      const grant = grantFor(managerId,g,policy,chiefId);
      if (actor !== 'owner' && !grant?.active) deny('HIRING_GRANT_INACTIVE');
      const changes = [write(policyKey,p,policy)];
      const audit = {policyVersion:policy.revision,managerId};
      let delegated;
      if (actor === 'owner' || op === 'employee.hire') audit.grantId = actor === 'owner' ? 'owner' : grantIdFor(grant);
      if (op === 'employee.hire') {
        const role = text(input.role,120).toLowerCase();
        if (actor !== 'owner' && managerId !== chiefId && (grant.projectId !== input.projectId || !grant.roles.includes(role))) deny('HIRING_GRANT_SCOPE');
        delegated = grantAtHire(actor,input,policy,grant,managerId===chiefId);
        const projectId = delegated?.projectId ?? id(input.projectId ?? (managerId === chiefId ? 'company' : ''));
        const directs = (await store.listEmployees()).filter(e=>e.managerId === managerId && e.desiredState !== 'fired').length;
        if (actor !== 'owner' && !(directs < reportLimit(policy,grant)))
          throw error(409,'Direct report limit reached.','DIRECT_REPORT_LIMIT');
        // Serialize same-manager hires and revocation against the count just observed.
        if (grant) changes.push(write(grantKey(managerId),g,grant));
        audit.projectId = projectId;
      } else {
        const target = await store.employee(id(input.agentId));
        requireThat(target,404,'Employee is unavailable.');
        audit.managerId = target.managerId ?? undefined;
        if (actor !== 'owner') {
          if (target.managerId !== actor) deny();
          changes.push(write(grantKey(managerId),g,grant));
          audit.grantId = grantIdFor(grant);
          if (grant.projectId !== '*') audit.projectId = grant.projectId;
        }
      }
      Object.assign(audit,await auditTask(actor,input.taskId,audit.projectId));
      const permit = {};
      permits.set(permit,{actor,op,chiefId,requestId:input.requestId,role:op === 'employee.hire' ? input.role.trim().toLowerCase() : undefined,changes(employeeId,affected) {
        if (op === 'employee.fire' && employeeId !== input.agentId) deny();
        if(op==='employee.fire' && affected?.length)
          changes.push(retirementIntent(actor,input.requestId,employeeId,affected));
        const grantWrites = delegated ? [
          write(grantKey(employeeId),null,{...delegated,employeeId}),
          ...eventRows('grant.delegated',{...audit,actor,employeeId,grantId:delegated.grantId},input.requestId),
        ] : [];
        const brief = assignment ? firstAssignmentWrites(actor,employeeId,chiefId,input.requestId,assignment) : [];
        return [...changes,...grantWrites,...brief,...receipt.resultWrites({employeeId,...(op==='employee.fire' && affected && {affected})},employeeId,audit)];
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
  return {execute,canHire,hiringDirectory,hire:(actor,input,perform)=>employment(actor,'employee.hire',input,perform),
    fire:(actor,input,perform)=>employment(actor,'employee.fire',input,perform)};
}
