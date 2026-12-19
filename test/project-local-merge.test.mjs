import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {createLocalProjectGit,localPullNumber} from '../src/project-git-local.mjs';

import { pathFor, taskBranch } from '../src/project-source.mjs';

const exec = promisify(execFile);

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'perottino-local-peer-merge-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const repo = join(directory, 'projects.git');
  const open = () => createLocalProjectGit({directory:repo});
  const git = open();
  const initial = await git.head();
  const inspect = async (...args) => (await exec('git', ['--git-dir='+repo, ...args])).stdout.trim();
  async function deliver(project, jobDigit, content) {
    const job = {
      agentId:'engineer', taskId:'task-'+jobDigit,
      projectId:'p-'+project.repeat(32), jobId:'j-'+jobDigit.repeat(32),
      createdAt:'2026-01-12T12:00:00.000Z', baseSha:initial,
      files:[{path:'public/index.html', content}],
    };
    return {...job, ...await git.deliver(job)};
  }
  return {open,git,initial,inspect,deliver,directory,repo};
}

test('concurrent local PR merges preserve both projects and replay their individual Git receipts', async t => {
  const {open, git, initial, inspect, deliver} = await fixture(t);
  const [a,b] = await Promise.all([deliver('a','1','First app'), deliver('b','2','Second app')]);
  const actors = {reviewerId:'reviewer', mergedBy:'ceo'};
  const [first,second,duplicate] = await Promise.all([git.merge(a,actors), open().merge(b), open().merge(a,actors)]);
  assert.deepEqual(duplicate, first);
  assert.deepEqual(await open().merge(a), first);
  assert.deepEqual(await open().merge(b), second);
  assert.equal(first.sha, a.sha);
  assert.equal(first.prNumber, a.pr.number);
  assert.equal(await inspect('rev-parse', first.mergeSha + '^2'), a.sha);
  assert.match(await inspect('show', '-s', '--format=%B', first.mergeSha), /Project-Reviewer: reviewer\nProject-Merger: ceo/);
  assert.equal(await inspect('rev-parse', second.mergeSha + '^2'), b.sha);
  assert.equal(await inspect('rev-list', '--first-parent', '--count', initial+'..main'), '2');
  assert.equal(await inspect('show', 'main:'+a.path+'/public/index.html'), 'First app');
  assert.equal(await inspect('show', 'main:'+b.path+'/public/index.html'), 'Second app');
});

test('a conflict or ref mismatch cannot move main or create a merge receipt', async t => {
  const {git, initial, inspect, deliver} = await fixture(t);
  const a = await deliver('a','1','First version');
  const b = await deliver('a','2','Conflicting version');
  const id = await git.merge(a);
  const conflict = err => err.status === 409;
  await assert.rejects(git.merge(b), conflict);
  assert.equal(await git.head(), id.mergeSha);
  assert.equal(await inspect('for-each-ref','--format=%(objectname)','refs/perottino/merges/'+b.jobId), '');

  await inspect('update-ref', 'refs/heads/'+b.branch, initial, b.sha);
  await assert.rejects(git.merge(b), conflict);
  await inspect('update-ref', 'refs/heads/'+b.branch, b.sha, initial);
  await inspect('update-ref', 'refs/perottino/reviews/'+b.jobId, initial, b.sha);
  await assert.rejects(git.merge(b), conflict);
  assert.equal(await git.head(), id.mergeSha);
});

test('a local peer review records the exact decision once and rejects a changed head or decision on retry', async t => {
  const {git, open, initial, inspect, deliver} = await fixture(t);
  const handoff = await deliver('a','1','An app');
  const reviewId = 'r-' + 'd'.repeat(32);
  const review = {reviewerId:'reviewer', decision:'approve', reviewId};
  const receipt = {id:reviewId, url:null, sha:handoff.sha, prNumber:handoff.pr.number,state:'APPROVED'};
  assert.deepEqual(await Promise.all([git.publishReview(handoff,review), open().publishReview(handoff,review)]), [receipt, receipt]);
  const marker = 'refs/perottino/peer-reviews/'+handoff.jobId+'/'+reviewId;
  assert.deepEqual(JSON.parse(await inspect('cat-file','-p',marker)), {...review,sha:handoff.sha,prNumber:handoff.pr.number});
  assert.equal(await git.head(), initial);

  const conflict = err => err.status === 409;
  await assert.rejects(git.publishReview(handoff,{...review,decision:'changes'}), conflict);
  await inspect('update-ref','refs/heads/'+handoff.branch,initial,handoff.sha);
  await assert.rejects(git.publishReview(handoff,review), conflict);
  await inspect('update-ref','refs/heads/'+handoff.branch,handoff.sha,initial);
  await git.merge(handoff);
  assert.deepEqual(await open().publishReview(handoff,review),receipt);
  await assert.rejects(git.publishReview(handoff,{...review,reviewId:'r-'+'e'.repeat(32)}), conflict);
});

test('the local adapter verifies a native checkout, independently reviews it, and observes an ordinary Git merge', async t => {
  const {git,repo,directory,initial} = await fixture(t);
  const checkout = join(directory,'checkout');
  const run = async (...args) => (await exec('git',['-C',checkout,...args])).stdout.trim();
  await exec('git',['clone',repo,checkout]);
  await run('config','user.name','Test engineer');
  await run('config','user.email','engineer@example.invalid');
  const work = {projectId:'p-'+'d'.repeat(32),taskId:'work-1'};
  const branch = taskBranch(work), path = pathFor(work.projectId);
  await run('switch','-c',branch);
  await mkdir(join(checkout,path),{recursive:true});
  await writeFile(join(checkout,path,'index.html'),'Hello\n');
  await run('add',path);
  await run('commit','-m','Create project');
  const sha = await run('rev-parse','HEAD');
  await run('push','origin',branch);
  const binding = {...work,sha,prNumber:localPullNumber(work)};
  const observed = await git.inspectPull(binding);
  assert.equal(observed.baseSha,initial);
  const handoff={...work,jobId:'j-'+'e'.repeat(32),native:true,...observed};
  assert.deepEqual(await git.readSnapshot(handoff),[{path:'index.html',content:'Hello\n'}]);
  const proof = await git.publishReview(handoff,{reviewId:'r-'+'f'.repeat(32),reviewerId:'test-reviewer',decision:'approve'});
  assert.equal(proof.state,'APPROVED');
  await assert.rejects(git.confirmMerge(handoff),{status:409});
  await run('switch','main');
  await run('merge','--no-ff','-m','Merge reviewed branch',branch);
  const mergeSha = await run('rev-parse','HEAD');
  await run('push','origin','main');
  assert.deepEqual(await git.confirmMerge(handoff),{sha,mergeSha,prNumber:binding.prNumber});
  await assert.rejects(git.inspectPull(binding),{status:409});
});
