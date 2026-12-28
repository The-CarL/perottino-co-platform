# Iteration history

**17 identifiable company delivery attempts, 4 supporting cases and 12 platform iterations** from 26 November through 19 December 2026. We reconstructed these records on 21 December from the surviving evidence.

**Current iteration** · [034 · Employee ownership and delegation](#open-design) is in preparation. No trial has started.

Iteration IDs follow the start of each work period in UTC. Overlapping entries keep their original start dates. Same-day entries follow the documented sequence. H01–H20 preserve earlier references in the bug tracker. The **Attempt** column counts company delivery attempts only.

[Findings across trials](../history/README.md) · [Owner feedback and decisions](../history/owner-feedback.md) · [Timings and costs](../history/performance.md) · [Current state](../STATE.md)

## How the count works

- **Attempt** orders identifiable product assignments by start. A fresh company receiving the same brief counts again. Resending a brief to the same company, changing its product, or restarting work on that assignment stays in one record. H04–H18, H20 and 033 meet this definition. They include blocked and assisted attempts.
- **Supporting cases** cover the first CEO pilot, hosted service checks, a week-later email check and employee-role verification. A case can contain multiple tests. The pilot includes an issue-tracker assignment with no subsequent delivery evidence. The links between early PRs and founder briefs are incomplete. The count is a lower bound.
- **Platform iterations** group related changes around the question under investigation. The dates can overlap a company trial. A Git revision establishes source history. The evidence pages identify local checks, hosted readbacks, founder observations and live tests separately.
- Each numbered title opens the design in its iteration folder. **Evidence** gives the timeline and limits. **Findings** gives the scorecard and follow-up. All dates are UTC except where a record explicitly describes a local observation.

## Starting the company · 26 November to 13 December

| UTC dates | Attempt | Record | What changed or what we learned |
| --- | ---: | --- | --- |
| 2026-11-26 → 2026-11-27 | — | [001 · Platform · Resident Fargate tasks](001-platform-resident-fargate/design.md)<br>[Evidence](001-platform-resident-fargate/assessment.md) · [Findings](001-platform-resident-fargate/retrospective.md) | The branch switched from on-demand turns to one resident per employee in 29 minutes. Login, browser access and a useful model response still needed separate checks. |
| 2026-11-26 → 2026-11-27 | — | [002 · H01 · CEO pilot](002-first-ceo/design.md)<br>[Evidence](002-first-ceo/assessment.md) · [Findings](002-first-ceo/retrospective.md) | A manager’s assignment appeared in the owner’s DM. A generic acknowledgment is the last surviving evidence of that local issue-tracker exercise. |
| 2026-11-27 → 2026-11-28 | — | [003 · H02 · Hosted service checks](003-service-checks/design.md)<br>[Evidence](003-service-checks/assessment.md) · [Findings](003-service-checks/retrospective.md) | The team exercised individual services. Early PRs survive, but their connection to a single founder assignment is uncertain. |
| 2026-11-27 → 2026-11-29 | — | [004 · Platform · Hiring, capacity and cost](004-platform-staffing-and-budget/design.md)<br>[Evidence](004-platform-staffing-and-budget/assessment.md) · [Findings](004-platform-staffing-and-budget/retrospective.md) | The directory could hold 100 employees while only three processes could run. Separate model reservations and hiring allocations introduced additional limits. |
| 2026-11-28 → 2026-12-05 | — | [005 · H03 · Week-later email](005-mail-continuity/design.md)<br>[Evidence](005-mail-continuity/assessment.md) · [Findings](005-mail-continuity/retrospective.md) | The reply arrived on the original thread in 76 seconds. It recovered none of four excluded activities. The outgoing quote contained none of the answers. |
| 2026-11-29 | 1 | [006 · H04 · Hello World](006-hello-chain/design.md)<br>[Evidence](006-hello-chain/assessment.md) · [Findings](006-hello-chain/retrospective.md) | Founder intervention helped the hiring chain reach a reported preview. A peer review became a GitHub comment. Protected merge remained open. |
| 2026-11-29 → 2026-12-03 | 2 | [007 · H05 · Hello World repeat](007-hello-repeat/design.md)<br>[Evidence](007-hello-repeat/assessment.md) · [Findings](007-hello-repeat/retrospective.md) | A new company encountered the same review obstacle. Both replies to the founder carried the Spam label when checked. |
| 2026-12-03 → 2026-12-08 | — | [008 · Platform · Local work and personal agendas](008-platform-employee-workspaces/design.md)<br>[Evidence](008-platform-employee-workspaces/assessment.md) · [Findings](008-platform-employee-workspaces/retrospective.md) | Native Git came first. Builds and deployments followed. The change to employee-owned work came after the board trial. |
| 2026-12-07 | 3 | [009 · H06 · Public page and internal board](009-issue-board/design.md)<br>[Evidence](009-issue-board/assessment.md) · [Findings](009-issue-board/retrospective.md) | Five employees produced three PRs for two products. The owner could see blocked work but could not tell who needed to act. Merge was outside the brief. |
| 2026-12-12 → 2026-12-13 | — | [010 · Platform · Instructions and recovery](010-platform-inbox-and-recovery/design.md)<br>[Evidence](010-platform-inbox-and-recovery/assessment.md) · [Findings](010-platform-inbox-and-recovery/retrospective.md) | The audit reproduced silent failures, lost questions and starvation. The source records tests for interruption, failed file sync and removal of a manager’s reporting tree. |

## From a concrete assignment to a product team · 14–15 December

| UTC dates | Attempt | Record | What changed or what we learned |
| --- | ---: | --- | --- |
| 2026-12-14 | 4 | [011 · H07 · Welcome-kit quotes](011-printer-quotes/design.md)<br>[Evidence](011-printer-quotes/assessment.md) · [Findings](011-printer-quotes/retrospective.md) | The founder received the correct CSV in 142 seconds. Independent calculation checked 701 prices. No follow-up was needed. |
| 2026-12-14 | 5 | [012 · H08 · Field Day](012-field-day/design.md)<br>[Evidence](012-field-day/assessment.md) · [Findings](012-field-day/retrospective.md) | The public planner and a same-thread change shipped. Shared files helped when Git access failed. Operator help and retries affected the result. |
| 2026-12-14 | — | [013 · Platform · Delegation and design ownership](013-platform-executive-delegation/design.md)<br>[Evidence](013-platform-executive-delegation/assessment.md) · [Findings](013-platform-executive-delegation/retrospective.md) | Two releases bracketed Pass the Plot. The next roster included nested hiring and a designer. Delivery tools changed too. |
| 2026-12-14 | 6 | [014 · H09 · Pass the Plot](014-pass-the-plot/design.md)<br>[Evidence](014-pass-the-plot/assessment.md) · [Findings](014-pass-the-plot/retrospective.md) | Three people reached a local prototype. The CEO still handled technical review. Public launch was unverified. |
| 2026-12-14 | 7 | [015 · H10 · Bad Pitch](015-bad-pitch/design.md)<br>[Evidence](015-bad-pitch/assessment.md) · [Findings](015-bad-pitch/retrospective.md) | The product lead hired a designer. Missing log permissions blocked both deployment and cleanup. |
| 2026-12-14 | — | [016 · Platform · Packaging, rollback and DNS](016-platform-deployment-and-dns/design.md)<br>[Evidence](016-platform-deployment-and-dns/assessment.md) · [Findings](016-platform-deployment-and-dns/retrospective.md) | The first check failed before it could exercise IAM. The retry survived a failed update. DNS write and removal used a separate child-zone role. |
| 2026-12-14 → 2026-12-15 | 8 | [017 · H11 · Secret Pick](017-secret-pick/design.md)<br>[Evidence](017-secret-pick/assessment.md) · [Findings](017-secret-pick/retrospective.md) | The same CEO received two versions of the brief. Hiring began after authenticated delivery. The host screen worked. A public round with two players remained unverified. |
| 2026-12-15 | — | [018 · Platform · Identity and HTTPS](018-platform-identity-readiness/design.md)<br>[Evidence](018-platform-identity-readiness/assessment.md) · [Findings](018-platform-identity-readiness/retrospective.md) | The provider returned login and registration forms. No player completed registration in this readiness check. |

## Longer turns, larger teams and the first tank games · 16–17 December

| UTC dates | Attempt | Record | What changed or what we learned |
| --- | ---: | --- | --- |
| 2026-12-16 | 9 | [019 · H12 · Signal Stack](019-signal-stack/design.md)<br>[Evidence](019-signal-stack/assessment.md) · [Findings](019-signal-stack/retrospective.md) | A public room was reachable 25m 26s after trusted receipt. Players still lacked an in-game route to sign up. |
| 2026-12-16 | — | [020 · Platform · Long turns and helpers](020-platform-turns-and-helper-usage/design.md)<br>[Evidence](020-platform-turns-and-helper-usage/assessment.md) · [Findings](020-platform-turns-and-helper-usage/retrospective.md) | The platform added in-session mailbox checks, a 500-step default and separate helper accounting. A pulse could reveal a message without redirecting the work. |
| 2026-12-16 | 10 | [021 · H13 · Lantern Relay → Stormglass](021-lantern-relay/design.md)<br>[Evidence](021-lantern-relay/assessment.md) · [Findings](021-lantern-relay/retrospective.md) | Ten employees produced several builds. The estimate reached $90.20 including $16.74 in helper usage. Evidence for the promised public multiplayer experience remained incomplete. |
| 2026-12-16 | — | [022 · Platform · Persistent Codex workspaces and reorganization](022-platform-workspaces-and-reorg/design.md)<br>[Evidence](022-platform-workspaces-and-reorg/assessment.md) · [Findings](022-platform-workspaces-and-reorg/retrospective.md) | The local suite exercised changes to reporting lines. The hosted installation exposed the proposal list while the roster was empty. |
| 2026-12-16 | 11 | [023 · H14 · Copperline](023-copperline/design.md)<br>[Evidence](023-copperline/assessment.md) · [Findings](023-copperline/retrospective.md) | A component update left the product brief open. Six observations showed an idle CEO. The last-work timestamp stayed unchanged for at least 56 minutes. |
| 2026-12-16 | — | [024 · Platform · Unfinished assignments](024-platform-unfinished-assignments/design.md)<br>[Evidence](024-platform-unfinished-assignments/assessment.md) · [Findings](024-platform-unfinished-assignments/retrospective.md) | Regression tests covered a progress reply followed by more work. A fresh release preceded the next trial. |
| 2026-12-16 → 2026-12-17 | 12 | [025 · H15 · RELAY // IRON → Ironworks Foundry](025-relay-iron/design.md)<br>[Evidence](025-relay-iron/assessment.md) · [Findings](025-relay-iron/retrospective.md) | One employee sent a playable handoff in 27 minutes. The owner wanted a bigger visual change and lower latency. Streaming remained outside the public release. |
| 2026-12-17 | — | [026 · Platform · Model choice and pricing](026-platform-model-catalog-and-pricing/design.md)<br>[Evidence](026-platform-model-catalog-and-pricing/assessment.md) · [Findings](026-platform-model-catalog-and-pricing/retrospective.md) | The editor exposed 131 selectable options while the early estimate supported one model. The owner’s invocation and the employee’s intended profile differed. |
| 2026-12-17 | 13 | [027 · H16 · Flux Ridge](027-flux-ridge/design.md)<br>[Evidence](027-flux-ridge/assessment.md) · [Findings](027-flux-ridge/retrospective.md) | A streaming playtest reached the owner. Transport, responsive controls, authentication and real-device performance required separate evidence. |

## Three Iron Meridian companies and the intervening trials · 17–19 December

| UTC dates | Attempt | Record | What changed or what we learned |
| --- | ---: | --- | --- |
| 2026-12-17 | 14 | [028 · H17 · Iron Meridian · staging](028-meridian-staging/design.md)<br>[Evidence](028-meridian-staging/assessment.md) · [Findings](028-meridian-staging/retrospective.md) | Two clients exercised a staged service via an address override. A normal public connection was still unproven. The platform changed during the trial. |
| 2026-12-17 → 2026-12-18 | 15 | [029 · H18 · Iron Divide](029-iron-divide/design.md)<br>[Evidence](029-iron-divide/assessment.md) · [Findings](029-iron-divide/retrospective.md) | A service and DNS stack existed even while the worker lacked ordinary discovery permissions. Separate controls blocked stack, task-definition and DNS reads. |
| 2026-12-18 | — | [030 · H19 · Direct worker AWS checks](030-worker-proof/design.md)<br>[Evidence](030-worker-proof/assessment.md) · [Findings](030-worker-proof/retrospective.md) | One discovery trial and two scripted application lifecycles succeeded. Both public trials verified rollback and denial of a protected write. The broader permission review retained gaps. |
| 2026-12-18 → 2026-12-19 | 16 | [031 · H20 · Iron Meridian · release](031-meridian-release/design.md)<br>[Evidence](031-meridian-release/assessment.md) · [Findings](031-meridian-release/retrospective.md) | Operations received conditional release authority. QA sent the pass to both operations and the CEO. Over four hours later the public route still served the earlier build. |
| 2026-12-18 → 2026-12-19 | — | [032 · Platform · Personal notes and direct messages](032-platform-notes-and-handoffs/design.md)<br>[Evidence](032-platform-notes-and-handoffs/assessment.md) · [Findings](032-platform-notes-and-handoffs/retrospective.md) | The local rerun passed 915 tests. A clean roster and new image were verified before the next CEO took the brief. |
| 2026-12-19 | 17 | [033 · Iron Meridian · published preview](033-iron-meridian/design.md)<br>[Evidence](033-iron-meridian/assessment.md) · [Findings](033-iron-meridian/retrospective.md) | The preview reached the founder 90m 20s after authorized send. Two leads agreed on a fix in 52 seconds. A stale request also prompted work after the owner had asked the team to stop. |

## Open design

| UTC dates | Attempt | Record | Decision |
| --- | ---: | --- | --- |
| 2026-12-21 → 2026-12-28 | — | [034 · Employee ownership and delegation](034-employee-ownership/design.md) | [Planned assessment](034-employee-ownership/assessment.md) of delivery, responsiveness, helper use and ownership after launch. No trusted receipt yet. |

## What the team recorded after the trials

| Date | Record | What it establishes |
| --- | --- | --- |
| 19 Dec | [Separate bug tracker](https://github.com/The-CarL/perottino-co-platform/commit/4aa22d8f23b17d7fa16ed85c5649710e53741989) · [Owner email](https://github.com/The-CarL/perottino-co-platform/commit/e0e459537f5e44a2ed2a87b8d98bcb063a418969) · [Stop delivery](https://github.com/The-CarL/perottino-co-platform/commit/35f9ff0e382261a727b9bcba3648604af854b032) | The owner requested that bugs be recorded first and fixes wait for direction. Recognition, acknowledgment and stopping work surfaced as distinct problems. |
| 19–21 Dec | [Configuration profiles](https://github.com/The-CarL/perottino-co-platform/commit/6c0ce97a258f09d0a88c64818ad96423f00611a3) · [Shared credential requests](https://github.com/The-CarL/perottino-co-platform/commit/50867fd6e9cd0fb3607386c83b873976262ece02) | Both requests entered the feature backlog. Neither entry establishes implementation. |
| 21 Dec | [Project lifecycle](https://github.com/The-CarL/perottino-co-platform/commit/bc0f2a5415c893fa5c9bc95042d0120862152027) · [First historical reconstruction](https://github.com/The-CarL/perottino-co-platform/commit/2717ee9ff942af6756918fc77ef55ce2f6bc67a6) | The numbered process started with the last assessment as its baseline. Earlier exercises retained their own archival references. |

The [current design](#open-design) asks when an employee should own a recurring function and when a temporary helper should do the work. The historical evidence includes successful one-person delivery, coordination across specialties and several examples of work stopping too early or continuing too long. No controlled comparison isolates the effect of the organization alone.
