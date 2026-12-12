import assert from 'node:assert/strict';
import test from 'node:test';
import { capabilitiesFor, useCapability } from '../src/company-capabilities.mjs';
import { checkCompanyDecision } from '../src/company-decisions.mjs';

test('an employee looks up current reporting lines across pages without receiving private employee fields', async () => {
  const ceo = {id:'chief',name:'Mara',role:'CEO',handle:'mara',managerId:null};
  const cto = {id:'lead',name:'Sora',role:'CTO',handle:'sora',managerId:ceo.id};
  const team = Array.from({length:17},(_,n) => ({
    id:'swe-' + String(n).padStart(2,'0'),name:'Engineer '+n,role:'Engineer',handle:'engineer-'+n,
    managerId:cto.id,desiredState:n === 1 ? 'paused' : 'active',privateMemory:'test secret',
  }));
  const former = {id:'former',name:'Former engineer',managerId:cto.id,desiredState:'fired'};
  const ctx = {kind:'task',agent:cto};
  const run = async (input) => {
    const action = checkCompanyDecision({op:'directory.team',input});
    assert.ok(capabilitiesFor(ctx).includes(action.op));
    return useCapability(action.op,action.input,{ctx,execute:async (op) => {
      assert.equal(op,'directory.list');
      return {agents:[former,...team.slice().reverse(),cto,ceo]};
    }});
  };
  const first = await run({});
  assert.equal(first.employee.id,cto.id);
  assert.equal(first.manager.id,ceo.id);
  assert.equal(first.totalReports,17);
  assert.equal(first.directReports.length,12);
  const second = await run({employeeId:cto.id,after:first.nextAfter});
  assert.deepEqual([...first.directReports,...second.directReports].map(a=>a.id),team.map(a=>a.id));
  assert.ok(!JSON.stringify(first).includes('privateMemory'));
  assert.equal(second.nextAfter,undefined);
  assert.equal((await run({employeeId:ceo.id})).manager,null);
  assert.equal((await run({employeeId:team[0].id})).manager.id,cto.id);
  assert.ok((await run({employeeId:former.id})).error);
  assert.ok(!capabilitiesFor({kind:'mail',agent:cto,trustedOwner:false}).includes('directory.team'));
});
