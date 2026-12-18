// Run the verifier from an independently installed release. Reading the candidate
// as bytes never imports or executes its code. This module uses Node alone.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { allows } from './employee-policy-eval.mjs';

const home=dirname(dirname(fileURLToPath(import.meta.url)));
const contract='test/employee-access-requirements.json';
const hash=data=>createHash('sha256').update(data).digest('hex');
const sha=value=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value);
function requireTrue(ok,message) { if(!ok) throw new Error(message); }
export const obligations=JSON.parse(readFileSync(join(home,contract),'utf8'));
const protectedPaths=[contract,'scripts/employee-access-gate.mjs','scripts/employee-policy-eval.mjs',
  'scripts/smoke-release-iam.mjs','scripts/prove-project.mjs','scripts/prove-native.mjs','scripts/proof-fixture.mjs',
  'infra/examples/public-https.json','scripts/employee-delivery.py','test/employee-delivery.test.mjs',
  'scripts/check-employee-capabilities.mjs','test/check-employee-capabilities.test.mjs',
  'scripts/compare-employee-access.mjs','test/compare-employee-access.test.mjs',
  'scripts/stage-project-policies.mjs','scripts/stage-hosted-template.mjs','scripts/worker-policy-update.mjs',
  'test/employee-access-gate.test.mjs','test/company-autonomy.test.mjs','.github/workflows/check.yml'];
export function baseline(root=home) {
  const base=realpathSync(root);
  return hash(JSON.stringify(protectedPaths.map(name=>{
    const file=join(base,name);
    requireTrue(lstatSync(file).isFile() && realpathSync(file)===file,'Unsafe access baseline path.');
    return [name,hash(readFileSync(file))];
  })));
}
export function checkBaseline(expected=process.env.EMPLOYEE_ACCESS_BASELINE_SHA256,root=home) {
  requireTrue(sha(expected) && baseline()===expected && baseline(root)===expected,
    'Employee access baseline missing or changed. Compare against the independently approved release.');
  return expected;
}

// Verify the actual set staged for attachment, including cross-policy denies.
// No installed zone is an offline portability case, never a live DNS pass.
export function assertWorkerAccess({region,account,projectDns},statements) {
  const inspect = (id,resource='*',ok=true,requested=region)=>{
    const rule=obligations.find(r=>r.id===id);
    requireTrue(rule?.caller==='worker' && rule.sim[0][2]==='allow' &&
      allows(statements,rule.sim[0][1],resource,{'aws:RequestedRegion':requested})===ok,
    'Employee authorization regression for '+id);
  };
  for(const id of ['worker.cfn.list','worker.ecs.inspect']) {
    inspect(id);
    inspect(id,'*',false,region==='us-east-1'?'eu-west-1':'us-east-1');
  }
  const service='arn:aws:iam::'+account+':role/aws-service-role/';
  inspect('worker.iam.ecs',service+'ecs.amazonaws.com/AWSServiceRoleForECS');
  inspect('worker.iam.elb',service+'elasticloadbalancing.amazonaws.com/AWSServiceRoleForElasticLoadBalancing');
  inspect('worker.iam.ecs',service+'unrelated.amazonaws.com/AWSServiceRoleForOther',false);
  const zone='arn:aws:route53:::hostedzone/';
  if(projectDns) {
    requireTrue(/^Z[A-Z0-9]{5,32}$/.test(projectDns.zoneId),'Missing child hosted zone.');
    inspect('worker.dns.list',zone+projectDns.zoneId);
  }
  inspect('worker.dns.list',zone+(projectDns?.zoneId==='ZFOREIGN'?'ZOTHER':'ZFOREIGN'),false);
}

const discovery=new Set(['worker.cfn.list','worker.ecs.inspect','worker.dns.list','worker.iam.ecs','worker.iam.elb']);
function instant(when) {
  if (typeof when!=='string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|\+00:00)$/.test(when)) return NaN;
  const ms=Date.parse(when);
  // Date.parse silently normalizes invalid calendar dates, e.g. February 30.
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0,19)===when.slice(0,19) ? ms : NaN;
}
const fresh=(when,now)=>instant(when)<=now && instant(when)>=now-3600000;

