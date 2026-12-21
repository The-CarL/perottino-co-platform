# 001 · Iron Meridian · Retrospective

Status: reconstructed

The team shipped a public preview with founder intervention. Specialists resolved defects directly. The organization took much longer to change course once work was underway. See the [assessment timeline](assessment.md) and [success criteria](design.md). The [comparison with earlier trials](../../history/performance.md) distinguishes the three companies that used the Iron Meridian name.

## Scorecard

| Measure | Baseline |
| --- | --- |
| Staffing | Six employees including the CEO. Five hires in 76 seconds. |
| Delivery | 90 minutes 20 seconds from authenticated brief to preview link in the owner's inbox |
| Execution | 14,019 recorded events. 376 turns triggered by 357 chat deliveries, eight emails and eleven timers. |
| Collaboration | 297 chat posts including 112 peer DMs, 127 CEO–lead DMs, 56 group posts and two DMs to the owner |
| Delegation | Nine successful helper launches across five employees. Seven launches were in initial work turns. |
| Reliability | 53 of 428 direct model attempts failed. Of 181 failed tool results, 165 involved communications or receipts. Retries can still deliver a result. |
| Queue | Peak 213 waiting deliveries. Median 44 minutes 50 seconds from queue entry to first matching recipient turn. 149 still waiting at preview handoff. |
| Inference | $77.72 provisional estimate including $2.03 of measured helper usage once. Ten direct calls lacked usage and 14 had partial coverage. Only seven helper turns were metered. |

The inference estimate covers the run through the last usage snapshot at 04:36:59 UTC. Hosting costs and billed AWS charges are separate. The estimate increased by $23.63 after the 02:43:35 snapshot. That interval includes launch work, delayed reporting and the authorized admin change. Avoidable cost remains unknown.

## Findings

- **Peers exercised judgment.** Every pair of leads exchanged DMs. Gameplay and identity agreed on an interface within 52 seconds of QA flagging progress loss. Identity reported integrated verification within eleven minutes.
- **Leadership remained concentrated.** The CEO coordinated integration, ran benchmarks and fixed a mobile layout defect. One level of reporting offers little evidence about scaling management.
- **Handoffs and processing diverged.** Employees could preview messages during other work. The logout correction passed its integrated check before the original reports received dedicated turns. Queue time alone cannot measure understanding.
- **Changing direction was difficult.** The first email acknowledgment arrived 9 minutes 20 seconds after the wrap-up request. After the later stop relay, four leads began processing within ten seconds. The client lead continued on a separate branch and acknowledged stopping 47 minutes 16 seconds later.

## Follow-up

The [bug tracker](../../../BUGS.md) records delayed owner acknowledgment under [BUG-007](../../../BUGS.md#bug-007--ceo-acts-on-urgent-owner-email-without-promptly-acknowledging-it) and delayed processing of the stop instruction under [BUG-008](../../../BUGS.md#bug-008--work-continues-while-a-managers-stop-messages-wait-behind-earlier-conversations). Both were open at review. For later comparisons, distinguish initial delivery from follow-up work, and record owner interventions and actual customer outcomes alongside cost and message volume.
