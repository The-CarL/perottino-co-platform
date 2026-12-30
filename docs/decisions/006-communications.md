# 006 · Employee mail, chat and owner direction
Reconstructed 2026-12-28 · [Decision history](README.md)

## Current decision

Every employee has a personal address. Personal handles take precedence over aliases. A role address resolves when exactly one current employee holds it. Pausing holds mail for later processing. Departed employees retain a readable archive. Company mail travels internally. SES carries external mail, with participant checks on threaded replies and versioned file attachments. See [mail routing and recovery](../../infra/INBOUND-EMAIL.md).

Any employee can receive owner direction at their normal address. **Trusted senders** starts empty. Enroll an exact mailbox only when the provider enforces individual sender identity. Each message must independently pass sender, signed recipient, freshness, authentication and safety checks. A forwarded quote, familiar thread or display name grants no authority. Ordinary external correspondence stays restricted. The private CEO route and authenticated owner DM remain available. Recognition leaves employee permissions unchanged.

[My chats and company communications](../../ENGINEERING.md#company-workspace) separate participation from audited reading. DMs reach their addressee. In [groups](../../src/conversations.mjs) only explicit responders and mentioned members receive pending work. Employees can consult company correspondence for a specific purpose without joining the conversation or consuming its deliveries. The owner can inspect the whole feed.

## How it changed

- **26–27 Nov 2026 · [002](../iterations/002-first-ceo/retrospective.md).** A manager’s assignment surfaced in the owner’s DM. A generic acknowledgment obscured whether work began.
- **28 Nov–5 Dec · [005](../iterations/005-mail-continuity/retrospective.md) and [007](../iterations/007-hello-repeat/retrospective.md).** A reply returned on the original thread in 76 seconds but recalled none of four details. Two other replies landed in spam. Delivery, placement and recall need separate evidence.
- **3–8 Dec · [008](../iterations/008-platform-employee-workspaces/design.md).** The owner requested a company-wide view alongside personal conversations. The later expansion to employee search retained the original participants.
- **12–16 Dec · [010](../iterations/010-platform-inbox-and-recovery/retrospective.md), [017](../iterations/017-secret-pick/assessment.md), [020](../iterations/020-platform-turns-and-helper-usage/design.md).** Lost follow-ups, inbox starvation and two versions of one brief exposed the need for fair delivery, authenticated direction and inbox checks during work.
- **19–27 Dec · [033](../iterations/033-iron-meridian/retrospective.md) and [034](../iterations/034-employee-ownership/design.md).** The queue peaked at 213 waiting deliveries. Median time to a matching turn was 44m 50s. The [rollout](../STATE.md) added direct enrollment and visibility for fresh owner and manager direction alongside older mail.

## Verification and open questions

[Employees](002-employee-ownership.md) can check mail and chat through the [CLI](003-employee-cli.md) during trusted work. [Polling](../../infra/EMPLOYEE-RUNTIME.md#how-a-pulse-turns-into-work) defaults to 15 seconds per channel. It cannot interrupt a running command. The two-minute acknowledgment target applies to changed commitments. Confirm the change on the same thread, alert affected peers and reconcile work in flight. A preview leaves delivery pending.

[BUG-001/002, 007–010](../../BUGS.md) track recognition, responsiveness, recall and placement. Verify them with live recipients under load. [Features 2 and 10](../FEATURES.md) remain open. SES production access alone leaves provider rules for first contact, opt-outs, bounces and complaints unresolved. Stable shared inboxes still need explicit membership.
