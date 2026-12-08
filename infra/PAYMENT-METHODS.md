# Employee payment methods

An employee can request a payment method for a company expense or a project they can see. The request carries a business reason and an optional project ID. The owner reviews it under **Settings → Payment methods**. The employee can look up the decision and enrollment state using the request ID. This workflow records permission to use a separately managed payment method. The platform currently has no purchase or charge operation.

## Planned CFO-approved Visa gift card

The owner supplies a prepaid Visa gift card in AWS Secrets Manager and designates the CFO by employee ID. The CFO then decides ordinary purchase requests by company chat or internal email. The owner can revoke the card or change the designated CFO.

1. An employee messages the CFO with the merchant, purpose, amount and currency. The request and the CFO’s reply stay on the same thread. If the CFO approves, the platform records the authenticated CFO as author and links the decision to that request, employee and amount. A forwarded or quoted approval confers no access. A decline closes the request.
2. The requesting employee uses the approved request in its own running task. The existing employee API checks the current employee binding and the recorded decision before allowing that worker to retrieve the designated gift card from Secrets Manager for checkout. Company-wide read access to the conversation gives observers no right to retrieve the card. Card values stay out of chat, email, prompts, activity logs and saved screenshots.
3. The employee reports the merchant’s receipt, actual amount and outcome on the original thread. On an interrupted checkout, it checks the merchant’s order history or receipt before trying again. The audit trail records the request, approval, credential access and outcome. Revocation can stop future credential retrieval. Once a reusable card number has been disclosed, its remaining balance and the issuer’s controls govern subsequent charges.

This capability requires implementing CFO decisions and scoped credential retrieval. The deployed owner enrollment flow below only checks secret metadata. Verify the new flow with a synthetic secret and a local checkout, including approved, denied and cross-employee reads, before enrolling a live card.

## Request and enrollment

1. An employee calls `payment.request` with `reason` and, for a project expense, `projectId`. Credentials belong directly in Secrets Manager. The requester sees their own requests through `payment.list` and `payment.get`. Staff cannot approve requests or inspect someone else's payment metadata.
2. The owner opens the request and chooses **Approve request** or **Decline request**. An approved request starts with an empty enrollment. **Create secret slot** creates a single tagged secret under the account and region of this deployment. Only this owner action can provision a slot.
3. Choose **Open in Secrets Manager**, then set the current value using an appropriately scoped AWS operator identity. Use a provider-issued payment-method token. The owner can refresh the request to check enrollment. The platform checks for the **AWSCURRENT** version using `DescribeSecret`.
4. **Revoke access** withdraws the platform's approval and removes the enrollment reference from the employee's response. A declined or revoked request is terminal. An owner who also wants to invalidate the payment method at its provider must do so there. The AWS secret is retained for owner-controlled rotation or cleanup.

The owner console derives the secret's name from the company deployment scope, the approved request's project or `company`, and its immutable request ID. Requests and approvals have no field for a secret ARN, card number or token. The same path cannot select another deployment's credentials. Audit events include actor, request ID, project and decision. The business reason stays in the request record.

## Infrastructure and access

The hosted stack grants the trusted company broker `CreateSecret` and `TagResource` only under its payment-method namespace with its required ownership and purpose tags. It uses `DescribeSecret` within the same namespace. The broker constructs each creation request from the approved record ID and tags, omitting both initial-value fields supported by the AWS CreateSecret API. IAM confines creation to the named namespace. Only the operator manages subsequent values. The payment flow grants neither GetSecretValue nor PutSecretValue to the broker, employees or the GitHub review Lambda. The existing operator manages the value in the AWS console using their own IAM permissions on the exact secret. Secret storage begins billing when the empty slot is created. Each slot carries the deployment scope as its `perottino:assessment` cost allocation tag.

A pre-provisioned installation can create the same empty slot with [payment-method.yaml](payment-method.yaml) using the deployment’s readable `ResourceNamePrefix`, the company scope from the hosted stack's `factory:s` tag, the request's project ID (or `company`), and the `pm-…` reference shown in the console. Deploy the template before using the portal's create action. A stack cannot adopt a same-named portal-created secret simply by creating it again. Both paths work with the same ownership checks. No secret values or generators are part of the template.

## Local verification

The regular local server uses an empty directory marker under `DATA_DIR/payment-enrollments`. The owner can approve a request and choose **Simulate enrollment**. The requester sees a simulated enrollment through their usual employee tools. Tests use dummy metadata and verify the broker sends only empty secret creation and metadata inspection commands.

```sh
node --test test/company-payments.test.mjs
npm run test:smoke
```

In a hosted account, verify the integration with a disposable request, an owner-supplied synthetic value entered directly in the AWS console, a refreshed enrolled state, and revocation. A provider token is unnecessary for that check.
