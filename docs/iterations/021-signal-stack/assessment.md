# 021 · H12 · Signal Stack · Assessment

Status: reconstructed

## Run record

Record type: Company delivery attempt

Platform release: 2115baa4d2c14da2de822af63b255a408b36c4c8

16 Dec 2026 · [Platform source](https://github.com/The-CarL/perottino-co-platform/commit/2115baa4d2c14da2de822af63b255a408b36c4c8)

Projects [PR #23](https://github.com/The-CarL/perottino-co-projects/pull/23) and [PR #24](https://github.com/The-CarL/perottino-co-projects/pull/24), public probes at 06:43 and 07:37, the founder follow-up, usage and stop snapshots. Both PRs closed unmerged.

## Timeline

| UTC | Recorded event |
| --- | --- |
| 06:17:52 | Trusted founder request arrived. |
| 06:21:21 | Six residents visible. The CEO delegated to product and engineering. Product hired design and independent usability, and engineering hired independent QA. |
| 06:41:28 | DNS resolved. The first HTTP response in the probe series was 403. |
| 06:43:18 | First recorded public 200 responses from the page and health endpoint at 6a4d696. |
| 07:31–07:37 | Both checks still served the original room build. The lobby lacked sign-up. |
| 07:39:07–07:40:20 | A second trusted founder message asked why. The CEO replied 73 seconds later describing a later milestone. |
| 07:55–07:58 | The team described a separate local candidate. The last active snapshot showed five employees idle and the engineering lead busy. |
| 08:02:10 | The suspension check confirmed zero running and pending tasks. |

## Delivery evidence

The room build first returned 200 after 25m 26s. That left a further 55m 49s before the founder asked about the missing account flow. The team reported a three-session reconnect check.

The standalone identity provider returned HTTP 200 and rendered both login and sign-up forms. The application probes on the public build found no sign-up entry point. These checks leave open whether a real host could register, return to the game and save a round.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
