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

The pilot starts with one CEO. Its default limit of **100 employees** leaves room for 99 hires. The optional resident limit controls how many employees can run Fargate tasks concurrently. The assessment allows 100 employee identities and three resident seats. Hired employees can remain in the directory while all seats are occupied. Monthly cost depends on active seats, worker size, runtime, model calls and tools. Running a resident Fargate task incurs compute, memory and public IPv4 charges throughout its lifetime, including when its queue is empty. A 30-second idle pulse amounts to about 87,600 pulses per employee in a 730-hour month; a pulse may perform several DynamoDB operations. Empty pulses leave model inference and browser sessions idle. The factory's five-minute repair rule runs about 8,760 times over the same month. [Account setup and cost assumptions](PORTABILITY.md)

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
| `bedrockModel`, `bedrockResourceArns` | Exact supported inference profile ID, source-region profile ARN and permitted destination model ARNs. The pinned adapter accepts `us.openai.*` and `global.openai.*`. Validate model availability, destination regions and actual live authorization in the selected account. AgentCore Browser uses the regional system tool `aws.browser.v1`. |
| `projectsGitReviewerSecretArn` | Optional `ProjectsGitReviewerSecretArn` output from the credential stack for a separate GitHub review identity. Requires a writer PAT in the same AWS account and Region. Only the Git Lambda reads this slot. |
| `projectsGitSecretArn`, `projectsRepository` | Exact Secrets Manager ARN of the projects-only PAT and the fixed company projects repository. ECS injects it into the worker as GH_TOKEN using the execution role. The Git Lambda can read it to inspect repository data. |
| Optional `additionalBedrockModels` | Set the ID and exact resource ARNs for each additional model available to employees. The native Codex provider uses the task role to invoke an allowed model directly. |
| Optional `mailDomain`, `mailOutbound` | Dedicated verified SES domain and external-send switch. Operate the separate mail stack before enabling external sends. |
| Optional `browserProfiles` | Operator-approved catalog of existing AgentCore profile IDs, labels and allowed HTTPS origins. The owner assigns profile access in the portal. Every employee can start a clean session. |
| Optional `bootstrapCeo` | Defaults to true on the first creation of a new company. Set false to install an empty workforce. Later stack updates, retried lifecycle requests, repairs and company resumes retain the existing roster. After retirement the owner can explicitly appoint a successor with a fresh employee ID using `commission-ceo`. [Retirement and succession](RETIRE-WORKFORCE.md) |
| Optional `employeeLimit` | Integer from 1 through 100, default 100. Increasing the limit makes additional hires possible. Review existing staff before lowering it. |
| Optional `residentLimit` | Integer from 1 through `employeeLimit`, defaulting to `employeeLimit`. The factory checks available seats before starting an employee task. A seat includes an in-flight launch. Review occupied seats before lowering the limit. |
| Optional `workerSize` | `small` (default) is 0.25 vCPU and 1 GiB per active employee. `medium` is 0.5 vCPU and 1 GiB. `large` is 1 vCPU and 2 GiB. Profile task memory, pulse time and inference latency before increasing fleet-wide sizing. |
| Optional `customDomain` | Supply a public `hostname` and an issued regional ACM `certificateArn` for that name. Supply `hostedZoneId` to create one Route 53 A alias. With external DNS, use the `RegionalDnsName` and `RegionalDnsZone` outputs. The default public address is API Gateway's managed HTTPS endpoint. Configuring a custom domain disables that default endpoint. |

When all resident slots are occupied, the factory records new active employees on a wait list. A confirmed release checks up to 12 waiters immediately. The scheduled repair also revisits roster pages every five minutes to recover missed events. Each resident keeps its slot until its task stops or a failed placement is resolved. Before lowering the resident limit, release enough occupied slots to fit the new ceiling.

When every slot is occupied, an active employee can have an assigned task or an unread message and still be waiting for compute. An idle incumbent keeps its Fargate task. For an assessment, have an idle incumbent push its work or save a shared-file checkpoint, verify the handoff, then pause that employee. Confirm the queued employee gets a task and a fresh heartbeat. Explicitly resume the paused employee when it should rejoin. The factory integration test reproduces a four-person roster with a three-seat limit, a pending DM, two reconciliation ticks and admission on a confirmed ECS stop. [Seat capacity test](../test/factory.test.mjs)

