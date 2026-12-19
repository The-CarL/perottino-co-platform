import test from 'node:test';
import assert from 'node:assert/strict';
import {dynamoRecordWrites,makeSqliteRecords} from '../src/foundation-records.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {runCompanyPulse} from '../src/company-worker.mjs';
import {companySdkDecision} from '../src/company-decisions.mjs';
import {useCapability} from '../src/company-capabilities.mjs';
import {filePartBytes} from '../src/file-limits.mjs';

const pass={op:'pass',input:{}};
const send={op:'dm.send',input:{peerId:'eng',text:'Begin the release.'}};
function fixture(t) {
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const people=[
    {id:'ceo',handle:'mara',name:'Mara',role:'CEO',desiredState:'active'},
    {id:'eng',handle:'kai',name:'Kai',role:'Engineer',desiredState:'active',managerId:'ceo'},
  ];
  const objects=new Map();
  const service=createCompanyService({records,store:{employee:id=>people.find(p=>p.id===id),listEmployees:()=>people},
    adapters:{blobs:{put:(key,bytes)=>objects.set(key,bytes),get:key=>objects.get(key)}}});
  const owner=(op,input={})=>service.execute('owner',op,input);
  const execute=(op,input={})=>service.execute('ceo',op,input);
  const pulse=(decide,options={})=>runCompanyPulse({actor:{id:'ceo'},mode:'local',execute,decide,...options});
  const publish=(instructions,scope='company',target)=>owner('settings.update',{scope,target,settings:{instructions},requestId:crypto.randomUUID()});
  const writeSoul=text=>owner('files.write',{path:'agents/mara/SOUL.md',text,requestId:crypto.randomUUID()});
  async function brief() {
    const {conversation}=await owner('conversations.dm',{peerId:'ceo'});
    const {message}=await owner('messages.post',{conversationId:conversation.id,text:'Prepare a release.',requestId:'brief'});
    return {conversationId:conversation.id,messageId:message.id};
  }
  return {records,execute,owner,pulse,publish,writeSoul,brief};
}

// Insert a competing commit after the broker's reads, immediately before
// SQLite starts the transaction. Verify DynamoDB emits equivalent conditions.
function beforeStage(records,match,update) {
  const commit=records.transact;
  let fired=false;
  records.transact=async rows=>{
    if (!fired && rows.some(row=>row.pk==='JOURNAL#ceo' && match(row))) {
      fired=true;
      const guards=rows.filter(row=>row.checkOnly);
      assert.ok(dynamoRecordWrites('company',guards).every(item=>item.ConditionCheck));
      await update(guards);
    }
    return commit(rows);
  };
  return ()=>assert.ok(fired,'Expected the competing transaction to run.');
}

for (const scope of ['company','role','employee','SOUL']) {
  test('updating '+scope+' guidance at journal commit invalidates the decision and reopens the original delivery',async t=>{
    const {records,pulse,execute,owner,publish,writeSoul,brief}=fixture(t);
    const {messageId}=await brief();
    await publish('Prepare for release.');
    const changed='Wait for sign-off.';
    const verify=beforeStage(records,row=>row.value?.entry.steps[0]?.decision.op==='dm.send',async checks=>{
      const settings=checks.filter(c=>c.pk==='settings');
      assert.deepEqual(Object.fromEntries(settings.map(c=>[c.sk,c.expect])),{company:1,'role#ceo':null,'employee#ceo':null});
      assert.ok(checks.some(c=>c.pk==='file-index' && c.sk==='agents/mara/SOUL.md' && c.expect===1));
      for (const pk of ['agenda#ceo','INBOX#ceo']) assert.ok(checks.some(c=>c.pk===pk));
      if (scope==='SOUL') await writeSoul(changed);
      else await publish(changed,scope,{role:'CEO',employee:'ceo'}[scope]);
    });
    let turnId,original;
    assert.equal(await pulse(async(ctx,signal,{onNativeActivity})=>{
      turnId=ctx.turnId;
      original={ownerVersion:ctx.runtime.ownerVersion,soulVersion:ctx.soul.version};
      await onNativeActivity({kind:'native.shell',itemId:'a'.repeat(64),status:'succeeded',action:'tests.run'});
      return send;
    },{nativeWorkspace:true}),'idle');
    verify();
    assert.deepEqual((await execute('journal.get',{id:turnId})).entry.steps,[]);
    const {events}=await owner('activity.timeline',{turnId});
    assert.deepEqual(events.find(e=>e.kind==='native.shell').guidance,original);
    assert.ok(!events.some(e=>e.kind==='tool.executed'));
    assert.equal(await pulse(ctx=>{
      assert.equal(ctx.turnId,turnId);
      assert.equal(ctx.message.id,messageId);
      assert.equal(ctx.resuming,true);
      assert.equal(scope==='SOUL' ? ctx.soul.text : ctx.runtime.instructions.at(-1).text,changed);
      return pass;
    },{workerId:'replacement'}),'worked');
    const {conversation}=await execute('conversations.dm',{peerId:'eng'});
    assert.deepEqual((await execute('messages.list',{conversationId:conversation.id})).messages,[]);
  });
}

