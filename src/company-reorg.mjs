import { createHash } from 'node:crypto';
import { requestId } from './request-id.mjs';
import { eventRows } from './company-events.mjs';
import { reorgPolicy } from './company-governance.mjs';
import { reorgMessageWrites } from './conversations.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const proposalKey = run => 'reorg:proposals#'+run;
const inbox = (run,id) => 'reorg:inbox#'+run+'#'+id;
const fields = {
  'reorg.list':['limit','after'], 'reorg.get':['proposalId'],
  'reorg.propose':['requestId','employeeIds','newManagerId','reason','replacesId','expectedMoves','expectedAffectedEmployeeIds'],
  'reorg.decide':['requestId','proposalId','decision','note'], 'reorg.apply':['requestId','proposalId'],
};
const isOpen = p => ['pending','approved'].includes(p.status);
const fail = (status,code,message) => { throw Object.assign(new Error(message),{status,code}); };
const invalid = message => fail(400,'REORG_INVALID',message);
const deny = () => fail(403,'REORG_DENIED','You do not have authority for this reorganization.');
const stale = () => fail(409,'REORG_STALE','Reporting lines or team membership changed. Review the current directory and propose again.');
const state = () => fail(409,'REORG_STATE','This proposal is no longer available for that action.');
const missing = () => fail(404,'REORG_MISSING','Reorganization proposal not found.');
const unique = ids => [...new Set(ids)].sort();
const movement = ({employeeId,fromManagerId,toManagerId}) => [employeeId,fromManagerId,toManagerId];
function text(value,max) {
  if (typeof value !== 'string' || !value.trim() || value.length>max || !value.isWellFormed())
    invalid('Provide an explanation of 1 to '+max+' characters.');
  return value.trim();
}
function reference(id) {
  if (typeof id!=='string' || !/^r-[a-f0-9]{32}$/.test(id)) invalid('Invalid proposal ID.');
  return id;
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));
  return value;
}

// Only the paths that establish authority and the teams being moved are
// part of the approval. Unrelated hiring elsewhere leaves it valid.
function structure(people,chief,proposerId,employeeIds,newManagerId) {
  const person = id => people.get(id);
  const owner = proposerId==='owner';
  if (!owner && (person(proposerId)?.desiredState!=='active' ||
      ![...people.values()].some(p=>p.managerId===proposerId))) deny();
  const approverId = owner ? null : proposerId===chief ? 'owner' : person(proposerId).managerId;
  if (!owner && approverId!=='owner' && person(approverId)?.desiredState!=='active') deny();
  if (!Array.isArray(employeeIds) || !employeeIds.length || employeeIds.length>12 ||
      new Set(employeeIds).size!==employeeIds.length) invalid('Select 1 to 12 distinct people or team leads.');
  if (person(newManagerId)?.desiredState!=='active') invalid('Select an active receiving manager.');
  const roots = new Set(employeeIds);
  const relevant = new Set();
  function path(id) {
    const seen = new Set();
    while (id) {
      if (seen.has(id) || !person(id)) invalid('The reporting path is invalid.');
      seen.add(id);
      relevant.add(id);
      if (id===chief) break;
      id=person(id).managerId;
    }
    if (!seen.has(chief) || (!owner && !seen.has(proposerId))) deny();
    return seen;
  }
  const destination = path(newManagerId);
  const moves = [...roots].sort().map(employeeId=>{
    if (employeeId===proposerId) deny();
    const fromManagerId = person(employeeId)?.managerId;
    if (!fromManagerId || employeeId===chief) invalid('Select current employees below the chief executive.');
    if (destination.has(employeeId)) invalid('A team cannot report to itself or to one of its members.');
    const ancestors=path(employeeId);
    if ([...roots].some(id=>id!==employeeId && ancestors.has(id))) invalid('Select each team only once.');
    if (fromManagerId===newManagerId) invalid('An employee already reports to the selected manager.');
    return {employeeId,fromManagerId,toManagerId:newManagerId};
  });
  const affected = new Set(roots);
  for (const id of affected) {
    relevant.add(id);
    for (const p of people.values()) if (p.managerId===id) affected.add(p.id);
  }
  return {approverId,moves,affectedEmployeeIds:unique(affected),
    fingerprint:hash(unique(relevant).map(id=>[id,person(id).managerId]))};
}

function current(row,people,run) {
  const p = row.proposal;
  if (isOpen(p)) {
    try {
      const plan = structure(people,run,p.proposerId,p.moves.map(m=>m.employeeId),p.newManagerId);
      if (row.fingerprint===plan.fingerprint && p.approverId===plan.approverId) return p;
    } catch (error) {
      if (!['REORG_INVALID','REORG_DENIED'].includes(error.code)) throw error;
    }
    return {...p,status:'stale'};
  }
  return p;
}

