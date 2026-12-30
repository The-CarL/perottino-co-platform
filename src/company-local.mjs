import { repairRetirements } from './retirement.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeSqliteRecords } from './foundation-records.mjs';
import { createCompanyService } from './company-service.mjs';
import { runCompanyPulse } from './company-worker.mjs';
import { localCompanyDecision } from './company-decisions.mjs';
import { employeeRuntimeMode, openEmployeeWorkspace } from './resident.mjs';

import { localAdapters } from './company-adapters.mjs';

function denied() { return Object.assign(new Error('Employee action denied.'), { status: 403 }); }

// A deterministic stand-in for the SDK in the local console. Exercise the
// same named tools without granting a model shell access to the owner's host.
function simulatorSession() {
  return {
    async run(initial,signal,_sdk,protocol) {
      const {tool,allowed}=protocol;
      const ctx={...initial,...JSON.parse(protocol.input),allowed};
      signal.throwIfAborted();
      async function act(op,input) {
        const result=await tool(op,input);
        if (op!=='reply') return result;
        if (!result.messageId) throw new Error('Local reply was not confirmed.');
        return tool('pass',{});
      }
      if (ctx.kind==='pulse') return tool('pass',{});
      const {op,input}=localCompanyDecision({...ctx,steps:[]});
      if (op==='employee.hire') {
        const assignment=ctx.message.text.split('\n').slice(1).join('\n').trim();
        if (!assignment) return act('reply',{text:'Include a first assignment on the line after the role.'});
        const result=await tool(op,{...input,assignment});
        return act('reply',{text:result.error || 'I hired '+result.employee.name+' and sent the brief.'});
      }
      const result=await act(op,op==='agenda.save' ? {...input,state:'standby'} : input);
      if (result?.pending) return;
      signal.throwIfAborted();
      const followUp=localCompanyDecision({...ctx,steps:[{op,result}]});
      return act(followUp.op,followUp.input);
    },
    async close() {},
  };
}

