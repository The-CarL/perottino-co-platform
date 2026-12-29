import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SecretsManagerClient} from '@aws-sdk/client-secrets-manager';
import {hostedAdapters} from '../src/company-adapters.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {createPayments} from '../src/company-payments.mjs';
import {hostedPaymentSlots,localPaymentSlots} from '../src/payment-slots.mjs';
import {checkoutTemplateId,templateStage} from '../src/credential-templates.mjs';
import {capabilitiesFor} from '../src/company-capabilities.mjs';
import {checkCompanyDecision} from '../src/company-decisions.mjs';

test('invalid payment data is rejected before a worker decision reaches durable storage',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});t.after(()=>records.close());
  const {execute}=createCompanyService({records,store:{employee:id=>({id,role:'CFO',desiredState:'active'})}});
  const {ownerVersion}=await execute('cfo','settings.effective');
  const id='1'.repeat(64),guidance={ownerVersion,soulVersion:null};
  const turn={id,expectedRevision:0,source:{channel:'timer'}};
  await execute('cfo','journal.get',turn);
  const stage=decision=>execute('cfo','journal.stage',{...turn,index:0,guidance,decision});
  const reason='A card for a business subscription';
  const cases=[
    ['payment.request',{reason:'Synthetic security code: 123'}],
    ['payment.request',{reason:'4111 1111 1111 1111'}],
    ['payment.request',{reason:'a'.repeat(501)}],
    ['payment.request',{reason,projectId:'outside-payment-scope'}],
    ['payment.request',{reason,secretArn:'private-slot'}],
    ['payment.get',{paymentId:'invalid-reference'}],
    ['payment.list',{after:'invalid-cursor'}],
  ];
  for(const [op,input] of cases){
    assert.throws(()=>checkCompanyDecision({op,input}));
    await assert.rejects(stage({op,input}),{status:400});
  }
  assert.equal(await records.get('JOURNAL#cfo',id),null);
  const decision={op:'payment.request',input:{reason}};
  assert.deepEqual(checkCompanyDecision({op:decision.op,input:{reason,projectId:null}}),decision);
  const stored=await stage({...decision,ignored:'untrusted envelope data'});
  assert.deepEqual(stored.entry.steps,[{decision,agendaRevision:0,guidance}]);
});

test('employees request and track methods privately; owner decisions and local enrollment survive restart',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'employee-payments-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const records=makeSqliteRecords({filename:join(dir,'company.db')});t.after(()=>records.close());
  const known=new Map(['ceo','cfo','other'].map(id=>[id,{id,desiredState:'active'}]));
  const slots=localPaymentSlots(join(dir,'payment-enrollments'));
  const service=()=>createCompanyService({records,store:{employee:async id=>known.get(id)},adapters:{paymentSlots:slots}}).execute;
  let call=service();
  assert.deepEqual(await call('owner','payment.shared'),{method:{state:'local'}});
  const reason='Subscription for bookkeeping reports.';
  const {request}=await call('cfo','payment.request',{reason,requestId:'books'});
  const paymentId=request.id;
  assert.equal(request.projectId,null);assert.equal(request.status,'requested');
  assert.equal((await call('cfo','payment.request',{reason,requestId:'books'})).request.id,paymentId);
  await assert.rejects(call('cfo','payment.request',{reason:'Different need',requestId:'books'}),{status:409});
  await assert.rejects(call('other','payment.get',{paymentId}),{status:404});
  assert.deepEqual((await call('other','payment.list',{})).requests,[]);
  assert.equal((await call('owner','payment.list',{})).requests[0].reason,reason);
  for(const op of ['approve','decline','setup','revoke'])
    await assert.rejects(call('ceo','payment.'+op,{paymentId,requestId:'escalate'}),{status:403});
  await assert.rejects(call('owner','payment.setup',{paymentId}),{status:409});
  for (const input of [{reason,secretArn:'other'}, {reason:'4111 1111 1111 1111'}, {reason:'enter CVV: 123'}])
    await assert.rejects(call('cfo','payment.request',{requestId:'private',...input}),{status:400});
  await call('owner','payment.approve',{paymentId,requestId:'allow'});
  assert.equal((await call('cfo','payment.get',{paymentId})).enrollment.state,'unprovisioned');
  await call('owner','payment.setup',{paymentId});
  call=service();
  assert.deepEqual((await call('cfo','payment.get',{paymentId})).enrollment,{state:'simulated',reference:paymentId});
  await call('owner','payment.revoke',{paymentId,requestId:'stop'});
  assert.equal((await call('cfo','payment.get',{paymentId})).enrollment,undefined);
  assert.equal((await call('owner','payment.approve',{paymentId,requestId:'allow'})).request.status,'revoked');
  await assert.rejects(call('owner','payment.setup',{paymentId}),{status:409});
  const second=(await call('cfo','payment.request',{reason,requestId:'more'})).request.id;
  const outcomes=await Promise.allSettled(['approve','decline'].map(k=>call('owner','payment.'+k,{paymentId:second,requestId:k+'-second'})));
  assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,1);
  const events=(await records.list('company-events')).items;
  assert.equal(events.filter(e=>e.resourceId===paymentId && e.kind==='payment.requested').length,1);
  assert.ok(events.some(e=>e.kind==='payment.revoked'));
  assert.ok(events.every(e=>!('reason' in e) && !('enrollment' in e)));
  assert.ok(capabilitiesFor({kind:'task',agent:{id:'cfo'}}).includes('payment.request'));
  assert.ok(!capabilitiesFor({kind:'mail',trustedOwner:false,agent:{id:'cfo'}}).includes('payment.request'));
});

