import assert from 'node:assert/strict';
import test from 'node:test';
import {setImmediate as flush} from 'node:timers/promises';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {createCompanyMail} from '../src/company-mail.mjs';
import {createLocalMailTransport} from '../src/company-mail-outbox.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {runCompanyPulse} from '../src/company-worker.mjs';

// Only the SDK and the cadence clock are scripted. Messages, receipts, delivery
// leases, reminders and recovery use the same domain services as the resident.
async function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,1,1)});
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const actor={id:'ceo',handle:'river',name:'River',role:'Lead',desiredState:'active',canHire:true};
  const store={employee:id=>id===actor.id?actor:null,listEmployees:()=>[actor]};
  const bytes=new Map();
  const company=createCompanyService({records,store,adapters:{
    blobs:{put:(k,v)=>bytes.set(k,v),get:k=>bytes.get(k)},
    mailTransport:r=>createLocalMailTransport({records:r}),
  }});
  await createCompanyMail({records,store}).receive({employeeId:actor.id,from:'owner@test.invalid',
    to:'river@company.invalid',subject:'New report',text:'Write and verify a report.',providerId:'synthetic',trustedOwner:true});
  const run=(op,args)=>company.execute(actor.id,op,args);
  const agenda=async()=> (await run('agenda.get',{})).agenda;
  const sent=async()=> (await records.list('mail-capture')).items.length;
  const advance=ms=>t.mock.timers.tick(ms);
  const pulse=(session,overrides={})=>{
    const waits=new Map();
    function maintenanceWait(ms,signal) {
      return new Promise(resolve=>{
        waits.set(ms,resolve);
        signal.addEventListener('abort',resolve,{once:true});
      });
    }
    return runCompanyPulse({actor,execute:run,signal:t.signal,mode:'bedrock',maintenanceWait,nativeWorkspace:true,
      workspace:{path:'/tmp/ceo',bindCompanyTools(){return async()=>{};}},
      employeeSession:{async run(ctx,signal,_,{tool,input}) {
        const tick=async ms=>{
          assert.ok(waits.has(ms));
          waits.get(ms)();
          await flush();
          signal.throwIfAborted();
        };
        return session({tool,tick,input:JSON.parse(input),signal});
      }},...overrides});
  };
  return {run,pulse,sent,agenda,advance};
}

const progress={text:'Draft is ready. Verification is still running.'};
const handoff={focus:'Report',goals:['Publish the report'],tasks:['Verify totals'],state:'working',
  nextAction:'Verify totals',decision:'Drafted report',reason:'Verification remains'};
const complete={focus:'Complete',goals:[],tasks:[],state:'standby',evidence:['Verified totals'],
  decision:'Report complete',reason:'All totals verified'};

test('a progress email leaves the live SDK turn and its delivery open until parent completion',async t=>{
  const {pulse,sent,agenda,advance}=await fixture(t);
  let live;
  const outcome=await pulse(async({tool,tick})=>{
    const result=await tool('reply',progress);
    assert.equal(await sent(),1);
    await tick(30000); // guidance revision check
    await tick(60000); // renewal of the same inbound delivery
    assert.ok(result.messageId && !result.finished);
    assert.ok((await tool('agenda.history')).entries);
    const pending=await tool('agenda.save',{...handoff,nextWakeAt:Date.now()+60000});
    assert.ok(pending.pending);
    live=await agenda();
    await tick(30000);
    await tick(60000);
  });
  assert.equal(outcome,'worked');
  assert.equal(live.revision,0);
  assert.equal((await agenda()).state,'working');
  assert.equal(await pulse(()=>assert.fail('early reminder')),'idle');
  advance(61000);
  assert.equal(await pulse(async({tool,input})=>{
    assert.equal(input.agenda.nextAction,'Verify totals');
    assert.equal(input.timer,'personal');
    await tool('agenda.save',complete);
  }),'worked');
  assert.equal(await pulse(()=>assert.fail('no perpetual turn')),'idle');
  assert.equal(await sent(),1);
});

for (const close of ['pass','remind','agenda.save','ask.manager']) {
  test('an SDK failure after preparing '+close+' retries without repeating mail or committing a stale outcome',async t=>{
    const {pulse,sent,agenda,advance}=await fixture(t);
    await assert.rejects(pulse(async({tool})=>{
      await tool('reply',progress);
      await tool(close,close==='pass'?{}:close==='remind'?{nextWakeAt:Date.now()+1_000}:close==='ask.manager'?{question:'Release?'}:complete);
      throw new Error('SDK stream interrupted');
    }),/SDK stream interrupted/);
    assert.equal((await agenda()).revision,0);
    assert.equal(await sent(),1);
    assert.equal(await pulse(()=>assert.fail('honor backoff')),'idle');
    advance(61000);
    assert.equal(await pulse(async({tool,input})=>{
      assert.equal(input.message.text,'Write and verify a report.');
      assert.ok(input.recovery);
      assert.ok(input.confirmed.some(c=>c.op==='mail.reply' && c.messageId));
      assert.ok((await tool('reply',progress)).messageId);
      assert.equal(await sent(),1);
      await tool('agenda.save',complete);
    },{workerId:'replacement'}),'worked');
    assert.equal(await sent(),1);
    assert.equal((await agenda()).revision,1);
    assert.equal(await pulse(()=>assert.fail('already finished')),'idle');
  });
}

test('successful replies survive three interrupted SDK streams without a false delivery receipt',async t=>{
  const {pulse,sent,run,advance}=await fixture(t);
  const incomplete=async({tool})=>{await tool('reply',progress);throw new Error('Stream interrupted');};
  for(let i=0;i<2;i++) {
    await assert.rejects(pulse(incomplete),/Stream interrupted/);
    advance(61000);
  }
  assert.equal(await pulse(incomplete),'deferred');
  assert.equal(await sent(),1);
  assert.equal((await run('agenda.history',{})).entries[0].deferral.reasonCode,'retry_limit');
  advance(86400000);
  assert.equal(await pulse(()=>assert.fail('recovery must be bounded')),'idle');
});

test('a native reply staged before an upgrade cannot close the delivery on recovery',async t=>{
  const {pulse,sent,run,advance,agenda}=await fixture(t);
  const execute=async(op,input)=>{
    if (op==='journal.stage' && input.decision.op==='mail.reply') {
      await run(op,{...input,decision:{...input.decision,op:'reply',input:progress}});
      throw Error('Previous worker stopped after staging a native reply');
    }
    return run(op,input);
  };
  await assert.rejects(pulse(({tool})=>tool('reply',progress),{execute}),/Previous worker stopped/);
  assert.equal(await sent(),0);
  advance(61000);
  let resumed=false;
  assert.equal(await pulse(async({tool,input})=>{
    resumed=true;
    assert.ok(input.recovery);
    await tool('reply',progress);
    await tool('agenda.save',complete);
  }),'worked');
  assert.equal(resumed,true);
  assert.equal((await agenda()).focus,'Complete');
  assert.equal(await sent(),1);
});

test('a reminder that becomes due while the parent exits still resumes once',async t=>{
  const {pulse,advance,agenda}=await fixture(t);
  assert.equal(await pulse(async({tool})=>{
    assert.ok((await tool('agenda.save',{...handoff,nextWakeAt:Date.now()+1000})).pending);
    advance(2000);
  }),'worked');
  assert.equal((await agenda()).nextWakeAt,Date.now()+1000);
  advance(1000);
  assert.equal(await pulse(({tool})=>tool('agenda.save',complete)),'worked');
  assert.equal(await pulse(()=>assert.fail('duplicate reminder')),'idle');
});
