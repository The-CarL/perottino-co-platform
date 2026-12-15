import { publicationSpec } from './project-git-review.mjs';
import { fault, inspectSpec, insist, mergeSpec, pathFor, projectsRepository, reviewSpec, shaFormat, sourceFiles, taskBranch } from './project-source.mjs';
import { operationEvent, operationFailure } from './telemetry.mjs';
import { getProjectsReviewerCredential } from './project-reviewer-credential.mjs';

function approvalReference(review) {
  if (!review) return undefined;
  const {reviewId,reviewerId,decision}=reviewSpec(review);
  const id=review.publication?.id;
  insist(decision==='approve' && Number.isSafeInteger(id) && id>0,400,'A published GitHub approval is required.');
  return {reviewId,reviewerId,decision,publication:{id}};
}

export function createGitHubProjects({ repository: configured, getToken, getReviewerToken, fetchImpl=fetch }) {
  const repository=projectsRepository(configured);
  const apiRoot='https://api.github.com/repos/'+repository;
  async function session(credential) {
    const token=credential ?? await getToken();
    insist(typeof token==='string' && token.length>0 && token.length<=4096 && !/[\r\n]/.test(token),503,'Projects Git credential unavailable.');
    return async function request(path,{method='GET',body,allow=[]}={}) {
      const url = apiRoot+path;
      const result=await fetchImpl(url,{method,redirect:'error',signal:AbortSignal.timeout(12_000),
        headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'perottino-projects',
          Authorization:'Bearer '+token,...(body && {'Content-Type':'application/json'})},...(body && {body:JSON.stringify(body)})});
      if (allow.includes(result.status)) { await result.body?.cancel(); return null; }
      if (!result.ok) { await result.body?.cancel(); throw Object.assign(fault(503,'Projects Git request failed (HTTP '+result.status+').','provider_rejected'),{providerStatus:result.status}); }
      const parts=[];let size=0;
      for await (const part of result.body) {
        size+=part.length;
        insist(size<=3_000_000,502,'Projects Git response exceeded its limit.');
        parts.push(part);
      }
      try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
      catch { throw fault(502,'Invalid projects Git response.'); }
    };
  }
  async function repoInfo(api) {
    const info=await api('');
    insist(info.full_name?.toLowerCase()===repository.toLowerCase() && typeof info.private==='boolean' && !info.archived,403,'Expected the configured writable projects repository.');
    insist(typeof info.default_branch==='string' && /^[A-Za-z0-9][A-Za-z0-9_./-]{0,160}$/.test(info.default_branch)
      && !info.default_branch.includes('..'),502,'Invalid default branch.');
    return info;
  }
  function treeSha(obj) { insist(shaFormat.test(obj?.sha),502,'Invalid Git object identity.');return obj.sha; }
  async function checkDirectory(api,tree,name) {
    const folder=await api('/git/trees/'+tree);
    insist(!folder.truncated && Array.isArray(folder.tree),502,'Git tree is too large to inspect.');
    const entry=folder.tree.find(x=>x.path===name);
    if (!entry) return null;
    insist(entry.type==='tree' && entry.mode==='040000',409,'Project destination is not a directory.');
    return treeSha(entry);
  }
  async function pullSession(handoff,credential) {
    const api = await session(credential);
    const info = await repoInfo(api);
    const path = '/pulls/' + handoff.pr.number;
    async function readPull() {
      const pr = await api(path,{allow:[404]});
      insist(pr?.number === handoff.pr.number && pr.base?.ref === info.default_branch &&
        pr.base?.ref !== handoff.branch && pr.head?.ref === handoff.branch && pr.head.sha === handoff.sha &&
        pr.head.repo?.full_name?.toLowerCase() === repository.toLowerCase() &&
        pr.base.repo?.full_name?.toLowerCase() === repository.toLowerCase(),
      409,'The pull request target or head has changed.');
      return pr;
    }
    return {api,path,readPull};
  }
  async function inspectPull(input) {
    const binding = inspectSpec(input);
    const {projectId,prNumber,sha} = binding;
    const branch = binding.branch ?? taskBranch(binding);
    const pr = {number:prNumber,url:'https://github.com/'+repository+'/pull/'+prNumber};
    const {readPull} = await pullSession({pr,branch,sha});
    const pull = await readPull();
    insist(pull.state === 'open' && !pull.merged,409,'An open pull request is required.');
    insist(shaFormat.test(pull.base.sha),502,'Invalid GitHub base commit.');
    return {repo:repository,path:pathFor(projectId),baseSha:pull.base.sha,branch,sha,pr};
  }
  async function readSnapshot(input) {
    const handoff = mergeSpec(input,repository);
    const api = await session();
    const commit = await api('/git/commits/'+handoff.sha);
    insist(treeSha(commit) === handoff.sha,502,'Unexpected GitHub commit.');
    const apps = await checkDirectory(api,treeSha(commit.tree),'apps');
    const projectTree = apps && await checkDirectory(api,apps,handoff.projectId);
    insist(projectTree,409,'The project directory is missing from this commit.');
    const listing = await api('/git/trees/'+projectTree+'?recursive=1');
    insist(!listing.truncated && Array.isArray(listing.tree),409,'The project exceeds source snapshot limits.');
    const blobs = listing.tree.filter(entry => entry.type !== 'tree');
    insist(blobs.length > 0 && blobs.length <= 64,400,'A source snapshot supports 1–64 files.');
    let total = 0;
    for (const entry of blobs) {
      insist(entry.type === 'blob' && ['100644','100755'].includes(entry.mode) &&
        typeof entry.path === 'string' && Number.isSafeInteger(entry.size) && entry.size >= 0,
      400,'The source snapshot requires regular project files.');
      treeSha(entry);
      total += entry.size + Buffer.byteLength(entry.path);
    }
    insist(total <= 65_536,400,'The source snapshot exceeds 64 KiB.');
    const files = await Promise.all(blobs.map(async entry => {
      const blob = await api('/git/blobs/'+entry.sha);
      insist(treeSha(blob) === entry.sha && blob.encoding === 'base64' && typeof blob.content === 'string',
        502,'Invalid GitHub blob.');
      const bytes = Buffer.from(blob.content,'base64');
      insist(bytes.length === entry.size,502,'GitHub returned an incomplete blob.');
      let content;
      try { content = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes); }
      catch { throw fault(400,'The source snapshot requires UTF-8 project files.'); }
      return {path:entry.path,content};
    }));
    return sourceFiles(files);
  }
  async function publishReview(input,decision) {
    const handoff = mergeSpec(input,repository);
    const {reviewerId,reviewId,decision:outcome,publicSummary} = publicationSpec(decision);
    const reviewer = await getReviewerToken?.();
    insist(typeof reviewer?.token === 'string' && Number.isSafeInteger(reviewer.actorId) &&
      reviewer.actorId > 0,503,'Enroll the projects reviewer GitHub App to publish a review.','reviewer_unconfigured');
    const {api,path,readPull} = await pullSession(handoff,reviewer.token);
    async function readOpenPull() {
      const pull = await readPull();
      insist(pull.state === 'open' && !pull.merged,409,'The reviewed pull request is closed.');
      return pull;
    }
    const pull = await readOpenPull();
    const actorId = reviewer.actorId;
    insist(Number.isSafeInteger(pull.user?.id) && pull.user.id > 0,503,'Could not verify the GitHub PR author.');
    insist(actorId !== pull.user.id,409,'The App cannot review its own pull request.');
    const event = outcome === 'approve' ? 'APPROVE' : 'REQUEST_CHANGES';
    const state = outcome === 'approve' ? 'APPROVED' : 'CHANGES_REQUESTED';
    const text = 'Project peer review by `' + reviewerId + '` for `' + handoff.sha + '`: ' +
      (outcome === 'approve' ? 'approved.' : 'changes requested.') +
      (publicSummary ? '\n\nReview findings: '+publicSummary.split(',').map(label=>label.replaceAll('-',' ')).join(', ')+'.' : '') +
      '\n\n<!-- perottino-peer-review:' + reviewId + ' -->';
    const reviews = path + '/reviews';
    function receipt(row) {
      if (row?.body !== text || row.commit_id !== handoff.sha || row.user?.id !== actorId) return null;
      insist(row.state !== 'DISMISSED',409,'GitHub dismissed this peer review. A new review decision is required.');
      insist(row.state === state && Number.isSafeInteger(row.id) && row.id > 0,503,'GitHub returned an unexpected review receipt.');
      const url = 'https://github.com/' + repository + '/pull/' + handoff.pr.number + '#pullrequestreview-' + row.id;
      insist(typeof row.html_url === 'string' && row.html_url.toLowerCase() === url.toLowerCase(),
        503,'GitHub returned an unexpected review URL.');
      return {id:row.id,url,sha:handoff.sha,prNumber:handoff.pr.number,state};
    }
    // GitHub has no create-review idempotency key. Search prior pages before ever repeating a POST.
    for (let page = 1; page <= 5; page++) {
      const rows = await api(reviews + '?per_page=100&page=' + page);
      insist(Array.isArray(rows),502,'Invalid GitHub review list.');
      for (const row of rows) {
        const existing = receipt(row);
        if (existing) { await readOpenPull(); return existing; }
      }
      if (rows.length < 100) break;
      insist(page < 5,409,'Could not reconcile the full GitHub review history.');
    }
    await readOpenPull();
    const row = await api(reviews,{method:'POST',body:{event,commit_id:handoff.sha,body:text},allow:[403,404,409,422]});
    insist(row,409,'GitHub declined the peer review. Check repository permissions and pull request state.','provider_rejected');
    const published = receipt(row);
    insist(published,503,'GitHub has not confirmed the published review.');
    await readOpenPull();
    return published;
  }
  async function approvalStatus({api,path},pr,review) {
    const ref=approvalReference(review);
    const [branch,row]=await Promise.all([
      api('/branches/'+encodeURIComponent(pr.base.ref)),
      ref && api(path+'/reviews/'+ref.publication.id,{allow:[404]}),
    ]);
    // The receipt ID was verified against the App identity at publication.
    // GitHub may dismiss that receipt without changing the commit SHA.
    const approvalValid=Boolean(ref && row?.id===ref.publication.id && row.state==='APPROVED' &&
      row.commit_id===pr.head.sha && row.user?.id && row.user.id!==pr.user?.id &&
      row.body?.includes('<!-- perottino-peer-review:'+ref.reviewId+' -->'));
    const protectedBranch=branch.name===pr.base.ref && branch.protected===true;
    return {approvalValid,protectedBranch};
  }
  async function reviewReadiness(input,review) {
    const handoff=mergeSpec(input,repository);
    const session=await pullSession(handoff);
    const pr=await session.readPull();
    insist(pr.state==='open' && !pr.merged,409,'An open pull request is required.');
    const status=await approvalStatus(session,pr,review);
    // Branch protection and mergeability are advisory. Required CI results
    // and approvals are enforced by the repository's rules on the merge.
    const latest=await session.readPull();
    insist(latest.state==='open' && !latest.merged,409,'The pull request is closed.');
    return {...status,mergeableState:latest.draft ? 'draft' : latest.mergeable_state??'unknown'};
  }
  async function confirmMerge(input,review) {
    const handoff = mergeSpec(input,repository);
    const session = await pullSession(handoff);
    const pr = await session.readPull();
    insist(pr.merged === true && pr.state === 'closed',409,'The reviewed pull request has not merged.');
    if (review) {
      const status=await approvalStatus(session,pr,review);
      insist(status.approvalValid && status.protectedBranch,409,'A protected branch and an active GitHub approval are required.');
    }
    insist(shaFormat.test(pr.merge_commit_sha),503,'GitHub has not confirmed the merge commit.');
    return {sha:handoff.sha,mergeSha:pr.merge_commit_sha,prNumber:pr.number,
      ...(typeof pr.merged_at === 'string' && Number.isFinite(Date.parse(pr.merged_at)) && {mergedAt:pr.merged_at})};
  }
  return {repo:repository,inspectPull,readSnapshot,publishReview,reviewReadiness,confirmMerge};
}

