# Platform development state

Iteration: 034-employee-ownership

Phase: prepare

Updated: 2026-12-28T23:28Z

Next: Keep the company empty and suspended. The [corrected worker role](iterations/034-employee-ownership/design.md#bug-017-correction) is deployed. Keep [end-to-end AWS verification](FEATURES.md#feature-12) open. The automated notice update awaits a separate runtime rollout. When the owner resumes the calculator trial, recheck the release and stores, then commission one CEO, send the launch brief once and bind the $30 warning to the new run.

## Active work

[034 · Employee ownership and delegation](iterations/034-employee-ownership/design.md) combines helper guidance, trusted sender enrollment, more responsive inboxes, linked Activity evidence and the optional shared board. The [assessment](iterations/034-employee-ownership/assessment.md) remains planned. Reset, commissioning and sending are separate actions.

[Architecture charter](PRINCIPLES.md) · [Decision history](decisions/README.md) · [Tracker coverage](decisions/README.md#tracker-coverage) · [Features](FEATURES.md) · [Bugs](../BUGS.md)

## Last verified checkpoint

| Item | Last recorded evidence |
| --- | --- |
| Platform source | Cumulative [feature/reproducible-ceo](https://github.com/The-CarL/perottino-co-platform/pull/1). Use Git to verify the current head independently of the deployed revision. |
| Employee access | [629c05f](https://github.com/The-CarL/perottino-co-platform/commit/629c05fc08d4617843d132c1c6a93a900a3d8bd3) deployed in us-east-1. The [worker-only correction](iterations/034-employee-ownership/design.md#bug-017-correction) passed all five paired namespace checks on the installed role. The independent simulation had 133 passes, 26 incomplete checks and zero mismatches. |
| Branch update | [edfd635](https://github.com/The-CarL/perottino-co-platform/commit/edfd6353a5fbebb99932062364ddf8e495863e26) records the [custom CLI principle](decisions/003-employee-cli.md) and marks generated board and reorganization notices. Verified locally. |
| Current platform | [386abe9](https://github.com/The-CarL/perottino-co-platform/commit/386abe9159bfc86693cf7f4b13eb4ed9ddfc32c1) in us-east-1. Verified platform and mail rollout on 27 December 2026. |
| Last assessment release | `71a93c03568a093b02889f6a7a3b90a452bdc42f` in us-east-1 on 19 December 2026 |
| Company | Empty and suspended on 28 December. No active or pending employee tasks. The dashboard authentication challenge, mail controls and retained settings were verified after reset. |
| Previous product | The Iron Meridian service and its game infrastructure were taken down on 28 December. See the [cleanup record](iterations/034-employee-ownership/assessment.md#timeline) for the ECS deletion status. |
| Last assessment | [033 · Iron Meridian](iterations/033-iron-meridian/assessment.md) · [Retrospective and scorecard](iterations/033-iron-meridian/retrospective.md) |

Historical observations can become stale. Verify the actual target before an operation. Hosted checks for 034 include the 27 December runtime and the 28 December worker IAM rollback and corrected rollout. No new CEO, thread, project or watch has been commissioned.

## Earlier trials

[Iteration history](iterations/README.md) · [Assessment archive](history/README.md) · [Owner feedback](history/owner-feedback.md) · [Performance comparisons](history/performance.md)

The history covers 17 identifiable delivery attempts, four supporting cases and 12 platform iterations. Iterations 001–033 follow their historical start dates. The last assessed baseline is 033. Continue preparation in 034. The next new iteration or repeat trial will be 035.

## Continue

Use the [shared E2E rubric](../.agents/skills/perottino-platform-lifecycle/references/performance.md) for the next company delivery attempt. Define the product tests before sending the brief and review company performance separately.

Use the [project skill](../.agents/skills/perottino-platform-lifecycle/SKILL.md). Keep this page short. Preserve dates on historical facts when updating the page. Record changes to decisions and results in their linked files.
