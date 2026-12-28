import { assertWorkerAccess } from './employee-access-gate.mjs';
import { allows } from './employee-policy-eval.mjs';
import { dnsAuthority } from '../infra/project-dns/authority.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { resourceTags } from '../infra/foundation.mjs';
import { projectManagedPolicies, applicationRolePolicy, projectDeploymentAccess, workerTagGuards, WORKER_POLICY_LIMIT } from '../infra/project-permissions.mjs';

function check(value, message) {
  if (!value) throw new Error(message);
}

function releaseTags(workerTags, { scope, source }) {
  check(Array.isArray(workerTags), 'Missing employee policy provenance.');
  const values = Object.fromEntries(workerTags.map(t => [t.Key, t.Value]));
  const tags = Object.fromEntries(Object.entries(values)
    .filter(([key]) => key.startsWith('factory:') && key !== 'factory:s'));
  const validated = resourceTags({ tags }, ['WorkerRole']).WorkerRole;
  check(workerTags.length === Object.keys(values).length && validated['factory:s'] === scope &&
    values['factory:s'] === scope && values['perottino:assessment'] === scope &&
    validated['factory:last-source-commit'] === source, 'Employee role policy provenance mismatch.');
  return { ...validated, 'perottino:assessment': scope, 'perottino:purpose': 'employee-policy' };
}

function document(value) {
  // AWS CLI normally decodes the IAM document. Some clients return URL-encoded JSON.
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value.trimStart().startsWith('{') ? value : decodeURIComponent(value)); }
  catch { throw new Error('Invalid IAM policy document.'); }
}

// A generated CloudFront ID cannot be scoped by application name during
// creation. Never release the tag-on-create grant over an unreviewed inventory.
export async function verifyEdgeInventory(target, request) {
  const {account,protectedResourceArns=[]}=target;
  const {DistributionList:list}=await request('cloudfront','list-distributions');
  const entries=list?.Items ?? [];
  check(list && Array.isArray(entries) && !list.IsTruncated && !list.NextMarker && !list.NextToken &&
    Number.isInteger(list.Quantity) && list.Quantity===entries.length &&
    new Set(entries.map(d=>d.ARN)).size===entries.length, 'Incomplete CloudFront inventory.');
  for(const entry of entries) {
    check(/^E[A-Z0-9]+$/.test(entry.Id) && entry.ARN==='arn:aws:cloudfront::'+account+':distribution/'+entry.Id,
      'Unexpected CloudFront distribution.');
    if (protectedResourceArns.includes(entry.ARN)) continue;
    // A previous employee release may have created a distribution. Never
    // turn it into a protected resource just to pass the next release.
    const items=(await request('cloudfront','list-tags-for-resource','--resource',entry.ARN))?.Tags?.Items;
    const expected={...projectDeploymentAccess(target).tags,'perottino:edge-domain':target.projectDns.domain};
    check(Array.isArray(items) && new Set(items.map(t=>t.Key?.toLowerCase())).size===items.length &&
      !items.some(t=>t.Key?.toLowerCase()==='perottino:protected') &&
      Object.entries(expected).every(([key,value])=>value && items.some(t=>t.Key===key && t.Value===value)),
      'Unprotected existing CloudFront distribution.');
  }
}

