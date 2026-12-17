import { browserOutcome } from './browser-outcome.mjs';
import { currentPulse, pulseStatus } from './employee-pulse.mjs';
import { repairRetirements } from './retirement.mjs';
import { withEmployeeTurn } from './company-events.mjs';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ECSClient, RunTaskCommand, StopTaskCommand, DescribeTasksCommand, ListTasksCommand } from '@aws-sdk/client-ecs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { generatedIdentity } from './employee-identity.mjs';
import { isChiefExecutive } from './executive.mjs';
import { createCompanyService } from './company-service.mjs';
import { currentCompanyRun } from './company-run.mjs';
import { makeDynamoRecords } from './foundation-records.mjs';
import { withSpan, flushTelemetry, operationFailure } from './telemetry.mjs';
import { createCloudStore } from './cloud-store.mjs';
import { hostedAdapters } from './company-adapters.mjs';
import { createCompanyFiles } from './company-files.mjs';
import { createFactoryState } from './factory-state.mjs';
import { isValidEmployeeLimit, maxCompanyEmployees } from './headcount.mjs';

const stableRuntime = 10 * 60_000;
// Require two distinct observations before retiring a stalled worker.
const recheckMs = 120_000;
const retainLostMs = 24 * 60 * 60_000;
const replayWindow = 45 * 60_000;
const maxPage = 12;
const hash = value => createHash('sha256').update(value).digest();
const idFormat = /^[a-zA-Z0-9_-]{1,120}$/;
const requestFormat = /^[a-zA-Z0-9._:-]{1,160}$/;
const allowed = company => company?.enabled && !company.suspended;
function reject(status, code) { throw Object.assign(new Error(code), { status, code }); }
function publicEmployee({ id, name, handle, role, managerId, desiredState, canHire, isCeo }) {
  return { id, name, handle, role, managerId, desiredState, canHire, isCeo:isChiefExecutive({id,isCeo}) };
}

function deployment(config) {
  const { clusterArn, taskDefinitionArn, subnets, securityGroupId } = config;
  if (!clusterArn || !taskDefinitionArn || !subnets?.length || !securityGroupId) throw new Error('Missing resident launch settings');
  const revision = hash(JSON.stringify([clusterArn, taskDefinitionArn, subnets, securityGroupId])).toString('hex');
  return { revision, clusterArn, taskDefinitionArn, subnets, securityGroupId };
}