// The trusted observer takes the complete project transcript from one ECS log
// stream, adding only its task identity and each CloudWatch event timestamp.
// The submitted "rejected" version must fail, leaving "second" live.
function verifyDelivery({target,delivery,cleanup},now) {
  const {role,region,release,proof,taskInstanceHash}=target;
  requireTrue(typeof proof==='string' && /^[a-f0-9]{8}$/.test(proof) &&
    typeof role==='string' && /^[\w+=,.@-]{1,64}$/.test(role) &&
    /^[a-z]{2}-[a-z]+-\d+$/.test(region) &&
    (target.caller===undefined || target.caller==='worker') &&
    (target.direct===undefined || target.direct===true),'Invalid direct employee target.');
  const verified=release=>({stage:'verified',release,https:200,stored:true,logged:true});
  const expected=[
    {stage:'identity',role,region,commit:release,matched:true},
    {stage:'stack',release:'first',state:'CREATE_COMPLETE'},
    {stage:'tagged',resources:['function','table','log-group'],reserved:delivery?.[2]?.reserved},
    verified('first'),
    {stage:'stack',release:'second',state:'UPDATE_COMPLETE'},
    verified('second'),
    {stage:'stack',release:'rejected',state:'UPDATE_ROLLBACK_COMPLETE'},
    verified('second'),
    {stage:'removed',stack:true,resources:true},
    {stage:'passed'},
  ];
  requireTrue(Array.isArray(delivery) && delivery.length===expected.length &&
    typeof delivery[2]?.reserved==='boolean','Missing direct HTTPS lifecycle transcript.');
  // Each verification follows a separate CloudFormation transition. A copy
  // of the second release observation cannot prove the later rollback.
  let previous=instant(target.startedAt),lastVerified=-Infinity;
  for (const [i,step] of expected.entries()) {
    const {observedAt,...row}=delivery[i]??{};
    const at=instant(observedAt);
    requireTrue(at>=previous && at<=instant(target.finishedAt) &&
      (step.stage!=='verified' || at>lastVerified) &&
      isDeepStrictEqual(row,{...step,proof,taskInstanceHash}),'Invalid direct HTTPS lifecycle step '+(i+1)+'.');
    previous=at;
    if(step.stage==='verified') lastVerified=at;
  }
  requireTrue(cleanup?.caller==='operator' && cleanup.complete===true && cleanup.pending===false &&
    cleanup.fixtureDigest===target.fixtureDigest && cleanup.taskInstanceHash===taskInstanceHash &&
    sha(cleanup.inventoryDigest) && fresh(cleanup.observedAt,now) &&
    instant(cleanup.observedAt)>=instant(target.finishedAt),'Missing independent fixture cleanup verification.');
}

