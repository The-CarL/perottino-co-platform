import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {createManagedBrowser} from '../src/company-browser.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {agentCoreInteractiveBrowser} from '../src/interactive-browser.mjs';

async function setup(t,action) {
  let time=Date.now();
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const provider={start:async s=>s.id,stop:async()=>{},validate:async()=>{},action};
  const restart=()=>{
    const browser=createManagedBrowser({records,employee:async id=>({id}),provider,now:()=>time});
    return (op,input={},actor='eng')=>browser.execute(actor,'browser.'+op,input);
  };
  const run=restart(),{session}=await run('start',{requestId:'open'});
  const sessionId=session.id;
  const click={sessionId,requestId:'submit',kind:'click',x:4,y:3};
  const verify={sessionId,requestId:'confirm',actionId:'submit',outcome:'succeeded',evidence:'Order history shows receipt 347'};
  const unknown={status:409,code:'BROWSER_ACTION_UNCERTAIN',sessionId,actionId:'submit',outcome:'unknown'};
  return {records,provider,restart,run,sessionId,click,verify,unknown,advance:ms=>{time+=ms;}};
}

test('lost click replies hold the employee across restarts and new sessions while allowing observation and verification',async t=>{
  let submissions=0;
  const {records,restart,run,sessionId,click,verify,unknown,advance}=await setup(t,async(id,op)=>{
    if(op==='browser.read')return {text:'Order received'};
    if(op==='browser.frame')return {dataUrl:'private-pixels'};
    submissions++;
    throw Object.assign(Error('private-provider-details'),{status:400});
  });
  await assert.rejects(run('input',click),unknown);
  const call=restart();
  const [hold]=(await call('list')).holds;
  assert.equal(hold.actionId,click.requestId);
  assert.equal(hold.sessionId,sessionId);
  assert.deepEqual((await call('list',{},'owner')).holds,[hold]);
  assert.equal((await call('list',{},'peer')).holds,undefined);
  assert.equal((await call('read',{sessionId})).text,'Order received');
  assert.equal((await call('frame',{sessionId},'owner')).dataUrl,'private-pixels');
  await assert.rejects(call('input',click),unknown);
  await assert.rejects(call('input',{...click,requestId:'retry'}),unknown);
  await assert.rejects(call('navigate',{sessionId,requestId:'reload',url:'https://example.org'}),unknown);
  await assert.rejects(call('download',{sessionId,requestId:'get',url:'https://example.org'}),unknown);
  await call('takeover',{sessionId,requestId:'control'},'owner');
  await assert.rejects(call('input',{...click,requestId:'owner-click'},'owner'),unknown);
  advance(901_000);
  await assert.rejects(call('start',{requestId:'reload',url:'https://example.org'}),unknown);
  const {session:fresh}=await call('start',{requestId:'fresh'});
  await assert.rejects(call('input',{...click,sessionId:fresh.id,requestId:'replacement'}),unknown);
  await assert.rejects(call('resolve',verify,'peer'),{status:404});
  await assert.rejects(call('resolve',{...verify,sessionId:fresh.id}),{status:409});
  await assert.rejects(call('resolve',{...verify,actionId:'wrong'}),{status:409});
  for(const invalid of [{evidence:' '},{evidence:'x'.repeat(1001)},{outcome:'unknown'}])
    await assert.rejects(call('resolve',{...verify,...invalid}),{status:400});
  const result=await call('resolve',verify);
  assert.equal(result.outcome,'succeeded');
  assert.deepEqual(await call('resolve',verify),result);
  await assert.rejects(call('resolve',{...verify,outcome:'rejected'}),{status:409});
  assert.equal((await call('input',click)).outcome,'succeeded');
  assert.equal((await call('list')).holds,undefined);
  assert.equal(submissions,1);
  const receipt=await records.get('browser-actions#'+sessionId,click.requestId);
  assert.equal(receipt.evidence,verify.evidence);
  assert.equal(receipt.resolvedBy,'eng');
  const events=(await records.list('company-events')).items.filter(e=>e.browserActionId===click.requestId);
  assert.deepEqual(events.map(e=>e.status).sort(),['succeeded','unknown']);
  assert.doesNotMatch(JSON.stringify(events),/receipt 347|private-/);
});

