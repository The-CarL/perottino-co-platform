// Public deployment metadata only. A product output neither grants permission
// nor asserts that the deployment, DNS or OAuth client has been verified.
import { readFileSync, statSync } from 'node:fs';

const clientFields = ['ClientId','LoginOrigin','Issuer','CallbackUrl','LogoutUrl','GoogleEnabled'];
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
function check(ok, message) { if (!ok) throw new Error(message); }

export function redirectUrl(origin, path) {
  // Only canonical literal paths. The OAuth request must keep the registered
  // bytes, including any trailing slash, with no URL normalization.
  check(typeof path === 'string' && path.startsWith('/') && !path.includes('//') &&
    !/[^A-Za-z0-9._~/-]/.test(path) && path.split('/').every(part => part !== '.' && part !== '..') &&
    origin.length + path.length <= 1024, 'Use an exact application redirect path.');
  return origin + path;
}

export function publicClient(settings, region, origin) {
  const error = 'Supply only verified public Cognito client outputs for the exact application origin.';
  check(settings && typeof settings === 'object' && Object.keys(settings).length === clientFields.length &&
    clientFields.every(key => Object.hasOwn(settings,key) && typeof settings[key] === 'string'), error);
  const {ClientId,LoginOrigin,Issuer,CallbackUrl,LogoutUrl,GoogleEnabled} = settings;
  const prefix = /^https:\/\/([^.]+)\./.exec(LoginOrigin)?.[1];
  const pool = Issuer.split('/').at(-1);
  check(/^[a-z]{2}-[a-z]+-\d+$/.test(region) && prefix && label.test(prefix) &&
    LoginOrigin === 'https://' + prefix + '.auth.' + region + '.amazoncognito.com' &&
    /^[a-z0-9]{1,128}$/i.test(ClientId) && ['true','false'].includes(GoogleEnabled) &&
    pool.startsWith(region + '_') && /^[a-z0-9]{1,55}$/i.test(pool.slice(region.length + 1)) &&
    Issuer === 'https://cognito-idp.' + region + '.amazonaws.com/' + pool, error);
  for (const url of [CallbackUrl,LogoutUrl]) {
    check(url.startsWith(origin + '/') && redirectUrl(origin,url.slice(origin.length)) === url, error);
  }
  check(CallbackUrl !== LogoutUrl, error);
  return Object.fromEntries(clientFields.map(key => [key,settings[key]]));
}

export function productOutput(value, region, domain) {
  const {id,origin,customerAuth} = value ?? {};
  const host = typeof origin === 'string' && /^https:\/\/([^.]+)\./.exec(origin)?.[1];
  check(typeof id === 'string' && label.test(id) && typeof domain === 'string' &&
    domain.startsWith('apps.') && /\.[a-z]{2,63}$/.test(domain) && domain.split('.').every(s => label.test(s)) &&
    host && label.test(host) && origin === 'https://' + host + '.' + domain && host.length + domain.length + 1 <= 253 &&
    Object.keys(value).every(k => ['id','origin','customerAuth'].includes(k)),
  'Supply a product ID, one exact HTTPS origin in the delegated application zone and optional public customerAuth.');
  return {id,origin,...(customerAuth !== undefined && {customerAuth:publicClient(customerAuth,region,origin)})};
}

// A project can hand off one verified output between releases. Require an
// independently known ID and origin, never select the first available client.
export function readProductOutput(path,id,origin,env) {
  const file = statSync(path);
  check(file.isFile() && file.size <= 32 * 1024, 'Supply a single product output file.');
  const output = productOutput(JSON.parse(readFileSync(path,'utf8')),env.AWS_REGION,env.PEROTTINO_PROJECT_DOMAIN);
  check(output.id === id && output.origin === origin, 'Unexpected product.');
  return output;
}

if (import.meta.main) {
  try {
    const [id,origin,path] = process.argv.slice(2);
    check(process.argv.length === 5 && path, 'Missing product handoff.');
    console.log(JSON.stringify(readProductOutput(path,id,origin,process.env)));
  } catch {
    console.error('Expected a matching public product output. Usage: node product-outputs.mjs ID HTTPS_ORIGIN FILE.json');
    process.exitCode = 1;
  }
}
