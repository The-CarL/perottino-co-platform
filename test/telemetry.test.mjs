import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { createTelemetry, createXRayExporter } from '../src/telemetry.mjs';

const scope = '11111111-1111-4111-8111-111111111111-example';
const opaque = 'a'.repeat(64);
const secret = 'private email, receipt capability, full model output';

test('Bedrock profile and foundation model IDs survive log and trace filtering without allowing raw input',async()=>{
  const logs=[],exporter=new InMemorySpanExporter();
  const t=createTelemetry({mode:'test',exporter,write:line=>logs.push(JSON.parse(line))});
  const models=['global.anthropic.claude-sonnet-4-5-20250929-v1:0','amazon.nova-lite-v1:0','us.meta.llama3-2-3b-instruct-v1:0'];
  for (const model of [...models,secret,'arn:aws:bedrock:us-east-1:123456789012:inference-profile/private','https://example.org'])
    await t.withSpan('model.decision',{model},async()=>{});
  await t.flushTelemetry();
  const expected=[...models,undefined,undefined,undefined];
  assert.deepEqual(logs.map(row=>row.model),expected);
  assert.deepEqual(exporter.getFinishedSpans().map(row=>row.attributes.model),expected);
  await t.shutdown();
});

test('AWS denial telemetry exports only known actions, opaque targets and safe reason codes', async () => {
  const logs=[];
  const t=createTelemetry({ mode:'aws', service:'resident', scope, exporter:new InMemorySpanExporter(),
    write:raw=>logs.push(JSON.parse(raw)) });
  t.operationFailure('aws.denied',{agent_id:'e-'+'a'.repeat(24),work_id:opaque,awsAction:'logs:CreateLogGroup',
    awsResource:'aws-abcdef1234567890',reason:'no_identity_policy',status:'denied',output:secret});
  t.operationFailure('aws.denied',{awsAction:'logs:PrivateText',awsResource:'arn:aws:logs:private',reason:secret,
    requirementId:secret,targetClass:secret,accessPath:secret});
  t.operationFailure('aws.denied',{awsApiAction:'ecs:UpdateService',awsAction:'iam:PassRole',requirementId:secret});
  assert.equal(logs[1].requirementId,undefined);
  assert.equal(logs[2].requirementId,'worker.ecs.service');
  assert.equal(logs[2].accessPath,'employee-api');
  assert.equal(logs[0].Failures,1);
  assert.equal(logs[0].agent_id,'e-'+'a'.repeat(24));
  assert.equal(logs[0].work_id,opaque);
  assert.equal(logs[0].awsResource,'aws-abcdef1234567890');
  assert.equal(logs[0].awsAction,'logs:CreateLogGroup');
  assert.equal(logs[0].reason,'no_identity_policy');
  assert.doesNotMatch(JSON.stringify(logs),/private|PrivateText|arn:aws/);
  await t.shutdown();
});

