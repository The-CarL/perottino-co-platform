# Optional shared Cognito sign-up for hosted applications

This guide describes the optional platform-managed directory. Employees choose whether their product uses it. They can also operate a separate [project-owned pool](../WORKSPACE.md#cognito-options) within their AWS scope or choose another identity design. The operator procedures below apply only to this shared integration.

For this integration an operator deploys a durable Cognito **user pool** and a separate public app client for each participating application. Customers can register with their email address (including a Gmail address), confirm a code, sign in, reset a forgotten password and sign out. Optional Google federation adds a separate **Continue with Google** journey. A Gmail address alone does not enable that button.

The pool is independent of employee identities, company mail, dashboard authentication, and assessment data. Registration does not grant an AWS role, an employee account or access to the owner console. Clients in this pool share a customer directory. Managed login also shares a browser session across clients in the same login domain. Each app must check its own client ID and keep its own user data. Separate directories can isolate customer populations. Plan for identity and data continuity before migrating existing users.

## Prepare a release

Use the repository's Node version, `npm ci`, AWS CLI v2 with managed login support, and a private release directory outside the checkout. Run `node test/cognito-foundation.test.mjs` locally. Synthesis has no AWS dependency. A reviewed deployment requires the scoped operator's CloudFormation and Cognito permissions, including tagging, domain, app client and managed login branding operations. This design creates no IAM roles, DNS records, application servers or company tables.

Set `PRIVATE` to a mode-700 directory and `PROVENANCE` to a private release record following [the example](../example-provenance.json). Use the actual project and environment, with empty resource overrides on creation. Preserve each stack's creation tags on updates and use the `CustomerIdentity` override for latest revision attribution. Keep account-specific config, release manifests and authorization material out of Git.

Use this shape for `$PRIVATE/pool-config.json`, with real deployment values.

```json
{
  "account": "111111111111",
  "region": "us-east-1",
  "domainPrefix": "example-company-dev-unique",
  "projectDomain": "apps.co.example.test",
  "factoryScopedNames": true,
  "mfa": "OPTIONAL"
}
```

- Confirm that `projectDomain` is the [delegated child zone](../project-dns/README.md) under the company mail domain. A client gets exactly one label under this zone. Reserve the label for this application while its client exists. Confirm DNS ownership and the HTTPS certificate before handing off configuration.
- Choose an available Cognito domain prefix for this installation. Keep it stable. Changing it changes managed login endpoints and Google's redirect URL. Set `factoryScopedNames` to match the deployment role, or use a distinct readable `resourceNamePrefix` when factory names are unnecessary.
- Native accounts require a password of at least 12 characters with upper and lower case, a number and a symbol. `OPTIONAL` supports authenticator apps. Choose `ON` to require TOTP enrollment for native sign-in or `OFF` for no MFA. Google's own MFA policies govern federated sign-in. The application must supply an enrollment journey for optional TOTP if offered.
- Managed login version 2 uses the Essentials feature tier. Monitor active users and the account's pricing eligibility. Cognito's built-in email sender has a low daily quota (typically 50 messages per AWS account). Confirm quota before testing. Verification, resend and recovery consume capacity. Higher volume needs a reviewed SES sender configuration and delivery monitoring.

## Deploy the pool, then one client per application

Generate the pool plan from the platform root.

```sh
umask 077
node infra/cognito/synth.mjs pool "$PRIVATE/pool-config.json" "$PROVENANCE" > "$PRIVATE/pool-plan.json"
```

For each plan, check the selected AWS account and region, review the exact `stackName`, `stackTags` and `template` and submit them together to CloudFormation through the operator's release process. The plan envelope itself is not a CloudFormation template. Review a named change set against the expected stack owner and resource inventory. Reject unexpected changes and any pool replacement. Use termination protection on the directory stack. No IAM capability flags are needed. Save the stack ID, tags, change set, physical IDs, outputs, source SHA and verification receipt privately. Wait for successful completion and the login domain to become active.

Fetch outputs from that exact pool stack. The following example uses `jq` and selects `game` as the application label.

```sh
REGION=$(jq -er .region "$PRIVATE/pool-config.json")
POOL_STACK=$(jq -er .stackName "$PRIVATE/pool-plan.json")
aws cloudformation describe-stacks --region "$REGION" --stack-name "$POOL_STACK" \
  --query 'Stacks[0].Outputs' --output json > "$PRIVATE/pool-outputs.json"
jq --arg label game --slurpfile outputs "$PRIVATE/pool-outputs.json" \
  'del(.googleSecretArn) + {appLabel:$label,pool:($outputs[0] | map({key:.OutputKey,value:.OutputValue}) | from_entries)}' \
  "$PRIVATE/pool-config.json" > "$PRIVATE/client.json"
node infra/cognito/synth.mjs client "$PRIVATE/client.json" "$PROVENANCE" > "$PRIVATE/client-plan.json"
```

The optional client settings `callbackPath` and `logoutPath` default to `/auth/callback` and `/`. For example, a support app can set them to `/customers/return` and `/desk/`. Use distinct literal, absolute paths without a hostname, query, fragment, wildcard, dot segments or encoding. Keep trailing slashes exact. Regenerate the plan after choosing the routes. The operator verifier checks both paths against the deployed stack outputs and Cognito registration.

Deploy this second plan with its own stack identity and tags. Reuse that stack for updates to this app. The [client template](synth.mjs) includes native Secure Remote Password (SRP) sign-in and an OAuth authorization code grant with managed login branding. It has no client secret, short access and ID token lifetimes, refresh rotation and token revocation. The default example registers `https://game.apps.co.example.test/auth/callback` and `https://game.apps.co.example.test/`. There is no wildcard, localhost or user-provided return destination.

## Verify and hand off

Run the read-only verification against the actual deployment credentials. It checks caller account, installation tags, stack names and outputs, user pool settings, domain activation, MFA, client settings, managed login branding and optional Google mapping. It does not create test accounts or exercise email delivery. Use an AWS CLI version that understands all these features. A failed check must stop publication of this client configuration.

```sh
node infra/cognito/verify.mjs "$PRIVATE/client.json" "$PROVENANCE" > "$PRIVATE/verified-client.json"
```

Only after a successful exit, combine the six public fields with the product’s independently verified HTTPS origin as described in [product outputs](../PRODUCT-OUTPUTS.md). The operator can supply multiple applications at release time or hand off individual outputs later. Verify each client and match it to the application before use. The six fields omit flows, password policy and MFA settings. For in-app forms, share those verified nonsecret requirements separately with the product team. The release record and private operator inputs stay outside employee workspaces.

Existing single-site releases may keep `customerAuth` alongside `projectDns` unchanged. This form uses the original callback and logout defaults, and checks the mapped site list when present. The runtime still supplies these six public fields as `PEROTTINO_PROJECT_CUSTOMER_AUTH`. Use a product output for custom paths or an independent host.

| Field | Application use |
| --- | --- |
| `ClientId` | Select this application for SDK or OAuth requests and validate the client binding on tokens. |
| `Issuer` | Pin token issuer and obtain the issuer's signing keys. |
| `LoginOrigin` | For hosted flows, use Cognito's managed login, token, revocation and logout endpoints. |
| `CallbackUrl` | For a redirect, serve this exact HTTPS path and reuse it for code exchange. |
| `LogoutUrl` | When ending a hosted session, request Cognito logout with this exact return URL. |
| `GoogleEnabled` | The string `"true"` indicates that Google is configured. The string `"false"` means native accounts only. |

## Choosing a sign-in experience

**In-app forms.** The template enables `ALLOW_USER_SRP_AUTH`. With the verified public client, a supported SDK can use `USER_SRP_AUTH` for native sign-in without a hosted redirect. Use the public user-pool APIs for registration, confirmation, resending codes and password recovery. Handle the configured password policy and MFA challenges. Keep pool administration credentials out of the app. With token rotation enabled, use a compatible SDK or `GetTokensFromRefreshToken` for refresh. The older `REFRESH_TOKEN_AUTH` flow is incompatible with rotation.

**Managed login.** For hosted redirects, including any enabled Google federation, use authorization code with **S256 PKCE**. A public app client alone cannot enforce the browser's use of PKCE. The app must create a fresh verifier, state and nonce for each request, check state before one-time code exchange and validate the nonce in the ID token. Request only `openid email`. Clear the callback query promptly and avoid caching redirect responses. See the [optional Node example](../../examples/customer-auth/README.md).

**Both approaches.** Verify signatures, issuer, expiration, token use and audience or client ID at the application's trust boundary. Require a verified email when appropriate and use the issuer and subject as the stable account identifier. Enforce access controls on the server. Keep credentials, codes and tokens out of logs, shared files and analytics. End application sessions, revoke refresh credentials and close any managed login session on logout.

## Optional Google sign-in

1. Deploy the native pool first. In the Google Cloud project, configure the consent screen and a web OAuth client. Register exactly the pool output `GoogleRedirectUri`, ending in `/oauth2/idpresponse`. Add approved testers if Google's consent screen is in testing mode.
2. Run `node infra/cognito/synth.mjs google-secret "$PRIVATE/pool-config.json" "$PROVENANCE"` before adding the secret reference. Deploy the plan under the same operator process. This creates a retained, empty Secrets Manager secret. The owner populates it through Secrets Manager with JSON keys `clientId` and `clientSecret`. The CloudFormation execution identity needs read access to that secret and decrypt access if a customer-managed key is used.
3. Add the stack's `GoogleSecretArn` to the private pool input as `googleSecretArn`. Regenerate and update the pool. Re-fetch pool outputs and update each intended client with the new provider list. Run verification again. A secret value change alone does not refresh CloudFormation dynamic references. Reconcile the provider after rotation through an explicit reviewed provider update, for example by changing to a newly provisioned secret ARN.
4. Test native and federated sign-in independently. Keep accounts separate unless an authenticated account-linking policy is implemented. Never grant another account's data merely because two email strings match.

## Acceptance and lifecycle

Follow the owner’s testing scope. For a full live acceptance test on a deployed HTTPS application, use an authorized fresh test mailbox. Run native registration, email verification, sign-out, fresh sign-in, a forgotten-password reset with a second code and re-entry with the changed password. When required, enroll an authenticator and verify the next login. Check signed-in state survives reload, sign-out returns to this application, and two test accounts retain separate records. When offered, verify Google redirect and return with an approved test identity. Record outcomes, timing, sanitized error categories and any deferred steps. Omit addresses, codes, tokens and callback query strings from shared evidence.

An assessment reset does not delete this directory. Pool deletion protection and retention preserve accounts. Client stacks have separate lifetimes. Before an app hostname is released or reused, include its login client and branding in the reviewed retirement plan to prevent a stale OAuth callback. Keep customer data removal and operator credential changes separate from worker cleanup. If deployment is interrupted, reconcile CloudFormation events and retained resources before retrying.
