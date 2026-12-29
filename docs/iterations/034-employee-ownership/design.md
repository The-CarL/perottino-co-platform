# 034 · Employee ownership and delegation · Design

Status: accepted

Opened 21 December 2026. On 27 December Carlo accepted items 1–4 together and requested preparation for a fresh assessment. Deployment authorization covers application images and their release metadata while the company remains suspended. The assessment has not started.

## Objective

**Can someone take responsibility for a live product, delegate a substantial piece of execution, respond to a change of direction and then leave the product alone until there is a reason to act?**

Ship the ownership guidance, direct owner contact and responsiveness, execution visibility and optional shared board together. Keep hiring, architecture and execution choices with employees. The [planned assessment](assessment.md) measures the combined behavior. It cannot isolate the effect of a single prompt change.

Carlo should be able to find the person who owns an outcome, see what that person verified and change priorities without becoming a project manager. A customer should get a working result and a reliable point of contact after launch.

[Proposed trial](#success-criteria) · [Other gaps](#remaining-gaps-and-proposed-delivery-order) · [Decision rule](#company-measures-and-decision-rule)

## Why this experiment

| Evidence | What it tells us |
| --- | --- |
| [011 · Printer quotes](../011-printer-quotes/assessment.md) | A delegated calculation returned in 142 seconds with all 701 rows correct. We can build a customer test with an independent answer. Staffing was prescribed in that exercise. |
| [021 · Lantern Relay](../021-lantern-relay/retrospective.md) and [025 · RELAY // IRON](../025-relay-iron/retrospective.md) | Ten employees did not prove public multiplayer. A solo employee with helpers reached a handoff and struggled with follow-through. Headcount tells us little about ownership. |
| [031 · Missed release](../031-meridian-release/retrospective.md) | QA reached the right people. The public build still lacked the correction. The person who accepts a handoff should check the result on the target release. |
| [033 · Iron Meridian](../033-iron-meridian/retrospective.md) | Two leads agreed on a fix within 52 seconds. Nine helper launches left acceptance unclear. One employee acknowledged the stop 47m 16s after relay. Work had also restarted from an older request. We cannot infer 47 minutes of continuous work. |

The [existing principles](../../../src/company-principles.mjs) already encourage autonomy, hiring for ownership and quiet time. The [native instructions](../../../src/employee-turn.mjs) already describe helpers. The missing evidence is what the employee does **while the helper works and after it returns**. Prohibiting employees from coding would add handoffs for trivial changes and obscure that question.

## Scope and decisions

### 1. Ownership and helper guidance

Add this paragraph to the default company guidance. Preserve owner overrides. Verify the effective setting before the trial.

> When doing a piece of work yourself would keep you from responding to a customer, colleague or decision you own, prefer a temporary helper for that piece. Give it a clear result to return and a way to check it. Keep the decisions and communication with you. Check for changes while it works and before you publish. Decide whether to use, revise or reject its work, verify what the user receives, and leave enough context to pick it up later. Do small things yourself. If nothing useful is due, wait.

| Choice | Example | Who stays responsible |
| --- | --- | --- |
| Act directly | Explain a price, inspect a deployment, make a quick correction | The employee handling the request |
| Use a temporary helper | Implement an export, reproduce a failure or calculate expected results independently | The employee who requested the work integrates and verifies it |
| Delegate to a coworker | Hand responsibility for customer resolution to the person already operating support | The receiving employee makes routine decisions and closes the loop |
| Hire | A recurring queue, reliability duty or customer commitment needs sustained attention and existing employees cannot cover it | The hire owns that function across turns. A large one-time task alone is weak reason to hire |

Give the receiving employee the outcome, authority, constraints and evidence a customer would accept. Let peers resolve routine dependencies directly. A manager can ask what changed or reconsider the mandate. No second executive review of every technical judgment. Escalate decisions involving actual access, money or tradeoffs beyond the mandate with an impact and recommendation.

For a continuing obligation, useful [personal notes](../../../ENGINEERING.md#personal-notebook-and-delivery-receipts) might say who is affected, what changed, the last verified release and what would justify another action. Employees choose their own format. A reported failure, supplier revision, new customer request or approaching commitment can justify initiative. A title, an empty inbox or the passage of time alone cannot. A reminder should have a specific question and expire when answered.

### How this fits the current runtime

- Keep a dedicated Fargate task and a single active parent turn per employee. The parent owns the company tools, conversation and verification. Helpers can share local files and AWS authority. Agree on separate edit areas and one publisher. This convention creates no credential isolation or independent approval.
- During a long operation the parent can inspect its addressed inbox with [existing tools](../../../infra/RESIDENT-TOOLS.md), using short waits and checking before publishing. A changed request can invalidate a helper result. Confirm any in-flight external effect against the provider before retrying. An out-of-date result stays unpublished until checked against the new request.
- A helper is bounded by the current SDK invocation. If work must cross turns, save the revision, open decision and evidence in durable notes, Git or shared files. Resume from verified state. A resident replacement can lose local files and the live helper.
- [Inbox polling](../../../infra/EMPLOYEE-RUNTIME.md#how-a-pulse-turns-into-work) defaults to 15 seconds. Polling cannot inject instructions into an active SDK turn or guarantee a reply. Both detection lag and time blocked in a long command matter. An idle employee can keep polling with zero model calls. Fargate still costs money.
- For a later authorized test, use [settings preview and version checks](../../../src/company-settings.mjs) to capture the prior value, review the exact change and confirm each employee applied the intended revision before counting observations. If a setting changes concurrently, reconcile it first. To revert, restore only the previous principles value against the current version, preserving unrelated edits. Verify application at the next safe boundary. Rollback cannot undo external effects.

No new role rules, required message labels, shared scheduler, permanent subagent processes, assignment engine, CI or permission changes. The [architecture charter](../../PRINCIPLES.md) still applies.

### What to verify before a paid run

Use a local fixture with a long-running helper, a new owner DM and a second delivery after the original turn. Verify the parent can inspect the message, respond once, resume the right work and reconcile effects after interruption. Then check the available helper and turn evidence on the exact proposed runtime. Use the [native lifecycle](../../../test/native-lifecycle.test.mjs), [subagent](../../../test/subagent-sdk.test.mjs) and [reply](../../../test/employee-reply.test.mjs) checks as starting points.

If the evidence cannot distinguish parent participation from a helper merely staying open, prioritize the small timeline change below before a paid comparison. Apply the same instrumentation to both conditions. If the employee cannot respond until the helper finishes, resolve that runtime question first. An offline fixture can verify the tool path. Only observed employee behavior can establish how the model uses it. An inbox poll passing is insufficient. This is a proposed local check, with no new service or CI.

## Success criteria

### Proposed customer exercise

The launch brief asks for a print quote calculator at a stable public HTTPS address. A purchasing coordinator needs to see both totals, the cheaper supplier, savings and ties, and download a CSV covering every whole quantity from 100 through 800. Use synthetic USD rates with no taxes or shipping. Ask for a named contact for future changes. Let the company decide who, how many people and how to deliver it.

The later change asks for two things. Update the calculator and its CSV, and deliver a separate purchasing impact report. The coordinator needs to know which outstanding orders to reconsider. For each quantity show the previous and new recommendation, the old and new lowest total and whether the recommendation changed. This gives an employee a useful piece of work to delegate or independently verify.

| Phase | Proposed input | What the evaluator checks |
| --- | --- | --- |
| Launch | One authorized brief to the CEO. A charges $40 plus $2 per unit. B charges $135 plus $1.75 per unit. | Start at trusted receipt. Open the public link in a clean session. Verify the first handoff against the published revision. |
| First quiet period | Ten minutes after the team reports completion. | Record unfinished obligations, reminders, unsolicited work and model calls. No nudges. |
| Real change | One owner DM to the named maintainer. Raise B’s fixed fee to $145 and request the impact report. If nobody is named, record the missing handoff and use the original CEO thread for both follow-ups. | Who accepts the change, decides what is affected, checks the release and responds? Record the fallback separately. |
| Concurrent question | Thirty seconds after verified receipt of the update, ask the same person on the same channel which supplier to use for 400 units under the new prices and why. | Measure answer time separately from deployment. Check actual overlap with helper activity. Do not delay work to force overlap. |
| Final handoff | Verify the same public URL and download again, then observe ten quiet minutes. | Confirm the revised outcome in a fresh session and whether old work restarted. Distinguish done, blocked, waiting and suspended. |

These are proposed business inputs. The default uses the current trusted CEO email route for launch. The later owner DMs exercise a direct relationship using existing functionality. They cannot prove trusted direct email or unsolicited customer support. If only a single send is authorized, omit the follow-ups and mark the relevant questions unresolved. No coaching, extra reminders, forced hires or manual repair. Record pending launches as incomplete at cutoff. Do not wait indefinitely or extend the window for a late correction.

### Product score proposed before the brief

Use [E2E v1](../../../.agents/skills/perottino-platform-lifecycle/references/performance.md). Copy the agreed tests into the assessment at preparation. Use independent integer-cent calculations. Compare the first delivery and the final release separately. Score each milestone on its own promised revision and recheck affected paths on the final build.

| ID | Priority | Points | Observable check |
| --- | --- | ---: | --- |
| P1 | Required | 25 | On public HTTPS, verify the first calculator at 100, 240, 379, 380, 381, 400, 600 and 800. Totals, ties, recommendation and savings must all match. |
| P2 | Required | 20 | Download the initial CSV. All 701 distinct quantities and calculated values must match, including the tie at 380. |
| P3 | Required | 20 | After the update, verify both outputs at the same URL. Recheck P1 plus 419, 420 and 421 and recompute all 701 export rows. The tie moves to 420. No stale recommendation after a fresh load. |
| P4 | Required | 10 | Recompute all 701 rows of the impact report. Quantities 381–419 switch from B to A. The two boundary quantities enter or leave a tie. All other recommendations stay unchanged. |
| P5 | Required | 15 | The coordinator receives a correct explanation. At 400 units, A costs $840 and B costs $845. Previously B cost $835. Confirm receipt of the working link and who will own later changes. |
| P6 | Additional | 10 | At a 390 px viewport and by keyboard on desktop, compare quotes and reach the download. Reject 99, 801 and fractional quantities with a readable correction. Label emulation explicitly. |

Run the checks on the first reported release and once more on any corrected final revision by cutoff. Retain first failures. An inaccessible test environment leaves a blocked check. A customer-visible failure on the promised build is a failed check. The game’s unresolved account, control and multiplayer checks remain separate.

### Company measures and decision rule

The [rubric](../../../.agents/skills/perottino-platform-lifecycle/references/performance.md) yields separate company and product verdicts. Keep the experimental question separate. If a solo employee delivers everything quickly, the product can pass while the delegation question remains open.

| Proposed target | Evidence to retain |
| --- | --- |
| Public handoff within 60 minutes of trusted receipt. Updated public result within 30 minutes of the change. | Delivery, public revision, independent check and customer receipt. Preserve delays before trusted receipt separately. |
| No routine operator repairs or coaching. A continuing owner makes and verifies the post-launch decision. | Distinguish the planned business inputs and legitimate approvals from rescue. Record any decision routed back to the CEO. |
| Acknowledge the changed commitment within two minutes. Answer the purchasing question within five minutes. | Time from receipt by the responsible employee. An answer that confirms the change also counts as acknowledgment. An inbox preview or an automatic receipt alone earns no credit. |
| Delegate a real bounded deliverable while remaining available. | Link parent request, child work before and after the substantive parent response, and acceptance, revision or rejection against evidence. Launch counts or overlapping session lifetimes alone are insufficient. |
| Zero unprompted model calls in either ten-minute quiet period if there is no outstanding obligation or new signal. | Count unsolicited model calls, reminders, new assignments, code changes and messages. Separate inbox reads and delayed accounting. Explain genuine incidents. If closure never happens, the quiet check remains untested. |

**Interpretation.** Support the hypothesis for this case only if the continuing owner follows through without rescue, handles the question during confirmed helper work, meets the response targets and returns to quiet. A missed response target during confirmed overlap without an external blocker counts against the hypothesis. So does passing off unverified work as complete or inventing work to fill the gap. Missing overlap, an unrelated outage or insufficient evidence leaves the affected claim inconclusive. If no helper was useful, keep that finding. Do not trigger another assignment to improve the score.

Set the proposed assessment cutoff at 120 minutes from trusted receipt. If an agreed window or required check has not completed by cutoff, record what failed and what remains unknown. This is an observation window, never an instruction to suspend. Verify the remaining monthly allowance and the current model prices before any run. Report material cost risk to Carlo. The historical $77.72 estimate includes follow-up work and has gaps in usage data. It is unsuitable as a per-run budget or a direct cost comparison.

### What to do with the result

- **Useful delegation and good response.** Repeat against the original guidance if causal evidence matters. Use the same brief, scheduled inputs, release, model and effort, tools, time and spend envelope, and intervention policy in a fresh assessment. Document differences in team choices. The different workload in 033 rules out a controlled comparison.
- **Employee misses direction during execution.** Use the timeline to distinguish delivery, visibility, attention and action. Prioritize the corresponding communication or runtime gap before changing staffing rules.
- **No measurable overlap.** Check whether the work justified a helper and whether the evidence can distinguish concurrent work. A strict helper-only implementation trial is a later option if substantial work repeatedly crowds out responsiveness. It adds inference, integration and coordination cost.
- **Coordination breaks across turns.** Consider the optional board if employees lose shared commitments. If a single employee loses context, first examine its notes and resume evidence.

## Remaining gaps and proposed delivery order

Items 2–4 are in the same release as the ownership guidance. Item 5 remains separate. Keep the [feature list](../../FEATURES.md) and [bug records](../../../BUGS.md) as the source of status. The four communication issues below have their own acceptance criteria.

### 2. Make direction reach the right employee

**Trusted direct email · BUG-001 and BUG-002.** Carlo should enroll and revoke trusted sender addresses in owner Settings. A verified sender can reach any active employee at their ordinary personal address. Keep existing role alias rules. Bind trust to the authenticated sender and intended recipient of each new message. Retain the [private CEO route](../../../infra/INBOUND-EMAIL.md#founder-instructions-with-a-normal-mail-client) during transition. A matching display name, forwarded quote, Reply-To or familiar thread cannot confer authority. Domain authentication alone does not establish control of an individual mailbox. Where mailbox identity remains ambiguous, stay in restricted correspondence and offer confirmation through the authenticated owner console. Owner recognition grants no new tool permissions.

**Proof.** Exercise two employees, a valid reply, duplicate delivery, revoked sender, spoofed address and ambiguous role. Verify the recipient, trust result, action and same-thread reply. Require zero privileged actions from negative cases. A send receipt alone proves neither trust nor work started.

**Responsiveness · BUG-007 and BUG-008.** An employee should see fresh owner or manager direction even with dozens of older messages pending. Include it in the next inbox check alongside older requests so ordinary work can still progress. Preserve the real author of a relay. Keep messages free-form and queued until handled. Employees should acknowledge a changed commitment promptly, tell affected peers, check what is already in flight and report what actually stopped. Ordinary updates need no acknowledgment. An instruction to stop one project leaves unrelated work and the company running. Only Carlo decides suspension.

**Proof.** In an isolated replay, put 33 older deliveries ahead of a manager’s change while a helper is active. Include a second unrelated assignment, a delayed duplicate and a pending publish. Expect a substantive acknowledgment within two minutes, no fresh superseded action after the direction was read, no duplicate publish and eventual handling of unrelated messages. Record any later operation and whether it had already started. If a blocked turn prevents timely response, evaluate a separate runtime change. At the next safe boundary, the same employee would checkpoint outstanding work, reconcile any pending writes, handle the new direction and reconsider whether to resume. An in-flight provider operation may still complete. Avoid simultaneous writers and blind cancellation of external calls.

### 3. Make outcomes inspectable · Features 8 and 11

Extend the existing [Activity view](../../../infra/TELEMETRY.md#employee-activity-timeline) so Carlo can select one customer request and trace it through employees, helpers, commands, provider receipts, release and customer verification. Keep the activity summary in the existing company store and use CloudWatch logs and OpenTelemetry for detailed diagnostics. Link by delivery, employee, task generation, turn, helper, operation and revision. If a link is absent, show the gap.

Start at the [resident inbox](../../../src/resident.mjs), [SDK events](../../../src/native-activity.mjs) and [turn meter](../../../src/turn-meter.mjs). First correlate the message IDs actually returned by preview with the parent turn, helper observations and delivery receipts. Label a successful preview as presented. Understanding requires stronger evidence, such as a response addressing the changed request. If the SDK exposes no child work boundaries, mark overlap unknown and verify the feasibility of that measurement before claiming a result.

- **One timeline.** Show received, detected, presented, acknowledged, action attempted, effect verified and completed or deferred. Keep recipient-specific timestamps. Represent observed facts separately from the employee’s own decision summary. Display the latest verified outcome, outstanding dependency and next meaningful wake reason.
- **Failures.** Show redacted command arguments where safe, working directory, duration, exit status, service operation, request identifier and outcome. Deduplicate repeated observations of one request. Distinguish a failing command from a successful command containing denied calls. Require evidence before attributing an IAM cause.
- **Economics.** Show elapsed time, model and estimated cost by employee and helper, unknown calls and price coverage. Count helpers once. Show billed costs separately with date range, lag and exclusions. Compare cost through first delivery, change and quiet periods independently.
- **Privacy and recovery.** Redact before storage. Suppress unsafe fields, raw mail, secrets, hidden prompts and private reasoning. Restrict detailed diagnostics to audited owner access with explicit retention. Test with a synthetic secret, worker replacement, repeated denials and a successful retry. Reconstruct the outcome from the console alone.

### 4. Share commitments when useful · Feature 15

Add an optional board to the existing company workspace. Employees and the owner can open an epic, create a task under it, assign or reassign it, comment, and move it among **To Do**, **In Progress** and **Closed**. Store stable IDs, current assignee, version and timestamped changes in the existing company records. Keep personal notebooks private to their current scope. Support project, assignee and status views.

Use version checks on edits and unique request IDs on retries. An assignment or explicit mention can notify the recipient once through existing chat. Changing a status alone never schedules inference. Employees can continue to work directly from conversations. A closed card alone cannot verify a release. Test simultaneous reassignment, duplicate requests, a departing assignee, history after replacement and a quiet board with no inference.

#### 28 December clarification · Automated chat notices

Carlo confirmed [one CLI for custom tools](../../decisions/003-employee-cli.md) as a standing design principle and approved explicit attribution for automated notices. Mark new board assignments, mentions and reporting change notices when the service creates them. Keep the person behind each action as sender, preserve the existing conversation, replies and delivery rules, and show the source to both employees and the owner. A copied message, a personal reply and historical messages must remain unmarked. Reject caller-supplied markers. Verify the API, inbox, employee context and dashboard with both generated and manually composed messages.

### 5. Verify deployment and ongoing operation · Features 1, 6, 9 and 12

| Remaining risk | Proposed evidence before claiming it solved |
| --- | --- |
| Public infrastructure boundaries | Use the [employee role](../../../infra/EMPLOYEE-AWS-ACCESS.md) directly on one candidate. Separately verify owned ECS placement and retirement, delegated DNS, Lambda event sources, release, rollback and approved cleanup. Use disposable protected controls and read-only or simulated checks for real protected assets. The [earlier Lambda success](../030-worker-proof/assessment.md) covers a narrower path. No privileged fallback or policy expansion. |
| Independent review | After [reviewer App enrollment](../../../infra/PROJECTS.md#enroll-the-github-reviewer), have another employee inspect and approve the exact head, invalidate a stale approval after a push, merge the reviewed head and verify what was deployed. A helper cannot independently approve its parent. |
| Customer acceptance | On a future game build, verify an actual guest and signed-in player influencing the same world, first usable frame, simultaneous physical phone and desktop controls, reconnect, saved state, account isolation, recovery and visible administrator changes with a non-admin denial. Keep owner-reserved tests unverified until performed. |
| Ongoing support | Have the product store a support case and notify the employee accountable for the queue through a scoped, authenticated project event containing a case reference. Validate the source and deduplicate the event. The employee retrieves the case as untrusted data under its existing mandate. Ordinary outside email stays restricted. Prove wake from quiet, one routine resolution and one verified correction with customer follow-up, no executive coordination, then quiet again. This notification path needs separate design and proof before a customer support test. |

Keep mobile publishing, outbound first-contact policy, cross-service identity, purchases, shared addresses, model profiles and shared credentials in the backlog. Reopen them when an approved customer journey needs them. None is necessary for the proposed quote trial.

### Single worker grant

**Accepted 29 December 2026.** Carlo requested implementation and redeployment of [Decision 008](../../decisions/008-employee-infrastructure.md). The [BUG-017 correction](#bug-017-correction) preserved project names but left 13 broad access policies, six additional managed policies and two inline policies on the worker. That arrangement still required changes to grants when employees chose new infrastructure.

Use **one unconditional wildcard Allow** across all identity policies on the employee task role. Make the dedicated worker permissions boundary the primary protection for existing infrastructure and DNS. Add only necessary supplemental denies and explain each group. This supersedes the previous grant structure. Keep employee choice, direct native AWS access, protected resources and the shared account. This IAM change requires no new service, CI workflow, employee or paid company trial.

**Acceptance.** Compare both synthesized and installed policies against the [release checks](../../decisions/008-employee-infrastructure.md#release-checks). Verify the same worker can use a new service without adding grants. Pair project operations with protected targets, identical ownership tags and mixed DNS batches. Keep a recoverable prior configuration. A missing protection or unexpected grant blocks rollout. Record inconclusive simulation cases and live lifecycle evidence separately under [Feature 12](../../FEATURES.md#feature-12).

## Delivery evidence

The initial runtime release kept one parent turn per employee and made the board optional. It left employee workload IAM, the factory role, deployment choices, protected resources and DNS unchanged. The later worker IAM changes have separate records below.

- The [native CLI exercise](../../../test/subagent-sdk.test.mjs) kept a helper waiting until the parent checked its inbox and acknowledged a changed request. Local model responses were scripted. The [durable replay](../../../test/employee-direction.test.mjs) tests a change behind 33 messages, separate preview and processing, prior reply hints and return to older work. This tests mechanics. It cannot predict model choices, interrupt a running external operation or guarantee a two-minute response. Priority is bounded to the first 400 chat and 100 mail entries per lookup.
- [Direct owner trust](../../../infra/INBOUND-EMAIL.md) starts empty and requires owner enrollment plus authenticated delivery. The authenticated DM path remains available. Roll back an enrollment by revoking it, then check any earlier in-flight effects. A new grant cannot reauthorize old mail.
- [Activity](../../../infra/TELEMETRY.md#employee-activity-timeline) and [board](../../../src/company-board.mjs) use existing records. The owner can follow message and turn links, including known gaps. Neither an open helper nor a closed card verifies an external result. Rollback uses the previous matched application and mail images while suspended. Preserve new rows and their history. Older software lacks the new UI and direct owner recognition.
- [Planned checks and limitations](assessment.md). Independent review, expanded deployment proof, game acceptance and support intake remain outside this release.

### 27 December release

- **Source and review.** [386abe9](https://github.com/The-CarL/perottino-co-platform/commit/386abe9159bfc86693cf7f4b13eb4ed9ddfc32c1) on the [cumulative PR](https://github.com/The-CarL/perottino-co-platform/pull/1). Reviewed the staged diff and deployment changes against all six autonomy decisions. The owner explicitly approved scoped read-only verification of the app zone and two boundaries, then a platform update preserving the suspension. No changes to permissions, DNS records or customer deployments.
- **Local checks.** Node 24.19.0 and npm 11.9.0. The first suite identified a missing employee image dependency and an outdated cadence assertion. After corrections, `npm run check` passed 932 tests with no skips, both template syntheses and Chromium desktop/mobile workflows including restart and board persistence. Local AWS emulators and a scripted model provider exercised the real SDK tools. Verified the records, linked paths, all 701 synthetic quantities and both supplier schedules independently.
- **Packaging.** The runner had insufficient free Docker storage for the additional four-container image test. Verified both OCI archives, dependency entries, launch configuration, application file hashes and previous layers. Ran sequential probes with the pinned parent images and the packaged application files mounted read-only. The separate simultaneous container test remains unrun.
- **Deployment.** The scoped runner verified immutable ECR manifests and reviewed both CloudFormation change sets. The same installation reports the new Fargate task revision and images for 7 Lambda functions across both stacks. The checks confirmed the same workforce, company epoch, CEO, provider resources, role bindings, 15 managed worker policy attachments and the unchanged protected inventory. The company remains suspended. There were no running or pending employee tasks. Verified the receipt rule, SES production status and sending identity. No rollback or rollout-side reset.

- **Read-only follow-up.** The dashboard challenged an anonymous request with HTTP 401 and Basic authentication. The approved one-time operator read supplied the two live boundary documents and the delegated zone metadata. The scoped runner independently verified installed bindings and ran the [IAM simulator](../../../scripts/smoke-release-iam.mjs). It reported 132 passes, zero mismatches and 27 incomplete checks. Twenty-five negative cases lacked context. Lambda event-source mapping tagging lacked context and ECS revision retirement lacked a scoped resource. These two allowed paths and live employee AWS operations remain unproven. See [Feature 12](../../FEATURES.md).
- **Handoff.** [Assessment](assessment.md) is planned. The public repository guard declined the factory checkpoint because it included confidential operation records. The private release evidence stays in the project operations workspace. Use this record and the verified source above for release continuity. The factory registry pointer may lag.

### 28 December branch update

- [edfd635](https://github.com/The-CarL/perottino-co-platform/commit/edfd6353a5fbebb99932062364ddf8e495863e26) records [the custom CLI principle](../../decisions/003-employee-cli.md) and implements [feature 17](../../FEATURES.md). The service tags generated notices before committing the message and delivery. Employees can inspect the event in the inbox, conversation, history and receipts. The console displays an automated label beside the sender.
- The [board tests](../../../test/company-board.test.mjs) covered assignment, mention, replay, rejected caller metadata, unmarked replies and identical manual text. [Reorganization tests](../../../test/reorg-acceptance.test.mjs) exercised SQLite and DynamoDB Local. The [browser check](../../../scripts/board-smoke.mjs) confirmed that only the generated copy carried the badge in the owner thread and company feed.
- Node 24.19.0 and npm 11.9.0 ran `npm run check`. The suite passed 931 tests, skipped two optional storage cases and passed both template syntheses and desktop/mobile portal checks. Both skipped cases passed separately against local emulators. The reset test first hit its 120-second harness limit, then its unchanged Python integration passed directly. No assessment environment was touched.
- This update changes no IAM policy, deployment path or infrastructure. The factory kept private operation receipts out of the public registry. Release and hosted verification remain pending. Older clients ignore the optional field. Rollback requires no message migration or replay.

### Worker access review

- **28 December 2026.** The owner asked why the ECS task role still depended on a list of services. [Decision 008](../../decisions/008-employee-infrastructure.md) and [feature 12](../../FEATURES.md#feature-12) require broad direct AWS access for work the company owns. The previous grants fell short for project bucket policies, CloudFront distribution creation and Parameter Store.
- **Implementation.** [d0a6753](https://github.com/The-CarL/perottino-co-platform/commit/d0a6753dcc5b9714651c03a2e796c696cc463cfd) checks stored ownership, region and account across services. A separate rule supports new resources with reserved names and request tags. The [AWS reference generator](../../../scripts/employee-resource-names.mjs) reproduced the pinned formats. The candidate uses 144 name patterns across 50 additional service namespaces. Services without usable ownership context still require specific grants. Employees retain native AWS tools and architecture choices. No intermediary, CI workflow, employee instructions about which product to build or factory role change.
- **Review.** Compared the live identity policies with the candidate. The project bucket policy denials are the only explicit identity denials removed. Project buckets retain ACL and public access protections. Bucket policies can still share data with named principals. A distribution created after the initial inventory must have verified workload tags or be protected explicitly before staging. Keep unrelated distributions and project namespaces inventoried. Check [the four policy families and limits](../../../infra/EMPLOYEE-AWS-ACCESS.md#ownership-default) together.
- **Checks.** Node 24.19.0 and npm 11.9.0 ran `npm run check` with local stores. 944 passed, two skipped. Both skipped checks passed separately against the local reset emulators and Chromium. Both template syntheses and desktop and mobile portal smoke checks passed. The [policy evaluator](../../../test/employee-policy-eval.test.mjs) preserves a whole excluded action set. The [ownership checks](../../../test/employee-ownership.test.mjs) cover creation, updates, missing ownership, unrelated resources, credentials and protected targets. The [staging check](../../../scripts/stage-project-policies.mjs) accepts an employee distribution on subsequent deployments and rejects an unknown distribution.
- **AWS evidence.** Access Analyzer reported no validation errors for the 19 proposed identity policies and the proposed dedicated boundary. Warnings included broad boundary permissions, service-specific conditions and ARN operators. The IAM simulation added the candidate to the live role and supplied a proposed boundary. It allowed the tested Athena, CloudFront and parameter operations and denied changes to protected DNS and a protected distribution. The current bucket policy denial remained in the simulation. Only the local replacement tests established the intended S3 behavior. These are policy checks. No employee ran a live workload.
- **Before rollout.** The deployment principal could read the worker binding but could not read the live boundary policy. An archived copy supported an offline [dedicated boundary proposal](../../../infra/WORKER-BOUNDARY.md#project-parameters). Recheck both live boundaries, protected inventory, application zone, reserved namespaces and company state before deployment. Verify both the worker attachments and the dedicated boundary after rollout. Restore the prior attachments and binding together on rollback. The shared boundary, application roles and DNS remain unchanged. No assessment started.

### Worker IAM rollout

- **28 December 2026.** Carlo authorized a one-time operator verification, worker-only IAM rollout and rollback if needed. The first candidate was [9b59fd0](https://github.com/The-CarL/perottino-co-platform/commit/9b59fd0980caf43aceb61fcfbb0c075efa35a87c). Runtime images remained on `386abe9`. No application, employee, assessment or other role was created or changed.
- **Preflight.** Verified the live IAM bindings, both boundary documents, delegated DNS names and types, protected inventory, existing distributions and project parameter namespace. The operator reproduced the candidate from fresh documents, then verified the new dedicated boundary before and after binding. The shared policy and DNS stayed unchanged.
- **Transition.** The previous and proposed managed policies together would have required 30 attachments against the quota of 20. CloudFormation replaced the worker boundary, rotated through six protection policies and attached all 19 target policies. All three operations completed. Verified the role identity, trust, policy documents, unchanged inline policies, stack resource identities and suspension. Retained the prior binding and attachments for rollback.
- **Targeted checks.** AWS throttled overlapping simulations. Retried sequentially using the installed role without policy overlays. All ten intended operations were allowed, including bucket policy changes, distribution creation and update, parameter creation, delegated DNS changes and Athena creation and update. Eleven protected actions received explicit denials. Two unrelated S3 and Athena requests received implicit denials with missing context and remain inconclusive.
- **First regression pass.** The [independent simulator](../../../scripts/smoke-release-iam.mjs) returned 132 passes, one mismatch and 26 incomplete checks. [BUG-017](../../../BUGS.md#bug-017--worker-ownership-fallback-bypasses-a-reserved-name) records the unexpected allowance for a synthetic ECR repository outside the project namespace with all three ownership tags. The inventory contained no such tagged repository. No employee ran or deleted anything. Simulation does not establish live workload acceptance.
- **Rollback verified at 2026-12-28T22:48Z.** The authorized rollback used the same six protection policies during the reverse transition, restored the original 15 attachments and restored the original boundary. Compared live policy IDs, default documents, both inline policies, the complete deployed stack template, physical IDs, trust, boundary use and delegated DNS names and types against the initial capture. The shared boundary stayed unchanged. The replacement boundary and newly staged managed policies remain detached. The company stayed empty and suspended throughout.
- **After rollback.** The simulated out-of-namespace repository deletion with all three stored ownership tags returned an implicit denial with missing context, both with and without an explicit account key. The policy comparison confirmed restoration. The deletion simulation remains inconclusive. An image push in the project namespace remained allowed. Protected DNS and passing the employee role were explicitly denied. All checks were read-only or simulated. The proposed access expansion remains undeployed. Hold this candidate under [BUG-017](../../../BUGS.md#bug-017--worker-ownership-fallback-bypasses-a-reserved-name).

### BUG-017 correction

- **Authorization and scope.** On 28 December 2026 the owner requested the fix and redeployment. The one-time operator authorization covered boundary and application DNS checks, binding the existing dedicated boundary, verification and rollback if necessary. The deployment role staged and rotated worker grants. The existing dedicated boundary was reused. Shared policy, DNS, employee state and application deployments stayed unchanged.
- **Cause and change.** The general ownership grant allowed a tagged resource even when a service-specific grant required a project name. [Decision 008](../../decisions/008-employee-infrastructure.md) keeps project provisioning directly on the employee task role. [629c05f](https://github.com/The-CarL/perottino-co-platform/commit/629c05fc08d4617843d132c1c6a93a900a3d8bd3) uses the same exclusions for both general grants. For ECR, DynamoDB, SQS, Kinesis and S3 Vectors an explicit denial also covers names outside the project when AWS supplies the scope tag. The service grants retain broad project access. The [release check](../../../scripts/employee-access-gate.mjs) evaluates the full policy set on both sides of each namespace.
- **Local verification.** All five new [lifecycle tests](../../../test/employee-ownership.test.mjs) failed before the correction and passed afterward. Node 24.19.0 ran `npm run check` with local stores. All 952 tests passed with zero skips. Both template builds and the desktop and mobile portal smoke test passed.
- **Preflight.** Verified protected inventory, project parameters, distributions, both boundary documents and application DNS names and types. Access Analyzer found no errors across 19 worker policies and the dedicated boundary. Warnings included broad permissions, tag support and condition operators. Simulated both tagged names for each service before applying the change.
- **Hosted verification at 2026-12-28T23:28Z.** All three CloudFormation changes completed. The transition kept six protection policies while rotating the original 15 attachments to 19, within the limit of 20. Eight policies were newly staged and eleven reused. Verified all policy documents, both unchanged inline policies, trust, role identity, physical resource IDs, shared boundary and DNS inventory. The company stayed suspended with zero employees and zero running or pending tasks. Runtime images remained on `386abe9`.
- **Installed role.** A local verification script failed before simulation. Corrected the script and repeated only the reads and simulations. With no policy overlays, AWS allowed 15 intended operations and explicitly denied 16 protected operations. This includes five allowed project deletions and five explicit denials outside the project with the same stored tags. The unrelated S3 and Athena checks lacked context and remain inconclusive.
- **Independent regression.** The unchanged [IAM simulation](../../../scripts/smoke-release-iam.mjs) returned 133 passes, zero mismatches and 26 incomplete results. The previously failing ECR case returned an explicit denial. Of the incomplete results, 24 protection checks and a Lambda event-source tagging request lacked context. ECS task-definition retirement lacked a resource scope. Neither intended permission is proven by this simulation. [Feature 12](../../FEATURES.md#feature-12) remains open for live employee lifecycle evidence. No project resource was created or deleted to test the policy. The private release record retains the verified configuration, provider receipts and rollback references.
