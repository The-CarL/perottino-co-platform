# H19 · Direct employee-role AWS checks · Assessment

Status: reconstructed

## Run record

Platform release: 9bc89cc0f45f1baac50e2f1235477c1ebb665362

18 Dec 2026 · operator checks · [Platform source](https://github.com/The-CarL/perottino-co-platform/commit/9bc89cc0f45f1baac50e2f1235477c1ebb665362)

The [discovery record](../../../infra/EMPLOYEE-AWS-ACCESS.md#live-discovery-migration) binds runtime [cf0ea2b](https://github.com/The-CarL/perottino-co-platform/commit/cf0ea2b17b68d02683f8e65d6cfac98d7ada1773) to the [0106034](https://github.com/The-CarL/perottino-co-platform/commit/0106034f2705fb24e687b41b675f6bf219ed566f) IAM migration. The [lifecycle record](../../../infra/EMPLOYEE-AWS-ACCESS.md#live-public-application-check) identifies [9bc89cc](https://github.com/The-CarL/perottino-co-platform/commit/9bc89cc0f45f1baac50e2f1235477c1ebb665362).

## Timeline

| UTC | Recorded event |
| --- | --- |
| Discovery | One disposable task verified the discovery stack, worker revision, delegated CNAME and two service-linked roles. The employee-only boundary left the shared account boundary intact. |
| Delivery | A worker published and updated a public Lambda URL. An intentionally bad update triggered rollback. |
| Cleanup | Three successful responses matched data and log receipts. A protected-table write was denied. The operator confirmed cleanup. |

## Delivery evidence

The five reads and the disposable public application checks passed in their stated scopes. The second task ran 6m 11s.

The protected table remained empty. The trial did not establish arbitrary ECS placement, all DNS mutations, complete teardown authority or every service family.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [History](../README.md)
