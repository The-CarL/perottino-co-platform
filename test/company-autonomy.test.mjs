import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkCompanyDecision, companySdkDecision } from '../src/company-decisions.mjs';
import { defaultCompanyPrinciples } from '../src/company-principles.mjs';
import { createCompanyMail } from '../src/company-mail.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

function company(t) {
  const records = makeSqliteRecords({filename:':memory:'});
  t.after(() => records.close());
  const chief = {id:'e-chief',name:'Jo',handle:'jo',role:'Partner',isCeo:true,desiredState:'active'};
  const report = {id:'e-peer',name:'Kim',handle:'kim',role:'CEO',isCeo:false,managerId:chief.id,desiredState:'active'};
  const staff = [chief, report];
  const store = {
    employee:id=>staff.find(person=>person.id===id),listEmployees:()=>staff,ceoId:()=>chief.id,
  };
  const {execute} = createCompanyService({records,store});
  const mail = createCompanyMail({records,store});
  const pulse = (actor,options={}) => runCompanyPulse({
    actor, mode:'local', execute:(op,input)=>execute(actor.id,op,input), ...options,
  });
  return {chief,report,execute,pulse,mail};
}

test('a chief has no automatic request for direction, even with an active standing mandate', async t => {
  const {chief,execute,pulse} = company(t);
  const defaults = await execute(chief.id,'settings.effective',{});
  assert.match(defaults.settings.mandate,/brief or assignment/);
  assert.match(defaults.settings.mandate,/independently/);
  await execute('owner','settings.update',{requestId:'standing',settings:{mandate:'Maintain the catalog.'}});
  assert.equal(await pulse(chief),'worked');
  const {agenda} = await execute(chief.id,'agenda.get',{});
  assert.equal(agenda.waitingForDirection ?? null,null);
  const {conversations} = await execute('owner','conversations.list',{});
  assert.equal(conversations.length,0);
});

test('a report can keep working after a preview, expose its dependency to its manager and resume on evidence',async t=>{
  const {chief,report,execute,pulse}=company(t);
  let time=Date.now();
  const criteria=['A visitor signs up with verified email.','Recovery restores access.'];
  const checkpoint={focus:'Account delivery',goals:['Release the product'],tasks:['Verify sign-up'],
    decision:'Published a preview.',reason:'The account journey still needs testing.'};
  const plan=fields=>({op:'agenda.save',input:{...checkpoint,...fields}});
  const run=decide=>pulse(report,{now:()=>time,decide});
  const read=async()=>(await execute('owner','agenda.get',{employeeId:report.id})).agenda;
  const working=plan({state:'working',nextAction:'Check a new registration.',acceptanceCriteria:criteria,
    nextActivity:'engineering',nextWakeAt:time+86_400_000});
  assert.equal(await run(()=>working),'worked');
  const first=await read();
  assert.equal(first.nextWakeAt,time+1000);
  time=first.nextWakeAt;
  const waiting=plan({state:'waiting',nextAction:'Confirm delivery.',waitReason:'Verification service is processing.',
    waitOwner:'Verification service',waitEvidence:'receipt:accepted',nextActivity:'review',nextWakeAt:time+3600_000});
  assert.equal(await run(ctx=>{
    assert.deepEqual(ctx.agenda.acceptanceCriteria,criteria);
    assert.equal(ctx.agenda.nextActivity,'engineering');
    return waiting;
  }),'worked');
  const second=await read();
  assert.equal(second.state,'waiting');
  assert.equal(second.nextWakeAt,time+120_000);
  assert.equal(await run(()=>assert.fail('The dependency check is not due.')),'idle');
  await pulse(chief,{now:()=>time,decide:ctx=>{
    if (!ctx.steps.length) return {op:'agenda.summaries',input:{employeeIds:[report.id]}};
    const [summary]=ctx.steps[0].result.agendas;
    assert.equal(summary.waitOwner,'Verification service');
    assert.equal(summary.waitEvidence,'receipt:accepted');
    assert.deepEqual(summary.acceptanceCriteria,criteria);
    return {op:'pass',input:{}};
  }});
  time=second.nextWakeAt;
  assert.equal(await run(ctx=>{
    assert.equal(ctx.agenda.nextActivity,'review');
    return plan({state:'working',nextAction:'Verify recovery.',evidence:['receipt:delivered']});
  }),'worked');
  const resumed=await read();
  assert.equal(resumed.nextWakeAt,time+1000);
  assert.deepEqual(resumed.acceptanceCriteria,criteria);
  assert.equal(resumed.waitOwner,undefined);
  for (const change of [{state:'paused'},{waitOwner:null},{state:'working'},{nextWakeAt:null}])
    assert.throws(()=>checkCompanyDecision(plan({...waiting.input,...change})));
});

