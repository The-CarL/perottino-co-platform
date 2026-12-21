# 030 · H17 · Iron Meridian · first staging trial · Retrospective

Status: reconstructed

**A running service and two test clients still required a DNS override.**

## Scorecard

| Dimension | Evidence and limits |
| --- | --- |
| Product and delivery | The team reported no-click shared play, WebSockets and reconnect in a staged browser path. Normal public access and customer recovery were unverified. |
| Autonomy | The founder resent the brief through a trusted route. The platform changed during observation, so the outcome cannot be attributed to a single revision. |
| Organization | The CEO had five direct reports. Realtime engineering, technical art and client design were separate functions. One lead combined identity, progress and live operations. QA was independent. |
| Collaboration | The team separated loss of an established WebSocket from a browser offline simulation that failed to interrupt it. Only the former established reconnect behavior. |
| Reliability | Worker diagnostics included an ECS task-definition listing denial. The service could run despite gaps in discovery. Software frame timings remained poor. |
| Economics | $37.01 provisional at both 19:00 and 19:04 UTC, including $2.84 for nine metered helper turns. Of 106 direct calls, 13 lacked usage and 15 were partial. |

## Findings

A DNS override bypasses the exact step a new visitor depends on. The first successful render on a known origin cannot establish that an ordinary customer can open the game.

## Follow-up

For comparison use [the 18 December trial](../033-meridian-release/assessment.md) and [the 19 December baseline](../001-iron-meridian/assessment.md). Track the product revision separately from the platform revision.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
