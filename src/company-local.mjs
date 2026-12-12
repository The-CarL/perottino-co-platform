import { repairRetirements } from './retirement.mjs';
import { join } from 'node:path';
import { makeSqliteRecords } from './foundation-records.mjs';
import { createCompanyService } from './company-service.mjs';
import { runCompanyPulse } from './company-worker.mjs';

import { localAdapters } from './company-adapters.mjs';

function denied() { return Object.assign(new Error('Employee action denied.'), { status: 403 }); }

export function createLocalCompany({ dataDir, store, mode = 'local', nativeWorkspace = false, decide, browse, turnTimeoutMs }) {
  const records = makeSqliteRecords({ filename: join(dataDir, 'company.sqlite') });
  const adapters=localAdapters({dataDir,nativeWorkspace});
  const active = new Map();
  const pending = new Set();
  const nextPulse = new Map();
  let scheduled, scanAll = false, stopping = false;

  function controlFor(binding) {
    return (actor, op, input, permit) => {
      const operation = op.slice('employee.'.length);
      if (operation === 'hire') {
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

  const company = createCompanyService({ records, store, adapters, control: controlFor() });
  function suspend(id) {
    pending.delete(id);
    nextPulse.delete(id);
    active.get(id)?.controller.abort();
  }
  function pulse(person, signal) {
    function check() {
      signal.throwIfAborted();
      const current = store.employee(person.id);
      if (current?.desiredState !== 'active' || current.generation !== person.generation) throw denied();
    }
    // Recheck the binding inside each SQLite write transaction, including after asynchronous model/tool calls.
    const guarded = { get: records.get, list: records.list, transact: changes => records.transact(changes, check) };
    const service = createCompanyService({ records: guarded, store, adapters, control: controlFor(person) });
    return runCompanyPulse({ actor: person, mode, nativeWorkspace, decide, browse, signal, workerId: 'local-' + person.id,
      onSettings:runtime=>nextPulse.set(person.id,Date.now()+1000*(runtime?.settings?.pulseSeconds ?? 30)),
      onWakeAt:due=>{ if (Number.isFinite(due)) nextPulse.set(person.id,Math.min(nextPulse.get(person.id)??Infinity,due)); },
      execute(op, input) { check(); return service.execute(person.id, op, input); } });
  }
  function pump() {
    while (!stopping && pending.size) {
      const id = pending.values().next().value;
      pending.delete(id);
      const person = store.employee(id);
      if (!person || person.desiredState !== 'active' || active.has(id)) continue;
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
    if (stopping) return;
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
    await repairing;
  } };
}
