# Hosted company

Each active employee runs as a standalone Fargate task and checks its own chat deliveries, email and work on a pulse. The factory creates the CEO when the stack is commissioned. A successful hire receives a durable employee identity before its own task starts. The owner can contact the CEO through the HTTPS console and pause the company through the factory. DynamoDB stores the directory, reporting relationships, work, memory and lifecycle records. A replacement process can resume the same employee's work.

```mermaid
flowchart LR
  Human[Owner] --> HTTPS[API Gateway HTTPS] --> Web[Owner console Lambda]
  Web --> Owner[Owner API]
  Employee[Resident Fargate employee] --> Manager[Employee API]
  Manager --> DB[(DynamoDB)]
  Owner --> DB
  Manager --> Launch[Factory validates and launches]
  Owner --> Launch
  Bootstrap[CloudFormation lifecycle] --> Repair[Agent factory]
  Events[ECS stopped event or scheduled repair] --> Repair
  Repair --> Launch
  Launch --> Employee
  Employee --> Model[Bedrock model]
  Employee --> GitHub[GitHub project repository]
  Employee --> AWS[Project AWS resources]
  Manager --> Reviewer[GitHub App review Lambda] --> GitHub
  SES[SES inbound and outbound] <--> Mail[Mail adapters] <--> DB
  Manager --> Browser[On-demand AgentCore Browser]
  Owner --> Browser
```

The default headcount limit is **100 employees**, including the CEO. Each active employee has a dedicated Fargate task and incurs compute, memory and public IPv4 charges throughout its lifetime. A 30-second idle pulse amounts to about 87,600 pulses per employee in a 730-hour month. Each pulse can perform several DynamoDB operations. The factory's five-minute infrastructure repair rule runs about 8,760 times over the same month. [Account setup and cost assumptions](PORTABILITY.md)

The hosted template provisions application traces, low-cardinality metrics, an operations dashboard and a failure alarm. The application emits spans during active work. Local development supports an optional OTLP receiver. [Telemetry and operator queries](TELEMETRY.md)

## Account and region inputs

From a checkout at the reviewed revision:

```bash
npm ci
npm run synth:hosted
npm run synth:hosted -- --config /private/hosted.json --provenance /private/provenance.json --outdir /private/assembly
node --test --test-isolation=none test/infra-hosted.test.mjs
```

The default synth uses [synthetic target values](example-hosted.json) and [synthetic provenance](example-provenance.json). The private synth emits a compact `Hosted.template.json` and its account-specific assembly. The application writes its operational state to the table in this stack. The separate foundation template covers additional corporate infrastructure.

