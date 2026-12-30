# 021 · H13 · Lantern Relay and Stormglass · Assessment

Status: reconstructed

## Run record

Record type: Company delivery attempt

Platform release: 9d33fbf81fa77c88ad80b8509ee1324c4cf266ef

16 Dec 2026 · [Platform source](https://github.com/The-CarL/perottino-co-platform/commit/9d33fbf81fa77c88ad80b8509ee1324c4cf266ef)

Projects [PR #25](https://github.com/The-CarL/perottino-co-projects/pull/25), [PR #26](https://github.com/The-CarL/perottino-co-projects/pull/26), [PR #27](https://github.com/The-CarL/perottino-co-projects/pull/27) and [PR #28](https://github.com/The-CarL/perottino-co-projects/pull/28), the founder thread, archived CTO review and usage. The team identified 1c4d391 as the public solo build.

## Timeline

| UTC | Recorded event |
| --- | --- |
| 10:41:33 | Trusted request received. |
| 10:42–10:55 | Staffing snapshots grew from three employees to nine. The CEO delegated to product and engineering. |
| 11:00–11:06 | The team announced the solo preview. The owner found no visible interaction between guest and signed-in sessions and challenged the visuals and controls. |
| 11:06 | QA reported a working public page but HTTP 404 on the shared game state and account endpoints. |
| 11:31–11:40 | Technical questions reached the owner, who asked for a CTO to handle them. The next staffing snapshot at 11:40:12 showed ten employees. |
| 11:44–11:45 | The team reported local tests for a revised guest backend and account candidate. The product scorecard still withheld launch acceptance. |
| 11:46 | The archived stop check showed zero employee tasks. |

## Delivery evidence

The CTO reported that both the public distribution and its origin served solo revision `1c4d391`. The account callback also returned 404. The team could not verify how the shared edge forwarded or logged account requests. An inspection denial alone did not establish that no deployment path was possible.

Product compared two design studies on desktop and emulated touch, selecting Stormglass over Tidewire for guest integration. A long stationary hold still needed work. QA reported 41 passing local transport checks on a revision without the shared client assets and 168 passing synthetic checks on account candidate `192d331`. Neither test reproduced a guest and signed-in player sharing the public arena.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
