import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {gunzipSync,gzipSync} from 'node:zlib';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {link,mkdir,mkdtemp,readFile,readdir,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {createWorkspaceCheckpoint,readWorkspaceNote} from '../src/workspace-checkpoint.mjs';
import {workspaceCheckpoint,employeeNotebook} from '../src/employee-checkpoint.mjs';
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
  return {parent,file,workspaces,execute,make,calls,objects,records,blobs};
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
  assert.deepEqual(saved,{saved:true,files:3,skipped:10,version:1});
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

test('notebook survives replacement and distinguishes absent, blank, and removed from unsaved edits',async t=>{
  const {make,file,records,blobs,workspaces}=await fixture(t);
  const saved=(employee='employee')=>employeeNotebook(records,blobs,employee);
  const path='checkpoint/WORKSPACE.md', view={path,present:false,text:'',bytes:0,truncated:false};
  const empty={...view,version:0,updatedAt:null};
  const first=make();
  assert.deepEqual(await readWorkspaceNote(workspaces[0]),view);
  await first.restore();
  assert.deepEqual(await saved(),empty);
  assert.equal((await first.save()).version,0);
  await writeFile(file('WORKSPACE.md'),'');
  await writeFile(file('unrelated.md'),'another working document');
  assert.equal((await first.save()).version,1);
  const blank=await saved();
  assert.equal(blank.present,true);
  assert.equal(blank.text,'');
  assert.ok(Number.isFinite(Date.parse(blank.updatedAt)));
  await writeFile(file('WORKSPACE.md'),'I owe QA a retest.');
  assert.deepEqual(await saved(),blank);
  assert.equal((await first.save()).version,2);
  assert.deepEqual(await saved('other'),empty);
  const second=make(1);
  await second.restore();
  assert.deepEqual(await readWorkspaceNote(workspaces[1]),{...view,present:true,text:'I owe QA a retest.',bytes:18});
  const current=await saved();
  assert.equal(current.text,'I owe QA a retest.');
  assert.doesNotMatch(JSON.stringify(current),/another working document|contentBase64|sha256|unrelated/);
  await rm(file('WORKSPACE.md',1));
  assert.equal((await second.save()).version,3);
  const removed=await saved();
  assert.deepEqual(removed,{...view,version:3,updatedAt:removed.updatedAt});
  await make(2).restore();
  assert.deepEqual(await readWorkspaceNote(workspaces[2]),view);
});

test('long Markdown notebook excerpts report total bytes and preserve UTF-8 boundaries',async t=>{
  const {make,file,records,blobs,workspaces}=await fixture(t);
  const first=make();
  await first.restore();
  const text='a'.repeat(8191)+'🌍'+'b'.repeat(65535-8195)+'🌍';
  await writeFile(file('WORKSPACE.md'),text);
  await first.save();
  const local=await readWorkspaceNote(workspaces[0]);
  const remote=await employeeNotebook(records,blobs,'employee');
  for (const note of [local,remote]) {
    assert.equal(note.truncated,true);
    assert.equal(note.bytes,65539);
    assert.ok(text.startsWith(note.text));
  }
  assert.equal(Buffer.byteLength(local.text),8191);
  assert.equal(Buffer.byteLength(remote.text),65535);
});

test('corrupt snapshots are unavailable, never treated as a blank notebook',async t=>{
  const {make,execute,records,blobs}=await fixture(t);
  const {contentBase64}=archive([['WORKSPACE.md','partial'],['other','password=invalid']]);
  await execute('worker.checkpoint.save',{expectedVersion:0,contentBase64});
  await assert.rejects(employeeNotebook(records,blobs,'employee'),{status:503,message:'Saved notebook is unavailable.'});
  const replacement=make(1);
  await assert.rejects(replacement.restore(),{status:400});
  await assert.rejects(replacement.save(),{status:409});
  assert.equal((await records.get('workspace-checkpoint','employee')).revision,1);
});

test('skipping an unsafe notebook cannot publish its disappearance or leak its contents',async t=>{
  const {make,file,records,blobs,workspaces,parent}=await fixture(t);
  const client=make(),note=file('WORKSPACE.md');
  await client.restore();
  await writeFile(note,'last good snapshot');
  await client.save();
  const outside=path.join(parent,'other');
  await writeFile(outside,'unrelated text');
  for (const create of [()=>writeFile(note,'password=discard'),()=>writeFile(note,Buffer.from([255])),
    ()=>mkdir(note),()=>symlink(outside,note),()=>link(outside,note)]) {
    await rm(note,{recursive:true});
    await create();
    assert.equal((await readWorkspaceNote(workspaces[0])).unavailable,true);
    await assert.rejects(client.save(),{status:422});
    const persisted=await employeeNotebook(records,blobs,'employee');
    assert.equal(persisted.version,1);
    assert.equal(persisted.text,'last good snapshot');
  }
  await rm(note);
  await writeFile(note,'recovered');
  assert.equal((await client.save()).version,2);
});

test('a changed note during upload must be saved again before returning its receipt',async t=>{
  const {make,file,execute,records,blobs}=await fixture(t);
  let concurrent=true;
  const client=make(0,async(op,input,signal)=>{
    const result=await execute(op,input,signal);
    if (op==='worker.checkpoint.save' && concurrent) {
      concurrent=false;
      await writeFile(file('WORKSPACE.md'),'updated after upload started');
    }
    return result;
  });
  await client.restore();
  await writeFile(file('WORKSPACE.md'),'before');
  await assert.rejects(client.save(),{status:409});
  assert.equal((await client.save()).version,2);
  assert.equal((await employeeNotebook(records,blobs,'employee')).text,'updated after upload started');
});

test('a generation change during storage upload fences the private pointer write',async t=>{
  const {make,file,records,blobs}=await fixture(t);
  let generation=1;
  const guarded={get:records.get,transact:changes=>records.transact(changes,()=>{
    if (generation!==1) throw Object.assign(new Error('Stale employee.'),{code:'MANAGER_DENIED'});
  })};
  const first=make(0,(op,input)=>workspaceCheckpoint(guarded,blobs,'employee',op,input));
  await first.restore();
  await writeFile(file('WORKSPACE.md'),'saved');
  await first.save();
  const put=blobs.put;
  blobs.put=async(...args)=>{await put(...args);generation++;};
  await writeFile(file('WORKSPACE.md'),'late edit');
  await assert.rejects(first.save(),{code:'MANAGER_DENIED'});
  assert.equal((await employeeNotebook(records,blobs,'employee')).text,'saved');
});
