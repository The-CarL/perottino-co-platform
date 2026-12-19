// Server-side Cognito example for one application process. Browser requests
// carry opaque cookies only. Never return credentials or OAuth grants to HTML.
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';

const transactionCookie = '__Host-registration';
const accountCookie = '__Host-account';
const random = () => randomBytes(32).toString('base64url');
function requireValid(value) {
  if (!value) throw new Error('Invalid identity response.');
}
function checkConfig(config) {
  // Keep the reference app usable on its own with the six public fields.
  const keys = ['ClientId','LoginOrigin','Issuer','CallbackUrl','LogoutUrl','GoogleEnabled'];
  if (!config || keys.some(k => typeof config[k] !== 'string') || Object.keys(config).length !== keys.length)
    throw new Error('Supply only the six verified public client fields.');
  const {ClientId,LoginOrigin,Issuer,CallbackUrl,LogoutUrl,GoogleEnabled} = config;
  const region = /^https:\/\/cognito-idp\.([a-z]+-[a-z]+-\d+)\.amazonaws\.com\/[a-z]+-[a-z]+-\d+_[a-zA-Z0-9]+$/.exec(Issuer)?.[1];
  const origin = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.apps\.(?:[a-z0-9-]+\.)+[a-z]{2,63}(?=\/)/.exec(LogoutUrl)?.[0];
  const exact = url => url.startsWith(origin + '/') && !/[^a-zA-Z0-9._~/-]/.test(url.slice(origin.length))
    && !url.slice(origin.length).includes('//') && url === origin + new URL(url).pathname;
  if (!region || !Issuer.includes('/' + region + '_') || !/^[a-zA-Z0-9]{1,128}$/.test(ClientId) ||
      !/^https:\/\/[a-z0-9-]+\.auth\.[a-z]+-[a-z]+-\d+\.amazoncognito\.com$/.test(LoginOrigin) ||
      !LoginOrigin.endsWith('.auth.' + region + '.amazoncognito.com') ||
      !origin || !exact(LogoutUrl) || !exact(CallbackUrl) || CallbackUrl === LogoutUrl ||
      !['true','false'].includes(GoogleEnabled))
    throw new Error('Invalid Cognito configuration.');
}

function cookie(request, name) {
  const values = (request.headers.get('cookie') || '').split(';').map(c => c.trim())
    .filter(c => c.startsWith(name + '='));
  return values.length === 1 ? values[0].slice(name.length + 1) : '';
}

function setCookie(response,name,value,ttl) {
  response.headers.append('Set-Cookie',name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + ttl);
}

function redirect(location) {
  return new Response(null,{status:303,headers:{Location:location,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}});
}

function verifyIdentity(token, keys, config, nonce, now) {
  requireValid(typeof token === 'string' && token.length <= 32768);
  const parts = token.split('.');
  requireValid(parts.length === 3 && parts.every(p => /^[A-Za-z0-9_-]+$/.test(p)));
  const [head,payload,signature] = parts;
  const {alg,kid} = JSON.parse(Buffer.from(head,'base64url'));
  requireValid(alg === 'RS256' && typeof kid === 'string' && kid);
  const key = keys.find(k => k.kid === kid && k.kty === 'RSA' && k.alg === alg && k.use === 'sig');
  requireValid(key && verify('RSA-SHA256',Buffer.from(head + '.' + payload),
    createPublicKey({key,format:'jwk'}),Buffer.from(signature,'base64url')));
  const claims = JSON.parse(Buffer.from(payload,'base64url'));
  requireValid(claims.iss === config.Issuer && claims.aud === config.ClientId && claims.token_use === 'id' &&
    claims.nonce === nonce && Number.isSafeInteger(claims.exp) && claims.exp > now &&
    Number.isSafeInteger(claims.iat) && claims.iat <= now + 60 && claims.iat < claims.exp &&
    (claims.nbf === undefined || (Number.isSafeInteger(claims.nbf) && claims.nbf <= now)) &&
    typeof claims.sub === 'string' && claims.sub && claims.email_verified === true);
  return claims;
}

