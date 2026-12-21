# 015 · H10 · Bad Pitch · Assessment

Status: reconstructed

## Run record

Record type: Company delivery attempt

Platform release: 1eacc9f5cf3837b3112bdf5374e5a4f64061844a

14 Dec 2026 · [Platform source](https://github.com/The-CarL/perottino-co-platform/commit/1eacc9f5cf3837b3112bdf5374e5a4f64061844a)

Projects [PR #20](https://github.com/The-CarL/perottino-co-projects/pull/20), the founder thread, the failed stack events and final release inventory. This case involved a test lobby.

## Timeline

| UTC | Recorded event |
| --- | --- |
| 14:13:06 | Trusted request arrived. |
| 14:18–14:52 | The CEO sought clarification about the limited deployment. The owner confirmed coverage. |
| 14:54:49 | The stack was created. Its events recorded a failed log group and failed roster creation, followed by a failed rollback. |
| 14:57 | The team reported that deployment failed before publication. |
| 15:13 | The later inventory showed no surviving project stacks. |
| 15:31 | The separate reset verified five retired employees, four branches removed, no running or pending employees, restored mail and an unchanged main branch. |

## Delivery evidence

Local lobby checks passed. Public browser tests never began and the public game remained unverified.

The deployment failed on `logs:CreateLogGroup`. The subsequent `logs:DeleteLogGroup` denial blocked both rollback and an explicit deletion attempt. Only a separate operator cleanup cleared the failed stack. This left employee-led recovery unproven.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
