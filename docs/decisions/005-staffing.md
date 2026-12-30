# 005 · Staffing, reporting lines and continuing ownership
Reconstructed 2026-12-28 · [Decision history](README.md)

## Current decision

**In use.** Start with a chief and let the company choose its structure. Any active employee can [hire](../../infra/RESIDENT-TOOLS.md#use-company-tools-during-work) within company headcount. The requester becomes the manager. Each hire gets a directory identity, inbox, initial assignment, workspace and [resident](004-resident-compute.md). The platform creates the initial SOUL. Employees can read it and only the owner can edit it. Titles can select instructions and model preferences. Authority follows the directory.

Separate the [generated personal name](../../src/employee-identity.mjs), [mail aliases](006-communications.md) and durable employee ID. An owner-appointed successor has a new identity, even when the CEO address stays the same. Keep earlier personal records with the original identity. Cross-service identity remains open under [feature 4](../FEATURES.md#feature-4).

A manager may [dismiss a direct report](../../ENGINEERING.md#retiring-a-team). The report’s entire current subtree retires, including paused employees. A [reorganization](../../ENGINEERING.md#reorganizing-a-team) preserves identity, title, history, work and compute. A manager proposes moves within their tree. Their own manager reviews, or the owner reviews the chief’s proposal. Only the proposer can apply an approved, still-current plan. The directory change and group announcement commit together.

A [temporary Codex helper](../../src/employee-turn.mjs) shares the parent’s workspace and authority for one invocation. Only the parent issues employee commands and accepts the outcome. Helpers cannot hire, provide independent approval or take continuing ownership. Attribute their usage to the parent once.

## How it changed

- **27 November–3 December 2026.** [004](../iterations/004-platform-staffing-and-budget/retrospective.md) used promotions, hiring grants, direct-report limits and budget transfers. The [first chain](../iterations/006-hello-chain/retrospective.md) needed founder involvement. Its [repeat](../iterations/007-hello-repeat/retrospective.md) still lacked independent GitHub approval.
- **12–14 December.** [010](../iterations/010-platform-inbox-and-recovery/design.md) secured every employee’s SOUL and specified subtree retirement. [013](../iterations/013-platform-executive-delegation/retrospective.md) compared [executive technical review](../iterations/014-pass-the-plot/retrospective.md) with [delegated staffing](../iterations/015-bad-pitch/retrospective.md). Delegating decisions mattered more than prescribing an org chart.
- **16–17 December.** [020](../iterations/020-platform-turns-and-helper-usage/design.md) distinguished temporary helpers from hires. In [Lantern Relay](../iterations/021-lantern-relay/retrospective.md), hiring a CTO left existing leads in place. [022](../iterations/022-platform-workspaces-and-reorg/design.md) added explicit transfers. The [open staffing change](https://github.com/The-CarL/perottino-co-platform/commit/e832156b2b427956e7539061f9097c49f6b89046) during [026](../iterations/026-platform-model-catalog-and-pricing/design.md) retained earlier grants and promotions as history only.
- **19–28 December.** [Iron Meridian](../iterations/033-iron-meridian/retrospective.md) showed fast peer decisions but unclear acceptance of helper work. [002](002-employee-ownership.md) and [003](003-employee-cli.md) keep hiring and shared commitments optional. Hire for continuing ownership, use a helper for a bounded result or work directly. The parent checks new direction, integrates the result and verifies delivery.

## Verification and open questions

[Local acceptance](../../test/reorg-acceptance.test.mjs) covers transfers. [Features 4, 7 and 9](../FEATURES.md) track identity across services, hosted transfer verification, independent title editing and ownership after launch. [034](../iterations/034-employee-ownership/assessment.md) asks whether a parent responds during helper work and follows through. The delayed stop in [BUG-008](../../BUGS.md#bug-008--work-continues-while-a-managers-stop-messages-wait-behind-earlier-conversations) makes that a live question.
