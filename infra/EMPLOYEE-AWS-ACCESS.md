# Employee access to AWS

**Feature 12 · Implementation design · 18 December 2026**

**Status** — The platform implements the new discovery grants, delegated roles, scoped DNS and proof checks. See the [verification procedure](#verification-procedure-for-the-implementation) and the [feature tracker](../ENGINEERING.md#feature-backlog) for release status. The failure analysis below describes the original deployment.

## Decision

Employees choose their architecture and use ordinary AWS CLI, SDK and infrastructure as code from their own Fargate tasks. They can discover infrastructure and create, operate, publish, update, roll back and retire company applications, including public services. Use broad service-level permissions such as `ecs:*` on resources AWS can scope to employee workloads. Protect the company platform, existing personal and unrelated project resources, other DNS records, credentials and account administration.

The employee task role is the principal under test. An operator, deployment role, employee API or substitute operation cannot prove an employee action works. A platform tool can add convenience. Making it mandatory, narrowing a required operation or changing who can perform it requires a recorded owner decision. Keep the original requirement visible while any exception remains.

An operator can test permissions separately on a disposable Fargate task with the same employee role. Ordinary employee requests go directly to AWS.

## What failed

The deployed source was `cf0ea2b`. Through `3e21d09`, subsequent changes affected verification and documentation only. The existing tests encoded a different operating model.

| Ordinary employee action | Observed cause | Required change |
| --- | --- | --- |
| List CloudFormation stacks | [The test requires the grant to be absent](../test/project-permissions.test.mjs#L52-L54). | Permit `cloudformation:ListStacks` on `*` in the installation region. Verify an employee can find a disposable stack. Keep edits scoped to company workloads. |
| Inspect an ECS task definition | [The test expects the employee to fail and the API to succeed](../test/project-compute.test.mjs#L112-L122). | Give the employee `ecs:DescribeTaskDefinition` on `*` in the installation region. Verify the exact revision and its tags. Never log the definition body. |
| List records in the application zone | The worker policy already grants the action. The live denial identified the permissions boundary. [The simulator skips this test if there is no zone ID](../scripts/smoke-release-iam.mjs#L107). | Permit `route53:ListResourceRecordSets` on the delegated hosted-zone ARN through both layers. Use the installed zone ID in the DNS check. Verify a record the test created. |
| Create and update a service | [The worker has explicit denies](project-compute.mjs#L112-L129). [Lifecycle tests](../test/project-lifecycle.test.mjs#L135-L142) and [the simulator](../scripts/smoke-release-iam.mjs#L150-L178) accept the indirect path. | Require a direct employee call with permitted dependencies. An API call with another role is a separate result. Record any unresolvable ownership gap before enabling a write. |

The first three rows concern reads. None of those events alone proves that deployment stopped. The fourth is a separate policy finding.

At `3e21d09`, all 46 checks in the four files below passed. A separate check of the combined worker policies using the same synthetic resources found that the worker lacked stack listing and task inspection, and direct service creation and update were denied. The worker policy allowed the DNS read. The account boundary sits outside that offline model.

```sh
node --test --test-isolation=none test/project-{permissions,compute,lifecycle}.test.mjs test/smoke-release-iam.test.mjs
```

## 1. Change the authorization model across services

1. **Inventory the actual roles and restrictions.** Resolve the employee task role from the running task definition. Separately identify the ECS execution role, employee API, application runtime and any CloudFormation service roles. Record inline and attached policies, default versions and document hashes, boundaries, session restrictions, applicable organization policies, resource policies and endpoint policies. Mark unavailable evidence explicitly. Check policy size and attachment limits before rollout.
2. **Keep employee permissions independent of other projects.** Prefer an installation-specific employee boundary under platform IaC if the account permits it. Preserve the existing account safeguards. Check the deployment role and account rules for permission to attach it. When the shared boundary is mandatory, propose the smallest scoped change at its authoritative source and verify the effect on all attached roles. Never remove the boundary to make a check pass. The current simulator expects identical boundary ARNs for three roles. Replace that assumption with explicit expected bindings per role.
3. **Start with broad service grants.** In [project-permissions.mjs](project-permissions.mjs) and the service modules, use service wildcards such as `ecs:*`, `lambda:*`, `dynamodb:*`, `s3:*` and `cloudformation:*` on employee-owned resource types where IAM enforces the complete ownership rule. Split discovery, creation and changes to existing resources. Add the region-wide discovery and tag-on-create dependencies each service actually requires. Do not grant unrestricted account-wide writes. Review actions with side effects on other resources, permissions management, sharing, deletion of protections and global settings separately. A supported-services list is a test inventory. Employees remain free to select their stack.
4. **Protect ownership at every stage.** Reserve workload names and ARNs after checking for existing collisions. Reuse `factory:s`, `perottino:assessment` and `perottino:purpose=project-workload`. Require request tags at creation and existing ownership for changes wherever supported. Protect those keys against removal, replacement and case variants. An employee cannot claim a pre-existing object by adding tags. Where tags are unavailable, prove isolation through an exclusive ARN, parent or delegated namespace. Never use an absent tag as ownership evidence. Inventory legacy exceptions instead of bulk retagging the account.
5. **Protect delegated authority.** Restrict role passing to bounded application roles and the matching service. Check persistent CloudFormation service roles on existing stacks, resource policies and downstream service identities. A workload must remain unable to change the platform, worker policy, trust, boundaries, unrelated credentials or out-of-scope resources. Evaluate every referenced resource as well as the primary target.

| Service group | First live exercise under the worker role |
| --- | --- |
| CloudFormation, ECR, CodeBuild, logs and CloudWatch | Discover, build, publish, inspect logs, update, roll back and remove a workload. Verify automatic log creation and cleanup dependencies. |
| ECS, EC2 networking, load balancing, ACM and Route 53 | Create an isolated network, workload cluster, task revision and service. Publish HTTPS on a fresh delegated name. Independently check the live version, update it, roll back and clean up. |
| Lambda, API Gateway, SQS, SNS, EventBridge and Step Functions | Publish a function, connect a queue, deliver a synthetic event, inspect the result, update and disconnect. Check a public request and a workflow invocation. |
| S3, DynamoDB, Cognito, Secrets Manager and supported databases | Create, use and retire isolated data and authentication resources. Cover versioned objects, encryption, backups and deletion protection on disposable fixtures. Keep unrelated data and secret values inaccessible. |
| Remaining services and dependencies | Start with all 28 prefixes already represented in the [lifecycle reference](../test/project-lifecycle-reference.json). Compare with generated policies, published AWS actions and observed employee commands. Report each untested service or denied dependency with its evidence. |

For DNS, authorize the delegated application zone only. Scope record changes by normalized name, type and operation, including every item in a batch. Reserve validation records, delegation, zone authority and existing protected records. Use a newly allocated subdomain for tests. Listing the parent zone is unnecessary for this exercise.

## 2. Remove mandatory infrastructure commands where ownership can be enforced

Change [employee instructions](../src/company-decisions.mjs#L208-L212), [tool help](../src/employee-turn.mjs), [workspace guidance](WORKSPACE.md) and [examples](RESIDENT-TOOLS.md) in the same release as the policies. Keep existing working deployments intact while validating replacements. Remove obsolete API permissions, handlers and prompt dependencies only after existing consumers migrate.

| Current command | Proposed replacement and limit |
| --- | --- |
| `application.role` | Provision workload roles through installation IaC for ECS execution, application tasks, Lambda, CodeBuild and Step Functions. Publish discoverable role ARNs. Limit `iam:PassRole` by exact role and service. Separate scopes where applications need isolation. Verify the ECS and load balancer service-linked role lookups. A boundary alone cannot validate a newly supplied trust policy. Record custom role creation separately if a safe native path is unavailable. |
| `application.ecs` | Replace blanket direct service denies with grants for owned services, clusters, task revisions, permitted subnets and bounded role passing wherever all affected resources are protected. Test foreign security groups, target groups, networks and service roles separately. Test standalone `RunTask` separately. A service placement check does not establish standalone task safety. |
| `application.mapping` | Test native Lambda mapping management with an owned function, owned mapping and execution role restricted to the intended queue. Prove a foreign queue cannot be attached or consumed. The documented create operation exposes a function condition but lacks a source-queue condition. A successful own-queue test alone cannot retire this check. |

**Shared-account limits to resolve before migration**

- `ListStacks` exposes regional stack summaries. `DescribeTaskDefinition` exposes regional task details including literal environment values. Neither read supports narrowing the grant to a workload ARN. Accept the metadata scope under the owner's discovery requirement, check for sensitive plaintext before rollout, and keep secret values in managed secret stores. Report any actual conflict separately.
- ECS documents `ecs:subnet` on service creation and update. It does not provide equivalent conditions for every security group or target group reference. Check the current service authorization tables and validate behavior using isolated, disposable resources. An ARN check on an owned service alone is insufficient.
- AWS authorizes `ecs:DeregisterTaskDefinition` on `*`. `ecs:DeleteTaskDefinitions` supports revision ARNs. The former can affect unrelated revisions. Keep unrestricted deregistration unavailable in this shared account. The existing checked retirement path is a candidate for a narrowly documented exception and its last recorded boundary check failed. Do not claim that native retirement works.
- For any unresolved write, document the exact action, missing AWS control, protected resource at risk, and narrowest viable alternative. Leave the requirement open. An already working exception can preserve continuity during migration. Only an explicit owner decision can make it a standing exception. Never introduce a new mandatory proxy or weaken isolation without that decision. A future dedicated account changes the analysis, and is not a prerequisite for the direct reads or scoped grants above.

## 3. Detect permission regressions

The [employee requirements](../test/employee-access-requirements.json) describe the expected behavior. Each case identifies the caller, ordinary operation, target, expected result, required protections and evidence. These requirements guide tests and grant no permissions.

| Example requirement ID | Passing evidence | Failure that must remain visible |
| --- | --- | --- |
| `worker.cfn.list` | Worker lists a stack through AWS. | Looking up one known stack succeeds while listing fails. |
| `worker.ecs.inspect` | Worker reads the fixture revision and verifies its tags. | The employee API can read it, the worker cannot. |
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

The employee can use installation-provided workload roles directly. Existing APIs remain available for current consumers. Direct ECS service placement still lacks IAM conditions for all referenced groups and targets. Standalone task placement also lacks complete subnet controls. AWS authorizes revision deregistration on a global resource. Creating a Lambda event source mapping cannot be scoped to an exact source queue through its documented IAM conditions. The simulator keeps the native requirement visible in each case. No new mandatory infrastructure service was introduced.

Native DNS writes are opt-in at installation after checking for existing records and legacy stacks. Reserve an unused delegated prefix and, optionally, vacant exact aliases for creation only. Do not take over an occupied alias during migration. The discovery migration changes no record. A protected account or an active company never gets reset as a response to a failed check.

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

The 18 December offline rehearsal used the installed configuration, retained policy snapshots and the worker template for `9bc89cc`. It checked 119 employee requests and protections. The installed identity policies had 13 unmet expectations. The branch with the same configuration had ten. Enabling direct placement and native DNS in the candidate reduced that to three. These counts describe the worker identity policy. They exclude live permissions boundaries, service checks, organization policies and resource policies.

| Direct operation | Branch behavior and remaining evidence |
| --- | --- |
| ECS service creation, scale, revision update and standalone task launch | [Direct placement](DELIVERY.md#direct-ecs-placement) supports AWS calls with matching workload names and ownership. The code includes tag-on-create permissions and inspection of owned Express services. Verify the installation decision, referenced network resources and actual worker calls. |
| Application DNS | [Upgrade the dedicated worker boundary](WORKER-BOUNDARY.md) after checking the current role, original and live policies, delegated zone, reservations and old CloudFormation stacks. Verify creation, propagation, changes and removal on a disposable reserved record. Existing records and parent DNS stay protected. |
| ECS revision deregistration | AWS evaluates `ecs:DeregisterTaskDefinition` against all revisions. Granting it directly would also cover unrelated task definitions. Deletion of an inactive owned revision is a different permission. Keep retirement open in the shared account. |
| Lambda mapping creation and tagging | IAM can check the destination function on creation. The source queue is outside that check. A wildcard `lambda:TagResource` grant for new mapping UUIDs could claim an existing untagged mapping. Keep both direct checks open. This limitation concerns event source mappings. Ordinary function deployment and public URLs have separate grants. |

A new run needs current employee-role evidence for the paths it exercises. Never report the entire permission set verified from one public URL test, a partial diagnostic, the optional employee API or an earlier release.
