# 001 · Iron Meridian · Retrospective

Status: reconstructed

The team shipped a public preview with founder intervention. Specialists resolved defects directly. The organization took much longer to change course once work was underway. See the [assessment timeline](assessment.md) and [success criteria](design.md). The [comparison with earlier trials](../../history/performance.md) distinguishes the three companies that used the Iron Meridian name.

## Scorecard

| Measure | Baseline |
| --- | --- |
| Staffing | Six employees including the CEO. Five hires in 76 seconds. |
| Delivery | 90m 20s from authorized send and 90m 13s from company receipt to the preview handoff. Counting from the first ordinary receipt gives 98m 56s. |
| Autonomy | Five inbound owner follow-ups on the trusted thread after the brief covered status, expedited preview, wrap-up, stop with admin exception and interruption approval. The subsequent workforce suspension was a separate owner decision. |
| Execution | 14,019 recorded events. 376 turns triggered by 357 chat deliveries, eight emails and eleven timers. |
| Collaboration | 297 chat posts including 112 peer DMs, 127 CEO–lead DMs, 56 group posts and two DMs to the owner |
| Delegation | Nine successful helper launches across five employees. Seven launches were in initial work turns. |
| Reliability | 53 of 428 direct model attempts failed. Of 1,616 tool attempts, 1,434 succeeded, 181 failed and one had unknown status. Communications or receipts accounted for 165 failures. Of 357 chat deliveries, 355 finished and two deferred. |
| Queue | Peak 213 waiting deliveries. Median 44 minutes 50 seconds from queue entry to first matching recipient turn. 149 still waiting at preview handoff. |
| Inference | $77.72 provisional estimate including $2.03 of measured helper usage once. Ten direct calls lacked usage and 14 had partial coverage. Only seven helper turns were metered. |

The last usage snapshot at 04:36:59 UTC recorded $75.69 of direct inference plus $2.03 for helpers. The total includes follow-up activity beyond first delivery. The estimate increased by $23.63 after the 02:43:35 snapshot, with $13.02 attributed to the client lead. That interval includes launch work, delayed reporting and the authorized admin change. Avoidable cost remains unknown. Tagged AWS charges could not be reconciled for this window. The estimate excludes hosting and does not represent the AWS bill.

## Findings

- **Peers exercised judgment.** Every pair of leads exchanged DMs. Gameplay and identity agreed on an interface within 52 seconds of QA flagging progress loss. Identity reported integrated verification within eleven minutes.
- **Leadership remained concentrated.** The CEO coordinated integration, ran benchmarks and fixed a mobile layout defect. The client lead launched four helpers, platform two, gameplay, identity and the CEO one each. Gameplay and identity continued communicating while helper sessions were open. Session timestamps cannot establish simultaneous useful execution or whether the parent accepted each result.
- **QA challenged the design.** At 01:25:07 QA questioned the extra click required to join. The client lead defended deliberate entry to avoid idle players. At 01:30:56 the CEO reaffirmed automatic entry. The client lead reported the change 90 seconds later. QA also found an early player death in 35 of 48 simulated starts. A follow-up passed all 48 simulations on a separate branch, outside the preview.
- **Handoffs and processing diverged.** Employees could preview messages during other work. The logout correction passed its integrated check before the original reports received dedicated turns. Queue time alone cannot measure understanding.
- **Changing direction was difficult.** The first email acknowledgment arrived 9 minutes 20 seconds after the wrap-up request. The CEO's 01:50:17 request to assess visibility reached its dedicated turn at 03:03:03, after group and individual wrap-up instructions. Eighteen seconds later the client lead announced work on a marker. The CEO superseded it at 03:04:09. The client lead reported pushing the change on a separate branch at 03:08:49.
- **Stopping and suspending were distinct events.** After the 03:05:57 stop relay, four leads began processing within ten seconds. The client lead had 33 older deliveries waiting and acknowledged stopping 47 minutes 16 seconds later. The records cannot show when the employee understood the request. Idle workers remained available for the later authorized admin change until the owner requested suspension.

## Follow-up

The [bug tracker](../../../BUGS.md) records founder routing and recognition (BUG-001–002), staged authentication and gameplay (BUG-003–006), delayed owner acknowledgment ([BUG-007](../../../BUGS.md#bug-007--ceo-acts-on-urgent-owner-email-without-promptly-acknowledging-it)) and delayed processing of the stop instruction ([BUG-008](../../../BUGS.md#bug-008--work-continues-while-a-managers-stop-messages-wait-behind-earlier-conversations)). All remained open at review.

[Features 9 and 11](../../FEATURES.md) concern sustained ownership and observability. The [next proposal](../002-employee-ownership/design.md) asks how to measure responsiveness during delegated work. Cost and staffing comparisons should separate setup, first delivery and follow-up, with independent customer verification recorded for each deployed build.