export function createCustomerAuth(config, {
  fetchImpl = fetch, now = () => Math.floor(Date.now()/1000), warn = console.warn,
} = {}) {
  checkConfig(config);
  const {ClientId,Issuer,LoginOrigin,CallbackUrl,LogoutUrl,GoogleEnabled} = config;
  const site = new URL(LogoutUrl).origin;
  const callbackPath = new URL(CallbackUrl).pathname;
  // Demo process only. In a distributed app, use an atomic shared store with TTL.
  const pending = new Map();
  const accounts = new Map();
  const windowSeconds = 600;
  const limit = 1000;

  async function remote(url,form) {
    const response = await fetchImpl(url,{redirect:'error',signal:AbortSignal.timeout(8000),
      ...(form ? {method:'POST',body:new URLSearchParams(form)} : {})});
    requireValid(response.ok);
    return response;
  }

  function viewer(request) {
    const session = accounts.get(cookie(request,accountCookie));
    return session && session.expires > now() ? {issuer:Issuer,subject:session.subject} : null;
  }

  function begin(request,path) {
    if (pending.size >= limit) return new Response('Try again later.',{status:503});
    pending.delete(cookie(request,transactionCookie));
    const key = random(), state = random(), nonce = random(), verifier = random();
    const signup = path === '/auth/signup';
    const google = path === '/auth/google';
    pending.set(key,{state,nonce,verifier,expires:now()+windowSeconds});
    const query = new URLSearchParams({client_id:ClientId,response_type:'code',redirect_uri:CallbackUrl,
      scope:'openid email',state,nonce,code_challenge_method:'S256',
      code_challenge:createHash('sha256').update(verifier).digest('base64url'),
      ...(google ? {identity_provider:'Google'} : {})});
    const response = redirect(LoginOrigin + (signup ? '/signup?' : '/oauth2/authorize?') + query);
    setCookie(response,transactionCookie,key,windowSeconds);
    return response;
  }

  async function callback(request,url) {
    const key = cookie(request,transactionCookie);
    const attempt = pending.get(key);
    const params = url.searchParams;
    if (!attempt || attempt.expires <= now() || params.getAll('state').length !== 1 ||
        params.get('state') !== attempt.state) return redirect(LogoutUrl + '?signin=retry');
    pending.delete(key); // consume before any I/O
    let response;
    try {
      requireValid(!params.has('error') && params.getAll('code').length === 1 && params.get('code'));
      requireValid(accounts.size < limit);
      const tokens = await (await remote(LoginOrigin + '/oauth2/token',{
        grant_type:'authorization_code',code:params.get('code'),client_id:ClientId,
        redirect_uri:CallbackUrl,code_verifier:attempt.verifier,
      })).json();
      requireValid(typeof tokens.refresh_token === 'string' && tokens.refresh_token);
      const {keys} = await (await remote(Issuer + '/.well-known/jwks.json')).json();
      const timestamp = now();
      const claims = verifyIdentity(tokens.id_token,keys,config,attempt.nonce,timestamp);
      const id = random();
      const ttl = Math.min(900,claims.exp - timestamp);
      accounts.delete(cookie(request,accountCookie));
      accounts.set(id,{subject:claims.sub,expires:timestamp+ttl,refresh:tokens.refresh_token});
      response = redirect(LogoutUrl);
      setCookie(response,accountCookie,id,ttl);
    } catch {
      warn('Customer sign-in could not be verified.');
      response = redirect(LogoutUrl + '?signin=retry');
    }
    setCookie(response,transactionCookie,'',0);
    return response;
  }

  async function logout(request) {
    const id = cookie(request,accountCookie);
    const session = accounts.get(id);
    accounts.delete(id);
    pending.delete(cookie(request,transactionCookie));
    if (session) {
      try {
        await remote(LoginOrigin + '/oauth2/revoke',{client_id:ClientId,token:session.refresh});
      } catch {
        warn('Customer session ended locally. Refresh-token revocation was unconfirmed.');
      }
    }
    const response = redirect(LoginOrigin + '/logout?' + new URLSearchParams({client_id:ClientId,logout_uri:LogoutUrl}));
    setCookie(response,accountCookie,'',0);
    setCookie(response,transactionCookie,'',0);
    return response;
  }

  // Return null to let the host application handle unrelated routes.
  async function handle(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path !== callbackPath && !['/auth/login','/auth/signup','/auth/google','/auth/logout'].includes(path)) return null;
    if (url.origin !== site) return new Response('Wrong application.',{status:400});
    const timestamp = now();
    for (const store of [pending,accounts])
      for (const [k,v] of store) if (v.expires <= timestamp) store.delete(k);
    if (path === callbackPath && request.method === 'GET') return callback(request,url);
    if (request.method !== 'POST' || request.headers.get('origin') !== site)
      return new Response('Use the sign-in form on this site.',{status:403});
    if (path === '/auth/logout') return logout(request);
    if (path === '/auth/signup' || path === '/auth/login' || (path === '/auth/google' && GoogleEnabled === 'true'))
      return begin(request,path);
    return new Response('Unavailable.',{status:404});
  }

  return {handle,viewer};
}
