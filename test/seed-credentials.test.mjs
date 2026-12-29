import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureTemplate } from '../scripts/seed-credentials.mjs';
import {
  checkoutTemplate, checkoutTemplateId, templateStage, writerTemplate, writerTemplateId,
} from '../src/credential-templates.mjs';

const region = 'us-east-1';
const target = {kind:'checkout',region,
  arn:'arn:aws:secretsmanager:us-east-1:111111111111:secret:/factory/example/projects/finance/checkout-ABC123'};
const writer = {kind:'writer',region,
  arn:'arn:aws:secretsmanager:us-east-1:111111111111:secret:/example/github/pat-DEF456'};
const version = (VersionId,...VersionStages) => ({VersionId,VersionStages});
const staged = version(checkoutTemplateId,templateStage);
const current = version(checkoutTemplateId,templateStage,'AWSCURRENT');
const owner = version('owner-version','AWSCURRENT');
const list = 'list-secret-version-ids', put = 'put-secret-value', promote = 'update-secret-version-stage';
const inventory = (...Versions) => ({Versions});
const interrupted = new Error('private provider failure details');

function replay(...replies) {
  const calls = [];
  async function request(...args) {
    calls.push(args);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  }
  return {request,calls};
}

for (const [slot,id,value] of [[target,checkoutTemplateId,JSON.stringify(checkoutTemplate)],[writer,writerTemplateId,writerTemplate]]) {
  test(slot.kind+' seeds a blank editable version once, then checks metadata only',async()=>{
    const first = inventory(version(id,templateStage,'AWSCURRENT'));
    const {request,calls} = replay(inventory(),{},first,first);
    assert.equal(await ensureTemplate(slot,request),'placeholder');
    assert.equal(await ensureTemplate(slot,request),'placeholder');
    const cli = (op,...args) => ['secretsmanager',op,'--region',region,'--secret-id',slot.arn,...args];
    const inspect = cli(list,'--include-deprecated');
    assert.deepEqual(calls,[inspect,cli(put,'--client-request-token',id,'--version-stages',templateStage,
      '--secret-string',value),inspect,inspect]);
  });
}

test('promotes only the pending template and never displaces a current version',async()=>{
  const {request,calls} = replay(inventory(),{},inventory(staged),{},inventory(current));
  assert.equal(await ensureTemplate(target,request),'placeholder');
  assert.deepEqual(calls.map(c=>c[1]),[list,put,list,promote,list]);
  assert.deepEqual(calls[3].slice(6),['--version-stage','AWSCURRENT','--move-to-version-id',checkoutTemplateId]);
});

test('an interrupted write resumes from metadata without another put',async()=>{
  const {request,calls} = replay(inventory(staged),interrupted,inventory(current));
  assert.equal(await ensureTemplate(target,request),'placeholder');
  assert.deepEqual(calls.map(c=>c[1]),[list,promote,list]);
  const done = replay(inventory(),interrupted,inventory(current));
  assert.equal(await ensureTemplate(target,done.request),'placeholder');
  assert.deepEqual(done.calls.map(c=>c[1]),[list,put,list]);
});

test('the owner wins concurrent writes both before staging and during promotion',async()=>{
  for (const result of [replay(inventory(),{},inventory(owner,staged)),
    replay(inventory(staged),interrupted,inventory(owner,staged))]) {
    assert.equal(await ensureTemplate(target,result.request),'configured');
    assert.equal(result.calls.length,3);
    assert.ok(!result.calls.flat().includes('--remove-from-version-id'));
  }
});

test('an existing credential and a template with a removed marker remain untouched',async()=>{
  for (const [response,expected] of [[inventory(owner),'configured'],
    [inventory(version(checkoutTemplateId,templateStage,'AWSPREVIOUS'),owner),'configured'],
    [inventory(version(checkoutTemplateId,'AWSCURRENT')),'placeholder']]) {
    const {request,calls} = replay(response);
    assert.equal(await ensureTemplate(target,request),expected);
    assert.deepEqual(calls.map(c=>c[1]),[list]);
  }
});

test('refuses incomplete, foreign, ambiguous or unlabeled history without writes',async()=>{
  for (const page of [undefined,{},interrupted,{Versions:[],NextToken:'more'},
    {Versions:[],ARN:writer.arn},{Versions:[],Name:'different'},inventory({}),
    inventory(version('pending','AWSPENDING')),inventory({VersionId:'old'}),
    inventory(staged,version('old')),inventory(version('unknown',templateStage)),
    inventory(version(writerTemplateId,'AWSCURRENT')),inventory(owner,current),inventory(staged,staged),
    inventory({VersionId:checkoutTemplateId,VersionStages:'AWSCURRENT'})]) {
    const {request,calls} = replay(page);
    await assert.rejects(ensureTemplate(target,request),/metadata unavailable|Cannot verify/);
    assert.deepEqual(calls.map(c=>c[1]),[list]);
  }
});

test('a failed or unconfirmed write fails closed without leaking details or retrying',async()=>{
  for (const result of [replay(inventory(),interrupted,inventory()), replay(inventory(staged),{},inventory(staged)),
    replay(inventory(),{},interrupted)]) {
    await assert.rejects(ensureTemplate(target,result.request),/metadata unavailable|Cannot verify/);
    assert.equal(result.calls.length,3);
  }
});

test('only the known credential types and a full regional ARN can reach AWS',async()=>{
  for (const invalid of [{kind:'reviewer'},{region:'us-west-2'},{arn:'alias'}]) {
    const {request,calls} = replay();
    await assert.rejects(ensureTemplate({...target,...invalid},request),/Cannot verify/);
    assert.equal(calls.length,0);
  }
});