| Input | Required target information |
| --- | --- |
| `account`, `region` | AWS commercial account and region with Fargate, Lambda container images, API Gateway, DynamoDB, the selected Bedrock profile and AgentCore Browser available. |
| `vpcId`, `publicSubnetIds` | Existing public subnets in this VPC with an internet-gateway route, functional VPC DNS and appropriate network ACLs. The factory assigns a public IP to each resident. The security group has outbound TCP 80/443 and no ingress rules. Multiple AZs give Fargate more placement options. |
| `lambdaImage`, `workerImage` | Distinct, digest-pinned Linux x86_64 images in one private ECR repository in the target account and region. The runtime-bootstrap stack grants the scoped Lambda functions image retrieval. The Fargate execution role pulls the employee image and delivers logs. |
| `ownerSecretArn` | Full ARN of the target's Secrets Manager secret containing `username` and a salted Argon2id `passwordHash`. The bootstrap uses service-managed encryption. For customer-managed encryption, review decrypt access on the exact key before use. |
| `permissionsBoundaryArn` | Approved IAM boundary in the target account. Hosted roles use the project path `/factory/<scope>/` and this boundary. |
| `bedrockModel` | Default Bedrock model or inference profile ID. Choose an active text model available in the installation's Region. |
| Optional `bedrockCatalog` | Set to `true` for [live model discovery](#bedrock-model-access) and direct model ID entry. Omit or set to `false` to keep explicit profile grants. |
| `bedrockResourceArns` | Required for explicit grants only. Supply the source inference profile ARN and all permitted destination model ARNs. |
| `projectsGitReviewerSecretArn` | Optional `ProjectsGitReviewerSecretArn` output from the credential stack for a separate GitHub review identity. Requires a writer PAT in the same AWS account and Region. Only the Git Lambda reads this slot. |
| `projectsGitSecretArn`, `projectsRepository` | Exact Secrets Manager ARN of the projects-only PAT and the fixed company projects repository. ECS injects it into the worker as GH_TOKEN using the execution role. The Git Lambda can read it to inspect repository data. |
| Optional `additionalBedrockModels` | With explicit grants, provide the ID and exact resource ARNs for each additional supported profile, up to eight profiles including the default. |
| Optional `mailDomain`, `mailOutbound` | Dedicated verified SES domain and external-send switch. Operate the separate mail stack before enabling external sends. |
| Optional `browserProfiles` | Operator-approved catalog of existing AgentCore profile IDs, labels and allowed HTTPS origins. The owner assigns profile access in the portal. Every employee can start a clean session. |
| Optional `bootstrapCeo` | Defaults to true on the first creation of a new company. Set false to install an empty workforce. Later stack updates, retried lifecycle requests, repairs and company resumes retain the existing roster. After retirement the owner can explicitly appoint a successor with a fresh employee ID using `commission-ceo`. [Retirement and succession](RETIRE-WORKFORCE.md) |
| Optional `employeeLimit` | Integer from 1 through 100, default 100. Increasing the limit makes additional hires possible. Review existing staff before lowering it. |
| Optional `modelRates` | Map each exact configured profile ID to `{ "input": 2.20, "cachedInput": 0.11, "output": 11.00 }` in USD per million tokens. Values shown are illustrative. Use nonnegative rates with up to two decimals. A missing rate triggers a synthesis warning and appears in Settings before use. Validate new rates before enabling profiles. |
| Optional `employeeRuntime` | Omit or set `legacy` to keep the current decision loop. Set `codex` to add `PEROTTINO_EMPLOYEE_RUNTIME=codex` to the employee task only. The new path uses the existing task, broker, Bedrock profiles and grants. |
| Optional `workerSize` | `small` (default) is 0.25 vCPU and 1 GiB per active employee. `medium` is 0.5 vCPU and 1 GiB. `large` is 1 vCPU and 2 GiB. Profile task memory, pulse time and inference latency before increasing fleet-wide sizing. |
| Optional `customDomain` | Supply a public `hostname` and an issued regional ACM `certificateArn` for that name. Supply `hostedZoneId` to create one Route 53 A alias. With external DNS, use the `RegionalDnsName` and `RegionalDnsZone` outputs. The default public address is API Gateway's managed HTTPS endpoint. Configuring a custom domain disables that default endpoint. |

A hire starts a standalone task immediately. Its group identifies the employee, and a per-employee launch record fences retries and binds the ECS task ARN to that employee's generation. The hiring transaction checks company headcount. Existing employees retain their own tasks while idle. The factory revisits the directory in pages to recover missed infrastructure events. A retained installation's former concurrency setting and admission records have no effect on placement. [Factory integration tests](../test/factory.test.mjs)

### Bedrock model access

In company Settings, **Model capabilities** binds an exact model or profile ID to a supported protocol adapter and allowed reasoning levels. Explicit profile choices take precedence over the underlying model. Unknown models use the unverified generic Converse adapter and provider defaults. Test a representative tool call before relying on a new protocol or model. A new wire protocol still requires implementation. **Costs → Manage rates** handles effective dates and source attribution separately.

To use the regional catalog, set `"bedrockCatalog": true` in the private hosted configuration, keep `bedrockModel` as the default and deploy the worker and broker together. The catalog replaces the explicit ARN and additional-model lists. A change to either list has no effect in catalog mode. The deployment sets `PEROTTINO_BEDROCK_CATALOG=1` on the worker and company functions. The authenticated owner API loads model and inference profile metadata in **Settings → Agent configuration**. The catalog can grow without increasing the task environment or IAM policy size.

The owner API role can call `ListFoundationModels` and `ListInferenceProfiles` in the configured Region. The employee task role can invoke foundation models in that Region, use system and application inference profiles in the same account and Region, and invoke other destination models through those profiles. A global profile may process requests outside the source geography. Review [Bedrock routing and permission requirements](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-prereq.html) when data residency matters. The platform grants no Marketplace subscription permissions. Account entitlements, the permissions boundary, service control policies, provider requirements and quotas still apply.

Search by provider, model name or ID, or paste a Bedrock model or profile ID in **Edit configuration**. Discovery caches responses for five minutes and retries partial results after 15 seconds. Only the owner editor needs the catalog. Employee pulses read saved settings without listing models. Local installations can opt in with `PEROTTINO_BEDROCK_CATALOG=1` and an AWS Region. Discovery uses the configured local AWS SDK identity. No credentials are needed to run tests with the fake catalog and simulated inference.

The OpenAI GPT Responses models retain the native Codex provider. Other IDs use a per-session loopback adapter that maps Codex tool calls and responses to Bedrock Converse. The adapter signs requests with the employee task identity. Select a model with text, system prompt and tool support. Image generation, embeddings, ranking and audio models cannot drive an employee session. Provisioned-only entries require separate capacity. Direct IDs may be unverified. Failure does not switch the employee to a different provider. Local integration tests use a simulated Bedrock client. A provider switch starts a new SDK thread with the employee’s durable context and workspace.

The company, a role or an individual can use provider-default reasoning and set a Converse output budget. The default is 4,096 tokens. The selected model can have a lower limit. Nova 2 Lite high reasoning manages its own output budget. Model families with verified effort parameters have explicit levels, including high and, where supported, extra high and max. Other models use the provider default. Direct messages, email, group messages and configuration refresh can each be set from 1 second to 24 hours. Short intervals increase polling charges. Guidance fields accept 16,000 characters, subject to the 96 KiB request limit. Version history and owner-controlled employee preference limits remain in effect.

Discovery establishes which entries Bedrock advertises. Successful use also requires a compatible model and active access. Check that the dashboard lists providers, inspect the effective model for one employee, and use an authorized test delivery to verify a response and a successful tool call. Verify the selected model in usage telemetry. Pricing may be unavailable even for models that run. Before returning to explicit grants, restore any overrides to permitted models and supply matching profile and model ARNs for the installation. Explicit grants retain the existing `us.openai.*` and `global.openai.*` profile validation.

### Choosing the employee runtime

For a fresh Codex installation, copy the example hosted configuration, replace its synthetic deployment inputs and set `"employeeRuntime": "codex"`. Synthesize with the private config and provenance arguments above. Inspect `WorkerTask.Properties.ContainerDefinitions[0].Environment`. The runtime switch adds no service, IAM grant or model. Keep the worker and broker on the same release. For an existing installation, suspend the workforce, reconcile open effects and verify no running or pending tasks before changing the setting. Use the same procedure to switch back. Review explicit reminders and waits before rollback, since the legacy loop schedules periodic turns.

Run `PEROTTINO_EMPLOYEE_RUNTIME=codex PEROTTINO_AGENT_MODE=local npm start` after the [local setup](../README.md#run-locally) to exercise the same resident tools with the offline fixture. Send a two-line DM with `hire Engineer` on the first line and a first assignment on the second. The fixture uses local storage and a deterministic stand-in for the SDK. It cannot run real model commands in the owner server. The separate local Bedrock decision worker supports only the legacy path. Run `node --test test/employee-runtime-wiring.test.mjs test/infra-hosted.test.mjs` to verify local continuity, replacement, delegated work and the synthesized switch.

## Resource names

For a fresh deployment, the prefix defaults to `perottino-co-<environment>`. For example, the development owner console function is `perottino-co-dev-owner-console`. The platform defines five core Lambda functions. Enabling external mail adds two, for a total of seven. Project-owned applications run in the infrastructure described in each project’s repository.

| Purpose | What the function does |
| --- | --- |
| `owner-console` | Serves the authenticated console through API Gateway. |
| `owner-api` | Executes company commands authorized for the owner. |
| `employee-api` | Authenticates a resident and gives it scoped access to its own inbox, tasks and shared company data. |
| `agent-factory` | Handles lifecycle events and reconciles resident Fargate tasks. |
| `github-review` | Publishes independent PR reviews and verifies GitHub handoffs and merges. |
| `mail-inbound` | Routes mail received from SES to an employee. |
| `mail-outbound` | Dispatches mail through SES and processes delivery feedback. |

Use `resourceNamePrefix` for an installation-specific prefix. Set `factoryScopedNames` when the deployment role requires the `factory-<scope>-r-` namespace. A guarded Lambda can then be called `factory-<scope>-r-owner-console` and its `Name` tag can identify it as `perottino-co-dev-owner-console`. Plain CloudFormation templates expose the naming parameters as `ResourceNamePrefix` and, where applicable, `FactoryScopedNames` and `ExistingDeployment`.

For upgrades from the original one-letter function names, set `existingDeployment` in the hosted configuration and select the matching options in the companion stacks. Read service identifiers from the current stack outputs, including `StateTableName` and `CorporateFilesBucketName`. The upgrade can preserve physical names and logical IDs for resources with stored data or external consumers. [Naming standard](../ENGINEERING.md#infrastructure-naming-standard) · [Upgrading an installation](PORTABILITY.md)

Supply full factory stack tags, preserve immutable creation attribution on subsequent releases and read back physical IDs and resource-specific tags. Check the ECR repository's `factory:s` and `perottino:purpose=runtime-images` and the owner verifier's corresponding scope and `perottino:purpose=owner-verifier`. The hosted role policies enforce those tags when pulling worker images or reading the verifier. Durable table data and 14-day CloudWatch Logs groups are retained across replacement and deletion. Enable termination protection on the CloudFormation stack when deploying the synthesized template directly.

## Lifecycle and trust

- **Deployment.** CloudFormation's `Custom::ResidentCompany` calls the infrastructure factory on creation, update and deletion. With default bootstrap enabled, initial creation starts a billable CEO. Verify the new task reaches ECS `RUNNING` and the bound employee generation records a heartbeat. With `bootstrapCeo: false`, a new installation should have an empty directory and zero employee tasks. On updates, verify the current roster and suspension state against the pre-release baseline, then check the task definitions and heartbeats for expected residents. Start a live messaging test only when the owner requests one, using a fresh thread and a unique run ID. CloudFormation, factory-specific `lambda:InvokeFunction`, IAM role creation and constrained `iam:PassRole` are among the deployment permissions. Include `CAPABILITY_NAMED_IAM` when creating the change set. Prepare the ECS service-linked role and long ARN formats where an account restricts their creation.
- **Identity.** The ECS task definition and application image are shared. The factory binds each launch to an employee ID, generation, company execution epoch and per-run capability. Protect access to ECS task descriptions, launch requests, provider audit records and factory storage, which may expose sensitive launch overrides. The resident passes only its own identity to the corporate tools. Model prompts, chat and employee memory must never receive a capability. The factory checks the current binding, authority and direct-report relationship before applying management actions.
- **Access boundaries.** Web and employee roles use separate owner and manager broker entry points. Both roles send traces to X-Ray. The worker calls its Bedrock model and uses the employee broker for AgentCore Browser. The broker checks employee network access, per-profile grants and session ownership. Document sessions last up to 90 seconds and interactive sessions up to 15 minutes. The employee API checks the actor and current task binding. The lifecycle, employee API and owner API roles use the same boundary and separate permissions. Only the employee API receives the additional application deployment grants. Only the owner API can initialize payment slots. Factory-private records and the company's versioned work records are accessible only through the broker from these clients. The web role reads the designated owner verifier. During assigned project work employee shells use the projects writer credential and the task role’s scoped AWS permissions. Every employee uses the same project resource namespace. [Project infrastructure scope](DELIVERY.md) The review Lambda holds the independent GitHub App credential.
- **Continuity.** A stopped-task event and five-minute repair pass reconcile the employee's desired state against its exact ECS task. A confirmed failure retries automatically with backoff capped at 15 minutes. An ambiguous placement reuses the original ECS client token. After 45 minutes the factory checks for a matching task in two ECS inventories at least two minutes apart before creating a fresh launch intent. The directory exposes placement retries. Pausing or firing an employee fences its generation and stops its task. Manual termination of an active employee's task triggers recovery.
- **Release and recovery.** Keep the prior image digests, configuration and table recovery references. A stack update passes the new task definition, image, subnet placement and headcount limit to the factory. Changing headcount alone preserves the worker task definition. Company-wide suspension is durable across ordinary updates. Scope a release's new generations to the intended changed runtime; the directory, pending work and memories survive task replacement. CloudFormation resource dependencies keep the control functions, roles and task definition available while draining a deleted stack. Review and reconcile any failed custom-resource callback before retrying.
- **Operator pause.** The HTTPS owner console has separate company and employee controls. Confirm the company action in the banner, then refresh to check for pending stops. Resume can start eligible employees and incur charges. It preserves individual pauses. The portal rejects stale changes and blocks resume during known pending stops. For the operator route, invoke the Lambda identified by the `OwnerFactoryArn` stack output with `{"operation":"pause-company","requestId":"<new UUID>"}` using an AWS identity authorized for `lambda:InvokeFunction` on that ARN. Reuse the same request ID to reconcile an ambiguous response. Verify the company's suspension record, stopped workers and absence of replacement launches after repair. A launch already accepted by ECS can briefly incur charges while it drains. After review, `{"operation":"resume-company","requestId":"<different UUID>"}` resumes eligible employees. A pause and a stack deletion have distinct lifecycle semantics. Stack deletion persists the deployment stop before draining, preventing scheduled or late STOPPED events from reactivating the company.
- **Readiness.** Verify project writes, independent review, Fargate and WebSocket delivery, mail and sign-in for the deployed source revision. Record the observed results from the dashboard. This records a manual check and never sends mail, authenticates to GitHub or starts a deployment. A reviewer secret slot alone leaves approval unavailable until an owner confirms a successful review. A new source revision requires fresh checks. Recheck after any configuration or enrollment change.
- **Retiring task definition revisions.** CloudFormation retains each replaced worker task definition revision and the final revision on stack deletion. A registered revision is configuration and accrues no Fargate compute charges. The factory’s existing drain procedure stops running employees. Record each revision ARN and its image digest in the private release inventory. After verifying that a revision has no running or pending tasks and its rollback window has closed, include the exact revision in the owner-approved cleanup plan. An operator authorized for `ecs:DeregisterTaskDefinition` can then deregister that revision explicitly.
- **Incidents.** Check the task binding and desired state, ECS task status and stopped reason, factory errors and the latest employee pulse. A task can remain RUNNING and billable while its application is unresponsive. Reconciliation uses ECS task status. A stale pulse calls for investigation and an owner-authorized pause or restart. Do not print ECS container overrides in diagnostics. After a partial launch, reconcile the existing request token and task before retrying. During an image/role/network failure, pause the affected employee or company to control costs while fixing the cause. Verify a fresh generation claims prior work without duplicating a hire, reply or artifact. For a failed restore, retain existing table and backup references. Restore DynamoDB PITR into a separate table, verify company state, unique handles, hire receipts, task generations, pending work and memories, and keep the old workforce paused before switching the data source. A restored binding for a terminated task requires factory reconciliation.
- **Upgrading an earlier deployment.** If an earlier per-message workflow stack was actually deployed, first stop new submissions and reconcile in-flight workflows, failed deliveries and leased turns against the existing table. Review removal of the old stream mapping and state machine, and check separately retained failure stores. Clean up only inventoried resources under an approved plan. The resident architecture starts billable tasks as part of the new release. Provider quotas, production model calls, browser sessions, lifecycle retirement, cross-account restoration and actual billing must be verified in the chosen account.
