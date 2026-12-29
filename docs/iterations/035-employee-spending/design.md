# 035 · Employee spending · Design

Status: accepted

## Objective

On 29 December 2026 Carlo prioritized [employee spending](../../FEATURES.md#feature-5) and left customer payments unchanged. Continue the ownership model from [034](../034-employee-ownership/design.md). The current owner enrollment process can record a payment method but cannot arrange a finance decision or charge a card. Can employees handle a genuine purchase request through normal correspondence, without making the owner coordinate each step?

## Success criteria

- An employee with a concrete expense and no known finance contact asks the current CEO. The CEO checks existing appointments and pending hires, appoints one persistent CFO when needed and tells the requester who to contact. A job title alone never establishes authority.
- The requester contacts that employee by DM or internal mail. A direct decision covers the stated merchant, purpose, currency and total. Capture the outcome on that thread. Reuse the appointment for the next request. A refusal, uncertain identity or missing owner authority cannot justify spending.
- A simulated receipt and a declined follow-up exercise the handoff. A separate, controlled checkout with a synthetic method should verify one purchase, recovery after an uncertain result and no credential leakage. Scripted decisions demonstrate tool behavior only. Test autonomous judgment separately.

## Scope and decisions

The initial scope below covers the guidance build. The [hosted extension](#29-december-2026--first-class-payment-method) adds a retained secret and changes two IAM statements.

Use [operating guidance](../../decisions/012-costs-and-credentials.md) with existing owner settings, native hiring, direct messages, internal mail, shared files and native AWS tools. Preserve [organic staffing](../../decisions/005-staffing.md). A model follows the CEO instruction on a real request. No listener, forced hire, per-charge approval service, wallet, IAM change or new infrastructure. Owner setup and issuer eligibility remain prerequisites for live use. Trial costs are limited to local testing in this change. A future finance hire incurs normal worker and inference charges.

The existing employee identity is shared. A CFO reply guides behavior and cannot constrain a credential technically. Use only an owner-designated method suitable for shared use. Never make owner enrollment secrets readable by employees. Keep secrets out of prompts and evidence. Stop if authorization, charge status or credential handling is uncertain. A rollback removes the guidance, while revoking a payment method requires action at its provider.

## Delivery evidence

The [handoff tests](../../../test/employee-spending.test.mjs) use a temporary local company and scripted employee turns. In both DM and internal email, one new finance lead approved a specific request, received a simulated receipt and declined a second request. The [prompt tests](../../../test/company-autonomy.test.mjs) cover CEO and employee guidance with owner overrides and a restricted external sender. [Identity-policy tests](../../../test/employee-ownership.test.mjs) cover reads and writes for both secret namespaces. These are local checks of the generated policy, without live IAM evaluation.

In a separate local rehearsal, a temporary version of each scripted handoff ran a mock checkout after approval. To repeat it, use Moto 5.2.7 in memory, create a random dummy token, retrieve it through the Secrets Manager SDK in the checkout process and submit one order to a test stub. Have the stub save the order then raise a timeout. Resolve it by looking up the existing order and return the sanitized receipt to the thread. Each channel produced one simulated order. Checks found no cleartext token in the captured checkout output or temporary company files. The stub supplied the recovery logic. This exercise does not demonstrate autonomous recovery, production telemetry safety or merchant compatibility.

**Local build verified on 29 December 2026 at [bf86826](https://github.com/The-CarL/perottino-co-platform/commit/bf86826d14439c8d24d7f7d9bbe80cbbf434132f).** Review found that the reorganization instructions rejected chat approval too broadly. The corrected wording applies only to reorganizations. Two assertions still matched an earlier enrollment sentence on the first full run. After updating them, all 32 focused tests and the full `npm run check` passed on Node 24.19.0. All 974 tests ran with no skips, both templates synthesized, and the desktop and mobile portal smoke checks passed. The lifecycle record and 15 checker tests passed. Feature 18 is unchanged.

At that point, open checks included a hosted release, independent model decisions on a real brief and the selected provider's sandbox with issuer terms confirmed and a changed price. No live purchase is authorized. The shared role cannot limit access to the requester. The model may duplicate a hire or miss a decision. A script cannot establish reliable judgment.

[034's calculator assessment](../034-employee-ownership/assessment.md) remains planned. That guidance build involved no live charge, hire, email or deployment.

## 29 December 2026 · First-class payment method

Carlo asked for a platform-managed slot that he can populate without waiting for an employee request. Continue feature 5 in this iteration. Reserve one empty retained Secrets Manager secret per installation at the previously suggested project path. An owner sees its setup status and opens Secrets Manager from the existing Payment methods screen. Keep old owner enrollments separate. No value, generated credential, purchase, new service or approval workflow belongs in the stack.

The employee role already has read access to shared project methods. Once the slot belongs to the platform, restrict worker access to metadata and reading this method. Keep the owner in control of writes and rotation. Keep direct finance decisions in employee correspondence. Verify new and existing deployments, exact role permissions, protection against modification, owner-only status and preservation on upgrades. A verified deployment and a real purchase need separate evidence. The initial guidance-only build above did not provision this secret.

## Hosted verification

On 29 December 2026 [b32cce2](https://github.com/The-CarL/perottino-co-platform/commit/b32cce25dca327f05f45b9725b0177290505f240) deployed to the hosted platform in us-east-1. The previous mail release stayed in place. The installation retained its workforce suspension and contained no employees, running tasks or pending tasks. No purchase, live credential, email or assessment was involved.

- **Build.** Both full local test attempts passed 977 of 978 cases. The reset subprocess timed out. Its unmodified integration passed separately against local DynamoDB and S3 in 142 seconds ([BUG-020](../../../BUGS.md#bug-020--local-reset-integration-can-exceed-the-test-timeout)). Both templates synthesized and portal smoke passed on desktop and mobile. The two images passed offline checks with source overlays against verified parents. Insufficient local Docker space prevented loading both final images for the separate multi-container exercise.
- **Release.** The deployment runner lacked access to the two boundary documents and app DNS inventory ([BUG-019](../../../BUGS.md#bug-019--the-deployment-runner-cannot-inspect-release-protections)). Separately authorized reads confirmed both policy versions and the full record inventory. The CLI returned an incomplete CloudFront inventory. Reading the full SDK response and comparing the distribution IDs with the protected set passed. The runner verified the immutable images, staged a versioned template and applied the reviewed change set once. After an interruption to polling, an independent read confirmed completion. Only the secret and task revision had new physical IDs. All twelve role bindings and policies matched. The portal challenged anonymous requests.
- **Checkout.** Secrets Manager reported zero versions. The deployed owner operation returned the empty state and expected setup link. No secret value was retrieved. The employee role kept its one wildcard grant and dedicated boundary. All 13 simulations on the actual checkout resource matched expectations. The employee role can describe and read it. Eleven mutation actions returned explicit denials. The finance decision remains a behavioral instruction. The stored-value display was exercised only with local fixtures.
- **Recovery.** Stack retention preserves the method across removal and replacement. Reverting an image alone does not revoke a method. Keep the employee mutation protection in place and revoke an exposed credential at the issuer. See [owner setup and recovery](../../../infra/PAYMENT-METHODS.md#hosted-lifecycle).

All 48 additional access probes matched. The wider installed IAM suite returned 146 passes, 12 incomplete results and the existing [BUG-018](../../../BUGS.md#bug-018--first-tag-on-a-lambda-event-source-mapping-is-denied) mismatch for the first tag on a Lambda event source mapping. No hosted application or live purchase was created to test these permissions.

## Checkout setup guide

The owner found no indication of the expected format inside Secrets Manager. Put copyable empty JSON examples for a provider token and an eligible restricted card in the secret description. The description is visible metadata. Owners enter actual values only in the secret value editor. An example saved as a version would make the dashboard report setup before a method was supplied. Leave the value, the secret identity, both GitHub credentials and the suspended workforce untouched. Check the synthesized difference and the deployed metadata separately. The examples document a convention for trusted checkout code. They do not imply a working integration with a merchant.

**Verified on 29 December 2026.** [1a82fd5](https://github.com/The-CarL/perottino-co-platform/commit/1a82fd5db52b2566ec30afba6ae688bf32976c27) added the [blank examples](../../../infra/PAYMENT-METHODS.md#secret-value-format). All 64 focused tests and 15 lifecycle checks passed. The hosted template was synthesized against the installed configuration and image digests. Both the template comparison and CloudFormation change set showed a single in-place description edit. The completed stack and live Secrets Manager metadata matched the guide. The version list stayed empty. Resource identities, GitHub credentials, IAM, application images and company suspension were unchanged. The review used metadata only. This check did not validate a payment instrument, make a purchase or test a GitHub token.

## Editable credentials on install and rebuild

Carlo requested that the deployment itself create editable templates for checkout and the projects writer. This supersedes the description-only setup above. Provision retained secret resources before rendering their bindings. Recognize the two public templates by stable version identifiers and a staging label. Leave the reviewer separate. Withhold Git injection until the writer has a non-template current version. An owner replaces values directly in Secrets Manager. Deployment uses only metadata and public placeholders.

Acceptance requires repeatable first setup, recovery after an interrupted write, preservation of concurrent owner saves, safe reuse after stack removal and rejection of conflicting ownership. Preserve the existing hosted checkout resource on an in-place update. Test the dashboard with both starter and owner versions. Keep the workforce suspended. Purchases, live credential tests and teardown of the installation are outside this check.
