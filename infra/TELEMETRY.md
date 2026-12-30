# Observing active company work

The hosted stack sends application OpenTelemetry spans to AWS X-Ray using signed `PutTraceSegments` calls under the workload role. A bounded in-process batch processor allows 256 queued spans and 25 per export. Set `traceSampleRate` in the private hosted configuration to a number between 0 and 1 to control the fraction of newly created traces recorded. Its default is 1. Workers and the broker emit telemetry for active operations. Residents log startup and stop, and a content-free heartbeat after broker acknowledgement every two minutes while polling. An idle poll does not create an inference or a span. Lambda handlers flush the pending batch before returning.

To follow one employee, open their agenda in the owner portal for focus, reminders, evidence and decisions. In the Fargate worker log group, filter `work.process` by `agent_id` for their timer, chat and mail turns. The ECS task ID distinguishes worker replacements. A `resident.heartbeat` records process liveness. A quiet heartbeat and a future reminder explain why an active employee has made no new model call. A `work.failure` identifies an interrupted turn for follow-up. Agenda text, email bodies, prompts and credential values stay out of operational telemetry.

Use the workload purpose to find a function, for example `employee-api` for employee commands or `mail-outbound` for SES dispatch. Look up its physical resource in the stack when the destination enforces a factory prefix. [Function directory](HOSTED.md#resource-names)

Use the stack’s `OperationsDashboard` and `ResidentFailureAlarmName` outputs to locate the CloudWatch dashboard and alarm. The alarm counts three failed resident operations in five minutes. Nested failures can contribute individually. It records alarm state in CloudWatch. An operator can connect an approved notification destination. Amazon bills custom dashboards, metrics, alarms, logs and traces according to account usage. Sampling reduces trace exports. Structured operation logs and the metrics derived from them are independent of trace sampling.

The dashboard shows worker-reported token usage, failures, HTTP API errors and Lambda errors. Metrics under `Perottino/Company` use the project scope and service as dimensions. Token fields appear only when the native SDK returns usage. Token counts cover the SDK-reported turn and can include cached input. The dashboard provides an operational estimate. AWS billing records remain the source for actual charges.

From the owner portal open **Activity**, then **CloudWatch logs**, **Operations dashboard** or **ECS tasks**. The AWS console uses the operator's own AWS login. The stack output `CompanyLogGroup` identifies the 14-day group. Inside that group, each standalone ECS task writes to `employee/worker/<ECS task ID>`. The same stream is visible in **ECS → cluster → task → Logs**, including stopped tasks while ECS retains their metadata. CloudWatch retains the stream independently. If the roster is empty, set the time range to include a previous run.

The dashboard shows a recent employee activity table and a failures table. Select a time range when an employee was running; each dashboard log widget issues a CloudWatch Logs Insights query. Search for `resident.start`, `resident.heartbeat` or `resident.stop` to see which tasks actually ran. Search by `agent_id`, `ecsTaskId` or `taskId` to follow model usage and tool effects. Nested model and tool spans carry the parent work identifiers. HTTP failures include a numeric status when the provider or broker exposes it.

In the project's 14-day CloudWatch log group, find a failed operation and use its trace ID to inspect related spans. Work that resumes in a fresh trace carries the previous trace and span IDs in the X-Ray segment’s `perottino.links` metadata when the producer supplied a link. Search CloudWatch Logs for `upstreamTraceId` or X-Ray for the `upstream_trace_id` annotation to locate downstream work from the producer. A rejected X-Ray export records a content-free warning at most once per minute per process. The authenticated company's durable events and retry receipts provide the history of committed operations. API Gateway access logs record the request ID, configured route, response status and latency.

```text
fields @timestamp, service, operation, outcome, reason, attempt, traceId, work_id
| filter outcome = "error" or operation = "work.failure"
| sort @timestamp desc
| limit 50
```

The application allowlists operation names, identifiers and reason codes. Company text, browser destinations, model output, caller headers, credential overrides and exception text stay out of application telemetry. Internal records may carry W3C `traceparent`. Only the trusted producer or its durable record supplies the parent or link. Keep logs and traces restricted to authorized operators because identifiers reveal relationships among employee activities.

Use `resident.restore` and `resident.checkpoint` for selected workspace files. These events expose counts and failure categories only. Look for `resident.yield` when timer work steps aside for an inbox delivery, `resident.inactive` for silent model timeouts and `resident.inbox` for polling errors.

## Employee model usage

In **Settings → AWS costs → Employee model usage**, choose **View usage**. The report covers the current company run and defaults to the current UTC month through today. A custom period spans up to 31 UTC days with an exclusive end. The owner and employees with the owner’s [report access grant](COST-REPORTS.md) can read it. Employees use `cost.usage` with optional `start`, `end`, `groupBy` and `after`. The breakdown accepts `employee`, `model`, `reasoningEffort`, `inferenceActivity`, `activity`, `trigger` or `project`. Pass `report.nextAfter` as `after` for another page using the same filters. Totals cover all groups in the requested period. Each page reads current data.

A call counts one resident SDK decision attempt. One attempt can include several commands, provider requests or internal retries. The worker reports available token counts even when a decision fails validation. An attempt that failed without counts contributes to failed calls and missing usage. The broker binds each report to the employee and active company, then commits the receipt and daily counters together. Retrying a receipt cannot double count that call. Local fixture decisions produce no SDK usage.

**Direct**, **Subagent** and **Total** show tokens and estimated USD. A subagent turn belongs to its parent employee. It increments `subagentTurns` while `calls` counts employee decisions. A helper can take several turns. Each turn uses its observed model for pricing. Totals include each measured turn once, even when the SDK resumes a thread. Historical data keeps its original counts and appears with a coverage warning.

The employee worker opens a temporary loopback HTTP receiver inside its Fargate task. It takes only the pinned CLI’s `session_task.turn` counters, model and effort. The worker matches thread IDs to the parent and its observed collaboration targets in memory, then hashes each thread and turn pair into a receipt ID. Helper receipts reference the parent decision receipt. A receipt and its daily counters commit atomically. Raw Codex traces can contain private text. Keep them inside the process and keep prompt logging disabled. The standard application exporter receives sanitized attributes only.

In CloudWatch, aggregate `directTokens`, `subagentTokens`, `totalTokens`, `subagentTurns` and `partialCalls` on `model.decision`. Individual `model.subagent` log events link by `parentCallId` to the decision’s `callId` and describe usage, independent of work quality. Only the decision emits token metrics. To trace a decision and its helpers in the worker log group, use this Logs Insights query and narrow the time range to the employee’s activity.

```text
fields @timestamp, agent_id, work_id, traceId, operation, callId, parentCallId, model, directTokens, subagentTokens, totalTokens, partialCalls
| filter operation in ["model.decision", "model.subagent"]
| sort @timestamp desc
| limit 100
```

An activity records the decision’s main observable action. Workspace activity takes precedence when a decision runs a command or edits files. The trigger describes what woke the employee. A project needs one unambiguous project ID from the decision or its current context and a matching project in this run. Other usage appears as **Unallocated**. The report never searches private content to infer a project. No prompt, response, file path, shell text or credentials enter these counters.

The [rate catalog](../src/model-rate-catalog.json) prices each recorded UTC day using the latest entry effective that day for its exact Bedrock model ID. The owner can [edit rates](COST-REPORTS.md) without redeploying. Rates represent USD per million regular input, cache-read input, cache-write input and output tokens. The estimate subtracts reads and writes from total input before pricing each bucket. Reasoning tokens are included in output. Before the first dated regional and global standard estimates, only the legacy U.S. Sol pilot estimate applied, including regular input pricing for cache writes. Long-context pricing, service tiers and cache durations can change actual charges. [AWS Bedrock pricing](https://aws.amazon.com/bedrock/pricing/)

The usage report exposes `directUsage` and `subagentUsage` for each group, including individual employee rows. `pricingStatus` is `complete`, `partial`, `unpriced` or `no_usage`. A partial total is the estimated amount for the available measurements and rates. If a provider omits cache counts, the estimate treats unclassified input as ordinary input and marks the result partial. Tokens reported against an unknown price contribute to `unpricedTokens`. Missing token counts remain unknown. An empty or wholly unpriced period returns a null estimate. AWS Cost Explorer supplies separately reported service charges.

The reporting path has no spending controls. If a callback fails, the worker emits a content-free `cost.record` failure and keeps the decision. Missing or malformed traces, unmatched helpers and interrupted reporting mark the parent decision partial when it can be recorded. If the parent span is missing, the worker uses only the difference between adjacent cumulative SDK summaries. Across a gap or counter reset, unavailable totals stay unknown. A process killed before reporting can leave no receipt. The worker limits time spent on helper writes and gives the parent a separate attempt. These estimates can overlap AWS charges. Compare them with billing records separately.

## Employee activity timeline

In Communications, inspect one delivery and follow its message and turn links into Activity. A poll can detect a priority message during work. Listing its metadata, opening its body, passing it to the model on a subsequent turn and completing the delivery are separate observations. None alone demonstrates understanding, a substantive reply or a verified external effect. Linked replies show what the sender attempted. Check provider receipts and the resulting product independently.

The owner can inspect a turn’s sanitized command details, duration, result, any observed service denials, related helper activity and metered model calls. Review the employee’s recorded decision and next step alongside this evidence. A successful shell exit can include failed AWS calls. A helper can remain open without doing work. Observed call times and pseudonymous references help assess overlap. Missing events and unknown prices stay unknown. Estimates include measured helpers once. Compare tagged spend in Costs separately, checking billing lag and overlap.

These links accumulate prospectively. Older assessments have no backfill. The company store retains the indexes until a scoped reset. Owner detail reads create audit events. Raw arguments, message text, unrestricted paths, credentials, private prompts and hidden reasoning stay out of these events. Use CloudWatch for platform diagnostics under its separate retention policy.

The owner’s Activity view reads the company’s DynamoDB table. Each personal turn has a stable ID. Opening the turn shows linked business events, broker tool receipts and observed native actions across employee process replacements. Filter by employee, event kind, outcome or time. Turn lookups use their own chronological partition. Other filters read bounded pages of the company event partition, including compatible historical records. The response cursor belongs to the original run and filters.

Filter Activity by `native.subagent` to see Codex helper operations under the parent employee’s turn. The action and status describe the SDK call. A completed spawn confirms the helper started. Only the parent can report the verified work. The callback omits prompts, child thread identifiers, private state and answers.

For project provisioning, inspect direct AWS activity under the employee task role. Provisioning no longer produces employee API receipts. A successful command exit alone cannot verify deployment. Check the service state and released revision. Use `native.shell` for commands, `native.file` for edit counts and `aws.denied` for AWS diagnostics. The owner can filter `activity.timeline` by `turnId` and `itemId` together to see a command and its AWS observations. Follow the response cursor even when a filtered page has no rows.

For operations covered by [employee access requirements](EMPLOYEE-AWS-ACCESS.md), search loaded Activity events by `requirementId`, such as `worker.cfn.list`, `worker.ecs.inspect` or `worker.dns.list`. Diagnostics show the target class and observation path. In CloudWatch, filter by the same fields.

- `worker-shell` identifies a command or a denial observed in its output. A successful shell exit can include an earlier AWS failure. A command label alone cannot prove which principal called AWS.
- `employee-api` identifies a rejection from the application API's separate AWS call. If a dependent permission failed, the requirement follows the original API operation while the denied permission stays visible.
- Correlate the turn and command with the request ID and available provider records before inferring retry, recovery or customer impact. Each release still needs direct evidence under the worker role.

The Codex SDK callback records a safe command label such as `aws ecs list-clusters`, shell outcome, exit code, observed denial count and a failure category when available. Complex commands may have only a tool name or the label `shell`. The elapsed time measures the interval between observed start and completion. An interrupted stream records an unknown outcome for an open item when possible. A start without a terminal record leaves the outcome unconfirmed. A recording outage emits a telemetry failure and the employee can continue working.

The worker writes structured CloudWatch events for each observed SDK item and emits a child OpenTelemetry span on completion. A terminal shell event records the observed duration when the stream included a start. Join `agent_id`, `turnId` and `itemId` across the portal and CloudWatch. An `aws.denied` event includes the observed IAM action in `awsAction`, its source in `awsActionSource` and the API operation in `awsApiAction` when both are available and differ. The role, target and request fields are present only when the provider supplies enough information.

```text
fields @timestamp, agent_id, requirementId, accessPath, targetClass, commandName, status, exitCode, durationMs, awsApiAction, awsAction, awsActionSource, reasonCode, awsPrincipal, awsResource, awsRequestId, turnId, itemId, traceId
| filter operation in ["native.shell", "aws.denied"]
| sort @timestamp desc
| limit 100
```

An AWS observation can describe an earlier failure. For example, a successful stack event query can return two failed operations. Read the shell status separately from each denial. The action source distinguishes an explicit IAM action in the message, an API operation, an inference from the CLI command and an unknown action. An ECS request can fail because a dependent IAM action was denied. When the service reports both, the activity includes the API operation and the underlying denied action. Use the AWS request ID to confirm a report against provider records when available. Unfamiliar operation names, non-UUID request IDs, targets and caller roles use opaque fingerprints. A literal wildcard scope is shown separately. An assumed role keeps the same fingerprint across sessions.

The observer examines up to 131,072 characters of command output, sampling both ends of long responses. It records at most 16 distinct observations per command. Repeated lines and retried callbacks are deduplicated. A later query of the same stack can report the same incident again. Diagnostic text is untrusted and can be incomplete. No shell arguments, raw output, credentials or private model reasoning are collected by this observer.

A direct failed model attempt records `model.failed` with its usage receipt. A delivery retry records `turn.interrupted` in the journal. Both can describe the same incident. Use the employee’s current agenda for pending recoveries and absent or overdue personal reminders. Successful recovery clears the current warning and preserves event history.

Company tool starts and returns are committed with their employee journal entries. The timeline links an available trace ID and resource identifiers such as a chat thread, PR and SHA or file checksum and version. Messages, command lines, output, diffs and paths stay in their appropriate company records and employee workspace.

## Local development

To send the same sanitized work spans to a developer-operated OTLP HTTP receiver, start the app with `PEROTTINO_TELEMETRY=otlp`, `PEROTTINO_SERVICE=local` and `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces`. Without an explicit telemetry mode, applications run locally without exporting. Run `node --test test/telemetry.test.mjs` to exercise W3C propagation, asynchronous links, export to a temporary receiver, dropped private fields, and quiet idle processing.

## Git and email operations

The GitHub review Lambda writes structured records to the hosted company log group under the `git` service. A Git handoff, peer review or merge carries the employee, available work identifiers, exact commit SHA, PR number and outcome. A confirmed merge adds the merge SHA. Use `projectId`, `taskId` and `commitSha` to match these records to the resident employee’s work. Employees record test commands, results and project deployment identifiers in task evidence. Application runtime logs live with the AWS resources that each project provisions.

The mail stack's `mail-in` service records accepted company message IDs and counts ignored recipients or receipts. The `mail-out` service records dispatch attempts, a queued message awaiting sender verification, uncertain sends and SES delivery events. Search for the company's `messageId` to follow a dispatch through its provider receipt. An empty scheduled drain emits no application record. Outbound mail awaiting verification has no send attempt. The `sent` status follows SES acceptance and the `delivered` status follows a matching provider delivery event.

These three provider services use `PEROTTINO_TELEMETRY=logs` and their existing log-writing roles. Correlation fields are searchable in CloudWatch Logs Insights. The exporter and per-operation custom metrics are disabled in this mode. The provider records use the same field allowlist as the company runtime. Mail addresses, subjects, message text, GitHub tokens, review text and submitted files stay in their authorized systems.
