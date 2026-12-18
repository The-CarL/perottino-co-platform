import { createHash } from 'node:crypto';
import { eventRows } from './company-events.mjs';
import { createWork } from './company-work.mjs';
import { currentCompanyRun, inCompanyRun } from './company-run.mjs';
import { createProjectReviews } from './company-project-reviews.mjs';
import { branchFor, fault, insist, pathFor, projectFormat, shaFormat, sourceFiles, stableId, taskBranch } from './project-source.mjs';

const projects='projects:catalog';
const jobs='projects:jobs';
const byGoal=id=>'projects:goal:'+id;
const byRun=id=>'projects:run:'+id;
const handoffs=id=>'projects:history:'+id;
const snapshots=id=>'projects:snapshots:'+id;
const fieldValues=({pk,sk,version,...value})=>value;
function paging(input) {
  const {limit=30,after}=input;
  insist(Number.isInteger(limit) && limit>=1 && limit<=100 && (after===undefined || (typeof after==='string' && after.length>0 && after.length<=180)),400,'Invalid project page.');
  return {limit,...(after && {after})};
}
function request(input) {
  insist(typeof input.requestId==='string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(input.requestId),400,'Invalid project requestId.');
  return input.requestId;
}
function ident(value) {
  insist(typeof value==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value),400,'Invalid work identity.');
  return value;
}
const mutation=(pk,sk,expect,value)=>({pk,sk,expect,value});
const next=page=>page.next?{next:page.next}:{};