export function createLocalCompany({ dataDir, store, mode = 'local', nativeWorkspace = false, decide, browse,
  turnTimeoutMs = 120000, employeeRuntime, sessionFactory = simulatorSession }) {
  const codex=employeeRuntimeMode(employeeRuntime)==='codex';
  if (codex && mode!=='local') throw new Error('The local Codex fixture requires PEROTTINO_AGENT_MODE=local.');
  if (codex) nativeWorkspace=true;
  const records = makeSqliteRecords({ filename: join(dataDir, 'company.sqlite') });
  const adapters=localAdapters({dataDir,nativeWorkspace});
  const active = new Map();
  const pending = new Set();
  const nextPulse = new Map();
  const residents = new Map(), closing = new Set();
  let scheduled, scanAll = false, stopping = false;

  function controlFor(binding) {
    return (actor, op, input, permit) => {
      const operation = op.slice('employee.'.length);
      if (operation === 'hire') {
        if (held()) throw Object.assign(new Error('Company suspended.'),{status:409});
        if (actor !== 'owner' && (!binding || actor !== binding.id)) throw denied();
        const employee = store.hireCompanyEmployee(actor, binding?.generation, input, permit);
        wake();
        return { employee };
      }
      if (actor !== 'owner' && (!binding || binding.id !== actor || operation !== 'fire')) throw denied();
      const result = store.setEmployeeState({ governancePermit:permit, agentId: input.agentId, operation, expectedEmployeeIds:input.expectedEmployeeIds,
        requestId: 'company/' + actor + '/' + input.requestId,
        ...(actor !== 'owner' && { callerId: actor, generation: binding.generation }) });
      if (!result.ok) throw Object.assign(new Error('Employment change declined.'), { status: result.status });
      if (result.employee.desiredState !== 'active') for (const id of result.affected ?? [result.employee.id]) suspend(id);
      wake();
      return { employee: result.employee };
    };
  }

  const holdKey='local-control';
  const hold=()=>records.getLocal(holdKey,'company');
  const held=()=>hold()?.suspended===true;
  const operations={
    status:()=>({enabled:true,local:true,version:hold()?.version ?? 0,suspended:held(),runtime:codex?'codex':'legacy',
      integrations:{writer:false,reviewer:false,mail:false,deploy:false,login:false}}),
    async setSuspended({requestId,expectedVersion,suspended}) {
      const prior=await records.get('local-control-requests',requestId);
      if(prior?.suspended===suspended && held()===suspended)return {suspended};
      if(prior || !await records.transact([
        {pk:holdKey,sk:'company',expect:expectedVersion||null,value:{suspended}},
        {pk:'local-control-requests',sk:requestId,expect:null,value:{suspended}},
      ])) throw Object.assign(new Error('Refresh the company state.'),{status:409});
      if(suspended) {
        pending.clear();
        for(const id of new Set([...residents.keys(),...active.keys()])) suspend(id);
      } else wake();
      return {suspended};
    },
  };
  const company = createCompanyService({ records, store, adapters, operations, control: controlFor() });
  function suspend(id) {
    pending.delete(id);
    nextPulse.delete(id);
    active.get(id)?.controller.abort();
    const resident=residents.get(id);
    if (!resident) return;
    residents.delete(id);
    resident.controller.abort();
    const done=resident.opened.then(handle=>handle.close(),()=>{})
      .finally(async()=>{if (resident.base) await rm(resident.base,{recursive:true,force:true});})
      .catch(()=>console.error('Local employee workspace cleanup failed.'))
      .finally(()=>closing.delete(done));
    closing.add(done);
  }
  function workspaceFor(person,execute) {
    const {id,generation}=person;
    let resident=residents.get(id);
    if (!resident) {
      resident={generation,controller:new AbortController()};
      residents.set(id,resident);
      resident.opened=(async()=>{
        resident.base=await mkdtemp(join(tmpdir(),'perottino-employee-'));
        const {signal}=resident.controller;
        signal.throwIfAborted();
        return openEmployeeWorkspace({base:resident.base,employeeId:id,signal,sessionFactory:()=>sessionFactory({employeeId:id,generation}),
          identity:{agent_id:id,generation},execute:(...args)=>resident.execute(...args)});
      })();
      resident.opened.catch(()=>{if (residents.get(id)===resident) suspend(id);});
    }
    // The local service's guard captures the current pulse signal. Neither the
    // workspace nor its SDK session should hold an earlier pulse's credentials.
    resident.execute=execute;
    return resident.opened;
  }
  async function pulse(person, signal) {
    function check() {
      signal.throwIfAborted();
      const current = store.employee(person.id);
      if (held() || current?.desiredState !== 'active' || current.generation !== person.generation) throw denied();
    }
    // Recheck the binding inside each SQLite write transaction, including after asynchronous model/tool calls.
    const guarded = { get: records.get, list: records.list, transact: changes => records.transact(changes, check) };
    const service = createCompanyService({ records: guarded, store, adapters, control: controlFor(person),
      reorgContext:{binding:person,authorize:check} });
    const execute=(op,input,cancel)=>{check();cancel?.throwIfAborted();return service.execute(person.id,op,input);};
    const resident=codex && await workspaceFor(person,execute);
    check();
    return runCompanyPulse({ actor: person, mode, nativeWorkspace, decide, browse, signal, workerId: 'local-' + person.id,
      ...resident, execute,
      onSettings:async runtime=>{
        const s=runtime?.settings;
        const poll=codex ? Math.min(s?.pulseSeconds ?? 15,s?.groupPollSeconds ?? 15,s?.emailPollSeconds ?? 15,
          s?.configPollSeconds ?? 30) : s?.pulseSeconds ?? 30;
        nextPulse.set(person.id,Date.now()+1000*poll);
        if (resident) await resident.onWorkspaceAccess(s?.networkAccess===true);
      },
      onWakeAt:due=>{ if (Number.isFinite(due)) nextPulse.set(person.id,Math.min(nextPulse.get(person.id)??Infinity,due)); },
    });
  }
  function pump() {
    while (!stopping && pending.size && !held()) {
      const id = pending.values().next().value;
      pending.delete(id);
      const person = store.employee(id);
      if (!person || person.desiredState !== 'active' || active.has(id)) continue;
      if (residents.has(id) && residents.get(id).generation!==person.generation) suspend(id);
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(turnTimeoutMs)]);
      const done = Promise.resolve().then(() => pulse(person, signal)).then(state => {
        const prior = store.getPulse(id);
        if (state !== 'idle' || prior?.generation !== person.generation || Date.now() - prior.at >= 120_000) {
          store.recordLocalPulse(id, person.generation, state);
        }
        if (state !== 'idle') wake();
      }).catch(() => {
        // Back off until the next poll. Durable leases and journals retain interrupted work.
        if (!stopping && !controller.signal.aborted) console.error('Local company employee pulse failed.');
      }).finally(() => { active.delete(id); pump(); });
      active.set(id, { controller, done });
    }
  }
  function wake(onlyDue=false) {
    if (stopping || held()) return;
    if (!onlyDue) scanAll = true;
    if (scheduled) return;
    scheduled = setImmediate(() => {
      scheduled = undefined;
      const checkEveryEmployee = scanAll;
      scanAll = false;
      for (const employee of store.listEmployees()) {
        if (employee.desiredState === 'active' && (checkEveryEmployee || (nextPulse.get(employee.id) ?? 0)<=Date.now()) && !active.has(employee.id)) pending.add(employee.id);
      }
      pump();
    });
  }
  let repairing;
  function recover() {
    if (!repairing && !stopping) repairing=repairRetirements(records,store)
      .catch(()=>console.error('Local retirement cleanup needs a retry.'))
      .finally(()=>{repairing=undefined;});
  }
  const timer = setInterval(()=>{wake(true);recover();}, 5000);
  recover();
  timer.unref();
  wake();
  return { company, wake, suspend, close: records.close, async stop() {
    stopping = true;
    clearInterval(timer);
    clearImmediate(scheduled);
    pending.clear();
    const jobs = [...active.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled(jobs.map(job => job.done));
    for (const id of residents.keys()) suspend(id);
    await Promise.all([...closing]);
    await repairing;
  } };
}
