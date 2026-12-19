# Platform bug tracker

Record each new bug here when discovered. Give it a stable ID and capture the observed behavior, expected behavior, impact and evidence. Keep private data and raw logs out of this file.

**Stop after recording.** Wait for the owner's explicit direction on that bug before designing or implementing a fix. Record any authorization and subsequent verification under the same ID.

## BUG-001 · CEO redirects the founder to the CEO

**Open · Awaiting owner direction**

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

**Open · Awaiting owner direction**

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

**Open · Awaiting owner direction**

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

**Open · Awaiting owner direction**

Observed on 2026-12-19 UTC in platform release `71a93c0`. This concerns delivery to an employee after the CEO relayed a decision. BUG-007 covers the acknowledgment back to the owner.

**Expected behavior**

An employee doing ongoing work should see a stop instruction from their manager in time to avoid initiating further work. The owner should be able to distinguish a queued instruction, an acknowledgment and a completed stop.

**Evidence and impact**

- At 03:05:57 the CEO relayed the stop to five leads. Four workers claimed their deliveries within ten seconds. The fifth had 33 older chat deliveries whose individual turns had yet to start, including 19 group deliveries.
- The employee continued running tests and pushing changes on a separate branch. They confirmed stopping in group chat at 03:53:13. The worker claimed the 03:05 delivery at 03:57:33 and completed it at 03:57:50. The preview stayed on its existing build.
- The [personal inbox](src/resident-inbox.mjs) exposes up to ten pending items per channel. The [chat preview](src/conversations.mjs) prioritizes the original owner sender. The CEO sent the relay from their own account. The logs show successful inbox commands during the delay but do not record which messages the employee saw.

The employee's acknowledgment preceded formal processing. Neither a successful inbox command nor a delivery timestamp establishes when the instruction was first understood.
