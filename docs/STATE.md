# Platform development state

Iteration: 034-employee-ownership

Phase: prepare

Updated: 2026-12-28T22:48Z

Next: Keep the company empty and suspended. The [worker rollout](iterations/034-employee-ownership/design.md#worker-iam-rollout) was rolled back after [BUG-017](../BUGS.md#bug-017--worker-ownership-fallback-bypasses-a-reserved-name). Hold another release of this IAM candidate until the owner authorizes the correction and the regression passes. The automated notice update also awaits rollout. When the owner resumes the calculator trial, recheck the release and stores, then commission one CEO, send the launch brief once and bind the $30 warning to the new run.

## Active work

[034 · Employee ownership and delegation](iterations/034-employee-ownership/design.md) combines helper guidance, trusted sender enrollment, more responsive inboxes, linked Activity evidence and the optional shared board. The [assessment](iterations/034-employee-ownership/assessment.md) remains planned. Reset, commissioning and sending are separate actions.

[Architecture charter](PRINCIPLES.md) · [Decision history](decisions/README.md) · [Tracker coverage](decisions/README.md#tracker-coverage) · [Features](FEATURES.md) · [Bugs](../BUGS.md)

## Last verified checkpoint

| Item | Last recorded evidence |
| --- | --- |
| Platform source | Cumulative [feature/reproducible-ceo](https://github.com/The-CarL/perottino-co-platform/pull/1). Use Git to verify the current head independently of the deployed revision. |
| Employee access | [d0a6753](https://github.com/The-CarL/perottino-co-platform/commit/d0a6753dcc5b9714651c03a2e796c696cc463cfd) adds ownership-based permissions across services. The [28 December rollout and rollback](iterations/034-employee-ownership/design.md#worker-iam-rollout) restored the 15 previous policies and the original dedicated worker boundary. The candidate remains on the branch. |
| Branch update | [edfd635](https://github.com/The-CarL/perottino-co-platform/commit/edfd6353a5fbebb99932062364ddf8e495863e26) records the [custom CLI principle](decisions/003-employee-cli.md) and marks generated board and reorganization notices. Verified locally. |
| Current platform | [386abe9](https://github.com/The-CarL/perottino-co-platform/commit/386abe9159bfc86693cf7f4b13eb4ed9ddfc32c1) in us-east-1. Verified platform and mail rollout on 27 December 2026. |
| Last assessment release | `71a93c03568a093b02889f6a7a3b90a452bdc42f` in us-east-1 on 19 December 2026 |
| Company | Empty and suspended on 28 December. No active or pending employee tasks. The dashboard authentication challenge, mail controls and retained settings were verified after reset. |
| Previous product | The Iron Meridian service and its game infrastructure were taken down on 28 December. See the [cleanup record](iterations/034-employee-ownership/assessment.md#timeline) for the ECS deletion status. |
| Last assessment | [033 · Iron Meridian](iterations/033-iron-meridian/assessment.md) · [Retrospective and scorecard](iterations/033-iron-meridian/retrospective.md) |

Historical observations can become stale. Verify the actual target before an operation. Hosted checks for 034 include the 27 December runtime and the worker-only IAM rollback on 28 December. No new CEO, thread, project or watch has been commissioned.

## Earlier trials

[Iteration history](iterations/README.md) · [Assessment archive](history/README.md) · [Owner feedback](history/owner-feedback.md) · [Performance comparisons](history/performance.md)

The history covers 17 identifiable delivery attempts, four supporting cases and 12 platform iterations. Iterations 001–033 follow their historical start dates. The last assessed baseline is 033. Continue preparation in 034. The next new iteration or repeat trial will be 035.

## Continue

Use the [shared E2E rubric](../.agents/skills/perottino-platform-lifecycle/references/performance.md) for the next company delivery attempt. Define the product tests before sending the brief and review company performance separately.

Use the [project skill](../.agents/skills/perottino-platform-lifecycle/SKILL.md). Keep this page short. Preserve dates on historical facts when updating the page. Record changes to decisions and results in their linked files.