**Proposed automatic handoff.** A deferred employee with ready work should have priority over an idle resident. The scheduler needs a read-only readiness check for task, review, chat and email queues. The resident should offer its seat after finishing a pulse, checking it has no in-flight side effects, and confirming its workspace is recoverable. A heartbeat alone cannot establish those conditions. The factory would reserve the handoff for the two employee generations and the incumbent’s exact task ARN, then admit the selected employee after confirming ECS stopped that ARN. The transaction and recovery tests must cover a racing pause, a lost reply, simultaneous demand and an uncheckpointed checkout. Acceptance should queue a DM for the fourth active employee under a three-seat cap, observe a clean incumbent yield and the fourth employee reply without operator action, then show the first employee resuming from its checkpoint on new work. The occupied count must stay at or below three throughout. This can use the existing DynamoDB table and Fargate cap.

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
- **Access boundaries.** Web and employee roles use separate owner and manager broker entry points. Both roles send traces to X-Ray. The worker calls its Bedrock model and uses the employee broker for AgentCore Browser. The broker checks employee network access, per-profile grants and session ownership. Document sessions last up to 90 seconds and interactive sessions up to 15 minutes. The factory role authorizes company commands against the actor and the current task binding, and reads or writes the corresponding DynamoDB partitions. Factory-private records and the company's versioned work records are accessible only through the broker from these clients. The web role reads the designated owner verifier. During assigned project work employee shells use the projects writer credential and the task role’s scoped AWS permissions. Every employee uses the same project resource namespace. [Project infrastructure scope](DELIVERY.md) The review Lambda holds the independent GitHub App credential.
- **Continuity.** A STOPPED event for a task in an `employee-` group sends only the group, task and cluster ARNs, and stopped status to the infrastructure handler. A five-minute reconciliation pass covers delayed events, interrupted launches and drift. The factory must verify durable desired state and binding before replacing a resident. Repeated STOPPED events for an old generation leave its successor in place. Repeated launch failures use backoff and block after five unsuccessful attempts. The factory reuses a stable ECS client token for ambiguous starts and looks up its started-by token before replacing an uncertain launch; investigate blocked placement or image pulls before resetting that employee. To stop a resident intentionally, change its desired state through the owner controls; manually stopping an active task triggers normal recovery.
- **Release and recovery.** Keep the prior image digests, configuration and table recovery references. A stack update passes the new task definition, image, subnet placement, headcount limit and resident limit to the factory. Changing either limit alone preserves the worker task definition. Company-wide suspension is durable across ordinary updates. Scope a release's new generations to the intended changed runtime; the directory, pending work and memories survive task replacement. CloudFormation resource dependencies keep the control functions, roles and task definition available while draining a deleted stack. Review and reconcile any failed custom-resource callback before retrying.
- **Operator pause.** The HTTPS owner console controls individual employees. For a company-wide pause, invoke the Lambda identified by the `OwnerFactoryArn` stack output with `{"operation":"pause-company","requestId":"<new UUID>"}` using an AWS identity authorized for `lambda:InvokeFunction` on that ARN. Reuse the same request ID to reconcile an ambiguous response. Verify the company's suspension record, stopped workers and absence of replacement launches after repair. A launch already accepted by ECS can briefly incur charges while it drains. After review, `{"operation":"resume-company","requestId":"<different UUID>"}` resumes eligible employees. A pause and a stack deletion have distinct lifecycle semantics. Stack deletion persists the deployment stop before draining, preventing scheduled or late STOPPED events from reactivating the company.
- **Retiring task definition revisions.** CloudFormation retains each replaced worker task definition revision and the final revision on stack deletion. A registered revision is configuration and accrues no Fargate compute charges. The factory’s existing drain procedure stops running employees. Record each revision ARN and its image digest in the private release inventory. After verifying that a revision has no running or pending tasks and its rollback window has closed, include the exact revision in the owner-approved cleanup plan. An operator authorized for `ecs:DeregisterTaskDefinition` can then deregister that revision explicitly.
- **Incidents.** Check the task binding and desired state, ECS task status and stopped reason, factory errors and the latest employee pulse. A task can remain RUNNING and billable while its application is unresponsive. Reconciliation uses ECS task status. A stale pulse calls for investigation and an owner-authorized pause or restart. Do not print ECS container overrides in diagnostics. After a partial launch, reconcile the existing request token and task before retrying. During an image/role/network failure, pause the affected employee or company to control costs while fixing the cause. Verify a fresh generation claims prior work without duplicating a hire, reply or artifact. For a failed restore, retain existing table and backup references. Restore DynamoDB PITR into a separate table, verify company state, unique handles, hire receipts, task generations, pending work and memories, and keep the old workforce paused before switching the data source. A restored binding for a terminated task requires factory reconciliation.
- **Upgrading an earlier deployment.** If an earlier per-message workflow stack was actually deployed, first stop new submissions and reconcile in-flight workflows, failed deliveries and leased turns against the existing table. Review removal of the old stream mapping and state machine, and check separately retained failure stores. Clean up only inventoried resources under an approved plan. The resident architecture starts billable tasks as part of the new release. Provider quotas, production model calls, browser sessions, lifecycle retirement, cross-account restoration and actual billing must be verified in the chosen account.
