# What we learned from the company trials

**26 November – 19 December 2026** · Reconstructed 21 December 2026

The clearest sign of an emerging company was a defect crossing three specialties without waiting for the CEO. QA identified lost progress, gameplay and identity agreed on a fix within 52 seconds, and an integrated check followed within eleven minutes. The hardest part was keeping the right decision current. On 18 December, public release of a different fix stalled after QA handed it off. On 19 December, old work resurfaced after a stop instruction.

[Full iteration timeline](../iterations/README.md) · [How owner feedback changed the design](owner-feedback.md) · [Performance comparisons](performance.md) · [Iron Meridian baseline](../iterations/001-iron-meridian/retrospective.md) · [Current state](../STATE.md)

## Five findings to carry forward

| Question | What the record supports | What remains open |
| --- | --- | --- |
| Does the company finish real work? | [H07](H07-printer-quotes/retrospective.md) returned a fully checkable answer without intervention. [H08](H08-field-day/retrospective.md) shipped a useful same-thread change with help. | Independent ownership of a live service through recurring demand, failures and quiet periods. |
| Does staffing improve delivery? | [H10](H10-bad-pitch/retrospective.md) demonstrated second-level hiring. [H13](H13-lantern-relay/retrospective.md) had ten employees without a verified public multiplayer experience. [H15](H15-relay-iron/retrospective.md) reached a first handoff with one. | The scenarios, model settings, tools and test windows differed. These observations cannot identify the ideal team size. |
| Can employees act without the operator? | [H19](H19-worker-proof/assessment.md) demonstrated direct reads and two complete disposable application lifecycles from an employee role. | Scoping, destructive operations and unrelated-resource protection require evidence for each actual path. An operator proof does not measure employee judgment. |
| Can the founder steer the company? | [H03](H03-mail-continuity/assessment.md) separates thread delivery from recall. [H20](H20-meridian-release/assessment.md) separates sending evidence from owning a release. [001](../iterations/001-iron-meridian/retrospective.md) separates receipt, acknowledgment and actual cessation. | How quickly employees recognize a superseding decision while doing other work. |
| Does the customer get the promised experience? | [H12](H12-signal-stack/assessment.md) exposed missing sign-up despite an available provider. [H16](H16-flux-ridge/assessment.md) showed that streaming and visible responsiveness differ. | End-to-end customer journeys on the public build and real devices, including cross-session persistence and actual owner controls. |

## How to read these cases

H01–H20 are archival references. They cover hosted pilots, product exercises, retries, a delayed email check and three standalone infrastructure trials grouped in H19. Together with the later 001 baseline these yield 17 identifiable delivery attempts and four supporting cases. The [chronological register](../iterations/README.md) interleaves 12 platform iterations, including failed checks, reversals and releases between briefs. Each case has a reconstructed design, assessment and retrospective. Dates and clocks use UTC unless noted.

