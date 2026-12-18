import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { projectManagedPolicies } from '../infra/project-permissions.mjs';
import { awsRequirementId } from '../src/aws-denials.mjs';
import { assertWorkerAccess, baseline, checkBaseline, obligations, verifyEvidence } from '../scripts/employee-access-gate.mjs';

const account='111111111111',region='us-east-1',scope='11111111-1111-4111-8111-111111111111-dev';
const config={account,region,scope,factoryScopedNames:true,projectDns:{domain:'apps.co.example.org',zoneId:'ZEXAMPLE',
  certificateArn:'arn:aws:acm:'+region+':'+account+':certificate/22222222-2222-4222-8222-222222222222'}};
const statements=projectManagedPolicies(config).flatMap(p=>p.document.Statement);
const required=['cloudformation:ListStacks','ecs:DescribeTaskDefinition','route53:ListResourceRecordSets'];
test('both bootstrap and delegated installations enforce employee discovery, including negative cases',()=>{
  assertWorkerAccess(config,statements);
  assert.throws(()=>assertWorkerAccess({...config,projectDns:{}},statements),/zone/);
  for(const action of required) {
    const removed=statements.map(s=>({...s,Action:[s.Action].flat().filter(a=>a!==action)}));
    assert.throws(()=>assertWorkerAccess(config,removed),/regression/);
    assert.throws(()=>assertWorkerAccess(config,[...statements,{Effect:'Deny',Action:action,Resource:'*'}]),/regression/);
    assert.throws(()=>assertWorkerAccess(config,[...statements,{Effect:'Allow',Action:action,Resource:'*'}]),/regression/);
  }
  for(const item of obligations) for(const [,action,expect] of item.sim) {
    if(expect==='allow' && action!=='iam:GetRole') assert.equal(awsRequirementId(action),item.id);
  }
});
test('owner baseline detects changes to tests, requirements, checker and release hooks',t=>{
  const dir=mkdtempSync(join(tmpdir(),'employee-gate-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for(const folder of ['scripts','test','.github']) cpSync(folder,join(dir,folder),{recursive:true});
  const template='infra/examples/public-https.json';
  cpSync(template,join(dir,template));
  const pin=baseline();
  assert.equal(checkBaseline(pin,dir),pin);
  assert.throws(()=>checkBaseline('',dir));
  for(const name of ['test/employee-access-requirements.json','scripts/employee-access-gate.mjs',
    template,'scripts/employee-delivery.py','test/employee-delivery.test.mjs',
    'scripts/check-employee-capabilities.mjs','test/check-employee-capabilities.test.mjs',
    'scripts/compare-employee-access.mjs','test/compare-employee-access.test.mjs',
    'scripts/stage-hosted-template.mjs','scripts/worker-policy-update.mjs','test/company-autonomy.test.mjs']) {
    const path=join(dir,name), initial=readFileSync(path);
    appendFileSync(path,'\n// weakened');
    assert.throws(()=>checkBaseline(pin,dir));
    assert.throws(()=>checkBaseline(baseline(dir),dir));
    writeFileSync(path,initial);
  }
});
const d='a'.repeat(64),release='b'.repeat(40);
function fixture(now=Date.now()) {
  const at=n=>new Date(now+n).toISOString();
  const target={proof:'af012345',region,role:'test-worker',account,release,workerSource:release,policyDigest:d,
    taskInstanceHash:d,sessionArnHash:d,taskArnHash:d,imageDigest:d,zoneIdHash:d,roleIdHash:d,fixtureDigest:d,
    startedAt:at(-5000),finishedAt:at(-500),exitCode:0};
  const before={kind:'iam-simulation',release,workerSource:release,evidenceDigest:d,roles:{WorkerRole:{roleIdHash:d,boundary:{sha256:d}}},
    worker:{taskArnHash:d,zoneIdHash:d,imageDigest:d},results:obligations.flatMap(r=>r.sim.map(([check,action,expect])=>({
      role:'WorkerRole',path:'worker',action,check,expect,decision:expect==='allow'?'allowed':'implicitDeny',outcome:'pass',boundary:true,
    })))};
  const events=obligations.map(r=>({...target,id:r.id,caller:'worker',direct:true,stage:'requirement',commit:release,
    ...(r.id==='worker.cfn.lifecycle' && {published:true,updated:true,rollback:true,removed:true}),
    outcome:'passed',expectedDenial:r.id==='protect.existing',observedAt:at(-3000)}));
  const delivery=[
    {stage:'identity',role:target.role,region,commit:release,matched:true},
    {stage:'stack',release:'first',state:'CREATE_COMPLETE'},
    {stage:'tagged',resources:['function','table','log-group'],reserved:false},
    {stage:'verified',release:'first',https:200,stored:true,logged:true},
    {stage:'stack',release:'second',state:'UPDATE_COMPLETE'},
    {stage:'verified',release:'second',https:200,stored:true,logged:true},
    {stage:'stack',release:'rejected',state:'UPDATE_ROLLBACK_COMPLETE'},
    {stage:'verified',release:'second',https:200,stored:true,logged:true},
    {stage:'removed',stack:true,resources:true},
    {stage:'passed'},
  ].map((row,i)=>({...row,proof:target.proof,taskInstanceHash:target.taskInstanceHash,observedAt:at(-4900+400*i)}));
  return {target,before,after:structuredClone(before),events,delivery,
    guard:{caller:'operator',unchanged:true,fixtureDigest:d,guardDigest:d,beforeAt:at(-6000),afterAt:at(-400)},
    cleanup:{caller:'operator',complete:true,pending:false,fixtureDigest:d,inventoryDigest:d,taskInstanceHash:d,observedAt:at(-300)}};
}
function deliveryOnly({target,delivery,cleanup}=fixture()) { return {target,delivery,cleanup}; }
test('no skipped requirement, API substitution, inverted deny, stale proof or changed identity can pass',()=>{
  const complete=fixture();
  assert.equal(verifyEvidence(complete).verified.length,11);
  for(const weaken of [
    x=>x.events.pop(), x=>x.events[0].caller='api', x=>x.events[0].direct=false, x=>x.events[0].outcome='unverified',
    x=>x.events[1].id=x.events[0].id, x=>x.events[1].observedAt='1999-01-01', x=>x.target.exitCode=1,
    x=>x.events[0].policyDigest='0'.repeat(64), x=>x.after.worker.imageDigest='0'.repeat(64),
    x=>x.before.results[0].role='ManagerRole', x=>x.before.results[1].decision='implicitDeny',
    x=>x.before.results[0].expect='deny', x=>x.after.results.at(-1).expect='allow',
    x=>x.before.results[0].boundary=false, x=>x.after.worker.zoneIdHash=null, x=>x.after.evidenceDigest=null,
    x=>x.after.roles.WorkerRole.boundary.sha256='0'.repeat(64),
    x=>Object.assign(x.before.results.at(-1),{outcome:'incomplete',missing:['aws:ResourceTag/factory:s']}),
    x=>x.guard.unchanged=false,x=>x.cleanup.pending=true,x=>x.guard.caller='worker',
    x=>x.before.results.push({outcome:'incomplete'}),x=>x.after.results[0].unavailable='unknown',
  ]) {
    const bundle=structuredClone(complete);
    weaken(bundle);
    assert.throws(()=>verifyEvidence(bundle),String(weaken));
  }
});
test('direct delivery alone only attests the public HTTPS lifecycle, never discovery or promotion',()=>{
  const x=fixture();
  const capture=deliveryOnly(x);
  const expected={scope:'delivery',verified:['worker.cfn.lifecycle'],release,workerSource:release,promoted:false};
  assert.deepEqual(verifyEvidence(capture,'delivery'),expected);
  capture.delivery[2].reserved=true;
  capture.cleanup.observedAt=capture.cleanup.observedAt.replace('Z','000+00:00');
  assert.deepEqual(verifyEvidence(capture,'delivery'),expected);
  assert.throws(()=>verifyEvidence(capture,'discovery'));
  assert.throws(()=>verifyEvidence(capture));
  assert.throws(()=>verifyEvidence(x,'delivery'),/only the direct HTTPS lifecycle/);
  for(const key of ['published','updated','rollback','removed']) {
    const copy=structuredClone(x);
    delete copy.events.find(e=>e.id==='worker.cfn.lifecycle')[key];
    assert.throws(()=>verifyEvidence(copy),/Missing direct deployment/);
  }
  delete x.delivery;
  assert.throws(()=>verifyEvidence(x),/Missing direct HTTPS lifecycle/);
});
test('delivery rejects a normalized but invalid calendar date even if it would be inside the task window',()=>{
  const now=Date.parse('2026-03-02T12:00:00Z');
  const x=fixture(now);
  const row=x.delivery[2];
  const original=row.observedAt;
  row.observedAt=original.replace('03-02','02-30');
  assert.equal(Date.parse(row.observedAt),Date.parse(original));
  assert.throws(()=>verifyEvidence(deliveryOnly(x),'delivery',now),/lifecycle step 3/);
  assert.throws(()=>verifyEvidence(x,'promote',now),/lifecycle step 3/);
});
test('delivery and promotion both reject skipped, substituted, replayed or unbound HTTPS evidence',()=>{
  const complete=fixture(), other='0'.repeat(64);
  for(const change of [
    x=>{ x.target.proof='AF012345'; for(const row of [...x.events,...x.delivery]) row.proof=x.target.proof; },
    x=>x.target.role='api', x=>x.target.caller='api', x=>x.target.direct=false,
    x=>x.target.exitCode=1, x=>x.target.release=[release], x=>x.target.account=111111111111,
    x=>x.target.taskArnHash=null, x=>x.target.sessionArnHash='', x=>x.target.imageDigest='wrong',
    x=>x.target.taskInstanceHash=other, x=>x.target.fixtureDigest=other, x=>x.target.startedAt='invalid',
    x=>x.target.startedAt=new Date(Date.now()-3600001).toISOString(),
    x=>x.target.finishedAt=new Date(Date.now()+60000).toISOString(),
    ...complete.delivery.map((_,i)=>x=>x.delivery.splice(i,1)),
    x=>x.delivery.push(x.delivery.at(-1)), x=>x.delivery.reverse(),
    x=>x.delivery[0].role='other', x=>x.delivery[0].matched=false, x=>x.delivery[0].region='us-west-2',
    x=>x.delivery[0].commit='0'.repeat(40), x=>x.delivery[1].proof='12345678',
    x=>x.delivery[2].resources.pop(), x=>delete x.delivery[2].reserved, x=>x.delivery[3].https=204,
    x=>x.delivery[3].stored=false, x=>x.delivery[4].release='first', x=>x.delivery[5].logged=false,
    x=>x.delivery[6].state='UPDATE_COMPLETE', x=>x.delivery[7].release='rejected',
    x=>x.delivery[7].release='first', x=>x.delivery[8].resources=false, x=>x.delivery[8].stack=false,
    x=>x.delivery[9].stage='discovery-passed', x=>x.delivery[9].taskInstanceHash=other,
    x=>x.delivery[1].caller='api', x=>x.delivery[1].stage='failed', x=>x.delivery[0].observedAt='invalid',
    x=>x.delivery[1].observedAt=x.delivery[2].observedAt.slice(0,10),
    x=>x.delivery[4].observedAt=x.delivery[2].observedAt, x=>x.delivery[8].observedAt=x.cleanup.observedAt,
    x=>{ x.delivery[6].observedAt=x.delivery[5].observedAt; x.delivery[7]=structuredClone(x.delivery[5]); },
    x=>x.cleanup.observedAt=x.delivery[9].observedAt, x=>x.cleanup.caller='worker',
    x=>x.cleanup.taskInstanceHash=other, x=>delete x.cleanup.pending, x=>x.cleanup.pending=true,
    x=>x.cleanup.fixtureDigest=other, x=>x.cleanup.inventoryDigest='', x=>x.cleanup.complete=false,
  ]) {
    const x=structuredClone(complete);
    change(x);
    assert.throws(()=>verifyEvidence(deliveryOnly(x),'delivery'),String(change));
    assert.throws(()=>verifyEvidence(x),String(change));
  }
});
test('CLI requires both an independent release pin and a seal of the exact delivery capture',t=>{
  const dir=mkdtempSync(join(tmpdir(),'employee-delivery-gate-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'capture.json'), bytes=JSON.stringify(deliveryOnly());
  writeFileSync(file,bytes,{mode:0o600});
  const pin=baseline(),seal=createHash('sha256').update(bytes).digest('hex');
  const run=(mode,baselinePin=pin,evidencePin=seal)=>spawnSync(process.execPath,[
    'scripts/employee-access-gate.mjs','--mode',mode,'--evidence',file],{encoding:'utf8',
    env:{EMPLOYEE_ACCESS_BASELINE_SHA256:baselinePin,EMPLOYEE_ACCESS_EVIDENCE_SHA256:evidencePin}});
  const passed=run('delivery');
  assert.equal(passed.status,0,passed.stderr);
  assert.equal(JSON.parse(passed.stdout).promoted,false);
  assert.match(run('promote').stderr,/Missing release evidence/);
  assert.match(run('delivery','').stderr,/baseline missing or changed/);
  assert.match(run('delivery',pin,'').stderr,/seal mismatch/);
  appendFileSync(file,'\n');
  assert.match(run('delivery').stderr,/seal mismatch/);
});
test('a read-only recheck can only report five reads, never promotion',()=>{
  const x=fixture();
  x.events=x.events.slice(0,5);
  x.after.results[0].outcome='incomplete';
  x.after.results[0].missing=['aws:TagKeys'];
  assert.equal(verifyEvidence(x,'discovery').verified.length,5);
  assert.throws(()=>verifyEvidence(x,'promote'));
  x.after.results[0].decision='implicitDeny';
  assert.throws(()=>verifyEvidence(x,'discovery'));
});
