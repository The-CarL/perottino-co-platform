// Synthetic founder and deterministic employees for the local acceptance test.
// The employee pulse loop and mail pipeline operate on a disposable company and local Git repository.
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
function checkpoint(focus, tasks = [], options = {}) {
  return action('agenda.save',{focus,goals:tasks.length ? ['Deliver the country code app.'] : [],tasks,
    decision:focus,reason:'Recorded after checking the current request and available results.',...options});
}
async function decide(ctx) {
  const {steps}=ctx;
  for (const s of steps) if (s.result?.error) throw Error(s.op+' rejected: '+s.result.error);
  const resultOf=op=>steps.find(step=>step.op===op)?.result;
  if (ctx.kind==='mail') {
    if (!ctx.trustedOwner) return action('pass');
    const engineer=ctx.directory.find(e=>e.role==='Engineer') ?? resultOf('employee.hire')?.employee;
    if (!engineer) return action('employee.hire',{role:'Engineer'});
    if (!resultOf('dm.send')) return action('dm.send',{peerId:engineer.id,requestReply:true,text:JSON.stringify({
      change:ctx.message.text.includes('region'),threadId:ctx.message.threadId,messageId:ctx.message.messageId})});
    return checkpoint('Waiting for the engineer’s reviewed delivery.');
  }
  if (ctx.kind==='message' && ctx.agent.role==='Engineer') {
    const job=JSON.parse(ctx.message.text);
    if (job.change) {
      if (!resultOf('files.read')) return action('files.read',{path:handoffPath});
      const {projectId}=JSON.parse(resultOf('files.read').file.text);
      if (!resultOf('knowledge.list')) return action('knowledge.list',{projectId});
      assert.ok(resultOf('knowledge.list').memories.some(m=>m.text===note));
      if (!resultOf('project.history')) return action('project.history',{projectId});
      Object.assign(job,{projectId,baseSha:resultOf('project.history').handoffs[0].sha});
    } else {
      if (!resultOf('project.create')) return action('project.create',{name:'Country codes'});
      const projectId=resultOf('project.create').project.id;
      if (!resultOf('files.write')) return action('files.write',{path:handoffPath,expectedVersion:0,text:JSON.stringify({projectId,source:'ISO 3166-1: CA, US'})});
      if (!resultOf('knowledge.save')) return action('knowledge.save',{projectId,text:note});
      if (!resultOf('mail.send')) return action('mail.send',{to:'ceo@'+domain,subject:'Country data handoff',text:'Source registry and ISO code decision recorded.'});
      Object.assign(job,{projectId,baseSha:null});
    }
    return checkpoint('Build and test the requested release.',[JSON.stringify(job)],{nextWakeAt:Date.now()+1000});
  }
  if (ctx.kind==='message' && ctx.agent.isCeo) {
    const {sha,projectId,threadId,messageId}=JSON.parse(ctx.message.text);
    const target={projectId,commitSha:sha};
    if (!resultOf('project.review')) {
      const cwd=await checkout('reviewer');
      git(cwd,'checkout','--detach',sha);
      await testProject(cwd,projectId);
      return action('project.review',{...target,decision:'approve',note:'Inspected this exact commit and ran the project test.'});
    }
    if (!resultOf('project.merge.confirm')) {
      assert.equal(resultOf('project.review').review.publication.state,'APPROVED');
      const cwd=await checkout('integrator');
      git(cwd,'merge','--ff-only',sha);
      git(cwd,'push','origin','main');
      return action('project.merge.confirm',target);
    }
    assert.equal(resultOf('project.merge.confirm').merge.mergeSha,sha);
    if (!resultOf('mail.reply')) return action('mail.reply',{threadId,messageId,text:'The app is ready. '+sha});
    return checkpoint('Delivered the tested release to the founder.',[],{evidence:[sha]});
  }
  if (ctx.kind!=='pulse' || ctx.agent.role!=='Engineer' || !ctx.agenda.tasks.length) return action('pass');
  const {projectId,baseSha,change,threadId,messageId}=JSON.parse(ctx.agenda.tasks[0]);
  if (!resultOf('project.handoff')) {
    const cwd=await checkout('engineer');
    const branch='country-codes/'+(change?'add-region':'first+release');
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
    git(cwd,'commit','-m',taskTitle(change));
    git(cwd,'push','origin',branch);
    return action('project.handoff',{projectId,branch,commitSha:git(cwd,'rev-parse','HEAD'),
      prNumber:localPullNumber({branch}),...(baseSha && {previousSha:baseSha})});
  }
  const {handoff}=resultOf('project.handoff');
  if (!resultOf('files.write')) return action('files.write',{path:sourcePath,expectedVersion:change?1:0,
    text:JSON.stringify({projectId,sha:handoff.sha,pr:handoff.pr.number})});
  if (!resultOf('dm.send')) return action('dm.send',{peerId:ctx.agent.managerId,requestReply:true,
    text:JSON.stringify({projectId,sha:handoff.sha,threadId,messageId})});
  return checkpoint('Sent the tested head to my manager for review.',[],{evidence:[handoff.sha]});
}

const app = createApp({dataDir,username:'owner',passwordHash:await hashPassword('acceptance-owner'),nativeWorkspace:true,decide:async ctx=>{
  try {
    const chosen = await decide(ctx);
    process.send({step:[ctx.kind,ctx.agent.role,chosen.op]});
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