test('native receipts link a command to a denied dependency without exposing the shell or confusing exit status',async()=>{
  const exporter=new InMemorySpanExporter(), logs=[];
  const t=createTelemetry({mode:'aws',service:'resident',scope,exporter,write:raw=>logs.push(JSON.parse(raw))});
  const agentId='e-'+'a'.repeat(24), itemId='b'.repeat(64), requestId='11111111-1111-4111-8111-111111111111';
  const base={kind:'native.shell',itemId,commandName:'aws ecs create-service',command:secret,output:secret};
  await t.withSpan('worker.work',{agent_id:agentId,ecsTaskId:'c'.repeat(32)},async()=>{
    t.nativeObservation(agentId,opaque,{...base,status:'started'});
    t.nativeObservation(agentId,opaque,{...base,status:'succeeded',exitCode:0,durationMs:243,denials:[
      {action:'iam:PassRole',actionSource:'iam',apiAction:'ecs:CreateService',resourceId:'aws-abcdef1234567890',
        principalId:'aws-0123456789abcdef',principalType:'assumed-role',awsRequestId:requestId,
        reasonCode:'permissions_boundary',resourceScope:'*',message:secret}]});
    t.nativeObservation(agentId,opaque,{...base,commandName:'npm test',reasonCode:'test_failed',status:'failed',exitCode:1,durationMs:520});
    t.nativeObservation(agentId,opaque,{...base,status:'unknown',reasonCode:'interrupted',commandName:secret,
      denials:[{action:secret,actionSource:secret,apiAction:secret,principalType:secret,awsRequestId:secret}]});
  });
  await t.flushTelemetry();
  const [start,command,denial,failure,unknown]=logs;
  assert.equal(start.Operations,undefined);
  assert.equal(command.Failures,0);
  assert.equal(command.commandName,'aws ecs create-service');
  for (const row of [start,command,denial]) {
    assert.equal(row.requirementId,'worker.ecs.service');
    assert.equal(row.accessPath,'worker-shell');
    assert.equal(row.targetClass,'service');
  }
  assert.equal(command.DurationMs,243);
  assert.equal(command.exitCode,0);
  assert.equal(denial.shellStatus,'succeeded');
  assert.equal(denial.awsRequestId,requestId);
  assert.equal(denial.awsPrincipalType,'assumed-role');
  assert.equal(denial.awsPrincipal,'aws-0123456789abcdef');
  assert.equal(denial.awsApiAction,'ecs:CreateService');
  assert.equal(denial.awsAction,'iam:PassRole');
  assert.equal(denial.awsActionSource,'iam');
  assert.equal(denial.awsResourceScope,'*');
  assert.equal(denial.awsResource,'aws-abcdef1234567890');
  assert.equal(denial.turnId,opaque);
  assert.equal(denial.itemId,itemId);
  assert.equal(denial.spanId,command.spanId);
  assert.equal(failure.Failures,1);
  assert.equal(failure.reasonCode,'test_failed');
  assert.equal(unknown.outcome,'uncertain');
  const spans=exporter.getFinishedSpans().filter(s=>s.name==='native.shell');
  assert.equal(spans.length,3);
  assert.equal(spans[0].attributes.commandName,command.commandName);
  assert.equal(spans[0].attributes.requirementId,command.requirementId);
  assert.equal(spans[1].attributes.requirementId,undefined);
  assert.equal(spans[1].status.code,SpanStatusCode.ERROR);
  assert.ok(!JSON.stringify([logs,spans.map(s=>s.attributes)]).includes(secret));
  await t.shutdown();
});

test('traceparent crosses an internal handoff, child spans nest, and retries can use new linked traces', async () => {
  const exporter = new InMemorySpanExporter(), logs = [];
  const t = createTelemetry({ mode: 'test', exporter, write: raw => logs.push(JSON.parse(raw)) });
  let carrier;
  await t.withSpan('company.command', { commandId: opaque }, async () => {
    carrier = t.traceCarrier();
    assert.match(carrier.traceparent, /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/);
    await t.withSpan('tool.execute', { action: 'hire' }, async () => {});
  });
  assert.equal(t.traceCarrier(), undefined);
  await t.withSpan('work.process', { work_kind: 'message' }, async () => {}, { parent: { ...carrier, baggage: secret } });
  await t.withSpan('work.process', {}, async () => {}, { links: [carrier, undefined, { traceparent: secret }] });
  await t.flushTelemetry();
  const [child, enqueue, consumer, retry] = exporter.getFinishedSpans();
  assert.equal(child.parentSpanContext.spanId, enqueue.spanContext().spanId);
  assert.equal(consumer.parentSpanContext.spanId, enqueue.spanContext().spanId);
  assert.equal(consumer.parentSpanContext.isRemote, true);
  assert.equal(retry.links.length, 1);
  assert.equal(retry.links[0].context.traceId, enqueue.spanContext().traceId);
  assert.notEqual(retry.spanContext().traceId, enqueue.spanContext().traceId);
  assert.equal(logs.at(-1).upstreamTraceId, enqueue.spanContext().traceId);
  assert.equal(logs.at(-1).upstreamSpanId, enqueue.spanContext().spanId);
  assert.ok(!JSON.stringify(logs).includes(secret));
  await t.shutdown();
});

