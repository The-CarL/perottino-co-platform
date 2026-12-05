import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createDeployments } from '../src/company-deployments.mjs';
import { createProjects } from '../src/company-projects.mjs';
import { createWork } from '../src/company-work.mjs';
import { handler as buildStatic } from '../src/delivery-executor.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { createGitHubProjects } from '../src/project-git.mjs';

const exec = promisify(execFile);
const repository = 'example/employee-projects';
const repoInfo = { full_name: repository, private: true, default_branch: 'main' };
const writerId = 11;
const appId = 22;

async function git(cwd, ...args) {
  const { stdout } = await exec('git', ['-c', 'user.name=Employee', '-c', 'user.email=employee@example.invalid', ...args], {
    cwd,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', LANG: 'C' },
  });
  return stdout.trimEnd();
}

// Emulate the GitHub API surface the broker uses, reading every source object from the actual pushed repository.
function githubFixture(bareRepo) {
  const inspect = (...args) => git(bareRepo, ...args);
  const apiPrefix = '/repos/' + repository;
  const reviews = [];
  let pull;
  async function fetchImpl(raw, init) {
    const url = new URL(raw);
    assert.equal(url.origin, 'https://api.github.com');
    assert.ok(url.pathname === apiPrefix || url.pathname.startsWith(apiPrefix + '/'));
    assert.ok(['Bearer writer-fixture', 'Bearer app-fixture'].includes(init.headers.Authorization));
    const path = url.pathname.slice(apiPrefix.length);
    if (init.method === 'GET') {
      if (!path) return Response.json(repoInfo);
      if (path === '/pulls/1') return Response.json({
        ...pull,
        head: { ref: pull.branch, sha: await inspect('rev-parse', pull.branch), repo: repoInfo },
        base: { ref: 'main', sha: pull.baseSha, repo: repoInfo },
      });
      if (path === '/pulls/1/reviews') return Response.json(reviews);
      const [, group, kind, sha] = path.split('/');
      assert.equal(group, 'git');
      assert.match(sha, /^[a-f0-9]{40}$/);
      if (kind === 'commits') return Response.json({ sha, tree: { sha: await inspect('rev-parse', sha + '^{tree}') } });
      if (kind === 'trees') {
        const listing = await inspect('ls-tree', '-l', ...(url.searchParams.has('recursive') ? ['-r'] : []), sha);
        const tree = listing.split('\n').map(line => {
          const [, mode, type, sha, size, path] = /^(\d+) (\w+) ([a-f0-9]+)\s+(\d+|-)\t(.+)$/.exec(line);
          return { mode, type, sha, path, ...(size !== '-' && { size: Number(size) }) };
        });
        return Response.json({ sha, truncated: false, tree });
      }
      if (kind === 'blobs') {
        const { stdout } = await exec('git', ['--git-dir', bareRepo, 'cat-file', 'blob', sha], { encoding: 'buffer' });
        return Response.json({ sha, size: stdout.length, encoding: 'base64', content: stdout.toString('base64') });
      }
    }
    if (path === '/pulls/1/reviews' && init.method === 'POST') {
      assert.equal(init.headers.Authorization, 'Bearer app-fixture');
      const body = JSON.parse(init.body);
      assert.equal(body.event, 'APPROVE');
      assert.equal(body.commit_id, await inspect('rev-parse', pull.branch));
      const review = { id: 101, body: body.body, state: 'APPROVED', user: { id: appId }, commit_id: body.commit_id,
        html_url: 'https://github.com/' + repository + '/pull/1#pullrequestreview-101' };
      reviews.push(review);
      return Response.json(review, { status: 201 });
    }
    assert.fail('Unexpected GitHub operation ' + init.method + ' ' + path);
  }
  return {
    git: createGitHubProjects({ repository, getToken: async () => 'writer-fixture',
      getReviewerToken: async () => ({ token: 'app-fixture', actorId: appId }), fetchImpl }),
    open(branch, baseSha) {
      pull = { number: 1, branch, baseSha, user: { id: writerId }, state: 'open', merged: false, draft: false };
    },
    merged(mergeSha) { Object.assign(pull, { state: 'closed', merged: true, merge_commit_sha: mergeSha }); },
    reviews,
  };
}

