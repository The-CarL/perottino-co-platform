// Run the verifier from an independently installed release. Reading the candidate
// as bytes never imports or executes its code. This module uses Node alone.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { allows } from './employee-policy-eval.mjs';

const home=dirname(dirname(fileURLToPath(import.meta.url)));
const contract='test/employee-access-requirements.json';
const hash=data=>createHash('sha256').update(data).digest('hex');
const sha=value=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value);
function requireTrue(ok,message) { if(!ok) throw new Error(message); }
export const obligations=JSON.parse(readFileSync(join(home,contract),'utf8'));
const protectedPaths=[contract,'scripts/employee-access-gate.mjs','scripts/employee-policy-eval.mjs',
  'scripts/smoke-release-iam.mjs','scripts/prove-project.mjs','scripts/prove-native.mjs','scripts/proof-fixture.mjs',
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
const fresh=(when,now)=>Date.parse(when)<=now && Date.parse(when)>=now-3600000;
// Evidence is collected and sealed by the operator, never the employee or PR.
// Both pre/post observations must be for the same task, policy set and release.
export function verifyEvidence(bundle,mode='promote',now=Date.now()) {
  const { before,after,target,events,guard }=bundle;
  requireTrue(['promote','discovery'].includes(mode) && target && before && after,'Missing release evidence.');
  const limited=mode==='discovery';
  requireTrue(sha(target.policyDigest) && sha(target.fixtureDigest) && sha(target.taskInstanceHash) &&
    sha(target.sessionArnHash) && sha(target.zoneIdHash) && sha(target.imageDigest) && sha(target.taskArnHash) &&
    sha(target.roleIdHash) && /^[0-9a-f]{40}$/.test(target.release) && /^[0-9a-f]{40}$/.test(target.workerSource) &&
    /^[0-9]{12}$/.test(target.account) && /^[\w-]+$/.test(target.region??'') && target.proof && target.role &&
    fresh(target.startedAt,now) && fresh(target.finishedAt,now) && target.exitCode===0,'Unbound or stale task evidence.');
  const required=obligations.filter(c=>!limited || discovery.has(c.id));
  requireTrue(Array.isArray(events) && events.length===required.length,'Missing, skipped or extra employee proof.');
  const covered=new Set();
  for(const sample of [before,after]) {
    requireTrue(sample.kind==='iam-simulation' && sample.evidenceDigest===target.policyDigest &&
      sample.release===target.release && sample.workerSource===target.workerSource &&
      sample.roles?.WorkerRole?.roleIdHash===target.roleIdHash && sha(sample.roles.WorkerRole.boundary?.sha256) &&
      ['zoneIdHash','imageDigest','taskArnHash'].every(k=>target[k]===sample.worker?.[k]) &&
      Array.isArray(sample.results),'IAM snapshot does not match the operator target.');
    for (const {id,caller,sim} of required) {
      const rows=events.filter(e=>e.id===id);
      const event=rows[0];
      requireTrue(rows.length===1 && caller==='worker' && event.caller===caller && event.direct===true &&
        event.stage==='requirement' && event.outcome==='passed' && event.commit===target.release &&
        ['role','proof','region','sessionArnHash','roleIdHash','policyDigest','taskInstanceHash','taskArnHash',
          'imageDigest','zoneIdHash','fixtureDigest'].every(k=>target[k]===event[k]) &&
        Date.parse(event.observedAt)>=Date.parse(target.startedAt) && Date.parse(event.observedAt)<=Date.parse(target.finishedAt),
      'Missing direct employee result for '+id);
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
  if(!limited) requireTrue(bundle.cleanup?.complete===true && bundle.cleanup.fixtureDigest===target.fixtureDigest &&
    bundle.cleanup.caller==='operator' && !bundle.cleanup.pending && sha(bundle.cleanup.inventoryDigest),
    'Missing independent fixture cleanup verification.');
  return {scope:mode,verified:required.map(r=>r.id),release:target.release,workerSource:target.workerSource};
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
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