test('AWS exporter sends OTel spans to X-Ray and emits only approved attributes and low-cardinality EMF', async () => {
  const calls = [], logs = [];
  const client = { send: async cmd => { calls.push(cmd.input.TraceSegmentDocuments.map(JSON.parse)); return {}; } };
  const t = createTelemetry({ mode: 'aws', service: 'resident', scope, release: 'c'.repeat(40),
    exporter: createXRayExporter(client), write: raw => logs.push(JSON.parse(raw)) });
  const leaked = { work_id: opaque, agentId: secret, payload: secret, action: secret, reason: secret,
    reasoningEffort:secret, inferenceActivity:secret };
  await assert.rejects(t.withSpan('work.process', leaked, async () => {
    await t.withSpan('model.decision', { model: 'us.openai.gpt-6-sol',reasoningEffort:'xhigh',inferenceActivity:'strategy' }, async () => {
      t.spanAttributes({ inputTokens: 30, outputTokens: 4, cachedInputTokens: -1, cacheWriteInputTokens: 5, modelActivity: 'workspace' });
      throw new Error(secret);
    });
  }));
  await t.flushTelemetry();
  assert.ok(!JSON.stringify([calls, logs]).includes(secret));
  assert.equal(logs[0].inputTokens, 30);
  assert.equal(logs[0].cachedInputTokens, undefined);
  assert.equal(logs[0].cacheWriteInputTokens, 5);
  assert.equal(logs[0].modelActivity, 'workspace');
  assert.equal(logs[0].reasoningEffort,'xhigh');
  assert.equal(logs[0].inferenceActivity,'strategy');
  assert.ok(logs[0]._aws.CloudWatchMetrics[0].Metrics.some(metric=>metric.Name==='cacheWriteInputTokens'));
  assert.equal(logs[0].Failures, 1);
  assert.deepEqual(logs[0]._aws.CloudWatchMetrics[0].Dimensions, [['scope', 'service']]);
  const [model, work] = calls.flat();
  assert.ok(model.fault && work.fault);
  assert.equal(model.type, 'subsegment');
  assert.equal(model.parent_id, work.id);
  assert.equal(model.annotations.operation, 'model.decision');
  assert.equal(model.metadata.perottino.outputTokens, 4);
  assert.match(work.trace_id, /^1-[a-f0-9]{8}-[a-f0-9]{24}$/);
  assert.equal(work.metadata.perottino.work_id, opaque);
  await t.shutdown();
});

test('a deferred process reports an error even when the worker commits a recovery note',async () => {
  const exporter = new InMemorySpanExporter(), logs = [];
  const telemetry = createTelemetry({mode:'test',exporter,write:raw=>logs.push(JSON.parse(raw))});
  const result = await telemetry.withSpan('work.process',{},async()=>{
    telemetry.spanAttributes({outcome:'error',status:'deferred',reason:'retry_limit'});
    return 'deferred';
  });
  await telemetry.flushTelemetry();
  assert.equal(result,'deferred');
  assert.equal(logs[0].outcome,'error');
  assert.equal(logs[0].reason,'retry_limit');
  assert.equal(logs[0].status,'deferred');
  assert.equal(logs[0].Failures,1);
  assert.equal(exporter.getFinishedSpans()[0].status.code,SpanStatusCode.ERROR);
  await telemetry.shutdown();
});

test('idle operations, unexpected names and disabled local telemetry produce no telemetry', async () => {
  for (const mode of ['off', 'test']) {
    const exporter = new InMemorySpanExporter(), logs = [];
    const t = createTelemetry({ mode, exporter, write: raw => logs.push(raw) });
    const operation = mode === 'off' ? 'work.process' : 'worker.idle';
    assert.equal(await t.withSpan(operation, {}, () => 7), 7);
    t.operationEvent(operation, {});
    await t.flushTelemetry();
    assert.equal(logs.length, 0);
    assert.equal(exporter.getFinishedSpans().length, 0);
    await t.shutdown();
  }
});

