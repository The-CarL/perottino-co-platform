import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareCredentials } from '../infra/credential-bootstrap.mjs';
import { synthHosted } from '../infra/hosted.mjs';
import {
  checkoutTemplate, checkoutTemplateId, templateStage, writerTemplate, writerTemplateId,
} from '../src/credential-templates.mjs';

const fixture = name => JSON.parse(readFileSync(new URL('../infra/'+name+'.json',import.meta.url)));
const provenance = fixture('example-provenance');
const scope = provenance.tags['factory:project-id']+'-'+provenance.tags['factory:environment'];
const config = fixture('example-hosted');
delete config.projectsGitSecretArn;
delete config.projectsGitReviewerSecretArn;
const {account,region} = config;

function installation(caller = account) {
  const secrets = {}, writes = [];
  const hosted = {calls:[]};
  let stackId, ready = false;
  async function request(service,operation,...args) {
    const arg = key => args.includes(key) ? args[args.indexOf(key)+1] : undefined;
    assert.equal(arg('--region'),region);
    if (service === 'sts' && operation === 'get-caller-identity') return {Account:caller};
    if (service === 'cloudformation' && operation === 'create-stack') {
      writes.push(operation);
      assert.equal(stackId,undefined);
      const name = arg('--stack-name');
      stackId = 'arn:aws:cloudformation:'+region+':'+account+':stack/'+name+'/12345678-1234-4234-8123-123456789012';
      const {Resources} = JSON.parse(arg('--template-body'));
      assert.deepEqual(Object.keys(Resources).sort(),['EmployeeCheckout','ProjectsGitReviewer','ProjectsGitToken']);
      for (const [id,resource] of Object.entries(Resources)) {
        assert.equal(resource.Type,'AWS::SecretsManager::Secret');
        assert.equal(resource.DeletionPolicy,'Retain');
        assert.equal(resource.UpdateReplacePolicy,'Retain');
        const {Name,Tags,SecretString,GenerateSecretString} = resource.Properties;
        assert.equal(SecretString,undefined);
        assert.equal(GenerateSecretString,undefined);
        assert.equal(typeof Name,'string');
        assert.equal(Tags.find(t=>t.Key === 'factory:s')?.Value,scope);
        if (id === 'EmployeeCheckout') assert.equal(Tags.find(t=>t.Key === 'perottino:checkout')?.Value,'shared');
        secrets[id] = {Name,ARN:'arn:aws:secretsmanager:'+region+':'+account+':secret:'+Name+'-ABC123',
          Tags:[...Tags,{Key:'aws:cloudformation:stack-id',Value:stackId},
            {Key:'aws:cloudformation:stack-name',Value:name},{Key:'aws:cloudformation:logical-id',Value:id}],
          VersionIdsToStages:{}};
      }
      return {StackId:stackId};
    }
    if (service === 'cloudformation' && operation === 'wait') {
      assert.ok(stackId && args.includes('stack-create-complete'));
      ready = true;
      return {};
    }
    if (service === 'cloudformation' && operation === 'list-stacks') {
      hosted.calls.push(operation);
      return {StackSummaries:[{StackId:hosted.id,StackStatus:hosted.status}]};
    }
    if (service === 'cloudformation' && operation === 'describe-stack-resource') {
      hosted.calls.push(operation);
      assert.equal(arg('--stack-name'),hosted.id);
      assert.equal(arg('--logical-resource-id'),'EmployeeCheckout');
      return {StackResourceDetail:{PhysicalResourceId:hosted.arn,ResourceType:'AWS::SecretsManager::Secret'}};
    }
    assert.equal(service,'secretsmanager');
    const key = arg('--secret-id');
    if (operation === 'describe-secret') {
      const found = Object.values(secrets).find(s=>s.Name === key);
      if (!found) throw Object.assign(new Error('Secret absent'),{name:'ResourceNotFoundException'});
      assert.ok(ready);
      return structuredClone(found);
    }
    const secret = Object.values(secrets).find(s=>s.ARN === key);
    assert.ok(secret && ready);
    const {ARN,Name,VersionIdsToStages} = secret;
    if (operation === 'list-secret-version-ids') {
      assert.ok(args.includes('--include-deprecated'));
      return {ARN,Name,Versions:Object.entries(VersionIdsToStages).map(([VersionId,VersionStages])=>({VersionId,VersionStages}))};
    }
    assert.equal(operation,'put-secret-value');
    writes.push(Name);
    assert.deepEqual(VersionIdsToStages,{});
    assert.notEqual(secret,secrets.ProjectsGitReviewer);
    const checkout = secret === secrets.EmployeeCheckout;
    const VersionId = checkout ? checkoutTemplateId : writerTemplateId;
    assert.equal(arg('--client-request-token'),VersionId);
    assert.equal(arg('--secret-string'),checkout ? JSON.stringify(checkoutTemplate) : writerTemplate);
    assert.equal(arg('--version-stages'),templateStage);
    VersionIdsToStages[VersionId] = [templateStage,'AWSCURRENT'];
    return {ARN,Name,VersionId};
  }
  return {secrets,writes,hosted,deploy:()=>prepareCredentials(structuredClone(config),structuredClone(provenance),request)};
}

