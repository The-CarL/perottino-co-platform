import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { createCompanyFiles, s3Blobs } from '../src/company-files.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { createMailAttachments, maxMailAttachmentBytes } from '../src/mail-attachments.mjs';

function fixture(t) {
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const contents=new Map();
  const files=createCompanyFiles({records,blobs:{put:async(key,body)=>contents.set(key,body),get:async key=>contents.get(key)}});
  return {records,contents,files,attachments:createMailAttachments(files)};
}

test('MIME parts become pinned, retry-safe corporate files with exact multipart bytes',async t=>{
  const {attachments,files,records}=fixture(t);
  const bytes=randomBytes(140*1024);
  const incoming=[{content:bytes,filename:'../../unsafe/diagram.pdf',mimeType:'application/pdf'},
    {content:new ArrayBuffer(0),filename:null,mimeType:'poison\r\nheader'}];
  const saved=await attachments.storeInbound('ses-message',incoming);
  assert.equal(saved.length,2);
  assert.match(saved[0].path,/^mail\/attachments\/[a-f0-9]{64}\/1$/);
  assert.equal(saved[0].filename,'diagram.pdf');
  assert.equal(saved[0].contentType,'application/pdf');
  assert.equal(saved[1].filename,'attachment-2');
  assert.equal(saved[1].contentType,'application/octet-stream');
  assert.equal(saved[1].size,0);
  assert.deepEqual(await attachments.load(saved[0]),bytes);
  await files.execute('someone','files.write',{path:saved[0].path,text:'new version',requestId:'edit'});
  assert.deepEqual(await attachments.storeInbound('ses-message',incoming),saved);
  assert.deepEqual(await attachments.load(saved[0]),bytes);
  assert.deepEqual(await attachments.load(saved[1]),Buffer.alloc(0));
  assert.equal((await records.list('file-history#'+saved[0].path)).items.length,2);
});

test('outgoing attachment pins latest or specified revision, preserving Unicode and checking integrity',async t=>{
  const {files,attachments,contents}=fixture(t);
  const path='projects/hand-off/meeting.txt';
  const {file}=await files.execute('employee','files.write',{path,text:'Olá 世界',requestId:'meeting'});
  const [first]=await attachments.resolve('employee',[{path}]);
  assert.deepEqual(first,{path,version:1,filename:'meeting.txt',contentType:'text/plain',size:file.size});
  await files.execute('employee','files.write',{path,text:'Updated!',requestId:'changed'});
  assert.deepEqual(await attachments.resolve('employee',[{path,version:1}]),[first]);
  assert.equal((await attachments.load(first)).toString(),'Olá 世界');
  await assert.rejects(attachments.load({...first,size:2}),/metadata/);
  await assert.rejects(attachments.load({...first,version:undefined}),/pinned/);
  contents.set(file.sha256,Buffer.from('tampered'));
  await assert.rejects(attachments.load(first),/checksum/);
});

test('count and total bounds apply before creating inbound files or invoking a sender',async t=>{
  const {records,attachments}=fixture(t);
  await assert.rejects(attachments.storeInbound('ses-id',[
    {content:Buffer.from('one')},{content:Buffer.alloc(maxMailAttachmentBytes)}]),{status:413});
  await assert.rejects(attachments.storeInbound('ses-id',Array(11).fill({content:Buffer.alloc(0)})),{status:413});
  await assert.rejects(attachments.resolve('employee',Array(11).fill({path:'a'})),{status:413});
  await assert.rejects(attachments.storeInbound('bad/id',[]),{status:400});
  assert.deepEqual((await records.list('file-index')).items,[]);
});

test('corporate S3 projection creates without listing and never overwrites a newer revision',async()=>{
  const requests=[];
  const bytes=randomBytes(32);
  const row={path:'mail/attachments/receipt/1',revision:1,parts:['part'],encoding:'base64',
    sha256:createHash('sha256').update(bytes).digest('hex')};
  let existing;
  const client={async send(cmd) {
    requests.push(cmd.constructor.name);
    if (cmd.constructor.name==='HeadObjectCommand') {
      if (!existing) throw Object.assign(new Error('Forbidden'),{$metadata:{httpStatusCode:403}});
      return {Metadata:existing.Metadata,ETag:'etag'};
    }
    if (existing && cmd.input.IfNoneMatch==='*') throw Object.assign(new Error('Existing'),{$metadata:{httpStatusCode:412}});
    if(existing) assert.equal(cmd.input.IfMatch,'etag');
    existing=cmd.input;return {};
  }};
  const blobs=s3Blobs('company',client);
  await blobs.publish(row,async()=>bytes);
  assert.deepEqual(requests,['PutObjectCommand']);
  await blobs.publish({...row,revision:2},async()=>bytes);
  await blobs.publish(row,async()=>bytes);
  assert.equal(existing.Metadata.revision,'2');
});
