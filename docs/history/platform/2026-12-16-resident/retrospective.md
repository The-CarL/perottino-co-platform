# 16 December 2026 · Resident sessions and helper accounting · Retrospective

Status: reconstructed

## Scorecard

| Dimension | Finding |
| --- | --- |
| Product and delivery | Three reviewed revisions reached the hosted installation while employees stayed offline. No founder brief or product handoff belonged to this iteration. |
| Autonomy | An employee could preview its inbox during work. A long command could still delay action beyond the polling interval. |
| Organization | Helpers shared the employee’s workspace and authority. They added execution capacity without adding employees or independent reviewers. |
| Collaboration | Two helpers ran concurrently in a controlled SDK test. It did not measure how quickly a parent would redirect ongoing work in response to an urgent message. |
| Reliability | Local restoration and duplicate-receipt tests passed. The implementation reviews were self-reviews. Independent GitHub approval remained unverified. |
| Economics | The empty hosted report verified the reporting interface. Actual usage, model pricing and bill reconciliation needed separate evidence. |

## Findings

The [accounting contract](https://github.com/The-CarL/perottino-co-platform/blob/9d33fbf81fa77c88ad80b8509ee1324c4cf266ef/infra/TELEMETRY.md#employee-model-usage) distinguishes an employee’s SDK decision attempt from a helper turn. One helper can take several turns. The worker reads counters locally and sends selected usage metadata to the platform. Counting a separate helper metric again on top of the employee total would inflate the estimate.

[Lantern Relay](../../H13-lantern-relay/retrospective.md) subsequently exercised this release. Its report counted 823 employee decision attempts and 89 helper turns. Direct usage contributed an estimated $73.46 and helpers $16.74, totaling $90.20. Seven calls lacked usage and 72 were partial. That demonstrated live attribution with gaps. The earlier Signal Stack estimate lacked the same helper coverage, so the difference cannot establish the cost of raising the step limit.

## Follow-up

The next team still lacked a verified shared public game. Capacity, responsiveness, ownership and customer delivery require separate measures. [Copperline](../../H14-copperline/assessment.md) later exposed the risk of an unfinished assignment going dormant despite a frequent pulse.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../../../iterations/README.md)
