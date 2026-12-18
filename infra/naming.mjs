import { Fn } from 'aws-cdk-lib';

// The factory scope identifies the installation for IAM. Ordinary physical names
// and console labels use a product and environment that an operator can recognize.
const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const scopePattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-(.+)$/;
// These aliases shorten only a purpose. The installation ID, IAM prefix and
// readable Name tag stay intact, even on a tightly scoped factory deployment.
const shortPurposes = Object.freeze({
  'owner-console': 'console', 'owner-api': 'owner-api', 'employee-api': 'agent-api',
  'agent-factory': 'factory', 'github-review': 'gh-review',
  'mail-inbound': 'mail-in', 'mail-outbound': 'mail-out',
});
export const lambdaPurposes = Object.freeze(Object.keys(shortPurposes));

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
  // Budget one separator and the first eight hex digits of the raw mail
  // stack UUID. Shorten purposes together so one mode selects the exact ECR list.
  const lambdaSpace = 64 - prefix.length - 1;
  const compact = factoryScopedNames && lambdaPurposes.some(purpose => purpose.length > lambdaSpace);
  const mode = () => {
    if (compact && (Object.values(shortPurposes).some(purpose => purpose.length > lambdaSpace) ||
        prefix.length + 1 + 8 > 63)) {
      throw new Error('Factory namespace exceeds the 64-character Lambda or 63-character S3 limit. Use a project environment of 1–7 characters.');
    }
    return compact ? 'compact' : String(factoryScopedNames);
  };
  function withPurpose(base, purpose) {
    if (typeof purpose !== 'string' || purpose.length < 2 || !slug.test(purpose)) {
      throw new Error('Use a lowercase, descriptive infrastructure purpose.');
    }
    return base + '-' + purpose;
  }
  return {
    prefix, readable,
    get templateMode() { return mode(); },
    name: purpose => withPurpose(prefix, purpose),
    label: purpose => withPurpose(readable, purpose),
    role(purpose, region) {
      const full = withPurpose(readable, purpose + '-' + region);
      if (full.length <= 64) return full;
      // Global IAM names need their complete regional discriminator.
      const brief = { 'employee-task-launch': 'task-launch', 'company-operations': 'company-ops' };
      return withPurpose(readable, (brief[purpose] ?? purpose) + '-' + region);
    },
    lambda(purpose) {
      if (!lambdaPurposes.includes(purpose)) throw new Error('Unknown platform Lambda purpose: ' + purpose);
      const result = withPurpose(prefix, mode() === 'compact' ? shortPurposes[purpose] : purpose);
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

// Translate the single hosted setting to both raw templates before provisioning.
if (import.meta.main) {
  const [scope, scoped, resourceNamePrefix] = process.argv.slice(2);
  if (!['true', 'false'].includes(scoped) || process.argv.length > 5)
    throw new Error('Usage: node infra/naming.mjs PROJECT_SCOPE true|false [RESOURCE_NAME_PREFIX]');
  console.log(infrastructureNames(scope, { factoryScopedNames: scoped === 'true', resourceNamePrefix }).templateMode);
}
