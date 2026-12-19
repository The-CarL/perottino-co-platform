# Cognito customer sign-up example

This optional Node 24 example demonstrates a **managed login redirect** for one application. A product team can instead build [in-app account forms](../../infra/cognito/README.md#choosing-a-sign-in-experience), provision its own identity service or choose another design. This example does not implement native SDK forms.

The example has no package dependencies or employee credentials. For a live run [deploy and verify the customer pool and client](../../infra/cognito/README.md) first. The application receives only the verified client JSON through `PEROTTINO_PROJECT_CUSTOMER_AUTH`. For [product outputs](../../infra/PRODUCT-OUTPUTS.md), select the matching product and pass only its `customerAuth` object to the example. Keep its six fields unchanged, including the string-valued `GoogleEnabled`.

## Run locally

From the repository root, `node test/cognito-example.test.mjs` runs the journeys with a local simulated identity provider. The tests generate a temporary signing key in memory. They cover S256, state, nonce, issuer, audience, signature, expiry, email verification, optional Google, cancellation and logout. They exercise the HTTP handler without a listening socket. No AWS credentials, real accounts or emails are involved.

For the real provider, set the environment variable to the verified JSON and run `node examples/customer-auth/server.mjs`. The process listens on loopback at `PORT` (default 8080). Place the application behind HTTPS at the **exact** registered hostname. Localhost is not a registered redirect and the cookies require HTTPS.

## Incorporate into an application

1. Create a single `createCustomerAuth(JSON.parse(process.env.PEROTTINO_PROJECT_CUSTOMER_AUTH))` instance during server startup. Pass a standard Web Request to `await auth.handle(request)` before normal application routing. Forward each `Set-Cookie` header separately. `null` means the application should handle that route. See [the HTTP adapter](server.mjs).
2. Send same-origin POST forms to `/auth/signup` and `/auth/login`. Registration, password entry, email confirmation, reset and any required authenticator challenge take place on Cognito. For password recovery choose **Sign in**, then **Forgot your password?**. Show a POST to `/auth/google` only if `GoogleEnabled === "true"`. The provider handles Google's own account recovery.
3. Serve the exact `CallbackUrl` path on this same backend, defaulting to `GET /auth/callback`. The example returns to the configured `LogoutUrl` path. Preserve the query string, request cookies, POST origin, response redirects and multiple response cookies through any CDN or gateway. Disable caching and request-query logging for those routes. The example verifies the ID token with the configured issuer's signing keys and sets an opaque HttpOnly session cookie for up to 15 minutes. It fetches signing keys per exchange for simplicity.
4. Use `auth.viewer(request)` to check a local session before every protected read or write. The returned `{issuer,subject}` pair identifies a user. Apply application-specific authorization, ownership checks and CSRF protection to business routes. The demo never forwards a bearer token to another API.
5. Sign out with a same-origin POST to `/auth/logout`. The server clears the local session, attempts to revoke the refresh token, and redirects to Cognito for browser logout. Google may still have its own session. An unavailable revocation endpoint produces a sanitized warning.

## Deployment boundaries

The example keeps pending requests and sessions in bounded process-local memory. A restart loses them and concurrent replicas cannot share them. Before using on Lambda, multiple tasks or a service expected to survive restarts, replace these maps with shared expiring storage and an atomic one-time transaction consume operation. Protect stored tokens, rate-limit public endpoints, cache signing keys with rotation handling, monitor failures and decide whether the app needs session renewal. Keep tokens, authorization codes and callback query strings out of logs. A static S3 page alone cannot run this backend.

Before claiming live acceptance, exercise sign-up, actual mailbox confirmation, a new sign-in, password recovery, a second customer, logout and return to the correct app. Exercise Google separately when configured. The simulated tests do not establish deliverability or provider configuration.
