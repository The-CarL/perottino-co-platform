# 008 · Employee authority over AWS infrastructure
Reconstructed 2026-12-28 · [Decision history](README.md)

## Current decision

**Accepted on 18 December 2026 and clarified on 28 December.** Each employee runs the AWS CLI, SDKs and infrastructure as code directly from their dedicated Fargate task using the employee task role. Employees share that role. The company API handles company operations. The owner wants employees free to discover, build, publish, operate, roll back and retire their own applications in the existing shared account.

The owner expects a new application to use AWS without waiting for the platform to enumerate each API. Default to all applicable actions on verifiably owned workloads, with explicit exceptions for trust, sensitive references and protected resources. A blanket administrator grant in the shared account would expose unrelated untagged resources. Use stored tags for broad access and independent proof of the reserved namespace for creation. Check both paths when evaluating a new service.

The [four policy families](../../infra/EMPLOYEE-AWS-ACCESS.md#employee-policy-families) combine broad discovery and service wildcards such as `ecs:*` on employee workloads with explicit protections for existing resources, [DNS](009-product-delivery.md) and the platform. Ownership tags cannot override a protected target. Some discovery calls require resource `*` and expose regional metadata. Resource names, ARN inventories, service-specific conditions and attachment restrictions matter where tags alone cannot enforce ownership. Keep account administration, unrelated workloads, workforce infrastructure and credentials protected.

## How it changed

- **27 November–7 December.** The [initial implementation](https://github.com/The-CarL/perottino-co-platform/commit/9cc65231d8e1db4126f290a350ff2b313e4060df) provided a static application pipeline and a scoped queue provisioner. During [008](../iterations/008-platform-employee-workspaces/assessment.md), [builds and deployments moved into employee workspaces](https://github.com/The-CarL/perottino-co-platform/commit/e9b1b8a3d2124d25778bf368ea3e6aecee0a523e). Local control of a build still left gaps in an employee’s authority to deploy it.
- **14–17 December.** [Bad Pitch](../iterations/015-bad-pitch/assessment.md) hit log group creation and rollback failures. [RELAY // IRON](../iterations/025-relay-iron/assessment.md) left the streaming cutover unfinished. [Flux Ridge](../iterations/027-flux-ridge/assessment.md) and [Iron Divide](../iterations/029-iron-divide/assessment.md) exposed basic discovery failures. Earlier tests actually expected denials for CloudFormation stack listing and ECS revision inspection. The role allowed child-zone listing but its boundary blocked it.
- **18 December.** [030](../iterations/030-worker-proof/assessment.md) recorded a [worker-only boundary](../../infra/WORKER-BOUNDARY.md) that preserved the shared boundary and factory roles. The team [removed API delegation](https://github.com/The-CarL/perottino-co-platform/commit/462c23768104c2a635db00d1d33ebb537135a1a4) for project provisioning and [separated broad grants from protections](https://github.com/The-CarL/perottino-co-platform/commit/a57780abf185f5b1994bc9be3f5dc345c374d682). The owner rejected solving each new denial with a privileged helper.

- **28 December.** [Iteration 034](../iterations/034-employee-ownership/design.md#worker-access-review) found that the old role still depended on named service grants. The [worker policy](../../infra/EMPLOYEE-AWS-ACCESS.md#ownership-default) now includes cross-service authority on tagged workloads and creation grants derived from AWS resource formats. This is a source change. Release evidence belongs in the iteration record.

## Verification and open questions

[030](../iterations/030-worker-proof/assessment.md) verified five discovery calls and two public Lambda URL lifecycles, including failed updates, rollback, protected-table denial and cleanup. On [27 December](../iterations/034-employee-ownership/design.md#27-december-release), simulation returned 132 passes and 27 incomplete checks, including Lambda event-source mapping tags and ECS revision retirement. Operator success cannot establish employee authority.

For [Features 11 and 12](../FEATURES.md), trace the actual caller, denied operation and effective boundary, review the [whole lifecycle](../../infra/PROJECT-LIFECYCLE.md#what-still-needs-live-evidence) and [prove permitted and protected paths](../../infra/EMPLOYEE-PROOF.md) on the same candidate. If a service cannot isolate existing resources, document that gap and revisit a dedicated account with the owner. Migration remains deferred.
