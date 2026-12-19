import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {createManagedBrowser} from '../src/company-browser.mjs';
import {createCompanyFiles,s3Blobs} from '../src/company-files.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {agentCoreInteractiveBrowser} from '../src/interactive-browser.mjs';

function fixture(t) {
  let time=Date.now();
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  return {records,now:()=>time,advance:ms=>{time+=ms;}};
}

function hosted(t,api) {
  const f=fixture(t);
  const provider=agentCoreInteractiveBrowser({region:'us-east-1',control:async()=>({...api,close(){}})});
  const browser=createManagedBrowser({...f,employee:async id=>({id}),provider:{...provider,validate:async()=>{}},
    profiles:[{id:'profile-A',origins:['https://example.org']}]});
  const execute=(actor,action,requestId,extra={})=>browser.execute(actor,'browser.'+action,{requestId,...extra});
  return {...f,execute};
}

test('a rejected browser start frees both reservations and leaves a single failed receipt',async t=>{
  let starts=0;
  const {execute,records}=hosted(t,{async start(){
    if(!starts++)throw Object.assign(Error('private-provider-message'),{$metadata:{httpStatusCode:429,attempts:1}});
    return 'provider-session';
  }});
  const profileId='profile-A';
  for(const employeeId of ['lia','sam'])
    await execute('owner','profile.grant',employeeId,{profileId,employeeId});
  const start=()=>execute('lia','start','first',{profileId});
  await assert.rejects(start(),{status:409});
  await assert.rejects(start(),{status:409});
  assert.equal(starts,1);
  assert.deepEqual((await records.list('browser-locks')).items,[]);
  const [failed]=(await execute('lia','list','sessions')).sessions;
  assert.equal(failed.status,'failed');
  const events=(await records.list('company-events')).items.filter(e=>e.kind==='browser.start_failed');
  assert.equal(events.length,1);
  assert.doesNotMatch(JSON.stringify(events),/private-provider-message|profile-A/);
  assert.equal((await execute('sam','start','second',{profileId})).session.status,'active');
  assert.equal((await execute('lia','start','third')).session.status,'active');
});

test('a lost launch reply can be recovered after 30 seconds with exactly the original AgentCore token',async t=>{
  const tokens=[];
  const {execute,advance}=hosted(t,{async start(_signal,{clientToken}){
    tokens.push(clientToken);
    if(tokens.length===1)throw new Error('lost response');
    return 'confirmed';
  }});
  const start=()=>execute('lia','start','first');
  await assert.rejects(start());
  await assert.rejects(execute('lia','start','other'),{status:409});
  advance(31_000);
  const {session}=await start();
  assert.equal(session.status,'active');
  assert.deepEqual(tokens,[session.id,session.id]);
});

test('replacement launch reconciles a stale ambiguous start before admitting a new token',async t=>{
  const tokens=[],stopped=[];
  let failStop=true;
  const {execute,advance,records}=hosted(t,{
    async start(_signal,{clientToken}) {
      tokens.push(clientToken);
      if(tokens.length===1)throw new Error('lost reply');
      return 'provider-'+clientToken;
    },
    async stop(id){stopped.push(id);if(failStop)throw Error('cleanup uncertain');},
  });
  const profileId='profile-A';
  await execute('owner','profile.grant','grant',{employeeId:'lia',profileId});
  await assert.rejects(execute('lia','start','first',{profileId}));
  advance(31_000);
  const replacement=()=>execute('lia','start','replacement',{profileId});
  await assert.rejects(replacement(),{status:409});
  assert.equal((await records.get('browser-locks','employee#lia')).sessionId,tokens[0]);
  failStop=false;
  const {session}=await replacement();
  assert.equal(session.status,'active');
  assert.notEqual(session.id,tokens[0]);
  assert.deepEqual(tokens,[tokens[0],tokens[0],tokens[0],session.id]);
  assert.deepEqual(stopped,Array(2).fill('provider-'+tokens[0]));
  assert.equal((await records.get('browser-locks','employee#lia')).sessionId,session.id);
});