test('a missing configured SOUL is guarded against creation and null cannot skip an existing SOUL',async t=>{
  const {records,execute,writeSoul}=fixture(t);
  const {ownerVersion}=await execute('settings.effective');
  const turn={id:'f'.repeat(64),expectedRevision:0,source:{channel:'timer'}};
  await execute('journal.get',turn);
  const stage={...turn,index:0,decision:send};
  await assert.rejects(execute('journal.stage',stage),{status:400});
  const verify=beforeStage(records,()=>true,async checks=>{
    assert.ok(checks.some(c=>c.pk==='file-index' && c.expect===null));
    await writeSoul('Wait.');
  });
  const guidance={ownerVersion,soulVersion:null};
  assert.deepEqual(await execute('journal.stage',{...stage,guidance}),{stale:true});
  verify();
  assert.deepEqual(await execute('journal.guidance',{...turn,guidance}),{stale:true});
  assert.deepEqual((await execute('journal.get',{id:turn.id})).entry.steps,[]);
});

test('the decision checks storage versions even when they differ from public revisions',async t=>{
  const {records,execute,publish,pulse}=fixture(t);
  await publish('Review the release.');
  const {file}=await execute('soul.get');
  for (const [pk,sk] of [['settings','company'],['file-index',file.path]]) {
    const {pk:partition,sk:key,version,...value}=await records.get(pk,sk);
    assert.equal(value.revision,1);
    assert.ok(await records.transact([{pk:partition,sk:key,expect:version,value}]));
  }
  const verify=beforeStage(records,()=>true,async checks=>{
    assert.ok(checks.some(c=>c.pk==='settings' && c.sk==='company' && c.expect===2));
    assert.ok(checks.some(c=>c.pk==='file-index' && c.expect===2));
  });
  assert.equal(await pulse(ctx=>{assert.equal(ctx.soul.version,1);return pass;}),'worked');
  verify();
});

test('a pending replay checks its original guidance at commit and leaves an uncertain effect for reconciliation',async t=>{
  const {records,pulse,execute,publish,brief}=fixture(t);
  await brief();
  let writes=0;
  const command=async(op,input)=>{
    if (op==='messages.post') {
      ++writes;
      await execute(op,input);
      throw Error('Lost response');
    }
    return execute(op,input);
  };
  await assert.rejects(pulse(()=>send,{execute:command}),/Lost response/);
  const verify=beforeStage(records,row=>row.checkOnly,async checks=>{
    for (const pk of ['agenda#ceo','INBOX#ceo','settings','file-index']) assert.ok(checks.some(c=>c.pk===pk));
    await publish('Hold the release.','role','CEO');
  });
  assert.equal(await pulse(()=>assert.fail('No new decision for a pending write.'),{
    execute:command,now:()=>Date.now()+60_000,workerId:'replacement',
  }),'deferred');
  verify();
  assert.equal(writes,1);
});