export function createRemoteProjectGit({functionName=process.env.PEROTTINO_PROJECTS_GIT_ARN,repository:configured=process.env.PEROTTINO_PROJECTS_REPOSITORY,client}={}) {
  const repository=projectsRepository(configured);
  async function invoke(operation,job,actors,work) {
    insist(typeof functionName==='string' && functionName,503,'Projects Git worker is not configured.');
    const {LambdaClient,InvokeCommand}=await import('@aws-sdk/client-lambda');
    const transport=client ?? new LambdaClient({maxAttempts:1});
    try {
      const result=await transport.send(new InvokeCommand({FunctionName:functionName,Payload:Buffer.from(JSON.stringify({operation,...(job && {job}),...(actors && {actors}),
        ...(work?.taskId && {observation:{taskId:work.taskId,goalId:work.goalId}})}))}));
      insist(result.StatusCode===200 && !result.FunctionError,503,'Projects Git worker is unavailable.');
      const reply=JSON.parse(Buffer.from(result.Payload).toString('utf8'));
      if (!reply?.ok) {
        if (reply?.reason === 'reviewer_unconfigured') throw fault(503,'Enroll the projects reviewer GitHub App to publish a review.',reply.reason);
        throw fault([400,403,409].includes(reply?.status)?reply.status:503,'Projects Git worker declined the operation.');
      }
      return reply.result;
    } finally { if (!client) transport.destroy(); }
  }
  return {
    repo:repository,
    inspectPull:input=>invoke('inspectPull',inspectSpec(input),undefined,input),
    readSnapshot:handoff=>invoke('readSnapshot',mergeSpec(handoff,repository),undefined,handoff),
    reviewReadiness:(handoff,review)=>invoke('reviewReadiness',mergeSpec(handoff,repository),approvalReference(review),handoff),
    confirmMerge:(handoff,review)=>invoke('confirmMerge',mergeSpec(handoff,repository),approvalReference(review),handoff),
    publishReview:(handoff,review)=>invoke('publishReview',mergeSpec(handoff,repository),publicationSpec(review),handoff),
  };
}

