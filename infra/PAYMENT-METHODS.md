# Employee payment methods

## CFO approval for company purchases

The CEO hires a CFO on the first real spending need if nobody holds the role. Employees ask that person for a decision by DM or internal email. The [worker instructions](WORKSPACE.md#company-purchases) cover appointment, approval, exceptions and receipts. This is an operating practice. No service intercepts a purchase, enforces an approval, limits the card balance or charges a card.

### Owner setup

1. Confirm the issuer and merchant permit the intended company use, including automated checkout. Prefer a restricted provider token or virtual card with issuer controls. A prepaid Visa may work for eligible purchases. Check restrictions on recurring charges, verification, fees and holds before relying on it. Keep it separate from personal or bank credentials and disable automatic replenishment if available.
2. Open **Settings → Payment methods → Shared checkout** after the [hosted deployment](PORTABILITY.md#prepare-credentials-and-the-hosted-assembly). A new installation shows **Setup required**. No employee request or separate enrollment is required. If it shows **Not deployed** or **Status unavailable**, check the deployment before proceeding. Never create a substitute.
3. Choose **Open in Secrets Manager → Retrieve secret value → Edit**. The blank card fields are already in **Secret value**. Fill them in or replace the entire object in **Plaintext** with the [provider token format](#secret-value-format). Save only the completed method. Keep the description free of credentials because metadata readers can see it. Only the owner should set or rotate the value. Start with a synthetic method.
4. Choose **Refresh status** in the portal. **Setup required** covers an empty secret and the original editable placeholder. **Value stored** means a different version is current. Even a newly saved blank copy can produce that status. The portal cannot verify the fields, balance, merchant compatibility or authorization to spend.
5. In **Settings → Guidance → Operating instructions**, set scope and limits. Keep all credentials in Secrets Manager. Give the CEO guidance to pass to the CFO.

> Use the shared test method at the test merchant only. CFO, approve a one-time order only if it is necessary for the brief, within the test budget and still unpaid. Send recurring charges and exceptions to me. For every purchase, save a sanitized merchant receipt in the shared drive and send its path and version to the CFO. The CFO checks each receipt against the approval and organizes it in the drive. No live purchases.

**Shared access matters.** Every employee and code running under the worker role can read the method before CFO approval. An explicit deny prevents that role from changing this secret. CFO decisions guide behavior. To withdraw spending power, revoke the method at its provider. If sharing is unsuitable, keep the method private and complete checkout yourself.

### Secret value format

Use one JSON object. These example field names are a convention for trusted checkout code. The platform checks version metadata only. It cannot validate the fields, turn an arbitrary token into a usable card or authorize a purchase. Do not save the blank examples.

Prefer a provider token scoped to the intended merchant or integration.

```json
{"type":"token","provider":"","token":""}
```

Only use a restricted prepaid or virtual card if the issuer permits shared automated use and you accept employee read access.

```json
{"type":"card","cardholderName":"","cardNumber":"","expiryMonth":"","expiryYear":"","billingPostalCode":"","billingCountry":""}
```

Keep each field a string. Use digits only for the number, a two-digit month, a four-digit year and a two-letter billing country code. Use the name and postal code registered with the issuer. Leave optional billing information empty if the issuer has none. Never store a CVV or PIN. If payment requires a security code or interactive verification, the owner must complete that step. Never send credential details to an employee, a chat, a command line or a model.

### Hosted lifecycle

The [release command](PORTABILITY.md#prepare-credentials-and-the-hosted-assembly) prepares a retained secret at `/factory/<scope>/projects/finance/checkout`. CloudFormation provisions the resource. The [initialization step](../scripts/seed-credentials.mjs) writes the [blank card template](../src/credential-templates.mjs) only if no versions exist. It uses a fixed version ID and the stage `PEROTTINO_TEMPLATE` so retries can recognize an interrupted setup. Existing owner values survive redeployment and rebuilds. Supply the method directly in Secrets Manager. Keep credentials out of IaC and deployment inputs.

The `EmployeeCheckoutSecretArn` output and `PEROTTINO_PAYMENT_SECRET_ARN` in the owner API and employee tasks contain only the exact ARN. The owner-only `payment.shared` operation calls `DescribeSecret` and checks that ARN, name, region, account, deletion state and tags. Both `factory:s` and `perottino:assessment` must match the scope. Require `perottino:purpose=project-workload` and `perottino:checkout=shared` and omit `perottino:application`.

The portal reads metadata only. It treats the original template version ID or a `PEROTTINO_TEMPLATE` label on `AWSCURRENT` as **Setup required**, including after a rollback. The owner’s edit creates a different current version. An older template can keep its label without affecting status.

CloudFormation retains the secret on removal or replacement. On reinstall, rerun `npm run deploy:credentials` with the original scope to reuse the verified secret. [Secrets Manager charges](https://aws.amazon.com/secrets-manager/pricing/) include storage from creation, even while empty or retained, plus API calls.

### Example handoff

- A designer asks the CEO for one print proof from Sample Press at USD 8 including fees. The CEO checks for a current appointment or pending hire. If needed, the CEO hires a finance lead, gives them the owner's terms and introduces them to the designer.
- The designer asks that person directly. The CFO approves that single proof or declines with a reason. The designer checks the terms before use. A price change requires a new decision.
- The designer saves the sanitized merchant receipt in the company drive and replies on that thread with its path, version, merchant, date, final total and currency. The CFO opens that version, reconciles it with the approval and files it. If the receipt is missing, the designer alerts the CFO and requests a copy from the merchant without placing another order. Future requests go to the same person.

## Owner enrollment

**Settings → Payment methods → Payment method requests** tracks owner approval and enrollment metadata separately. It does not contact a CFO, grant the employee secret access or authorize a specific order. The portal and employee CLI have no checkout operation.

### Request and enrollment

1. An employee calls `payment.request` with `reason` and, for a project expense, `projectId`. Credentials belong directly in Secrets Manager. The requester sees their own requests through `payment.list` and `payment.get`. Staff cannot approve requests or inspect someone else's payment metadata.
2. The owner opens the request and chooses **Approve request** or **Decline request**. An approved request starts with an empty enrollment. **Create secret slot** creates a single tagged secret under the account and region of this deployment. The optional template below can also provision this private enrollment.
3. Choose **Open in Secrets Manager**, then set the current value using an appropriately scoped AWS operator identity. Use a provider-issued payment-method token. The owner can refresh the request to check enrollment. The platform checks for the **AWSCURRENT** version using `DescribeSecret`.
4. **Revoke access** withdraws the platform's approval and removes the enrollment reference from the employee's response. A declined or revoked request is terminal. An owner who also wants to invalidate the payment method at its provider must do so there. The AWS secret is retained for owner-controlled rotation or cleanup.

The owner console derives the secret's name from the company deployment scope, the approved request's project or `company`, and its immutable request ID. Requests and approvals have no field for a secret ARN, card number or token. The same path cannot select another deployment's credentials. Audit events include actor, request ID, project and decision. The business reason stays in the request record.

### Infrastructure and access

The hosted stack grants the trusted company broker `CreateSecret` and `TagResource` only under its payment-method namespace with its required ownership and purpose tags. It uses `DescribeSecret` within the same namespace. The broker constructs each creation request from the approved record ID and tags, omitting both initial-value fields supported by the AWS CreateSecret API. IAM confines creation to the named namespace. Only the operator manages subsequent values. In this owner-only namespace the payment flow grants neither GetSecretValue nor PutSecretValue to the broker, employees or the GitHub review Lambda. The existing operator manages the value in the AWS console using their own IAM permissions on the exact secret. Secret storage begins billing when the empty slot is created. Each slot carries the deployment scope as its `perottino:assessment` cost allocation tag.

A pre-provisioned installation can create the same empty slot with [payment-method.yaml](payment-method.yaml) using the deployment’s readable `ResourceNamePrefix`, the company scope from the hosted stack's `factory:s` tag, the request's project ID (or `company`), and the `pm-…` reference shown in the console. Deploy the template before using the portal's create action. A stack cannot adopt a same-named portal-created secret simply by creating it again. Both paths work with the same ownership checks. No secret values or generators are part of the template.

## Local verification

The local portal shows **Local simulation** for shared checkout. The scripted employee tests cover appointment, direct approval, a simulated receipt shared by path and version, CFO filing and a second, declined request over both DM and internal email. Identity-policy tests distinguish the shared project secret from protected enrollment. These tests exercise no real model, merchant or credential. Before any live purchase, verify the intended checkout in test mode, including a decline, a changed total, an interrupted confirmation without a double charge and a review of evidence for leaks.

For owner enrollment, the regular local server uses an empty directory marker under `DATA_DIR/payment-enrollments`. The owner can approve a request and choose **Simulate enrollment**. The requester sees a simulated enrollment through their usual employee tools. Tests use dummy metadata and verify the broker sends only empty secret creation and metadata inspection commands.

```sh
node --test test/employee-spending.test.mjs test/company-autonomy.test.mjs test/employee-ownership.test.mjs test/company-payments.test.mjs
npm run test:smoke
```

In a hosted account, verify the integration with a disposable request, an owner-supplied synthetic value entered directly in the AWS console, a refreshed enrolled state, and revocation. A provider token is unnecessary for that check.