function captureDecisions() {
  const calls = new Map();
  class Capture {
    constructor({config}) {this.config=config;}
    startThread() {
      return {run:async (prompt,{outputSchema})=>{
        const [guidance,data] = prompt.split('\n\n');
        const choices = outputSchema.properties.decision.anyOf;
        const operations = choices.map(op=>op.properties.op.enum[0]);
        const hire = choices.find(op=>op.properties.op.enum[0]==='employee.hire')?.properties.input;
        const context = JSON.parse(data);
        const agenda=choices.find(op=>op.properties.op.enum[0]==='agenda.save')?.properties.input;
        calls.set(context.agent.id,{guidance,operations,hire,agenda,owner:this.config.developer_instructions,
          shell:this.config.features.shell_tool,multiAgent:this.config.features.multi_agent,context});
        return {finalResponse:JSON.stringify({decision:{op:'pass',input:{}}})};
      }};
    }
  }
  const decide = (ctx,signal) => companySdkDecision(ctx,signal,{CodexImplementation:Capture});
  return {calls,decide};
}

function checkProductGuidance(guidance) {
  assert.match(guidance,/choose the architecture, tools and implementation/);
  assert.match(guidance,/Shared services, templates and examples are optional.*provision your own resources/);
  assert.match(guidance,/optional PEROTTINO_PROJECT_CUSTOMER_AUTH client.*registered origin/);
  assert.match(guidance,/Choose authentication and hosting.*Protect existing accounts.*enforce authorization/);
  assert.match(guidance,/AWS CLI, SDK or infrastructure as code directly.*PEROTTINO_PROJECT_BALANCER_PREFIX/);
  assert.match(guidance,/delegated application zone.*PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS.*inspect current records/);
  assert.match(guidance,/denied read of shared infrastructure.*authorized alternatives before escalating/);
  assert.match(guidance,/Record any fallback separately from direct access/);
  assert.doesNotMatch(guidance,/use (?:employee )?application\.(?:role|ecs|mapping)|use the DNS-only CloudFormation stack/i);
  assert.doesNotMatch(guidance,/For Cognito use|managed login|Lambda Function URLs with DynamoDB|distinct accountable leaders|hire to fill gaps before/);
}

function checkPurchaseGuidance(text,chief) {
  assert.match(text,/appointed CFO by DM or internal email.*total including fees, currency/);
  assert.match(text,/direct approval.*before accessing.*No self-approval.*payment\.request only asks the owner for enrollment/);
  assert.match(text,/PEROTTINO_PAYMENT_SECRET_ARN only after approval.*never create a replacement/);
  assert.match(text,/Stop if unsafe or declined.*fresh approval.*reconcile uncertain charges/);
  assert.match(text,/every completed purchase.*sanitized copy of the merchant receipt.*shared drive.*files\.write.*files\.fromWorkspace/);
  assert.match(text,/Remove personal data, payment details and private links.*path and version to the CFO.*owner approved/);
  assert.match(text,/receipt is missing.*tell the CFO.*without buying again/);
  assert.match(text,/If appointed CFO.*approve or decline.*owner’s direct approval instead.*specified version.*match it to the approval.*organize it in the shared drive/);
  assert.doesNotMatch(text,/A chat reply never grants approval/);
  const appoint=/first genuine purchase request.*pending hires.*hire one persistent CFO.*employee\.hire.*finance guidance.*receipt filing.*Reuse that appointment/;
  if (chief) assert.match(text,appoint);
  else assert.doesNotMatch(text,/hire one persistent CFO/);
}

