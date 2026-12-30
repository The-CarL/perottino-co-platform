# 030 · H19 · Direct employee-role AWS checks · Assessment

Status: reconstructed

## Run record

Record type: Supporting check

Platform release: 9bc89cc0f45f1baac50e2f1235477c1ebb665362

The release field identifies the first public application trial. Discovery preceded it and the second trial used a newer release.

18 December 2026, UTC. The archive records three standalone worker trials. Discovery ran with runtime [cf0ea2b](https://github.com/The-CarL/perottino-co-platform/commit/cf0ea2b17b68d02683f8e65d6cfac98d7ada1773) and the additive IAM migration from [0106034](https://github.com/The-CarL/perottino-co-platform/commit/0106034f2705fb24e687b41b675f6bf219ed566f). The first application ran on [9bc89cc](https://github.com/The-CarL/perottino-co-platform/commit/9bc89cc0f45f1baac50e2f1235477c1ebb665362). The repeat ran on [a57780a](https://github.com/The-CarL/perottino-co-platform/commit/a57780abf185f5b1994bc9be3f5dc345c374d682), after the infrastructure delegation path had been removed and worker permissions reorganized.

## Timeline

| UTC | Exercise | Verified outcome |
| --- | --- | --- |
| 02:35 | Direct discovery | The five expected reads passed. The operator matched the task, image and employee role session and verified exit code zero. The six original task identities were intact. DNS was read only. |
| 03:56 | Read-only follow-up | The operator checked that the installed permanent employee policies covered the discovery permissions on the new release. The verification recorded zero changes. It supplies policy evidence rather than another live worker trial. |
| 09:43–09:49 | First public application | The employee-role task completed creation, update, deliberate update failure, rollback, protection check and retirement in 6m 11s. The operator checked all six workload resource deletions and removed the empty protected fixture. |
| 15:47–15:53 | Repeat on revised worker policies | A separate employee-role task repeated the lifecycle in 6m 19s. Three HTTPS responses returned 200 with matching database and log receipts. The task exited zero. At 15:55 the operator recorded the company suspended, zero remaining fixture resources and no active tasks. |

## Delivery evidence

**Discovery.** Earlier policies omitted regional stack listing and task-definition inspection. The worker policy permitted listing records in the delegated child zone, but its effective boundary denied the call. The migration added a standalone identity policy for six regional reads and gave only the worker role a dedicated boundary. The original shared boundary, role trust, inline policy and ten prior managed policies were compared with the pre-change inventory. The task then read the expected stack, worker revision, known CNAME and both service-linked roles. [Discovery migration](../../../infra/EMPLOYEE-AWS-ACCESS.md#live-discovery-migration)

**Public application.** Each worker created a function, public URL, two invocation permissions, log group and table. The first response served version one. The same URL served version two after the update. A deliberately invalid code hash made publication fail, CloudFormation rolled the stack back, and the URL served version two again. For all three requests on each release, the worker matched a request ID to a consistent database read and a CloudWatch log event. In both trials, the worker received an access denial on a separate protected table. The operator verified its identity, empty contents and cleanup independently. [Application procedure and first live result](../../../infra/EMPLOYEE-AWS-ACCESS.md#live-public-application-check)

**Limits.** Both application records passed the specific delivery check. Neither satisfied the broader release promotion check. A separate IAM comparison on the later release recorded 132 matches, 27 incomplete checks and zero mismatches. Account-wide isolation, arbitrary ECS placement or revision retirement, DNS writes and Lambda event-source mapping creation still required separate evidence. [Verification scope](../../../infra/EMPLOYEE-PROOF.md)

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
