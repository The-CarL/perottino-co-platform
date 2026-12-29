# Employee payment methods

## CFO approval for company purchases

The CEO hires a CFO on the first real spending need if nobody holds the role. Employees ask that person for a decision by DM or internal email. The [worker instructions](WORKSPACE.md#company-purchases) cover appointment, approval, exceptions and receipts. This is an operating practice. No service intercepts a purchase, enforces an approval, limits the card balance or charges a card.

### Owner setup

1. Confirm the issuer and merchant permit the intended company use, including automated checkout. Prefer a restricted provider token or virtual card with issuer controls. A prepaid Visa may work for eligible purchases. Check restrictions on recurring charges, verification, fees and holds before relying on it. Keep it separate from personal or bank credentials and disable automatic replenishment if available.
2. Start with a synthetic method and a test merchant. For employee use, designate a dedicated Secrets Manager secret in the existing shared project namespace. For example, append `finance/checkout` to the task's `PEROTTINO_PROJECT_SECRET_PREFIX` and use the deployment's `PEROTTINO_PROJECT_AWS_TAGS`. Omit application access tags. An employee can prepare the [empty slot](WORKSPACE.md#when-the-owner-needs-to-supply-a-credential). Only the owner enters the value. Never store the card security code. Do not copy an owner enrollment into this space.
3. In **Settings → Guidance → Operating instructions**, give the company the approved method reference, scope and limits. Keep all values in Secrets Manager. Include any directions the CEO should pass to the CFO. After appointment, you can address additional guidance to that individual. Test-mode example follows.

> Use only the test merchant and the simulated method at the project secret suffix finance/checkout. CFO, approve a one-time order only if it is necessary for the brief, within the test budget and still unpaid. Send recurring charges and exceptions to me. Reconcile each receipt with its approval. No live purchases.

**Shared access matters.** Every employee using the shared role, including code they run, can read or change a shared project method before approval. No title, chat message or revocation changes IAM. If sharing is unsuitable, keep the method private and complete checkout yourself. A token still needs a compatible merchant integration. Rotate or disable a method at its provider to withdraw spending power.

### Example handoff

- A designer asks the CEO for one print proof from Sample Press at USD 8 including fees. The CEO checks for a current appointment or pending hire. If needed, the CEO hires a finance lead, gives them the owner's terms and introduces them to the designer.
- The designer asks that person directly. The CFO approves that single proof or declines with a reason. The designer checks the terms before use. A price change requires a new decision.
- The designer reports a sanitized receipt reference and final total on that thread. After a timeout, check for the existing order first. The CFO closes the item once reconciled. Future requests go to the same person.

## Owner enrollment

**Settings → Payment methods** tracks owner approval and enrollment metadata separately. It does not contact a CFO, grant the employee secret access or authorize a specific order. The portal and employee CLI have no checkout operation.

### Request and enrollment

1. An employee calls `payment.request` with `reason` and, for a project expense, `projectId`. Credentials belong directly in Secrets Manager. The requester sees their own requests through `payment.list` and `payment.get`. Staff cannot approve requests or inspect someone else's payment metadata.
2. The owner opens the request and chooses **Approve request** or **Decline request**. An approved request starts with an empty enrollment. **Create secret slot** creates a single tagged secret under the account and region of this deployment. Only this owner action can provision a slot.
3. Choose **Open in Secrets Manager**, then set the current value using an appropriately scoped AWS operator identity. Use a provider-issued payment-method token. The owner can refresh the request to check enrollment. The platform checks for the **AWSCURRENT** version using `DescribeSecret`.
4. **Revoke access** withdraws the platform's approval and removes the enrollment reference from the employee's response. A declined or revoked request is terminal. An owner who also wants to invalidate the payment method at its provider must do so there. The AWS secret is retained for owner-controlled rotation or cleanup.

The owner console derives the secret's name from the company deployment scope, the approved request's project or `company`, and its immutable request ID. Requests and approvals have no field for a secret ARN, card number or token. The same path cannot select another deployment's credentials. Audit events include actor, request ID, project and decision. The business reason stays in the request record.

### Infrastructure and access

The hosted stack grants the trusted company broker `CreateSecret` and `TagResource` only under its payment-method namespace with its required ownership and purpose tags. It uses `DescribeSecret` within the same namespace. The broker constructs each creation request from the approved record ID and tags, omitting both initial-value fields supported by the AWS CreateSecret API. IAM confines creation to the named namespace. Only the operator manages subsequent values. In this owner-only namespace the payment flow grants neither GetSecretValue nor PutSecretValue to the broker, employees or the GitHub review Lambda. The existing operator manages the value in the AWS console using their own IAM permissions on the exact secret. Secret storage begins billing when the empty slot is created. Each slot carries the deployment scope as its `perottino:assessment` cost allocation tag.

A pre-provisioned installation can create the same empty slot with [payment-method.yaml](payment-method.yaml) using the deployment’s readable `ResourceNamePrefix`, the company scope from the hosted stack's `factory:s` tag, the request's project ID (or `company`), and the `pm-…` reference shown in the console. Deploy the template before using the portal's create action. A stack cannot adopt a same-named portal-created secret simply by creating it again. Both paths work with the same ownership checks. No secret values or generators are part of the template.

## Local verification

The scripted employee tests cover appointment, direct approval, simulated receipt and a second, declined request over both DM and internal email. Identity-policy tests distinguish the shared project secret from protected enrollment. These tests exercise no real model, merchant or credential. Before any live purchase, verify the intended checkout in test mode, including a decline, a changed total, an interrupted confirmation without a double charge and a review of evidence for leaks.

For owner enrollment, the regular local server uses an empty directory marker under `DATA_DIR/payment-enrollments`. The owner can approve a request and choose **Simulate enrollment**. The requester sees a simulated enrollment through their usual employee tools. Tests use dummy metadata and verify the broker sends only empty secret creation and metadata inspection commands.

```sh
node --test test/employee-spending.test.mjs test/company-autonomy.test.mjs test/employee-ownership.test.mjs test/company-payments.test.mjs
npm run test:smoke
```

In a hosted account, verify the integration with a disposable request, an owner-supplied synthetic value entered directly in the AWS console, a refreshed enrolled state, and revocation. A provider token is unnecessary for that check.
