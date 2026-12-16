import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {gunzipSync,gzipSync} from 'node:zlib';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {link,mkdir,mkdtemp,readFile,readdir,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {createWorkspaceCheckpoint} from '../src/workspace-checkpoint.mjs';
import {workspaceCheckpoint} from '../src/employee-checkpoint.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';

async function fixture(t) {
  const parent=await mkdtemp(path.join(tmpdir(),'working-file-'));
  const workspaces=await Promise.all(['first','second','third'].map(async name=>{
    const location=path.join(parent,name);
    await mkdir(location);
    return location;
  }));
  const records=makeSqliteRecords({filename:':memory:'}),objects=new Map(),calls=[];
  t.after(async()=>{records.close();await rm(parent,{recursive:true,force:true});});
  const blobs={put:(key,bytes)=>objects.set(key,bytes),get:key=>objects.get(key)};
  const execute=(op,input,signal)=>{
    calls.push({op,input,signal});
    return workspaceCheckpoint(records,blobs,'employee',op,input);
  };
  const make=(i=0,command=execute)=>createWorkspaceCheckpoint({workspace:workspaces[i],execute:command});
  const file=(name,i=0)=>path.join(workspaces[i],'checkpoint',name);
  return {parent,file,workspaces,execute,make,calls,objects};
}
const archive=files=>{
  const bytes=gzipSync(JSON.stringify({format:1,files}));
  const sha256=createHash('sha256').update(bytes).digest('hex');
  return {contentBase64:bytes.toString('base64'),sha256,size:bytes.length,version:1};
};

test('a fresh resident restores only opt-in working text, never replaces local edits, and skips unchanged snapshots',async t=>{
  const {file,parent,workspaces,make,calls,objects}=await fixture(t);
  const first=make(),signal=new AbortController().signal;
  assert.deepEqual(await first.restore(signal),{restored:0,skipped:0});
  assert.equal((await first.save()).saved,false);
  await mkdir(file('design'));
  await writeFile(file('design/decisions.md'),'Rôle — 日本語 — 🌍');
  await writeFile(file('notes'),'local notes');
  await writeFile(file('empty'),'');
  await writeFile(path.join(workspaces[0],'outside.txt'),'outside');
  await writeFile(path.join(parent,'protected'),'should not persist');
  await symlink(path.join(parent,'protected'),file('link.txt'));
  await symlink(parent,file('external'));
  await link(path.join(parent,'protected'),file('hardlink.txt'));
  await writeFile(file('.env'),'should not persist');
  await mkdir(file('.git'));
  await writeFile(file('.git/config'),'should not persist');
  await writeFile(file('test.pem'),'should not persist');
  await writeFile(file('credentials.json'),'should not persist');
  await writeFile(file('settings.json'),JSON.stringify({apiKey:'should not persist'}));
  await writeFile(file('report.log'),'Authorization: Bearer should not persist');
  await writeFile(file('binary'),Buffer.from([0xff,0x01,0]));
  const [saved,again]=await Promise.all([first.save(signal),first.save(signal)]);
  assert.deepEqual(saved,{saved:true,files:3,skipped:10});
  assert.equal(again.saved,false);
  assert.equal(calls.length,2);
  assert.equal(calls[0].signal,signal);
  assert.equal(calls[1].signal,signal);
  assert.equal(calls[1].input.expectedVersion,0);
  assert.equal(objects.size,1);
  const decoded=gunzipSync([...objects.values()][0]).toString();
  assert.doesNotMatch(decoded,/outside|should not persist/);
  const second=make(1);
  await mkdir(file('',1));
  await writeFile(file('notes',1),'newer');
  assert.deepEqual(await second.restore(),{restored:2,skipped:1});
  assert.equal(await readFile(file('notes',1),'utf8'),'newer');
  assert.equal(await readFile(file('design/decisions.md',1),'utf8'),'Rôle — 日本語 — 🌍');
  assert.equal((await stat(file('empty',1))).mode & 0o777,0o600);
  assert.equal((await second.save()).saved,true);
  assert.equal(calls.at(-1).input.expectedVersion,1);
  await writeFile(file('notes'),'old resident edit');
  await assert.rejects(first.save(),{status:409});
  assert.equal((await make(2).restore()).restored,3);
  assert.equal(await readFile(file('notes',2),'utf8'),'newer');
});

test('restore rejects malformed manifests and invalid checksums before publishing any file',async t=>{
  const {make,workspaces}=await fixture(t);
  const valid=archive([['ok.md','text']]);
  for (const checkpoint of [
    {...valid,sha256:'f'.repeat(64)},{...valid,size:0},{...valid,contentBase64:valid.contentBase64+'\n'},
    ...['../bad','/outside','a/../outside','a//b','a\\outside','work/.secret','access_key.txt','a/./b'].map(
      name=>archive([['ok','first'],[name,'invalid']])),
    archive([['ok','first'],['second','password=invalid']]),
    archive([['ok','first'],['ok','duplicate']]),archive([['dir/child','first'],['dir','file']]),
    archive([['big','a'.repeat(8*1024*1024)]]),
  ]) {
    const client=make(0,async()=>({checkpoint}));
    await assert.rejects(client.restore(),/Workspace checkpoint failed/);
    await assert.rejects(client.save(),{status:409});
    assert.deepEqual(await readdir(workspaces[0]),[]);
  }
});

test('checkpoint paths do not follow links to directories or replace existing links to files',async t=>{
  const {make,parent,workspaces,file}=await fixture(t);
  const checkpoint=archive([['draft/note','restored']]);
  const load=()=>({checkpoint});
  await symlink(parent,file(''));
  await assert.rejects(make(0,load).restore());
  await mkdir(file('',1));
  await symlink(parent,file('draft',1));
  await assert.rejects(make(1,load).restore());
  await mkdir(file('draft',2),{recursive:true});
  await writeFile(path.join(parent,'note'),'preserve');
  await symlink(path.join(parent,'note'),file('draft/note',2));
  assert.deepEqual(await make(2,load).restore(),{restored:0,skipped:1});
  assert.equal(await readFile(path.join(parent,'note'),'utf8'),'preserve');
  assert.deepEqual((await readdir(parent)).sort(),[...workspaces.map(x=>path.basename(x)),'note'].sort());
});

test('oversized snapshots never replace the previous durable version',async t=>{
  const {make,file,calls}=await fixture(t);
  const client=make();
  await client.restore();
  await writeFile(file('plan'),'verified');
  await client.save();
  // Random base64 occasionally resembles a credential and gets skipped
  // before compression. Fixed high-entropy hex exercises the packed limit.
  const text=createHash('shake256',{outputLength:3*1024*1024+64_000}).update('packed-limit').digest('hex');
  await writeFile(file('plan'),text);
  await assert.rejects(client.save(),{status:413});
  await writeFile(file('plan'),'a'.repeat(8*1024*1024+1));
  await assert.rejects(client.save(),{status:413});
  assert.equal(calls.length,2);
  await make(1).restore();
  assert.equal(await readFile(file('plan',1),'utf8'),'verified');
});

test('restoring must succeed before publishing, and a lost upload response can be retried',async t=>{
  const {make,execute,file,calls,objects}=await fixture(t);
  const client=make(0,async(op,input,signal)=>{
    const result=await execute(op,input,signal);
    if (calls.length===2) throw Error('sensitive path');
    return result;
  });
  await assert.rejects(client.save(),{status:409});
  await client.restore();
  await writeFile(file('working.md'),'current');
  await assert.rejects(client.save(),error=>error.status===503 && !error.message.includes('sensitive'));
  assert.equal((await client.save()).saved,true);
  assert.equal(objects.size,1);
  assert.equal(calls[2].input.expectedVersion,0);
  assert.equal((await client.save()).saved,false);
  await assert.rejects(client.save(AbortSignal.abort()),{name:'AbortError'});
  const denied=make(1,async()=>{throw Object.assign(Error(),{code:'MANAGER_DENIED'});});
  await assert.rejects(denied.restore(),{code:'MANAGER_DENIED'});
});

test('after a lost response the resident verifies its last upload before advancing newer edits',async t=>{
  const {make,execute,file,calls}=await fixture(t);
  const client=make(0,async(op,input,signal)=>{
    const result=await execute(op,input,signal);
    if (calls.length===2) throw Error('lost save response');
    return result;
  });
  await client.restore();
  await writeFile(file('plan'),'draft');
  await assert.rejects(client.save(),{status:503});
  await writeFile(file('plan'),'latest');
  assert.equal((await client.save()).saved,true);
  assert.equal(calls[2].op,'worker.checkpoint.load');
  assert.equal(calls[3].input.expectedVersion,1);
  await make(1).restore();
  assert.equal(await readFile(file('plan',1),'utf8'),'latest');
});
