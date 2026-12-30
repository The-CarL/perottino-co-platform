import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createManagedBrowser} from '../src/company-browser.mjs';
import {agentCoreInteractiveBrowser,localInteractiveBrowser} from '../src/interactive-browser.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {createCompanyFiles,localBlobs} from '../src/company-files.mjs';
async function fixture(t,provider,profiles,options={}) {
  const root=await mkdtemp(join(tmpdir(),'company-browser-test-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const records=makeSqliteRecords({filename:':memory:'});t.after(()=>records.close());
  const employee=async id=>['ceo','eng'].includes(id)?{id,name:id,handle:id,role:'Employee'}:null;
  const files=createCompanyFiles({records,blobs:localBlobs(join(root,'files')),employee});
  const service=createManagedBrowser({records,employee,provider,profiles,files,...options});
  return {records,invoke:(actor,op,args={})=>service.execute(actor,'browser.'+op,{requestId:randomUUID(),...args}),files};
}
test('empty owner browser catalog and default sessions track the current executive',async t=>{
  let chief=null;
  const {invoke}=await fixture(t,{start:async()=> 'provider-id'},[],{
    ceoId:async()=>chief,employee:async id=>id===chief?{id,isCeo:true}:null,
  });
  assert.deepEqual(await invoke('owner','list'),{sessions:[],profiles:[],catalog:[]});
  await assert.rejects(invoke('owner','start'),{status:404});
  chief='e-successor';
  const {session}=await invoke('owner','start');
  assert.equal(session.employeeId,chief);
  assert.equal((await invoke('owner','list')).sessions[0].employeeId,chief);
  await assert.rejects(invoke('other','start',{employeeId:chief}),{status:403});
});
test('live Chromium takeover, passive public pages, file import and screenshot',async t=>{
  const root=await mkdtemp(join(tmpdir(),'browser-pw-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const old=process.env.PEROTTINO_BROWSER_EXTERNAL_SANDBOX;process.env.PEROTTINO_BROWSER_EXTERNAL_SANDBOX='1';
  t.after(()=>{if(old===undefined)delete process.env.PEROTTINO_BROWSER_EXTERNAL_SANDBOX;else process.env.PEROTTINO_BROWSER_EXTERNAL_SANDBOX=old;});
  const web=createServer((req,res)=>{
    if(req.url==='/report.csv'){res.writeHead(200,{'content-type':'text/csv'}).end('observed,42');return;}
    res.writeHead(200,{'content-type':'text/html'}).end('<title>Forecast</title><div id="value">passive</div><script>document.querySelector("#value").textContent="verified JS"</script><input>');
  });
  web.listen(0,'127.0.0.1');await once(web,'listening');t.after(()=>new Promise(r=>web.close(r)));
  const origin='http://127.0.0.1:'+web.address().port;
  const provider=localInteractiveBrowser({dataDir:root,fixtureOrigin:origin});t.after(()=>provider.close());
  const {invoke,files}=await fixture(t,provider,[]);
  const start={requestId:randomUUID(),url:origin+'/ordinary'}, {session}=await invoke('eng','start',start),s={sessionId:session.id};
  assert.equal((await invoke('eng','start',start)).session.id,session.id);
  assert.equal((await invoke('eng','read',s)).text,'passive');
  assert.equal((await invoke('owner','list')).sessions[0].employeeId,'eng');
  await assert.rejects(invoke('ceo','read',s),{status:404});await assert.rejects(invoke('eng','frame',s),{status:403});
  await invoke('eng','navigate',{...s,url:origin+'/another-page'});
  assert.equal((await invoke('eng','read',s)).text,'passive');
  await invoke('owner','takeover',s);
  await assert.rejects(invoke('eng','input',{...s,kind:'type',text:'stale'}),{status:409});
  const frame=await invoke('owner','frame',s);
  assert.match(frame.dataUrl,/^data:image\/jpeg;base64,/);assert.equal(frame.width,1280);
  await invoke('owner','input',{...s,kind:'key',key:'Tab'});await invoke('owner','input',{...s,kind:'type',text:'entered'});
  await invoke('owner','release',s);
  await assert.rejects(invoke('owner','input',{...s,kind:'key',key:'Enter'}),{status:409});
  await assert.rejects(invoke('eng','screenshot',{...s,path:'agents/eng/SOUL.md'}),{status:403});
  assert.equal((await invoke('eng','screenshot',{...s,path:'reports/verified.jpg'})).file.version,1);
  await invoke('eng','download',{...s,url:origin+'/report.csv',path:'reports/input.csv'});
  const saved=await files.execute('eng','files.read',{path:'reports/input.csv'});
  assert.equal(Buffer.from(saved.file.contentBase64,'base64').toString(),'observed,42');
  await assert.rejects(invoke('eng','navigate',{...s,url:'http://169.254.169.254/latest/meta-data'}),/public web/);
  await invoke('eng','stop',s);assert.equal((await invoke('owner','list')).sessions[0].status,'stopped');
});
test('configured origin grants, exclusive profile, transfer and revocation',async t=>{
  let inputs=0,published=0;
  const provider={validate:async(url,origins)=>{if(!origins?.includes(new URL(url).origin))throw Object.assign(Error('origin'),{status:403});},
    start:async s=>s.id,action:async()=>{inputs++;return {ok:true};},stop:async()=>{},save:async()=>{published++;}};
  const profile={id:'expense-1234567890',label:'Expenses',origins:['https://example.org']};
  const {invoke}=await fixture(t,provider,[profile]);const assign={profileId:profile.id,employeeId:'eng'};
  await assert.rejects(invoke('eng','profile.grant',assign),{status:403});
  await invoke('owner','profile.grant',assign);await invoke('owner','profile.grant',{...assign,employeeId:'ceo'});
  const s={sessionId:(await invoke('eng','start',{profileId:profile.id,url:'https://example.org/bill'})).session.id};
  assert.equal((await invoke('owner','view',s)).path,'/chat#browsers?sessionId='+s.sessionId);
  await assert.rejects(invoke('ceo','start',{profileId:profile.id}),{status:409});
  await assert.rejects(invoke('eng','navigate',{...s,url:'https://another.example/bill'}),{status:403});
  const replay={...s,kind:'key',key:'Enter',requestId:randomUUID()};
  await invoke('eng','input',replay);await invoke('eng','input',replay);assert.equal(inputs,1);
  await assert.rejects(invoke('eng','stop',{...s,saveProfile:true}),{status:403});assert.equal(published,0);
  await invoke('owner','profile.revoke',assign);await assert.rejects(invoke('eng','read',s),{status:403});
  await invoke('owner','profile.grant',assign);
  await assert.rejects(invoke('eng','read',s),{status:403});
  await invoke('owner','stop',s);
  const {session:fresh}=await invoke('ceo','start',{profileId:profile.id});
  await invoke('owner','stop',{sessionId:fresh.id,saveProfile:true});assert.equal(published,1);
});
test('browser audit commits one metadata-only event per outcome, including discovered TTL expiry',async t=>{
  let time=Date.now();
  const secret='private-account-canary';
  const resource='https://'+secret+'.example';
  const provider={validate:async()=>{},start:async()=>secret,action:async()=>({ok:true,dataUrl:secret}),stop:async()=>{},save:async()=>{}};
  const {invoke,records}=await fixture(t,provider,[{id:secret,label:secret,origins:[resource]}],{now:()=>time});
  const grant={profileId:secret,employeeId:'eng',requestId:randomUUID()};
  await invoke('owner','profile.grant',grant); await invoke('owner','profile.grant',grant);
  const start={profileId:secret,url:resource+'/account',requestId:randomUUID()};
  const {session}=await invoke('eng','start',start);await invoke('eng','start',start);
  const s={sessionId:session.id};
  const control={...s,requestId:randomUUID()};await invoke('owner','takeover',control);await invoke('owner','takeover',control);
  await invoke('owner','input',{...s,kind:'type',text:secret});
  await invoke('owner','frame',s);
  await invoke('owner','release',s);await invoke('eng','stop',s);
  await invoke('owner','profile.revoke',{employeeId:'eng',profileId:secret});
  await invoke('eng','start',{});time+=16*60_000;
  await invoke('eng','list');await invoke('eng','list');
  const {items}=await records.list('company-events');
  const events=items.map(r=>r.kind).sort();
  assert.deepEqual(events,['browser.profile.granted','browser.started','browser.taken_over','browser.action','browser.handed_back',
    'browser.stopped','browser.profile.revoked','browser.started','browser.expired'].sort());
  for(const row of items){assert.equal(row.employeeId,'eng');assert.ok(!JSON.stringify(row).includes(secret));}
  const started=items.find(r=>r.kind==='browser.started'&&r.browserSessionId===session.id);
  assert.match(started.browserProfileId,/^bp-[0-9a-f]{32}$/);
  assert.equal(items.find(r=>r.kind==='browser.expired').actor,'system');
});


test('managed browser diagnostics keep signed headers and browsing details out of failure reasons',async()=>{
  const {browserFailure}=await import('../src/interactive-browser.mjs');
  for(const [stage,message,expected] of [
    ['browser_connect','Unexpected server response: 403 secret-value','browser_connect_denied'],
    ['browser_connect','EACCES: mkdir /sensitive','browser_connect_filesystem'],
    ['browser_action','Only HTTP or HTTPS pages without embedded credentials are supported.','browser_page_origin'],
    ['browser_action','private unexpected value','browser_action'],
  ])assert.equal(browserFailure(stage,new Error(message)),expected);
});

test('reconnected managed sessions use a company tab and leave the provider landing page untouched', async t=>{
  const {chromium}=await import('playwright-core');
  const browser=await chromium.launch({chromiumSandbox:false});
  t.after(()=>browser.close());
  const context=await browser.newContext(),landing=await context.newPage();
  await landing.goto('about:blank#provider-landing');
  await landing.setContent('<title>private provider landing page</title>');
  const provider=agentCoreInteractiveBrowser({region:'us-east-1',control:async()=>({
    connect:async()=>({contexts:()=>[context],close:async()=>{}}),close(){},
  })});
  const first=await provider.action('session','browser.read',{});
  assert.equal(first.url,'about:blank');assert.equal(first.title,'');
  const company=context.pages().find(page=>page!==landing);
  assert.ok(company);
  await company.setContent('<title>Company work</title><p>resume me</p>');
  const next=await provider.action('session','browser.read',{});
  assert.equal(next.title,'Company work');assert.equal(next.text,'resume me');
  assert.match((await provider.action('session','browser.frame',{})).dataUrl,/^data:image\/jpeg;base64,/);
  await assert.rejects(provider.action('session','browser.navigate',{url:'data:text/html,test'}),/HTTP or HTTPS/);
  assert.equal(context.pages().length,2);assert.equal(await landing.title(),'private provider landing page');
});