test('a concurrent confirmation wins over a pending replay even if the owner updates guidance',async t=>{
  const {records,execute,publish}=fixture(t);
  const {ownerVersion}=await execute('settings.effective');
  const {file}=await execute('soul.get');
  const turn={id:'7'.repeat(64),expectedRevision:0,source:{channel:'timer'}};
  const stage={...turn,index:0,guidance:{ownerVersion,soulVersion:file.version},decision:send};
  await execute('journal.get',turn);
  await execute('journal.stage',stage);
  const result={messageId:'m-'+'c'.repeat(40)};
  const verify=beforeStage(records,row=>row.checkOnly,async()=>{
    await execute('journal.confirm',{id:turn.id,index:0,result});
    await publish('Hold.');
  });
  const {entry}=await execute('journal.stage',stage);
  verify();
  assert.deepEqual(entry.steps[0].result,result);
});

test('a released delivery prevents the pending decision from being authorized again',async t=>{
  const {records,execute,brief}=fixture(t);
  const source=await brief();
  const {agenda,inbox,runtimeSettings}=await execute('worker.pulse',{workerId:'initial'});
  const {file}=await execute('soul.get');
  const turn={id:'8'.repeat(64),expectedRevision:agenda.revision,
    source:{channel:'chat',...source,token:inbox.delivery.token}};
  const stage={...turn,index:0,guidance:{ownerVersion:runtimeSettings.ownerVersion,soulVersion:file.version},decision:send};
  await execute('journal.get',turn);
  await execute('journal.stage',stage);
  const verify=beforeStage(records,row=>row.checkOnly,()=>execute('deliveries.release',turn.source));
  await assert.rejects(execute('journal.stage',stage),{status:409});
  verify();
  const {entry}=await execute('journal.get',{id:turn.id});
  assert.equal(entry.steps.length,1);
  assert.equal(entry.steps[0].result,undefined);
});

test('a stale second decision retains the first receipt across replacement without another dispatch',async t=>{
  const {records,owner,pulse,execute,writeSoul,brief}=fixture(t);
  await brief();
  let turnId,writes=0;
  const command=(op,input)=>{
    if (op==='messages.post') ++writes;
    return execute(op,input);
  };
  const verify=beforeStage(records,row=>row.value?.entry.count===2 && row.value.entry.steps.length===1,()=>writeSoul('Stop the release.'));
  assert.equal(await pulse(ctx=>{turnId=ctx.turnId;return send;},{execute:command}),'idle');
  verify();
  const {entry}=await execute('journal.get',{id:turnId});
  assert.equal(entry.steps.length,1);
  const [completed]=entry.steps;
  assert.ok(completed.result.messageId);
  assert.equal(await pulse(ctx=>{
    assert.equal(ctx.turnId,turnId);
    assert.deepEqual(ctx.steps[0].result,completed.result);
    assert.equal(ctx.soul.text,'Stop the release.');
    return pass;
  },{execute:command,workerId:'replacement'}),'worked');
  const saved=await execute('journal.stage',{id:turnId,index:0,decision:send,guidance:completed.guidance});
  assert.deepEqual(saved.entry.steps[0],completed);
  assert.equal(saved.entry.steps[1].guidance.soulVersion,2);
  const {events}=await owner('activity.timeline',{turnId,kind:'tool.executed'});
  assert.deepEqual(events.filter(e=>e.action==='dm.send').map(e=>e.guidance),[completed.guidance,completed.guidance]);
  assert.equal(writes,1);
});

test('the full accepted SOUL reaches the trusted SDK prompt and long tool results continue on the same revision',async t=>{
  const {pulse,execute,writeSoul}=fixture(t);
  const text='🟢'.repeat((filePartBytes-64)/4)+'Check the final rule before you publish.'.padStart(64);
  assert.equal(Buffer.byteLength(text),filePartBytes);
  await writeSoul(text);
  let observed;
  class Capture {
    startThread() {
      return {run:async prompt=>{
        observed=JSON.parse(prompt.slice(prompt.indexOf('\n\n')+2)).soul;
        return {finalResponse:JSON.stringify({decision:pass})};
      }};
    }
  }
  assert.equal(await pulse((ctx,signal,options)=>companySdkDecision(ctx,signal,{...options,CodexImplementation:Capture}),{mode:'bedrock'}),'worked');
  assert.deepEqual(observed,{version:1,text});
  let page=await useCapability('soul.get',{},{execute});
  assert.equal(page.file.authorId,'owner');
  assert.ok(page.next);
  await writeSoul('Replacement instructions.');
  let rebuilt=page.file.text;
  while (page.next) {
    assert.equal(page.next.version,1);
    assert.equal(page.next.offset,Buffer.byteLength(rebuilt));
    page=await useCapability('files.read',page.next,{execute});
    rebuilt+=page.file.text;
  }
  assert.equal(rebuilt,text);
});

