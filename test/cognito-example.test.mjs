import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { ServerResponse } from 'node:http';
import { createCustomerAuth } from '../examples/customer-auth/customer-auth.mjs';
import { createExample } from '../examples/customer-auth/server.mjs';

const origin = 'https://game.apps.co.example.test';
const config = {
  ClientId:'demoapp123',Issuer:'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test1',
  LoginOrigin:'https://login-example.auth.us-east-1.amazoncognito.com',
  CallbackUrl:origin + '/auth/callback',LogoutUrl:origin + '/',GoogleEnabled:'false',
};
const {publicKey,privateKey} = generateKeyPairSync('rsa',{modulusLength:2048});
const key = {...publicKey.export({format:'jwk'}),use:'sig',alg:'RS256',kid:'local'};
const encode = o => Buffer.from(JSON.stringify(o)).toString('base64url');

function simulatedProvider(settings=config) {
  const calls = [], warnings = [];
  let timestamp = 1800000000;
  let challenge;
  const provider = {
    calls,warnings,claims:{},invalidSignature:false,failRevoke:false,
    start(location) { challenge = new URL(location).searchParams; },
    tick(seconds) { timestamp += seconds; },
    options:{now:() => timestamp,warn:message => warnings.push(message),async fetchImpl(url,init) {
      calls.push(url);
      assert.equal(init.redirect,'error');
      if (url === config.Issuer + '/.well-known/jwks.json') return Response.json({keys:[key]});
      assert.equal(init.method,'POST');
      const body = Object.fromEntries(init.body);
      assert.equal(body.client_id,config.ClientId);
      assert.ok(!body.client_secret);
      if (url === config.LoginOrigin + '/oauth2/revoke') {
        assert.equal(body.token,'local-test-refresh');
        if (provider.failRevoke) throw Error('local-test-refresh');
        return new Response(null);
      }
      assert.equal(url,config.LoginOrigin + '/oauth2/token');
      assert.equal(body.grant_type,'authorization_code');
      assert.equal(body.code,'local-test-code');
      assert.equal(body.redirect_uri,settings.CallbackUrl);
      assert.match(body.code_verifier,/^[A-Za-z0-9_-]{43,128}$/);
      assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'),challenge.get('code_challenge'));
      const claims = {sub:'customer-1',email_verified:true,token_use:'id',nonce:challenge.get('nonce'),
        iat:timestamp,exp:timestamp+900,aud:config.ClientId,iss:config.Issuer,...provider.claims};
      const data = encode({alg:'RS256',kid:key.kid}) + '.' + encode(claims);
      const signature = sign('RSA-SHA256',Buffer.from(data),privateKey);
      if (provider.invalidSignature) signature[0] ^= 1;
      return Response.json({id_token:data + '.' + signature.toString('base64url'),refresh_token:'local-test-refresh'});
    }},
  };
  return provider;
}
const post = (path,cookie='') => new Request(origin + path,{method:'POST',headers:{origin,cookie}});
const cookie = (response,name) => response.headers.getSetCookie().find(c => c.startsWith(name + '='))?.split(';')[0];

async function transaction(provider,action='login',settings=config) {
  const auth = createCustomerAuth(settings,provider.options);
  const started = await auth.handle(post('/auth/' + action));
  assert.equal(started.status,303);
  const location = new URL(started.headers.get('location'));
  provider.start(location);
  const state = location.searchParams.get('state');
  const pending = cookie(started,'__Host-registration');
  const finish = (query='state=' + state + '&code=local-test-code',browser=pending) =>
    auth.handle(new Request(settings.CallbackUrl + '?' + query,{headers:{cookie:browser}}));
  return {auth,started,location,pending,finish,state};
}

