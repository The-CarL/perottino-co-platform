# 015 · H10 · Bad Pitch · Retrospective

Status: reconstructed

**A genuine second management layer emerged, then missing log permissions blocked both publishing and cleanup.**

## Scorecard

| Dimension | Evidence and limits |
| --- | --- |
| Product and delivery | Local lobby checks passed. Public browser tests never began and the public game remained unverified. |
| Autonomy | The owner clarified the deployment allowance. Permissions prevented the team from completing the release and cleanup independently. |
| Organization | Five employees covered leadership, product, design, engineering and independent QA. The product lead hired the designer, demonstrating a second level of hiring. |
| Collaboration | The team surfaced the failure and requested cleanup assistance. The mailbox snapshot included updates labeled as spam. |
| Reliability | The deployment failed on `logs:CreateLogGroup` and cleanup failed on `logs:DeleteLogGroup`. Removal initially failed as well. Later cleanup does not demonstrate employee authority. |
| Economics | $13.88 estimated inference with 366 of 376 calls covered at 15:13. The infrastructure allowance was a separate measure. |

## Findings

Adding a designer and product leadership improved ownership. A single missing service dependency still stopped the team. Deployment evidence has to include failure recovery and retirement.

## Follow-up

[Feature 12](../../FEATURES.md) tracks employee permissions. The later [worker checks](../030-worker-proof/assessment.md) tested a limited delivery path with its own scope.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