function checkPreview(input,plan) {
  if (input.expectedAffectedEmployeeIds!==undefined && (!Array.isArray(input.expectedAffectedEmployeeIds) ||
      hash([...input.expectedAffectedEmployeeIds].sort())!==hash(plan.affectedEmployeeIds))) stale();
  if (input.expectedMoves!==undefined && (!Array.isArray(input.expectedMoves) ||
      input.expectedMoves.some(m=>!m || typeof m!=='object') ||
      hash(input.expectedMoves.map(movement).sort())!==hash(plan.moves.map(movement).sort()))) stale();
}

async function notify(records,runId,people,p,actor,at) {
  const name = id => id==='owner' ? 'Owner' : people.get(id)?.name ?? id;
  const changes = p.moves.map(m=>name(m.employeeId)+' · '+name(m.fromManagerId)+' → '+name(m.toManagerId)).join('\n');
  const send = options => reorgMessageWrites(records,{actor,runId,at,proposalId:p.id,requestId:p.id+'.'+p.status,...options});
  if (p.status==='applied') {
    const members = unique([...p.affectedEmployeeIds,...p.moves.map(m=>m.fromManagerId),p.newManagerId,p.approverId]);
    return send({recipients:members.filter(id=>id && id!==actor),groupTitle:'Reporting change · '+name(p.newManagerId),
      informational:true,text:'Reporting change effective now.\n'+changes+'\n\n'+p.reason+
        '\nEveryone keeps their current assignments and access.'});
  }
  if (p.proposerId==='owner') return {changes:[]};
  if (p.status==='pending') {
    const action = p.approverId==='owner' ? 'Open the proposal to decide.' :
      'Review the affected team with reorg.get and use reorg.decide to approve, return for changes or decline.';
    return send({recipients:[p.approverId],text:'Proposed reporting change '+p.id+' ('+p.affectedEmployeeIds.length+
      ' affected)\n'+changes+'\n\n'+p.reason+'\n'+action});
  }
  const action = p.status==='approved' ? 'Use reorg.apply to put this approved change into effect.' :
    p.status==='returned' ? 'Revise with reorg.propose using this proposal ID as replacesId.' : 'No reporting lines changed.';
  return send({recipients:[p.proposerId],informational:p.status==='declined',
    text:'Reorganization '+p.id+' '+p.status+'. '+(p.note ? p.note+'\n' : '')+action});
}

