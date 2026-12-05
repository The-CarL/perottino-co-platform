import assert from 'node:assert/strict';
import test from 'node:test';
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