test('hosted account journey uses S256, a one-time transaction, verified identity, local and Cognito logout', async () => {
  const provider = simulatedProvider();
  const {auth,started,location,finish} = await transaction(provider,'signup');
  assert.equal(location.origin,config.LoginOrigin);
  assert.equal(location.pathname,'/signup');
  const query = Object.fromEntries(location.searchParams);
  assert.equal(query.client_id,config.ClientId);
  assert.equal(query.redirect_uri,config.CallbackUrl);
  assert.equal(query.response_type,'code');
  assert.equal(query.scope,'openid email');
  assert.equal(query.code_challenge_method,'S256');
  for (const k of ['code_challenge','state','nonce']) assert.match(query[k],/^[A-Za-z0-9_-]{43}$/);
  assert.equal(query.code_verifier,undefined);
  assert.match(started.headers.get('set-cookie'),/Secure; HttpOnly; SameSite=Lax/);
  const signedIn = await finish();
  assert.equal(signedIn.headers.get('location'),config.LogoutUrl);
  const account = cookie(signedIn,'__Host-account');
  assert.match(account,/^__Host-account=[A-Za-z0-9_-]{43}$/);
  assert.doesNotMatch(signedIn.headers.get('set-cookie'),/local-test|customer-1/);
  const request = post('/auth/logout',account);
  assert.deepEqual(auth.viewer(request),{issuer:config.Issuer,subject:'customer-1'});
  assert.equal(auth.viewer(post('/')),null);
  assert.equal((await finish()).headers.get('location'),config.LogoutUrl + '?signin=retry');
  assert.equal(provider.calls.length,2);
  const ended = await auth.handle(request);
  assert.equal(auth.viewer(request),null);
  assert.match(ended.headers.get('set-cookie'),/Max-Age=0/);
  const logout = new URL(ended.headers.get('location'));
  assert.equal(logout.origin,config.LoginOrigin);
  assert.equal(logout.pathname,'/logout');
  assert.equal(logout.searchParams.get('logout_uri'),config.LogoutUrl);
  assert.equal(provider.calls[2],config.LoginOrigin + '/oauth2/revoke');
  assert.deepEqual(provider.warnings,[]);
});

test('native login and opt-in Google share a verified callback with fresh state', async () => {
  const provider = simulatedProvider();
  const login = await transaction(provider);
  assert.equal(login.location.pathname,'/oauth2/authorize');
  assert.equal(login.location.searchParams.has('identity_provider'),false);
  assert.equal((await login.auth.handle(post('/auth/google'))).status,404);
  const google = await transaction(provider,'google',{...config,GoogleEnabled:'true'});
  assert.notEqual(google.state,login.state);
  assert.equal(google.location.pathname,'/oauth2/authorize');
  assert.equal(google.location.searchParams.get('identity_provider'),'Google');
  assert.ok(cookie(await google.finish(),'__Host-account'));
});

test('wrong browser, stale or mismatched state, provider cancellation and duplicate codes never start a session', async () => {
  const provider = simulatedProvider();
  const {auth,state,finish} = await transaction(provider);
  for (const [query,browser] of [
    [undefined,''],['state=mismatch&code=local-test-code'],['state=' + state + '&state=' + state + '&code=x'],
    ['state=' + state + '&error=access_denied'],
  ]) assert.equal(cookie(await finish(query,browser),'__Host-account'),undefined);
  const duplicate = await transaction(provider);
  assert.equal(cookie(await duplicate.finish('state=' + duplicate.state + '&code=x&code=y'),'__Host-account'),undefined);
  const stale = await transaction(provider);
  provider.tick(601);
  assert.equal(cookie(await stale.finish(),'__Host-account'),undefined);
  assert.equal((await auth.handle(new Request(origin + '/auth/login',{method:'POST'}))).status,403);
  assert.equal(provider.calls.length,0);
});

