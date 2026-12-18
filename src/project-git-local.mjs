import { publicationSpec } from './project-git-review.mjs';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { author, branchFor, commitMessage, fault, insist, inspectSpec, jobSpec, mergeAttribution, mergeSpec, mergeTrailers, pathFor, shaFormat, sourceFiles, stableId, taskBranch } from './project-source.mjs';

async function git(repo, args, input = '', env = {}, strictUtf8 = false) {
  const child = spawn('git', ['-c','core.hooksPath=/dev/null','--git-dir='+repo,...args], {
    env:{ PATH:'/usr/bin:/bin', LANG:'C', GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1',
      GIT_TERMINAL_PROMPT:'0', ...env }, stdio:['pipe','pipe','pipe'], timeout:15_000,
  });
  const out = [];
  child.stdout.on('data', part => out.push(part));
  child.stderr.resume();
  child.stdin.on('error', () => {});
  const done = new Promise((ok,fail) => {
    child.once('error', fail);
    child.once('close', code => code === 0 ? ok() : fail(Object.assign(fault(503,'Local Git operation failed.'),{gitExitCode:code})));
  });
  child.stdin.end(input);
  await done;
  const data = Buffer.concat(out);
  if (!strictUtf8) return data.toString('utf8');
  try { return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data); }
  catch { throw fault(400,'The source snapshot requires UTF-8 project files.'); }
}
function identity(at) {
  return { GIT_AUTHOR_NAME:author.name,GIT_AUTHOR_EMAIL:author.email,GIT_AUTHOR_DATE:at,
    GIT_COMMITTER_NAME:author.name,GIT_COMMITTER_EMAIL:author.email,GIT_COMMITTER_DATE:at };
}
// Local pull numbers are stable across restarts and changes to the branch tip.
export function localPullNumber(binding) {
  return parseInt(stableId('pr',binding.branch ?? taskBranch(binding)).slice(3,15),16) + 1;
}
export function createLocalProjectGit({ directory }) {
  const repo=resolve(directory);
  let init;
  async function initialize() {
    try { if ((await stat(join(repo,'HEAD'))).isFile()) return; }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    await mkdir(dirname(repo),{recursive:true,mode:0o700});
    const temp=await mkdtemp(join(dirname(repo),'.initialize-git-'));
    try {
      await git(temp,['init','--bare','--initial-branch=main',temp]);
      const tree=(await git(temp,['mktree'])).trim();
      const commit=(await git(temp,['commit-tree',tree,'-m','Initialize projects'], '', identity('2001-01-01T00:00:00Z'))).trim();
      await git(temp,['update-ref','refs/heads/main',commit]);
      try { await rename(temp,repo); } catch (error) {
        if (!['ENOTEMPTY','EEXIST'].includes(error.code)) throw error;
      }
    } finally { await rm(temp,{recursive:true,force:true}); }
  }
  function ready() { return init ??= initialize().catch(error=>{init=undefined;throw error;}); }
  async function publishRef(ref, sha) {
    try { await git(repo,['update-ref',ref,sha,'0'.repeat(40)]); }
    catch (error) {
      const existing=(await git(repo,['rev-parse','--verify',ref])).trim();
      insist(existing===sha,409,'Existing job branch has different content.');
    }
  }
  function localHandoff(input) {
    const handoff = mergeSpec(input, 'local:projects');
    const number = handoff.native ? localPullNumber(handoff) : parseInt(handoff.jobId.slice(2,14),16) + 1;
    insist(handoff.pr.number === number, 409, 'Local PR number does not match the job.');
    return handoff;
  }
  async function readPull(handoff, additionalRef) {
    const {branch,jobId,sha} = handoff;
    const head = 'refs/heads/' + branch;
    const review = 'refs/perottino/reviews/' + jobId;
    const merged = 'refs/perottino/merges/' + jobId;
    const output = await git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', head, review, merged, additionalRef]);
    const refs = new Map(output.trim().split('\n').map(line => line.split(' ')));
    insist(refs.get(head) === sha && (handoff.native || refs.get(review) === sha), 409, 'Local PR no longer matches the reviewed commit.');
    return {refs,head,review,merged};
  }
  return {
    async head() {
      await ready();
      return (await git(repo,['rev-parse','--verify','refs/heads/main'])).trim();
    },
    async inspectPull(input) {
      const binding = inspectSpec(input);
      const {projectId,prNumber,sha} = binding;
      const branch = binding.branch ?? taskBranch(binding);
      insist(branch !== 'main' && prNumber === localPullNumber(binding),409,'Unexpected local PR number.');
      await ready();
      const found = await git(repo,['for-each-ref','--format=%(objectname)','refs/heads/'+branch]);
      insist(found.trim() === sha,409,'The local project branch has changed.');
      const main = (await git(repo,['rev-parse','--verify','refs/heads/main'])).trim();
      const baseSha = (await git(repo,['merge-base',main,sha])).trim();
      insist(baseSha !== sha,409,'The local pull request has already merged.');
      return {repo:'local:projects',path:pathFor(projectId),branch,sha,baseSha,pr:{number:prNumber,url:null,local:true}};
    },
    async readSnapshot(input) {
      const handoff = localHandoff(input);
      await ready();
      // Query the immutable tree, independent of whether the branch has since advanced.
      const tree = handoff.sha+':'+handoff.path;
      const rows = await git(repo,['ls-tree','-r','-l','-z',tree]);
      const files = [];
      let total = 0;
      const entries = rows.split('\0').filter(Boolean);
      insist(entries.length > 0 && entries.length <= 64,400,'A source snapshot supports 1–64 files.');
      for (const entry of entries) {
        const match = /^(100644|100755) blob ([0-9a-f]{40}) +([0-9]+)\t([^\0]+)$/u.exec(entry);
        insist(match,400,'The source snapshot requires regular project files.');
        const [, ,hash,size,path] = match;
        total += Number(size) + Buffer.byteLength(path);
        insist(total <= 65_536,400,'The source snapshot exceeds 64 KiB.');
        const content = await git(repo,['cat-file','blob',hash],'',{},true);
        files.push({path,content});
      }
      return sourceFiles(files);
    },
    async confirmMerge(input) {
      const handoff = localHandoff(input);
      await ready();
      const {refs,merged} = await readPull(handoff,'refs/heads/main');
      let mergeSha = refs.get(merged);
      if (!mergeSha) {
        const main = refs.get('refs/heads/main');
        const sha = handoff.sha;
        const base = (await git(repo,['merge-base',sha,main])).trim();
        insist(base === sha,409,'The reviewed local pull request has not merged.');
        const history = await git(repo,['rev-list','--reverse','--first-parent','--ancestry-path','--parents',sha+'..'+main]);
        const [first,firstParent,...otherParents] = history.trim().split('\n')[0].split(' ');
        if (!first || firstParent === sha) mergeSha = sha;
        else {
          insist(otherParents.includes(sha),409,'The local merge does not match the reviewed head.');
          mergeSha = first;
        }
      }
      return {sha:handoff.sha,mergeSha,prNumber:handoff.pr.number};
    },
    async deliver(input) {
      const job=jobSpec(input);await ready();
      const prefix=pathFor(job.projectId)+'/';
      const temp=await mkdtemp(join(tmpdir(),'perottino-job-'));
      try {
        // The private Git index is this job's working copy. No project files execute or touch the host filesystem.
        const env={GIT_INDEX_FILE:join(temp,'index'),...identity(job.createdAt)};
        await git(repo,['read-tree',job.baseSha],'',env);
        const previous=await git(repo,['ls-tree','-r','--name-only','-z',job.baseSha,'--',prefix]);
        const entries=previous.split('\0').filter(Boolean).map(path=>'0 '+ '0'.repeat(40)+'\t'+path+'\0');
        for (const file of job.files) {
          const blob=(await git(repo,['hash-object','-w','--stdin'],file.content)).trim();
          entries.push('100644 '+blob+'\t'+prefix+file.path+'\0');
        }
        await git(repo,['update-index','-z','--index-info'],entries.join(''),env);
        const tree=(await git(repo,['write-tree'],'',env)).trim();
        const sha=(await git(repo,['commit-tree',tree,'-p',job.baseSha,'-m',commitMessage(job)],'',env)).trim();
        insist(shaFormat.test(sha),503,'Git did not return a commit.');
        const branch=branchFor(job);
        await publishRef('refs/heads/'+branch,sha);
        await publishRef('refs/perottino/reviews/'+job.jobId,sha);
        return {repo:'local:projects',path:pathFor(job.projectId),baseSha:job.baseSha,branch,sha,
          pr:{number:parseInt(job.jobId.slice(2,14),16)+1,url:null,local:true}};
      } finally { await rm(temp,{recursive:true,force:true}); }
    },
    async publishReview(input, assessment) {
      const handoff = localHandoff(input);
      const {reviewId,reviewerId,decision,publicSummary} = publicationSpec(assessment);
      await ready();
      const {jobId,sha,pr} = handoff;
      const ref = 'refs/perottino/peer-reviews/' + jobId + '/' + reviewId;
      const value = JSON.stringify({reviewId,reviewerId,decision,publicSummary,sha,prNumber:pr.number});
      const blob = (await git(repo, ['hash-object','-w','--stdin'],value)).trim();
      const receipt = {id:reviewId,url:null,sha,prNumber:pr.number,state:decision === 'approve' ? 'APPROVED' : 'CHANGES_REQUESTED'};
      for (let attempt = 0; attempt < 6; attempt++) {
        const {refs,head,review,merged} = await readPull(handoff,ref);
        if (refs.has(ref)) {
          insist(refs.get(ref) === blob, 409, 'Local PR review ID already has a different decision.');
          return receipt;
        }
        insist(!refs.has(merged), 409, 'Local pull request has already merged.');
        const tx = ['verify '+head+' '+sha, ...(handoff.native ? [] : ['verify '+review+' '+sha]), 'verify '+merged+' '+'0'.repeat(40), 'create '+ref+' '+blob];
        try {
          await git(repo,['update-ref','--stdin'],tx.join('\n')+'\n');
          return receipt;
        } catch (error) {
          if (attempt === 5) throw error;
        }
      }
    },
    async merge(input, attribution) {
      const actors = mergeAttribution(attribution);
      const handoff = localHandoff(input);
      const {sha,pr} = handoff;
      await ready();
      const main = 'refs/heads/main';
      for (let attempt = 0; attempt < 6; attempt++) {
        const {refs,head,review,merged} = await readPull(handoff,main);
        if (refs.has(merged)) return {sha, mergeSha:refs.get(merged), prNumber:pr.number};
        const base = refs.get(main);
        insist(shaFormat.test(base), 503, 'Local default branch is unavailable.');
        let mergeSha = sha;
        const common = (await git(repo, ['merge-base', base, sha])).trim();
        if (common !== sha) {
          let tree;
          try {
            tree = (await git(repo, ['merge-tree', '--write-tree', '--no-messages', base, sha])).trim();
          } catch (error) {
            if (error.gitExitCode === 1) throw fault(409, 'Local pull request has merge conflicts.');
            throw error;
          }
          insist(shaFormat.test(tree), 503, 'Invalid local merge tree.');
          const message = 'Merge project PR ' + pr.number + (actors ? '\n\n' + mergeTrailers(actors) : '');
          mergeSha = (await git(repo, ['commit-tree', tree, '-p', base, '-p', sha, '-m', message],
            '', identity(new Date().toISOString()))).trim();
        }
        // Compare all refs and record completion atomically, including when another PR has incorporated this head.
        const update = common === sha ? 'verify ' + main + ' ' + base : 'update ' + main + ' ' + mergeSha + ' ' + base;
        const transaction = ['verify ' + head + ' ' + sha, ...(handoff.native ? [] : ['verify ' + review + ' ' + sha]), update, 'create ' + merged + ' ' + mergeSha];
        try {
          await git(repo, ['update-ref','--stdin'], transaction.join('\n') + '\n');
          return {sha, mergeSha, prNumber:pr.number};
        } catch (error) {
          if (attempt === 5) throw error;
          // A concurrent merge may have advanced main or written the receipt. Rebuild against the current refs.
        }
      }
    },
    repo:'local:projects',
  };
}
