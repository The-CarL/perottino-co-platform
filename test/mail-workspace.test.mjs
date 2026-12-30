import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {transferWorkspaceFile} from '../src/mail-workspace.mjs';
import {createCompanyService} from '../src/company-service.mjs';
import {localBlobs} from '../src/company-files.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';

test('an employee emails a local binary and its recipient downloads the sent version into a separate workspace',async t=>{
  const workspace = await mkdtemp(path.join(tmpdir(),'employee-attachment-'));
  const records = makeSqliteRecords({filename:':memory:'});
  t.after(async()=>{ records.close(); await rm(workspace,{recursive:true,force:true}); });
  const people = ['ceo','engineer'].map(id=>({id,handle:id,name:id,role:id==='ceo'?'CEO':'Engineer',desiredState:'active'}));
  for(const p of people) await mkdir(path.join(workspace,p.id));
  const store = {employee:async id=>people.find(p=>p.id===id),listEmployees:async()=>people,ceoId:async()=>'ceo'};
  const {execute} = createCompanyService({records,store,adapters:{blobs:localBlobs(path.join(workspace,'blobs')),mail:{domain:'office.test'}}});
  function transfer(actorId,op,input) {
    return transferWorkspaceFile(op,input,{workspace,actorId,execute:(name,args)=>execute(actorId,name,args),
      call:(name,args)=>execute(actorId,name,{...args,requestId:'upload-'+input.localPath})});
  }
  const bytes = randomBytes(270_000);
  await writeFile(path.join(workspace,'engineer','report.pdf'),bytes);
  await assert.rejects(transfer('engineer','files.fromWorkspace',{localPath:'report.pdf',path:'agents/engineer/SOUL.md'}),{status:403});
  const dest='projects/report.pdf';
  const upload=await transfer('engineer','files.fromWorkspace',{localPath:'report.pdf',path:dest});
  assert.equal(upload.file.size,bytes.length);
  const request={requestId:'send-report',to:'ceo@office.test',subject:'Report',text:'Please review the attached report.',
    attachments:[{path:dest,filename:'report.pdf',contentType:'application/pdf'}]};
  const sent=await execute('engineer','mail.send',request);
  await execute('engineer','files.write',{path:dest,text:'Later revision',requestId:'edit'});
  const {messages}=await execute('ceo','mail.get',{threadId:sent.threadId});
  const [attachment]=messages[0].attachments;
  assert.equal(attachment.version,upload.file.version);
  const input={path:attachment.path,version:attachment.version,localPath:'download.pdf'};
  const download=()=>transfer('ceo','files.toWorkspace',input);
  await download();
  await download();
  assert.deepEqual(await readFile(path.join(workspace,'ceo','download.pdf')),bytes);
  await writeFile(path.join(workspace,'ceo','download.pdf'),'Keep my work');
  await assert.rejects(download(),{status:409});
  await symlink(path.join(workspace,'engineer'),path.join(workspace,'ceo','other'));
  await assert.rejects(transfer('ceo','files.fromWorkspace',{localPath:'other/report.pdf',path:dest}),{status:400});
  await assert.rejects(transfer('ceo','files.toWorkspace',{...input,localPath:'../outside'}),{status:400});
});
