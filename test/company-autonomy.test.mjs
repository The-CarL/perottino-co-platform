import assert from 'node:assert/strict';
import test from 'node:test';
import { companySdkDecision } from '../src/company-decisions.mjs';
import { createCompanyService } from '../src/company-service.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';

function company(t) {
  const records = makeSqliteRecords({filename:':memory:'});
  t.after(() => records.close());
  const chief = {id:'e-chief',name:'Jo',handle:'jo',role:'Partner',isCeo:true,desiredState:'active'};
  const report = {id:'e-peer',name:'Kim',handle:'kim',role:'CEO',isCeo:false,managerId:chief.id,desiredState:'active'};
  const staff = [chief, report];
  const {execute} = createCompanyService({records,store:{
    employee:id=>staff.find(person=>person.id===id),listEmployees:()=>staff,ceoId:()=>chief.id,
  }});
  const pulse = (actor,options={}) => runCompanyPulse({
    actor, mode:'local', execute:(op,input)=>execute(actor.id,op,input), ...options,
  });
  return {chief,report,execute,pulse};
}

test('a chief has no automatic request for direction, even with an active standing mandate', async t => {
  const {chief,execute,pulse} = company(t);
  const defaults = await execute(chief.id,'settings.effective',{});
  assert.match(defaults.settings.mandate,/brief or assignment/);
  assert.match(defaults.settings.mandate,/independently/);
  await execute('owner','settings.update',{requestId:'standing',settings:{mandate:'Maintain the catalog.'}});
  assert.equal(await pulse(chief),'worked');
  const {agenda} = await execute(chief.id,'agenda.get',{});
  assert.equal(agenda.waitingForDirection ?? null,null);
  const {conversations} = await execute('owner','conversations.list',{});
  assert.equal(conversations.length,0);
});

test('SDK guidance follows the current office, retains owner instructions and leaves chat and mail available', async t => {
  const {chief,report,execute,pulse} = company(t);
  await execute('owner','settings.update',{requestId:'policy',settings:{instructions:'Use our release checklist.'}});
  const calls = new Map();
  class Capture {
    constructor({config}) {this.ownerInstructions=config.developer_instructions;}
    startThread() {
      return {run:async (prompt,{outputSchema})=>{
        const [guidance,data] = prompt.split('\n\n');
        const operations = outputSchema.properties.decision.anyOf.map(op=>op.properties.op.enum[0]);
        calls.set(JSON.parse(data).agent.id,{guidance,operations,owner:this.ownerInstructions});
        return {finalResponse:JSON.stringify({decision:{op:'pass',input:{}}})};
      }};
    }
  }
  const decide = (ctx,signal,options) => companySdkDecision(ctx,signal,{...options,CodexImplementation:Capture});
  for (const actor of [chief,report]) {
    assert.equal(await pulse(actor,{mode:'bedrock',decide}),'worked');
    const {guidance,operations,owner} = calls.get(actor.id);
    assert.match(owner,/Use our release checklist/);
    assert.match(guidance,/try another authorized approach/);
    assert.match(guidance,/stand by quietly/);
    for (const op of ['ask.manager','dm.send','mail.send','mail.reply']) assert.ok(operations.includes(op),op);
  }
  assert.match(calls.get(chief.id).guidance,/original email thread/);
  assert.match(calls.get(report.id).guidance,/Consult your manager/);
  assert.doesNotMatch(calls.get(report.id).guidance,/You lead the company/);
});