test('project requests use normal visibility checks and approval remains revocable if the provider is down',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});t.after(()=>records.close());
  const projectId='p-'+'9'.repeat(32);
  const projects={async execute(actor,op,input){
    assert.equal(op,'project.get'); assert.equal(input.projectId,projectId);
    if(actor!=='engineer') throw Object.assign(Error('Project not found.'),{status:404});
  }};
  const slots={describe:async()=>{throw Error('sensitive provider failure');}};
  const {execute}=createPayments({records,projects,slots});
  const args={reason:'Need domain registration.',projectId,requestId:'project'};
  await assert.rejects(execute('other','payment.request',args),{status:404});
  const {request:{id:paymentId}}=await execute('engineer','payment.request',args);
  await execute('owner','payment.approve',{paymentId,requestId:'approve'});
  assert.deepEqual((await execute('owner','payment.get',{paymentId})).enrollment,{state:'unavailable'});
  await execute('owner','payment.revoke',{paymentId,requestId:'revoke'});
});

test('hosted enrollment provisions an empty slot and reads only the expected tagged metadata',async()=>{
  const scope='example-dev', region='us-east-1', projectId='p-'+'1'.repeat(32), id='pm-'+'2'.repeat(32);
  const name='/factory/'+scope+'/payment-methods/'+projectId+'/'+id;
  const label='perottino-co-dev-payment-method';
  const tags=[{Key:'Name',Value:label+'-'+id},{Key:'factory:s',Value:scope},{Key:'perottino:assessment',Value:scope},{Key:'perottino:purpose',Value:'employee-payment-method'}];
  const calls=[];let exists=false,current=false,foreign=false;
  const client={async send(cmd){
    calls.push(cmd.constructor.name);
    if(cmd.constructor.name==='CreateSecretCommand'){
      assert.deepEqual(cmd.input,{Name:name,Description:'Owner-managed payment method for '+id,Tags:tags});
      if(exists)throw Object.assign(Error(),{name:'ResourceExistsException'});
      exists=true;return {};
    }
    assert.equal(cmd.constructor.name,'DescribeSecretCommand');assert.deepEqual(cmd.input,{SecretId:name});
    if(!exists)throw Object.assign(Error(),{name:'ResourceNotFoundException'});
    return {Name:name,Tags:foreign?[]:tags,VersionIdsToStages:current?{example:['AWSCURRENT']}:{}};
  }};
  const provider=hostedPaymentSlots({scope,region,label,client}),row={id,projectId};
  assert.equal((await provider.describe(row)).state,'unprovisioned');
  assert.equal((await provider.prepare(row)).state,'awaiting_value');
  current=true;const ready=await provider.prepare(row);assert.equal(ready.state,'enrolled');
  assert.equal(new URL(ready.consoleUrl).searchParams.get('name'),name);
  foreign=true;await assert.rejects(provider.describe(row),{status:409});
  await assert.rejects(provider.prepare({...row,projectId:'../other'}),{status:400});
  assert.ok(calls.every(x=>['CreateSecretCommand','DescribeSecretCommand'].includes(x)));
});

const scope='example-dev', region='us-east-1', account='123456789012';
const name='/factory/'+scope+'/projects/finance/checkout';
const sharedArn='arn:aws:secretsmanager:'+region+':'+account+':secret:'+name+'-Ab12xy';
const tags=[{Key:'factory:s',Value:scope},{Key:'perottino:assessment',Value:scope},
  {Key:'perottino:purpose',Value:'project-workload'},{Key:'perottino:checkout',Value:'shared'}];

