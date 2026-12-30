import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createCustomerAuth } from './customer-auth.mjs';

function home(signedIn, retry, google) {
  const button = (action,text) => '<form method="post" action="/auth/' + action + '"><button>' + text + '</button></form>';
  const content = signedIn
    ? '<p>You are signed in with a verified email address.</p>' + button('logout','Sign out')
    : button('signup','Create an account') + button('login','Sign in') +
      (google ? button('google','Continue with Google') : '') +
      '<p>To reset your password, choose Sign in, then Forgot your password?</p>';
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Account</title></head><body><main><h1>Account</h1>
${retry ? '<p role="alert">Sign-in did not finish. Please try again.</p>' : ''}
${content}</main></body></html>`,{headers:{'Content-Type':'text/html; charset=utf-8'}});
}

export function createExample(config,options) {
  const auth = createCustomerAuth(config,options);
  const base = new URL(config.LogoutUrl);
  return createServer(async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options','nosniff');
    try {
      // The public origin is configured at deployment. Ignore user-controlled
      // Host and forwarded host headers when constructing OAuth URLs.
      const url = new URL(req.url,base);
      if (url.origin !== base.origin || !req.url.startsWith('/')) throw Error();
      const request = new Request(url,{method:req.method,headers:req.headers});
      const response = await auth.handle(request) ?? (
        (url.pathname === '/' || url.pathname === base.pathname) && req.method === 'GET'
          ? home(!!auth.viewer(request),url.searchParams.get('signin') === 'retry',config.GoogleEnabled === 'true')
          : new Response('Not found.',{status:404}));
      for (const [k,v] of response.headers) if (k !== 'set-cookie') res.setHeader(k,v);
      const cookies = response.headers.getSetCookie();
      if (cookies.length) res.setHeader('Set-Cookie',cookies);
      res.writeHead(response.status);
      res.end(await response.text());
    } catch {
      res.writeHead(400).end('Invalid request.');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = JSON.parse(process.env.PEROTTINO_PROJECT_CUSTOMER_AUTH);
    createExample(config).listen(Number(process.env.PORT ?? 8080),'127.0.0.1');
  } catch {
    console.error('Supply PEROTTINO_PROJECT_CUSTOMER_AUTH as verified JSON and a valid PORT.');
    process.exitCode = 1;
  }
}
