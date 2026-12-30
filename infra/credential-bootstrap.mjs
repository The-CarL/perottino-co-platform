import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { App, Stack } from 'aws-cdk-lib';
import { CfnInclude } from 'aws-cdk-lib/cloudformation-include';
import { ensureTemplate } from '../scripts/seed-credentials.mjs';
import { infrastructureNames } from './naming.mjs';
import { synthHosted } from './hosted.mjs';

async function aws(service, operation, ...args) {
  try {
    const { stdout } = await promisify(execFile)('aws', [service,operation,...args,'--output','json','--no-cli-pager'],
      {maxBuffer:8*1024*1024,timeout:operation==='wait'?3600_000:90_000});
    return stdout.trim() ? JSON.parse(stdout) : {};
  } catch (error) {
    // Never echo a command, its arguments or provider output into release logs.
    const code = /An error occurred \(([A-Za-z0-9]+)\)/.exec(error.stderr)?.[1] ?? 'RequestFailed';
    throw Object.assign(new Error(service+' '+operation+' failed ('+code+')'),{name:code});
  }
}

function verify(ok, message) {
  if (!ok) throw new Error('Credential setup stopped. '+message);
}

// Use the original retained resource definitions in both installation modes.
// Validate the entire private hosted configuration before the first AWS write.
function plan(config, provenance) {
  const dir = mkdtempSync(join(tmpdir(),'credential-plan-'));
  try {
    const {employeeCheckoutSecretArn: pinned, ...standard} = config;
    if (pinned !== undefined) synthHosted(config,provenance,join(dir,'pinned'));
    const hosted = synthHosted(standard,provenance,join(dir,'hosted'));
    const checkout = hosted.template.Resources.EmployeeCheckout;
    const tags = Object.fromEntries(checkout.Properties.Tags.map(t=>[t.Key,t.Value]));
    const scope = tags['factory:s'];
    const names = infrastructureNames(scope,config);
    const app = new App({outdir:join(dir,'git'),autoSynth:false,analyticsReporting:false});
    const stack = new Stack(app,'ProjectsSecrets');
    new CfnInclude(stack,'Git',{templateFile:fileURLToPath(new URL('./github-pat.yaml',import.meta.url))});
    const git = app.synth().getStackArtifact(stack.artifactId).template.Resources;
    for (const [key,resource] of Object.entries(git)) {
      resource.Properties.Name = resource.Properties.Name['Fn::Sub'].replace('${ResourceNamePrefix}',names.readable);
      resource.Properties.Tags = Object.entries({...provenance.tags,'factory:s':scope,
        Name:names.label(key==='ProjectsGitToken'?'projects-writer':'projects-reviewer')}).map(([Key,Value])=>({Key,Value}));
    }
    return {scope, names, hostedName:hosted.stackName, resources:{...git,EmployeeCheckout:checkout}};
  } finally { rmSync(dir,{recursive:true,force:true}); }
}

const keys = {ProjectsGitToken:'projectsGitSecretArn', ProjectsGitReviewer:'projectsGitReviewerSecretArn',
  EmployeeCheckout:'employeeCheckoutSecretArn'};

