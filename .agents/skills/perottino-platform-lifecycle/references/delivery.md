# Build and deploy

## Build

- Confirm the agreed design or scoped change, current checkout and provider identity. Keep the cumulative platform branch and PR separate from employee products. Preserve unrelated work. Check [reproducibility](../../../../ENGINEERING.md#reproducing-a-change) and [architecture](../../../../docs/PRINCIPLES.md).
- Test the actual behavior, failure paths and recovery. Follow [Decision 008](../../../../docs/decisions/008-employee-infrastructure.md#release-checks) for AWS changes. Count grants across the worker's attached and inline identity policies. Require one unconditional wildcard Allow, the dedicated boundary and only necessary supplemental denies. Check allowed lifecycle operations and protected targets under the actual caller. A passing privileged operator check establishes only operator access.
- Use the repo’s [local setup](../../../../README.md#run-locally). Run the relevant focused checks and the full `npm run check` for platform release candidates. For a skill or documentation change, run the [local record checker](../scripts/check.mjs), its [tests](../scripts/check.test.mjs) and link checks. Use the pinned Node version from `.nvmrc` and run both scripts directly with `node`. No deployment is necessary for documentation.
- Review the diff for scope, secrets and regressions. Record checks, omissions, findings and source revision in the design's delivery section. Commit the implementation before referencing that SHA in a later record. Record defects under the standing bug rule. A failed prerequisite stays visible.

## Deploy

Follow the [release contract](../../../../ENGINEERING.md#hosted-delivery-and-acceptance) and [portability guide](../../../../infra/PORTABILITY.md). Verify authorized target, release commit, generated changes, current company gate and rollback plan. Assess local-only worker data, service interruption and in-flight assessments. Retire only a superseded run's watch. Resolve material scope changes before applying them.

Reconcile uncertain outcomes before retrying. Read back the actual platform revision, task and image bindings, operator health and affected behavior. Capture private provider receipts and summarize verification, limits and rollback outcome in the delivery record. Update the last verified platform SHA and timestamp only from evidence. A docs commit may legitimately lead that SHA.

A release preserves company data. It never triggers a reset, CEO commission, founder email, worker resumption or live trial. An operator-authorized isolated resilience test is separate from observing an autonomous company.
