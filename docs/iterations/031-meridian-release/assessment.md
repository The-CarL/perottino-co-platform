# 031 · H20 · Iron Meridian · public trial and missed handoff · Assessment

Status: reconstructed

## Run record

Record type: Company delivery attempt

Platform release: a57780abf185f5b1994bc9be3f5dc345c374d682

18–19 Dec 2026 · second Meridian trial · [Platform source](https://github.com/The-CarL/perottino-co-platform/commit/a57780abf185f5b1994bc9be3f5dc345c374d682)

Projects [PR #31](https://github.com/The-CarL/perottino-co-projects/pull/31), founder mail, the archived employee timeline, direct-message delivery metadata and the later product service and routing readback.

## Timeline

| UTC | Recorded event |
| --- | --- |
| 18 Dec 16:54–16:55 | The founder sent the brief at 16:54:48. Trusted receipt was confirmed by 16:55:37. |
| 17:08 | The original product service was created. |
| 17:14–18:11 | The CEO disclosed a publication privacy concern. An owner status request preceded the 18:11 public handoff. |
| 18:47 | The owner requested deployment of the WebSocket follow-up. |
| 18:52–18:56 | The CEO requested independent browser evidence before replacing the original service revision. A separate QA load balancer and service were created. |
| 18:59:18–18:59:21 | The CEO authorized one update from revision 5 to 6 once operations and independent QA passed the browser checks. Operations reported passing its own smoke check three seconds later. |
| 19:01:47–19:01:48 | QA sent staging evidence to both the CEO and release operations. Both deliveries were classified as informational. |
| 19:43 | All six workers reported idle with available chat and mail. The last recorded employee delivery completed at 19:03:31, over 40 minutes before this observation. |
| 23:03–23:05 | The public service mapped to 62f042d. The temporary QA service mapped to 4aba79a. |
| 19 Dec 00:20 | The workforce was suspended with zero tasks. [PR #31](https://github.com/The-CarL/perottino-co-projects/pull/31) subsequently showed closed without merge. |

## Delivery evidence

The CEO’s readiness record listed GPT-6.2 Sol with high reasoning. The team compared a public build and an isolated candidate for a specific browser delay. QA reported these 95th-percentile measurements late in its 68-second profiles.

| Browser observation | Desktop | Emulated phone |
| --- | ---: | ---: |
| WebSocket message arrival to application, public `62f042d` | 18.40 s | 20.40 s |
| Same interval, staging `4aba79a` | 1.9 ms | 7.6 ms |
| Time between draws, staging | 394 ms | 300 ms |

This comparison measures client buffering. It leaves rendering cadence, network delay and physical device latency unresolved. QA reported movement, firing and reconnect in staging. It expected operations to perform the switch before it checked ordinary DNS.

The later ECS readback matched revision 5 to `62f042d` and revision 6 to `4aba79a`. Both services had one task. The latter service and target group carried temporary QA tags. Public CNAME resolution still selected the original load balancer.

The routing snapshot does not rule out an earlier promotion followed by rollback. The informational classification does not establish intent or a single cause.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
