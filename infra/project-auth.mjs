import { productOutput, publicClient } from '../src/product-outputs.mjs';

// Preserve the existing single-site contract including its mapped host check.
// A legacy consumer never receives a different product's client by default.
export function customerAuthEnvironment(settings, region, domain, sites) {
  if (settings === undefined) return {};
  const label = typeof settings?.LogoutUrl === 'string' && /^https:\/\/([a-z][a-z0-9-]{0,62})\./.exec(settings.LogoutUrl)?.[1];
  const origin = 'https://' + label + '.' + domain;
  if (!domain || !label || label.endsWith('-') || (sites && !sites.some(site => site.host === label)) ||
      settings.LogoutUrl !== origin + '/' || settings.CallbackUrl !== origin + '/auth/callback') {
    throw new Error('Supply only verified public Cognito client outputs for one delegated application hostname.');
  }
  return {PEROTTINO_PROJECT_CUSTOMER_AUTH:JSON.stringify(publicClient(settings,region,origin))};
}

export function productEnvironment({products,customerAuth,projectDns}, region, domain) {
  const env = customerAuthEnvironment(customerAuth,region,domain,projectDns?.sites);
  if (products === undefined) return {env,hasLogin:!!customerAuth};
  if (!Array.isArray(products)) throw new Error('Supply an array of public product outputs.');
  const ids = new Set();
  const origins = new Set(customerAuth ? [customerAuth.LogoutUrl.slice(0,-1)] : []);
  const clients = new Set(customerAuth ? [customerAuth.ClientId] : []);
  const outputs = products.map(value => {
    const entry = productOutput(value,region,domain);
    const client = entry.customerAuth?.ClientId;
    if (ids.has(entry.id) || origins.has(entry.origin) || (client && clients.has(client)))
      throw new Error('Each product requires a unique ID, HTTPS origin and public client.');
    ids.add(entry.id);
    origins.add(entry.origin);
    if (client) clients.add(client);
    return entry;
  });
  if (outputs.length) {
    const encoded = JSON.stringify(outputs);
    // A Linux process has a per-variable argument limit, and task definitions
    // also carry the rest of the worker configuration. Use files for large lists.
    if (Buffer.byteLength(encoded) > 32 * 1024) throw new Error('Use individual product handoffs for outputs above 32 KiB.');
    env.PEROTTINO_PROJECT_PRODUCTS = encoded;
  }
  return {env,hasLogin:clients.size > 0};
}