// Evidence is collected and sealed by the operator, never the employee or PR.
// Both pre/post observations must be for the same task, policy set and release.
export function verifyEvidence(bundle,mode='promote',now=Date.now()) {
  const { before,after,target,events,guard }=bundle;
  requireTrue(['promote','discovery','delivery'].includes(mode) && target,'Missing release evidence.');
  const limited=mode==='discovery';
  requireTrue(sha(target.policyDigest) && sha(target.fixtureDigest) && sha(target.taskInstanceHash) &&
    sha(target.sessionArnHash) && sha(target.zoneIdHash) && sha(target.imageDigest) && sha(target.taskArnHash) &&
    ['release','workerSource','account','region','proof','role'].every(k=>typeof target[k]==='string') &&
    sha(target.roleIdHash) && /^[0-9a-f]{40}$/.test(target.release) && /^[0-9a-f]{40}$/.test(target.workerSource) &&
    /^[0-9]{12}$/.test(target.account) && /^[\w-]+$/.test(target.region??'') && target.proof && target.role &&
    fresh(target.startedAt,now) && fresh(target.finishedAt,now) &&
    instant(target.startedAt)<instant(target.finishedAt) && target.exitCode===0,'Unbound or stale task evidence.');
  if(mode==='delivery') {
    requireTrue(isDeepStrictEqual(Object.keys(bundle).sort(),['cleanup','delivery','target']),
      'Delivery evidence must describe only the direct HTTPS lifecycle.');
    verifyDelivery(bundle,now);
    return {scope:mode,verified:['worker.cfn.lifecycle'],release:target.release,workerSource:target.workerSource,promoted:false};
  }
  requireTrue(before && after,'Missing release evidence.');
  const required=obligations.filter(c=>!limited || discovery.has(c.id));
  requireTrue(Array.isArray(events) && events.length===required.length,'Missing, skipped or extra employee proof.');
  const covered=new Set();
  for(const sample of [before,after]) {
    requireTrue(sample.kind==='iam-simulation' && sample.evidenceDigest===target.policyDigest &&
      sample.release===target.release && sample.workerSource===target.workerSource &&
      sample.roles?.WorkerRole?.roleIdHash===target.roleIdHash && sha(sample.roles.WorkerRole.boundary?.sha256) &&
      sample.roles.WorkerRole.boundary.sha256===before.roles.WorkerRole.boundary.sha256 &&
      ['zoneIdHash','imageDigest','taskArnHash'].every(k=>target[k]===sample.worker?.[k]) &&
      Array.isArray(sample.results),'IAM snapshot does not match the operator target.');
    for (const {id,caller,sim} of required) {
      const rows=events.filter(e=>e.id===id);
      const event=rows[0];
      requireTrue(rows.length===1 && caller==='worker' && event.caller===caller && event.direct===true &&
        event.stage==='requirement' && event.outcome==='passed' && event.commit===target.release &&
        ['role','proof','region','sessionArnHash','roleIdHash','policyDigest','taskInstanceHash','taskArnHash',
          'imageDigest','zoneIdHash','fixtureDigest'].every(k=>target[k]===event[k]) &&
        instant(event.observedAt)>=instant(target.startedAt) && instant(event.observedAt)<=instant(target.finishedAt),
      'Missing direct employee result for '+id);
      if(id==='worker.cfn.lifecycle') requireTrue(
        ['published','updated','rollback','removed'].every(k=>event[k]===true),
        'Missing direct deployment, update, rollback or removal result.');
      if(id==='protect.existing') requireTrue(event.expectedDenial===true && guard?.caller==='operator' &&
        guard.unchanged===true && sha(guard.guardDigest) && guard.fixtureDigest===target.fixtureDigest &&
        fresh(guard.beforeAt,now) && fresh(guard.afterAt,now) && Date.parse(guard.beforeAt)<=Date.parse(event.observedAt) &&
        Date.parse(guard.afterAt)>=Date.parse(event.observedAt),'Missing independent protection evidence.');
      for(const [check,action,expect] of sim) {
        const hits=sample.results.filter(r=>r.role==='WorkerRole' && r.path==='worker' && r.check===check && r.action===action);
        const row=hits[0];
        requireTrue(hits.length===1 && row.expect===expect && !row.unavailable &&
          (row.outcome==='pass' || (row.outcome==='incomplete' && row.missing?.length>0 &&
            (expect==='allow' || check==='protected fixture'))) &&
          (expect==='allow' ? row.decision==='allowed' && row.boundary===true :
            ['explicitDeny','implicitDeny'].includes(row.decision)), 'Missing or contradictory IAM result for '+id);
        covered.add(row);
      }
    }
    if(!limited) requireTrue(sample.results.every(r=>r.outcome==='pass' || covered.has(r)),
      'Additional unresolved IAM checks. Review the complete report.');
  }
  if(!limited) verifyDelivery(bundle,now);
  return {scope:mode,verified:required.map(r=>r.id),release:target.release,workerSource:target.workerSource};
}

if (import.meta.main) {
  try {
    const {values}=parseArgs({options:{candidate:{type:'string'},mode:{type:'string'},evidence:{type:'string'}}});
    const mode=values.mode??'preflight', root=values.candidate??home;
    if(mode==='digest') console.log(baseline(root));
    else {
      checkBaseline(process.env.EMPLOYEE_ACCESS_BASELINE_SHA256,root);
      if(mode==='preflight') console.log('Employee access baseline verified. No live operations checked.');
      else {
        const raw=readFileSync(values.evidence);
        requireTrue(hash(raw)===process.env.EMPLOYEE_ACCESS_EVIDENCE_SHA256,'Operator evidence seal mismatch.');
        console.log(JSON.stringify(verifyEvidence(JSON.parse(raw),mode)));
      }
    }
  } catch(error) { console.error(error.message); process.exitCode=1; }
}
