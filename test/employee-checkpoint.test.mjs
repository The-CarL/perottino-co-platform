import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {localBlobs,s3Blobs} from '../src/company-files.mjs';

const hash=body=>createHash('sha256').update(body).digest('hex');
function checkpoint(body,expectedVersion=0) {
  return {contentBase64:Buffer.from(body).toString('base64'),sha256:hash(body),expectedVersion};
}
async function fixture(t,adapter) {
  const root=await mkdtemp(join(tmpdir(),'company-workspace-'));
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(async()=>{records.close();await rm(root,{recursive:true,force:true});});
  const staff=['ceo','worker'].map(id=>({id,name:id,handle:id,role:id,desiredState:'active'}));
  const store={employee:id=>staff.find(person=>person.id===id),listEmployees:()=>staff};
  const blobs=adapter ?? localBlobs(root);
  const exec=(actor,op,input)=>createCompanyService({records,store,adapters:{blobs}}).execute(actor,op,input);
  const load=(actor='worker',input={})=>exec(actor,'worker.checkpoint.load',input);
  const save=(input,actor='worker')=>exec(actor,'worker.checkpoint.save',input);
  return {records,staff,load,save,exec,blobs};
}

test('restarted employee recovers the latest private bytes without sharing them with the company',async t=>{
  const {records,staff,save,load,exec}=await fixture(t);
  const first=checkpoint(Buffer.from([0,2,4,0xff]));
  assert.deepEqual(await load(),{checkpoint:null});
  const result=await save(first);
  assert.equal(result.checkpoint.version,1);
  assert.equal(result.checkpoint.size,4);
  assert.equal(result.checkpoint.sha256,first.sha256);
  assert.equal(result.checkpoint.contentBase64,undefined);
  assert.deepEqual(await save(first),result);
  assert.deepEqual(await save({...first,expectedVersion:1}),result);
  assert.deepEqual((await load()).checkpoint,{...result.checkpoint,contentBase64:first.contentBase64});
  assert.deepEqual(await load('ceo'),{checkpoint:null});
  await assert.rejects(load('ceo',{employeeId:'worker'}),{status:400});
  await assert.rejects(save({...first,key:'../another-workspace'}),{status:400});
  await assert.rejects(load('owner'),{status:403});
  assert.deepEqual((await exec('ceo','files.list')).files,[]);
  await assert.rejects(exec('ceo','files.commit',{parts:[first.sha256],requestId:'parts',path:'docs/private.bin'}),{status:400});
  const indexed=await records.get('workspace-checkpoint','worker');
  assert.equal(indexed.contentBase64,undefined);
  assert.equal((await records.list('company-events')).items.length,0);
  staff[1].desiredState='fired';
  await assert.rejects(load(),{status:403});
  await assert.rejects(save(first),{status:403});
});

test('workspace checkpoint has a single winner, retries unambiguously and retains the prior pointer on storage failure',async t=>{
  const {save,load,blobs}=await fixture(t);
  const first=checkpoint('first');
  await save(first);
  const results=await Promise.allSettled([save(checkpoint('left',1)),save(checkpoint('right',1))]);
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(results.find(result=>result.status==='rejected').reason.status,409);
  const winner=(await load()).checkpoint;
  assert.equal(winner.version,2);
  assert.equal(results.find(result=>result.status==='fulfilled').value.checkpoint.sha256,winner.sha256);
  await assert.rejects(save(first),{status:409});
  blobs.put=async()=>{throw new Error('Storage unavailable');};
  await assert.rejects(save(checkpoint('after',2)),/Storage unavailable/);
  assert.deepEqual((await load()).checkpoint,winner);
  blobs.get=async()=>Buffer.from('bad');
  await assert.rejects(load(),{status:503});
});

test('workspace checkpoint validates version, size, base64 and checksum before accepting uploads',async t=>{
  const {save,load}=await fixture(t);
  for (const invalid of [{},{expectedVersion:0,contentBase64:'bad'},{expectedVersion:-1,contentBase64:'eA=='},
    checkpoint(''),{...checkpoint('one'),sha256:hash('two')},checkpoint(Buffer.alloc(3*1024*1024+1))])
    await assert.rejects(save(invalid),{status:400});
  assert.deepEqual(await load(),{checkpoint:null});
  const largest=checkpoint(Buffer.alloc(3*1024*1024,0x82));
  await save(largest);
  assert.equal((await load()).checkpoint.contentBase64,largest.contentBase64);
});

test('S3 checkpoint uses existing immutable object permissions and verifies the returned bytes',async t=>{
  const objects=new Map();
  const blobs=s3Blobs('company',{async send(command) {
    const {Bucket,Key,Body,ChecksumSHA256,IfNoneMatch}=command.input;
    assert.equal(Bucket,'company');
    assert.match(Key,/^objects\/[a-f0-9]{64}$/);
    if (command.constructor.name==='PutObjectCommand') {
      assert.equal(IfNoneMatch,'*');
      assert.equal(ChecksumSHA256,Buffer.from(hash(Body),'hex').toString('base64'));
      objects.set(Key,Body);
      return {};
    }
    assert.equal(command.constructor.name,'GetObjectCommand');
    return {Body:{transformToByteArray:async()=>objects.get(Key)}};
  }});
  const {save,load}=await fixture(t,blobs);
  const body=checkpoint('workspace');
  await save(body);
  assert.equal((await load()).checkpoint.contentBase64,body.contentBase64);
  assert.equal(objects.size,1);
  objects.set('objects/'+body.sha256,Buffer.from('workspace'.toUpperCase()));
  await assert.rejects(load(),{status:503});
});
