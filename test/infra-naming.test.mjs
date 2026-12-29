import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { synthHosted } from '../infra/hosted.mjs';
import { App, Stack } from 'aws-cdk-lib';
import { bucketName, infrastructureNames, lambdaPurposes } from '../infra/naming.mjs';

const scope = '11111111-1111-4111-8111-111111111111-dev';

test('operator labels identify the application, environment and purpose in both namespaces', () => {
  const readable = infrastructureNames(scope);
  const scoped = infrastructureNames(scope, { factoryScopedNames: true });
  for (const purpose of lambdaPurposes) {
    assert.equal(readable.lambda(purpose), 'perottino-co-dev-' + purpose);
    assert.equal(scoped.lambda(purpose), 'factory-' + scope + '-r-' + purpose);
    assert.ok(scoped.lambda(purpose).length <= 64);
    assert.equal(scoped.label(purpose), readable.lambda(purpose));
  }
  assert.equal(infrastructureNames(scope, { resourceNamePrefix: 'acme-test' }).name('company-state'), 'acme-test-company-state');
});

test('invalid or oversized deployment names fail before AWS resource creation', () => {
  assert.throws(() => infrastructureNames(scope, { resourceNamePrefix: 'bad*' }), /resourceNamePrefix/);
  assert.throws(() => infrastructureNames(scope, { factoryScopedNames: 'false' }), /boolean/);
  assert.throws(() => infrastructureNames(scope).lambda('a'), /Unknown/);
  assert.throws(() => infrastructureNames(scope + '-test', { factoryScopedNames: true }).lambda('github-review'), /64/);
});

test('bucket names combine a readable purpose with the stable suffix from the stack ID', () => {
  const names = infrastructureNames(scope);
  const sample = { stackId: 'arn:aws:cloudformation:us-east-1:111111111111:stack/company-dev/11223344-1234-4321-aaaa-bbccddeeff00' };
  const stack = new Stack(new App(), 'Test');
  assert.equal(stack.resolve(bucketName(sample, names, 'company-files')), 'perottino-co-dev-company-files-bbccddeeff00');
  assert.throws(() => bucketName(sample, names, 'a'.repeat(51)), /exceeds 50/);
});

test('guarded prod and staging preserve full IAM namespaces and readable labels with compact function IDs', () => {
  for (const environment of ['prod', 'staging']) {
    const target = scope.replace('-dev', '-' + environment);
    const names = infrastructureNames(target, { factoryScopedNames: true });
    assert.equal(names.templateMode, 'compact');
    assert.equal(new Set(lambdaPurposes.map(names.lambda)).size, lambdaPurposes.length);
    for (const purpose of lambdaPurposes) {
      assert.ok(names.lambda(purpose).startsWith('factory-' + target + '-r-'));
      assert.ok(names.lambda(purpose).length <= 64);
      assert.equal(names.label(purpose), 'perottino-co-' + environment + '-' + purpose);
    }
  }
  assert.equal(infrastructureNames(scope, {factoryScopedNames:true}).templateMode, 'true');
  assert.equal(infrastructureNames(scope).templateMode, 'false');
});

test('alternate commercial account and region fit Lambda, IAM and policy limits in both naming modes', t => {
  const source = file => readFileSync(new URL('../infra/' + file, import.meta.url), 'utf8');
  const account = '222222222222', region = 'ap-southeast-2';
  const config = JSON.parse(source('example-hosted.json').replaceAll('111111111111', account).replaceAll('us-east-1',region));
  config.bedrockCatalog = true;
  config.resourceNamePrefix = 'a'.repeat(32);
  const provenance = JSON.parse(source('example-provenance.json'));
  for (const [factoryScopedNames, environment] of [[true,'staging'], [false,'production-replica-multizone-app']]) {
    const dir = mkdtempSync(join(tmpdir(), 'naming-test-'));
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    provenance.tags['factory:environment'] = environment;
    const options = { ...config, factoryScopedNames };
    const deployment = synthHosted(options, provenance, dir);
    assert.equal(deployment.environment.name, 'aws://' + account + '/' + region);
    const names = infrastructureNames(provenance.tags['factory:project-id'] + '-' + environment, options);
    const resources = deployment.template.Resources;
    assert.equal(resources.WebFn.Properties.FunctionName,names.lambda('owner-console'));
    assert.equal(resources.ManagerFn.Properties.FunctionName, names.lambda('employee-api'));
    const invocation = resources.WorkerRole.Properties.Policies[0].PolicyDocument.Statement
      .find(statement=>statement.Action==='lambda:InvokeFunction');
    const base='arn:aws:lambda:'+region+':'+account+':function:';
    assert.equal(invocation.Effect,'Deny');
    assert.deepEqual(invocation.NotResource,[base+names.name(factoryScopedNames?'work':'app')+'-*',
      base+names.lambda('employee-api')]);
    const roles = Object.values(resources).filter(r=>r.Type==='AWS::IAM::Role');
    for(const {Properties:{RoleName,ManagedPolicyArns=[]}} of roles) {
      if (!factoryScopedNames) assert.ok(RoleName.length <= 64 && RoleName.endsWith('-'+region));
      assert.ok(ManagedPolicyArns.length<=20);
    }
  }
  for (const slot of ['pat','reviewer']) {
    const ownerSecretArn = 'arn:aws:secretsmanager:'+region+':'+account+':secret:/team-prod/github/'+slot+'-xyz123';
    assert.throws(()=>synthHosted({...config,ownerSecretArn},provenance), /owner verifier ARN/);
  }
});