export function createProjects({records,store,git,nativeAuthoring=false,ceoId=()=>store.ceoId ? store.ceoId() : 'ceo',
  getRun=()=>currentCompanyRun(store),work=createWork({records,employee:id=>store.employee(id),ceoId,getRun}),now=Date.now}) {
  async function leadsCompany(actor) {
    return actor==='owner' || actor===await ceoId();
  }
  async function active(actor) {
    if (actor==='owner') return;
    const employee=await store.employee(ident(actor));
    insist(employee && (employee.desiredState??'active')==='active',403,'Active employee required.');
  }
  async function goal(actor,goalId) {
    return (await work.execute(actor,'goal.get',{goalId:ident(goalId)})).goal;
  }
  async function project(actor,id) {
    insist(typeof id==='string' && projectFormat.test(id),400,'Invalid project ID.');
    const row=await records.get(projects,id);
    insist(row,404,'Project not found.');
    if (row.employeeOwned && inCompanyRun(await getRun(),row.createdAt,row.runId)) return row;
    if (await leadsCompany(actor)) return row;
    for (const goalId of row.goalIds) {
      try { await goal(actor,goalId); return row; }
      catch (e) { if (![403,404].includes(e.status)) throw e; }
    }
    throw fault(404,'Project not found.');
  }
  async function claimed(actor,taskId) {
    insist(actor!=='owner',403,'An assigned employee must publish the work.');
    const {task}=await work.execute(actor,'task.get',{taskId:ident(taskId)});
    insist(task.assigneeId===actor,403,'Only the assigned employee can publish this task.');
    insist(task.status==='running' && task.leaseUntil>now(),409,'Claim the task before publishing code.');
    return task;
  }
  async function create(actor,input) {
    const g=input.goalId===undefined ? null : await goal(actor,input.goalId);
    const runId=g ? g.runId : (await getRun())?.id;
    insist(g || runId,409,'An active company is required.');
    const req=request(input);
    const name=typeof input.name==='string'?input.name.trim():'';
    insist(typeof name==='string' && name.length>0 && name.length<=100,400,'Supply a project name.');
    const legacyId=stableId('p',actor,req);
    const id=runId && runId!=='ceo' ? stableId('p',runId,actor,req) : legacyId;
    // A pre-upgrade retry resolves to the original project in this same goal.
    if (g && id!==legacyId) {
      const prior=await records.get(projects,legacyId);
      if(prior?.goalId===g.id) {
        insist(prior.name===name,409,'Project request already used.');
        return {project:fieldValues(prior)};
      }
    }
    const existing=await records.get(projects,id);
    if (existing) {
      insist(existing.goalId===g?.id && existing.name===name,409,'Project request already used.');
      return {project:fieldValues(existing)};
    }
    if (g) insist(g.status==='active',409,'Project goal must be active.');
    if (g && actor!==g.accountableId && !await leadsCompany(actor)) {
      const task=await claimed(actor,input.taskId);
      insist(task.goalId===g.id,403,'Project is outside this task.');
    }
    insist(git?.repo,503,'Projects Git worker is not configured.');
    const value={id,name,...(runId && {runId}),...(g ? {goalId:g.id,goalIds:[g.id]} : {employeeOwned:true,goalIds:[]}),ownerId:g?.accountableId??actor,createdBy:actor,createdAt:new Date(now()).toISOString(),
      repo:git.repo,path:pathFor(id),latestSha:null,latestTaskId:null,latestHandoff:null};
    const done=await records.transact([
      mutation(projects,id,null,value),...(g ? [mutation(byGoal(g.id),id,null,{id})] : []),
      ...(runId ? [mutation(byRun(runId),id,null,{id})] : []),
      ...eventRows('project.created',{actor,projectId:id,...(g && {goalId:g.id})},id),
    ]);
    if (!done) {
      const winner=await records.get(projects,id);
      insist(winner && winner.name===name && winner.goalId===g?.id,409,'Project request conflict.');
      return {project:fieldValues(winner)};
    }
    return {project:value};
  }
  async function attach(actor,input) {
    const p=await project(actor,input.projectId);
    insist(actor===p.ownerId || await leadsCompany(actor),403,'Project owner required.');
    const g=await goal(actor,input.goalId);
    const req=request(input);
    if (p.goalIds.includes(g.id)) return {project:fieldValues(p)};
    insist(g.status==='active' && p.goalIds.length<64,409,'Cannot attach this goal.');
    const value={...fieldValues(p),...(g.runId && {runId:g.runId}),goalIds:[...p.goalIds,g.id]};
    const link=g.runId && !await records.get(byRun(g.runId),p.id) ? [mutation(byRun(g.runId),p.id,null,{id:p.id})] : [];
    const ok=await records.transact([mutation(projects,p.id,p.version,value),mutation(byGoal(g.id),p.id,null,{id:p.id}),...link,
      ...eventRows('project.attached',{actor,projectId:p.id,goalId:g.id},stableId('a',p.id,g.id,req))]);
    if (!ok) {
      const winner=await project(actor,p.id);
      insist(winner.goalIds.includes(g.id),409,'Project changed. Retry attaching the goal.');
      return {project:fieldValues(winner)};
    }
    return {project:value};
  }
  async function list(actor,input) {
    if (input.goalId) {
      const g=await goal(actor,input.goalId);
      const page=await records.list(byGoal(g.id),paging(input));
      const loaded=await Promise.all(page.items.map(row=>records.get(projects,row.id)));
      return {projects:loaded.filter(Boolean).map(fieldValues),...next(page)};
    }
    const lead=await leadsCompany(actor);
    const run=await getRun();
    if (!run) {
      insist(lead,403,'An active company is required.');
      return {projects:[]};
    }
    const page=await records.list(run.indexedWork ? byRun(run.id) : projects,paging(input));
    const rows=run.indexedWork ? await Promise.all(page.items.map(row=>records.get(projects,row.id))) : page.items;
    return {projects:rows.filter(row=>row && (lead || row.employeeOwned) && inCompanyRun(run,row.createdAt,row.runId)).map(fieldValues),...next(page)};
  }
  function receipt(job,result) {
    insist(result && result.repo===git.repo && result.path===pathFor(job.projectId) && result.branch===branchFor(job) &&
      result.baseSha===job.baseSha && shaFormat.test(result.sha) && Number.isSafeInteger(result.pr?.number) && result.pr.number>0,502,'Invalid Git handoff.');
    const pr=result.pr.local===true && git.repo==='local:projects'
      ? {number:result.pr.number,url:null,local:true}
      : {number:result.pr.number,url:'https://github.com/'+git.repo+'/pull/'+result.pr.number};
    insist(result.pr.url===pr.url,502,'Invalid pull request URL.');
    return {projectId:job.projectId,jobId:job.jobId,taskId:job.taskId,agentId:job.agentId,goalId:job.goalId,
      repo:result.repo,path:result.path,branch:result.branch,sha:result.sha,baseSha:job.baseSha,pr,createdAt:job.createdAt};
  }
  async function commit(actor,input) {
    insist(git?.deliver,503,'Projects Git worker is not configured.');
    let p=await project(actor,input.projectId);
    const taskId=ident(input.taskId),files=sourceFiles(input.files),req=request(input);
    const expected=input.baseSha??null;
    insist(expected===null || (typeof expected==='string' && shaFormat.test(expected)),400,'Invalid project base commit.');
    const jobId=stableId('j',actor,p.id,req);
    const signature=createHash('sha256').update(JSON.stringify([taskId,files,expected])).digest('hex');
    let job=await records.get(jobs,jobId);
    if (job) {
      insist(job.signature===signature,409,'Project commit request already used.');
      if (job.handoff) return {project:fieldValues(p),handoff:job.handoff};
    }
    insist(!p.pendingMerge,409,'The current handoff is being merged. Retry the commit afterward.');
    const task=await claimed(actor,taskId);
    insist(p.goalIds.includes(task.goalId),403,'Task does not belong to this project.');
    if (!job) {
      insist(p.latestSha===expected,409,'Project changed. Read the latest commit before editing.');
      const baseSha=expected??await git.head();
      insist(shaFormat.test(baseSha),502,'Invalid source repository head.');
      const value={jobId,projectId:p.id,goalId:task.goalId,agentId:actor,taskId,signature,expected,baseSha,
        createdAt:new Date(now()).toISOString(),branch:branchFor({projectId:p.id,jobId})};
      await records.transact([mutation(jobs,jobId,null,value),
        ...eventRows('project.commit_requested',{actor,projectId:p.id,taskId,goalId:task.goalId,jobId},jobId)]);
      job=await records.get(jobs,jobId);
      insist(job?.signature===signature,409,'Project request conflicted.');
      if (job.handoff) return {project:fieldValues(await project(actor,p.id)),handoff:job.handoff};
    }
    // A separate execution builds precisely this branch, without ever running its contents.
    // A retry after a lost provider response reconciles the same commit, branch, and PR.
    const result=receipt(job,await git.deliver({...fieldValues(job),files}));
    for (let attempt=0;attempt<5;attempt++) {
      [p,job]=await Promise.all([project(actor,p.id),records.get(jobs,jobId)]);
      if (job.handoff) return {project:fieldValues(p),handoff:job.handoff};
      insist(!p.pendingMerge,409,'The current handoff is being merged. Retry the commit afterward.');
      const current=p.latestSha===job.expected;
      const handoff={...result,status:current?'current':'diverged'};
      const summary=current?{...fieldValues(p),latestSha:handoff.sha,latestTaskId:taskId,latestHandoff:handoff}:fieldValues(p);
      const proposed=[mutation(jobs,jobId,job.version,{...fieldValues(job),handoff}),
        mutation(snapshots(p.id),handoff.sha,null,{handoff,files}),
        mutation(handoffs(p.id),job.createdAt+'#'+jobId,null,handoff),
        ...eventRows('project.committed',{actor,projectId:p.id,taskId,jobId,goalId:job.goalId,status:handoff.status},jobId)];
      if (current) proposed.push(mutation(projects,p.id,p.version,summary));
      if (await records.transact(proposed)) return {project:summary,handoff};
    }
    throw fault(409,'Project changed while recording the Git handoff. Retry this request.');
  }
  async function adoptPull(actor,input) {
    insist(typeof git?.inspectPull==='function',503,'Pull request lookup is unavailable.');
    const taskId=input.taskId===undefined ? null : ident(input.taskId);
    const {branch,prNumber,commitSha,previousSha=null}=input;
    insist(actor!=='owner',403,'Only the publishing employee can record a handoff.');
    insist(Number.isSafeInteger(prNumber) && prNumber>0 && typeof commitSha==='string' && shaFormat.test(commitSha)
      && (previousSha===null || typeof previousSha==='string' && shaFormat.test(previousSha)),400,'Supply the PR number and exact commit SHA.');
    const projectId=input.projectId, jobId=stableId('j','native',actor,projectId,request(input));
    const signature=stableId('s',taskId??branch,prNumber,commitSha,previousSha);
    for (let attempt=0;attempt<5;attempt++) {
      const p=await project(actor,projectId);
      const [prior,snapshot]=await Promise.all([records.get(jobs,jobId),records.get(snapshots(p.id),commitSha)]);
      if (prior) {
        insist(prior.signature===signature,409,'Handoff request already used.');
        return {project:fieldValues(p),handoff:prior.handoff};
      }
      const task=taskId ? await claimed(actor,taskId) : null;
      insist(task ? p.goalIds.includes(task.goalId) : p.employeeOwned,403,'Handoff is outside this project.');
      const binding=task ? {taskId} : {branch};
      const expectedBranch=task ? taskBranch({projectId,taskId}) : branch;
      if (snapshot) {
        const h=snapshot.handoff;
        insist(h.native && h.agentId===actor && (h.taskId??null)===taskId && h.branch===expectedBranch && h.pr.number===prNumber,
          409,'This commit already belongs to another handoff.');
        if (await records.transact([mutation(jobs,jobId,null,{signature,handoff:h})])) return {project:fieldValues(p),handoff:h};
        continue;
      }
      const pullOwner=await records.get('projects:pull-owners',p.repo+'#'+prNumber);
      insist(!pullOwner || (pullOwner.agentId===actor && pullOwner.projectId===p.id),409,'This pull request belongs to another handoff.');
      // The catalog's latest handoff is a display shortcut. Independent employee
      // branches advance their own heads, even when they share one project.
      const perPull=p.employeeOwned && !task;
      const previousHead=pullOwner?.headSha ?? (p.latestHandoff?.pr.number===prNumber ? p.latestSha : null);
      const matches=perPull ? previousHead===previousSha || (!pullOwner && previousSha===p.latestSha) : p.latestSha===previousSha;
      insist(!p.pendingMerge && matches,409,'Project changed. Read the current handoff for this PR before publishing.');
      const result=await git.inspectPull({projectId:p.id,...binding,prNumber,sha:commitSha});
      const local=git.repo==='local:projects' && result?.pr?.local===true;
      const url=local ? null : 'https://github.com/'+p.repo+'/pull/'+prNumber;
      insist(result?.repo===p.repo && result.path===p.path && result.branch===expectedBranch
        && result.sha===commitSha && typeof result.baseSha==='string' && shaFormat.test(result.baseSha)
        && result.pr?.number===prNumber && result.pr.url===url,409,'Pull request does not match the project, branch and commit.');
      if (task) await claimed(actor,taskId);
      const workRef=task ? {taskId,goalId:task.goalId} : {};
      const handoff={native:true,status:'current',projectId:p.id,...workRef,agentId:actor,jobId,
        repo:p.repo,path:p.path,branch:result.branch,baseSha:result.baseSha,sha:commitSha,
        pr:{number:prNumber,url,...(local && {local:true})},createdAt:new Date(now()).toISOString()};
      const summary={...fieldValues(p),latestSha:commitSha,latestTaskId:taskId,latestHandoff:handoff};
      if(await records.transact([
        mutation(projects,p.id,p.version,summary),mutation(snapshots(p.id),commitSha,null,{handoff}),
        mutation('projects:pull-owners',p.repo+'#'+prNumber,pullOwner?.version??null,{agentId:actor,projectId:p.id,headSha:commitSha}),
        mutation(jobs,jobId,null,{signature,handoff}),mutation(handoffs(p.id),handoff.createdAt+'#'+jobId,null,handoff),
        ...eventRows('project.handoff_recorded',{actor,projectId:p.id,...workRef,jobId,prNumber,commitSha},jobId),
      ])) return {project:summary,handoff};
    }
    throw fault(409,'Project changed while recording the pull request. Retry the handoff.');
  }
  async function getSnapshot(actor,input,{source=true}={}) {
    await active(actor);
    const p=await project(actor,input.projectId);
    insist(typeof input.commitSha==='string' && shaFormat.test(input.commitSha),400,'Invalid commit SHA.');
    const taskId=input.taskId===undefined ? undefined : ident(input.taskId),row=await records.get(snapshots(p.id),input.commitSha);
    insist(row && row.handoff.taskId===taskId,404,'Committed project snapshot not found.');
    const reference={projectId:p.id,...(taskId && {taskId}),commitSha:row.handoff.sha,ownerId:p.ownerId};
    if (!source) return reference;
    let files=row.files;
    if (!files && row.handoff.native) {
      insist(typeof git?.readSnapshot==='function',503,'Project source lookup is unavailable.');
      files=sourceFiles(await git.readSnapshot(row.handoff));
      await records.transact([mutation(snapshots(p.id),row.handoff.sha,row.version,{handoff:row.handoff,files})]);
    }
    return {...reference,files};
  }
  const peers=createProjectReviews({records,work,git,project,claimed,request,now});
  async function execute(actor,op,input={}) {
    await active(actor);
    switch (op) {
      case 'project.review': return peers.review(actor,input);
      case 'project.merge.confirm': return peers.confirmMerge(actor,input);
      case 'project.merge':
        insist(!nativeAuthoring,409,'Merge the reviewed head in your checkout and confirm its receipt.');
        return peers.merge(actor,input);
      case 'project.review.status': return peers.status(actor,input);
      case 'project.create': return create(actor,input);
      case 'project.attach': return attach(actor,input);
      case 'project.list': return list(actor,input);
      case 'project.get': return {project:fieldValues(await project(actor,input.projectId))};
      case 'project.handoff': return adoptPull(actor,input);
      case 'project.commit':
        insist(!nativeAuthoring,409,'Publish from your checkout and record the pull request handoff.');
        return commit(actor,input);
      case 'project.snapshot': return getSnapshot(actor,input);
      case 'project.history': {
        const p=await project(actor,input.projectId);
        const page=await records.list(handoffs(p.id),paging(input));
        return {handoffs:page.items.map(fieldValues),...next(page)};
      }
      default: throw fault(404,'Unknown project operation.');
    }
  }
  return {execute,getSnapshot};
}