test('the local OTLP exporter sends a redacted work span to a real HTTP receiver', async ctx => {
  const bodies = [], formats = [];
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(Buffer.concat(chunks).toString('utf8'));
    formats.push([req.url, req.headers['content-type']]);
    res.setHeader('content-type', req.headers['content-type']);
    res.end('{}');
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  ctx.after(() => { receiver.closeAllConnections(); return new Promise(resolve => receiver.close(resolve)); });
  const t = createTelemetry({ mode: 'otlp', endpoint: 'http://127.0.0.1:' + receiver.address().port + '/v1/traces', write() {} });
  await t.withSpan('work.process', { work_id: opaque, prompt: secret }, async () => {});
  await t.flushTelemetry();
  await t.shutdown();
  assert.equal(formats[0][0], '/v1/traces');
  assert.ok(bodies.some(body => body.includes('work.process') && body.includes(opaque)));
  assert.ok(bodies.every(body => !body.includes(secret)));
});

test('X-Ray rejection reports one content-free diagnostic and preserves application outcomes', async () => {
  const warnings = [];
  const exporter = createXRayExporter({ send: async () => { throw new Error(secret); } }, () => warnings.push('export_failed'));
  const t = createTelemetry({ mode:'aws', exporter, write() {} });
  for (let i = 0; i < 2; i++) {
    assert.equal(await t.withSpan('work.process', {}, async () => 17), 17);
    await t.flushTelemetry();
  }
  assert.deepEqual(warnings, ['export_failed']);
  await t.shutdown();
});

test('failures before a work span emit a bounded EMF failure without invoking trace export', async () => {
  const exporter = new InMemorySpanExporter(), lines = [];
  const t = createTelemetry({mode:'aws',service:'resident',scope,exporter,write:raw => lines.push(JSON.parse(raw))});
  t.operationFailure('work.failure',{ reason:'store_retry',attempt:2,secret,taskId:secret },45.2);
  await t.flushTelemetry();
  assert.equal(lines[0].Failures,1);
  assert.equal(lines[0].DurationMs,45);
  assert.equal(lines[0].outcome,'error');
  assert.equal(lines[0].attempt,2);
  assert.equal(lines[0].taskId,undefined);
  assert.equal(exporter.getFinishedSpans().length,0);
  await t.shutdown();
});
test('broker command traces admit exact commands and generated item IDs and suppress browser and file contents',async()=>{
  const exporter=new InMemorySpanExporter(),lines=[];
  const telemetry=createTelemetry({mode:'test',exporter,write:line=>lines.push(JSON.parse(line))});
  const sensitive='confidential-client-token';
  const suffix='a'.repeat(32);
  const ids={projectId:'p-'+suffix,browserSessionId:'bs-'+suffix,browserProfileId:'bp-'+suffix};
  await telemetry.withSpan('company.command',{command:'browser.takeover',...ids,text:sensitive,profileId:sensitive,
    url:'https://'+sensitive+'.example',frame:sensitive,cookie:sensitive},async()=>{});
  await telemetry.withSpan('company.command',{command:'browser.'+sensitive,browserSessionId:sensitive,
    projectId:'bs-'+suffix,resourceId:sensitive},async()=>{});
  await telemetry.flushTelemetry();
  assert.deepEqual(exporter.getFinishedSpans()[0].attributes,{command:'browser.takeover',...ids});
  assert.deepEqual(exporter.getFinishedSpans()[1].attributes,{});
  assert.ok(!JSON.stringify(lines).includes(sensitive));
  await telemetry.shutdown();
});

test('a resident emits bounded lifecycle records and correlates nested model and tool failures',async()=>{
  const logs=[], exporter=new InMemorySpanExporter();
  const telemetry=createTelemetry({mode:'aws',service:'resident',scope,exporter,write:line=>logs.push(JSON.parse(line))});
  const identity={agent_id:'ceo',ecsTaskId:'f'.repeat(32)};
  const lifecycle=['resident.start','resident.heartbeat','resident.inactive','resident.yield','resident.checkpoint','resident.inbox','resident.stop'];
  for(const operation of lifecycle) {
    telemetry.operationEvent(operation,{...identity,status:'idle',secret});
  }
  assert.deepEqual(logs.map(log=>log.operation),lifecycle);
  assert.ok(logs.every(log=>log._aws===undefined && log.agent_id==='ceo' && log.secret===undefined));
  await assert.rejects(telemetry.withSpan('work.process',{...identity,taskId:opaque},()=>
    telemetry.withSpan('tool.execute',{command:'project.merge'},async()=>{
      throw Object.assign(new Error(secret),{status:409});
    })));
  const tool=logs.find(log=>log.operation==='tool.execute');
  assert.equal(tool.httpStatus,409);
  assert.equal(tool.ecsTaskId,identity.ecsTaskId);
  assert.equal(tool.taskId,opaque);
  assert.equal(tool.agent_id,'ceo');
  assert.equal(tool.Failures,1);
  assert.equal(tool.traceId,logs.at(-1).traceId);
  assert.ok(!JSON.stringify(logs).includes(secret));
  await telemetry.shutdown();
});