// CloudFormation cannot supply the required tags when creating a customer-managed
// policy. Stage an immutable, content-addressed document. Only the stack attaches it.
export async function stageProjectPolicies(target, worker, identity, request) {
  const { account, scope } = target;
  const path = '/factory/' + scope + '/';
  check(identity.Account === account && identity.Arn?.startsWith('arn:aws:sts::' + account + ':assumed-role/'),
    'Use an assumed deployment role in the target account to stage employee policies.');
  const policies = projectManagedPolicies(target);
  check(worker.Type === 'AWS::IAM::Role' && worker.Properties.Path === path &&
    policies.length <= WORKER_POLICY_LIMIT &&
    isDeepStrictEqual(worker.Properties.ManagedPolicyArns, policies.map(p => p.arn)) &&
    policies.every(p => p.path === path && p.arn === 'arn:aws:iam::' + account + ':policy' + path + p.name),
    'Employee policy references differ from the selected release.');
  // The managed documents check for tag presence. The permanent inline role
  // policy must still reject each incorrect ownership value during rotations.
  const inline = worker.Properties.Policies?.flatMap(p=>p.PolicyDocument.Statement) ?? [];
  const guards = workerTagGuards(projectDeploymentAccess(target).tags);
  check(guards.length === 3 && guards.every(guard=>inline.some(rule=>isDeepStrictEqual(rule,guard))),
    'Missing or altered inline employee ownership guards.');
  const managed=policies.flatMap(p=>p.document.Statement);
  assertWorkerAccess(target,managed);
  if (target.projectDns?.nativeRecords || target.projectDns?.protectedRecords!==undefined) {
    const {roleArn}=dnsAuthority({...target,domain:target.projectDns.domain});
    // Local stack role references are distinct from the old external DNS role.
    // Keep all literal ARNs and wildcard grants, including those in inline rules.
    const literals=inline.map(rule=>({...rule,Resource:[rule.Resource].flat().filter(resource=>{
      if (typeof resource==='string') return true;
      const [id,attr]=resource?.['Fn::GetAtt'] ?? [];
      check(attr==='Arn' && ['ProjectRuntimeRole','ApplicationEcsExecutionRole','ApplicationEcsTaskRole',
        'ApplicationCodeBuildRole','ApplicationStatesRole'].includes(id),'Unverified inline employee resource.');
      return false;
    })}));
    check(!allows([...managed,...literals],'iam:PassRole',roleArn,{
      'iam:PassedToService':'cloudformation.amazonaws.com','aws:RequestedRegion':target.region,
    }),'Employee role retained CloudFormation DNS PassRole after direct activation.');
  }
  if (target.projectDns?.protectedRecords!==undefined) await verifyEdgeInventory(target,request);
  const app = applicationRolePolicy(target);
  check(target.applicationRolePolicyArn === app.arn, 'Unexpected application runtime policy.');
  policies.push(app);
  const tags = releaseTags(worker.Properties.Tags, target);
  const ownership = ['factory:s', 'factory:managed-by', 'factory:project-id', 'factory:environment',
    'factory:source-repo', 'factory:provenance-version', 'perottino:assessment', 'perottino:purpose'];

  async function verify(p) {
    const read = (op, ...args) => request('iam', op, '--policy-arn', p.arn, ...args);
    let policy;
    try { policy = (await read('get-policy')).Policy; }
    catch (error) {
      if (error.code === 'NoSuchEntity') return false;
      throw error;
    }
    check(policy?.Arn === p.arn && policy.Path === path && policy.PolicyName === p.name &&
      /^v[1-9]\d*$/.test(policy.DefaultVersionId), 'Unexpected IAM policy identity.');
    const { Tags } = await read('list-policy-tags');
    const current = Object.fromEntries(Tags.map(t => [t.Key, t.Value]));
    check(current.Name === p.name && ownership.every(key => current[key] === tags[key]),
      'Existing policy is outside the deployment scope.');
    const { PolicyVersion: version } = await read('get-policy-version', '--version-id', policy.DefaultVersionId);
    check(version?.VersionId === policy.DefaultVersionId && version.IsDefaultVersion === true &&
      isDeepStrictEqual(document(version.Document), p.document), 'Existing employee policy content differs from the release.');
    return true;
  }

  // Check the whole set for conflicts before creating any missing policy.
  const missing = [];
  for (const p of policies) if (!await verify(p)) missing.push(p);
  for (const p of missing) {
    const labels = Object.entries({ ...tags, Name: p.name }).map(([Key, Value]) => ({ Key, Value }));
    try {
      await request('iam', 'create-policy', '--path', path, '--policy-name', p.name,
        '--policy-document', JSON.stringify(p.document), '--tags', JSON.stringify(labels));
    } catch (error) {
      // A retry or competing release may have created exactly this policy.
      if (error.code !== 'EntityAlreadyExists') throw error;
    }
    // IAM can expose a newly created policy before its tags and version replicate.
    for (let attempt = 0; ; attempt++) {
      try {
        if (await verify(p)) break;
      } catch (error) {
        if (error.code !== 'NoSuchEntity') throw error;
      }
      check(attempt < 5, 'Unable to verify staged employee policy. Reconcile before deploying.');
      await delay(250 * 2 ** attempt);
    }
  }
}
