// Synthetic founder and deterministic employees for the local acceptance test.
// The real company scheduler and mail pipeline operate on a disposable company and local Git repository.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createLocalProjectGit, localPullNumber} from '../../src/project-git-local.mjs';
import {createApp} from '../../src/server.mjs';
import {createStore} from '../../src/store.mjs';
import {makeSqliteRecords} from '../../src/foundation-records.mjs';
import {createCompanyMail} from '../../src/company-mail.mjs';
import {createEmailIngress} from '../../src/email-ingress.mjs';
import {hashPassword} from '../../src/auth.mjs';

const offset = Number(process.argv[3]);
if (offset) {
  const Clock = Date;
  globalThis.Date = class extends Clock {
    constructor(...args) { super(...(args.length ? args : [Clock.now()+offset])); }
    static now() { return Clock.now()+offset; }
  };
}
const dataDir = process.argv[2], domain = 'company.invalid';
const topicArn = 'local:synthetic-mail', token = 'a'.repeat(52), founder = 'founder@example.invalid';
const handoffPath = 'projects/country-sample/registry.json', sourcePath = 'projects/country-sample/release.json';
const action = (op,input={}) => ({op,input});
const taskTitle = change => change ? 'Add the American region to the app.' : 'Publish the country code app.';
const criteria = 'Implement the CLI, run its project tests, and return the reviewed commit.';
const remote = join(dataDir, 'projects.git');
const guidance = 'Test each project with node --test verify.mjs from its project directory.';
const commandEnv = { PATH:process.env.PATH, GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1', GIT_TERMINAL_PROMPT:'0',
  GIT_AUTHOR_NAME:'Local test employee', GIT_AUTHOR_EMAIL:'employee@example.invalid',
  GIT_COMMITTER_NAME:'Local test employee', GIT_COMMITTER_EMAIL:'employee@example.invalid' };