async function respondToCloudFormation(event, result) {
  const url = new URL(event.ResponseURL);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.amazonaws.com') || !url.hostname.includes('s3')
      || url.username || url.password) throw new Error('Invalid CloudFormation response destination');
  const body = JSON.stringify(result);
  const response = await fetch(url, { method: 'PUT', body, headers: { 'content-type': '' },
    redirect: 'error', signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error('CloudFormation response delivery failed');
}

export function createEmployeeFactory({ store, state, ecs, config, recordsFor, adapters, now = Date.now, sleep = delay, respond = respondToCloudFormation }) {
  const call = command => {
    const send = () => ecs.send(command,{abortSignal:AbortSignal.timeout(7_000)});
    if (command instanceof RunTaskCommand || command instanceof StopTaskCommand) return withSpan('factory.reconcile',
      {action:command instanceof RunTaskCommand ? 'create' : 'pause'},send);
    return send();
  };
  const describe = async arns => {
    const result = await call(new DescribeTasksCommand({ cluster: config.clusterArn, tasks: arns }));
    // Only an explicit MISSING for the requested ARN counts. A partial or
    // malformed response cannot establish absence.
    const unresolved = new Set(arns);
    for (const task of result.tasks ?? []) {
      if (!task.lastStatus || !unresolved.delete(task.taskArn)) throw new Error('Invalid ECS task response');
    }
    for (const failure of result.failures ?? []) {
      if (failure.reason !== 'MISSING' || !unresolved.delete(failure.arn)) throw new Error('ECS task status could not be verified');
    }
    if (unresolved.size) throw new Error('Incomplete ECS task response');
    return result.tasks ?? [];
  };
  async function lookup({token,arn}) {
    // Older private runs may have only the ARN.
    let nextToken;
    do {
      const result = await call(new ListTasksCommand({ cluster:config.clusterArn, startedBy:token, maxResults:100, nextToken }));
      if (!Array.isArray(result.taskArns)) throw new Error('Incomplete ECS inventory');
      const found = result.taskArns.find(value => token || value === arn);
      if (found) return found;
      nextToken = result.nextToken;
    } while (nextToken);
  }
  async function stop(arn) {
    try { await call(new StopTaskCommand({ cluster: config.clusterArn, task: arn, reason: 'Employee lifecycle change' })); }
    catch (error) {
      // ECS may forget an old stopped task. Do not suppress permission/network failures.
      if (error.name !== 'ClusterNotFoundException' && error.name !== 'ResourceNotFoundException') throw error;
    }
  }

  // Retired launches never regain a capability. If an old container appears,
  // keep it pending until it stops or passes the same two absence checks again.
  async function stopLost(row, task) {
    if (!row.pending || row.absentSince !== undefined) {
      const next = {...row,pending:true,arn:task.taskArn};
      delete next.absentSince;
      await state.updateLost(row,next);
    }
    if (task.desiredStatus !== 'STOPPED') await stop(task.taskArn);
  }
  async function checkLost(deadline, pending, failure, inventoryTask) {
    if (!state.lostPage) return;
    async function check(row) {
      const arn = row.arn ?? await lookup(row);
      const task = (arn && (await describe([arn]))[0]) ?? await inventoryTask?.(row.id,arn ?? row.token);
      if (task?.lastStatus === 'STOPPED') return state.updateLost(row,null);
      const expired = now()-row.confirmedAt >= retainLostMs;
      const second = row.absentSince !== undefined && now()-row.absentSince >= recheckMs;
      // Token inventory can identify a returned task before DescribeTasks sees it.
      const listed = !row.arn ? arn : !task && (row.pending ? second : expired) && await lookup(row);
      if (task || listed) {
        pending(row.id);
        if (!task && listed !== arn) throw new Error('Unexpected task for retired employee launch');
        return stopLost(row,task ?? {taskArn:arn});
      }
      if (!row.pending) {
        if (expired) await state.updateLost(row,null);
      } else if (!second) {
        pending(row.id);
        if (row.absentSince === undefined) await state.updateLost(row,{...row,absentSince:now()});
      } else {
        const next = {...row,pending:false,confirmedAt:now()};
        delete next.absentSince;
        if (!await state.updateLost(row,next)) pending(row.id);
      }
    }
    let cursor;
    do {
      const page = await state.lostPage(cursor);
      for (let i=0; i<page.items.length; i+=8) {
        if (Date.now() >= deadline) return failure();
        await Promise.all(page.items.slice(i,i+8).map(async row => {
          try { await check(row); }
          catch { failure(row.id); }
        }));
      }
      cursor = page.cursor;
    } while (cursor);
  }

  async function reconcile(id, { stoppedArn, allowLaunch = true, inventoryTask } = {}) {
    const lock = await state.lock(id, now());
    if (!lock) return 'busy';
    let empty = !lock.run;
    async function save(value) {
      await state.save(id, lock.lease, value);
      empty = !value;
    }
    try {
      const [company, profile] = await Promise.all([state.company(), store.employee(id)]);
      if (!profile && !lock.run) return 'absent';
      // A retained private binding can outlive its directory row. Drain that exact
      // launch as inactive before an empty installation is retired or commissioned.
      const employee = profile ?? { desiredState: 'fired' };
      let run = lock.run;
      if (!run && employee.taskArn) run = {arn:employee.taskArn,generation:employee.taskGeneration,stage:'stopping'};
      const active = allowed(company) && employee.desiredState === 'active';
      const revision = company?.deployment?.revision;
      const current = run?.generation === employee.generation && run?.revision === revision && run?.epoch === company?.epoch;
      const arn = run?.arn ?? employee.taskArn;
      if (stoppedArn && stoppedArn !== arn) return 'stale';
      const bind = taskArn => store.bindEmployeeTask({agentId:id,generation:employee.generation,taskArn,lease:lock.lease});

      function retry(previous, definitive) {
        const failures = (previous.failures ?? 0) + 1;
        const stage = definitive ? 'backoff' : 'launching';
        const next = { ...previous, failures, stage, retryAt: now() + Math.min(900_000, 15_000 * 2 ** (failures - 1)) };
        if (definitive) {
          delete next.arn;
          delete next.capability;
          delete next.healthySince;
          delete next.overdueSince;
          delete next.absentSince;
        }
        return next;
      }

      async function failedAttempt(previous, definitive) {
        const next = retry(previous,definitive);
        await save(next);
        operationFailure('factory.reconcile',{agentId:id,action:'retry',attempt:next.failures,outcome:'error'});
        await store.recordPlacementStatus(id,previous.generation,definitive ? 'Retrying employee task' : 'Verifying employee task placement');
        return next.stage;
      }

      async function visible() {
        if (run.absentSince !== undefined) {
          run = {...run};
          delete run.absentSince;
          await save(run);
        }
      }

      async function missing() {
        const second = run.absentSince !== undefined && now()-run.absentSince >= recheckMs;
        if (second && arn && await lookup(run)) {
          await visible();
          if (!active || !current || run.stage === 'stopping') await stop(arn);
          return 'verifying';
        }
        const pulse = await store.getPulse?.(id);
        if (currentPulse(employee,pulse) && pulse.taskArn === arn && pulse.generation === run.generation &&
            (pulse.at >= run.absentSince || pulseStatus(employee,pulse,now()) !== 'overdue')) {
          await visible();
          return 'verifying';
        }
        if (run.absentSince === undefined) {
          const absent = {...run,absentSince:now()};
          if (!arn) absent.stage = 'blocked';
          if (run.stage !== 'stopping') delete absent.overdueSince;
          await save(absent);
        }
        if (!second) return 'verifying';
        const next = active && current ? retry(run,true) : null;
        if (!await state.fenceMissing(id,lock.lease,run,profile,pulse,next,now())) {
          await visible();
          return 'verifying';
        }
        empty = !next;
        if (!next) return active ? 'deferred' : 'inactive';
        await store.recordPlacementStatus(id,run.generation,'Retrying employee task');
        return 'backoff';
      }

      if (arn) {
        const task = stoppedArn ? { lastStatus: 'STOPPED' } : (await describe([arn]))[0] ?? await inventoryTask?.(id,arn);
        if (!task) return await missing();
        await visible();
        if (task.lastStatus === 'STOPPED') {
          if (employee.taskArn === arn && !await store.clearEmployeeTask({agentId:id,
            generation:run.generation,taskArn:arn})) return 'verifying';
          if (active && current && (run.stage !== 'stopping' || run.overdueSince !== undefined)) {
            return await failedAttempt({ ...run, failures: run.healthySince && now() - run.healthySince >= stableRuntime ? 0 : run.failures }, true);
          }
          await save(null);
          run = null;
        } else if (!active || !current || run.stage === 'stopping') {
          if (task.desiredStatus !== 'STOPPED') await stop(arn);
          const stopping = { ...run, arn, stage: 'stopping', generation: run?.generation ?? employee.taskGeneration ?? employee.generation };
          delete stopping.absentSince;
          await save(stopping);
          return 'stopping';
        } else {
          if (employee.taskArn !== arn && !await bind(arn)) {
            await stop(arn);
            await save({ ...run, stage: 'stopping' });
            return 'stopping';
          }
          if (task.lastStatus !== 'RUNNING' || task.desiredStatus === 'STOPPED') return 'starting';
          const pulse = await store.getPulse?.(id);
          const taskBoundAt = Math.max(employee.taskBoundAt ?? run.startedAt ?? now(), task.startedAt?.getTime?.() ?? 0);
          const health = pulseStatus({...employee,taskArn:arn,taskBoundAt},pulse,now());
          if (health === 'overdue') {
            if (run.overdueSince === undefined) {
              const overdue = { ...run, overdueSince:now() };
              delete overdue.healthySince;
              await save(overdue);
              operationFailure('factory.reconcile', {agentId:id,action:'retry',reason:'expired'});
            } else if (now() - run.overdueSince >= recheckMs) {
              const stopping = { ...run, arn, stage:'stopping' };
              delete stopping.capability;
              delete stopping.absentSince;
              if (await state.fenceExpired(id,lock.lease,stopping,pulse)) {
                operationFailure('factory.reconcile', {agentId:id,action:'stop',reason:'expired'});
                await stop(arn);
                return 'stopping';
              }
            }
            return 'verifying';
          }
          if (health === 'starting') return 'starting';
          if (!run.healthySince || run.overdueSince !== undefined) {
            const healthy = { ...run, healthySince:now() };
            delete healthy.overdueSince;
            await save(healthy);
          }
          return 'running';
        }
      }

      if (run?.token && !run.arn && (!current || !active || run.stage === 'blocked' || now() - run.startedAt >= replayWindow)) {
        // Reconcile an uncertain RunTask by its private launch ID. Never replay an
        // old client token past ECS's deduplication window or start after a pause.
        if (['launching', 'blocked'].includes(run.stage) && run.capability) {
          const foundArn = await lookup(run) ?? (await inventoryTask?.(id,run.token))?.taskArn;
          if (foundArn) {
            await visible();
            await save({ ...run, arn: foundArn, stage: active && current ? 'started' : 'stopping' });
            if (active && current && await bind(foundArn)) return 'starting';
            await stop(foundArn);
            return 'stopping';
          }
          if (!active || !current || now()-run.startedAt >= replayWindow) return await missing();
          run = { ...run, stage:'launching' };
        }
        if (!current || !active) { await save(null); run = null; }
      }
      if (!active) return 'inactive';
      if (run?.stage === 'blocked') {
        if (run.capability) return 'blocked';
        // Older releases stopped retrying confirmed placement failures permanently.
        run = { ...run, stage: 'backoff' };
      }
      if (run?.retryAt > now()) return 'backoff';
      if (!allowLaunch) return 'deferred';
      if (!run || run.stage === 'backoff') {
        run = { generation: employee.generation, revision, epoch: company.epoch, token: randomUUID(), capability: randomBytes(32).toString('base64url'),
          startedAt: now(), failures: run?.failures ?? 0, stage: 'launching',
          ...(config.employeeTaskLabel && { taskName: config.employeeTaskLabel + '-' + (employee.handle ?? id) }) };
      }
      // The disabled-company transaction fences every launch, including replays of
      // ambiguous calls. The durable intent exists before ECS can see the request.
      if (!await state.recordLaunch(id, lock.lease, run, company)) return 'deferred';
      empty = false;
      const params = company.deployment;
      const identity = { AGENT_ID: id, EMPLOYEE_GENERATION: String(run.generation), PEROTTINO_COMPANY_EPOCH: String(run.epoch),
        PEROTTINO_EMPLOYEE_CAPABILITY: run.capability };
      let result;
      try {
        result = await call(new RunTaskCommand({ cluster: params.clusterArn, taskDefinition: params.taskDefinitionArn,
          launchType: 'FARGATE', platformVersion: '1.4.0', count: 1, startedBy: run.token, clientToken: run.token,
          group: 'employee-' + id, enableECSManagedTags: true, propagateTags: 'TASK_DEFINITION',
          ...(run.taskName && { tags: [{ key: 'Name', value: run.taskName }] }),
          networkConfiguration: { awsvpcConfiguration: { subnets: params.subnets, securityGroups: [params.securityGroupId], assignPublicIp: 'ENABLED' } },
          overrides: { containerOverrides: [{ name: 'worker', environment: Object.entries(identity).map(([name, value]) => ({ name, value })) }] } }));
      } catch (error) {
        // A transport timeout can follow successful placement. A definite client
        // rejection can be retried after backoff with a new launch intent.
        const status = error?.$metadata?.httpStatusCode;
        const definitive = status >= 400 && status < 500 && status !== 408 && status !== 409;
        return await failedAttempt(run, definitive);
      }
      const newArn = result.tasks?.[0]?.taskArn;
      if (!newArn) return await failedAttempt(run, true);
      await save({ ...run, arn: newArn, stage: 'started' });
      const fresh = await state.company();
      if (!allowed(fresh) || fresh.deployment.revision !== revision || fresh.epoch !== run.epoch ||
          !await bind(newArn)) {
        await stop(newArn);
        await save({ ...run, arn: newArn, stage: 'stopping' });
        return 'stopping';
      }
      return 'starting';
    } finally {
      await state.unlock(id, lock.lease, empty);
    }
  }

  async function repair({ budgetMs = 180_000, publish = true } = {}) {
    const deadline = Date.now() + budgetMs;
    const company = await state.company();
    if (!company) return;
    let failed = 0;
    async function finishRoster() {
      try { await store.finishRetirement?.(); }
      catch { failed++; operationFailure('factory.reconcile',{action:'retry'}); }
    }
    const roster = finishRoster();
    async function repairEmployees() {
      await roster;
      if (!allowed(company)) {
        // Include private runs whose directory rows are already gone.
        const result = await drain({deadline});
        if (result.incomplete) throw new Error('Company shutdown needs retry.');
        return;
      }
      let cursor = company.cursor;
      do {
        const page = await store.employeePage({ cursor, limit: maxPage });
        for (const employee of page.employees) {
          if (Date.now() >= deadline) {
            await state.advance(company, cursor);
            return;
          }
          try {
            await reconcile(employee.id);
          } catch (error) {
            failed++;
            operationFailure('factory.reconcile', { agentId: employee.id, action: 'retry',
              httpStatus: error?.$metadata?.httpStatusCode });
          }
          // Resume after the last attempt, even on error. The next sweep wraps
          // back to failed IDs with their original durable launch intents.
          cursor = 'AGENT#' + employee.id;
        }
        cursor = page.cursor;
        await state.advance(company, cursor);
      } while (cursor);
    }
    async function repairFiles() {
      if (!publish || !adapters?.blobs || !recordsFor) return;
      await createCompanyFiles({ records: recordsFor(), blobs: adapters.blobs, employee: id => store.employee(id) }).repair();
    }
    async function repairHistory() {
      if (!publish || !recordsFor) return;
      await roster;
      await repairRetirements(recordsFor(),store);
    }
    // Keep projections and retirement receipts out of the employee lifecycle.
    const [employees, files, retirements, lost] = await Promise.allSettled([repairEmployees(),repairFiles(),repairHistory(),
      allowed(company) && checkLost(deadline,()=>{},()=>{ failed++; })]);
    if (files.status === 'rejected' || retirements.status === 'rejected')
      operationFailure('factory.reconcile', { action: 'retry', reason: 'store' });
    if (employees.status === 'rejected') throw employees.reason;
    if (lost.status === 'rejected') throw lost.reason;
    if (failed) throw new Error('Employee reconciliation needs retry for ' + failed + ' employee(s).');
  }

  // Use live cluster inventory to drain even when there are many historical fired
  // employees. Both the employee group and the factory's launch ID/ARN must match.
  async function drain({ confirm = false, deadline = Date.now() + 180_000 } = {}) {
    // Pause returns pending while any known task is unresolved. Deletion also
    // waits here because neither the event rule nor the factory will survive.
    for (let round = 0; round < 26; round++) {
      let pending = false, incomplete = false;
      const unconfirmed = new Set(), observed = new Map();
      const waiting = id => { pending = true; unconfirmed.add(id); };
      const expired = () => Date.now() >= deadline;
      const failure = id => {
        incomplete = true;
        if (id) unconfirmed.add(id);
        operationFailure('factory.reconcile',{...(id && {agentId:id}),action:'stop',outcome:'error'});
      };
      async function each(items, idOf, attempt) {
        for (let i = 0; i < items.length; i += 8) {
          if (expired()) { failure(); return; }
          await Promise.all(items.slice(i,i+8).map(async item => {
            try { await attempt(item); }
            catch { failure(idOf(item)); }
          }));
        }
      }
      // The two sources are independent. A failed run lookup must not prevent
      // the inventory pass, or a single failed StopTask hide the next page.
      async function runs() {
        const checked = new Set();
        async function check(id) {
          checked.add(id);
          const status = await reconcile(id, {allowLaunch:false,inventoryTask});
          if (!['inactive','absent'].includes(status)) waiting(id);
        }
        let cursor;
        do {
          if (expired()) { failure(); return; }
          const page = await state.runPage(cursor);
          await each(page.ids, id => id, check);
          cursor = page.cursor;
        } while (cursor);
        // A directory binding on its own is still evidence of ownership.
        if (store.employeePage) do {
          if (expired()) { failure(); return; }
          const page = await store.employeePage({cursor,limit:30});
          const orphaned = page.employees.filter(e=>e.taskArn && !checked.has(e.id));
          await each(orphaned,e=>e.id,e=>check(e.id));
          cursor = page.cursor;
        } while (cursor);
      }
      async function inventory() {
        let nextToken;
        do {
          if (expired()) { failure(); return; }
          let response;
          try { response = await call(new ListTasksCommand({ cluster: config.clusterArn, maxResults: 100, nextToken })); }
          catch (error) { if (error.name === 'ClusterNotFoundException') return; throw error; }
          nextToken = response.nextToken;
          if (!Array.isArray(response.taskArns)) { failure(); continue; }
          if (!response.taskArns.length) continue;
          let tasks;
          try { tasks = await describe(response.taskArns); }
          catch { failure(); continue; }
          if (tasks.length !== response.taskArns.length) {pending = true; failure();}
          const owned = tasks.filter(task => task.lastStatus !== 'STOPPED' && task.group?.startsWith('employee-')
            && idFormat.test(task.group.slice('employee-'.length)));
          if (owned.length !== tasks.filter(t=>t.lastStatus !== 'STOPPED').length) failure();
          const idOf = task => task.group.slice('employee-'.length);
          await each(owned, idOf, async task => {
            observed.set(task.taskArn,task);
            if (task.startedBy) observed.set(task.startedBy,task);
            const [run,company] = await Promise.all([state.run(idOf(task)),state.company()]);
            if (allowed(company)) return; // An owner may already have resumed.
            if (run && (run.arn === task.taskArn || (run.token && run.token === task.startedBy))) {
              waiting(idOf(task));
              if (task.desiredStatus !== 'STOPPED') await stop(task.taskArn);
            } else {
              const lost = await state.lost?.(task.taskArn,task.startedBy);
              if (lost?.id !== idOf(task)) return failure();
              waiting(lost.id);
              await stopLost(lost,task);
            }
          });
        } while (nextToken);
      }
      // A slow directory partition must leave the inventory path time to act.
      // ECS StopTask is safe to retry for the same exact task ARN.
      const listing = (async()=>{
        if (!allowed(await state.company())) await inventory();
      })();
      // Reconcile contradictory results within this sweep. A second inventory
      // sighting wins over a direct MISSING, even if the stop was just accepted.
      async function inventoryTask(id,key) {
        await listing;
        const task = observed.get(key);
        if (task?.group === 'employee-'+id) return task;
      }
      const attempts=await Promise.allSettled([runs(),checkLost(deadline,waiting,failure,inventoryTask),listing]);
      if(attempts.some(attempt=>attempt.status==='rejected')) failure();
      if (!confirm || (!pending && !incomplete)) return {incomplete,pending,unconfirmed:[...unconfirmed].sort()};
      if (Date.now()+5_000 >= deadline) break;
      await sleep(5_000);
    }
    throw new Error('Employee shutdown is not yet verified');
  }

  async function custom(event, context) {
    const result = { StackId: event.StackId, RequestId: event.RequestId, LogicalResourceId: event.LogicalResourceId,
      PhysicalResourceId: event.PhysicalResourceId ?? event.StackId + '/' + event.LogicalResourceId, NoEcho: false };
    try {
      if (!['Create', 'Update', 'Delete'].includes(event.RequestType)) throw new Error('Unknown CloudFormation operation');
      const enabled = event.RequestType !== 'Delete';
      if (enabled && event.ResourceProperties?.TaskDefinitionArn !== config.taskDefinitionArn) throw new Error('Task definition mismatch');
      const bootstrapSetting=event.ResourceProperties?.BootstrapCEO;
      if (enabled && bootstrapSetting!==undefined && ![true,false,'true','false'].includes(bootstrapSetting))
        throw new Error('Invalid CEO bootstrap setting');
      const bootstrapCeo=bootstrapSetting!==false && bootstrapSetting!=='false';
      const company = await state.configure({ stackId: event.StackId, requestId: event.RequestId, enabled,bootstrapCeo,
        create: event.RequestType === 'Create', deployment: enabled ? deployment(config) : undefined,
        employeeLimit: enabled ? config.employeeLimit : undefined });
      if (!enabled && company && !company.enabled) {
        const available = context?.getRemainingTimeInMillis?.() ?? 200_000;
        await drain({ confirm: true, deadline: Date.now() + Math.min(180_000, available - 25_000) });
      }
      if (enabled && allowed(company)) {
        const initialBootstrap=event.RequestType==='Create' && company.bootstrapRequestId===event.RequestId;
        const ceo=initialBootstrap
          ? await store.ensureCEO({bootstrapRequestId:event.RequestId}) : await store.employee(await store.ceoId());
        if(ceo && adapters?.blobs && recordsFor) await createCompanyFiles({records:recordsFor(),blobs:adapters.blobs,employee:id=>store.employee(id)}).ensureSoul(ceo);
        if (initialBootstrap && ceo?.desiredState === 'active') {
          const status = await reconcile(ceo.id);
          if (!['starting', 'running'].includes(status)) throw new Error('CEO launch not accepted');
        } else await repair({publish:false});
      }
      result.Status = 'SUCCESS';
    } catch {
      result.Status = 'FAILED';
      result.Reason = 'Factory could not apply the requested lifecycle change. Check the scoped deployment and durable employee state.';
    }
    await respond(event, result);
  }

  async function lifecycle(actor, op, input, common, company) {
    if (!requestFormat.test(input.requestId ?? '')) reject(400, 'INVALID_REQUEST');
    let employee;
    if (op === 'hire') {
      if (typeof input.role !== 'string' || !input.role.trim() || input.role.length > 120 ||
          (input.assignment !== undefined && (typeof input.assignment !== 'string' || input.assignment.length > 4000)))
        reject(400, 'INVALID_HIRE');
      for (let i = 0; i < 3; i++) {
        try {
          employee = await store.hireEmployee({ ...common, requestId: input.requestId, ...generatedIdentity(actor,input.requestId,i),
            generatedIdentity:true, role:input.role.trim(), ...(input.assignment && { assignment:input.assignment }), maxEmployees:company.employeeLimit });
          break;
        } catch (error) { if (error.code !== 'EMPLOYEE_IDENTITY_TAKEN' || i === 2) throw error; }
      }
    } else {
      const desiredState = { pause:'paused', resume:'active', fire:'fired' }[op];
      if (!desiredState || !idFormat.test(input.agentId ?? '')) reject(400,'INVALID_EMPLOYEE');
      employee = await store.setEmployeeState({ ...common, requestId:input.requestId, agentId:input.agentId, desiredState, expectedEmployeeIds:input.expectedEmployeeIds });
    }
    // All directory writes have committed before stopping any task. Schedule
    // every affected employee even when another stop fails or is already busy.
    const placement = op === 'fire' ? undefined : await reconcile(employee.id);
    if (op === 'fire') {
      const ids = employee.affected ?? [employee.id];
      for (let i=0;i<ids.length;i+=8) {
        await Promise.all(ids.slice(i,i+8).map(async id=>{
          try { await reconcile(id); }
          catch { operationFailure('factory.reconcile',{agentId:id,action:'retry'}); }
        }));
      }
    }
    const result = publicEmployee(employee);
    if (employee.desiredState === 'active') {
      if (placement === 'starting' || placement === 'running') result.runtimeStatus = 'Task registered';
      else if (placement === 'backoff') result.runtimeStatus = 'Retrying employee task';
      else if (['verifying','launching','blocked'].includes(placement)) result.runtimeStatus = 'Verifying employee task placement';
      else result.runtimeStatus = 'Starting employee task';
    }
    return { employee:result };
  }
  async function companyOperation(actor,event,common,company) {
    const { op, input = {} } = event.command ?? {};
    if (!recordsFor || typeof op !== 'string' || !/^[a-z][a-z.]{0,63}$/.test(op)) reject(400,'INVALID_REQUEST');
    const records = recordsFor(common.binding, company?.version);
    // All work and queue queries in this one authorized broker command share its run boundary.
    let runSnapshot;
    const service = createCompanyService({ records, store, adapters, reorgContext:common,
      operations:actor==='owner' ? {
        status:()=>({enabled:company?.enabled===true,suspended:company?.suspended===true,version:company?.version,
          runtime:process.env.PEROTTINO_OWNER_RUNTIME ?? 'legacy',release:process.env.PEROTTINO_RELEASE,
          integrations:JSON.parse(process.env.PEROTTINO_INTEGRATIONS ?? '{}')}),
        async setSuspended({requestId,suspended,expectedVersion}) {
          if(!suspended && company?.suspended && (await state.loadStopPending()).size)
            reject(409,'SHUTDOWN_PENDING');
          const updated=await state.suspend('portal:'+requestId,suspended,expectedVersion);
          if(updated.suspended!==suspended) reject(409,'COMPANY_STATE_CHANGED');
          // Keep the HTTP response within the owner gateway timeout. Scheduled repair
          // continues a partial drain. The UI distinguishes the gate from compute.
          if(suspended) {
            const result=await drain({deadline:Date.now()+10_000});
            return {suspended,pending:Boolean(result.incomplete || result.pending)};
          }
          await repair({budgetMs:10_000,publish:false});
          return {suspended};
        },
      } : undefined, employeeLimit:company?.employeeLimit ?? config?.employeeLimit,
      getRun:() => runSnapshot ??= currentCompanyRun(store),
      loadStopPending: actor === 'owner' && company?.suspended ? state.loadStopPending : undefined,
      heartbeat: data => store.recordPulse(common.binding,data,company.version),
      control: async (_actor, command, args, permit) => {
        if (!allowed(company) && command === 'employee.hire') reject(409,'COMPANY_SUSPENDED');
        // Managers send instructions directly to the new employee after hiring.
        const {role,agentId,requestId,expectedEmployeeIds} = args;
        return lifecycle(actor,command.slice(9),{role,agentId,requestId,expectedEmployeeIds},{...common,governancePermit:permit},company);
      } });
    const run = () => withEmployeeTurn(actor,event.turnId,()=>service.execute(actor,op,input));
    const quiet = ['worker.pulse','worker.poll','worker.heartbeat','worker.peek','worker.renew',
      'worker.checkpoint.save','worker.checkpoint.load','directory','directory.self','company.overview','journal.get','journal.guidance'].includes(op) ||
      (!op.startsWith('admin.') && /\.(?:list|get|status|history)$/.test(op));
    const result = quiet ? await run() : await withSpan(op.startsWith('admin.') ? 'company.admin_read' : 'company.command',
      {command:op,agentId:actor,taskId:input.taskId,goalId:input.goalId,projectId:input.projectId,
        conversationId:input.conversationId,buildId:input.buildId},run,{parent:event.trace});
    return {ok:true,result};
  }
  async function handleOwner(event) {
    if (!requestFormat.test(event?.requestId ?? '')) reject(400, 'INVALID_REQUEST');
    if (event.operation === 'company') return companyOperation('owner',event,{callerId:'owner'},await state.company());
    if (event.operation==='commission-ceo') {
      if(Object.keys(event).some(k=>!['operation','requestId','trace'].includes(k))) reject(400,'INVALID_REQUEST');
      const id=await state.commissionCeo(event.requestId);
      const employee=await store.employee(id);
      if(!employee) reject(409,'COMMISSION_RETIRED');
      const company=await state.company();
      if(allowed(company) && employee.desiredState==='active') {
        if(adapters?.blobs && recordsFor) await createCompanyFiles({records:recordsFor(),blobs:adapters.blobs,employee:id=>store.employee(id)}).ensureSoul(employee);
        await reconcile(employee.id);
      }
      return {ok:true,employee:publicEmployee(await store.employee(id) ?? employee),suspended:company.suspended};
    }
    if (['pause-company', 'resume-company'].includes(event.operation)) {
      const company = await state.suspend(event.requestId, event.operation === 'pause-company');
      if (company.suspended) {
        const { incomplete, pending, unconfirmed } = await drain({deadline:Date.now()+35_000});
        if (incomplete || pending) return {ok:false,status:503,code:'COMPANY_STOPS_PENDING',suspended:true,unconfirmed};
      } else await repair({budgetMs:25_000,publish:false});
      return { ok: true, suspended: company.suspended };
    }
    if (!['pause','resume','fire'].includes(event.operation)) reject(400,'INVALID_REQUEST');
    return {ok:true,...await lifecycle('owner',event.operation,event,{callerId:'owner'})};
  }
  async function handleManager(event) {
    if (!requestFormat.test(event?.requestId ?? '') || !idFormat.test(event.callerId ?? '') ||
        !['hire','fire','company'].includes(event.operation)) reject(400,'INVALID_REQUEST');
    const [company, caller, run] = await Promise.all([state.company(), store.employee(event.callerId), state.run(event.callerId)]);
    if (!allowed(company) || !run?.capability || run.epoch !== company.epoch ||
        run.revision !== company.deployment?.revision || !['launching','started'].includes(run.stage) ||
        caller?.desiredState !== 'active' || (event.operation !== 'company' && !caller.canHire) ||
        caller.generation !== event.generation || run.generation !== event.generation ||
        typeof event.taskArn !== 'string' || !event.taskArn || typeof event.capability !== 'string' ||
        event.capability.length !== run.capability.length || !timingSafeEqual(hash(event.capability),hash(run.capability)))
      reject(403,'MANAGER_DENIED');
    if (run.arn && run.arn !== event.taskArn || caller.taskArn && caller.taskArn !== event.taskArn) reject(403,'MANAGER_DENIED');
    if (!run.arn || !caller.taskArn) reject(503,'BINDING_PENDING');
    if (caller.taskGeneration !== event.generation) reject(403,'MANAGER_DENIED');
    const binding = {agentId:caller.id,generation:caller.generation,taskArn:caller.taskArn};
    const common = {callerId:caller.id,binding,companyGate:true,companyVersion:company.version};
    if (event.operation === 'company') return companyOperation(caller.id,event,common,company);
    if (recordsFor) reject(400,'USE_COMPANY_COMMAND');
    return {ok:true,...await lifecycle(caller.id,event.operation,event,common,company)};
  }
  async function safeAction(operation, event) {
    try { return await operation(event); }
    catch (error) {
      const status = [400, 403, 404, 409, 429].includes(error.status) ? error.status : 503;
      return { ok: false, status, ...browserOutcome(error), ...(event?.operation === 'company' && status !== 503 && {message:error.message}), code: (status !== 503 || error.code === 'BINDING_PENDING') && /^[A-Z_]{2,60}$/.test(error.code ?? '') ? error.code : 'FACTORY_ACTION_FAILED' };
    }
  }
  return {
    owner: event => safeAction(handleOwner, event), manager: event => safeAction(handleManager, event), repair,
    async handler(event, context) {
      if (event?.RequestType && event.StackId && event.RequestId && event.LogicalResourceId) return custom(event, context);
      if (event?.source === 'aws.events' && event['detail-type'] === 'Scheduled Event') return repair();
      const d = event?.detail;
      if (event?.source === 'aws.ecs' && d?.lastStatus === 'STOPPED' && d.clusterArn === config.clusterArn
          && typeof d.taskArn === 'string' && d.group?.startsWith('employee-')) {
        const id = d.group.slice('employee-'.length);
        if (idFormat.test(id)) {
          const result = await reconcile(id, { stoppedArn: d.taskArn });
          if (result === 'stale' || result === 'absent') {
            const lost = await state.lost?.(d.taskArn,d.startedBy);
            if (lost?.id === id && (!lost.arn || lost.arn === d.taskArn)) await state.updateLost(lost,null);
          }
          return result;
        }
      }
      throw new Error('Unrecognized factory event');
    },
  };
}

let instance;
function factory() {
  if (!instance) {
    const { PEROTTINO_STATE_TABLE: tableName, PEROTTINO_CLUSTER_ARN: clusterArn, PEROTTINO_TASK_DEFINITION_ARN: taskDefinitionArn,
      PEROTTINO_PUBLIC_SUBNET_IDS, PEROTTINO_SECURITY_GROUP_ID: securityGroupId, PEROTTINO_EMPLOYEE_LIMIT } = process.env;
    const employeeLimit = Number(PEROTTINO_EMPLOYEE_LIMIT ?? maxCompanyEmployees);
    if (!isValidEmployeeLimit(employeeLimit)) throw new Error('Invalid employee limit');
    const client = DynamoDBDocumentClient.from(new DynamoDBClient({maxAttempts:3}));
    const store = createCloudStore({tableName,client,resident:true});
    instance = createEmployeeFactory({ store, adapters:hostedAdapters(), state:createFactoryState({tableName}),
      ...(process.env.PEROTTINO_FOUNDATIONS === '1' && {recordsFor:(binding,version) =>
        makeDynamoRecords({tableName,client,conditions:binding ? store.foundationGuards(binding,version) : []})}),
      ecs: new ECSClient({ maxAttempts: 2 }), config: { clusterArn, taskDefinitionArn, securityGroupId, employeeLimit,
        employeeTaskLabel: process.env.PEROTTINO_EMPLOYEE_TASK_LABEL, subnets: PEROTTINO_PUBLIC_SUBNET_IDS?.split(',') } });
  }
  return instance;
}
export async function handler(event, context) {
  try {
    if (event?.source === 'aws.events') {
      try { return await factory().handler(event,context); }
      catch (error) { operationFailure('work.failure',{reason:'store',outcome:'error'}); throw error; }
    }
    return await withSpan('factory.reconcile',{},() => factory().handler(event,context));
  }
  finally { await flushTelemetry(); }
}
async function command(handler,event) {
  try { return await factory()[handler](event); }
  finally { await flushTelemetry(); }
}
export const owner = event => command('owner',event);
export const manager = event => command('manager',event);
