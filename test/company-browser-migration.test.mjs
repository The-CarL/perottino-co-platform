import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {brokerDocumentReader} from '../src/agentcore-browser.mjs';
import {createManagedBrowser} from '../src/company-browser.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';

function historicalStore(t) {
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  return records;
}

test('document reads fence each new start and keep historical ceilings and receipts intact', async t=>{
  const records=historicalStore(t);
  const pk='browser:monthly-allowance', sk=new Date().toISOString().slice(0,7);
  const oldToken=createHash('sha256').update(JSON.stringify(['ceo','document','from-old-release'])).digest('hex');
  await records.transact([
    {pk,sk,expect:null,value:{reservedSeconds:12000}},
    {pk:'browser:start-permits',sk:oldToken,expect:null,value:{kind:'document',seconds:90,months:[sk],deadline:0}},
  ]);
  const server=createServer((_req,res)=>res.writeHead(200,{'content-type':'text/html'}).end('<p>sample</p>'));
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:'+server.address().port;
  const starts=[];
  const control=async()=>({
    async start(signal,opts){signal.throwIfAborted();starts.push(opts.clientToken);assert.equal(opts.timeoutSeconds,90);return 'session';},
    async connect(){return {close:async()=>{}};},async stop(){},close(){},
  });
  const read=(requestId,store=records)=>brokerDocumentReader({records:store,actor:'ceo',input:{requestId,url:origin},
    fixtureOrigin:origin,control,read:async()=>({title:'Sample',text:'hello'})});
  await assert.rejects(read('from-old-release'),{status:409,code:'BROWSER_START_REPLAY'});
  assert.equal((await read('first')).text,'hello');
  await assert.rejects(read('first'),{status:409,code:'BROWSER_START_REPLAY'});
  assert.equal((await read('second')).text,'hello');
  const revoked={transact:async()=>{throw Object.assign(Error('Fenced'),{status:403,code:'FOUNDATION_GUARD_DENIED'});}};
  await assert.rejects(read('fenced',revoked),{status:403});
  assert.equal(new Set(starts).size,2);
  assert.equal((await records.get(pk,sk)).version,1);
  assert.equal((await records.get('browser:start-permits',oldToken)).version,1);
});

test('interactive starts can recover a lost provider reply without creating another session or reading a monthly balance',async t=>{
  const records=historicalStore(t), starts=[];
  let time=Date.parse('2026-11-01T12:00:00Z');
  await records.transact([{pk:'browser:monthly-allowance',sk:'2026-11',expect:null,value:{reservedSeconds:1_000_000}}]);
  const provider={async start(session){starts.push(session.id);if(starts.length===1)throw Error('uncertain outcome');return session.id;}};
  const service=()=>createManagedBrowser({records,employee:async id=>({id}),provider,now:()=>time});
  const start=()=>service().execute('ceo','browser.start',{requestId:'lost'});
  await assert.rejects(start(),/uncertain outcome/);
  time+=5000;
  const {session}=await start();
  assert.equal(session.expiresAt-time,895_000);
  assert.deepEqual(starts,[session.id,session.id]);
  assert.equal((await start()).session.status,'active');
  assert.equal(starts.length,2);
  assert.equal((await records.get('browser:monthly-allowance','2026-11')).version,1);
});
