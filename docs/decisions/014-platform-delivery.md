# 014 · Reproducible platform delivery and operational boundaries
Reconstructed 2026-12-28 · [Decision history](README.md)

## Current decision

**One platform branch, one cumulative [PR](https://github.com/The-CarL/perottino-co-platform/pull/1) to main.** Keep the platform, tests, local entry points and infrastructure definitions together. [Employee products](010-workspaces-and-review.md) have their own repository and PRs. The development partner runs the checks and reviews platform changes. The owner can authorize deploying a specific branch revision before merge. Neither a local pass nor a branch push establishes what AWS runs.

Keep the platform small enough to explain by responsibility. The portal and owner API serve the operator. The broker authenticates company operations against the current identity and task. The factory handles the roster and resident lifecycle. Mail integrations connect to SES. A dedicated review identity supports GitHub. The [employee](004-resident-compute.md) runs the work and chooses the product stack.

## How it changed

- **26–28 Nov.** The [initial foundation](https://github.com/The-CarL/perottino-co-platform/commit/540c00e40aba8a068c917f6e0e0995bc01b1859a), [local and hosted storage adapters](https://github.com/The-CarL/perottino-co-platform/commit/45490719aa0fd124bd124fe91ffde57f4dad77e3) and [resident pilot](../iterations/001-platform-resident-fargate/assessment.md) made local reproduction possible. The hosted installation uses DynamoDB and S3. The local setup includes SQLite. [Service checks](../iterations/003-service-checks/assessment.md) provided a separate source of hosted evidence.
- **3–8 Dec.** Removing central product workers in [008](../iterations/008-platform-employee-workspaces/assessment.md) clarified what the platform owns. The [naming change](https://github.com/The-CarL/perottino-co-platform/commit/895a82d16a4c3167b084ab51c50b6e9f9e6636c2) made environment and purpose visible on AWS resources. Apply the [naming standard](../../ENGINEERING.md#infrastructure-naming-standard) when adding infrastructure.
- **14–19 Dec.** [Rollback and packaging](../iterations/016-platform-deployment-and-dns/assessment.md), [identity readiness](../iterations/018-platform-identity-readiness/assessment.md), [worker checks](../iterations/030-worker-proof/assessment.md) and [a clean rollout](../iterations/032-platform-notes-and-handoffs/assessment.md) showed how image, identity, permissions and actual runtime state can differ.
- **21–28 Dec.** The [project lifecycle](001-platform-lifecycle.md) made local review and versioned evidence repeatable without adding CI infrastructure. [034](../iterations/034-employee-ownership/design.md) separates deployed behavior from later branch changes.

## Verification and open questions

Use the [pinned local toolchain](../../README.md#run-locally) and [release procedure](../../ENGINEERING.md#hosted-delivery-and-acceptance). Check the diff, intended account, protected inventory, installed revision and service health. Keep credentials and private deployment records outside Git. The current account and region are installation settings. Preserve [portability](../../infra/PORTABILITY.md). A scoped operator exception expires with its authorized purpose and never expands [employee authority](008-employee-infrastructure.md).

[Native mobile publishing](../FEATURES.md#feature-3) remains a product delivery goal. The existing [Android engineering guidance](../../AGENTS.md#platform-engineering) covers build and signing considerations. It provides no evidence of publication through either store.
