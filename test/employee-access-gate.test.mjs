import assert from 'node:assert/strict';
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
  const pin=baseline();
  assert.equal(checkBaseline(pin,dir),pin);
  assert.throws(()=>checkBaseline('',dir));
  for(const name of ['test/employee-access-requirements.json','scripts/employee-access-gate.mjs',
    'scripts/stage-hosted-template.mjs','scripts/worker-policy-update.mjs','test/company-autonomy.test.mjs']) {
    const path=join(dir,name), initial=readFileSync(path);
    appendFileSync(path,'\n// weakened');
    assert.throws(()=>checkBaseline(pin,dir));
    assert.throws(()=>checkBaseline(baseline(dir),dir));
    writeFileSync(path,initial);
  }
});
const d='a'.repeat(64),release='b'.repeat(40);
function fixture() {
  const now=Date.now(),at=n=>new Date(now+n).toISOString();
  const target={proof:'test',region,role:'test-worker',account,release,workerSource:release,policyDigest:d,
    taskInstanceHash:d,sessionArnHash:d,taskArnHash:d,imageDigest:d,zoneIdHash:d,roleIdHash:d,fixtureDigest:d,
    startedAt:at(-5000),finishedAt:at(-500),exitCode:0};
  const before={kind:'iam-simulation',release,workerSource:release,evidenceDigest:d,roles:{WorkerRole:{roleIdHash:d,boundary:{sha256:d}}},
    worker:{taskArnHash:d,zoneIdHash:d,imageDigest:d},results:obligations.flatMap(r=>r.sim.map(([check,action,expect])=>({
      role:'WorkerRole',path:'worker',action,check,expect,decision:expect==='allow'?'allowed':'implicitDeny',outcome:'pass',boundary:true,
    })))};
  const events=obligations.map(r=>({...target,id:r.id,caller:'worker',direct:true,stage:'requirement',commit:release,
    outcome:'passed',expectedDenial:r.id==='protect.existing',observedAt:at(-3000)}));
  return {target,before,after:structuredClone(before),events,
    guard:{caller:'operator',unchanged:true,fixtureDigest:d,guardDigest:d,beforeAt:at(-6000),afterAt:at(-400)},
    cleanup:{caller:'operator',complete:true,fixtureDigest:d,inventoryDigest:d}};
}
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
    x=>Object.assign(x.before.results.at(-1),{outcome:'incomplete',missing:['aws:ResourceTag/factory:s']}),
    x=>x.guard.unchanged=false,x=>x.cleanup.pending=true,x=>x.guard.caller='worker',
    x=>x.before.results.push({outcome:'incomplete'}),x=>x.after.results[0].unavailable='unknown',
  ]) {
    const bundle=structuredClone(complete);
    weaken(bundle);
    assert.throws(()=>verifyEvidence(bundle),String(weaken));
  }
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
