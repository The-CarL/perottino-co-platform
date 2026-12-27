import { recordPresentation, priorReplies } from './inbox-observation.mjs';
import {currentPulse, pulseStatus} from './employee-pulse.mjs';
import { activityTimeline, recordNativeActivity } from './company-activity.mjs';
import { companyCommunications, readCompanyMessage } from './company-communications.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { createConversations } from './conversations.mjs';
import { inboxChannels, residentInbox } from './resident-inbox.mjs';
import { employeeNotebook, workspaceCheckpoint } from './employee-checkpoint.mjs';
import { createAgenda } from './company-agenda.mjs';
import { createWork } from './company-work.mjs';
import { currentCompanyRun, inCompanyRun } from './company-run.mjs';
import { makeCompanyJournal, terminalReceiptWrites } from './company-journal.mjs';
import { directoryHealth, pollChannel } from './inbox-health.mjs';
import { finishRetirementEffects } from './retirement.mjs';
import { eventRows, validGuidance } from './company-events.mjs';

import { createCompanyCosts } from './company-costs.mjs';
import { createCompanyFiles } from './company-files.mjs';
import { modelPricingStatus,profilesOn,readModelRates } from './model-rates.mjs';
import { createOperations } from './owner-operations.mjs';
import { createSettings } from './company-settings.mjs';
import { createKnowledge } from './company-knowledge.mjs';
import { createGovernance } from './company-governance.mjs';
import { executeBoard } from './company-board.mjs';
import { executeReorg } from './company-reorg.mjs';
import { handoffDirection } from './reorg-direction.mjs';
import { createCompanyMail } from './company-mail.mjs';
import { createMailAttachments } from './mail-attachments.mjs';
import { createPayments } from './company-payments.mjs';
import { createProjects } from './company-projects.mjs';
import { isChiefExecutive } from './executive.mjs';

function problem(status, message) { return Object.assign(new Error(message), { status }); }
function requireOwner(actor) { if (actor !== 'owner') throw problem(403, 'Owner access required.'); }
function requireAgent(actor) { if (actor === 'owner') throw problem(403, 'Employee access required.'); }
function uniqueRequest(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(value)) throw problem(400, 'Supply a unique requestId.');
  return value;
}
function paging(input) {
  const { limit = 40, after } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
      (after !== undefined && (typeof after !== 'string' || !after.length || after.length > 256))) throw problem(400, 'Invalid page.');
  return { limit, ...(after && { after }) };
}
function value({ pk, sk, version, ...rest }) { return rest; }
function profile(row) {
  if (!row) throw problem(404, 'Employee not found.');
  const { id, name, handle, role, managerId, desiredState = 'active' } = row;
  const activeStatus = row.taskArn ? 'Task registered' : row.taskArn === null ? 'Starting employee task' : 'Active';
  return { id, name, handle, role, managerId: managerId ?? null, isCeo:isChiefExecutive(row), canHire: desiredState === 'active', desiredState,
    runtimeStatus: row.runtimeStatus ?? (desiredState === 'active' ? activeStatus : desiredState) };
}

