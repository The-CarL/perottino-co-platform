# H20 · Iron Meridian · public trial and missed handoff · Retrospective

Status: reconstructed

**QA told both decision makers about the fix. The public service still pointed at the earlier version hours later.**

## Scorecard

| Dimension | Evidence and limits |
| --- | --- |
| Product and delivery | The team reported live shared play in desktop and touch-emulated contexts, account persistence and recovery after a server replacement. The later routing check verified the original and QA builds were separate. |
| Autonomy | The owner requested a release after the initial launch. The workers appeared idle with that request still outstanding. |
| Organization | Six residents included separate QA and release functions. |
| Collaboration | QA did contact both operations and the CEO. Its scope was to test the candidate. No durable acknowledgment of production ownership was established. |
| Reliability | The routing snapshot does not rule out an earlier promotion followed by rollback. The informational classification does not establish intent or a single cause. |
| Economics | $49.59 provisional including measured helpers through 19:43 UTC. Of 119 direct calls, five lacked usage and seven were partial. Later activity was outside this estimate. |

## Findings

The handoff crossed from a person who could verify the change to people who could release it. Message delivery was visible. Acceptance of responsibility and closure were much harder to establish.

## Follow-up

See [BUG-014](../../../BUGS.md#bug-014--verified-staging-handoff-leaves-public-release-unresolved) and [BUG-015](../../../BUGS.md#bug-015--private-owner-contact-detail-appeared-in-project-source). The later [71a93c0](https://github.com/The-CarL/perottino-co-platform/commit/71a93c03568a093b02889f6a7a3b90a452bdc42f) revision introduced employee notes and direct-message changes. [Iteration 001](../../iterations/001-iron-meridian/retrospective.md) shows a different failure involving stale work.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [History](../README.md)