test('only positive evidence of non-execution releases an owner submission for a retry',async t=>{
  let attempts=0;
  const {run,click,verify,unknown,sessionId}=await setup(t,async()=>{
    if(++attempts===1)throw new DOMException('Timed out','TimeoutError');
    return {ok:true};
  });
  await run('takeover',{requestId:'control',sessionId},'owner');
  await assert.rejects(run('input',click,'owner'),unknown);
  const rejected={...verify,outcome:'rejected',evidence:'Provider confirms order cancelled before processing'};
  await assert.rejects(run('resolve',rejected),{status:403});
  assert.equal((await run('resolve',rejected,'owner')).outcome,'rejected');
  await assert.rejects(run('input',click,'owner'),{code:'BROWSER_ACTION_REJECTED'});
  const retry={...click,requestId:'retry'};
  assert.equal((await run('input',retry,'owner')).outcome,'succeeded');
  assert.equal((await run('input',retry,'owner')).outcome,'succeeded');
  assert.equal(attempts,2);
});

test('an AgentCore connection failure is a definite rejection and allows a new attempt',async t=>{
  const managed=agentCoreInteractiveBrowser({control:async()=>({
    connect:async()=>{throw Error('private handshake');},close(){},
  })});
  const {run,provider,click}=await setup(t,managed.action);
  const rejected={status:409,code:'BROWSER_ACTION_REJECTED',actionId:'submit',outcome:'rejected'};
  await assert.rejects(run('input',click),rejected);
  assert.equal((await run('list')).holds,undefined);
  provider.action=async()=>({ok:true});
  await assert.rejects(run('input',click),rejected);
  assert.equal((await run('input',{...click,requestId:'retry'})).outcome,'succeeded');
});

test('an AgentCore disconnect inside Playwright input stays uncertain after stopping the session',async t=>{
  let submissions=0;
  const page={url:()=>'about:blank',on(){},off(){},setViewportSize:async()=>{},
    mouse:{click:async()=>{submissions++;throw Error('Connection closed');}}};
  const context={pages:()=>[page],on(){},off(){},route:async()=>{},unroute:async()=>{}};
  const managed=agentCoreInteractiveBrowser({control:async()=>({
    connect:async()=>({contexts:()=>[context],close:async()=>{}}),close(){},
  })});
  const {run,click,unknown,sessionId}=await setup(t,managed.action);
  await assert.rejects(run('input',click),unknown);
  await run('stop',{sessionId,requestId:'close'});
  const {session}=await run('start',{requestId:'replace'});
  await assert.rejects(run('input',{...click,sessionId:session.id,requestId:'retry'}),unknown);
  assert.equal(submissions,1);
});

test('journal replay promotes an unresolved pre-upgrade receipt into an employee hold',async t=>{
  const {records,run,click,verify,unknown}=await setup(t,async()=>assert.fail('Unexpected dispatch'));
  const legacy=['browser.input','eng','click',null,null,null,click.x,click.y,false];
  const signature=createHash('sha256').update(JSON.stringify(legacy)).digest('hex');
  await records.transact([{pk:'browser-actions#'+click.sessionId,sk:click.requestId,expect:null,value:{signature,done:false}}]);
  await assert.rejects(run('input',click),unknown);
  await assert.rejects(run('input',{...click,requestId:'new'}),unknown);
  assert.equal((await run('resolve',verify)).outcome,'succeeded');
  assert.equal((await run('input',click)).outcome,'succeeded');
});

test('a crash after dispatch leaves a durable hold and a late provider reply cannot release a subsequent action',async t=>{
  const started=Promise.withResolvers(),reply=Promise.withResolvers();
  const {run,click,unknown,verify,advance,restart,provider}=await setup(t,async()=>{
    started.resolve();
    return reply.promise;
  });
  const pending=run('input',click);
  await started.promise;
  const call=restart();
  await assert.rejects(call('resolve',verify),unknown);
  advance(46_000);
  await assert.rejects(call('input',{...click,requestId:'retry'}),unknown);
  await call('resolve',verify);
  provider.action=async()=>{throw Error('disconnect');};
  await assert.rejects(call('input',{...click,requestId:'other',x:30}),{...unknown,actionId:'other'});
  reply.resolve({ok:true});
  assert.equal((await pending).outcome,'succeeded');
  assert.equal((await call('list')).holds[0].actionId,'other');
});

for(const committed of [true,false])test('lost final transaction response, committed='+committed,async t=>{
  const {run,records,click,unknown,restart,advance}=await setup(t,async()=>({ok:true}));
  const write=records.transact;
  records.transact=async changes=>{
    if(changes.some(c=>c.pk==='browser-holds'&&c.value===null)) {
      if(committed)await write(changes);
      throw Error('database interrupted');
    }
    return write(changes);
  };
  if(committed) {
    assert.equal((await run('input',click)).outcome,'succeeded');
    assert.equal((await run('list')).holds,undefined);
  } else {
    await assert.rejects(run('input',click),unknown);
    advance(60_000);
    await assert.rejects(restart()('input',{...click,requestId:'retry'}),unknown);
  }
});