export function createCompanyService({ records, store, employeeLimit = store.employeeLimit, operations, control, heartbeat, loadStopPending, adapters = {}, reorgContext = {}, getRun = () => currentCompanyRun(store) }) {
  const employee = id => store.employee(id);
  const listEmployees = () => store.listEmployees ? store.listEmployees() : store.directory();
  const ceoId = () => store.ceoId ? store.ceoId() : 'ceo';
  const costs = createCompanyCosts({ records, employee, getRun, rateCard:adapters.rateCard, report:adapters.costReport });
  const conversations = createConversations({ records, employee, getRun });
  async function canReadSource(actor, source) {
    try { await conversations.execute(actor,'messages.get',source); return true; }
    catch (error) { if ([403,404].includes(error.status)) return false; throw error; }
  }
  const governance = createGovernance({records,store});
  const files = adapters.blobs && createCompanyFiles({records,blobs:adapters.blobs,employee,listEmployees});
  const settings = createSettings({records,employee,modelCatalog:adapters.modelCatalog,modelIds:adapters.modelIds ?? [process.env.PEROTTINO_BEDROCK_MODEL || 'us.openai.gpt-6-sol']});
  const ops=createOperations({records,operations,getRun,employeeLimit,rateCard:adapters.rateCard,
    readinessModels:async()=>settings.readinessModelIds(await listEmployees())});
  const mail = createCompanyMail({records,store,getRun,attachments:files && createMailAttachments(files),...adapters.mail,transport:adapters.mailTransport?.(records)});
  const inbox=residentInbox({conversations,mail,records});
  function checkLease(actor,source,token) {
    return (source.channel === 'chat' ? conversations : mail).checkLease(actor,source,token);
  }
  const agenda = createAgenda({records,employee,terminalReceiptWrites,checkLease,finishDelivery(actor,delivery,changes) {
    if (delivery.channel === 'chat') return conversations.finishWithAgenda(actor,delivery,
      changes({conversationId:delivery.conversationId,messageId:delivery.messageId}));
    return mail.finishWithAgenda(actor,{deliveryId:delivery.deliveryId,token:delivery.token,replyText:delivery.reply,
      deferral:delivery.deferral,turnInputAt:delivery.turnInputAt},changes);
  }});
  const work = createWork({ records, employee, ceoId, getRun, listEmployees, canReadSource, canUseMailSource:mail.canUseSource });
  const projects = createProjects({records,store,work,getRun,git:adapters.git,nativeAuthoring:adapters.nativeAuthoring});
  const payments=createPayments({records,projects,slots:adapters.paymentSlots});
  const knowledge = createKnowledge({records,employee,files,conversations,projects});
  const browser = adapters.browser?.({records,employee,ceoId,files});
  function directoryProfile(row) {
    const person=profile(row);
    return {...person,soulPath:'agents/'+person.handle+'/SOUL.md',
      email:person.handle+'@'+(adapters.mail?.domain ?? 'company.invalid')};
  }
  // A turn can outlive its owner guidance or delivery lease. Use the same
  // snapshots for the comparison and for the journal transaction conditions.
  async function decisionChecks(person,{id,source,expectedRevision,guidance}) {
    if (!validGuidance(guidance)) throw problem(400,'Invalid decision guidance.');
    const pk='agenda#'+person.id,sk='current';
    const [row,owner]=await Promise.all([records.get(pk,sk),settings.ownerSnapshot(person)]);
    if (!row?.activeTurn || row.activeTurnId!==id || row.revision!==expectedRevision ||
        Object.entries(row.activeTurn).some(([key,value])=>source?.[key]!==value))
      throw problem(409,'The active agenda turn has changed.');
    const lease=row.activeTurn.channel==='timer' ? null : await checkLease(person.id,row.activeTurn,source.token);
    // Restricted inbound mail has no SOUL in its context. Derive this from
    // the leased message, never from a worker-supplied null version.
    const soul=lease?.restricted ? null : await files?.soulSnapshot(person);
    if (lease && lease.expiresAt<=Date.now()) throw problem(409,'The delivery lease expired.');
    if (guidance.ownerVersion!==owner.ownerVersion || guidance.soulVersion!==(soul?.soulVersion ?? null)) return null;
    return [{pk,sk,expect:row.version,checkOnly:true,value:null},...owner.checks,
      ...(lease ? [lease.check] : []),...(soul ? [soul.check] : [])];
  }
  const journal = makeCompanyJournal({ records, decisionChecks });
  async function directory(pulses, actor) {
    const rows = store.listEmployees ? await store.listEmployees() : await Promise.all((await store.directory()).map(person => employee(person.id)));
    const hiringCapacity=governance.hiringCapacity(actor,rows,employeeLimit);
    const agents = rows.map(directoryProfile);
    if (pulses && store.getPulse) {
      for (let i = 0; i < rows.length; i += 16) {
        await Promise.all(rows.slice(i,i + 16).map(async (row, j) => {
          if (row.desiredState!=='active') return;
          let pulse;
          try {pulse=await store.getPulse(row.id);}
          catch {agents[i+j].pulseState='unavailable';return;}
          agents[i+j].pulseState=pulseStatus(row,pulse);
          if (currentPulse(row,pulse)) agents[i+j].lastPulseAt=new Date(pulse.at).toISOString();
        }));
      }
    }
    if (pulses) await directoryHealth(records,agents,rows,loadStopPending);
    return { agents, ...(hiringCapacity && {hiringCapacity}) };
  }
  async function activity(input) {
    const opts = paging(input);
    const run = await getRun();
    if (!run) return {events:[]};
    const page = await records.list('work-events',opts);
    // Event keys are newest first. Crossing the appointment ends this run's feed.
    const recent = page.items.filter(row => inCompanyRun(run,row.at));
    // A pre-upgrade event can be newer than its historical goal. Resolve each
    // legacy goal once per page so a later touch does not revive the old work.
    const oldGoalIds = [...new Set(recent.filter(row => run.startedAt && !row.runId && row.goalId).map(row => row.goalId))];
    const currentGoals = new Set(await Promise.all(oldGoalIds.map(async id => {
      const goal = await records.get('work:goals',id);
      return goal && inCompanyRun(run,goal.createdAt,goal.runId) ? id : null;
    })));
    const events = recent.filter(row => row.runId ? row.runId === run.id : !run.startedAt || !row.goalId || currentGoals.has(row.goalId));
    return {events:events.map(value), ...(recent.length === page.items.length && page.next && {next:page.next})};
  }
  async function memory(actor, op, input) {
    const { conversation } = await conversations.execute(actor, 'conversations.get', { conversationId: input.conversationId });
    const employeeId = actor === 'owner' ? input.employeeId : actor;
    if (!conversation.members.includes(employeeId) || employeeId === 'owner') throw problem(404, 'Employee memory unavailable.');
    const pk = 'conversation-memory#' + conversation.id + '#' + employeeId;
    if (op === 'memory.list') {
      const page = await records.list(pk, paging(input));
      return { memories: page.items.map(value), ...(page.next && { next: page.next }) };
    }
    if (op !== 'memory.save') throw problem(404, 'Unknown memory operation.');
    requireAgent(actor);
    const { text, sourceMessageId } = input;
    if (typeof text !== 'string' || !text.trim() || text.length > 4000) throw problem(400, 'Invalid memory.');
    await conversations.execute(actor, 'messages.get', { conversationId: conversation.id, messageId: sourceMessageId });
    const id = createHash('sha256').update(uniqueRequest(input.requestId)).digest('hex');
    const result = { id, employeeId, conversationId: conversation.id, sourceMessageId, text: text.trim(), createdAt: new Date().toISOString() };
    if (await records.transact([{ pk, sk: id, expect: null, value: result }, ...eventRows('memory.saved', {actor,conversationId:conversation.id}, pk+id)]))
      return { memory: result };
    const previous = await records.get(pk,id);
    if (previous?.text !== result.text || previous.sourceMessageId !== sourceMessageId) throw problem(409,'Memory request already used.');
    return { memory: value(previous) };
  }
  async function execute(actor, op, input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof op !== 'string' ||
        ['actor','callerId','capability','binding','__proto__','constructor','prototype'].some(key => Object.hasOwn(input,key)))
      throw problem(400,'Invalid company command.');
    const caller=actor==='owner' ? null : await employee(actor);
    if (actor !== 'owner' && caller?.desiredState !== 'active') throw problem(403,'Employee access denied.');
    if (op.startsWith('operations.')) {
      requireOwner(actor);
      return ops.execute(op,input);
    }
    if (op === 'telemetry.links') {
      requireOwner(actor);
      return {links:adapters.observability ?? null};
    }
    if (op.startsWith('board.')) return executeBoard({actor,op,input,records,store,getRun,projects,reorgContext});
    if (op.startsWith('reorg.')) return executeReorg({actor,op,input,records,store,getRun,reorgContext});
    if (op.startsWith('cost.')) return costs.execute(actor,op,input);
    if (op === 'directory' || op === 'directory.list') {
      const roster=await directory(actor === 'owner',caller?.id);
      if (actor==='owner' && operations) {
        roster.operations=await ops.status(roster.agents);
        if (roster.operations.local && roster.operations.suspended)
          for (const agent of roster.agents) if(agent.desiredState==='active')agent.health.compute='suspended';
      }
      // Directory discovery is optional. The report checks the grant again before reading AWS.
      if(actor!=='owner') roster.canReadAwsCosts=await costs.canRead(actor).catch(()=>false);
      return roster;
    }
    if (op === 'directory.self') { requireAgent(actor); const row = await employee(actor); if(files) await files.ensureSoul(row); return { employee: await directoryProfile(row) }; }
    if (op.startsWith('files.') || op==='soul.get') {
      if(!files) throw Object.assign(problem(503,'Corporate files storage unavailable.'),{code:'FILES_NOT_CONFIGURED'});
      return files.execute(actor,op,input);
    }
    if(op.startsWith('payment.')) return payments.execute(actor,op,input);
    if(op==='settings.get' && actor==='owner') {
      const current=await settings.execute(actor,op,input);
      const profiles=profilesOn((await readModelRates(records,adapters.rateCard)).rates);
      return {...current,unpriced:current.modelIds.filter(id=>modelPricingStatus(profiles[id])==='unpriced'),
        partiallyPriced:current.modelIds.filter(id=>modelPricingStatus(profiles[id])==='partial')};
    }
    if(op.startsWith('settings.')) return settings.execute(actor,op,input);
    if(op.startsWith('knowledge.')) return knowledge.execute(actor,op,input);
    if(op.startsWith('agenda.')) return agenda.execute(actor,op,input);
    if(op==='mail.release' || op==='deliveries.release') {
      requireAgent(actor);
      const release=await agenda.releaseWrites(actor,input.token);
      return (op==='mail.release' ? mail : conversations).releaseForPulse(actor,input,release);
    }
    if(op.startsWith('mail.')) return mail.execute(actor,op,input);
    if(op.startsWith('project.')) return projects.execute(actor,op,input);
    if(op.startsWith('browser.') && browser) {
      if(actor!=='owner' && ['browser.document','browser.open','browser.start','browser.act','browser.navigate','browser.input','browser.download'].includes(op) &&
        !(await settings.effective(actor,{})).settings.networkAccess) throw problem(403,'Network access is disabled for this employee.');
      return browser.execute(actor,op,input);
    }
    if (op === 'company.overview') {
      requireOwner(actor);
      const [roster, goals, tasks, feed] = await Promise.all([directory(true), work.execute(actor,'goal.list',{limit:100}),
        work.execute(actor,'task.list',{limit:100}), activity({limit:50})]);
      return { ...roster, goals:goals.goals, tasks:tasks.tasks, events:feed.events,
        more: { goals: Boolean(goals.next), tasks: Boolean(tasks.next), events: Boolean(feed.next) } };
    }
    if (op === 'admin.notebook') {
      requireOwner(actor);
      const {employeeId} = input;
      if (Object.keys(input).length!==1 || typeof employeeId!=='string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(employeeId))
        throw problem(400,'Supply an employee ID.');
      if (!await employee(employeeId)) throw problem(404,'Employee not found.');
      // A fixed projection prevents callers from browsing the employee's private archive.
      if (!await records.transact(eventRows('admin.notebook.read',{actor,employeeId},randomUUID())))
        throw problem(503,'Could not record access to the employee notebook.');
      return {notebook:await employeeNotebook(records,adapters.blobs,employeeId)};
    }
    if (op === 'admin.communications' || op === 'communications.list') {
      if (op === 'admin.communications') requireOwner(actor);
      return companyCommunications({actor,input,records,getRun,conversations,mail});
    }
    if (op === 'communications.read') return readCompanyMessage({actor,input,records,getRun,conversations,mail});
    if (op === 'admin.activity') {
      requireOwner(actor);
      const opts = paging(input);
      if (!await records.transact(eventRows('admin.activity_read',{actor},randomUUID()))) throw problem(503,'Could not record administrative access.');
      const page = await records.list('company-events',opts);
      return {events:page.items.map(value),...(page.next && {next:page.next})};
    }
    if (op === 'activity.timeline') return activityTimeline({actor,input,records,getRun,rateCard:adapters.rateCard});
    if (op === 'activity.record') return recordNativeActivity({actor,input,records});
    if (op === 'activity.list') { requireOwner(actor); return activity(input); }
    if (op.startsWith('employee.') && /^(hire|fire|pause|resume)$/.test(op.slice(9))) {
      uniqueRequest(input.requestId);
      if (op === 'employee.pause' || op === 'employee.resume') requireOwner(actor);
      // The assignment is part of the governed hire receipt and its first DM.
      // Keep it out of the older lifecycle API, which can create a legacy goal.
      const {assignment,...hireInput}=input;
      const perform=permit=>control(actor,op,op==='employee.hire' ? hireInput : input,permit);
      const { employee: affected } = op==='employee.hire' ? await governance.hire(actor,input,perform) :
        op==='employee.fire' ? await governance.fire(actor,input,perform) : await perform();
      if(op==='employee.hire' && files) await files.ensureSoul(await employee(affected.id));
      const kind = {hire:'hired',fire:'fired',pause:'paused',resume:'resumed'}[op.slice(9)];
      if (op==='employee.fire') {
        await finishRetirementEffects(records,store,actor,input.requestId);
      } else {
        const rows=eventRows('employee.'+kind,{actor,employeeId:affected.id,status:affected.desiredState},input.requestId);
        if (!await records.transact(rows) && !await records.get(rows[0].pk,rows[0].sk)) throw problem(503,'Retry the employee action.');
      }
      return { employee:await directoryProfile(affected) };
    }
    if (op.startsWith('memory.')) return memory(actor,op,input);
    if (op.startsWith('journal.')) {
      requireAgent(actor);
      // A native model turn can run for several minutes. Check the owner's
      // revisions again before accepting a choice from that earlier context.
      if (op === 'journal.guidance') return {stale:!(await decisionChecks(caller,input))};
      if (op === 'journal.get' && input.source !== undefined) {
        if (!/^[a-f0-9]{64}$/.test(input.id ?? '')) throw problem(400,'Invalid journal ID.');
        await agenda.begin(actor,input);
      }
      if (op === 'journal.fail' && ['plan','close','task','review','blocker'].includes(input.kind)) {
        const type = ['plan','close'].includes(input.kind) ? 'goal' : 'task';
        const resource = (await work.execute(actor,type+'.get',{[type+'Id']:input.workId}))[type];
        return journal.execute(actor,op,{...input,workId:resource.id});
      }
      return journal.execute(caller,op,input);
    }
    if (op === 'admin.unread') {
      requireOwner(actor);
      const {employeeIds:ids}=input;
      if (!Array.isArray(ids) || !ids.length || ids.length>12 || new Set(ids).size!==ids.length ||
          ids.some(id=>typeof id!=='string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || id==='owner'))
        throw problem(400,'Supply up to 12 employee IDs.');
      const people=await Promise.all(ids.map(employee));
      if (people.some(person=>!person || person.desiredState==='fired')) throw problem(404,'Employee unavailable.');
      if (!await records.transact(eventRows('admin.unread.read',{actor},randomUUID())))
        throw problem(503,'Could not record administrative access.');
      return {unread:await Promise.all(ids.map(async employeeId=>{
        const {unread,more,unavailable}=await inbox.peek(employeeId,undefined,people.find(person=>person.id===employeeId)?.managerId);
        return {employeeId,...unread,more,unavailable};
      }))};
    }
    if (op === 'worker.checkpoint.save' || op === 'worker.checkpoint.load') {
      requireAgent(actor);
      return workspaceCheckpoint(records,adapters.blobs,actor,op,input);
    }
    if (op === 'worker.presented') {
      requireAgent(actor);
      return recordPresentation(records,inbox,caller,input);
    }
    if (op === 'worker.peek') {
      requireAgent(actor);
      if (Object.keys(input).some(key=>key!=='channels')) throw problem(400,'Invalid personal inbox request.');
      return inbox.peek(actor,inboxChannels(input),caller.managerId);
    }
    if (op === 'worker.renew') {
      requireAgent(actor);
      return inbox.renew(actor,input);
    }
    if (op === 'worker.pulse') {
      requireAgent(actor);
      const {workerId,leaseMs=150000} = input;
      if (typeof workerId !== 'string' || !workerId.trim() || workerId.length > 512 ||
          !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300000) throw problem(400,'Invalid worker pulse.');
      let [{agenda:snapshot,row},runtimeSettings] = await Promise.all([agenda.state(actor),settings.effective(actor,{})]);
      if (snapshot.waitingForDirection && !(row?.activeLease?.expiresAt>Date.now()) &&
          snapshot.waitingForDirection.managerId !== (isChiefExecutive(caller) ? 'owner' : caller.managerId)) {
        await pollChannel(records,actor,'inbox',async () =>
          handoffDirection({records,employee,actor,agenda:snapshot,conversations,runId:(await getRun())?.id}));
        ({agenda:snapshot,row}=await agenda.state(actor));
      }
      const {activeTurn,pollOrder}=row ?? {};
      const channels=inboxChannels(input);
      const options = {workerId,leaseMs,channels,managerId:caller.managerId};
      const response={agenda:snapshot,runtimeSettings,
        ...(input.prioritizeDirection && pollOrder?.latestDirection && {latestDirection:pollOrder.latestDirection})};
      const blocked={...response,waitingForDelivery:true};
      if (row?.activeLease?.expiresAt>Date.now()) return {...blocked,retryAt:row.activeLease.expiresAt};
      const retryAt=()=>Date.now()+Math.min(30,runtimeSettings.settings.pulseSeconds ?? 30)*1000;
      const poll=async(channel,source)=>{
        const result=await pollChannel(records,actor,channel==='chat'?'inbox':'mail',()=>
          (channel==='chat'?conversations:mail).claimForPulse(actor,{...options,
            prioritizeDirection:input.prioritizeDirection===true && !pollOrder?.oldestNext?.[channel]},source,
            (token,expiresAt,direction,expedited)=>agenda.reserve(actor,row,channel,token,expiresAt,direction,expedited)));
        if (input.prioritizeDirection && result.delivery && (!result.delivery.external || result.delivery.trustedOwner)) {
          const replies=await priorReplies(records,actor,result.delivery.messageId);
          if (replies.length) response.linkedReplies=replies;
        }
        return result;
      };
      const resume=(source,result,turnId,revision,receipt)=>({...response,[source.channel==='chat'?'inbox':'mail']:result,
        resume:true,turnId,originalRevision:revision ?? snapshot.revision,...(receipt && {postReceipt:receipt})});
      if (activeTurn) {
        if (activeTurn.channel === 'timer') return {...response,resume:true,turnId:row.activeTurnId};
        const incoming=await poll(activeTurn.channel,activeTurn);
        if (incoming.delivery) return resume(activeTurn,incoming,row.activeTurnId,row.activeRevision,row.activePost);
        // Only an unavailable read permits switching channels. A busy lease,
        // uncertain claim or authority failure must keep this source reserved.
        if (!incoming.unavailable || !await agenda.park(actor,row,retryAt(),conversations.stagedPost)) return blocked;
        ({row,agenda:response.agenda}=await agenda.state(actor));
        if (row?.activeTurn || row?.activeLease || row?.revision!==snapshot.revision) return blocked;
        snapshot=response.agenda;
      }
      // Give a due reminder a turn, then check for inbound work before another timer.
      // Timer checkpoints must not advance the rotation between chat and mail.
      if (!pollOrder?.lastWasTimer && snapshot.nextWakeAt !== null && snapshot.nextWakeAt <= Date.now())
        return response;
      const mailFirst = pollOrder?.lastInbound ? pollOrder.lastInbound === 'chat' : snapshot.revision % 2 === 1;
      for (const channel of mailFirst ? ['mail','chat'] : ['chat','mail']) {
        if (channel==='mail' ? !channels.includes('mail') : !channels.some(type=>type!=='mail')) continue;
        const parked=row?.parkedTurns?.[channel];
        if (parked?.retryAt>Date.now()) continue;
        const incoming=await poll(channel,parked?.source);
        if (incoming.delivery) return parked ? resume(parked.source,incoming,parked.turnId,parked.revision,parked.receipt)
          : {...response,[channel==='chat'?'inbox':'mail']:incoming};
        if (parked) {
          if (!incoming.unavailable || !await agenda.postpone(actor,row,channel,retryAt())) return blocked;
          ({row}=await agenda.state(actor));
          if (row?.activeTurn || row?.activeLease || row?.revision!==snapshot.revision) return blocked;
        }
      }
      const retry=Math.min(...Object.values(row?.parkedTurns ?? {}).map(turn=>turn.retryAt));
      return {...response,...(Number.isFinite(retry) && {retryAt:retry})};
    }
    if (op === 'worker.heartbeat') {
      requireAgent(actor);
      if (!['idle','worked','busy','deferred'].includes(input.summary) || !Number.isSafeInteger(input.nextPulseAt) || input.nextPulseAt < 0)
        throw problem(400,'Invalid heartbeat.');
      return { active: heartbeat ? await heartbeat({summary:input.summary,nextPulseAt:input.nextPulseAt}) : true };
    }
    if (op.startsWith('deliveries.') && op !== 'deliveries.status') requireAgent(actor);
    if (/^(?:conversations|messages|admin|deliveries)\./.test(op)) return conversations.execute(actor,op,input);
    if (/^(?:goal|task)\./.test(op)) {
      if (['goal.get','goal.list','task.get','task.history','task.list'].includes(op)) return work.execute(actor,op,input);
      throw problem(410,'These work records are historical. Send direction to the employee through chat or email.');
    }
    throw problem(404,'Unknown company operation.');
  }
  return { execute };
}
