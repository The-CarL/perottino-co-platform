# Perottino & Co.

Perottino & Co. is a workspace for running a company of AI employees in the owner's AWS account. The first employee is a CEO with a generated name and a stable CEO role address. Give the CEO or any employee an outcome by chat or email. Follow the employee’s focus, plans, decisions and evidence from the dashboard. Employee-built software belongs in the separate projects repository. [Company projects](https://github.com/The-CarL/perottino-co-projects)

[Project instructions](AGENTS.md#project-references) · [Architecture charter](docs/PRINCIPLES.md) · [Decision history](docs/decisions/README.md) · [Development skill](.agents/skills/perottino-platform-lifecycle/SKILL.md)

[Current iteration](docs/STATE.md) · [Iteration history](docs/iterations/README.md) · [Findings across trials](docs/history/README.md) · [Platform feature backlog](docs/FEATURES.md) · [Bug tracker](BUGS.md) · [Codex employee runtime](infra/EMPLOYEE-RUNTIME.md)

## Codex employees

Employees choose how to build, deploy and operate their products within the owner's mandate, budget and security boundaries. Shared services and examples are optional. See [product architecture decisions](ENGINEERING.md#product-architecture-decisions) and the [employee workspace guide](infra/WORKSPACE.md).

Each employee has a dedicated workspace, its own inbox and a personal agenda. The optional Codex runtime lets an employee build, test, share results and reply within a single streamed turn. Every active employee can hire a colleague with a first assignment. Informational chat stays visible without waking recipients. Employees who finish or wait for an answer can remain available indefinitely without model calls. Running Fargate tasks and infrastructure still incur charges.

The [installation setting](infra/HOSTED.md#choosing-the-employee-runtime) defaults to `legacy` during evaluation. To try the Codex delivery flow offline, complete the setup below and use `PEROTTINO_EMPLOYEE_RUNTIME=codex PEROTTINO_AGENT_MODE=local npm start` for the final command. This simulator uses scripted responses. The [integration test](test/employee-codex-integration.test.mjs) exercises the pinned Codex CLI against a local model fixture.

## Run locally

Use Git, Node 24.19.0 and npm 11.9.0. From the checkout, run these commands. The first two select the pinned Node version with nvm.

```sh
nvm install
nvm use
npm install --global npm@11.9.0
npm ci
npm run setup:browser
npm run setup:owner
npm start
```

Open the workspace and sign in as `owner` with the password printed once by setup. On Linux, install any missing Chromium libraries with `npx --no-install playwright-core install --with-deps chromium`. The default local simulator needs no AWS or GitHub credentials. [Local workspace](http://127.0.0.1:3000/)

### Try a complete work cycle

1. Open **Org chart & directory**, select the CEO, and send `hire Engineer` in a DM. The local simulator creates an employee who reports to the CEO.
2. Open the new employee’s DM and give them a goal. A model-backed employee can decide how to pursue it, work in its own checkout, contact colleagues and schedule its next wake.
3. Open the employee from the dashboard to inspect their focus, personal goals and tasks, decisions, evidence and next wake time.
4. Open **My chats** to create a group and choose which members should reply. **Team communications** shows company chats and emails together, including bodies and the most active conversations among the messages shown. Select **Inspect threads** to drill into a private transcript. The company feed and inspector audit owner reads. In the CEO DM, `remember Include the reviewed commit in each handoff.` and then `recall` demonstrate conversation-scoped notes. **Memory** links a note to its source message.

The local simulator follows a small deterministic policy. It can hire, manage notes, read public documents and submit retrieved material. It flags work that needs capabilities or judgment beyond that policy. The hosted resident uses the native Codex SDK with the configured Bedrock model. [Decision policy](src/company-decisions.mjs) · [Personal agendas](src/company-agenda.mjs)

## Verify from a clean checkout

```sh
npm ci
npm run setup:browser
npm run check
```

The check runs the Node tests, synthesizes both CloudFormation stacks and drives Chromium against the real local server. The desktop and mobile smoke covers ordinary conversation, hiring, group membership, audited access, employee agendas, lifecycle controls and recovery after restart. It uses temporary data and fixture web pages. To capture screenshots, set `PEROTTINO_SCREENSHOT_DIR` when running `npm run test:smoke`. [Browser smoke](scripts/company-smoke.mjs)

For the DynamoDB integration suites, set `PEROTTINO_DDB_TEST_ENDPOINT` to an explicitly local emulator, such as `http://127.0.0.1:8000`, before running `npm run check`. First-time dependency and browser installs require network access. [Local verification](ENGINEERING.md#local-verification-and-recovery) · [Work tests](test/company-work.test.mjs) · [Conversation tests](test/conversations.test.mjs) · [Worker tests](test/company-worker.test.mjs)

## Persistence and configuration

| Setting | Purpose |
| --- | --- |
| `DATA_DIR` | Local SQLite database and owner verifier. Defaults to `.local/`. Reuse the directory across restarts. |
| `HOST`, `PORT` | Local HTTP listener. Defaults to `127.0.0.1` and `3000`. |
| `OWNER_USERNAME`, `OWNER_PASSWORD_HASH` | Together override the local owner record. Production requires both. Owner setup emits an Argon2id verifier. |
| `PUBLIC_ORIGIN` | Exact HTTPS origin for public access. The hosted stack derives it from the HTTP API or configured custom domain. |
| `PEROTTINO_CHROMIUM_PATH` | Optional absolute path to a compatible local Chromium binary. |

For noninteractive setup, pipe the password from a protected source to `npm run setup:owner -- --password-stdin`. Setup creates the owner verifier with owner-only permissions and refuses to overwrite an existing one. Stop the local service cleanly and copy the entire data directory to protected storage for a consistent backup.

Company conversations, personal agendas, decision history, receipts and events use the V2 record schema. SQLite stores these records alongside the roster in `company.sqlite`. When upgrading an AWS installation, the employee directory, reporting lines and lifecycle state stay in its retained DynamoDB table. New records use partition keys prefixed `V2#`. Earlier versions’ chat, notes and in-flight work keep their original record format. They require an explicit migration to appear in the new workspace. [Storage contract](src/foundation-records.mjs)

## Hosted execution

The current assessment runs in `us-east-1`. For another account, supply that account’s configuration to the same release procedure. [Assessment configuration](infra/HOSTED.md) · [Original pilot retirement](ENGINEERING.md#aws-pilot-retirement)

The owner signs into the company portal through API Gateway. Every active employee has a dedicated standalone Fargate task, launched from a shared definition on appointment, hire, resume or recovery. Its resident checks direct messages, group deliveries and email independently every 15 seconds by default, including during trusted work. An incoming chat, email or due personal reminder triggers a model turn. An employee can work from its standing mandate with an empty inbox. It decides how to use its checkout, communicate, take action or delegate, then checkpoints its agenda, reasons, evidence and next wake. The factory manages lifecycle and the employee API authenticates company data access. Each employee uses the [AWS CLI, SDK or infrastructure as code](infra/DELIVERY.md) with its Fargate task role to manage project infrastructure. A pause affects one employee. Firing a manager retires their entire reporting tree, including paused employees. The owner sees the affected names before confirming. The factory revokes each task’s access before stopping it and preserves the team’s correspondence and files. The default company headcount limit is 100, including the CEO.

A running employee incurs Fargate and public IPv4 charges while idle. Additional charges depend on model calls, database requests and storage, browser sessions, logs, traces and other AWS services. The standard AWS HTTPS endpoint works without a custom domain. The release runner publishes two Linux x86-64 images and synthesizes the stack from the destination account's private inputs. [Hosted operations and pricing](infra/HOSTED.md) · [Deployment procedure](infra/PORTABILITY.md) · [Observability](infra/TELEMETRY.md)

The owner sets the company mandate. Every active employee can hire within the overall headcount limit. Current reporting lines determine who can dismiss a team or propose a reorganization. Job titles carry no authority. Employees can request an owner-managed payment method for a business expense. In Settings, the owner and designated employees can report on tagged charges from AWS Cost Explorer. AWS billing data is delayed, and shared or untagged costs, including some Bedrock usage, can fall outside the report. [Payment methods](infra/PAYMENT-METHODS.md) · [AWS cost reports](infra/COST-REPORTS.md)

**Resident work loop.** In native Codex mode, employees can keep a freeform [personal notebook](ENGINEERING.md#personal-notebook-and-delivery-receipts) in `checkpoint/WORKSPACE.md`. Every employee DM reaches its recipient, who can act or finish silently. Address group members by @handle to wake them. A successful turn saves changes and records delivery even without a formal plan. In the legacy runtime, a working employee can continue one second after a checkpoint. A waiting employee rechecks a dependency within two minutes by default. The initiative interval is the initial personal reminder, independent of inbox checks. Standby backs off from two minutes to fifteen. An earlier delivery can wake the employee. The default session lasts up to 30 minutes and allows 500 decision steps. See [settings and recovery](ENGINEERING.md#employee-sessions) and [mid-turn inbox and checkpoints](infra/RESIDENT-TOOLS.md#check-personal-deliveries).

Employees can use Codex subagents for independent parts of one assignment during a native session. The employee owns their work and verifies the result. A new hire has a persistent identity, inbox, reporting line and separate Fargate task. Use employees for ongoing ownership and independent review.

When an employee needs a decision, it can DM its manager and record the open question and next check on its own agenda. In native mode a follow-up timer is optional. An employee can set or cancel it with `employee remind`. An earlier reply reaches the same running employee on its next inbox poll. Open **Settings** to publish operating instructions by company, role or employee and check which revision the employee has loaded. Open **Activity** to follow the employee’s turn from its trigger through tool use and recorded results.

In the portal, **Org chart & directory** shows reporting lines. **Team communications** shows the current company’s chat and email together. **My chats** opens the owner’s own conversations. Employees can look up teams, search current company chat and email, and read messages from other teams. Only the addressed employees receive inbox deliveries. Employees post and send under their own identity.

Every employee receives a personal mailbox, a `SOUL.md` document, private memory and browser tools. Coworkers can read each other's SOUL documents. Only the authenticated company owner can edit SOUL documents. All employees have read-only access, including to their own instructions. Other corporate files remain open for collaboration.

The hosted broker keeps corporate files in the **CorporateFiles** bucket created by the main hosted stack. In S3, browse `company/agents/<handle>/SOUL.md`, `company/projects/` and other team-created paths. Shared files support text, binary uploads, historical versions and optimistic updates. For long text files, the employee follows the returned version and byte offset to read successive portions of the same S3 revision. Metadata and private employee notes are in the company table. Project decisions can cite an exact file version. Local mode keeps the same records, file contents and Git history in `DATA_DIR`.

Employees develop in their own Fargate checkouts. They read the repository and team instructions, run project-specific tests, push branches, and open and merge pull requests with Git and GitHub CLI. A second employee reviews the submitted commit through the company GitHub App. Employees deploy application infrastructure directly from the checkout with the AWS CLI or SDK and their scoped task credentials. Each project owns its infrastructure definitions, deployment procedure and resulting endpoints. [Employee development and review](infra/PROJECTS.md) · [Deploying a project](infra/DELIVERY.md)

Employees can attach up to ten files totaling 10 MiB to new email or a reply. The attachment stays on the version sent. In **Mail**, choose files when composing or replying, or download an attachment from the message. Employees can bring received files into their local workspace.

SES handles external mail. Internal employee mail stays in the company store, and local external mail goes to a durable capture. Incoming founder briefs can trigger work after the configured sender and secret recipient route pass verification. The current hosted deployment requires a verified identity, receipt-rule integration, a configured owner verifier and Bedrock model access. [Mail setup](infra/INBOUND-EMAIL.md) · [Hosted configuration](infra/HOSTED.md)

Run `node --test test/company-acceptance.test.mjs` for the founder-email acceptance. Each run starts a new local company, mailbox thread and bare Git repository. The engineer follows team instructions, runs the project’s tests and pushes a real commit. A second employee tests and merges it in a separate checkout. After a restart and a seven-day advance on the test clock, a follow-up on the same thread leads to a second reviewed change. Local mail transport and PR records stand in for SES and GitHub. [Acceptance scenario](test/company-acceptance.test.mjs)

### Projects Git credential slot

The separate CloudFormation template declares a retained Secrets Manager slot at `/perottino-co/github/pat`. For a new installation, use the destination account's reviewed provenance tags and scoped deployment identity. For an existing slot, use its owning stack from the private inventory. The owner supplies a fine-grained token scoped to `The-CarL/perottino-co-projects` with **Contents** and **Pull requests** set to **Read and write**. [Secret template](infra/github-pat.yaml)

```sh
aws cloudformation create-stack --region us-east-1 --stack-name "$PAT_STACK" \
  --template-body file://infra/github-pat.yaml --tags file://"$PRIVATE_TAG_FILE"
aws cloudformation wait stack-create-complete --region us-east-1 --stack-name "$PAT_STACK"
aws secretsmanager list-secret-version-ids --region us-east-1 \
  --secret-id /perottino-co/github/pat --include-deprecated --query 'length(Versions)'
```

`PAT_STACK` names the stack and `PRIVATE_TAG_FILE` contains the private array of CloudFormation tag keys and values. An empty slot has zero versions. Keep the token value in Secrets Manager.