function checkHosted(resolved) {
  const dir = mkdtempSync(join(tmpdir(),'credential-hosted-'));
  try {
    const {Resources,Outputs} = synthHosted(resolved,provenance,dir).template;
    assert.equal(Resources.EmployeeCheckout,undefined);
    assert.equal(Outputs.EmployeeCheckoutSecretArn.Value,resolved.employeeCheckoutSecretArn);
    const worker = Resources.WorkerTask.Properties.ContainerDefinitions[0];
    assert.equal(worker.Environment.find(v=>v.Name === 'PEROTTINO_PAYMENT_SECRET_ARN').Value,resolved.employeeCheckoutSecretArn);
    const git = Resources.GitFn.Properties.Environment.Variables;
    assert.equal(git.PEROTTINO_PROJECTS_GIT_SECRET_ARN,resolved.projectsGitSecretArn);
    assert.equal(git.PEROTTINO_PROJECTS_GIT_REVIEWER_SECRET_ARN,resolved.projectsGitReviewerSecretArn);
    assert.deepEqual(worker.Secrets,resolved.projectsGitSecretArn ? [{Name:'GH_TOKEN',ValueFrom:resolved.projectsGitSecretArn}] : undefined);
  } finally { rmSync(dir,{recursive:true,force:true}); }
}

test('a fresh installation seeds once and wires Git only after owner setup',async()=>{
  const {deploy,secrets,writes} = installation();
  const first = await deploy();
  const {EmployeeCheckout,ProjectsGitToken,ProjectsGitReviewer} = secrets;
  assert.equal(first.employeeCheckoutSecretArn,EmployeeCheckout.ARN);
  assert.equal(first.projectsGitSecretArn,undefined);
  assert.equal(first.projectsGitReviewerSecretArn,undefined);
  checkHosted(first);
  assert.equal(writes.length,3);
  const created = structuredClone(secrets);
  assert.deepEqual(await deploy(),first);
  assert.deepEqual(secrets,created);
  ProjectsGitToken.VersionIdsToStages = {
    [writerTemplateId]:[templateStage,'AWSPREVIOUS'],'686fe153-acd0-49f7-bca2-746b33d35300':['AWSCURRENT'],
  };
  const populated = structuredClone(secrets);
  const resolved = await deploy();
  assert.equal(resolved.projectsGitSecretArn,ProjectsGitToken.ARN);
  assert.equal(resolved.projectsGitReviewerSecretArn,ProjectsGitReviewer.ARN);
  assert.equal(resolved.employeeCheckoutSecretArn,EmployeeCheckout.ARN);
  checkHosted(resolved);
  assert.deepEqual(secrets,populated);
  assert.equal(writes.length,3);
});

test('credential bootstrap refuses a different caller account before writing',async()=>{
  const {deploy,writes} = installation('222222222222');
  await assert.rejects(deploy(),/account/i);
  assert.deepEqual(writes,[]);
});

test('credential bootstrap rejects a foreign scope or pending deletion without writing',async()=>{
  for (const change of [
    secret => { secret.Tags.find(t=>t.Key === 'factory:s').Value = 'other'; },
    secret => { secret.DeletedDate = '2026-02-01T00:00:00Z'; },
  ]) {
    const {deploy,secrets,writes} = installation();
    await deploy();
    change(secrets.ProjectsGitToken);
    await assert.rejects(deploy(),/ownership and status/);
    assert.equal(writes.length,3);
  }
});

test('checkout stays inline while its hosted stack owns it and is reused after deletion',async()=>{
  const {deploy,secrets,writes,hosted} = installation();
  await deploy();
  const checkout = secrets.EmployeeCheckout;
  const name = 'perottino-co-example-company-runtime';
  hosted.id = 'arn:aws:cloudformation:'+region+':'+account+':stack/'+name+'/aace9730-803c-4b52-9300-b7bb65414e56';
  checkout.Tags.find(t=>t.Key === 'aws:cloudformation:stack-id').Value = hosted.id;
  checkout.Tags.find(t=>t.Key === 'aws:cloudformation:stack-name').Value = name;
  hosted.status = 'UPDATE_COMPLETE';
  hosted.arn = checkout.ARN;
  assert.equal((await deploy()).employeeCheckoutSecretArn,undefined);
  assert.deepEqual(hosted.calls,['list-stacks','describe-stack-resource']);
  hosted.arn = secrets.ProjectsGitToken.ARN;
  await assert.rejects(deploy(),/binding changed/);
  hosted.calls.length = 0;
  hosted.status = 'DELETE_COMPLETE';
  assert.equal((await deploy()).employeeCheckoutSecretArn,checkout.ARN);
  assert.deepEqual(hosted.calls,['list-stacks']);
  assert.equal(writes.length,3);
});