test('a stale configuration acknowledgment refreshes the current delivery before inference',async t=>{
  const {pulse,execute,publish,brief}=fixture(t);
  const {messageId}=await brief();
  let attempts=0;
  const command=async(op,input)=>{
    if (op==='settings.applied' && ++attempts===1) await publish('Verify the release.');
    return execute(op,input);
  };
  await pulse(ctx=>{
    assert.equal(ctx.message.id,messageId);
    assert.equal(ctx.runtime.instructions[0].text,'Verify the release.');
    assert.equal(ctx.runtime.desiredVersion,ctx.runtime.appliedVersion);
    return pass;
  },{execute:command});
  assert.equal(attempts,2);
  const applied=await execute('settings.effective');
  assert.equal(applied.appliedVersion,applied.desiredVersion);
});

test('repeated settings changes release the lease instead of using an unacknowledged revision',async t=>{
  const {pulse,execute,publish,brief}=fixture(t);
  const {messageId}=await brief();
  let attempts=0;
  const command=async(op,input)=>{
    if (op==='settings.applied') await publish('Update '+(++attempts));
    return execute(op,input);
  };
  assert.equal(await pulse(()=>assert.fail('Stale inference'),{execute:command}),'idle');
  assert.equal(attempts,3);
  assert.equal(await pulse(ctx=>{
    assert.equal(ctx.message.id,messageId);
    assert.equal(ctx.runtime.instructions[0].text,'Update 3');
    return pass;
  }),'worked');
});

for (const source of ['role','SOUL']) {
  test('changing '+source+' while the model is deciding reopens the same input without staging its stale action',async t=>{
    const {pulse,execute,brief,publish,writeSoul}=fixture(t);
    const {messageId}=await brief();
    let turnId;
    const changed='Wait for sign-off.';
    assert.equal(await pulse(async ctx=>{
      turnId=ctx.turnId;
      if (source==='role') await publish(changed,'role','CEO');
      else await writeSoul(changed);
      return send;
    }),'idle');
    assert.deepEqual((await execute('journal.get',{id:turnId})).entry.steps,[]);
    assert.equal(await pulse(ctx=>{
      assert.equal(ctx.turnId,turnId);
      assert.equal(ctx.resuming,true);
      assert.equal(ctx.message.id,messageId);
      assert.equal(source==='role' ? ctx.runtime.instructions[0].text : ctx.soul.text,changed);
      return pass;
    }),'worked');
  });
}

for (const committed of [false,true]) {
  test('changed guidance preserves the uncertain DM for reconciliation when the original write '+(committed?'committed':'failed'),async t=>{
    const {pulse,execute,owner,publish,brief,writeSoul}=fixture(t);
    const source=await brief();
    let writes=0,turnId;
    const command=async(op,input)=>{
      if (op!=='messages.post') return execute(op,input);
      writes++;
      if (committed) await execute(op,input);
      throw Error('Lost contact');
    };
    await assert.rejects(pulse(ctx=>{turnId=ctx.turnId;return send;},{execute:command}),/Lost contact/);
    if (committed) await writeSoul('Stop the release.');
    else await publish('Stop the release.','employee','ceo');
    assert.equal(await pulse(()=>assert.fail('Outcome requires reconciliation'),{
      execute:command,now:()=>Date.now()+60_000,workerId:'replacement',
    }),'deferred');
    assert.equal(writes,1);
    const {conversation}=await execute('conversations.dm',{peerId:'eng'});
    assert.equal((await execute('messages.list',{conversationId:conversation.id})).messages.length,Number(committed));
    const [delivery]=(await owner('messages.status',source)).deliveries;
    assert.equal(delivery.status,'deferred');
    assert.equal(delivery.reasonCode,'guidance_changed');
    const [record]=(await execute('agenda.history')).entries;
    assert.deepEqual(record.deferral,{turnId,reasonCode:'guidance_changed'});
    assert.match(record.reason,/outcome of dm.send.*unknown/);
    const {steps}=await useCapability('journal.inspect',{turnId},{execute});
    assert.equal(steps[0].status,'unknown');
  });
}

