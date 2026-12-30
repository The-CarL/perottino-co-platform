# 012 · Reporting costs, approving purchases and sharing credentials
Reconstructed 2026-12-28 · [Decision history](README.md)

## Current decision

**Report costs and let the owner set spending authority.** Inference runs without an employee wallet debit or balance check. A planning allowance or warning gives the owner information. It creates no AWS budget, buying power or automatic pause. Only the owner decides when to suspend.

Keep three questions separate.

1. **What did the models use?** Count employee and helper usage once. Apply the exact model’s rates in effect on the usage date, including cache categories. Show missing calls, partial counts and unknown prices alongside provisional totals.
2. **What has AWS reported?** [Cost Explorer](../../infra/COST-REPORTS.md) reports delayed charges in the tagged scope. Check gaps and overlapping Bedrock coverage before combining figures. Only explicitly authorized employees can query these reports.
3. **Who may spend or obtain a secret?** Under owner terms, the appointed CFO reviews purchases in direct correspondence. The owner can handle [enrollment](../../infra/PAYMENT-METHODS.md#owner-enrollment) separately. The platform has no charge operation. A title or access to cost reports confers no purchasing authority.

## How it changed

- **27–29 Nov.** [An early budget experiment](../iterations/004-platform-staffing-and-budget/assessment.md) reserved funds for maximum model attempts. [The replacement](https://github.com/The-CarL/perottino-co-platform/commit/cadecc6f450e9f0ee1ab04dff03e34217d977766) separated accounting from payment requests. The [early monthly worksheet](../../infra/ASSESSMENT-BUDGET.md) documents assumptions for that pilot.
- **16–19 Dec.** [Helper metering](../iterations/020-platform-turns-and-helper-usage/assessment.md) addressed invisible parallel work. [Lantern Relay](../iterations/021-lantern-relay/assessment.md) recorded $90.20 provisionally, including $16.74 of helper use. Missing usage limited confidence. [Model selection](../iterations/026-platform-model-catalog-and-pricing/assessment.md) then exposed missing rates. [Iron Meridian](../iterations/033-iron-meridian/assessment.md) demonstrated the need to track work continuing after a stop request.
- **December assessment instructions.** The owner increased a monthly allowance from $100 to $500 and later reserved suspension decisions. The [034 preparation record](../iterations/034-employee-ownership/assessment.md) calls for a warning when estimated inference, employee runtime and public IP costs for the calculator trial together exceed $30. These figures have different scopes. Never carry an old threshold into a new assignment by default.

## 28 December 2026 · Owner-supplied integration credentials

The owner clarified [feature 14](../FEATURES.md#feature-14). The employee prepares the empty project secret before asking for help. The owner creates any provider-side credential, saves the values and replies. The employee remains responsible for resuming and verifying the work. The [handoff](../../infra/WORKSPACE.md#when-the-owner-needs-to-supply-a-credential) uses the existing employee task role, native AWS tools and [trusted mail](006-communications.md). Keep this as operating guidance. The earlier idea of having the owner also create the AWS secret adds avoidable manual work.

## 29 December 2026 · Employee spending

[035](../iterations/035-employee-spending/design.md) applies the [staffing decision](005-staffing.md) to finance. The first genuine need prompts the CEO to check for a finance owner and hire one if absent. The requester and CFO use a DM or internal mail for a specific decision and a sanitized receipt. The owner supplies the terms through operating instructions. This needs no predefined position, scheduled check, payment service or hiring trigger outside the employee session.

The owner wants [shared checkout](../../infra/PAYMENT-METHODS.md#owner-setup) available on installation. The initial hosted stack provisioned one empty, retained secret. The owner sets or rotates it in Secrets Manager and checks version status in the portal. Employees never prepare a replacement. Private enrollment remains separate.

Every employee can read this method before any decision. An explicit deny blocks worker changes to this one secret. A CFO reply guides behavior. Provider controls constrain actual use. Where sharing is unsuitable the owner retains checkout. If exclusive retrieval becomes necessary, revisit the identity and credential design before claiming that guarantee.

## 29 December 2026 · Credentials when rebuilding

An installation must be reproducible from the platform branch and its private deployment inputs. The [release procedure](../../infra/PORTABILITY.md#prepare-credentials-and-the-hosted-assembly) creates retained resources with CloudFormation and gives versionless checkout and GitHub writer secrets editable templates. Resolve the same resources on rebuilds. Never store owner data in infrastructure code or overwrite it on update. A stable version ID distinguishes each initial template. Withhold the Git binding until the owner replaces the writer template. Preserve independent GitHub App enrollment.

[Iteration 035](../iterations/035-employee-spending/design.md#editable-credentials-on-install-and-rebuild) records the change from examples in a description to editable values. Retention permits a platform rebuild without deleting live credentials. After intentional deletion or a move to another account the owner must supply actual credentials again.

## 30 December 2026 · Receipt ownership

For [every completed purchase](../iterations/035-employee-spending/design.md#scope-and-decisions), the buyer saves a sanitized merchant receipt in the company drive and shares its path and version with the CFO. The CFO verifies the receipt against its approval and organizes the files. Keep missing evidence outstanding without repeating the purchase. The [shared drive](007-work-and-memory.md) is company-wide, so remove personal and payment data before upload.

## Verification and open questions

Check [metering coverage](../../infra/TELEMETRY.md#employee-model-usage) alongside the actual [model selection](011-model-routing.md). [Features 5, 11 and 14](../FEATURES.md) distinguish a CFO decision by chat or email, fuller attribution and an employee requesting a shared integration credential. Keep secret values in Secrets Manager and out of correspondence and public records.
