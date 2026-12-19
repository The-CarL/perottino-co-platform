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