test('the broker checks guidance again when a replacement is about to replay a pending step',async t=>{
  const {pulse,execute,publish}=fixture(t);
  await assert.rejects(pulse(()=>send,{execute:async(op,input)=>{
    if (op==='messages.post') throw Error('Lost contact');
    return execute(op,input);
  }}),/Lost contact/);
  let changed=false;
  const command=async(op,input)=>{
    if (op==='messages.post') assert.fail('Retried after the owner intervened.');
    if (op==='journal.get') {
      await publish('Stand by.');
      changed=true;
    }
    return execute(op,input);
  };
  assert.equal(await pulse(()=>assert.fail('No new decision on the uncertain step.'),{
    execute:command,now:()=>Date.now()+60_000,workerId:'replacement',
  }),'deferred');
  assert.equal(changed,true);
});

for (const source of ['network','SOUL']) {
  test('recheck '+source+' before starting a second SDK decision and resume with the same receipts',async t=>{
    const {pulse,owner,execute,writeSoul,brief}=fixture(t);
    const {messageId}=await brief();
    let turnId,calls=0;
    const command=async(op,input)=>{
      const result=await execute(op,input);
      if(op==='journal.confirm') {
        if (source==='network') await owner('settings.update',{requestId:'offline',settings:{networkAccess:false}});
        else await writeSoul('Consult the launch checklist.');
      }
      return result;
    };
    assert.equal(await pulse(ctx=>{
      assert.equal(++calls,1);
      assert.ok(ctx.nativeWorkspace);
      turnId=ctx.turnId;
      return {op:'directory.team',input:{}};
    },{execute:command,nativeWorkspace:true}),'idle');
    assert.equal(await pulse(ctx=>{
      assert.equal(ctx.message.id,messageId);
      assert.equal(ctx.turnId,turnId);
      assert.equal(ctx.resuming,true);
      assert.equal(ctx.steps[0].op,'directory.team');
      if (source==='network') {
        assert.equal(ctx.nativeWorkspace,undefined);
        assert.ok(!ctx.allowed.includes('browse'));
      } else assert.equal(ctx.soul.text,'Consult the launch checklist.');
      return pass;
    },{nativeWorkspace:true}),'worked');
  });
}

for(const operation of ['settings.applied','journal.get']) {
  test('failed '+operation+' setup releases its delivery even on a lost response',async t=>{
    const {pulse,execute,brief}=fixture(t);
    const {messageId}=await brief();
    await assert.rejects(pulse(()=>assert.fail('No SDK call during failed setup'),{execute:async(op,input)=>{
      const response=await execute(op,input);
      if (op===operation) throw Error('Lost setup response');
      return response;
    }}),/Lost setup response/);
    assert.equal(await pulse(ctx=>{
      assert.equal(ctx.message.id,messageId);
      return pass;
    },{workerId:'replacement'}),'worked');
  });
}

test('a lost response after committing a reply leaves exactly one successful receipt',async t=>{
  const {pulse,execute,owner,brief}=fixture(t);
  const source=await brief();
  let turnId;
  assert.equal(await pulse(ctx=>{
    turnId=ctx.turnId;
    return {op:'reply',input:{text:'Release review complete.'}};
  },{execute:async(op,input)=>{
    assert.notEqual(op,'journal.confirm');
    const result=await execute(op,input);
    if (op==='agenda.save') throw Error('Lost final receipt');
    return result;
  }}),'worked');
  const {entry}=await execute('journal.get',{id:turnId});
  assert.equal(entry.failures,0);
  assert.equal(entry.steps[0].result.finished,true);
  const {messages}=await owner('messages.list',{conversationId:source.conversationId});
  assert.equal(messages.filter(m=>m.text==='Release review complete.').length,1);
  assert.equal((await owner('messages.status',source)).deliveries[0].status,'done');
  const {events}=await owner('activity.timeline',{turnId});
  assert.equal(events.filter(e=>e.kind==='tool.executed' && e.status==='succeeded' && e.action==='reply').length,1);
  assert.equal(await pulse(()=>assert.fail('No duplicate turn')),'idle');
});