test('personal agenda spans identify the pulse and operation without disclosing the employee’s plans',async()=>{
  const exporter=new InMemorySpanExporter(),logs=[];
  const telemetry=createTelemetry({mode:'test',exporter,write:line=>logs.push(line)});
  const commands=['worker.pulse','worker.peek','worker.renew','worker.checkpoint.save','worker.checkpoint.load',
    'admin.unread','agenda.save','agenda.get','agenda.history','agenda.entry','agenda.summaries'];
  for (const command of commands) {
    await telemetry.withSpan('company.command',{command,agent_id:'ceo',work_kind:'pulse',
      focus:secret,goals:[secret],tasks:[secret],decision:secret,reason:secret,evidence:[secret]},async()=>{});
  }
  await telemetry.flushTelemetry();
  assert.deepEqual(exporter.getFinishedSpans().map(span=>span.attributes),commands.map(command=>({command,agent_id:'ceo',work_kind:'pulse'})));
  assert.ok(!JSON.stringify(logs).includes(secret));
  await telemetry.shutdown();
});

test('resident restoration and checkpoints report counts without file names or bodies', async () => {
  const logs=[];
  const t=createTelemetry({ mode:'aws', service:'resident', scope, exporter:new InMemorySpanExporter(),
    write:raw=>logs.push(JSON.parse(raw)) });
  t.operationEvent('resident.restore',{restored:2,skipped:1,path:secret});
  t.operationEvent('resident.checkpoint',{reason:'periodic',files:3,content:secret});
  t.operationFailure('resident.restore',{reason:'checkpoint_unavailable',files:[secret]});
  assert.equal(logs[0].restored,2);
  assert.equal(logs[0].skipped,1);
  assert.equal(logs[1].reason,'periodic');
  assert.equal(logs[1].files,3);
  assert.equal(logs[2].reason,'checkpoint_unavailable');
  assert.ok(!JSON.stringify(logs).includes(secret));
});

test('CloudWatch meters the combined decision once and links redacted helper events without extra metrics',async()=>{
  const exporter=new InMemorySpanExporter(),logs=[];
  const t=createTelemetry({mode:'aws',service:'resident',scope,exporter,write:line=>logs.push(JSON.parse(line))});
  const callId='12aa4567-0000-0000-0000-000000000001';
  await t.withSpan('model.decision',{agent_id:'ceo',callId},async()=>{
    t.operationEvent('model.subagent',{parentCallId:callId,helperRef:'a'.repeat(24),subagentTokens:120,thread_id:secret,prompt:secret});
    t.spanAttributes({directTokens:75,subagentTokens:120,totalTokens:195,partialCalls:0,subagentTurns:1,answers:secret});
  });
  await t.flushTelemetry();
  const [helper,direct]=logs;
  assert.equal(helper.operation,'model.subagent');
  assert.equal(helper.helperRef,'a'.repeat(24));
  assert.equal(helper.parentCallId,direct.callId);
  assert.equal(helper.traceId,direct.traceId);
  assert.equal(helper._aws,undefined);
  assert.equal(direct.totalTokens,195);
  const names=direct._aws.CloudWatchMetrics[0].Metrics.map(metric=>metric.Name);
  for (const key of ['directTokens','subagentTokens','totalTokens','subagentTurns','partialCalls']) assert.ok(names.includes(key));
  const [span]=exporter.getFinishedSpans();
  assert.equal(span.attributes.totalTokens,195);
  assert.ok(!JSON.stringify([logs,span.attributes]).includes(secret));
  await t.shutdown();
});
