# Platform bug tracker

Use [tracker coverage](docs/decisions/README.md#tracker-coverage) to trace each defect to the relevant design history. A reference gives context only. The authorization rule below still applies.

Record each new bug here when discovered. Give it a stable ID and capture the observed behavior, expected behavior, impact and evidence. Keep private data and raw logs out of this file.

**Stop after recording.** Wait for the owner's explicit direction on that bug before designing or implementing a fix. Record any authorization and subsequent verification under the same ID.

## BUG-021 · IAM release check rejects an image update

**Open · 30 December 2026 · Platform delivery**

**Observed behavior**

During the [receipt guidance rollout](docs/iterations/035-employee-spending/design.md#receipt-image-rollout), CloudFormation completed the update. The five hosted functions and the new worker task definition identified release `f2344e3`. The stack and unchanged role definitions retained the source tag `b32cce2`. The [IAM release check](scripts/smoke-release-iam.mjs) stopped at the stack identity check before running the full simulation suite.

**Expected behavior**

A release check should verify the actual image revision, stack identity and installed role versions for an image update. It should identify any mismatch precisely and reject unexpected changes.

**Evidence and impact**

The scoped operator independently verified the installed stack, region, scope, status and both image digests. The stack source tag differed from the image revision. The standard check yielded no complete IAM report. The 13 checkout and 48 targeted employee simulations ran separately before and after the rollout.

## BUG-019 · The deployment runner cannot inspect release protections

**Open · 29 December 2026 · Platform delivery**

**Observed behavior**

During [035](docs/iterations/035-employee-spending/design.md#hosted-verification), AWS explicitly denied the deployment runner access to both permissions boundary policies. It also reported no identity grant for reading the delegated application zone or listing its records. The runner could read the employee role itself and simulate its access.

**Expected behavior**

The deployment operator can verify the installed protections without permission to modify them. Verify both versions and the full application record inventory.

**Evidence and impact**

The release required a separately authorized operator to inspect the two policies and the delegated zone. Those readbacks matched the prior inventory. The deployment runner performed the writes. No employee turn was involved.

## BUG-020 · Local reset integration can exceed the test timeout

**Open · 29 December 2026 · Local release checks**

**Observed behavior**

The [reset integration](test/assessment-reset.test.mjs) repeatedly reached its 120-second subprocess limit during the full suite and in isolation. The same [integration body](test/support/assessment-reset.py) finished successfully in 142 seconds against fresh local stores outside that limit.

**Expected behavior**

The full local suite should produce a reliable result for the reset assertions.

**Evidence and impact**

Both complete runs passed the other 977 tests with no skips. The timeout prevented the combined command from finishing the release checks. The underlying integration, template synthesis and portal smoke checks passed separately. No hosted assessment was reset.

## BUG-018 · First tag on a Lambda event source mapping is denied

**Open · 29 December 2026 · IAM simulation**

**Observed behavior**

The [installed role check](docs/iterations/034-employee-ownership/design.md#single-worker-grant) expected the worker to tag a new event source mapping. IAM returned an explicit denial for `lambda:TagResource` on a generated mapping UUID with the right request tags and no existing ownership tags. The boundary allowed the action. The worker identity denied it. Before the rollout this case lacked enough context for a conclusion.

**Expected behavior**

An employee can connect an owned queue and function without being able to claim someone else's untagged mapping. The [two checks](scripts/smoke-release-iam.mjs) use the same tag context. Neither generated ID establishes whether the mapping is new.

**Evidence and impact**

AWS simulation allowed creation, tagging an already owned mapping and managing it. It denied tagging both unowned UUIDs. If Lambda performs this dependent check before the tags exist, connecting a new queue can fail. The check did not create a mapping. It does not test ordinary Lambda deployment or public function URLs. [Feature 12](docs/FEATURES.md#feature-12) tracks live verification.

## BUG-017 · Worker ownership fallback bypasses a reserved name

**Fixed and deployed 28 December 2026 · Verified by IAM simulation**

**Observed behavior**

During the [worker access rollout](docs/iterations/034-employee-ownership/design.md#worker-access-review), IAM simulation allowed `ecr:DeleteRepository` on a synthetic unrelated name when the request context supplied all three stored employee tags. The earlier local check omitted those tags.

**Expected behavior**

The owner requested broad authority over employee resources while protecting existing infrastructure. A general grant must preserve the reserved names used by the existing service policies.

**Evidence and impact**

The [independent deployment check](scripts/smoke-release-iam.mjs) recorded one mismatch on the first candidate. An unrelated repository with matching tags could have become writable. The company stayed empty and suspended. The simulation did not delete a repository. After rollback the same simulated deletion returned an implicit denial with missing context. A simulated image push to its own project remained allowed. See the [release record](docs/iterations/034-employee-ownership/design.md#worker-iam-rollout).

**Resolution**

The owner authorized the correction and scoped redeployment. [629c05f](https://github.com/The-CarL/perottino-co-platform/commit/629c05fc08d4617843d132c1c6a93a900a3d8bd3) excludes services with their own grants from the general ownership paths. The [release check](scripts/employee-access-gate.mjs) tests matching ownership tags inside and outside five project namespaces. AWS simulation of the installed role explicitly denied all five unrelated deletions and allowed their project equivalents. The independent ECR check also passed. See [verification and limits](docs/iterations/034-employee-ownership/design.md#bug-017-correction).

## BUG-001 · CEO redirects the founder to the CEO

**Open · Awaiting live verification**

2026-12-27 · Carlo authorized this work in [034](docs/iterations/034-employee-ownership/design.md). An ordinary employee email now offers authenticated confirmation and avoids referring the founder back to the same office.

Observed on 2026-12-19 UTC in release `71a93c0`.

A founder sent a project brief to the CEO's public mailbox. The CEO replied that the sender should send it to the CEO through a verified channel. The operator also reported that the assessment had started based on the sent email alone.

**Expected behavior**

The CEO should recognize their own role when explaining that a public email cannot authorize work. The sender should be able to tell whether work started. The private founder address must stay confidential.

**Evidence and impact**

- The public mailbox received the full brief as ordinary correspondence. The delivery record showed `trustedOwner: false`. The employee could reply or pass. Those restrictions are intentional.
- The reply directed the sender back to the same office. The brief did not initiate work, despite the reported start.
- A separate send through the founder channel reached the same CEO with `trustedOwner: true`. The public reply issue remains open.
- The [founder mail instructions](infra/INBOUND-EMAIL.md) describe the distinction between ordinary correspondence and authorized direction.

## BUG-002 · Employees do not recognize the owner by email at their regular addresses

**Open · Awaiting live verification**

2026-12-27 · Carlo authorized this work in [034](docs/iterations/034-employee-ownership/design.md). Settings now supports exact trusted mailboxes with provider attestation, verified receipt and revocation. Live sender enrollment and proof are outstanding.

Observed on 2026-12-19 UTC in release `71a93c0`.

The owner's email reached the CEO's regular address as ordinary correspondence. The same sender was recognized as the owner only when using a private address that routes exclusively to the CEO.

**Expected behavior**

The owner can email any employee directly at their regular address. Each recipient recognizes authenticated mail from a trusted owner address and can act on the instructions within their existing authority. The owner suggested a trusted email setting in the admin dashboard.

**Evidence and impact**

- Two deliveries from the same enrolled mailbox to the same CEO recorded `trustedOwner: false` for direct mail and `trustedOwner: true` for the private route.
- The [inbound mail handler](src/email-ingress.mjs) grants owner recognition only on the CEO route. The owner therefore cannot give another employee a trusted instruction by emailing them directly.
- BUG-001 concerns the CEO's reply. This issue concerns how every employee recognizes the sender.

## BUG-003 · Staged game sign-in returns HTTP 503

**Open · Awaiting owner direction**

Observed on 2026-12-19 UTC in the game assessment, projects revision `0a270ac`.

**Expected behavior**

The hosted game should reject an invalid sign-in with HTTP 401 and allow a valid player to sign in.

**Evidence and impact**

The deployment and identity leads reported HTTP 503 for a synthetic invalid sign-in and confirmed an AWS access denial in the game workload log. The same build served the guest page and connected two guests over WebSockets. The team withheld public launch pending account verification.

At 02:03 UTC the deployment lead isolated the denial to `secretsmanager:GetSecretValue` for the game workload. A DynamoDB read succeeded and a conditional update reached its expected condition failure without writing. A successful hosted sign-in still needs verification.

**Later evidence** — At 02:12:50 UTC on 19 December the identity lead [reported successful sign-in in private staging](docs/iterations/033-iron-meridian/assessment.md) after a change to the game role. That report did not verify sign-in on the final public build.

## BUG-004 · First playable frame lags behind multiplayer connection

**Open · Awaiting owner direction**

Observed on 2026-12-19 UTC in the game assessment, projects revision `0a270ac`.

**Expected behavior**

Visitors should see and control their tank promptly when they join the arena.

**Evidence and impact**

In separate staged software-rendered browser runs, the first server state arrived after 8.2 seconds on desktop and 5.3 seconds on an emulated phone. The interface took 47.3 and 14.2 seconds respectively to become ready. The desktop probe saw no movement during a short keyboard trial. These measurements describe the software renderer only. Physical device performance remains unverified.

## BUG-005 · A guest can die before a second device joins

**Open · Awaiting owner direction**

Observed on 2026-12-19 UTC in local game assessment tests of candidate `2db503d`.

**Expected behavior**

Two visitors joining a few seconds apart should have a chance to see each other and play together immediately.

**Evidence and impact**

The gameplay lead reported that after a 15-second warmup with eight bots, the first tank was already dead in 41 of 120 trials when the second visitor arrived eight seconds later. Only 67 of 120 trials projected a clear encounter. The test measured simulated arrivals and visibility, without two physical devices.

At 01:58 UTC the gameplay lead reported that a subsequent local candidate kept the first player alive and projected clear encounters in 120 of 120 trials at each delay. Hosted two-device verification remains open.

## BUG-006 · Browser stall causes an unnecessary multiplayer reconnect

**Open · Local retest passed, hosted verification pending**

Observed on 2026-12-19 UTC in the game assessment. A client closed a healthy WebSocket and rejoined the arena when the browser's main thread paused for 8.4 seconds.

**Expected behavior**

The client should keep its existing connection when the browser resumes and the server is still sending game state. It should reconnect when the server actually disconnects.

**Evidence and impact**

The client lead reproduced two welcome messages during a single local session with no server interruption. With projects commit `0592633`, the same pause produced one welcome, zero closes and 63 subsequent state updates. A separate server restart still triggered reconnection. These local checks leave the rendering delay in BUG-004 open.

## BUG-007 · CEO acts on urgent owner email without promptly acknowledging it

**Open · Awaiting live verification**

2026-12-27 · Carlo authorized this work in [034](docs/iterations/034-employee-ownership/design.md). Employees receive acknowledgment guidance and can reply to an addressed change during a helper session. Actual response quality and time remain unmeasured.

Observed on 2026-12-19 UTC in platform release `71a93c0`.

The owner asked the CEO by email to wrap up work immediately because of rising costs. The CEO relayed the instruction internally but gave the owner no acknowledgment until a later delivery update.

**Expected behavior**

When the CEO receives an urgent change of direction, the owner should promptly hear back on the same email thread that the instruction was understood and what action is underway. The owner should be able to distinguish acknowledgment from confirmation that the team has finished.

**Evidence and impact**

- The owner sent the email at 02:42:59 UTC. The company inbox recorded it at 02:43:05.
- At 02:44:14 the CEO instructed the team to wrap up in group chat. At 02:48:36 the CEO followed up directly with a team member about stopping a test.
- The first reply reached the owner's Gmail thread at 02:52:19, 9 minutes 20 seconds after the request. It combined the wrap-up status with the preview handoff.

During that interval the owner could not tell from email whether the team had received the instruction or was continuing to incur costs unchecked. This case confirms receipt and action. The cause of the delayed acknowledgment is unknown.

## BUG-008 · Work continues while a manager’s stop messages wait behind earlier conversations

**Open · Awaiting live verification**

2026-12-27 · Carlo authorized this work in [034](docs/iterations/034-employee-ownership/design.md). Priority previews and bounded claim ordering expose new direction alongside older work. Quiet return and reliable stopping under real load remain unverified.

Observed on 2026-12-19 UTC in platform release `71a93c0`. This concerns delivery to an employee after the CEO relayed a decision. BUG-007 covers the acknowledgment back to the owner.

**Expected behavior**

An employee doing ongoing work should see a stop instruction from their manager in time to avoid initiating further work. The owner should be able to distinguish a queued instruction, an acknowledgment and a completed stop.

**Evidence and impact**

- At 03:05:57 the CEO relayed the stop to five leads. Four workers claimed their deliveries within ten seconds. The fifth had 33 older chat deliveries whose individual turns had yet to start, including 19 group deliveries.
- The employee continued running tests and pushing changes on a separate branch. They confirmed stopping in group chat at 03:53:13. The worker claimed the 03:05 delivery at 03:57:33 and completed it at 03:57:50. The preview stayed on its existing build.
- The [personal inbox](src/resident-inbox.mjs) exposes up to ten pending items per channel. The [chat preview](src/conversations.mjs) prioritizes the original owner sender. The CEO sent the relay from their own account. The logs show successful inbox commands during the delay but do not record which messages the employee saw.

The employee's acknowledgment preceded formal processing. Neither a successful inbox command nor a delivery timestamp establishes when the instruction was first understood.

## BUG-009 · Threaded reply loses earlier context after a week

**Historical · Long-horizon testing deferred**

**Expected behavior**

A reply to a known conversation should use earlier authorized correspondence when the founder asks about it.

**Evidence and impact**

[H03 · Real week-later email continuity](docs/iterations/005-mail-continuity/assessment.md) — On 5 December the recipient replied on the same thread in 76 seconds but could not recover any of the four exclusions from 28 November. The new question and its automatically quoted reply did not contain the answers. The owner would have had to restate prior instructions. The exchange does not identify where context became unavailable.

## BUG-010 · Project handoffs arrive outside the founder inbox

**Historical · Mailbox placement observed**

**Expected behavior**

A founder monitoring their inbox should receive critical questions and the final handoff there.

**Evidence and impact**

[H05 · Hello World repeat and mailbox placement](docs/iterations/007-hello-repeat/assessment.md) — Two responses in the fresh Hello World trial and subsequent [Bad Pitch updates](docs/iterations/015-bad-pitch/assessment.md) carried the Spam label at inspection. A delivered message can therefore go unnoticed, including a request blocking a release. Label history and the filtering cause are unknown.

## BUG-011 · Employee goes on standby after reporting only a component

**Historical · Subsequent runtime change recorded**

**Expected behavior**

An unfinished launch request should retain an accountable owner and a next action or an explicit reason for waiting.

**Evidence and impact**

[H14 · Copperline](docs/iterations/023-copperline/assessment.md) — On 16 December the employee reported account work while the launch remained unverified. Its saved state showed standby without a next action or wake. Later source revision `de36fa0` addressed open assignments. A successful fresh trial does not establish what would happen on the same interruption.

## BUG-012 · A game update briefly runs two writers for one world

**Historical product · Team report**

**Expected behavior**

One shared game world should have one authoritative writer throughout a release.

**Evidence and impact**

[H16 · Flux Ridge](docs/iterations/027-flux-ridge/assessment.md) — On 17 December the team reported that the previous server briefly reappeared alongside the replacement. This risked divergent game state. The team reported stopping the extra server. No player data loss or permanent safeguard was independently verified.

## BUG-013 · Game session state can become inconsistent across browser tabs

**Historical product · Team reported a local reproduction**

**Expected behavior**

A completed sign-out should leave the player signed out across browser tabs.

**Evidence and impact**

[H16 · Flux Ridge](docs/iterations/027-flux-ridge/assessment.md) — On 17 December the team reported inconsistent session state in a local reproduction using the playtest identity code. This mattered especially on shared devices. The reported candidate passed local tests. The evidence does not establish a live correction or an affected player.

## BUG-014 · Verified staging handoff leaves public release unresolved

**Historical · Production confirmation missing**

**Expected behavior**

After the owner requests deployment, the person responsible for release should acknowledge receiving QA evidence and report the live revision, a decision to hold or a blocker.

**Evidence and impact**

[H20 · Iron Meridian · public trial and missed handoff](docs/iterations/031-meridian-release/assessment.md) — On 18 December QA sent the result directly to both the CEO and operations. Both deliveries were classified as informational. At 23:05 UTC the public route still used `62f042d` while `4aba79a` remained on the QA service. No verified public completion followed in the reviewed evidence. The classification alone cannot establish causation. This differs from BUG-008, which concerns stale work after a stop.

## BUG-015 · Private owner contact detail appeared in project source

**Historical product · Team disclosure**

**Expected behavior**

Owner information used to authorize product administration should remain outside public source and history.

**Evidence and impact**

[H20 · Iron Meridian · public trial and missed handoff](docs/iterations/031-meridian-release/assessment.md) — On 18 December the CEO reported that an early project branch had included a private owner contact detail. This created a potential disclosure even if later revisions omitted it. Review of the notice alone cannot establish exposure duration or readership. The value and historical location are intentionally excluded.

## BUG-016 · Employee operating guidance is tied to worker releases

**Open · Deferred by owner on 28 December 2026**

**Expected behavior**

The owner can change routine employee operating guidance through Settings and verify that employees have loaded the change without deploying a new worker image.

**Evidence and impact**

Source review of [feature 14](docs/FEATURES.md#feature-14) at [074e3bc](https://github.com/The-CarL/perottino-co-platform/commit/074e3bcea041b77e2e6199611cc28ea2a2d78bff) found the credential handoff instructions in the [base prompt](src/company-decisions.mjs#L213) and [workspace handbook](infra/WORKSPACE.md#when-the-owner-needs-to-supply-a-credential). The worker [loads the prompt](src/employee-turn.mjs#L15) and [ships the handbook](Dockerfile#L35) with its image. Settings can supply additional guidance, but cannot directly revise these copies. A routine policy change can therefore require a release or leave employees with conflicting instructions. No live conflict was observed.