const gitOperations=new Map([['inspectPull','git.inspect'],['readSnapshot','git.snapshot'],
  ['publishReview','git.review'],['reviewReadiness','git.inspect'],['confirmMerge','git.confirm_merge']]);

function configuredGit() {
  return createGitHubProjects({
    repository:process.env.PEROTTINO_PROJECTS_REPOSITORY,
    getReviewerToken:()=>getProjectsReviewerCredential({
      secretArn:process.env.PEROTTINO_PROJECTS_GIT_REVIEWER_SECRET_ARN,
      repository:process.env.PEROTTINO_PROJECTS_REPOSITORY,
    }),
    getToken:async()=>{
      const arn=process.env.PEROTTINO_PROJECTS_GIT_SECRET_ARN;
      insist(Boolean(arn),503,'Projects Git credential unavailable.');
      const {SecretsManagerClient,GetSecretValueCommand}=await import('@aws-sdk/client-secrets-manager');
      const client=new SecretsManagerClient({});
      try { return (await client.send(new GetSecretValueCommand({SecretId:arn}))).SecretString; }
      finally { client.destroy(); }
    },
  });
}

export async function runGitWorker(event,getGit=configuredGit) {
  const operation=gitOperations.get(event?.operation);
  if (!operation) {
    operationFailure('git.reject',{httpStatus:400,reason:'invalid_request'});
    return {ok:false,status:400};
  }
  const job=event.job,actors=event.actors;
  const ids={projectId:job?.projectId,jobId:job?.jobId,
    taskId:job?.taskId ?? event.observation?.taskId,goalId:job?.goalId ?? event.observation?.goalId,
    agentId:actors?.mergedBy ?? actors?.reviewerId ?? job?.agentId,reviewId:actors?.reviewId,
    commitSha:job?.sha,prNumber:job?.pr?.number ?? job?.prNumber};
  const start=performance.now();
  try {
    const result=await getGit()[event.operation](job,actors);
    const status=operation==='git.confirm_merge' ? 'merged' : result?.state?.toLowerCase();
    operationEvent(operation,{...ids,commitSha:result?.sha ?? ids.commitSha,
      prNumber:result?.pr?.number ?? result?.prNumber ?? ids.prNumber,mergeSha:result?.mergeSha,
      outcome:'success',status},Math.round(performance.now()-start));
    return {ok:true,result};
  } catch (error) {
    // The provider's error text can contain request bodies or credentials.
    const status=[400,403,409].includes(error?.status) ? error.status : 503;
    const reason=error?.reason ?? ({400:'invalid_request',403:'denied',409:'conflict',503:'service_unavailable'})[status];
    operationFailure(operation,{...ids,reason,httpStatus:error?.providerStatus ?? error?.$metadata?.httpStatusCode ?? status},
      performance.now()-start);
    return {ok:false,status,...(reason==='reviewer_unconfigured' && {reason})};
  }
}

export const handler = event => runGitWorker(event);
