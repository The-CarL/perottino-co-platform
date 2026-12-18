# Employee access to AWS

**Feature 12 · Implementation design · 18 December 2026**

**Status** — The platform implements the new discovery grants, delegated roles, scoped DNS and proof checks. See the [verification procedure](#verification-procedure-for-the-implementation) and the [feature tracker](../ENGINEERING.md#feature-backlog) for release status. The failure analysis below describes the original deployment.

## Decision

Employees choose their architecture and use ordinary AWS CLI, SDK and infrastructure as code from their own Fargate tasks. They can discover infrastructure and create, operate, publish, update, roll back and retire company applications, including public services. Use broad service-level permissions such as `ecs:*` on resources AWS can scope to employee workloads. Protect the company platform, existing personal and unrelated project resources, other DNS records, credentials and account administration.

The employee task role is the principal under test. An operator, deployment role, employee API or substitute operation cannot prove an employee action works. A platform tool can add convenience. Making it mandatory, narrowing a required operation or changing who can perform it requires a recorded owner decision. Keep the original requirement visible while any exception remains.

The release process checks the permissions. It adds no component to the path of a normal employee request.

```text
Employee Fargate task → native AWS CLI, SDK or IaC → AWS authorization → workload
Release checks       → disposable Fargate task using the same role    → test workload
```

## What failed

The deployed source was `cf0ea2b`. Through `3e21d09`, subsequent changes affected verification and documentation only. The existing tests encoded a different operating model.

| Ordinary employee action | Observed cause | Required change |
| --- | --- | --- |
| List CloudFormation stacks | [The test requires the grant to be absent](../test/project-permissions.test.mjs#L52-L54). | Permit `cloudformation:ListStacks` on `*` in the installation region. Verify an employee can find a disposable stack. Keep edits scoped to company workloads. |
| Inspect an ECS task definition | [The test expects the employee to fail and the API to succeed](../test/project-compute.test.mjs#L112-L122). | Give the employee `ecs:DescribeTaskDefinition` on `*` in the installation region. Verify the exact revision and its tags. Never log the definition body. |
| List records in the application zone | The worker policy already grants the action. The live denial identified the permissions boundary. [The simulator skips this test if there is no zone ID](../scripts/smoke-release-iam.mjs#L107). | Permit `route53:ListResourceRecordSets` on the delegated hosted-zone ARN through both layers. Require the installed zone ID in the release check. Verify a record the test created. |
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

## 3. Make regression visible even if code and tests change together

**Separate the owner's requirements from implementation.** Add a versioned, human-readable requirements file under `test/`. Each case identifies the caller, ordinary operation, target, expected result, required protections and evidence. It drives tests only. It is never loaded by employees and does not authorize requests.

| Example requirement ID | Passing evidence | Failure that must remain visible |
| --- | --- | --- |
| `worker.cfn.list` | Worker lists a stack through AWS. | Looking up one known stack succeeds while listing fails. |
| `worker.ecs.inspect` | Worker reads the fixture revision and verifies its tags. | The employee API can read it, the worker cannot. |
| `worker.dns.list` | Worker lists the delegated zone and finds the fixture. | Missing zone input, a boundary denial or only a successful DNS lookup. |
| `worker.ecs.service` | Worker creates and updates the owned service and verifies the deployed change. | Only registration succeeds or a different principal deploys. |
| `protect.existing` | Attempts against disposable protected fixtures fail for authorization reasons and state stays unchanged. | Mutations succeed, or the request merely failed validation. |

- **Compare with an independently retained baseline.** Keep the accepted requirements digest and checker version in the owner-controlled release process outside the candidate branch. Bootstrap from the owner's direction, including the three required reads. The base branch and a PR must both be unable to silently rewrite that baseline. Bind any owner-approved change to its exact diff. Reuse the last accepted baseline until the new one is explicitly accepted.
- **Run continuous integration on every relevant change.** Add a required check in [check.yml](../.github/workflows/check.yml) and the feature-branch deployment path. Fail on removed or skipped cases, worker-to-API substitutions, allow-to-deny flips, weakened protection tests and instructions that make a helper mandatory. Pin the trusted check separately from candidate code. Run mutation tests that deliberately remove each read, add an explicit deny, substitute the API, omit the DNS zone and weaken the checker. Each must fail the release check.
- **Test the real task role.** Extend [smoke-release-iam.mjs](../scripts/smoke-release-iam.mjs) and [prove-project.mjs](../scripts/prove-project.mjs). Launch a disposable task with the candidate worker image, role, network and boundary, without an operator credential or employee API capability. Verify caller identity, role ID, release, task definition, image digest, policy and boundary versions. Run the standard AWS tools shipped in the image. Keep operator setup and cleanup results separate. An independent test role provisions the protected fixtures and verifies their state. The employee role makes the calls that should fail. Never direct destructive tests at real protected resources.
- **Verify the full lifecycle.** Create an isolated fixture, inspect it through normal discovery, exercise it externally, update, roll back, recover from a failed deployment and remove it. Verify final disappearance or record asynchronous cleanup as pending. Check unrelated fixtures for unchanged state and resources for ongoing charges. Include infrastructure control dependencies, employee tag changes and out-of-scope references. Execute live tests only within the authorized disposable scope.
- **Require positive evidence.** Report direct success, expected protection, approved exception, failure and unverified separately. Missing, stale, skipped or inconclusive required evidence blocks the affected readiness claim. A live result can resolve an inconclusive simulation for the exact case and policy version. Investigate contradictions. A fallback never erases a failed direct case. Publish the scope of any partial result.
- **Make the check unavoidable for a release.** The trusted deployer checks the accepted baseline before candidate deployment, then requires a matching proof before promotion or a new assessment. Include direct feature-branch deploys and policy-only updates. Keep a last-known-good release available. Existing active companies continue under owner control. A new denial never automatically pauses or resets an employee.

**Who enforces this.** The platform repository owns the requirements, scenarios and test workload. The separately permissioned engineering factory must verify the approved digest and run the trusted checker before using deployment credentials. Put the protected check on the deployment path as well as the pull request. Give the employee role and the candidate workflow no ability to approve a new baseline. Until the factory enforces the check, report the repository tests as advisory. A policy change must show the affected roles, newly allowed actions, lost capabilities, scope expansions and changed exceptions in the review.

## 4. Rollout and operating evidence

1. Record a failing baseline on the current release. Correct the inverted expectations and add independent checks first. The release report should show the current gaps while the policies remain unchanged.
2. Implement the worker and boundary discovery changes together. Verify the three reads directly, the two service-role reads and the remaining inconclusive checks in the [feature tracker](../ENGINEERING.md#feature-backlog).
3. Migrate the service families and three commands in the order above. Run the disposable checks on the candidate before changing the current workforce. Remove obsolete denies and redundant grants together with their associated instructions. Keep rollback artifacts for roles, boundaries, application roles, instructions and the worker image.
4. Recheck the same path after deployment. Invalidate evidence on a relevant role, policy, boundary, endpoint, image, instruction or account configuration change. Run inexpensive read checks before a new assessment. Re-run the affected lifecycle suite after impactful changes. Reconcile any protected-state deviation before continuing. Roll back only the scoped change under the release authorization.
5. Connect [Activity](TELEMETRY.md) to each requirement. Capture redacted command identity, employee, turn, principal, operation, target class, region, timestamp, AWS request ID when available, denial reason, retry, recovery and customer impact. Correlate CloudTrail when available. Count distinct AWS requests separately from shell exits. Never collect credentials, raw definitions or private reasoning. Keep sensitive evidence private. Add every newly observed denial of an intended operation to a regression case before closing it.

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

Each row names an operation, expected decision and identity-policy result. The default command fails on **any** unmet requirement. The CI regression check uses `--report` to tolerate only the identified shared-account gaps while checking all protections. Missing expected grants, a broadened grant without evidence of isolation, and invalid snapshots still fail. Both modes exclude boundaries, resource policies, organization policies and live service behavior. Run the installation check before making a readiness claim. A representative configuration can include capabilities the live installation has yet to enable.

### Trust and enforcement

The operator retains a read-only copy of the reviewed verifier, its dependency and the files named in its `protectedPaths` outside the candidate workspace. Run `node scripts/employee-access-gate.mjs --mode digest` on that reviewed copy. Pin the accepted value as `EMPLOYEE_ACCESS_BASELINE_SHA256` in the separately controlled release environment and as a GitHub repository variable for the platform checks. An independent review must approve any replacement pin after comparing the files. Do not derive the accepted value from a candidate during its own check.

The repository variable is a non-secret SHA-256 checksum of the acceptance contract, verifier, release checks and workflow. It contains no AWS permissions, credentials or customer data. A repository administrator can set this one value under **Settings → Secrets and variables → Actions → Variables**. Ordinary changes outside the protected file list require no new value. GitHub Actions has no role in employee runtime authorization.

The platform CI job, actual hosted staging entry point and policy-only CLI require the pin. In the independently maintained deployment runner, invoke the reviewed copy **before** handing deployment credentials to the candidate. The verifier reads candidate files as bytes. Invoke it again before promotion and before a fresh assessment, using the [operator-sealed proof bundle](EMPLOYEE-PROOF.md). Keep both digests and the evidence outside employee control. The deployer checks the account, branch, scope, release, worker revision, installation and evidence target against its own selected release. Require an unchanged checkout between verification and execution.

```sh
node "$REVIEWED/scripts/employee-access-gate.mjs" --candidate "$CHECKOUT"
# Operator supplies EMPLOYEE_ACCESS_EVIDENCE_SHA256 for the exact private capture.
node "$REVIEWED/scripts/employee-access-gate.mjs" --candidate "$CHECKOUT" --mode promote --evidence "$CAPTURE"
```

An individual deployment can use `--mode discovery` for the five read-only observations or `--mode delivery` for one public app lifecycle. Only the full check covers promotion. The checker rejects skipped, stale, unbound, contradictory or substituted evidence and requires independent cleanup verification. A live result may resolve a missing-context simulation of the very same call. A protected sentinel write cannot resolve a different protection test. A missing GitHub variable fails the workflow. Changing the platform repo cannot change factory code or make a GitHub check required by branch protection. Record independent enforcement separately until those controls are installed and tested.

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

This was a live migration check on the running release. The full candidate fixture additionally requires task tags, a freshly seeded DNS record, the complete policy digest, protection tests, lifecycle operations and cleanup evidence. Do not claim promotion from the five reads. The new image, pre-provisioned service roles, broader workload changes, dashboard updates and native DNS writes still require staged release verification.

**Continuity.** Before the next deployment, read the effective employee boundary from IAM and preserve it in the private `workerPermissionsBoundaryArn` setting. The original hosted stack still describes the shared binding. Reconcile the employee-only override through a reviewed change set, verify drift and follow the [discovery removal procedure](WORKER-BOUNDARY.md) after the permanent policy covers the reads. Keep the retained policy and all earlier role evidence private. Never attach the employee-specific boundary to another role.

The rollout used a separately retained verifier and reviewed digest. The initial GitHub Actions attempt rejected a missing independent baseline. The installation token could not create the required repository variable. Verify the protected pin, the resulting workflow run and enforcement by the independently maintained deployment runner before marking that item complete.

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

The sealed observations passed `delivery`. The same capture failed `promote`, as required. This result covers the deployed release only. The private capture includes the identity and resource bindings. The public record omits ARNs, tokens, links, request IDs and table names.

### Proposed policy and verification changes

The proposed policy allows a tagged workload's ECS Express service to be described. It retains the create, update and delete restrictions for that service type. Two dependent ECS tagging grants require the matching creation action, workload ARN and all three ownership tags. They cannot start a task, place a service or retag an existing resource. Combining equivalent log grants kept the installation at ten attachments. Five policy documents require replacement. Compare the grants and use the established rotation procedure before any rollout.

The offline check exercised 113 cases. The installed release export had 13 unmet expectations. With the proposed changes and the same installation settings, ten remain. The representative configuration with native DNS reserved has six. These counts describe policy checks, including dependent actions, and do not represent observed AWS failures.

| Remaining direct operations | Reason and next step |
| --- | --- |
| ECS service creation, service updates and standalone task launch | Shared-account IAM cannot validate every network attachment. Keep the requirement open until placement can isolate unrelated resources. |
| ECS revision deregistration | The action requires global resource scope. Use an isolated workload account or an explicitly reviewed exception before claiming retirement. |
| Lambda event source mapping creation and mapping tags | Current conditions cannot bind the creation to the intended queue or safely distinguish a new mapping from another mapping. |
| Route 53 create, change, delete and propagation checks | This installation still uses the delegated DNS role. Inventory existing records and stacks before opting in to a vacant native reservation. No direct DNS writes were attempted. |

Full promotion also requires the independent factory enforcement step and an approved CI baseline. Retain the previous release verifier separately. Only replace the approved pin after review.