test('the callback validates signatures, account verification, token type, issuer, audience, nonce and time', async () => {
  for (const claims of [
    {email_verified:false},{token_use:'access'},{iss:'other'},{aud:'another-app'},
    {nonce:'other'},{exp:1},{iat:1900000000},{sub:''},null,
  ]) {
    const provider = simulatedProvider();
    if (claims) provider.claims = claims;
    else provider.invalidSignature = true;
    const {finish} = await transaction(provider);
    const response = await finish();
    assert.equal(response.headers.get('location'),config.LogoutUrl + '?signin=retry');
    assert.equal(cookie(response,'__Host-account'),undefined);
    assert.deepEqual(provider.warnings,['Customer sign-in could not be verified.']);
  }
});

test('session expiry and unavailable remote revocation still end access locally', async () => {
  for (const expire of [false,true]) {
    const provider = simulatedProvider();
    provider.failRevoke = true;
    const {auth,finish} = await transaction(provider);
    const request = post('/auth/logout',cookie(await finish(),'__Host-account'));
    assert.ok(auth.viewer(request));
    if (expire) provider.tick(901);
    else await auth.handle(request);
    assert.equal(auth.viewer(request),null);
    assert.doesNotMatch(JSON.stringify(provider.warnings),/local-test-refresh/);
  }
});

test('the public contract rejects provider URLs or callbacks outside the configured application', () => {
  for (const change of [{GoogleEnabled:false},{ClientSecret:'unexpected'},{Issuer:'https://unrelated.example'},
    {LoginOrigin:'https://unrelated.example'},{CallbackUrl:'https://other.example/auth/callback'},
    {LogoutUrl:'http://game.apps.co.example.test/'}]) assert.throws(() => createCustomerAuth({...config,...change}));
});

test('HTTP adapter serves the reset instructions and forwards both cookies behind the HTTPS edge', async () => {
  const provider = simulatedProvider();
  const server = createExample(config,provider.options);
  // Exercise the HTTP listener in memory, without an open port or an external provider.
  const handoff = (url,{method='GET',headers={}}={}) => new Promise(resolve => {
    const request = {url,method,headers};
    const response = new ServerResponse(request);
    response.end = text => {
      const result = new Response(text,{status:response.statusCode});
      for (const [k,v] of Object.entries(response.getHeaders()))
        for (const item of [v].flat()) result.headers.append(k,item);
      resolve(result);
    };
    server.emit('request',request,response);
  });
  const home = await handoff('/');
  assert.equal(home.headers.get('cache-control'),'no-store');
  const content = await home.text();
  assert.match(content,/Forgot your password/);
  assert.doesNotMatch(content,/Continue with Google/);
  const start = await handoff('/auth/login',{method:'POST',headers:{origin}});
  const location = new URL(start.headers.get('location'));
  provider.start(location);
  const done = await handoff('/auth/callback?code=local-test-code&state=' + location.searchParams.get('state'),
    {headers:{cookie:cookie(start,'__Host-registration')}});
  assert.equal(done.headers.get('referrer-policy'),'no-referrer');
  assert.equal(done.headers.getSetCookie().length,2);
  assert.equal(done.headers.get('location'),config.LogoutUrl);
  const account = await handoff('/',{headers:{cookie:cookie(done,'__Host-account')}});
  assert.match(await account.text(),/signed in with a verified email/);
});

test('an app can serve an exact non-default callback and post-login destination', async () => {
  const settings = {...config,CallbackUrl:origin+'/session/confirm/',LogoutUrl:origin+'/desk'};
  const provider = simulatedProvider(settings);
  const {auth,location,finish} = await transaction(provider,'login',settings);
  assert.equal(location.searchParams.get('redirect_uri'),settings.CallbackUrl);
  assert.equal(await auth.handle(new Request(origin + '/session/confirm')),null);
  assert.equal(await auth.handle(new Request(config.CallbackUrl)),null);
  const response = await finish();
  assert.equal(response.headers.get('location'),settings.LogoutUrl);
  assert.ok(cookie(response,'__Host-account'));
  for (const suffix of ['//other','/a/../b','/?redirect','/*','/%2f','/a#b']) {
    assert.throws(()=>createCustomerAuth({...settings,CallbackUrl:origin+suffix}));
  }
});
