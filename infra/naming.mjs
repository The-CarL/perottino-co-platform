import { Fn } from 'aws-cdk-lib';

// The factory scope identifies the installation for IAM. Ordinary physical names
// and console labels use a product and environment that an operator can recognize.
const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const scopePattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-(.+)$/;
export const lambdaPurposes = Object.freeze([
  'owner-console', 'owner-api', 'employee-api', 'agent-factory', 'github-review',
  'project-build', 'project-sites', 'mail-inbound', 'mail-outbound', 'sandbox-queue',
]);

export function infrastructureNames(scope, { resourceNamePrefix, factoryScopedNames = false } = {}) {
  const environment = typeof scope === 'string' && scopePattern.exec(scope)?.[1];
  if (!environment || environment.length > 32 || !slug.test(environment) || environment.split('-').includes('r')) {
    throw new Error('A factory project UUID and environment are required for infrastructure naming.');
  }
  const readable = resourceNamePrefix === undefined ? 'perottino-co-' + environment : resourceNamePrefix;
  if (typeof readable !== 'string' || !slug.test(readable) || readable.length > 32) {
    throw new Error('Set resourceNamePrefix to a readable product and environment in at most 32 lowercase letters, digits and hyphens.');
  }
  if (typeof factoryScopedNames !== 'boolean') throw new Error('factoryScopedNames must be a boolean.');
  const prefix = factoryScopedNames ? 'factory-' + scope + '-r' : readable;
  function withPurpose(base, purpose) {
    if (typeof purpose !== 'string' || purpose.length < 2 || !slug.test(purpose)) {
      throw new Error('Use a lowercase, descriptive infrastructure purpose.');
    }
    return base + '-' + purpose;
  }
  return {
    prefix,
    name: purpose => withPurpose(prefix, purpose),
    label: purpose => withPurpose(readable, purpose),
    lambda(purpose) {
      if (!lambdaPurposes.includes(purpose)) throw new Error('Unknown platform Lambda purpose: ' + purpose);
      const result = withPurpose(prefix, purpose);
      if (result.length > 64) throw new Error('Lambda name exceeds 64 characters: ' + result);
      return result;
    },
  };
}

export function bucketName(stack, names, purpose) {
  const label = names.label(purpose);
  if (label.length > 50) throw new Error('Bucket label exceeds 50 characters: ' + label);
  // A CloudFormation stack ID ends in /<UUID>. The final 12 hex digits stay
  // stable across updates and distinguish the same labeled stack in other accounts.
  const stackUuid = Fn.select(2, Fn.split('/', stack.stackId));
  return Fn.join('-', [label, Fn.select(4, Fn.split('-', stackUuid))]);
}
