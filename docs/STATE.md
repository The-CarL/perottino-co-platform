# Platform development state

Iteration: 035-employee-spending

Phase: build

Updated: 2026-12-29T13:14Z

Next: Verify the retained employee payment method in 035 and review rollout scope. Keep the company suspended. The calculator assessment and the $30 warning belong to 034 and remain on hold.

## Active work

[035 · Employee spending](iterations/035-employee-spending/design.md) uses normal hiring and company correspondence for [feature 5](FEATURES.md#feature-5). [bf86826](https://github.com/The-CarL/perottino-co-platform/commit/bf86826d14439c8d24d7f7d9bbe80cbbf434132f) passed local checks. No hosted rollout, autonomous buying trial or live payment.

[034 · Employee ownership and delegation](iterations/034-employee-ownership/design.md) combines helper guidance, trusted sender enrollment, more responsive inboxes, linked Activity evidence and the optional shared board. The [assessment](iterations/034-employee-ownership/assessment.md) remains planned. Reset, commissioning and sending are separate actions.

[Architecture charter](PRINCIPLES.md) · [Decision history](decisions/README.md) · [Tracker coverage](decisions/README.md#tracker-coverage) · [Features](FEATURES.md) · [Bugs](../BUGS.md)

## Last verified checkpoint

| Item | Last recorded evidence |
| --- | --- |
| Platform source | Cumulative [feature/reproducible-ceo](https://github.com/The-CarL/perottino-co-platform/pull/1). Use Git to verify the current head independently of the deployed revision. |
| Employee access | [852f11f](https://github.com/The-CarL/perottino-co-platform/commit/852f11ff4a8b772ed74cbd3c57470aae9ce2f181) deployed in us-east-1. [One wildcard Allow](iterations/034-employee-ownership/design.md#single-worker-grant) with the dedicated boundary, ten managed deny-only policies and one deny-only inline policy. See [BUG-018](../BUGS.md#bug-018--first-tag-on-a-lambda-event-source-mapping-is-denied). AWS regression simulations returned 146 passes, 12 incomplete results and 1 mismatch. |
| Branch update | [edfd635](https://github.com/The-CarL/perottino-co-platform/commit/edfd6353a5fbebb99932062364ddf8e495863e26) records the [custom CLI principle](decisions/003-employee-cli.md) and marks generated board and reorganization notices. Verified locally. |
| Current platform | [386abe9](https://github.com/The-CarL/perottino-co-platform/commit/386abe9159bfc86693cf7f4b13eb4ed9ddfc32c1) in us-east-1. Verified platform and mail rollout on 27 December 2026. |
| Last assessment release | `71a93c03568a093b02889f6a7a3b90a452bdc42f` in us-east-1 on 19 December 2026 |
| Company | Empty and suspended on 28 December. No active or pending employee tasks. The dashboard authentication challenge, mail controls and retained settings were verified after reset. |
| Previous product | The Iron Meridian service and its game infrastructure were taken down on 28 December. See the [cleanup record](iterations/034-employee-ownership/assessment.md#timeline) for the ECS deletion status. |
| Last assessment | [033 · Iron Meridian](iterations/033-iron-meridian/assessment.md) · [Retrospective and scorecard](iterations/033-iron-meridian/retrospective.md) |

Historical observations can become stale. Verify the actual target before an operation. Hosted checks for 034 include the 27 December runtime, the 28 December worker IAM rollback and correction, and the 29 December single-grant rollout. No new CEO, thread, project or watch has been commissioned.

## Earlier trials

[Iteration history](iterations/README.md) · [Assessment archive](history/README.md) · [Owner feedback](history/owner-feedback.md) · [Performance comparisons](history/performance.md)

The history covers 17 identifiable delivery attempts, four supporting cases and 12 platform iterations. Iterations 001–033 follow their historical start dates. The last assessed baseline is 033. 034 retains its planned calculator trial. 035 covers spending guidance. The next new iteration or repeat trial will be 036.

## Continue

Use the [shared E2E rubric](../.agents/skills/perottino-platform-lifecycle/references/performance.md) for the next company delivery attempt. Define the product tests before sending the brief and review company performance separately.

Use the [project skill](../.agents/skills/perottino-platform-lifecycle/SKILL.md). Keep this page short. Preserve dates on historical facts when updating the page. Record changes to decisions and results in their linked files.