test('a failed first page closes the allocated remote session, retrying cleanup without replaying navigation',async t=>{
  let starts=0,connections=0;
  const stops=[];
  const {execute,records}=hosted(t,{
    async start(){return 'id-'+ ++starts;},
    async connect(){connections++;throw new Error('private CDP details');},
    async stop(id){stops.push(id);if(stops.length===1)throw new Error('unknown');},
  });
  await assert.rejects(execute('lia','start','launch',{url:'https://example.org'}),/could not open/);
  const {sessionId}=await records.get('browser-locks','employee#lia');
  const {session}=await execute('lia','stop','abandon',{sessionId});
  assert.equal(session.status,'failed');
  assert.equal((await execute('lia','stop','abandon',{sessionId})).session.status,'failed');
  assert.equal(starts,1);
  assert.equal(connections,1);
  assert.deepEqual(stops,['id-1','id-1']);
  assert.equal((await execute('lia','start','again')).session.status,'active');
});

function projection(t) {
  const f=fixture(t),objects=new Map(),paused=Promise.withResolvers(),resume=Promise.withResolvers();
  const path='projects/plan.md';
  const reject=()=>{throw Object.assign(new Error('precondition failed'),{$metadata:{httpStatusCode:412}});};
  const client={async send({input,constructor}) {
    const {Key,Body,IfMatch,IfNoneMatch,Metadata}=input;
    if(constructor.name==='HeadObjectCommand')return objects.get(Key);
    if(constructor.name==='GetObjectCommand')return {Body:{transformToByteArray:async()=>objects.get(Key).Body}};
    assert.equal(constructor.name,'PutObjectCommand');
    if(IfMatch && Metadata.revision==='2'){paused.resolve();await resume.promise;}
    const current=objects.get(Key);
    if((IfNoneMatch==='*' && current) || (IfMatch && IfMatch!==current?.ETag))reject();
    objects.set(Key,{Body,Metadata,ETag:createHash('md5').update(Body).digest('hex')});
    return {};
  }};
  const service=()=>createCompanyFiles({...f,blobs:s3Blobs('test-bucket',client)});
  const write=(requestId,text)=>service().execute('lia','files.write',{requestId,path,text});
  return {...f,write,service,path,paused:paused.promise,resume:resume.resolve,current:()=>objects.get('company/'+path)};
}

for(const expire of [false,true])test('S3 readable copy follows repeated content revisions '+(expire?'after a lost publisher lease':'during a concurrent PUT'),async t=>{
  const f=projection(t);
  await f.write('first','A');
  const slow=f.write('second','B');
  await f.paused;
  try {
    if(expire)f.advance(301_000);
    assert.equal((await f.write('third','A')).file.version,3);
    if(expire)assert.equal(f.current().Metadata.revision,'3');
    else assert.equal((await f.records.get('file-publish',f.path)).revision,3);
  } finally {f.resume();}
  await slow;
  await f.service().repair();
  assert.equal((await f.service().execute('lia','files.read',{path:f.path})).file.text,'A');
  assert.equal(f.current().Metadata.revision,'3');
  assert.equal(f.current().Body.toString(),'A');
  assert.equal(await f.records.get('file-publish',f.path),null);
});

test('a publish confirmation racing a new file commit advances the target without waiting for lease expiry',async t=>{
  const f=projection(t);
  const transact=f.records.transact;
  let raced=false;
  f.records.transact=async changes=>{
    if(!raced && changes.some(c=>c.pk==='file-publish' && c.value===null)) {
      raced=true;
      await f.write('racing','B');
    }
    return transact(changes);
  };
  f.resume();
  await f.write('initial','A');
  assert.ok(raced);
  assert.equal(f.current().Metadata.revision,'2');
  assert.equal(f.current().Body.toString(),'B');
  assert.equal(await f.records.get('file-publish',f.path),null);
});
