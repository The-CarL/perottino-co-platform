# Comparing the trials

[Assessment archive](README.md) · [Owner feedback](owner-feedback.md) · [Current baseline](../iterations/001-iron-meridian/retrospective.md)

## The same product name covered three different companies

| Iron Meridian | What reached users | What we could verify | Decision still open at that checkpoint |
| --- | --- | --- | --- |
| [17 December](../iterations/030-meridian-staging/assessment.md) | The team exercised a staged service with an address override. | Product `f9d8f64` and a running service. The platform changed during the trial. | Could an ordinary visitor use the public address? |
| [18 December](../iterations/033-meridian-release/assessment.md) | The CEO reported a public release. The owner then requested a WebSocket update. | QA contacted operations and the CEO. At 23:05 the public route still pointed to `62f042d`. Only QA pointed to `4aba79a`. | Operations had conditional authority. Did it recognize that the final QA condition was met and decide to promote or hold? |
| [19 December](../iterations/001-iron-meridian/assessment.md) | A fresh founder thread received a public preview in 90m 20s. | The public build matched `18345de`. The CEO later reported granting administrator access. | How did two physical devices perform together? Could the owner exercise live controls? |

[Iron Divide](../iterations/031-iron-divide/assessment.md) was a separate trial between the first two. Sharing a hostname makes it especially important to bind every observation to its own company, release, product revision and time.

## Where delegation worked and where it stalled

| Handoff | What the recipient did | Where the evidence ends |
| --- | --- | --- |
| [H07 · CEO → analyst → CEO](../iterations/013-printer-quotes/assessment.md) | The analyst published the CSV 37 seconds after assignment. The CEO fetched it 31 seconds after the analyst's completion message. The founder received it 14 seconds later. | The delivered bytes matched the shared file and all 701 prices checked out. The exercise ended with the answer. It tells us little about sustained ownership. |
| [H08 · Design → two colleagues](../iterations/014-field-day/assessment.md) | The designer shared files when cloning failed. Two colleagues retrieved matching content. The designer then took on live testing when the developer's browser failed to start. | The updated planner retained a saved itinerary. The operator had helped with staffing, and the change test needed manual retries. |
| [H09](../iterations/016-pass-the-plot/retrospective.md) → [H10](../iterations/017-bad-pitch/retrospective.md) · CEO → product leadership | In the first company the CEO performed technical reviews. In the next company the product lead hired a designer. | Decision-making moved down a level. Both trials ended without a verified public game, for different reasons. |
| [H12 · Product and engineering leads → specialists](../iterations/021-signal-stack/assessment.md) | Three levels of staff formed in 3m 29s. The team exercised a live room and later described a separate local account candidate. | The public lobby lacked sign-up. When challenged, the CEO gave a later milestone without establishing who would validate the customer journey. |
| [H13 · Technical leadership](../iterations/023-lantern-relay/retrospective.md) | A CTO joined after technical questions reached the owner. The original product and engineering leads continued reporting directly to the CEO. | Hiring an executive left those reporting lines intact. The [reorganization checks](../iterations/024-platform-workspaces-and-reorg/assessment.md) came later. |
| [H14](../iterations/025-copperline/assessment.md) → [H15](../iterations/027-relay-iron/assessment.md) · CEO → helpers | Both companies used one permanent employee. The first returned a component report and went idle. After a [continuity change](../iterations/026-platform-unfinished-assignments/assessment.md), the second delivered a playable link and handled revisions. | The programs, prompts and operator interventions differed. This comparison cannot attribute the outcome solely to the runtime change. |

Across these cases, the strongest evidence of a completed handoff was usually an action by the recipient that someone else could check, such as retrieving exact bytes, publishing a revision or using the result. H20 shows why recording only the sender's last message can overstate progress.

## Delivery clocks

| Case | Start → end | Elapsed | Interpretation |
| --- | --- | ---: | --- |
| [H03](../iterations/007-mail-continuity/assessment.md) | Week-later question sent → answer received | 1m 16s | Fast thread response. The requested facts were missing. |
| [H07](../iterations/013-printer-quotes/assessment.md) | Founder send → answer in inbox | 2m 22s | All 701 prices checked. No manual correction. |
| [H08](../iterations/014-field-day/assessment.md) | Original send → first inbox delivery | 33m 56s | Assisted delivery with a public planner. |
| [H08 update](../iterations/014-field-day/assessment.md) | Follow-up send → updated inbox delivery | 26m 37s | Same product. Seven checks eventually passed with retries. |
| [H12](../iterations/021-signal-stack/assessment.md) | Trusted receipt → first recorded public 200 | 25m 26s | A room was reachable. Sign-up was missing. |
| [H15](../iterations/027-relay-iron/assessment.md) | Trusted receipt → outbound handoff | 27m | Founder played and asked for major changes. |
| [001](../iterations/001-iron-meridian/assessment.md) | Authorized send → owner inbox | 90m 20s | The same preview took 90m 13s from trusted receipt and 98m 56s from the first ordinary receipt. The founder narrowed scope. Administrator work followed. |