test('native employees choose the implementation even with a configured client and custom owner guidance', async t=>{
  const {chief,report,execute,pulse}=company(t);
  const ownerChoice='Keep all customer data within the approved region.';
  await execute('owner','settings.update',{requestId:'scope',settings:{
    companyPrinciples:'Verify delivery against the brief.',instructions:ownerChoice}});
  const key='PEROTTINO_PROJECT_CUSTOMER_AUTH', original=process.env[key];
  t.after(()=>{if(original===undefined) delete process.env[key]; else process.env[key]=original;});
  process.env[key]='{"ClientId":"optional-fixture"}';
  for (const actor of [chief,report]) {
    const {conversation}=await execute('owner','conversations.dm',{peerId:actor.id});
    await execute('owner','messages.post',{conversationId:conversation.id,requestId:'brief-'+actor.id,
      text:'Support account recovery inside the product.'});
    let turn;
    assert.equal(await pulse(actor,{mode:'bedrock',nativeWorkspace:true,
      workspace:{path:join(tmpdir(),actor.id),bindCompanyTools(){return async()=>{};}},
      employeeSession:{async run(ctx,signal,impl,{instructions,operatingInstructions,tool}){
        turn={instructions,operatingInstructions,info:await tool('capabilities.list',{})};
        await tool('pass');
      }}}),'worked');
    checkProductGuidance(turn.instructions);
    checkPurchaseGuidance(turn.operatingInstructions,actor.id===chief.id);
    assert.ok(turn.operatingInstructions.includes(ownerChoice));
    assert.match(turn.operatingInstructions,/Verify delivery against the brief/);
    assert.equal(turn.operatingInstructions.includes('As the chief executive'),actor===chief);
    assert.equal(turn.info.customerSignUp,true);
    assert.match(turn.info.note,/optional configuration/);
    assert.ok(!JSON.stringify(turn.info).includes('optional-fixture'));
  }
});

test('SDK guidance follows the current office, retains owner instructions and leaves chat and mail available', async t => {
  const {chief,report,execute,pulse} = company(t);
  const {calls,decide} = captureDecisions();
  await execute('owner','settings.update',{requestId:'policy',settings:{instructions:'Use our release checklist.'}});
  for (const actor of [chief,report]) {
    assert.equal(await pulse(actor,{mode:'bedrock',decide}),'worked');
    const {guidance,operations,owner} = calls.get(actor.id);
    assert.match(owner,/Use our release checklist/);
    checkPurchaseGuidance(guidance,actor.id===chief.id);
    assert.ok(owner.includes(defaultCompanyPrinciples));
    assert.equal(calls.get(actor.id).multiAgent,false);
    assert.doesNotMatch(owner,/spawn_agent/);
    assert.match(guidance,/try another authorized approach/);
    assert.match(guidance,/stand by quietly/);
    for (const op of ['ask.manager','dm.send','mail.send','mail.reply']) assert.ok(operations.includes(op),op);
  }
  assert.match(calls.get(chief.id).guidance,/original email thread/);
  assert.ok(calls.get(chief.id).operations.includes('agenda.summaries'));
  assert.ok(!calls.get(report.id).operations.includes('agenda.summaries'));
  const agenda=calls.get(report.id).agenda;
  assert.deepEqual(agenda.properties.state.enum,['working','waiting','standby']);
  assert.ok(agenda.properties.nextActivity.enum.includes('review'));
  for (const key of ['nextAction','waitOwner','waitReason','waitEvidence','acceptanceCriteria'])
    assert.ok(agenda.required.includes(key));
  assert.match(calls.get(report.id).guidance,/Never schedule simulated human workdays/);
  assert.match(calls.get(report.id).guidance,/acceptanceCriteria/);
  assert.match(calls.get(chief.id).guidance,/original brief/);
  assert.match(calls.get(chief.id).guidance,/Handle narrow requests directly/);
  assert.match(calls.get(chief.id).guidance,/Every active employee can hire/);
  assert.match(calls.get(chief.id).guidance,/For example, publish a playbook.*files\.write at operations\/playbook\.md/);
  assert.match(calls.get(chief.id).guidance,/independently tested.*public website.*verified live URL/);
  assert.match(calls.get(report.id).guidance,/When a coworker shares a playbook.*files\.read.*missing playbook does not block/);
  const hire=calls.get(chief.id).hire;
  assert.deepEqual(Object.keys(hire.properties).sort(),['projectId','role']);
  const input={role:'Editorial lead',projectId:'journal'};
  assert.deepEqual(checkCompanyDecision({op:'employee.hire',input}).input,input);
  assert.deepEqual(checkCompanyDecision({op:'employee.hire',input:{role:'Illustrator',projectId:null}}).input,{role:'Illustrator'});
  assert.throws(()=>checkCompanyDecision({op:'employee.hire',input:{...input,canHire:true}}));
  assert.ok(!calls.get(chief.id).operations.includes('promotion.approve'));
  assert.match(calls.get(report.id).guidance,/Consult your manager/);
  assert.match(calls.get(report.id).guidance,/own its strategy, standards, staffing and results/);
  assert.match(calls.get(report.id).guidance,/Every active employee can hire/);
  assert.ok(calls.get(report.id).operations.includes('employee.hire'));
  assert.doesNotMatch(calls.get(report.id).guidance,/You lead the company|promotion\.approve/);
  assert.ok(!calls.get(report.id).operations.includes('promotion.approve'));
});

