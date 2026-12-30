// Shared records are optional. Only explicit handoffs and mentions enter chat.
// Nothing here reads an agenda, schedules a turn or marks a delivery complete.
import { createHash } from 'node:crypto';
import { requestId } from './request-id.mjs';
import { eventRows } from './company-events.mjs';
import { boardMessageWrites, mentionedHandles } from './conversations.mjs';
import { inCompanyRun } from './company-run.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const states = ['To Do','In Progress','Closed'];
const fields = {
  'board.list':['kind','projectId','epicId','assigneeId','status','after','limit'],
  'board.get':['taskId'],
  'board.history':['taskId','after','limit'],
  'board.epic':['requestId','title','projectId'],
  'board.task':['requestId','epicId','title','assigneeId'],
  'board.update':['requestId','taskId','expectedVersion','status','assigneeId'],
  'board.comment':['requestId','taskId','expectedVersion','text'],
};
const fail = (status,message) => { throw Object.assign(new Error(message),{status}); };
const invalid = message => fail(400,message);
const insert = (pk,sk,value) => ({pk,sk,value,expect:null});
const data = ({pk,sk,version,...rest}) => rest;
const events = (pk,id) => pk+'#history#'+id;
const eventKey = revision => String(Number.MAX_SAFE_INTEGER-revision).padStart(16,'0');

function text(value,maxBytes) {
  if (typeof value!=='string' || !value.trim() || !value.isWellFormed() || Buffer.byteLength(value)>maxBytes)
    invalid('Supply text up to '+maxBytes+' bytes.');
  return value.trim();
}

async function find(records,pk,id,kind) {
  if (typeof id!=='string' || !/^(?:epic|card)-[a-f0-9]{32}$/.test(id)) invalid('Invalid board ID.');
  const row = await records.get(pk,id);
  if (!row || row.kind!==kind) fail(404,'Board item not found.');
  return row;
}

function pagination({limit=40,after},pattern) {
  if (!Number.isInteger(limit) || limit<1 || limit>100 ||
      (after!==undefined && (typeof after!=='string' || !pattern.test(after)))) invalid('Invalid board page.');
  return {limit,after};
}

async function read({records,store,pk,op,input}) {
  const {kind='task',taskId} = input;
  if (op==='board.list') {
    if (!['epic','task'].includes(kind)) invalid('Choose epic or task.');
    if (kind==='epic' && ['assigneeId','epicId','status'].some(key=>key in input)) invalid('Select a task filter.');
    if (input.status!==undefined && !states.includes(input.status)) invalid('Choose To Do, In Progress or Closed.');
    const prefix = kind==='epic' ? 'epic-' : 'card-';
    const options = pagination(input,/^(?:epic|card)-[a-f0-9]{32}$/);
    if (options.after && !options.after.startsWith(prefix)) invalid('Invalid board cursor.');
    // Preserve the physical cursor even when every item on this page was filtered out.
    const page = await records.list(pk,{prefix,...options});
    const items = page.items.filter(row=>['projectId','epicId','assigneeId','status'].every(key=>
      input[key]===undefined || (key==='assigneeId' && input[key]==='unassigned' ? !row.assigneeId : row[key]===input[key])));
    return {items:items.map(data),...(page.next && {next:page.next})};
  }
  const task = data(await find(records,pk,taskId,'task'));
  if (op==='board.get') {
    const epic = data(await find(records,pk,task.epicId,'epic'));
    const assignee = task.assigneeId && await store.employee(task.assigneeId);
    return {task,epic,assigneeState:task.assigneeId ? assignee?.desiredState ?? 'departed' : 'unassigned'};
  }
  const page = await records.list(events(pk,taskId),pagination(input,/^\d{16}$/));
  return {entries:page.items.map(data),...(page.next && {next:page.next})};
}