async function load(records,run,actor,id) {
  const row=await records.get(proposalKey(run),reference(id));
  if (!row) missing();
  if (!['owner',row.proposal.proposerId,row.proposal.approverId].includes(actor)) deny();
  return row;
}
async function read(records,run,actor,op,input,people) {
  const get = async id => current(await load(records,run,actor,id),people,run);
  if (op==='reorg.get') return {proposal:await get(input.proposalId)};
  const {limit=5,after}=input;
  if (!Number.isInteger(limit) || limit<1 || limit>20 ||
      (after!==undefined && (typeof after!=='string' || !/^\d{13}#r-[a-f0-9]{32}$/.test(after)))) invalid('Invalid proposal page.');
  const page=await records.list(inbox(run,actor),{limit,after});
  return {proposals:await Promise.all(page.items.map(row=>get(row.proposalId))),...(page.next && {next:page.next})};
}

async function propose({records,run,actor,people,input,at,changes}) {
  const {fingerprint,...plan} = structure(people,run,actor,input.employeeIds,input.newManagerId);
  checkPreview(input,plan);
  const id='r-'+hash([run,actor,input.requestId]).slice(0,32);
  const proposal = {id,proposerId:actor,status:actor==='owner'?'approved':'pending',...plan,
    newManagerId:input.newManagerId,reason:text(input.reason,1500),createdAt:at};
  if (input.replacesId!==undefined) {
    const old = await load(records,run,actor,input.replacesId);
    if (old.proposal.proposerId!==actor) deny();
    const previous=current(old,people,run);
    if (!['returned','stale'].includes(previous.status) || previous.supersededBy) state();
    proposal.replacesId=previous.id;
    changes.push({pk:old.pk,sk:old.sk,expect:old.version,
      value:{fingerprint:old.fingerprint,proposal:{...previous,supersededBy:id}}});
  }
  const sk=String(9999999999999-Date.parse(at)).padStart(13,'0')+'#'+id;
  for (const user of new Set(['owner',actor,proposal.approverId].filter(Boolean))) {
    changes.push({pk:inbox(run,user),sk,expect:null,value:{proposalId:id}});
  }
  return {proposal,fingerprint,expect:null};
}

async function transition({records,run,actor,people,input,at,op}) {
  const row=await load(records,run,actor,input.proposalId);
  const p=current(row,people,run);
  const applying=op==='reorg.apply';
  if (actor!==(applying ? p.proposerId : p.approverId)) deny();
  if (p.status==='stale') stale();
  if (p.status!==(applying ? 'approved' : 'pending')) state();
  const base={expect:row.version,fingerprint:row.fingerprint};
  if (applying) return {...base,proposal:{...p,status:'applied',appliedAt:at}};
  const decisions = {approve:'approved',decline:'declined',return:'returned'};
  if (typeof input.decision!=='string' || !Object.hasOwn(decisions,input.decision)) invalid('Choose approve, decline or return.');
  const note=input.decision==='approve' && !input.note ? null : text(input.note,1000);
  return {...base,proposal:{...p,status:decisions[input.decision],decidedAt:at,...(note && {note})}};
}

async function mutate(context,receipt) {
  const {records,store,run,people,actor,op,at,changes,version,reorgContext}=context;
  const {proposal:p,fingerprint,expect}=op==='reorg.propose' ? await propose(context) : await transition(context);
  const applying=p.status==='applied';
  const moves=applying ? p.moves : [];
  if (applying || isOpen(p)) {
    const {limit,change}=await reorgPolicy(records,run,p.newManagerId);
    const count=[...people.values()].filter(row=>row.managerId===p.newManagerId).length;
    if (count+p.moves.length>limit) fail(409,'REORG_LIMIT','This change exceeds the receiving manager’s direct report limit.');
    changes.push(applying ? change : {...change,checkOnly:true,value:null});
  }
  const notice=await notify(records,run,people,p,actor,at);
  if (applying) {
    p.announcementId=notice.messageId;
    p.announcementConversationId=notice.conversationId;
    // The same version is checked when sending or saving an ask.manager question.
    changes.push(...await Promise.all(moves.map(async m=>{
      const pk='reorg:routes',sk=m.employeeId;
      const route=await records.get(pk,sk);
      return {pk,sk,expect:route?.version ?? null,value:{managerId:m.toManagerId,proposalId:p.id,at}};
    })));
  }
  const action=op==='reorg.propose' ? 'proposed' : p.status;
  changes.push({pk:proposalKey(run),sk:p.id,expect,value:{proposal:p,fingerprint}},
    {...receipt,value:{...receipt.value,proposal:p}},...notice.changes,
    ...eventRows('reorg.'+action,{actor,runId:run,managerId:p.newManagerId,proposalId:p.id,employeeId:p.moves[0].employeeId,
      status:p.status,conversationId:notice.conversationId,messageId:notice.messageId},[p.id,action],Date.parse(at)));
  const ids = new Set([actor,p.proposerId,p.approverId,p.newManagerId,...p.moves.map(m=>m.employeeId)]);
  const guards = [...ids].filter(id=>id && id!=='owner').map(id=>people.get(id));
  reorgContext.authorize?.();
  const committed=await store.commitReorg({...reorgContext,version,guards,moves,changes});
  if (committed) return {proposal:p};
}

export async function executeReorg({actor,op,input,records,store,getRun,reorgContext}) {
  const readOnly=['reorg.get','reorg.list'].includes(op);
  if (!Object.hasOwn(fields,op) || Object.keys(input).some(k=>!fields[op].includes(k)))
    invalid('Unknown reorganization command or parameter.');
  const run=(await getRun())?.id;
  if (!run) {
    if (op==='reorg.list') return {proposals:[]};
    missing();
  }
  const receipt=readOnly ? null : {pk:'reorg:requests#'+run+'#'+actor,sk:requestId(input.requestId),
    expect:null,value:{signature:hash([op,canonical(input)])}};
  async function replay() {
    const prior=await records.get(receipt.pk,receipt.sk);
    if (!prior) return;
    if (prior.signature!==receipt.value.signature) fail(409,'REORG_CONFLICT','Use a fresh request ID for different instructions.');
    return {proposal:prior.proposal};
  }
  for (let attempt=0;attempt<8;attempt++) {
    if (receipt) {
      const prior=await replay();
      if (prior) return prior;
    }
    const snapshot=await store.reorgSnapshot();
    if (!snapshot) continue;
    const people=new Map(snapshot.people.map(p=>[p.id,p]));
    if (!people.has(run)) stale();
    if (readOnly) return read(records,run,actor,op,input,people);
    try {
      const result=await mutate({records,store,actor,op,input,run,people,version:snapshot.version,
        reorgContext,at:new Date().toISOString(),changes:[]},receipt);
      if (result) return result;
    } catch (error) {
      // Another caller can commit the very same request between our reads.
      const prior=await replay();
      if (prior) return prior;
      throw error;
    }
  }
  fail(409,'REORG_CONFLICT','The company changed during this request. Refresh and retry.');
}