- The archive draws on the project conversation, the platform branch through [2717ee9](https://github.com/The-CarL/perottino-co-platform/commit/2717ee9ff942af6756918fc77ef55ce2f6bc67a6), project PRs 1–35, preserved founder mail, and available private operator snapshots. Git documents implementation and review history. It cannot establish which revision ran in AWS on its own.
- Each assessment names its evidence. A founder report, team test, operator observation and live readback carry different weight. An unverified result is a gap. It is not an inferred failure. Earlier cleanup left gaps in individual timestamps, configuration, costs and verification. H01–H06 lack an attested deployed platform SHA. Four platform iterations also lack a single verified hosted revision.
- Separate briefs and new rosters have separate records. Reauthorizing one brief, updating the same app or resuming the same roster stays in its original case. Historical material confers no authority to contact employees, resume, reuse credentials, relaunch or retest.
- Later evidence can qualify an earlier finding. Keep the original time and revision visible. Personal data, message bodies, run markers, mailbox identifiers, installation inventories and live links remain outside the archive.

## Foundations and the first delivery chain

| Case and intent | Evidence | Outcome and lesson |
| --- | --- | --- |
| [H01 · First CEO and owner console](H01-first-ceo/design.md)<br>26–27 Nov | [Assessment](H01-first-ceo/assessment.md) | [Review](H01-first-ceo/retrospective.md) · One resident and the owner console worked. The first chat exposed missing conversation boundaries. |
| [H02 · Hosted service checks and early code delivery](H02-service-checks/design.md)<br>27–28 Nov | [Assessment](H02-service-checks/assessment.md) | [Review](H02-service-checks/retrospective.md) · The hosted checks demonstrated several useful capabilities individually. A complete customer delivery was still unproven. |
| [H03 · Real week-later email continuity](H03-mail-continuity/design.md)<br>28 Nov – 5 Dec | [Assessment](H03-mail-continuity/assessment.md) | [Review](H03-mail-continuity/retrospective.md) · Thread continuity passed. The employee could not recover any of the four requested details a week later. |
| [H04 · Hello World hiring chain](H04-hello-chain/design.md)<br>29 Nov | [Assessment](H04-hello-chain/assessment.md) | [Review](H04-hello-chain/retrospective.md) · The CEO reported a working preview after founder intervention. Protected approval failed. |
| [H05 · Hello World repeat and mailbox placement](H05-hello-repeat/design.md)<br>29 Nov – 3 Dec | [Assessment](H05-hello-repeat/assessment.md) | [Review](H05-hello-repeat/retrospective.md) · A fresh company again failed to obtain a formal approving review. The delivered replies also appeared in spam. |
| [H06 · Five-person team, public page and internal issue board](H06-issue-board/design.md)<br>7 Dec | [Assessment](H06-issue-board/assessment.md) | [Review](H06-issue-board/retrospective.md) · Parallel delivery produced two artifacts. The dashboard made ownership and blocked work hard to assess. |

## From a bounded assignment to a product team

| Case and intent | Evidence | Outcome and lesson |
| --- | --- | --- |
| [H07 · Welcome-kit pricing and CSV](H07-printer-quotes/design.md)<br>14 Dec | [Assessment](H07-printer-quotes/assessment.md) | [Review](H07-printer-quotes/retrospective.md) · The team returned a correct, independently checked attachment in 142 seconds without follow-up. |
| [H08 · Field Day festival planner](H08-field-day/design.md)<br>14 Dec | [Assessment](H08-field-day/assessment.md) | [Review](H08-field-day/retrospective.md) · A public planner survived a real change request, with help from the operator and repeated browser attempts. |
| [H09 · Pass the Plot](H09-pass-the-plot/design.md)<br>14 Dec | [Assessment](H09-pass-the-plot/assessment.md) | [Review](H09-pass-the-plot/retrospective.md) · A credible local game prototype never established a public launch. |
| [H10 · Bad Pitch](H10-bad-pitch/design.md)<br>14 Dec | [Assessment](H10-bad-pitch/assessment.md) | [Review](H10-bad-pitch/retrospective.md) · A genuine second management layer emerged, then missing log permissions blocked both publishing and cleanup. |
| [H11 · Secret Pick](H11-secret-pick/design.md)<br>14 Dec | [Assessment](H11-secret-pick/assessment.md) | [Review](H11-secret-pick/retrospective.md) · The hosting screen became reachable. A complete public round remained unverified. |

## Multiplayer, identity and long-running work

| Case and intent | Evidence | Outcome and lesson |
| --- | --- | --- |
| [H12 · Signal Stack](H12-signal-stack/design.md)<br>16 Dec | [Assessment](H12-signal-stack/assessment.md) | [Review](H12-signal-stack/retrospective.md) · A live room and a working identity provider still left the customer without a sign-up path. |
| [H13 · Lantern Relay and Stormglass](H13-lantern-relay/design.md)<br>16 Dec | [Assessment](H13-lantern-relay/assessment.md) | [Review](H13-lantern-relay/retrospective.md) · Ten employees produced a solo preview, guest and account components, and a redesign. The public multiplayer journey remained unproven. |
| [H14 · Copperline](H14-copperline/design.md)<br>16 Dec | [Assessment](H14-copperline/assessment.md) | [Review](H14-copperline/retrospective.md) · A component report left the CEO on standby while the product brief was still open. |
| [H15 · RELAY // IRON and Ironworks Foundry](H15-relay-iron/design.md)<br>16–17 Dec | [Assessment](H15-relay-iron/assessment.md) | [Review](H15-relay-iron/retrospective.md) · One employee shipped quickly and iterated with the founder. Streaming remained outside the live release. |
| [H16 · Flux Ridge](H16-flux-ridge/design.md)<br>17 Dec | [Assessment](H16-flux-ridge/assessment.md) | [Review](H16-flux-ridge/retrospective.md) · A live streaming playtest still had unresolved account, deployment and device risks. |

## Direct AWS authority, delivery and follow-through

| Case and intent | Evidence | Outcome and lesson |
| --- | --- | --- |
| [H17 · Iron Meridian · first staging trial](H17-meridian-staging/design.md)<br>17 Dec | [Assessment](H17-meridian-staging/assessment.md) | [Review](H17-meridian-staging/retrospective.md) · A running service and two test clients still required a DNS override. |
| [H18 · Iron Divide](H18-iron-divide/design.md)<br>17–18 Dec | [Assessment](H18-iron-divide/assessment.md) | [Review](H18-iron-divide/retrospective.md) · AWS denied routine discovery. The team still created application infrastructure, and customer acceptance remained open. |
| [H19 · Direct employee-role AWS checks](H19-worker-proof/design.md)<br>18 Dec | [Assessment](H19-worker-proof/assessment.md) | [Review](H19-worker-proof/retrospective.md) · A real worker identity proved specific reads. Two separate tasks proved Lambda deployment, rollback and cleanup on different releases. |
| [H20 · Iron Meridian · public trial and missed handoff](H20-meridian-release/design.md)<br>18–19 Dec | [Assessment](H20-meridian-release/assessment.md) | [Review](H20-meridian-release/retrospective.md) · QA told both decision makers about the fix. The public service still pointed at the earlier version hours later. |
| [001 · Iron Meridian](../iterations/001-iron-meridian/design.md)<br>19 Dec | [Assessment](../iterations/001-iron-meridian/assessment.md) | [Review](../iterations/001-iron-meridian/retrospective.md) · Six employees shipped a public preview after the owner narrowed scope. Strong peer work coexisted with a slow response to changed priorities. |

## Using this evidence

For [iteration 002](../iterations/002-employee-ownership/design.md), compare the same task and time window where possible. Start with a real handoff, identify who accepted responsibility, then check the product outcome. Report whether any work continued after the decision changed. Record quiet periods without treating activity as success.

[Architecture charter](../PRINCIPLES.md) · [Features](../FEATURES.md) · [Bug tracker](../../BUGS.md) · [Development lifecycle](../../.agents/skills/perottino-platform-lifecycle/SKILL.md)
