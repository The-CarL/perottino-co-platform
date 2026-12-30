# 008 · Employee authority over AWS infrastructure
Reconstructed 2026-12-28 · [Decision history](README.md)

## Current decision

**Owner decision · 29 December 2026.** Each employee runs the AWS CLI, SDKs and infrastructure as code directly from their dedicated Fargate task. Employees share the employee task role. They choose their services and can discover, build, publish, operate, roll back and retire their own applications. The company API handles company operations. Keep infrastructure provisioning out of that API.

The owner specified the policy structure as well as the outcome. The following is the **only Allow statement** across the employee task role's managed and inline identity policies.

```json
{"Effect":"Allow","Action":"*","Resource":"*"}
```

The [dedicated worker permissions boundary](../../infra/WORKER-BOUNDARY.md) limits that grant. It must protect existing infrastructure and DNS, including parent zones, delegated authority and reserved records. Keep the platform, credentials, account administration and unrelated workloads protected. Employees may publish public services and manage their own records inside the delegated reservation. Keep trust, task execution, application service and factory roles separate. Never propagate the wildcard grant to them.

Supplement the boundary only with explicit denies when a necessary protection cannot fit or be expressed there. Record the protected target, reason and test for each group of supplemental denies. IAM limits a managed policy to 6,144 characters. That limit can justify splitting protections. It never justifies more grants. Keep the boundary broad by default and avoid moving a service allowlist into it.

When a new service fails, trace the actual principal, resource, action, dependent operations and effective restrictions. Correct an overly broad restriction while preserving the protected case. If IAM cannot distinguish safe from unsafe operations, flag the precise conflict. Never patch in an Allow, prescribe a product architecture or redirect an employee to a privileged caller.

## Release checks

1. **Count statements.** Check the generated role and read back the deployed task role, every attached policy's default version, all inline policies and the actual boundary document. Reject a second Allow, a narrowed or conditional grant, any supplemental grant or a missing or unexpected boundary. Check the ECS task's `taskRoleArn` separately from `executionRoleArn`. The trust policy and boundary have different purposes and are outside the identity policy count.
2. **Prove both outcomes.** Verify direct discovery and the lifecycle of new workloads without adding service grants. Compare owned and unrelated targets with identical ownership tags. Test missing or conflicting tags, tag adoption, indirect references and the protected inventory. A request tag alone cannot establish that an existing resource belongs to employees. Include the five [BUG-017 regression cases](../iterations/034-employee-ownership/design.md#bug-017-correction).
3. **Exercise DNS protection.** Pair an allowed change in the employee reservation with denied changes to parent and unrelated zones, reserved records, validation records and a mixed batch containing a protected name. Never mutate existing resources for a negative test.
4. **Preserve protection during changes.** Verify the boundary and necessary denies before the wildcard grant becomes effective. If reversing the change, remove the wildcard grant before withdrawing its protections. Keep the last proven configuration recoverable. Record simulation gaps separately from live [employee workload evidence](../../infra/EMPLOYEE-PROOF.md).

## How it changed

- **27 November–7 December.** The [initial implementation](https://github.com/The-CarL/perottino-co-platform/commit/9cc65231d8e1db4126f290a350ff2b313e4060df) provided a static application pipeline and a scoped queue provisioner. During [008](../iterations/008-platform-employee-workspaces/assessment.md), [builds and deployments moved into employee workspaces](https://github.com/The-CarL/perottino-co-platform/commit/e9b1b8a3d2124d25778bf368ea3e6aecee0a523e). Local control of a build still left gaps in an employee’s authority to deploy it.
- **14–17 December.** [Bad Pitch](../iterations/015-bad-pitch/assessment.md) hit log group creation and rollback failures. [RELAY // IRON](../iterations/025-relay-iron/assessment.md) left the streaming cutover unfinished. [Flux Ridge](../iterations/027-flux-ridge/assessment.md) and [Iron Divide](../iterations/029-iron-divide/assessment.md) exposed basic discovery failures. Earlier tests actually expected denials for CloudFormation stack listing and ECS revision inspection. The role allowed child-zone listing but its boundary blocked it.
- **18 December.** [030](../iterations/030-worker-proof/assessment.md) recorded a [worker-only boundary](../../infra/WORKER-BOUNDARY.md) that preserved the shared boundary and factory roles. The team [removed API delegation](https://github.com/The-CarL/perottino-co-platform/commit/462c23768104c2a635db00d1d33ebb537135a1a4) for project provisioning and [separated broad grants from protections](https://github.com/The-CarL/perottino-co-platform/commit/a57780abf185f5b1994bc9be3f5dc345c374d682). The owner rejected solving each new denial with a privileged helper.

- **28 December.** [Iteration 034](../iterations/034-employee-ownership/design.md#worker-access-review) added cross-service authority on tagged workloads and creation grants derived from AWS resource formats. The [first rollout](../iterations/034-employee-ownership/design.md#worker-iam-rollout) was rolled back when a general grant bypassed a reserved namespace. The [corrected rollout](../iterations/034-employee-ownership/design.md#bug-017-correction) fixed the overlap but retained 19 managed policies and two inline policies.
- **29 December.** The owner specified [one wildcard grant](../iterations/034-employee-ownership/design.md#single-worker-grant) to end recurring maintenance of positive permission lists. This supersedes the grant structure of the previous rollout. The ownership and resource protection requirements remain in force. See [current state](../STATE.md) for installed revisions.

## Verification and open questions

[030](../iterations/030-worker-proof/assessment.md) verified five discovery calls and two public Lambda URL lifecycles, including failed updates, rollback, protected-table denial and cleanup. On [27 December](../iterations/034-employee-ownership/design.md#27-december-release), simulation returned 132 passes and 27 incomplete checks, including Lambda event-source mapping tags and ECS revision retirement. Operator success cannot establish employee authority.

For [Features 11 and 12](../FEATURES.md), trace the actual caller, denied operation and effective boundary, review the [whole lifecycle](../../infra/PROJECT-LIFECYCLE.md#what-still-needs-live-evidence) and [prove permitted and protected paths](../../infra/EMPLOYEE-PROOF.md) on the same candidate. If a service cannot isolate existing resources, document that gap and revisit a dedicated account with the owner. Migration remains deferred.
