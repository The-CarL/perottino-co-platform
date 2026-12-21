# H17 · Iron Meridian · first staging trial · Retrospective

Status: reconstructed

**A running service and two test clients still required a DNS override.**

## Scorecard

| Dimension | Evidence and limits |
| --- | --- |
| Product and delivery | The team reported no-click shared play, WebSockets and reconnect in a staged browser path. Normal public access and customer recovery were unverified. |
| Autonomy | The founder resent the brief through a trusted route. The platform changed during observation, so the outcome cannot be attributed to a single revision. |
| Organization | Six employees participated. |
| Collaboration | The team reported desktop and emulated-touch evidence. The owner was still encountering authorization and infrastructure friction. |
| Reliability | Worker diagnostics included an ECS task-definition listing denial. The service could run despite gaps in discovery. Software frame timings remained poor. |
| Economics | $37.01 provisional through 19:04 UTC including measured helpers. Of 106 direct calls, 13 lacked usage and 15 were partial. |

## Findings

A DNS override bypasses the exact step a new visitor depends on. The first successful render on a known origin cannot establish that an ordinary customer can open the game.

## Follow-up

For comparison use [the 18 December trial](../H20-meridian-release/assessment.md) and [the 19 December baseline](../../iterations/001-iron-meridian/assessment.md). Track the product revision separately from the platform revision.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [History](../README.md)