For start conditions and platform changes between these results, see the [iteration timeline](../iterations/README.md). The calculations use whole-second timestamps. The endpoints differ. An HTTP response, an outbound event, an inbox delivery and a verified customer outcome answer different questions.

## What the meters recorded

These are provisional USD inference observations. Each row describes a particular window. The figures already include helpers where metered. Overlapping snapshots count some of the same calls. Adding them together would overstate usage. The records do not support a reconciled per-trial bill. Earlier tracking covered different paths and models.

| Case | Observed USD | Coverage or limiting condition |
| --- | ---: | --- |
| [H08 · Field Day](../iterations/014-field-day/retrospective.md) | 8.58 | Reconstructed with contemporary rates, 192 of 193 calls through 04:35. |
| [H09 · Pass the Plot](../iterations/016-pass-the-plot/retrospective.md) | 6.83 | 131 of 133 calls through the release review. |
| [H10 · Bad Pitch](../iterations/017-bad-pitch/retrospective.md) | 13.88 | 366 of 376 at the 15:13 snapshot. |
| [H11 · Secret Pick](../iterations/019-secret-pick/retrospective.md) | 13.98 | 297 of 301 at 22:42. |
| [H12 · Signal Stack](../iterations/021-signal-stack/retrospective.md) | 10.28 | Four missing usage records. Predates the later helper accounting. |
| [H13 · Lantern Relay](../iterations/023-lantern-relay/retrospective.md) | 90.20 | Includes $16.74 in measured helper work. Seven missing and 72 partial records. |
| [H14 · Copperline](../iterations/025-copperline/retrospective.md) | Unknown | Only $0.59 of helper use recorded. No price for the direct failure. |
| [H15 · RELAY // IRON](../iterations/027-relay-iron/retrospective.md) | 11.53 | Cumulative to 23:34 before final handoff. Includes the earlier $4.89 observation. |
| [H16 · Flux Ridge](../iterations/029-flux-ridge/retrospective.md) | 77.25 | Through 14:44, before the later authentication changes. |
| [H17 · First Meridian](../iterations/030-meridian-staging/retrospective.md) | 37.01 | Through 19:04, with a platform change, 13 missing and 15 partial direct calls. |
| [H20 · Second Meridian](../iterations/033-meridian-release/retrospective.md) | 49.59 | Through 19:43, several hours before the final route check. |
| [001 · Third Meridian](../iterations/001-iron-meridian/retrospective.md) | 77.72 | Through 04:36:59 including post-preview work and $2.03 of measured helper usage. |

Omitted cases have no comparable estimate. A staffing ceiling, a project deployment allowance and the owner's monthly assessment allowance each serve different purposes. None measures consumption. The data do not establish that any model, team size or degree of delegation caused a cost improvement.

## What changed in the last handoff

1. **A fast peer response.** In 001, QA flagged possible progress loss at 01:29:23. The gameplay and identity leads agreed on a shared interface by 01:30:15. The identity lead reported an integrated local pass by 01:40:22. The original deliveries reached dedicated turns much later.
2. **A stale request.** At 01:50:17 the CEO requested an assessment of player visibility. The founder later narrowed scope. The CEO relayed wrap-up at 02:44:14 and sent a direct stop at 02:48:36. The earlier request received a dedicated turn at 03:03:03. Eighteen seconds later the client lead described implementing a marker. The team later reported it on a separate branch.
3. **A slow stand-down.** After a further stop relay at 03:05:57 the client lead acknowledged at 03:53:13. The records show repeated inbox checks, without their contents. No finding establishes intentional disregard. [BUG-008](../../BUGS.md#bug-008--work-continues-while-a-managers-stop-messages-wait-behind-earlier-conversations) preserves the distinction.

In the same trial, leads sent **112 DMs to peers and 78 to the CEO**. Every pair exchanged messages. The CEO also performed substantial implementation work. Five employees launched nine helpers, seven during their initial turns. Two leads communicated while helper sessions were open. Open sessions alone cannot establish execution overlap, preemption or cost savings.

The useful comparison for [the proposed next iteration](../iterations/002-employee-ownership/design.md) is whether someone notices a material change, acts on it and closes the loop while delegated work is underway. Keep delivery quality and unnecessary activity visible together.