test('a founder brief gives the executive delegation guidance and a workspace, external correspondence stays restricted', async t => {
  const {chief,report,pulse,mail,execute} = company(t);
  const {calls,decide} = captureDecisions();
  await execute('owner','cost.access.set',{requestId:'usage-reader',employeeId:report.id,allowed:true});
  await execute('owner','settings.update',{requestId:'deployment-scope',settings:{
    instructions:'Keep the reporting API private.',companyPrinciples:'Delegate each launch to a named lead.'}});
  const root = await mkdtemp(join(tmpdir(),'executive-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  for (const [name,value] of Object.entries({AGENT_ID:chief.id,PEROTTINO_WORKSPACE:root})) {
    const previous = process.env[name];
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    process.env[name] = value;
  }
  let trustedBrief;
  for (const trustedOwner of [true,false]) {
    await mail.receive({employeeId:chief.id,to:chief.handle+'@company.invalid',from:'sender@example.net',
      subject:'New product',text:'Launch a shared planning app.',providerId:'brief-'+trustedOwner,trustedOwner});
    assert.equal(await pulse(chief,{mode:'bedrock',nativeWorkspace:true,decide}),'worked');
    const {guidance,operations,context,shell} = calls.get(chief.id);
    assert.equal(context.kind,'mail');
    assert.equal(context.trustedOwner,trustedOwner);
    assert.equal(shell,trustedOwner);
    assert.equal(calls.get(chief.id).multiAgent,trustedOwner);
    if (!trustedOwner) {
      assert.equal(calls.get(chief.id).owner,undefined);
      assert.equal(context.nativeWorkspace,undefined);
      assert.equal(context.hiringCapacity,undefined);
      assert.match(guidance,/did not authorize or start work.*Never redirect the sender back/);
      assert.doesNotMatch(guidance,/You lead the company|promotion\.approve|employee\.hire|workspace tools|standing authority|Function URLs|WORKSPACE.md|CFO|payment\.request/);
      assert.ok(operations.every(op=>['reply','pass'].includes(op)));
      continue;
    }
    trustedBrief = calls.get(chief.id);
    assert.equal(context.nativeWorkspace,true);
    assert.ok(context.hiringCapacity.remainingHires>0);
    for (const op of ['employee.hire','dm.send','reorg.propose']) {
      assert.ok(operations.includes(op),op);
    }
    assert.match(guidance,/delegate authority to capable leads.*Choose titles, team size and reporting depth/);
    assert.match(guidance,/product experience, technical direction, delivery and operations/);
    assert.match(guidance,/choose tools, architecture, staffing and methods/);
    assert.match(guidance,/independent quality checks.*usability review.*other than the author/);
    assert.match(guidance,/public HTTPS|Public HTTPS/);
    assert.match(guidance,/employee-inbox summary/);
    assert.match(guidance,/employee-inbox read <messageId>/);
    assert.match(guidance,/checkpoint\/.*S3.*3 MiB compressed/);
    assert.doesNotMatch(guidance,/fetch the PR|PEROTTINO_PROJECT_RUNTIME_ROLE_ARN|chromium.launch|publish-site|cost\.usage/);
    assert.doesNotMatch(guidance,/promotion\.|grant\.revoke/);
    assert.match(guidance,/employee\.hire.*dm\.send.*employee\.id/);
    assert.doesNotMatch(guidance,/choose whether to do the work yourself|Inspect your working directory before continuing/);
  }
  process.env.AGENT_ID = report.id;
  assert.equal(await pulse(report,{mode:'bedrock',nativeWorkspace:true,decide}),'worked');
  const peer = calls.get(report.id);
  assert.equal(peer.shell,true);
  for (const {guidance,owner,context,multiAgent} of [trustedBrief,peer]) {
    checkProductGuidance(guidance);
    assert.equal(multiAgent,true);
    assert.match(owner,/Codex SDK spawn_agent.*inbox, budget or ongoing pulse/);
    assert.match(owner,/persistent employee.*employee\.hire.*cannot fill a leadership position.*independent reviewer/);
    assert.match(owner,/Keep the reporting API private/);
    assert.match(owner,/Delegate each launch to a named lead\./);
    assert.ok(!owner.includes(defaultCompanyPrinciples));
    assert.equal(context.runtime.settings.companyPrinciples,undefined);
    assert.match(guidance,/capabilities\.list/);
    assert.match(guidance,/PEROTTINO_PROJECT_PRODUCTS.*verified handoff/);
    assert.match(guidance,/Every active employee can hire/);
    assert.match(guidance,/mandate, budget and explicit owner constraints.*standing authority.*public HTTPS/);
    assert.match(guidance,/without asking the founder to approve each resource/);
    assert.match(guidance,/Verify ownership.*Never adopt or retag.*shared DNS.*other projects untouched/);
    assert.match(guidance,/Authenticate protected actions.*authorization.*validate input.*private data/);
  }
  assert.match(peer.guidance,/Check deployments from outside the workspace/);
  assert.match(peer.guidance,/WORKSPACE.md.*public-https.json.*PEROTTINO_PROJECT_RUNTIME_ROLE_ARN/);
  assert.match(peer.guidance,/PEROTTINO_PROJECT_AWS_PREFIX.*PEROTTINO_PROJECT_BUCKET_PREFIX.*PEROTTINO_PROJECT_AWS_TAGS at creation/);
  assert.match(peer.guidance,/reconcile partial changes.*Verify the deployed user flow.*verify their removal/);
  assert.match(peer.guidance,/chromium-headless-shell/);
  assert.match(peer.guidance,/fetch the PR/);
  assert.match(peer.guidance,/RESIDENT-TOOLS\.md.*workspace\.mjs help/);
  assert.match(peer.guidance,/cost\.usage.*groupBy employee, model, reasoningEffort, inferenceActivity, activity, trigger or project.*nextAfter/);
  assert.doesNotMatch(peer.guidance,/publish-site|application\.(role|mapping|ecs)/);
  assert.match(peer.guidance,/scoped application role or the supplied PEROTTINO_PROJECT_RUNTIME_ROLE_ARN/);
  assert.match(peer.guidance,/previousSha.*same PR only/);
  assert.match(peer.guidance,/private note.*publicSummary.*tests-passed,tests-failed/);
  assert.match(peer.guidance,/github\.protectedBranch true and github\.mergeableState clean/);
  assert.match(peer.guidance,/repository rules require no CI jobs/);
  assert.match(peer.guidance,/project\.review\.status.*current and approved.*gh pr checks --required.*--match-head-commit.*project\.merge\.confirm/);
});

test('native and structured decisions reject retired application operations',async t=>{
  const {report,pulse}=company(t);
  const seen=[];
  const result=await pulse(report,{nativeWorkspace:true,mode:'bedrock',
    decide:async ctx=>{
      if(!ctx.steps.length)return {op:'capabilities.list',input:{}};
      seen.push(...ctx.steps.at(-1).result.actions);
      return {op:'pass',input:{}};
    }});
  assert.equal(result,'worked');
  assert.ok(seen.includes('files.fromWorkspace'));
  assert.ok(!seen.some(op=>op.startsWith('application.')));
  for (const eventDriven of [true,false]) {
    for (const [op,input] of [
      ['application.role',{operation:'ensure',name:'app',service:'lambda'}],
      ['application.ecs',{operation:'deregister',taskDefinitionArn:'old-registration'}],
      ['application.mapping',{operation:'inspect',queue:'queue',functionName:'worker'}],
    ]) assert.throws(()=>checkCompanyDecision({op,input},{eventDriven}),/Invalid company decision/);
  }
});