test('an employee tests before push and a separate checkout reviews and confirms the exact native PR merge', async t => {
  const root = await mkdtemp(join(tmpdir(), 'company-native-pr-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bare = join(root, 'projects.git');
  const author = join(root, 'author');
  const reviewer = join(root, 'reviewer');
  await git(root, 'init', '--bare', '--initial-branch=main', bare);
  await git(root, 'clone', bare, author);
  await git(author, 'commit', '--allow-empty', '-m', 'Initialize projects');
  await git(author, 'push', 'origin', 'main');
  const baseSha = await git(author, 'rev-parse', 'HEAD');
  const provider = githubFixture(bare);

  const records = makeSqliteRecords({ filename: join(root, 'company.sqlite') });
  t.after(() => records.close());
  const store = { employee: async id => ({ id, managerId: id === 'ceo' ? null : 'ceo' }), ceoId: () => 'ceo' };
  const work = createWork({ records, employee: store.employee, ceoId: store.ceoId });
  const projects = createProjects({ records, work, store, git: provider.git, nativeAuthoring: true,
    getBuild: async (actor, target) => (await delivery.status(actor, target)).build });
  const delivery = createDeployments({ records, projects, execute: buildStatic, origin: 'https://preview.invalid' });
  const { goal } = await work.execute('owner', 'goal.create', {
    accountableId: 'ceo', outcome: 'A greeting app', successCriteria: 'Shows Hello', requestId: 'brief' });
  const { task } = await work.execute('ceo', 'task.create', {
    goalId: goal.id, assigneeId: 'engineer', title: 'Build a greeting', acceptance: 'A tested PR', requestId: 'assign' });
  const { claimToken } = await work.execute('engineer', 'task.claim', { taskId: task.id, requestId: 'claim' });
  const { project } = await projects.execute('engineer', 'project.create', {
    goalId: goal.id, taskId: task.id, name: 'Greeting', requestId: 'project' });

  const branch = 'jobs/' + project.id + '/' + task.id;
  await git(author, 'switch', '-c', branch);
  const authorApp = join(author, project.path);
  await mkdir(join(authorApp, 'test'), { recursive: true });
  await writeFile(join(authorApp, 'test/greeting.test.mjs'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import build from '../build.mjs';",
    "test('greeting', () => assert.strictEqual(build()[0].content, '<h1>Hello</h1>'));",
  ].join('\n'));
  const buildSource = greeting => 'export default () => [{path:"public/index.html",content:"<h1>' + greeting + '</h1>"}];\n';
  await writeFile(join(authorApp, 'build.mjs'), buildSource('Goodbye'));
  const runTests = cwd => exec(process.execPath, ['test/greeting.test.mjs'], { cwd, env: { PATH: process.env.PATH } });
  await assert.rejects(runTests(authorApp), error => error.code === 1);
  await writeFile(join(authorApp, 'build.mjs'), buildSource('Hello'));
  await runTests(authorApp);
  assert.equal(await git(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/'), 'refs/heads/main');
  await git(author, 'add', project.path);
  await git(author, 'commit', '-m', 'Render greeting');
  const sha = await git(author, 'rev-parse', 'HEAD');
  await git(author, 'push', '-u', 'origin', branch);
  provider.open(branch, baseSha);
  const target = { projectId: project.id, taskId: task.id, commitSha: sha };
  const submission = { ...target, prNumber: 1, requestId: 'register' };
  await assert.rejects(projects.execute('engineer', 'project.handoff', {
    ...submission, commitSha: baseSha, requestId: 'stale-head',
  }), error => error.status === 409);
  const { handoff } = await projects.execute('engineer', 'project.handoff', submission);
  assert.equal(handoff.sha, sha);
  assert.equal(handoff.branch, branch);
  assert.equal(handoff.pr.url, 'https://github.com/' + repository + '/pull/1');
  assert.equal((await delivery.build('engineer', { ...target, requestId: 'build' })).testsPassed, 1);
  await work.execute('engineer', 'task.submit', { taskId: task.id, claimToken,
    evidence: [handoff.pr.url, sha], requestId: 'submit' });

  await git(root, 'clone', bare, reviewer);
  await git(reviewer, 'checkout', '--detach', sha);
  assert.equal(await git(reviewer, 'rev-parse', 'HEAD'), sha);
  assert.match(await git(reviewer, 'diff', 'main...HEAD'), /Hello/);
  await runTests(join(reviewer, project.path));
  const assessment = { ...target, decision: 'approve', note: 'Checked the diff and reran the greeting test.', requestId: 'approve' };
  await assert.rejects(projects.execute('engineer', 'project.review', assessment), error => error.status === 403);
  const { review } = await projects.execute('ceo', 'project.review', assessment);
  assert.equal(review.reviewerId, 'ceo');
  assert.equal(review.publication.state, 'APPROVED');
  assert.deepEqual(provider.reviews.map(row => [row.user.id, row.commit_id]), [[appId, sha]]);

  const confirm = { ...target, requestId: 'confirm' };
  await assert.rejects(projects.execute('ceo', 'project.merge.confirm', confirm), error => error.status === 409);
  await git(reviewer, 'switch', 'main');
  await git(reviewer, 'merge', '--no-ff', '--no-edit', sha);
  const mergeSha = await git(reviewer, 'rev-parse', 'HEAD');
  await git(reviewer, 'push', 'origin', 'main');
  provider.merged(mergeSha);
  const { merge } = await projects.execute('ceo', 'project.merge.confirm', { ...confirm, requestId: 'merged' });
  assert.equal(merge.sha, sha);
  assert.equal(merge.mergeSha, await git(bare, 'rev-parse', 'main'));
  assert.equal(merge.confirmedBy, 'ceo');
  assert.equal((await projects.execute('owner', 'project.review.status', target)).merge.mergeSha, mergeSha);
});
