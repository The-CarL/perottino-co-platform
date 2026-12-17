# Share product endpoints and customer login

Each application owns its hosting and deployment outputs. An employee can use the project's actual HTTPS origin whether it runs behind a load balancer, a mapped Lambda URL or another approved endpoint. The [Lambda publisher](project-dns/HTTPS.md) remains optional and only accepts its operator-defined host and function pairs. Publishing these outputs changes no permissions or DNS records.

## Hand off one product

Check the application inventory, account, release SHA, public DNS, certificate and a served page. Use the public HTTPS origin from the verified deployment. For customer login, run the [Cognito client verification](cognito/README.md#verify-and-hand-off) for this product and retain its six public fields exactly. The operator checks the registered callback and logout against the application’s configured paths. Keep the approval, release receipt and provider configuration private.

Store a separate public output per product. A synthetic support application would supply this object.

```json
{
  "id": "support",
  "origin": "https://help.apps.co.example.test",
  "customerAuth": {
    "ClientId": "publicclient1",
    "LoginOrigin": "https://directory.auth.us-east-1.amazoncognito.com",
    "Issuer": "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Directory",
    "CallbackUrl": "https://help.apps.co.example.test/customers/return",
    "LogoutUrl": "https://help.apps.co.example.test/desk/",
    "GoogleEnabled": "false"
  }
}
```

Use a stable lowercase product ID of up to 63 characters with digits and internal hyphens allowed. The origin must be exactly one label inside the installation's delegated application zone, with no port, path or trailing slash. Omit `customerAuth` for a product that needs no Cognito integration. Include no credentials, user data, private inventory or raw provider responses.

- For an immediate handoff, share a pinned output version through the project’s existing file and release records. An employee can check it offline with `node /app/src/product-outputs.mjs support https://help.apps.co.example.test support.json` using the expected ID and origin from the verified release. This produces the selected public record without updating the platform. File validation cannot prove ownership, provider configuration or liveness.
- For discovery across tasks, put the individual output objects into the optional top-level `products` array in the **private hosted configuration**, alongside `projectDns`. Use a separate ID, origin and public client per entry. The worker receives the list in `PEROTTINO_PROJECT_PRODUCTS` after a worker rollout. Keep this snapshot within 32 KiB for process environments. Use individual handoffs for larger collections. Product releases and file changes never rewrite the snapshot.
- Existing single-site `customerAuth` settings continue to populate `PEROTTINO_PROJECT_CUSTOMER_AUTH`. Other products can coexist. When migrating the original product, remove the old setting in the same release and update any reader of the old variable. Multiple clients never select an implicit default.

Use `capabilities.list` to discover configured product IDs and sign-up availability. `mappedHttps` indicates the separately installed publisher. Confirm actual access and route behavior independently. Never pass the whole employee environment to a product process. Select the intended client by ID and origin. Pin the issuer, client ID and exact callback. Follow the [employee guide](WORKSPACE.md#customer-accounts) for customer verification.

For a changed or retired origin, reconcile any existing handoff and worker snapshot against the replacement release. Retire the old OAuth client through the approved procedure before reusing its host. Preserve the delegated zone and validation records.

## Verification

Run `node --test test/product-outputs.test.mjs test/customer-auth-environment.test.mjs test/cognito-*.test.mjs test/project-dns-https.test.mjs test/project-edge.test.mjs` with repository dependencies installed. These tests exercise synthetic product outputs, synthesized IAM and worker settings, simulated provider readback, an in-memory sign-in and regional publisher configuration. A hosted release still requires the live checks above and authorized customer acceptance.
