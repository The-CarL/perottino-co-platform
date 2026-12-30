# Platform development state

Iteration: 035-employee-spending

Phase: deploy

Updated: 2026-12-30T14:42Z

Next: Keep the company suspended. Confirm an eligible test method and agree on a synthetic purchase assessment before commissioning employees. The calculator assessment and the $30 warning belong to 034 and remain on hold.

## Active work

[035 · Employee spending](iterations/035-employee-spending/design.md) uses normal hiring and company correspondence for [feature 5](FEATURES.md#feature-5). [b32cce2](https://github.com/The-CarL/perottino-co-platform/commit/b32cce25dca327f05f45b9725b0177290505f240) provisions the retained shared checkout method. The [rebuild procedure](../infra/PORTABILITY.md#prepare-credentials-and-the-hosted-assembly) provisions editable templates for the writer and shared checkout and preserves owner versions. The owner can [supply a method in AWS](../infra/PAYMENT-METHODS.md#owner-setup) and refresh its status. No autonomous purchase or live charge has been tested.

[034 · Employee ownership and delegation](iterations/034-employee-ownership/design.md) combines helper guidance, trusted sender enrollment, more responsive inboxes, linked Activity evidence and the optional shared board. The [assessment](iterations/034-employee-ownership/assessment.md) remains planned. Reset, commissioning and sending are separate actions.

[Architecture charter](PRINCIPLES.md) · [Decision history](decisions/README.md) · [Tracker coverage](decisions/README.md#tracker-coverage) · [Features](FEATURES.md) · [Bugs](../BUGS.md)

## Last verified checkpoint

| Item | Last recorded evidence |
| --- | --- |
| Platform source | Cumulative [feature/reproducible-ceo](https://github.com/The-CarL/perottino-co-platform/pull/1). Use Git to verify the current head independently of the deployed revision. |
| Employee access | [b32cce2](https://github.com/The-CarL/perottino-co-platform/commit/b32cce25dca327f05f45b9725b0177290505f240) preserves the [single wildcard grant](iterations/034-employee-ownership/design.md#single-worker-grant), dedicated boundary, ten managed deny-only policies and one deny-only inline policy. All 13 checkout simulations matched. Wider regressions returned 146 passes, 12 incomplete results and the existing [BUG-018](../BUGS.md#bug-018--first-tag-on-a-lambda-event-source-mapping-is-denied) mismatch. |
| Branch update | [edfd635](https://github.com/The-CarL/perottino-co-platform/commit/edfd6353a5fbebb99932062364ddf8e495863e26) records the [custom CLI principle](decisions/003-employee-cli.md) and marks generated board and reorganization notices. Verified locally. |
| Current platform | [f2344e3](https://github.com/The-CarL/perottino-co-platform/commit/f2344e3a1d2c65cebb7ddadb57accf3efd5a20f0) deployed to us-east-1 on 30 December 2026. The [receipt rollout](iterations/035-employee-spending/design.md#receipt-image-rollout) verified the worker and all five hosted function images. The full IAM release report is blocked by [BUG-021](../BUGS.md#bug-021--iam-release-check-rejects-an-image-update). The separate mail stack remains on the [27 December release](https://github.com/The-CarL/perottino-co-platform/commit/386abe9159bfc86693cf7f4b13eb4ed9ddfc32c1). |
| Last assessment release | `71a93c03568a093b02889f6a7a3b90a452bdc42f` in us-east-1 on 19 December 2026 |
| Company | On 30 December the owner API confirmed company guidance revision 4 with the [receipt handoff](decisions/012-costs-and-credentials.md#30-december-2026--receipt-ownership). The company remained suspended with zero employees and zero running or pending employee tasks. The receipt instructions and handbook are also in the deployed worker image. |
| Previous product | The Iron Meridian service and its game infrastructure were taken down on 28 December. See the [cleanup record](iterations/034-employee-ownership/assessment.md#timeline) for the ECS deletion status. |
| Last assessment | [033 · Iron Meridian](iterations/033-iron-meridian/assessment.md) · [Retrospective and scorecard](iterations/033-iron-meridian/retrospective.md) |

Historical observations can become stale. Verify the actual target before an operation. Hosted checks for 034 include the 27 December runtime, the 28 December worker IAM rollback and correction, and the 29 December single-grant rollout. No new CEO, thread, project or watch has been commissioned.

## Earlier trials

[Iteration history](iterations/README.md) · [Assessment archive](history/README.md) · [Owner feedback](history/owner-feedback.md) · [Performance comparisons](history/performance.md)

The history covers 17 identifiable delivery attempts, four supporting cases and 12 platform iterations. Iterations 001–033 follow their historical start dates. The last assessed baseline is 033. 034 retains its planned calculator trial. 035 covers spending guidance. The next new iteration or repeat trial will be 036.

## Continue

Use the [shared E2E rubric](../.agents/skills/perottino-platform-lifecycle/references/performance.md) for the next company delivery attempt. Define the product tests before sending the brief and review company performance separately.

Use the [project skill](../.agents/skills/perottino-platform-lifecycle/SKILL.md). Keep this page short. Preserve dates on historical facts when updating the page. Record changes to decisions and results in their linked files.
