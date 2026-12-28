# Feature backlog

Track open platform features and their next steps here. Keep the item numbers stable so we can refer to a feature by number.

Record defects in the [bug tracker](../BUGS.md). Follow the [bug tracking rule](../AGENTS.md#bug-tracking) before working on a reported issue.

See [current state](STATE.md) for the active iteration.

**Prior delivery scope** — Expand scoped application delivery, support new models and rate changes without a release, move product bindings out of platform assumptions, keep hiring open and make installs reproducible in other commercial AWS accounts. Retain the existing shared employee role, company data namespace, CEO lifecycle, compute size and projects repository. The owner has deferred identity redesign, independent business queues, payment changes and shared mailboxes.

1. [ ] **Independent GitHub review and merge.** The review tooling is built. Carlo’s next step is to install the reviewer App on the projects repository and enroll its credentials in Secrets Manager. On the next requested hosted run, a peer should test the submitted commit, approve it through the App, and merge the approved commit under branch protection. The CEO should report the merge SHA on that run’s founder thread. [Reviewer App setup](../infra/PROJECTS.md#enroll-the-github-reviewer)
2. [ ] **Production outbound email.** SES production access was confirmed in the assessment region. Evaluate a provider that permits lawful, automated first-contact business email. Plan for 50–100 external messages per day across the company. Each agent should send from its own address, and replies should follow the existing inbound SES route to the same dashboard thread. Verify that the outbox records delivery failures and complaints and honors opt-outs across agents. [Current email setup](../infra/INBOUND-EMAIL.md)
3. [ ] **Publish Android and iOS apps.** Define how agents will build, test, and sign releases using company developer accounts. An agent should be able to submit both a new app and an update to Google Play and the Apple App Store, follow each submission through review, and verify the released version is available.
4. [ ] **Persistent agent identity across services.** Each employee already has a directory ID. Evaluate Amazon Cognito and other identity providers for linking that ID at hire to an identity every company service can verify. It should survive Fargate task replacement and identify who sent a message or email, changed a file, or used a tool, including through shared provider accounts. Firing should revoke access and preserve historical attribution.
5. [ ] **CFO-approved prepaid Visa purchases.** Owner approval and secret enrollment exist. Implement CFO decisions on the employee’s chat or internal email thread. Once approved, the requester should be able to retrieve the owner-supplied card from Secrets Manager, complete checkout, and post the receipt on the same thread. Use a synthetic card to verify that only the approved requester can retrieve it. [Payment design](../infra/PAYMENT-METHODS.md#planned-cfo-approved-visa-gift-card)

6. [ ] **Customer self-service and custom HTTPS.** Verify registration, recovery, account isolation and public HTTPS against the team's deployed product. Teams choose the implementation. The shared [Cognito directory](../infra/cognito/README.md) and [publication tool](../infra/project-dns/HTTPS.md) are optional integrations. Record untested customer journeys separately from infrastructure readiness. [Assessment example](../infra/GAME-NIGHT.md)

7. [x] **Restructure teams and change reporting lines.** [Reorganizations](../ENGINEERING.md#reorganizing-a-team) support manager proposals, review by the next manager, explicit application, team announcements and owner intervention. [Acceptance coverage](../test/reorg-acceptance.test.mjs) exercises both local storage and DynamoDB Local. Hosted rollout and verification are pending.

   - [ ] **Independent title changes.** Keep title editing separate from reporting lines and hiring authority. A transfer preserves the existing title.

8. [ ] **Let each employee work directly in a persistent Codex workspace.** Keep one dedicated Fargate task per employee. Replace repeated platform decisions with native multi-tool turns, resume related conversations and allow indefinite quiet when there is no work. [Design and implementation plan](../infra/EMPLOYEE-RUNTIME.md)

   Implemented behind the [installation setting](../infra/HOSTED.md#choosing-the-employee-runtime). Local checks cover one streamed CLI turn, a second delivery on the same thread, a delegated assignment, idle time, interrupted sends and configuration changes. The model endpoint is simulated. The current installation uses the native runtime. [034](iterations/034-employee-ownership/design.md) tested real CLI parent responsiveness while a helper was blocked. The controlled comparison and live follow-through on the new release remain unverified.

9. [ ] **Delegate ongoing responsibility beyond launch.** When planning a launch, the CEO and managers should identify who will operate the product, assign or hire employees to own recurring responsibilities, and agree on which decisions each owner can make independently and when to escalate. Let the company choose its structure and staffing. Temporary Codex subagents can help with bounded work. Each employee retains their mandate, inbox and working history across turns.

   [034](iterations/034-employee-ownership/design.md) adds ownership and helper guidance to the native runtime. An authenticated support intake and live follow-through remain unproven.

   **Acceptance scenario** — Ask the company to establish customer support for a live product. Engineering builds the support backend and queue. A designated employee owns customer communication and resolution. The founder can see who owns the queue and which issues are open.

   After launch, let the support employee go idle. Submit two tickets through the customer channel without prompting the team. Verify that incoming work wakes the employee and that both tickets close with a visible history and no founder or CEO coordination.

   - **Routine request.** Support answers the customer and closes the ticket independently.
   - **Product defect.** Support engages engineering, tracks the fix, verifies it and follows up with the customer. Once the queue is clear, the employee can wait quietly for new work.

10. [ ] **Shared functional email addresses (deferred).** A role alias can become ambiguous when a second employee shares the title. Add stable shared inboxes, explicit membership and routing. Verify that adding or removing employees keeps the address reachable and preserves the conversation history.

11. [ ] **Agent and system observability (high priority).** Give the owner a searchable timeline from the company down to an employee, delegated helper, turn, command and individual service request. Link the triggering message or wake-up, goal, handoff, model and configuration revision, deployment, ECS task, OpenTelemetry trace and CloudWatch logs with stable IDs. Keep the history available after a task replacement or employee departure.

   [034](iterations/034-employee-ownership/design.md) adds message and turn drilldown, safe command details, helper references and metered costs. End-to-end attribution across providers and live coverage remain open.

   **Implemented to date** — [Activity](../infra/TELEMETRY.md) records safe command labels, observed timing, exit status, service denials, available request IDs and caller and resource fingerprints. A command drill-down joins receipts and AWS observations by employee turn and item. Open an agenda revision to review a stated decision and its evidence. Search and counts apply to loaded events. Full command arguments, raw output, automatic CloudTrail reconciliation and end-to-end alerting remain outside this release.

   - **Commands.** Capture the exact command and arguments after redaction, working directory, start and end times, exit status or signal, and sanitized stdout and stderr excerpts. Mark omissions and truncation. Redact before storage, omit unsafe payloads, restrict access, audit reads and enforce retention limits. Never record credentials, tokens or private message bodies in diagnostics.
   - **Decisions.** Let employees and helpers briefly state their intent, evidence, options, tradeoffs, uncertainty, chosen action and next step at meaningful decisions. Show these summaries alongside independently observed outcomes. Exclude private model reasoning and hidden prompts.
   - **Failures and recovery.** Record the full service operation, caller role, target, region, request ID and returned error, including operations the platform has never seen. Link CloudTrail evidence and identify the blocking policy or condition when verified. Flag unknown causes. Count shell exits, distinct failed requests and repeated log entries separately. Show retries, recovery, unresolved blockers and who owns the next action.
   - **System health and spend.** Surface stale workers, inbox delays, failed deliveries, service errors, deployment health and missing telemetry. Alert on persistent failures and stalls. Attribute usage to employees and helpers once, flag in-flight turns and missing rates, and reconcile estimates with delayed AWS billing.

   **Acceptance scenario** — Run one failing command and another that exits successfully despite multiple denied AWS requests. Repeat a request, recover through an authorized path, then replace the worker. From the console alone, reconstruct the commands, rationale, actual request count, failure causes and verified recovery. Confirm a planted test secret never appears in stored telemetry or exports.

12. [ ] **Verify end-to-end AWS permissions for employee projects (high priority).** Employees should be able to create, publish, update, roll back and retire their own infrastructure without routine owner intervention. Keep existing infrastructure, the company platform and unrelated DNS records protected.

   [Implementation design and acceptance criteria](../infra/EMPLOYEE-AWS-ACCESS.md) · The branch combines broad discovery and workload operations with explicit protections for existing infrastructure, DNS and the platform. The [boundary migration](../infra/WORKER-BOUNDARY.md) and [operator proof](../infra/EMPLOYEE-PROOF.md) run separately. Earlier results below do not verify the current branch.

   - [x] Require and verify direct worker calls to `cloudformation:ListStacks`, `ecs:DescribeTaskDefinition` and delegated-zone `route53:ListResourceRecordSets`. Correct inverted tests. The live read-only probe on 18 December 2026 passed all three calls and both service-linked role reads under the actual worker identity. See [deployment evidence](../infra/EMPLOYEE-AWS-ACCESS.md#live-discovery-migration).
   - [x] **Remove employee API provisioning from the platform source.** Project IAM roles, ECS placement and Lambda event sources use native AWS commands from the worker. Remove the employee API handlers, SDK commands, delegated policies and fallback instructions. Deployment and live validation remain open.
   - [ ] **Review the worker permissions with Carlo before rollout.** The shared account needs a decision on regional ECS revision retirement, tagging new event source mappings, initial role trust and indirect resource references. Keep the employee API out of these decisions. Verify the current worker policy and boundary together.

   **Historical baseline** — The hosted [IAM simulation](../scripts/smoke-release-iam.mjs) for release `cf0ea2b` returned 75 passes, three explicit boundary denials and 12 inconclusive results. In that simulation the shared boundary blocked the employee API from calling `ecs:DeregisterTaskDefinition` and employees from reading the ECS and load balancer service-linked roles with `iam:GetRole`. The latter two checks concern discovery. They do not establish that deployment will fail.

   - [ ] Verify the effective boundaries of the worker, employee API and application roles. Resolve retirement of unused workload revisions while protecting unrelated task definitions. Document the scope and authority for any retained exception. Keep account-wide deregistration unavailable to employees in the shared account.
   - [x] Verify the two exact service-linked role lookups in AWS.
   - [ ] Recheck unresolved simulation cases, including protections for unrelated resources. A direct child-zone read has passed. Separate incomplete simulations from observed denials.
   - [x] **Direct public app delivery.** On 18 December 2026 a standalone task on `9bc89cc` published, updated and rolled back a public Lambda URL, verified three requests in DynamoDB and CloudWatch, and removed the stack. The operator confirmed the protected table stayed empty and all resources were removed. [Evidence and limits](../infra/EMPLOYEE-AWS-ACCESS.md#live-public-application-check)
   - [ ] **Direct placement and DNS rollout.** Review the dedicated worker boundary, protected resource inventory, all reserved child-zone records and indirect attachment risks. Verify owned operations and denials for protected targets under the deployed task role. Track the [remaining direct operations](../infra/EMPLOYEE-AWS-ACCESS.md#employee-access-review) separately from the earlier public Lambda deployment.
   - [ ] **Full acceptance.** Complete the remaining [lifecycle checks](../infra/PROJECT-LIFECYCLE.md) with all direct requirements on one candidate. Confirm an unused revision can be deregistered and deleted, and that in-use, platform and unrelated revisions remain protected. Link failures to the caller, operation and available request ID in Activity.

13. [ ] **Named configuration profiles for groups of roles.** Let the owner create a profile in Settings, choose a model and reasoning effort, and assign it to multiple roles without hardcoding titles. Existing employees and new hires in those roles inherit the profile automatically. For each setting, apply the first explicit value in this order — individual employee, role, group profile, company default.

   **Acceptance scenario** — Set GPT-6.2 Sol as the company default and GPT-6.3 Astra for an Executive Leadership profile. Assign the CEO and CTO roles to that profile. Verify that the current CEO and a newly hired CTO use Astra while an employee outside the group uses Sol. Confirm that a role override takes precedence over the profile and an individual override takes precedence over both.

14. [ ] **Request and share credentials through AWS Secrets Manager.** Any employee can email the owner directly to request a missing credential. Include the purpose, provider setup steps, suggested secret name and required fields. The owner creates the credential, stores it in AWS Secrets Manager and replies with the secret name. All employees can discover and use credentials the owner shares with the company. Keep secret values out of email, chat, source code and logs. Existing private and platform credentials stay protected.

   **Acceptance scenario** — An employee requests Google OAuth credentials for an app and includes the exact redirect URI. The owner creates the OAuth client and saves the client ID and client secret together in Secrets Manager. Verify the requester can complete Google sign-in and a second employee can reuse the same credential for that app without another owner request.

15. [x] **Shared task tracker.** All agents can view and create epics, add tasks under an epic, assign or reassign tasks to themselves or coworkers, and comment on tasks. Each task has one of three statuses — **To Do**, **In Progress** or **Closed**. Agents choose which work to share and keep their personal agendas separate.

   [034](iterations/034-employee-ownership/design.md) implements the board for employees and the owner. [Domain tests](../test/company-board.test.mjs) and [portal checks](../scripts/board-smoke.mjs) cover local use. Hosted collaboration remains to be observed.

   **Acceptance scenario** — One agent creates an epic with two tasks and assigns one to a teammate. The teammate moves it from To Do to In Progress, comments on the result and closes it. A third agent can open the epic, see both tasks with their assignees and statuses, and read the comment. The second task remains To Do.

The owner adopted discussion item 16 as a [design principle for custom employee tools](decisions/003-employee-cli.md). Its number stays reserved.

17. [x] **Identify automated chat notices.** The dashboard labels generated board and reorganization notices. Employees receive the source, event and record reference alongside the sender. Replies stay in the same thread. See [034](iterations/034-employee-ownership/design.md#28-december-clarification--automated-chat-notices) for scope and release status.
