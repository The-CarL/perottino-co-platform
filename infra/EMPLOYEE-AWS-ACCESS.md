# Employee access to AWS

**Feature 12 · Implementation design · 18 December 2026**

**Status** — This design assigns project provisioning to the Fargate task role. A hosted installation requires a release and separate verification. See the [verification procedure](#verification-procedure-for-the-implementation) and the [feature tracker](../docs/FEATURES.md) for release status. The failure analysis below describes the original deployment.

## Decision

Employees choose their architecture and use ordinary AWS CLI, SDK and infrastructure as code from their own Fargate tasks. They can discover infrastructure and create, operate, publish, update, roll back and retire company applications, including public services. Use broad service-level permissions such as `ecs:*` on resources AWS can scope to employee workloads. Protect the company platform, existing personal and unrelated project resources, other DNS records, credentials and account administration.

The employee task role is the principal for project provisioning. The employee API handles company operations. It cannot place project services, create application roles or connect queues on an employee’s behalf. Record a denial against the actual caller and operation. Operator access and application service roles do not establish employee rights.

An operator can test permissions separately on a disposable Fargate task with the same employee role. Ordinary employee requests go directly to AWS.

## Ownership default

Use the worker task role directly. The [ownership rules](employee-ownership.mjs) address two different IAM decisions.

- **Operating a resource.** The cross-service Allow uses `NotAction` with resource `*`. It requires the target account, requested region and three stored ownership tags. Unknown services inherit this rule where AWS supplies all the keys. Identity, DNS, credentials, delegation, networking and other services with special requirements keep their separate controls. Missing context never satisfies the general rule.
- **Creating a resource.** Stored tags do not exist yet. IAM forbids a wildcard in the service segment of an ARN. The [pinned AWS name formats](employee-resource-names.json) let the worker use `Action: "*"` on reserved regional names with all three request tags. Conflicting stored ownership fails. The namespace must be reserved exclusively for the installation. The grant covers tagged requests for that namespace, including dependent tagging. Never treat an untagged resource outside that namespace as available. Generated IDs, parent references, name length limits, untaggable calls and resource-free discovery still need service-specific checks.
- **Preserving protections.** Explicit denials and the dedicated boundary remain in force across both paths. A global allowance on arbitrary untagged targets would remove implicit protections. Keep the account, platform, DNS, credential and protected-resource rules even when the worker needs a new AWS capability. The broad grants apply only to employees. Application roles have their own permissions.

Keep services with their own ownership rules out of both general grants. In ECR, DynamoDB, SQS, Kinesis and S3 Vectors, the project name must match even when all three ownership tags match. An explicit denial covers tagged resources outside the reserved name when AWS supplies the scope tag. Discovery and registry authentication can still use their separate grants. For each service, simulate the same operation with the same ownership tags on both sides of the name boundary. Require an explicit denial outside it. See [BUG-017](../BUGS.md#bug-017--worker-ownership-fallback-bypasses-a-reserved-name).

The name formats are data derived from the [AWS Service Authorization Reference](https://servicereference.us-east-1.amazonaws.com/v1/service-list.json). For a refresh, place the index as `service-list.json` and each listed service as `<service>.json` in one local directory. Run `node scripts/employee-resource-names.mjs DIRECTORY`, compare the result with the pinned file and review the new scopes alongside the protected inventory. The build itself needs no network. Check [positive and negative cases](../test/employee-ownership.test.mjs) and run the existing release check. The AWS catalog describes IAM support. It gives no assurance that a service accepts the project name length, has all dependencies or has been exercised.

### Shared account checks

1. Inventory the reserved namespaces and workloads carrying all three tags before release. Protect conflicting or unrelated resources by exact ARN. Retain the inventory on each change. Treat tags as shared employee ownership across the installation, not isolation between individual employees.
2. For direct distribution creation, include every existing CloudFront distribution ARN in the initial protected inventory and verify it at staging. AWS checks `cloudfront:CreateDistribution` on `*` and `cloudfront:TagResource` against a generated ID. Use the three ownership tags plus `perottino:edge-domain`. Keep existing distributions protected, refuse alias moves and verify the origin, certificate and DNS separately. An unrelated untagged distribution created later needs inventory protection before employees can act on it. AWS does not expose a reliable create-only condition for this dependent tagging operation.
3. Bucket policies belong only on the installation's project buckets. Preserve Block Public Access, ACL, retention and ownership controls. IAM cannot restrict the principals in a supplied bucket policy to CloudFront. Check for unintended sharing with specific external accounts.
4. Parameter Store requires the [worker-only boundary update](WORKER-BOUNDARY.md#project-parameters). Confirm the project path is unused or inventory its contents. A tag permission for creation can also tag an existing untagged name inside that reserved path. Keep the path exclusive. Never put secrets in plaintext parameters.
5. Exercise the worker role and boundary together. Require separate evidence for permitted calls, protected targets and any untested dependency. Do not claim account-wide administrator access or blanket service support.

## Employee policy families

The employee task role uses four logical policy families. [The generator](project-permissions.mjs) packs each family into one or more managed policies. IAM evaluates all inline and attached statements together with the effective permissions boundary. Attachment order has no effect.

| Family | What to verify on each change |
| --- | --- |
| `EmployeeBroadAccess` (`employee-broad-access`) | Broad discovery and service wildcards on employee workloads. Check creation, dependencies, public delivery, updates, rollback and retirement. Use service-specific conditions where AWS requires them. |
| `ProtectExistingInfrastructure` (`employee-protect-existing`) | Preserve existing and unrelated resources with ownership checks, reserved namespaces and explicit denies for protected targets. A matching workload tag must never override a protection. |
| `ProtectDNS` (`employee-protect-dns`) | Confine record writes to the delegated application zone. Block reserved and existing protected names and protect parent DNS and zone authority. |
| `ProtectPlatform` (`employee-protect-platform`) | Keep the workforce, account controls, privileged roles and credentials outside employee workload authority. Preserve only intended access to shared services. |

Set `protectedResourceArns` in the private hosted config to unique, exact ARNs of existing or platform resources that employees must never access. Match the account and region where applicable. Wildcards and duplicate entries are invalid. [The guard generator](employee-protection.mjs) expands supported children, including S3 objects, DynamoDB indexes, API Gateway routes and ECS services under a protected cluster. Check each remaining dependency separately.

These explicit denies cover reads as well as writes on matching targets. Reserve `perottino:protected=true` for the same purpose where AWS evaluates resource tags. Keep required dependencies such as the employee API and delegated zone out of an all-action deny. Use scoped permissions for shared dependencies and protect individual records separately. Discovery operations evaluated on `*` can still expose regional metadata.

For direct DNS, inventory the delegated zone and populate [`projectDns.protectedRecords`](DELIVERY.md#optional-dns-and-https). An ARN list cannot distinguish records within a hosted zone. Keep both inventories out of Git and logs. Hosted metadata contains the ARN list and employees receive the DNS reservations. Never include secrets. Review effective permissions again after any addition or change to a protected resource. The shared boundary and factory roles stay unchanged.

## What failed

At `cf0ea2b` the tests and deployed policy encoded a different operating model. The table describes the historical checks, through `3e21d09`.

| Ordinary employee action | Observed cause | Required change |
| --- | --- | --- |
| List CloudFormation stacks | The test required the grant to be absent. | Permit `cloudformation:ListStacks` on `*` in the installation region. Verify an employee can find a disposable stack. Keep edits scoped to company workloads. |
| Inspect an ECS task definition | The test expected an employee denial and a successful API call. | Give the employee `ecs:DescribeTaskDefinition` on `*` in the installation region. Verify the exact revision and its tags. Never log the definition body. |
| List records in the application zone | The worker policy granted the action. The live denial identified the permissions boundary. The simulator skipped this test without a zone ID. | Permit `route53:ListResourceRecordSets` on the delegated hosted-zone ARN through both layers. Use the installed zone ID in the DNS check. Verify a record the test created. |
| Create and update a service | The worker had explicit denies. Lifecycle tests and the simulator accepted an indirect path. | Require a direct employee call with permitted dependencies. An API call with another role is a separate result. Record any unresolvable ownership gap before enabling a write. |

The first three rows concern reads. None of those events alone proves that deployment stopped. The fourth is a separate policy finding.

At `3e21d09`, all 46 checks in the four files below passed. A separate check of the combined worker policies using the same synthetic resources found that the worker lacked stack listing and task inspection, and direct service creation and update were denied. The worker policy allowed the DNS read. The account boundary sits outside that offline model.

```sh
node --test --test-isolation=none test/project-{permissions,compute,lifecycle}.test.mjs test/smoke-release-iam.test.mjs
```

## 1. Change the authorization model across services

1. **Inventory the actual roles and restrictions.** Resolve the employee task role from the running task definition. Separately identify the ECS execution role, employee API, application runtime and any CloudFormation service roles. Record inline and attached policies, default versions and document hashes, boundaries, session restrictions, applicable organization policies, resource policies and endpoint policies. Mark unavailable evidence explicitly. Check policy size and attachment limits before rollout.
2. **Keep employee permissions independent of other projects.** Prefer an installation-specific employee boundary under platform IaC if the account permits it. Preserve the existing account safeguards. Check the deployment role and account rules for permission to attach it. When the shared boundary is mandatory, propose the smallest scoped change at its authoritative source and verify the effect on all attached roles. Never remove the boundary to make a check pass. Verify the expected boundary for each role independently.
3. **Start with broad service grants.** In [project-permissions.mjs](project-permissions.mjs) and the service modules, use service wildcards such as `ecs:*`, `lambda:*`, `dynamodb:*`, `s3:*` and `cloudformation:*` on employee-owned resource types where IAM enforces the complete ownership rule. Split discovery, creation and changes to existing resources. Add the region-wide discovery and tag-on-create dependencies each service actually requires. Do not grant unrestricted account-wide writes. Review actions with side effects on other resources, permissions management, sharing, deletion of protections and global settings separately. A supported-services list is a test inventory. Employees remain free to select their stack.
4. **Protect ownership at every stage.** Reserve workload names and ARNs after checking for existing collisions. Reuse `factory:s`, `perottino:assessment` and `perottino:purpose=project-workload`. Require request tags at creation and existing ownership for changes wherever supported. Protect those keys against removal, replacement and case variants. An employee cannot claim a pre-existing object by adding tags. Where tags are unavailable, prove isolation through an exclusive ARN, parent or delegated namespace. Never use an absent tag as ownership evidence. Inventory legacy exceptions instead of bulk retagging the account.
5. **Protect delegated authority.** Restrict role passing to bounded application roles and the matching service. Check persistent CloudFormation service roles on existing stacks, resource policies and downstream service identities. A workload must remain unable to change the platform, worker policy, trust, boundaries, unrelated credentials or out-of-scope resources. Evaluate every referenced resource as well as the primary target.

| Service group | First live exercise under the worker role |
| --- | --- |
| CloudFormation, ECR, CodeBuild, logs and CloudWatch | Discover, build, publish, inspect logs, update, roll back and remove a workload. Verify automatic log creation and cleanup dependencies. |
| ECS, EC2 networking, load balancing, ACM and Route 53 | Create an isolated network, EC2 resources, workload cluster, task revision and service. Publish HTTPS on a fresh delegated name. Independently check the live version, update it, roll back and clean up. |
| Lambda, API Gateway, SQS, SNS, EventBridge and Step Functions | Publish a function, exercise REST and API Gateway v2 endpoints, connect a queue, deliver a synthetic event, inspect the result, update and disconnect. Check a public request and a workflow invocation. |
| S3, DynamoDB, Cognito, Secrets Manager and RDS | Create, use and retire isolated data and authentication resources. Cover versioned objects, encryption, backups and deletion protection on disposable fixtures. Keep unrelated data and secret values inaccessible. |
| Remaining services and dependencies | Start with all 28 prefixes already represented in the [lifecycle reference](../test/project-lifecycle-reference.json). Compare with generated policies, published AWS actions and observed employee commands. Report each untested service or denied dependency with its evidence. |

For DNS, authorize the delegated application zone only. Scope record changes by normalized name, type and operation, including every item in a batch. Reserve validation records, delegation, zone authority and existing protected records. Reject a mixed batch if any name is protected. Exercise a fresh name and verify a disposable protected fixture stays unchanged. Listing the parent zone is unnecessary for this exercise.

## 2. Use the employee task role for application provisioning

The [employee instructions](../src/company-decisions.mjs), [tool help](../src/employee-turn.mjs), [workspace guidance](WORKSPACE.md) and [examples](RESIDENT-TOOLS.md) describe direct AWS access. During upgrades verify both images, task settings and policies. Check the worker and employee API separately. The API must have no grant, command or handler for these project operations. Preserve existing application resources.

| Operation | Direct worker verification |
| --- | --- |
| Application IAM | Confirm installed workload role ARNs and service-specific `iam:PassRole`. For custom roles verify the reserved path, ownership tags, service trust, application policy and boundary. IAM cannot validate the principal in a supplied initial trust policy. |
| ECS placement | Exercise service creation, scaling, revision changes and standalone `RunTask` under the worker role. Verify workload ownership of clusters, task definitions, service roles, network references and targets. |
| Lambda event source mappings | Check the exact queue ARN, owned function and execution role. Test creation and tagging, invocation, updates and removal. Check that unrelated mappings are protected, including untagged ones. Test foreign dependencies using disposable fixtures only. |

### Shared-account limits

Removing the employee API's provisioning path changes where ownership checks happen. IAM enforces the available resource and condition keys. The worker must verify the remaining references before writing. This change alone does not establish isolation in a shared account.

- A new application role carries the installation's designated boundary and runtime policy. Those controls do not constrain the initial trust principal. Check the trust document, reserved role path, service-specific role name and ownership tags. A tag-on-create grant that allows absent ownership keys could also authorize tagging an existing untagged role under that path.
- For Lambda, a mapping creation request can target an owned function and still reference an unrelated queue. The worker can tag only mappings that already carry all four ownership and integration tags. Lambda can require `lambda:TagResource` before those tags exist. That request is indistinguishable from claiming an unrelated untagged mapping, so the direct tag-on-create check remains open. Verify the result under the real worker role before relying on creation.

- `ListStacks` exposes regional stack summaries. `DescribeTaskDefinition` exposes regional task details including literal environment values. Neither read supports narrowing the grant to a workload ARN. Accept the metadata scope under the owner's discovery requirement, check for sensitive plaintext before rollout, and keep secret values in managed secret stores. Report any actual conflict separately.
- ECS documents `ecs:subnet` on service creation and update. It does not provide equivalent conditions for every security group or target group reference. Check the current service authorization tables and validate behavior using isolated, disposable resources. An ARN check on an owned service alone is insufficient.
- AWS authorizes `ecs:DeregisterTaskDefinition` on `*`. `ecs:DeleteTaskDefinitions` supports revision ARNs. The former can affect unrelated revisions. Check the effective worker boundary and report any blocked retirement.
- For any unresolved write, document the exact action, missing AWS control, protected resource at risk and narrowest viable alternative. Keep the direct requirement open. Leave changes to account boundaries or risk tolerance to the owner.

## 3. Detect permission regressions

The [employee requirements](../test/employee-access-requirements.json) describe the expected behavior. Each case identifies the caller, ordinary operation, target, expected result, required protections and evidence. These requirements guide tests and grant no permissions.

| Example requirement ID | Passing evidence | Failure that must remain visible |
| --- | --- | --- |
| `worker.cfn.list` | Worker lists a stack through AWS. | Looking up one known stack succeeds while listing fails. |
| `worker.ecs.inspect` | Worker reads the fixture revision and verifies its tags. | Only an operator can read it. |
| `worker.dns.list` | Worker lists the delegated zone and finds the fixture. | Missing zone input, a boundary denial or only a successful DNS lookup. |
| `worker.ecs.service` | Worker creates and updates the owned service and verifies the deployed change. | Only registration succeeds or a different principal deploys. |
| `protect.existing` | Attempts against disposable protected fixtures fail for authorization reasons and state stays unchanged. | Mutations succeed, or the request merely failed validation. |

- **Compare expected and effective permissions.** Review changes to callers, grants, conditions, protections and exceptions together. Keep regression cases for removed reads, explicit denies, missing DNS configuration and substitutions of another role for the employee.
- **Test the real task role.** Use [smoke-release-iam.mjs](../scripts/smoke-release-iam.mjs) and [prove-project.mjs](../scripts/prove-project.mjs). Launch a disposable task with the candidate worker image, role, network and boundary, without an operator credential or employee API capability. Verify caller identity, role ID, release, task definition, image digest, policy and boundary versions. Run the standard AWS tools shipped in the image. Keep operator setup and cleanup results separate. An independent test role provisions the protected fixtures and verifies their state. The employee role makes the calls that should fail. Never direct destructive tests at real protected resources.
- **Verify the full lifecycle.** Create an isolated fixture, inspect it through normal discovery, exercise it externally, update, roll back, recover from a failed deployment and remove it. Verify final disappearance or record asynchronous cleanup as pending. Check unrelated fixtures for unchanged state and resources for ongoing charges. Include infrastructure control dependencies, employee tag changes and out-of-scope references. Execute live tests only within the authorized disposable scope.
- **Require positive evidence.** Report direct success, expected protection, approved exception, failure and unverified separately. Missing, stale, skipped or inconclusive required evidence blocks the affected readiness claim. A live result can resolve an inconclusive simulation for the exact case and policy version. Investigate contradictions. A fallback never erases a failed direct case. Publish the scope of any partial result.
- **Keep the owner in control.** A failed check or denial never automatically pauses or resets an employee.

## 4. Rollout and operating evidence

1. Compare the current and proposed access for each role. Describe the effects of new permissions, lost capabilities and exceptions. Keep rollback artifacts for policies, roles, boundaries, instructions and worker images.
2. Test the affected paths in an authorized disposable environment. Record which employee, API and operator calls succeeded. Recheck affected results when policies, roles, boundaries, endpoints, images or account settings change. Investigate any change to protected resources and keep rollback within the authorized scope.
3. Connect [Activity](TELEMETRY.md) to each requirement. Capture redacted command identity, employee, turn, principal, operation, target class, region, timestamp, AWS request ID when available, denial reason, retry, recovery and customer impact. Correlate CloudTrail when available. Count distinct AWS requests separately from shell exits. Never collect credentials, raw definitions or private reasoning. Keep sensitive evidence private. Add every newly observed denial of an intended operation to a regression case before closing it.

**Definition of done.** A fresh operator can reproduce the result from the repository and authorized private release records. Every required case has current evidence. Discovery works from the actual worker. Applications are publicly reachable, updatable, recoverable and removable within the reported scope. Protected fixtures remain unchanged. Approved exceptions are named, independently tested and visible. A successful product demo, an aggregate test count or a clean simulation cannot establish these facts alone.

## AWS references

- [CloudFormation authorization](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awscloudformation.html) · [ECS authorization](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonelasticcontainerservice.html)
- [Route 53 authorization](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonroute53.html) · [Lambda authorization](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awslambda.html)
- [Permissions boundaries](https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_boundaries.html) · [Policy simulator limitations](https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_testing-policies.html)

## Verification procedure for the implementation

The [requirements](../test/employee-access-requirements.json) describe the eleven initial direct operations and protection tests. The broader [lifecycle reference](PROJECT-LIFECYCLE.md) also tests identity policies offline. Neither test file grants runtime permissions. Use the [worker boundary and discovery migration](WORKER-BOUNDARY.md) to review the two IAM layers independently. On a running installation the additive discovery template deliberately omits the new application roles, worker environment and write changes.

Run the comparison against private exports of the previous and proposed releases. Each file contains the CloudFormation template, employee managed policies and obligations from that release. Review all added and removed permissions, conditions, protected requirements, inline grants and delegated identities. Review any new broad configuration read for sensitive literals before rollout, including ECS task definitions and Lambda configuration.

```sh
node scripts/compare-employee-access.mjs --before "$BEFORE" --after "$AFTER" --output "$REPORT"
node --test test/employee-access-gate.test.mjs test/smoke-release-iam.test.mjs test/prove-native.test.mjs
```

### Checking the actual installation offline

Run `node scripts/check-employee-capabilities.mjs` for the representative installation or pass `--snapshot <private-export.json>` to check one release. Use the comparison export described above. For a generated platform table name, supply `physical.State` from the matching live stack. Preserve the original document key order for content-addressed policies. If an archive sorted the keys, rebuild the original documents from that exact revision and verify deep equality and all attachment hashes before using them.

Each row names an operation, expected decision and identity-policy result. The default command fails on **any** unmet requirement. Use `--report` to list known shared-account gaps separately from regressions. Missing expected grants, a broadened grant without evidence of isolation, and invalid snapshots still fail. Both modes exclude boundaries, resource policies, organization policies and live service behavior. Run the installation check before making a readiness claim. A representative configuration can include capabilities the live installation has yet to enable.

### Optional local verification

The [operator proof guide](EMPLOYEE-PROOF.md) explains how to check a private capture for five direct reads, a public HTTPS application lifecycle or the full set of requirements. Each result applies only to the operations and identities observed. A successful read cannot establish write access. A denied write to one protected fixture cannot establish other protections.

### Remaining limits

Employees can pass installation-provided workload roles directly. When using separate service roles, verify both trust and allowed operations. Some network references in an ECS placement, queue references in a Lambda mapping and global revision deregistration require additional scrutiny. Keep any missing evidence visible in the result.

Direct DNS requires a reviewed child zone and effective worker boundary. Check active legacy stacks, reserve all pre-existing names and remove the worker’s legacy DNS pass-role grant when enabling direct writes. The discovery migration changes no record. A protected account or an active company never gets reset as a response to a failed check.

## Live discovery migration

On 18 December 2026 the installation kept runtime `cf0ea2b`. The scoped migration from `0106034` installed a separate employee-only permissions boundary and a standalone CloudFormation policy with six missing regional reads. The existing account boundary retained its exact default version and document. Only the employee role was attached to the reviewed new boundary. All ten previous managed policies, the original inline policy and the role trust were compared with the pre-change inventory. No employee task was replaced. DNS records were read only.

A standalone Fargate task used the existing task definition, deployed image, employee role, subnets and security group. It launched a bounded AWS CLI read check with no employee assignment or model execution. Operator verification checked the STS role ID and session, ECS task identity, image, exit status and the original six task identities. The task stopped with exit code zero.

| Direct action | Verified observation |
| --- | --- |
| `cloudformation:ListStacks` | Returned the exact new discovery stack ID. |
| `ecs:DescribeTaskDefinition` | Returned the exact deployed worker revision and role. |
| `route53:ListResourceRecordSets` | Found the existing application CNAME in the delegated child zone. |
| `iam:GetRole` twice | Exact service-linked role ARNs for ECS and Elastic Load Balancing matched. |

The five reads establish discovery on that installation. Check write access, lifecycle operations and protections separately.

**Continuity.** Preserve the employee boundary in the private `workerPermissionsBoundaryArn` setting and check the live role against CloudFormation. Follow the [discovery removal procedure](WORKER-BOUNDARY.md) after the permanent policy covers the reads. Never attach the employee-specific boundary to another role.

## Live public application check

On 18 December 2026 a single standalone Fargate task on release `9bc89cc` ran for 6 minutes 11 seconds using the deployed employee task role. The company stayed suspended. No employee, inference call, DNS change, shared IAM change or customer account was needed.

| Direct action | Verified observation |
| --- | --- |
| Publish | CloudFormation created a Lambda URL, its two permissions, a function, a log group and a DynamoDB table. A public HTTPS GET returned 200. |
| Update | The same URL served the new version. |
| Roll back | A deliberately incorrect Lambda code hash failed publication. CloudFormation restored the second version and the same URL returned 200 again. |
| Confirm each request | For all three responses the worker matched the Lambda request ID to a consistent DynamoDB read and a CloudWatch log event. |
| Exercise isolation | The employee received `AccessDeniedException` on a synthetic write to the separate protected table. The operator verified its ID, tags and empty contents before deletion. |
| Remove | The worker deleted its stack and confirmed absence. The deployment role independently verified all six deletions, the absent function, URL, log group and table, and zero running or pending tasks. The operator also removed the empty protection table. |

The capture passed `delivery`. It lacked the evidence for the broader `promote` check. This result covers the deployed release only. The private capture includes the identity and resource bindings. The public record omits ARNs, tokens, links, request IDs and table names.

### Employee access review

Review the employee's direct path on every relevant update. Use the [standing instructions](../AGENTS.md#employee-autonomy) and check what the employee actually receives in its task environment, inline policies, attached policies and permissions boundary. Compare against a current installation export. Keep live service responses separate from offline results. A successful call using an operator or helper role covers that role alone.

A historical offline rehearsal on 18 December compared the deployed `9bc89cc` export with the candidate at `5ece6ac`. Of 119 modeled checks, 13 were unmet in the deployed identity policy, ten in the candidate with unchanged configuration and three with placement and native DNS enabled. These figures predate removal of the infrastructure commands. They exclude boundaries, resource policies, organization policies and live service behavior.

| Direct operation | Branch behavior and remaining evidence |
| --- | --- |
| ECS service creation, scale, revision update and standalone task launch | [Direct placement](DELIVERY.md#direct-ecs-placement) supports AWS calls with matching workload names and ownership. The code includes tag-on-create permissions and inspection of owned Express services. Verify the referenced network resources and actual worker calls. |
| Application DNS | [Upgrade the dedicated worker boundary](WORKER-BOUNDARY.md) after checking the current role, original and live policies, delegated zone, protected records and old CloudFormation stacks. Verify creation, propagation, changes and removal on a new disposable record. Existing records and parent DNS stay protected. |
| ECS revision deregistration | AWS evaluates `ecs:DeregisterTaskDefinition` against all revisions. Granting it directly would also cover unrelated task definitions. Deletion of an inactive owned revision is a different permission. Keep retirement open in the shared account. |
| Lambda mapping creation and tagging | Check the worker's direct creation grant, the function's queue access and the tag-on-create dependency. Report any exposure of unrelated mappings even when the owned queue works. This issue is specific to event source mappings. Ordinary function deployment and public URLs use separate grants. |

A new run needs current employee-role evidence for the paths it exercises. Keep proof of each successful action tied to its caller, release and policy versions.
