import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { ROOT_CONTEXT, SpanStatusCode, defaultTextMapGetter, defaultTextMapSetter, trace } from '@opentelemetry/api';
import { ExportResultCode, W3CTraceContextPropagator } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { TracerProvider, BatchSpanProcessor, ParentBasedSampler, RandomIdGenerator, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { PutTraceSegmentsCommand, XRayClient } from '@aws-sdk/client-xray';
import { awsActivityLink, isAwsAction, isAwsActionSource, isAwsReason, isResourceRef, isPrincipalType, isAwsRequestId } from './aws-denials.mjs';
import { isCommandName, isShellReason } from './command-observation.mjs';
import { inferenceActivities, reasoningEfforts } from './inference-settings.mjs';
import { validBedrockId } from './bedrock-models.mjs';

const operations = new Set([
  'git.head','git.handoff','git.inspect','git.snapshot','git.review','git.merge','git.confirm_merge','git.reject','mail.ingress','mail.dispatch','mail.receipt',
  'company.command', 'company.admin_read', 'worker.work', 'worker.decision', 'work.process', 'work.failure',
  'model.decision', 'model.subagent', 'browser.read', 'tool.execute', 'factory.hire', 'factory.reconcile',
  'resident.start', 'resident.heartbeat', 'resident.stop', 'deployment.probe', 'aws.denied',
  'native.shell','native.file','native.subagent',
  'resident.restore','resident.inactive','resident.yield','resident.checkpoint','resident.inbox',
]);
const knownValues = new Set([
  'commented','merged','passed','sent','delivered','bounced','complained','received','ignored','uncertain',
  'invalid_request','invalid_source','invalid_public_files','invalid_module','build_failed','missing_tests','test_failed','time_limit','invalid_result',
  'mail_filtered','mail_too_large','attachment_limit','invalid_sender','unknown_recipient','setup_notice','company_inactive','stale_receipt',
  'review_required','reviewer_unconfigured','branch_blocked','sender_unready','sender_unavailable','provider_rejected','stale_attempt',
  'pulse', 'timer', 'message', 'goal', 'task', 'review', 'blocker', 'owner', 'employee', 'system', 'ceo', 'factory', 'chat', 'inbox',
  'hire', 'fire', 'pause', 'resume', 'plan', 'create_goal', 'create_task', 'submit', 'progress', 'browse',
  'remember', 'recall', 'reply', 'wait', 'finish', 'work', 'blocked', 'create', 'send', 'assign', 'retry',
  'success', 'error', 'ok', 'accepted', 'denied', 'ready', 'working', 'done', 'failed', 'completed', 'open',
  'queued', 'pending', 'approved', 'changes_requested', 'submitted', 'cancelled', 'rejected', 'conflict',
  'mail','pass','search','open','start','stop','read','write','list','get','save','forget','approve','revoke',
  'allocate','propose','build','preview','release','rollback','commit','attach','snapshot','provision','status',
  'navigate','download','screenshot','input','review','close','confirm','active','stopped','expired','granted','revoked',
  'browser_connect','browser_connect_denied','browser_connect_http','browser_connect_network','browser_connect_filesystem',
  'browser_connect_protocol','browser_context','browser_page_origin','browser_action_protocol','browser_action',
  'idle', 'worked', 'busy', 'deferred', 'retry_limit', 'guidance_changed', 'agenda_changed', 'shutdown', 'binding', 'throttled', 'timeout', 'service_unavailable',
  'decision_format', 'decision_provider', 'store', 'store_retry', 'store_access', 'aborted', 'other',
  'empty_response', 'invalid_json', 'invalid_action', 'invalid_value', 'invalid_target', 'invalid_delay',
  'session', 'allowance', 'checkpoint_unavailable', 'periodic', 'interrupted',
]);
const commandNames = new Set([
  'conversations.list', 'conversations.dm', 'conversations.group', 'messages.list', 'messages.post', 'messages.status', 'messages.receipts',
  'inbox.claim', 'inbox.complete', 'inbox.release', 'goal.list', 'goal.get', 'goal.create', 'goal.close',
  'task.list', 'task.get', 'task.create', 'task.claim', 'task.progress', 'task.submit', 'task.review',
  'task.block', 'task.wait', 'task.resume', 'journal.get', 'journal.guidance', 'journal.stage', 'journal.confirm', 'journal.fail',
  'activity.timeline','activity.record','ask.manager','dm.send','group.create','group.send','reply','pass','browse','search','journal.inspect','communications.list', 'communications.read', 'admin.communications', 'admin.conversations', 'admin.messages', 'admin.events', 'admin.goals', 'admin.tasks',
  'directory.list', 'directory.get', 'directory.team', 'employee.hire', 'employee.pause', 'employee.resume', 'employee.fire',
  'files.list','files.read','files.write','files.versions','files.part','files.commit','files.fromWorkspace','files.toWorkspace','soul.get',
  'settings.preferences','settings.prefer','settings.summary','settings.applied','settings.effective','settings.get','settings.history','settings.update','settings.restore',
  'knowledge.list','knowledge.read','knowledge.save','knowledge.forget','browser.list','browser.view','browser.start','browser.stop',
  'browser.takeover','browser.release','browser.resolve','browser.profile.grant','browser.profile.revoke','browser.navigate','browser.input',
  'browser.document','browser.read','browser.frame','browser.screenshot','browser.download',
  'board.list','board.get','board.history','board.epic','board.task','board.update','board.comment',
  'reorg.list','reorg.get','reorg.propose','reorg.decide','reorg.apply',
  'project.create','project.list','project.get','project.history',
  'project.attach','project.handoff','project.merge.confirm','project.commit','project.snapshot','project.review','project.merge','project.review.status',
  'payment.request','payment.get','payment.list','payment.approve','payment.decline','payment.revoke','payment.setup','payment.shared',
  'mail.list','mail.get','mail.claim','mail.finish','mail.release','mail.send','mail.reply','memory.save',
  'mail.trust.get','mail.trust.add','mail.trust.revoke',
  'deliveries.claim','deliveries.ack','deliveries.stage','deliveries.release','activity.list','admin.activity',
  'worker.pulse','worker.peek','worker.presented','worker.renew','worker.checkpoint.save','worker.checkpoint.load','admin.unread','admin.notebook',
  'agenda.get','agenda.save','agenda.history','agenda.entry','agenda.summaries',
  'worker.poll', 'telemetry.links', 'cost.report', 'cost.usage', 'cost.record', 'cost.rates', 'cost.rates.set', 'cost.access', 'cost.access.set', 'memory.list', 'memory.remember', 'memory.update', 'memory.forget', 'worker.heartbeat',
]);
const idKeys = new Set(['work_id', 'agent_id', 'agentId', 'goalId', 'taskId', 'conversationId', 'messageId', 'commandId', 'workId']);
const usageId=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const domainIds = {callId:usageId,parentCallId:usageId,commitSha:/^[a-f0-9]{40}$/,mergeSha:/^[a-f0-9]{40}$/,threadId:/^[a-f0-9]{64}$/,reviewId:/^r-[a-f0-9]{32}$/,ecsTaskId:/^[a-f0-9]{32}$/,projectId:/^p-[a-f0-9]{32}$/,jobId:/^j-[a-f0-9]{32}$/,buildId:/^b-[a-f0-9]{32}$/,
  resourceId:/^i-[a-f0-9]{32}$/,browserSessionId:/^bs-[a-f0-9]{32}$/,browserProfileId:/^bp-[a-f0-9]{32}$/};
export const knownActivityAction = action => commandNames.has(action);
const enumKeys = new Set(['work_kind', 'workKind', 'action', 'reason', 'outcome', 'status']);
const usageMetrics=['inputTokens','outputTokens','cachedInputTokens','cacheWriteInputTokens','reasoningOutputTokens',
  'directTokens','subagentTokens','totalTokens','subagentTurns','partialCalls'];
const counts = new Set(['restored','skipped','files','prNumber','testsPassed','shellCommands','failedShellCommands','fileEdits','ignoredCount','attempt', 'generation', ...usageMetrics]);
const identifier = /^(?:ceo|owner|[0-9a-f]{24,64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[acdegmtw]-[0-9a-f]{16,64})$/;
const releasePattern = /^[0-9a-f]{40,64}$/;
const scopePattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-[a-z][a-z0-9-]{0,30}$/;
const services = new Set(['git','mail-in','mail-out','resident', 'worker', 'api', 'factory', 'company', 'mail', 'local']);
const propagator = new W3CTraceContextPropagator();

const modelActivities = new Set(['workspace','review','project','browser','mail','chat','staffing','files','planning','standby','other']);
export const knownModelActivity = value => modelActivities.has(value);
// Use the worker's ID grammar even for historical models no longer in the catalog.
export const knownModel = validBedrockId;

function safeAttributes(attributes, operation) {
  const safe = {};
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (idKeys.has(key) && typeof value === 'string' && identifier.test(value)) safe[key] = value;
    else if (Object.hasOwn(domainIds,key) && typeof value==='string' && domainIds[key].test(value)) safe[key]=value;
    else if (key === 'modelActivity' && knownModelActivity(value)) safe.modelActivity = value;
    else if (key === 'inferenceActivity' && inferenceActivities.includes(value)) safe.inferenceActivity = value;
    else if (key === 'reasoningEffort' && reasoningEfforts.includes(value)) safe.reasoningEffort = value;
    else if (key === 'command' && commandNames.has(value)) safe.command = value;
    else if (key === 'awsAction' && isAwsAction(value)) safe.awsAction=value;
    else if (key === 'awsApiAction' && isAwsAction(value)) safe[key]=value;
    else if (key === 'awsActionSource' && isAwsActionSource(value)) safe[key]=value;
    else if (['awsResource','awsPrincipal','awsActionId'].includes(key) && isResourceRef(value)) safe[key]=value;
    else if (key === 'awsPrincipalType' && isPrincipalType(value)) safe[key]=value;
    else if (key === 'awsRequestId' && isAwsRequestId(value)) safe[key]=value;
    else if (key === 'awsResourceScope' && value==='*') safe[key]=value;
    else if (['turnId','itemId'].includes(key) && typeof value==='string' && /^[a-f0-9]{64}$/.test(value)) safe[key]=value;
    else if (key==='helperRef' && typeof value==='string' && /^[a-f0-9]{24}$/.test(value)) safe[key]=value;
    else if (key==='commandName' && isCommandName(value)) safe[key]=value;
    else if (key==='reasonCode' && (isShellReason(value)||isAwsReason(value))) safe[key]=value;
    else if (key==='exitCode' && Number.isInteger(value) && Math.abs(value)<=255) safe[key]=value;
    else if (['durationMs','fileCount','denialCount'].includes(key) && Number.isSafeInteger(value) && value>=0 && value<=1e9) safe[key]=value;
    else if (['status','shellStatus'].includes(key) && ['started','succeeded','failed','unknown'].includes(value)) safe[key]=value;
    else if (key==='helperAction' && ['spawn_agent','wait','send_input','resume_agent','close_agent'].includes(value)) safe[key]=value;
    else if (key === 'reason' && isAwsReason(value)) safe.reason=value;
    else if (enumKeys.has(key) && knownValues.has(value)) safe[key] = value;
    else if (counts.has(key) && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000) safe[key] = value;
    else if (key === 'httpStatus' && Number.isInteger(value) && value >= 100 && value <= 599) safe.httpStatus = value;
    else if (key === 'model' && knownModel(value)) safe.model = value;
  }
  Object.assign(safe,awsActivityLink(operation,{commandName:safe.commandName, shellStatus:safe.shellStatus,
    action:safe.awsAction, apiAction:safe.awsApiAction}));
  return safe;
}

// Only W3C traceparent crosses trusted internal boundaries. Baggage, tracestate and caller headers stay out.
function fromCarrier(carrier) {
  if (typeof carrier?.traceparent !== 'string' || !/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/.test(carrier.traceparent)) return undefined;
  const context = propagator.extract(ROOT_CONTEXT, { traceparent: carrier.traceparent }, defaultTextMapGetter);
  return trace.getSpanContext(context) ? context : undefined;
}

const seconds = ([s, ns]) => s + ns / 1e9;
const xrayTraceId = id => '1-' + id.slice(0, 8) + '-' + id.slice(8);

export function createXRayExporter(client, report = () => {}) {
  let nextWarningAt = 0;
  function finish(callback, ok) {
    if (!ok && Date.now() >= nextWarningAt) {
      nextWarningAt = Date.now() + 60_000;
      try { report(); } catch { /* The export result remains independent of diagnostics. */ }
    }
    callback({ code: ok ? ExportResultCode.SUCCESS : ExportResultCode.FAILED });
  }
  return {
    export(spans, callback) {
      const documents = spans.map(span => {
        const service = span.resource.attributes['service.name'];
        const parent = span.parentSpanContext;
        const upstream = span.links[0]?.context;
        return JSON.stringify({
          name: service, id: span.spanContext().spanId, trace_id: xrayTraceId(span.spanContext().traceId),
          start_time: seconds(span.startTime), end_time: seconds(span.endTime),
          ...(parent && { parent_id: parent.spanId }), ...(parent && !parent.isRemote && { type: 'subsegment' }),
          ...(span.status.code === SpanStatusCode.ERROR && { fault: true }),
          annotations: { operation: span.name, scope: span.resource.attributes['perottino.scope'],
            ...(upstream && { upstream_trace_id: xrayTraceId(upstream.traceId) }) },
          metadata: { perottino: { ...span.attributes, release: span.resource.attributes['service.version'],
            links: span.links.map(({ context }) => ({ trace_id: xrayTraceId(context.traceId), span_id: context.spanId })) } },
        });
      });
      // Batches contain at most 25 short documents. The AWS SDK signs using the workload's own role.
      client.send(new PutTraceSegmentsCommand({ TraceSegmentDocuments: documents }), { abortSignal: AbortSignal.timeout(1500) })
        .then(response => finish(callback, !response.UnprocessedTraceSegments?.length), () => finish(callback, false));
    },
    async shutdown() { client.destroy?.(); },
  };
}

export function createTelemetry({ mode = 'off', service = 'local', scope = '', release = '', sampleRate = 1, endpoint,
  exporter, write = line => process.stdout.write(line + '\n') } = {}) {
  const storage = new AsyncLocalStorage();
  const name = services.has(service) ? service : 'local';
  const company = scopePattern.test(scope) ? scope : 'local';
  const version = releasePattern.test(release) ? release : undefined;
  const enabled = ['aws', 'otlp', 'test', 'logs'].includes(mode);
  let provider;
  if (enabled && mode !== 'logs') {
    const ids = new RandomIdGenerator();
    const resources = { 'service.name': name, 'perottino.scope': company, ...(version && { 'service.version': version }) };
    const exportWarning = () => write(JSON.stringify({ operation: 'telemetry.export_failed', service: name, scope: company }));
    const sink = exporter ?? (mode === 'aws' ? createXRayExporter(new XRayClient({ maxAttempts: 1 }), exportWarning)
      : new OTLPTraceExporter({ ...(endpoint && { url: endpoint }), timeoutMillis: 1500 }));
    provider = new TracerProvider({ resource: resourceFromAttributes(resources),
      sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(Number.isFinite(sampleRate) && sampleRate >= 0 && sampleRate <= 1 ? sampleRate : 1) }),
      idGenerator: { generateSpanId: () => ids.generateSpanId(),
        generateTraceId: () => Math.floor(Date.now() / 1000).toString(16).padStart(8, '0') + randomBytes(12).toString('hex') },
      spanProcessors: [new BatchSpanProcessor({ exporter: sink, maxQueueSize: 256, maxExportBatchSize: 25, scheduledDelayMillis: 1000, exportTimeoutMillis: 2000 })],
    });
  }
  const tracer = provider?.getTracer('perottino');
  function traceCarrier() {
    const ctx = storage.getStore()?.context;
    if (!ctx) return undefined;
    const carrier = {};
    propagator.inject(ctx, carrier, defaultTextMapSetter);
    return carrier.traceparent ? { traceparent: carrier.traceparent } : undefined;
  }
  function emit(operation, attributes, elapsedMs, failed = false) {
    if (!enabled || !operations.has(operation)) return;
    const current = storage.getStore();
    const ctx = current && trace.getSpanContext(current.context);
    const record = { operation, service: name, scope: company, ...(version && { release: version }),
      ...(ctx && { traceId: ctx.traceId, spanId: ctx.spanId }),
      ...(current?.upstream && { upstreamTraceId: current.upstream.traceId, upstreamSpanId: current.upstream.spanId }),
      ...safeAttributes(attributes,operation) };
    if (elapsedMs !== undefined) {
      record.DurationMs = elapsedMs;
      record.Operations = 1;
      record.Failures = failed ? 1 : 0;
    }
    if (mode === 'aws' && elapsedMs !== undefined) {
      const metrics = [{ Name: 'DurationMs', Unit: 'Milliseconds' }, { Name: 'Operations', Unit: 'Count' }, { Name: 'Failures', Unit: 'Count' }];
      for (const field of usageMetrics) {
        if (record[field] !== undefined) metrics.push({ Name: field, Unit: 'Count' });
      }
      record._aws = { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: 'Perottino/Company',
        Dimensions: [['scope', 'service']], Metrics: metrics }] };
    }
    try { write(JSON.stringify(record)); } catch { /* Observation does not change the result of the work. */ }
  }
  function spanAttributes(attributes) {
    const current = storage.getStore();
    if (!current) return;
    const values = safeAttributes(attributes);
    Object.assign(current.attributes, values);
    current.span.setAttributes(values);
  }
  async function withSpan(operation, attributes, fn, options = {}) {
    if (!tracer || !operations.has(operation)) return fn();
    const enclosing = storage.getStore()?.attributes;
    const values = safeAttributes({
      agent_id: enclosing?.agent_id, work_id: enclosing?.work_id, taskId: enclosing?.taskId,
      goalId: enclosing?.goalId, ecsTaskId: enclosing?.ecsTaskId, ...attributes,
    });
    const parent = fromCarrier(options.parent) ?? storage.getStore()?.context ?? ROOT_CONTEXT;
    const links = (Array.isArray(options.links) ? options.links : []).slice(0, 4)
      .map(fromCarrier).filter(Boolean).map(ctx => ({ context: trace.getSpanContext(ctx) }));
    const span = tracer.startSpan(operation, { attributes: values, links }, parent);
    const start = performance.now();
    return storage.run({ span, context: trace.setSpan(parent, span), attributes: values, upstream: links[0]?.context }, async () => {
      let failed = false;
      try {
        const result = await fn();
        // A failed operation can have a durable outcome and return normally.
        if (values.outcome === 'error') {
          failed = true;
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
        return result;
      }
      catch (error) {
        failed = true;
        spanAttributes({ httpStatus:error?.status ?? error?.$metadata?.httpStatusCode });
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      }
      finally {
        span.end();
        emit(operation, { ...values, outcome: failed ? 'error' : (values.outcome ?? 'success') }, Math.round(performance.now() - start), failed);
      }
    });
  }
  // SDK callbacks carry elapsed time, so a closed item can be traced without
  // keeping a span open across callbacks or using the receipt write as duration.
  function nativeObservation(agentId, turnId, event) {
    if (!enabled || !['native.shell','native.file','native.subagent'].includes(event.kind)) return;
    const {kind, itemId, status, exitCode, commandName, reasonCode, durationMs, fileCount, denials=[]}=event;
    const enclosing=storage.getStore();
    const base=safeAttributes({agent_id:agentId,work_id:turnId,turnId,itemId,ecsTaskId:enclosing?.attributes?.ecsTaskId,
      status,exitCode,commandName,reasonCode,durationMs,fileCount,denialCount:denials.length,
      helperRef:kind==='native.subagent' ? event.helperRef : undefined,
      helperAction:kind==='native.subagent' ? event.action : undefined},kind);
    if (status==='started') return emit(kind,base);
    const failed=status==='failed';
    const outcome=failed ? 'error' : status==='succeeded' ? 'success' : 'uncertain';
    const attributes={...base,outcome};
    function publish() {
      emit(kind,attributes,base.durationMs,failed);
      for (const d of denials) emit('aws.denied',{...base,status:'denied',shellStatus:status,
        awsAction:d.action,awsActionId:d.actionId,awsActionSource:d.actionSource,awsApiAction:d.apiAction,
        awsResource:d.resourceId,awsResourceScope:d.resourceScope,
        awsPrincipalType:d.principalType,awsPrincipal:d.principalId,awsRequestId:d.awsRequestId,
        reason:d.reasonCode,reasonCode:d.reasonCode,outcome:'error'},0,true);
    }
    if (!tracer) return publish();
    const now=Date.now(), parent=enclosing?.context ?? ROOT_CONTEXT;
    const span=tracer.startSpan(kind,{attributes,startTime:now-(base.durationMs ?? 0)},parent);
    if (failed) span.setStatus({code:SpanStatusCode.ERROR});
    try { storage.run({...enclosing,span,attributes,context:trace.setSpan(parent,span)},publish); }
    finally { span.end(now); }
  }
  return { withSpan, traceCarrier, spanAttributes, operationEvent: emit, nativeObservation,
    operationFailure(name, attributes, elapsedMs = 0) {
      const duration = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? Math.round(elapsedMs) : 0;
      emit(name, { ...attributes, outcome: 'error' }, duration, true);
    },
    async flushTelemetry() { try { await provider?.forceFlush({ timeoutMillis: 2200 }); } catch { /* Best effort before Lambda freeze. */ } },
    async shutdown() { try { await provider?.shutdown(); } catch { /* Best effort on process shutdown. */ } } };
}

let shared;
function telemetry() {
  if (shared) return shared;
  try {
    shared = createTelemetry({ mode: process.env.PEROTTINO_TELEMETRY, service: process.env.PEROTTINO_SERVICE,
      scope: process.env.PEROTTINO_SCOPE, release: process.env.PEROTTINO_RELEASE,
      sampleRate: process.env.PEROTTINO_TRACE_SAMPLE_RATE === undefined ? 1 : Number(process.env.PEROTTINO_TRACE_SAMPLE_RATE),
      endpoint: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT });
  } catch { shared = createTelemetry(); }
  return shared;
}
export const withSpan = (...args) => telemetry().withSpan(...args);
export const traceCarrier = () => telemetry().traceCarrier();
export const spanAttributes = attributes => telemetry().spanAttributes(attributes);
export const operationEvent = (name, attributes, elapsedMs) => telemetry().operationEvent(name, attributes, elapsedMs);
export const nativeObservation = (...args) => telemetry().nativeObservation(...args);
export const flushTelemetry = () => telemetry().flushTelemetry();
export const operationFailure = (name, attributes, elapsedMs) => telemetry().operationFailure(name, attributes, elapsedMs);
