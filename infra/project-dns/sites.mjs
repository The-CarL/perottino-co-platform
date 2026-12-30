import { infrastructureNames } from '../naming.mjs';
import { assertCertificateArn } from '../project-edge.mjs';

// Both templates derive the same immutable identities. Employees can choose a
// configured label but cannot pass an arbitrary URL or distribution ID.
export function siteBindings({ account, region, scope, certificateArn, sites }) {
  assertCertificateArn(account, certificateArn);
  const names = infrastructureNames(scope, { factoryScopedNames: true });
  const prefix = names.name('work') + '-';
  const name = names.name('app-https');
  if (typeof region !== 'string' || !/^(us|eu|ap|sa|ca|me|af|il|mx)-[a-z]+-\d+$/.test(region) || !/^\d{12}$/.test(account) || name.length > 64 ||
      !Array.isArray(sites) || sites.length < 1 || sites.length > 10) {
    throw new Error('Provide one to ten application sites in the installation region.');
  }
  const labels = new Set(), functions = new Set();
  const mappings = sites.map(site => {
    const { host, functionName } = site ?? {};
    if (typeof host !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host) ||
        typeof functionName !== 'string' || functionName.length > 64 || !functionName.startsWith(prefix) ||
        !/^[a-z0-9][a-z0-9-]*$/.test(functionName.slice(prefix.length)) || Object.keys(site).length !== 2 ||
        labels.has(host) || functions.has(functionName)) {
      throw new Error('Use unique application labels paired with unique scoped workload function names.');
    }
    labels.add(host);
    functions.add(functionName);
    return { host, functionName };
  });
  const lambdaPrefix = 'arn:aws:lambda:' + region + ':' + account + ':function:';
  return { name, arn: lambdaPrefix + name, lambdaPrefix, mappings };
}
