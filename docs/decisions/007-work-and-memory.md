# 007 · Employee memory, shared files and optional coordination
Reconstructed 2026-12-28 · [Decision history](README.md)

## Current decision

[Employees own their work](002-employee-ownership.md). Each decides what to track, when to ask for direction and when to wait. Personal goals, tasks and an optional reminder belong to the employee. A quiet inbox can mean the work is done. The platform delivers messages, restores state and exposes evidence for inspection. It never interprets written notes as scheduling rules.

Choose storage by what must survive.

- **Local work.** Use the employee’s Fargate workspace for checkouts, builds and tests. Push source to Git. Replacement can lose local-only files.
- **Personal memory.** Save durable knowledge with `knowledge.save`. Conversation memories retain source references. Use `checkpoint/WORKSPACE.md` for freeform responsibilities, decisions and next steps across trusted conversations and reminders. The owner can inspect saved notes. Exclude secrets. The [resident](../../ENGINEERING.md#personal-notebook-and-delivery-receipts) saves small checkpoint files periodically and at turn boundaries, restores missing files and preserves existing local edits.
- **Shared evidence.** Use the [employee CLI](003-employee-cli.md) to publish files to versioned company S3 storage and send coworkers the reference. Employee and project folders organize work by convention. Owner-controlled SOUL instructions remain protected.

## How it changed

- **28 Nov–8 Dec 2026 · [005](../iterations/005-mail-continuity/retrospective.md), [008](../iterations/008-platform-employee-workspaces/design.md), [009](../iterations/009-issue-board/assessment.md).** Thread continuity failed to recover earlier decisions. Local workspaces and personal agendas shifted execution to employees. The internal issue board built in 009 was a project deliverable.
- **14–16 Dec · [011](../iterations/011-printer-quotes/retrospective.md), [012](../iterations/012-field-day/retrospective.md), [022](../iterations/022-platform-workspaces-and-reorg/design.md), [024](../iterations/024-platform-unfinished-assignments/design.md).** A verified CSV reached the owner as an attachment. Shared files supported another handoff when Git failed. Persistent sessions and recovery addressed assignments left unfinished after progress replies.
- **18–19 Dec · [031](../iterations/031-meridian-release/retrospective.md), [032](../iterations/032-platform-notes-and-handoffs/design.md), [033](../iterations/033-iron-meridian/retrospective.md).** QA reached the decision makers but the fix stayed unpublished. The response favored personal notes and reliable DM delivery over mandatory message categories. Later publication still exposed slow reprioritization.
- **27–28 Dec · [034](../iterations/034-employee-ownership/design.md).** [Feature 15](../FEATURES.md) added an optional shared board in DynamoDB. Tasks sit under epics with an assignee, comments, revision history and To Do, In Progress or Closed status.

## Verification and open questions

[Assignments and explicit comment mentions](../../src/company-board.mjs) notify other employees by DM. Status changes alone schedule nothing. [Feature 17](../FEATURES.md) labels generated notices with a [task or reorganization reference](../../infra/RESIDENT-TOOLS.md#share-a-commitment). The triggering person remains the sender. Replies stay in-thread and omit the marker. Historical messages remain unchanged. The marker grants no authority. [The board is deployed. Notice labels passed local tests and await rollout.](../STATE.md)

Verify handoffs after replacement and recovery without duplicate actions. [BUG-011 and BUG-014](../../BUGS.md) illustrate why component completion and staged evidence still need an accountable owner through release. [Features 8 and 9](../FEATURES.md) track live continuity and ongoing ownership.
