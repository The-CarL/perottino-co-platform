# Optional mapped application HTTPS

The DNS operator reserves a hostname and a workload function name once. Employees build and deploy that function in their own workspace, create its CNAME in the delegated zone, and enable the approved CloudFront endpoint. They can repeat releases and disable the endpoint without an operator. Existing DNS-only installations keep their current permissions until the operator configures `projectDns.sites`.

Each mapping shares the installation's employee trust boundary. Any employee with the project grants can publish or disable any mapped site in that installation. Check the project's owner and handoff before use. The operator adds new mappings. Use the existing [operator-managed edge](../project-edge.mjs) for other origin types.

[Product outputs](../PRODUCT-OUTPUTS.md) can describe any application HTTPS origin under the delegated zone regardless of its hosting service. Mapping a Lambda origin is optional. Deploy this publisher, its mapped functions and any legacy record-only stacks in the installation region. Check that Lambda function URLs are available there. CloudFront still requires the shared certificate in `us-east-1`.

## Operator installation

1. Verify [public child-zone delegation](README.md), direct record authority or the legacy DNS-only role and the issued non-exportable ACM wildcard in `us-east-1`. Check the account, installation scope and zone. Inventory the proposed Lambda, any legacy DNS stack, DNS record, CloudFront alias, role, managed policy, log group and publisher names. Reserve unused names only. Check costs, quotas and the existing worker permissions boundary before proceeding.
2. Keep private configuration and deployment evidence outside Git. Use the verified domain, zone ID and certificate ARN and one to ten unique pairs. The function name must fit Lambda's 64-character limit and use the exact workload prefix. The following example is synthetic.

   ```json
   {
     "account": "111111111111",
     "region": "us-east-1",
     "scope": "11111111-1111-4111-8111-111111111111-dev",
     "domain": "apps.co.example.org",
     "zoneId": "ZEXAMPLE",
     "certificateArn": "arn:aws:acm:us-east-1:111111111111:certificate/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
     "tags": {
       "factory:s": "11111111-1111-4111-8111-111111111111-dev",
       "perottino:assessment": "11111111-1111-4111-8111-111111111111-dev",
       "perottino:purpose": "project-workload"
     },
     "sites": [
       { "host": "game", "functionName": "factory-11111111-1111-4111-8111-111111111111-dev-r-work-game" }
     ]
   }
   ```

3. Generate the dedicated operator template using private paths and the release's [factory provenance](../example-provenance.json). Review the generated template and its change set in the verified destination. Use the authorized DNS operator's CloudFormation workflow, named IAM capability, project and release tags, and termination protection on a separate stack **outside the employee workload namespace**. For templates over 51,200 bytes use a private, version-pinned template object.

   ```sh
   node infra/project-dns/publisher.mjs "$BINDINGS" "$PROVENANCE" > "$TEMPLATE"
   ```

4. Verify the generated physical IDs and tags. Record the new managed policy's provenance if CloudFormation did not propagate it. Each distribution starts disabled with the exact alias, wildcard certificate, HTTPS-only viewer and origin, and caching disabled. The publisher Lambda and role are named `factory-<scope>-r-app-https`. Its policy doubles as its permissions boundary. It can read and conditionally update just these distributions, read URL configuration and tags on the named functions, and write its own logs. The publisher has no IAM or DNS grants. The log group retains 14 days. Standard usage charges apply for requests, data transfer, logs, Lambda and DNS.
5. Check outputs `PublisherArn`, `Domain`, `ZoneId` and `Sites` against the inputs. In the [hosted release](../PORTABILITY.md) copy the exact `sites` array into `projectDns` alongside `domain`, `zoneId` and `certificateArn`. Staging validates the wildcard and derives the same publisher ARN and employee policy. Confirm the existing worker boundary allows `lambda:InvokeFunction` on that single ARN. Roll out the new worker image and task configuration. A successful `status` from the worker confirms the installed mapping and invoke path. Local synthesis alone cannot prove this.

## Employee release

Choose the project's label from `PEROTTINO_PROJECT_HTTPS_SITES`. Use the exact mapped unqualified Lambda function name. Apply all base project tags, source and run provenance to that function. Deploy a public function URL with both required permissions as shown in the [worker guide](../WORKSPACE.md). Verify the origin first. The origin remains publicly reachable directly, so enforce user authorization in the app on every protected route. Configure absolute URLs and authentication callbacks for the approved custom HTTPS name. CloudFront sends the origin's own Host header.

```sh
node /app/scripts/publish-site.mjs status game
node /app/scripts/publish-site.mjs publish game
```

In direct mode, the first publish creates a CNAME with a 60-second TTL through Route 53. Use a fresh, permitted name. A reserved name cannot be used. Legacy installations create a DNS-only stack named `<PEROTTINO_PROJECT_DNS_STACK_PREFIX>game`. Wait for creation and rerun `publish`. Verify the existing CNAME points to the mapped CloudFront domain. Reconcile any conflict or failed stack without overwriting another project. The Lambda publisher checks the origin’s ownership and URL, then updates its hostname and enable flag with CloudFront’s current ETag. Rerunning with the same origin is safe.

Check `status` until `enabled`, `Deployed` and `cnameMatches` all hold. Verify public DNS, certificate hostname and trust, expected application content, authentication redirects and private-route access in a browser. Keep the release SHA, stack IDs and evidence. A dashboard availability flag or a successful Lambda invocation alone cannot establish that the site works.

## Rollback and cleanup

Roll back code in the employee's app stack and republish if the origin URL changed. To stop the custom endpoint, run `node /app/scripts/publish-site.mjs disable game` and check `status` until disabled and deployed. This operation keeps the alias and CNAME reserved and leaves the public function URL untouched. Restrict or remove that URL separately when retiring the app.

Before an assessment reset, disable each affected distribution. Include its CNAME, origin and any legacy DNS stack in the scoped project inventory. Remove only approved records after checking the exact target. Delete legacy stacks through their original DNS role. Keep the operator stack, wildcard and delegation outside ordinary project resets. Publication deliberately changes the live origin and enable flag from their initial template values. Disable affected aliases and reconcile these differences before operator stack changes. Remove DNS records before decommissioning an endpoint to avoid a dangling CNAME.