export async function prepareCredentials(config, provenance, request=aws) {
  const {account,region} = config;
  const {scope,names,hostedName,resources} = plan(config,provenance);
  const call = (service,operation,...args)=>request(service,operation,'--region',region,...args);
  verify((await call('sts','get-caller-identity')).Account===account,'Unexpected AWS account.');
  const prefix = 'arn:aws:secretsmanager:'+region+':'+account+':secret:';
  const cfn = 'arn:aws:cloudformation:'+region+':'+account+':stack/';
  const found = {}, missing = {};
  async function resolve(id) {
    const pinned = config[keys[id]];
    const name = pinned ? pinned.slice(prefix.length,-7) : resources[id].Properties.Name;
    const git = id!=='EmployeeCheckout';
    if (git && pinned) verify(/^\/?[a-z][a-z0-9-]*\/github\/(pat|reviewer)$/.test(name) &&
      name.endsWith(id==='ProjectsGitToken'?'/pat':'/reviewer'),'Unexpected projects credential path.');
    let item;
    try { item = await call('secretsmanager','describe-secret','--secret-id',name); }
    catch (error) {
      if (error.name!=='ResourceNotFoundException' || pinned) throw error;
      missing[id] = resources[id];
      return;
    }
    const tags = Object.fromEntries((item.Tags??[]).map(t=>[t.Key,t.Value]));
    const stack = tags['aws:cloudformation:stack-id'];
    verify(item.Name===name && !item.DeletedDate && !item.OwningService &&
      item.ARN?.slice(0,-6)===prefix+name+'-' && /^[a-zA-Z0-9]{6}$/.test(item.ARN.slice(-6)) &&
      (!pinned || item.ARN===pinned) && item.ARN!==config.ownerSecretArn &&
      stack?.startsWith(cfn) && tags['aws:cloudformation:logical-id']===id &&
      (tags['factory:s']===scope || (git && pinned && !tags['factory:s'])),
      'Check ownership and status of '+id+'.');
    if (!git) verify(tags['perottino:checkout']==='shared' && tags['perottino:assessment']===scope &&
      tags['perottino:purpose']==='project-workload' &&
      !Object.keys(tags).some(k=>k.toLowerCase()==='perottino:application'),'Unexpected checkout scope.');
    found[id] = {arn:item.ARN,stack};
  }
  for (const id of Object.keys(keys)) await resolve(id);

  // Never detach a live hosted secret. The physical stack ID survives as a
  // tag after deletion, so check whether that incarnation still owns it.
  const origin = found.EmployeeCheckout?.stack;
  let inline = false;
  if (origin?.startsWith(cfn+hostedName+'/')) {
    const {StackSummaries: summaries,NextToken} = await call('cloudformation','list-stacks');
    verify(Array.isArray(summaries) && !NextToken,'Incomplete stack inventory.');
    const prior = summaries.find(s=>s.StackId===origin);
    inline = !!prior && prior.StackStatus!=='DELETE_COMPLETE';
    if (inline) {
      verify(['CREATE_COMPLETE','UPDATE_COMPLETE','UPDATE_ROLLBACK_COMPLETE'].includes(prior.StackStatus),
        'Wait for the existing hosted stack to stabilize.');
      const {StackResourceDetail:r} = await call('cloudformation','describe-stack-resource','--stack-name',origin,
        '--logical-resource-id','EmployeeCheckout');
      verify(r?.PhysicalResourceId===found.EmployeeCheckout.arn && r.ResourceType==='AWS::SecretsManager::Secret',
        'Hosted checkout binding changed.');
    }
  }

  const ids = Object.keys(missing);
  if (ids.length) {
    const template = {AWSTemplateFormatVersion:'2010-09-09',Resources:missing,
      Outputs:Object.fromEntries(ids.map(id=>[id+'Arn',{Value:{Ref:id}}]))};
    const stackName = names.name('credentials'+(ids.length===3?'':'-'+ids.map(id=>id.toLowerCase()).join('-')));
    const {StackId} = await call('cloudformation','create-stack','--stack-name',stackName,
      '--enable-termination-protection','--template-body',JSON.stringify(template),
      '--tags',JSON.stringify(Object.entries({...provenance.tags,'factory:s':scope}).map(([Key,Value])=>({Key,Value}))));
    verify(StackId?.startsWith(cfn+stackName+'/'),'Unexpected credential stack identity.');
    await request('cloudformation','wait','stack-create-complete','--stack-name',StackId,'--region',region);
    for (const id of ids) {
      await resolve(id);
      verify(found[id]?.stack===StackId,'Missing or unexpected '+id+' after deployment.');
    }
  }

  const resolved = {...config};
  if (inline) delete resolved.employeeCheckoutSecretArn;
  else resolved.employeeCheckoutSecretArn = found.EmployeeCheckout.arn;
  await ensureTemplate({kind:'checkout',arn:found.EmployeeCheckout.arn,region},request);
  const writer = await ensureTemplate({kind:'writer',arn:found.ProjectsGitToken.arn,region},request);
  for (const id of ['ProjectsGitToken','ProjectsGitReviewer']) {
    if (writer==='configured') resolved[keys[id]]=found[id].arn;
    else delete resolved[keys[id]];
  }
  return resolved;
}
