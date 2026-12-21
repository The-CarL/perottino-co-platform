# Comparing the trials

[Assessment archive](README.md) · [Owner feedback](owner-feedback.md) · [Current baseline](../iterations/001-iron-meridian/retrospective.md)

## The same product name covered three different companies

| Iron Meridian | What reached users | What we could verify | Decision still open at that checkpoint |
| --- | --- | --- | --- |
| [17 December](H17-meridian-staging/assessment.md) | The team exercised a staged service with an address override. | Product `f9d8f64` and a running service. The platform changed during the trial. | Could an ordinary visitor use the public address? |
| [18 December](H20-meridian-release/assessment.md) | The CEO reported a public release. The owner then requested a WebSocket update. | QA contacted operations and the CEO. At 23:05 the public route still pointed to `62f042d`. Only QA pointed to `4aba79a`. | Who accepted responsibility for promotion or a decision to hold? |
| [19 December](../iterations/001-iron-meridian/assessment.md) | A fresh founder thread received a public preview in 90m 20s. | The public build matched `18345de`. The CEO later reported granting administrator access. | How did two physical devices perform together? Could the owner exercise live controls? |

[Iron Divide](H18-iron-divide/assessment.md) was a separate trial between the first two. Sharing a hostname makes it especially important to bind every observation to its own company, release, product revision and time.

## Delivery clocks

| Case | Start → end | Elapsed | Interpretation |
| --- | --- | ---: | --- |
| [H03](H03-mail-continuity/assessment.md) | Week-later question sent → answer received | 1m 16s | Fast thread response. The requested facts were missing. |
| [H07](H07-printer-quotes/assessment.md) | Founder send → answer in inbox | 2m 22s | All 701 prices checked. No manual correction. |
| [H08](H08-field-day/assessment.md) | Original send → first inbox delivery | 33m 56s | Assisted delivery with a public planner. |
| [H08 update](H08-field-day/assessment.md) | Follow-up send → updated inbox delivery | 26m 37s | Same product. Seven checks eventually passed with retries. |
| [H12](H12-signal-stack/assessment.md) | Trusted receipt → first recorded public 200 | 25m 26s | A room was reachable. Sign-up was missing. |
| [H15](H15-relay-iron/assessment.md) | Trusted receipt → outbound handoff | 27m | Founder played and asked for major changes. |
| [001](../iterations/001-iron-meridian/assessment.md) | Authorized brief → owner inbox | 90m 20s | The founder narrowed scope. Excludes the initial ordinary email and later administrator work. |

The calculations use whole-second timestamps. The endpoints differ. An HTTP response, an outbound event, an inbox delivery and a verified customer outcome answer different questions.

## What the meters recorded

These are provisional USD inference observations. Each row describes a particular window. The figures already include helpers where metered. Overlapping snapshots count some of the same calls. Adding them together would overstate usage. The records do not support a reconciled per-trial bill. Earlier tracking covered different paths and models.

| Case | Observed USD | Coverage or limiting condition |
| --- | ---: | --- |
| [H08 · Field Day](H08-field-day/retrospective.md) | 8.58 | Reconstructed with contemporary rates, 192 of 193 calls through 04:35. |
| [H09 · Pass the Plot](H09-pass-the-plot/retrospective.md) | 6.83 | 131 of 133 calls through the release review. |
| [H10 · Bad Pitch](H10-bad-pitch/retrospective.md) | 13.88 | 366 of 376 at the 15:13 snapshot. |
| [H11 · Secret Pick](H11-secret-pick/retrospective.md) | 13.98 | 297 of 301 at 22:42. |
| [H12 · Signal Stack](H12-signal-stack/retrospective.md) | 10.28 | Four missing usage records. Predates the later helper accounting. |
| [H13 · Lantern Relay](H13-lantern-relay/retrospective.md) | 90.20 | Includes $16.74 in measured helper work. Seven missing and 72 partial records. |
| [H14 · Copperline](H14-copperline/retrospective.md) | Unknown | Only $0.59 of helper use recorded. No price for the direct failure. |
| [H15 · RELAY // IRON](H15-relay-iron/retrospective.md) | 11.53 | Cumulative to 23:34 before final handoff. Includes the earlier $4.89 observation. |
| [H16 · Flux Ridge](H16-flux-ridge/retrospective.md) | 77.25 | Through 14:44, before the later authentication changes. |
| [H17 · First Meridian](H17-meridian-staging/retrospective.md) | 37.01 | Through 19:04, with a platform change, 13 missing and 15 partial direct calls. |
| [H20 · Second Meridian](H20-meridian-release/retrospective.md) | 49.59 | Through 19:43, several hours before the final route check. |
| [001 · Third Meridian](../iterations/001-iron-meridian/retrospective.md) | 77.72 | Through 04:36:59 including post-preview work and $2.03 of measured helper usage. |

Omitted cases have no comparable estimate. A staffing ceiling, a project deployment allowance and the owner's monthly assessment allowance each serve different purposes. None measures consumption. The data do not establish that any model, team size or degree of delegation caused a cost improvement.

## What changed in the last handoff

1. **A fast peer response.** In 001, QA flagged possible progress loss at 01:29:23. The gameplay and identity leads agreed on a shared interface by 01:30:15. The identity lead reported an integrated local pass by 01:40:22. The original deliveries reached dedicated turns much later.
2. **A stale request.** At 01:50:17 the CEO requested an assessment of player visibility. The founder later narrowed scope. The CEO relayed wrap-up at 02:44:14 and sent a direct stop at 02:48:36. The earlier request received a dedicated turn at 03:03:03. Eighteen seconds later the client lead described implementing a marker. The team later reported it on a separate branch.
3. **A slow stand-down.** After a further stop relay at 03:05:57 the client lead acknowledged at 03:53:13. The records show repeated inbox checks, without their contents. No finding establishes intentional disregard. [BUG-008](../../BUGS.md#bug-008--work-continues-while-a-managers-stop-messages-wait-behind-earlier-conversations) preserves the distinction.

In the same trial, leads sent **112 DMs to peers and 78 to the CEO**. Every pair exchanged messages. The CEO also performed substantial implementation work. Five employees launched nine helpers, seven during their initial turns. Two leads communicated while helper sessions were open. Open sessions alone cannot establish execution overlap, preemption or cost savings.

The useful comparison for [the proposed next iteration](../iterations/002-employee-ownership/design.md) is whether someone notices a material change, acts on it and closes the loop while delegated work is underway. Keep delivery quality and unnecessary activity visible together.