async function plan({actor,op,input,records,projects,pk,run,people,id}) {
  const at = new Date().toISOString();
  const changes = [];
  const notify = new Set();
  if (op==='board.epic') {
    const {projectId} = input;
    if (projectId!==undefined) {
      const {project} = await projects.execute(actor,'project.get',{projectId});
      if (!inCompanyRun(run,project.createdAt,project.runId)) fail(404,'Choose a current project.');
    }
    const epic = {id:'epic-'+id,kind:'epic',title:text(input.title,300),createdBy:actor,createdAt:at,
      ...(projectId && {projectId})};
    changes.push(insert(pk,epic.id,epic),...eventRows('board.epic',{actor,runId:run.id,projectId,resourceId:epic.id},id));
    return {changes,result:{epic},notify};
  }
  let task, before;
  if (op==='board.task') {
    const epic = await find(records,pk,input.epicId,'epic');
    task = {id:'card-'+id,kind:'task',epicId:epic.id,title:text(input.title,300),revision:1,
      ...(epic.projectId && {projectId:epic.projectId}),createdBy:actor,createdAt:at,updatedAt:at,status:'To Do',assigneeId:null};
  } else {
    before = await find(records,pk,input.taskId,'task');
    if (input.expectedVersion!==before.revision) fail(409,'Task changed. Reload its history before editing.');
    task = {...data(before),updatedAt:at,revision:before.revision+1};
  }
  if ('assigneeId' in input) {
    const assignee = input.assigneeId;
    if (assignee!=='unassigned' && !people.has(assignee)) invalid('Choose an employee in the current directory.');
    task.assigneeId = assignee==='unassigned' ? null : assignee;
    if (task.assigneeId && task.assigneeId!==before?.assigneeId) notify.add(task.assigneeId);
  }
  if ('status' in input) {
    if (!states.includes(input.status)) invalid('Choose To Do, In Progress or Closed.');
    task.status = input.status;
  }
  if (op==='board.update' && before.status===task.status && before.assigneeId===task.assigneeId)
    invalid('Change the status or assignee.');
  const entry = {revision:task.revision,actor,at,action:op.slice(6),status:task.status,assigneeId:task.assigneeId};
  if (op==='board.comment') {
    entry.text = text(input.text,3000);
    for (const handle of mentionedHandles(entry.text)) {
      const matches = [...people.values()].filter(person=>person.handle?.toLowerCase()===handle);
      if (matches.length!==1) invalid('Check the mentioned employee handles.');
      notify.add(matches[0].id);
    }
  }
  notify.delete(actor);
  // A new DM, its delivery and audit indexes share the 100-write transaction.
  if (notify.size>4) invalid('Mention at most four other employees per comment.');
  for (const recipient of notify) {
    const event = op==='board.comment' ? 'mention' : 'assignment';
    const action = event==='mention' ? 'mentioned you on' : 'assigned you';
    const notice = await boardMessageWrites(records,{actor,recipient,runId:run.id,taskId:task.id,event,requestId:id,at,
      text:'Shared board · '+action+' “'+task.title+'” ('+task.id+'). Check board.get and board.history for context.'});
    changes.push(...notice.changes);
  }
  changes.push({pk,sk:task.id,expect:before?.version ?? null,value:task},
    insert(events(pk,task.id),eventKey(task.revision),entry),
    ...eventRows(op,{actor,runId:run.id,projectId:task.projectId,resourceId:task.id,assigneeId:task.assigneeId},id));
  return {changes,notify,result:{task,notified:[...notify]}};
}

export async function executeBoard(context) {
  const {op,input,actor,records,store,getRun,reorgContext} = context;
  if (!Object.hasOwn(fields,op) || Object.keys(input).some(key=>!fields[op].includes(key)))
    invalid('Unknown board operation or parameter.');
  const run = await getRun();
  if (!run && op==='board.list') return {items:[]};
  if (!run) fail(409,'A current company is required.');
  const pk = 'board#'+run.id;
  if (!fields[op].includes('requestId')) return read({...context,pk});
  const request = requestId(input.requestId);
  const id = hash([run.id,actor,request]).slice(0,32);
  const fingerprint = hash([op,fields[op].map(key=>[key,Object.hasOwn(input,key),input[key]])]);
  const receipt = pk+'#receipts#'+actor;
  async function replay() {
    const row = await records.get(receipt,request);
    if (row && row.fingerprint!==fingerprint) fail(409,'Board request ID already used.');
    return row?.result;
  }
  for (let attempt=0;attempt<6;attempt++) {
    const prior = await replay();
    if (prior) return prior;
    const snapshot = await store.reorgSnapshot();
    if (!snapshot) continue;
    const people = new Map(snapshot.people.map(person=>[person.id,person]));
    if (!people.has(run.id)) fail(409,'Company changed. Refresh before editing.');
    if (actor!=='owner' && people.get(actor)?.desiredState!=='active') fail(403,'Employee unavailable.');
    try {
      const {changes,notify,result} = await plan({...context,pk,run,people,id});
      changes.push(insert(receipt,request,{fingerprint,result}));
      // Reuse the roster-guarded transaction with no reporting-line mutations.
      // A departure cannot race the assignment, its history or the DM.
      const guards = [...new Set([run.id,actor,...notify])].filter(key=>key!=='owner').map(key=>people.get(key));
      reorgContext.authorize?.();
      if (await store.commitReorg({...reorgContext,guards,version:snapshot.version,moves:[],changes})) return result;
    } catch (error) {
      const prior = await replay();
      if (prior) return prior;
      throw error;
    }
  }
  const prior = await replay();
  if (prior) return prior;
  fail(409,'Concurrent board changes. Refresh before editing.');
}