test('owner checks the deployed shared method before any request, without handling the value',async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const calls=[];
  const result={Name:name,ARN:sharedArn,Tags:[...tags,{Key:'Name',Value:'internal-label'}],Description:'internal note'};
  t.mock.method(SecretsManagerClient.prototype,'send',async command=>{
    calls.push([command.constructor.name,command.input]);
    return result;
  });
  const adapters=hostedAdapters({AWS_REGION:region,PEROTTINO_SCOPE:scope,PEROTTINO_COST_ACCOUNT:account,
    PEROTTINO_PAYMENT_SECRET_ARN:sharedArn});
  const {execute}=createCompanyService({records,store:{employee:id=>({id,desiredState:'active'})},adapters});
  for (const actor of ['ceo','cfo']) await assert.rejects(execute(actor,'payment.shared'),{status:403});
  assert.ok(!capabilitiesFor({kind:'task',agent:{id:'ceo'}}).includes('payment.shared'));
  for (const input of [{secretArn:sharedArn},{paymentId:'other'},{requestId:'new'},{value:'test'}])
    await assert.rejects(execute('owner','payment.shared',input),{status:400});
  assert.equal(calls.length,0);
  const consoleUrl='https://us-east-1.console.aws.amazon.com/secretsmanager/secret?name='+encodeURIComponent(name)+'&region=us-east-1';
  const versions=[
    ['awaiting_value',undefined],
    ['awaiting_value',{example:['AWSPENDING']}],
    ['configured',{example:['AWSCURRENT']}],
    ['awaiting_value',{example:['AWSPREVIOUS']}],
    ['awaiting_value',{[checkoutTemplateId]:[templateStage,'AWSCURRENT']}],
    ['awaiting_value',{[checkoutTemplateId]:['AWSCURRENT']}],
    ['awaiting_value',{differentId:['AWSCURRENT',templateStage]}],
    ['configured',{[checkoutTemplateId]:[templateStage,'AWSPREVIOUS'],owner:['AWSCURRENT']}],
    ['awaiting_value',{owner:['AWSPREVIOUS'],[checkoutTemplateId]:['AWSCURRENT']}],
    ['awaiting_value',{owner:['AWSCURRENT'],[checkoutTemplateId]:['AWSCURRENT']}],
  ];
  for (const [state,stages] of versions) {
    result.VersionIdsToStages=stages;
    assert.deepEqual(await execute('owner','payment.shared'),{method:{state,name,consoleUrl}});
  }
  assert.deepEqual(calls,Array(versions.length).fill(['DescribeSecretCommand',{SecretId:sharedArn}]));
  assert.deepEqual((await execute('owner','payment.list')).requests,[]);
  assert.deepEqual((await records.list('company-events')).items,[]);
});

test('shared method metadata fails closed for missing, foreign, deleted or replaced secrets',async()=>{
  let reply,reads=0;
  const client={async send(){
    reads++;
    if (reply instanceof Error) throw reply;
    return reply;
  }};
  const lookup=(arn)=>hostedPaymentSlots({account,region,scope,sharedArn:arn,client}).shared();
  assert.deepEqual(await lookup(undefined),{state:'unprovisioned'});
  for (const arn of [sharedArn.replace(account,'000000000000'),sharedArn.replace(region,'us-west-2'),
    sharedArn.replace(scope,'other'),sharedArn.replace(name,name+'-copy'),sharedArn+'x'])
    assert.deepEqual(await lookup(arn),{state:'unavailable'});
  assert.equal(reads,0);
  const current={ARN:sharedArn,Name:name,Tags:tags,VersionIdsToStages:{example:['AWSCURRENT']}};
  for (const patch of [{DeletedDate:new Date()},{ARN:sharedArn.slice(0,-6)+'XYZ987'},{Name:'other'},
    ...tags.map(tag=>({Tags:tags.filter(t=>t!==tag)})),
    {Tags:[...tags,{Key:'perottino:application',Value:'app'}]}]) {
    reply={...current,...patch};
    assert.deepEqual(await lookup(sharedArn),{state:'unavailable'});
  }
  reply=Object.assign(Error('private provider details'),{name:'ResourceNotFoundException'});
  assert.deepEqual(await lookup(sharedArn),{state:'unprovisioned'});
  reply.name='AccessDeniedException';
  assert.deepEqual(await lookup(sharedArn),{state:'unavailable'});
});
