# 013 · Owner controls and evidence of actual work
Reconstructed 2026-12-28 · [Decision history](README.md)

## Current decision

**The owner sees company activity without becoming a participant in every conversation.** The hosted portal uses HTTP Basic authentication with a verifier in Secrets Manager. Its team feed, reporting tree, employee agendas, settings and decision queue answer different questions. Keep a DM scoped to its participants. Keep team communications browsable across employees. Viewing a decision leaves the decision pending.

Distinguish employment, company suspension, observed ECS status and work. A heartbeat shows that a resident is alive. Recent turns, actions, receipts, evidence and next wake show whether it is working, waiting, interrupted or done. A failed status source leaves a gap in the display.

## How it changed

- **26–28 Nov.** [The CEO pilot](../iterations/002-first-ceo/assessment.md) mixed employee traffic into an owner conversation. [Initial tracing](https://github.com/The-CarL/perottino-co-platform/commit/8531756e27d514bc2cc7856bf6e2c80c587cd4a3) and [service checks](../iterations/003-service-checks/assessment.md) provided evidence for individual operations.
- **7–13 Dec.** [The board trial](../iterations/009-issue-board/assessment.md) left the owner unable to explain blocked work. [Console changes](https://github.com/The-CarL/perottino-co-platform/commit/d218d3ef91285871ab8f61916fa8f5839808672e) surfaced reporting lines and team communications. [The reliability audit](../iterations/010-platform-inbox-and-recovery/assessment.md) showed how unsuccessful inference could disappear behind a completed message.
- **16–18 Dec.** [A solo preview](../iterations/021-lantern-relay/assessment.md), [owner controls](https://github.com/The-CarL/perottino-co-platform/commit/c0ec2dfa1e48a2d61c42897e125a48239ec99a5f), [staging](../iterations/028-meridian-staging/assessment.md) and [an unresolved release](../iterations/031-meridian-release/assessment.md) showed why a manager’s update, measured deployment health and a working customer experience need separate evidence.
- **19–28 Dec.** [Iron Meridian](../iterations/033-iron-meridian/assessment.md) exposed the delay between the founder’s request and a team stopping. [034](../iterations/034-employee-ownership/design.md) distinguishes message arrival, presentation, reply, action and verified outcome. This remains a live evaluation question.

## Verification and open questions

Follow one delivery through the [owner views](../../ENGINEERING.md#owner-operations), activity timeline and [telemetry](../../infra/TELEMETRY.md). Use employee and task identifiers to separate replacements. CloudWatch holds runtime logs. OpenTelemetry spans go to X-Ray. A quiet poll can produce neither a span nor an inference.

[Feature 11](../FEATURES.md) calls for better search across commands, helpers, errors and outcomes. Capture safe command details, employee-stated reasons and evidence. Exclude private reasoning, credentials, message bodies and raw sensitive output from operational telemetry. Track acknowledgment and stop latency through [BUG-007 and BUG-008](../../BUGS.md).
