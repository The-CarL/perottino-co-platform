# 004 · One resident Fargate task per employee
Reconstructed 2026-12-28 · [Decision history](README.md)

## Current decision

**In use.** The factory starts one dedicated standalone ECS Fargate task per active employee and replaces failed tasks. The employee decides what to do inside that task. The owner can see progress and pause the company. An employee with nothing due can wait indefinitely. Fargate and polling still cost money while idle.

The [resident](../../src/company-worker.mjs) keeps a Codex SDK client. Each [trusted turn](../../src/employee-turn.mjs) starts a CLI process, can resume a related local conversation and can make many model and tool calls. One top-level turn runs at a time. Unverified external mail has a restricted context. The legacy structured runtime remains available.

By default the resident checks DMs, group messages and mail independently every 15 seconds, including during trusted work. It checks configuration every 30 seconds during work and applies revisions at safe boundaries. Changes to model, guidance or identity require fresh context. Employees can [check deliveries themselves](../../infra/RESIDENT-TOOLS.md#check-personal-deliveries) and set a one-shot reminder. Routine idle checks trigger no inference.

## How it changed

- **26–29 November 2026.** The owner chose availability between messages over launching a task per turn in [001](../iterations/001-platform-resident-fargate/design.md). The [early pilot](../iterations/004-platform-staffing-and-budget/retrospective.md) still restricted concurrent residents to three for cost control.
- **3–13 December.** [008](../iterations/008-platform-employee-workspaces/assessment.md) moved workspaces and agendas to employees, ending shared capacity allocation. [010](../iterations/010-platform-inbox-and-recovery/assessment.md) traced missed messages, stale instructions and recovery blocked by one storage failure.
- **16 December.** [Signal Stack](../iterations/019-signal-stack/retrospective.md) prompted [longer sessions and in-turn inbox checks](../iterations/020-platform-turns-and-helper-usage/design.md). [022](../iterations/022-platform-workspaces-and-reorg/design.md) replaced repeated single-action prompts for trusted work with streamed turns. The legacy 500-decision setting differs from the native limit of 500 business receipts per delivery. Neither limits SDK model steps in native mode. [Copperline](../iterations/023-copperline/assessment.md) exposed premature standby. [024](../iterations/024-platform-unfinished-assignments/design.md) separated sending an update from finishing work.
- **18–28 December.** A [missed handoff](../iterations/031-meridian-release/assessment.md) led to [personal notes and quiet completion](../iterations/032-platform-notes-and-handoffs/design.md). [002](002-employee-ownership.md) and [003](003-employee-cli.md) keep reminders, shared work and tools under employee control.

## Verification and open questions

[Recovery](../../ENGINEERING.md#employee-sessions) preserves durable messages, notes, selected files and receipts across replacement. Local history and [helpers](005-staffing.md) can disappear. Three unsuccessful attempts defer a delivery for inspection. Check [BUG-011](../../BUGS.md#bug-011--employee-goes-on-standby-after-reporting-only-a-component) on a fresh assignment.

[Iron Meridian](../iterations/033-iron-meridian/retrospective.md) showed why polling alone cannot guarantee responsiveness ([BUG-008](../../BUGS.md#bug-008--work-continues-while-a-managers-stop-messages-wait-behind-earlier-conversations)). [034](../iterations/034-employee-ownership/design.md) exercised the CLI locally. [Feature 8](../FEATURES.md) still needs live evidence and the [controlled comparison](../../infra/EMPLOYEE-RUNTIME.md#how-we-decide-whether-a-team-is-worth-it).