function git(cwd,...args) {
  return execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{cwd,env:commandEnv,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
}
async function checkout(owner) {
  const cwd = await mkdtemp(join(dataDir, owner+'-'));
  git(cwd,'clone','--quiet',remote,'.');
  return cwd;
}
async function testProject(cwd, projectId) {
  assert.equal(await readFile(join(cwd,'AGENTS.md'),'utf8'),guidance);
  const output = execFileSync(process.execPath,['--test','verify.mjs'],{cwd:join(cwd,'apps',projectId),env:commandEnv,encoding:'utf8'});
  assert.match(output,/pass 1/);
}
await createLocalProjectGit({directory:remote}).head();
if (!offset) {
  const guidanceCheckout = await checkout('lead');
  await writeFile(join(guidanceCheckout,'AGENTS.md'),guidance);
  git(guidanceCheckout,'add','AGENTS.md');
  git(guidanceCheckout,'commit','-m','Publish team testing guidance');
  git(guidanceCheckout,'push','origin','main');
}

const note = 'Keep stable ISO alpha-2 identifiers when adding a display region.';
async function decide(ctx) {
  const steps = ctx.steps;
  for (const s of steps) if (s.result?.error) throw Error(s.op+' rejected: '+s.result.error);
  if (ctx.kind === 'mail') {
    if (!ctx.trustedOwner) return action('pass');
    const change = ctx.message.text.includes('region');
    const engineer = ctx.directory.find(e=>e.role === 'Engineer');
    if (!steps.length) return action('goal.create',{outcome:taskTitle(change),successCriteria:criteria});
    const goalId = steps[0].result.goal.id;
    if (change) {
      if (steps.length === 1) return action('files.read',{path:handoffPath});
      if (steps.length === 2) return action('project.attach',{goalId,projectId:JSON.parse(steps[1].result.file.text).projectId});
      if (steps.length === 3) return action('task.create',{goalId,assigneeId:engineer.id,title:taskTitle(true),acceptance:criteria});
    } else if (steps.length === 1) return action('employee.hire',{role:'Engineer',goalId,
      title:taskTitle(false),acceptance:criteria});
    return action('pass');
  }
  if (ctx.kind === 'review') {
    const [sha,projectId] = ctx.task.evidence;
    const target = {projectId,taskId:ctx.task.id,commitSha:sha};
    if (!steps.length) {
      const cwd = await checkout('reviewer');
      git(cwd,'checkout','--detach',sha);
      assert.equal(git(cwd,'rev-parse','HEAD'),sha);
      await testProject(cwd,projectId);
      return action('project.review',{...target,decision:'approve',note:'Inspected the submitted revision and ran its test command.'});
    }
    if (steps.length === 1) {
      assert.equal(steps[0].result.review.publication.state,'APPROVED');
      const cwd = await checkout('integrator');
      git(cwd,'merge','--ff-only',sha);
      git(cwd,'push','origin','main');
      return action('project.merge.confirm',target);
    }
    assert.equal(steps[1].result.merge.mergeSha,sha);
    return action('task.review',{decision:'accept',note:'Verified the tested commit and its merge.'});
  }
  if (ctx.kind === 'close') return action('goal.close',{requesterReply:'The app is ready. '+ctx.results[0].evidence[0]});
  if (ctx.kind === 'plan') throw Error('The brief must carry the initial task.');
  if (ctx.kind !== 'task') return action('pass');
  const change = ctx.task.title === taskTitle(true);
  if (ctx.task.workStep === 0) {
    if (!change) {
      if (!steps.length) return action('project.create',{name:'Country codes'});
      const projectId = steps[0].result.project.id;
      if (steps.length === 1) return action('files.write',{path:handoffPath,text:JSON.stringify({projectId,source:'ISO 3166-1: CA, US'}),expectedVersion:0});
      if (steps.length === 2) return action('knowledge.save',{projectId,text:note});
      if (steps.length === 3) return action('mail.send',{to:'ceo@'+domain,subject:'Country data handoff',text:'The source registry and ISO code decision are recorded.'});
      return action('task.progress',{note:JSON.stringify({projectId,baseSha:null})});
    }
    if (!steps.length) return action('files.read',{path:handoffPath});
    const projectId = JSON.parse(steps[0].result.file.text).projectId;
    if (steps.length === 1) return action('knowledge.list',{projectId});
    if (!steps[1].result.memories.some(m=>m.text===note)) throw Error('Durable source decision missing');
    if (steps.length === 2) return action('project.history',{projectId});
    const prior = steps[2].result.handoffs[0];
    return action('task.progress',{note:JSON.stringify({projectId,baseSha:prior.sha})});
  }
  const {projectId,baseSha} = JSON.parse(ctx.task.progress);
  if (!steps.length) {
    const cwd = await checkout('engineer');
    const taskId = ctx.task.id;
    const branch = 'jobs/'+projectId+'/'+taskId;
    git(cwd,'switch','-c',branch);
    if (baseSha) assert.equal(git(cwd,'rev-parse','HEAD'),baseSha);
    const project = join(cwd,'apps',projectId);
    await mkdir(project,{recursive:true});
    if (!change) await writeFile(join(project,'README.md'),'Public reference sample from ISO 3166-1.');
    const codes = change ? ['CA / Americas','US / Americas'] : ['CA','US'];
    await writeFile(join(project,'countries.mjs'),'console.log('+JSON.stringify(codes.join(', '))+');\n');
    await writeFile(join(project,'verify.mjs'),[
      "import test from 'node:test';", "import assert from 'node:assert/strict';",
      "import {execFileSync} from 'node:child_process';",
      "test('CLI lists the country codes',()=>assert.equal(execFileSync(process.execPath,['countries.mjs'],{encoding:'utf8'}).trim(),"+JSON.stringify(codes.join(', '))+"));",
    ].join('\n'));
    await testProject(cwd,projectId);
    git(cwd,'add','apps/'+projectId);
    git(cwd,'commit','-m',ctx.task.title);
    git(cwd,'push','origin',branch);
    return action('project.handoff',{projectId,commitSha:git(cwd,'rev-parse','HEAD'),
      prNumber:localPullNumber({projectId,taskId}),...(baseSha && {previousSha:baseSha})});
  }
  const handoff = steps[0].result.handoff;
  if (steps.length === 1) return action('files.write',{path:sourcePath,expectedVersion:change?1:0,
    text:JSON.stringify({projectId,taskId:ctx.task.id,sha:handoff.sha,pr:handoff.pr.number})});
  return action('task.submit',{note:'Ran the company project test command before pushing.',evidence:[handoff.sha,projectId]});
}

const app = createApp({dataDir,username:'owner',passwordHash:await hashPassword('acceptance-owner'),nativeWorkspace:true,decide:async ctx=>{
  try {
    const chosen = await decide(ctx);
    process.send({step:[ctx.kind,ctx.task?.workStep,chosen.op]});
    return chosen;
  } catch (e) {process.send({failure:e.message}); throw e;}
}});
await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
const store = createStore(dataDir), records = makeSqliteRecords({filename:join(dataDir,'company.sqlite')});
const mail = createCompanyMail({store,records,domain});
const receive = createEmailIngress({store,mail,domain,topicArn,readOwnerIdentity:async()=>({address:founder,token})});
process.on('message',async msg=>{
  try {
    if (msg.close) {
      await app.close(); records.close(); store.close(); process.disconnect(); return;
    }
    const {number,reference,text} = msg;
    const headers = ['From: '+founder,'To: ceo@'+domain,'Subject: Country code app','Message-ID: <brief-'+number+'@example.invalid>'];
    if (reference) headers.push('In-Reply-To: '+reference,'References: <brief-1@example.invalid> '+reference);
    const item = {notificationType:'Received',mail:{timestamp:new Date().toISOString(),messageId:'receipt-'+number,source:founder},
      receipt:{recipients:['owner-'+token+'@'+domain],...Object.fromEntries(['dkim','dmarc','spf','spam','virus'].map(k=>[k+'Verdict',{status:'PASS'}]))},
      content:Buffer.from([...headers,'Content-Type: text/plain; charset=utf-8','',text].join('\r\n')).toString('base64')};
    const received=await receive({Records:[{EventSource:'aws:sns',Sns:{TopicArn:topicArn,Message:JSON.stringify(item)}}]});
    process.send({received});
  } catch(e) {process.send({failure:e.message});}
});
process.send({origin:'http://127.0.0.1:'+app.server.address().port});
