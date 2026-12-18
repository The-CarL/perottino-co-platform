# Employee application permission checks

The [lifecycle tests](../test/project-lifecycle.test.mjs) exercise representative AWS operations from provisioning through teardown. They run entirely offline with synthetic identifiers. The worker tests use the combined project inline grant and packed managed policies. The employee API, shared Lambda runtime, generated application role and DNS service role are each evaluated separately. Every allowed step has a negative control, using an unrelated namespace, different ownership, an invalid dependency or a different region.

```sh
node --test test/project-{lifecycle,permissions,compute,ecs,data,events,services}.test.mjs
```

The [employee access gate](EMPLOYEE-AWS-ACCESS.md) requires direct employee evidence. A lifecycle test covering the employee API or deployment role cannot satisfy the corresponding native requirement.

## What the tests cover

| Path | Operations and dependencies covered |
| --- | --- |
| Fargate | Scoped role, repository upload and runtime pull, log groups, task registration, placement checks, service change, drain checks, deregistration, deletion and cluster cleanup |
| Network | VPC, subnets, internet gateway, route associations, security groups, instance launch inputs, load balancers, listeners, target registration, detachment and cleanup |
| Public endpoints | Lambda version and URL controls, REST API paths, stack rollback, child-zone stack and record scope, inspection of shared certificates and invalidation of approved distributions |
| Data | DynamoDB backup deletion, S3 upload cancellation and version removal, app secrets, EFS access points, Aurora Express writer and cluster operations without a final snapshot |
| Accounts | Cognito pool, client and domain actions, including the tag authorization needed to preserve ownership during a pool update |
| Messaging | Queue and function ownership, subscription and mapping removal, custom event bus and rule targets, Step Functions execution stop |
| Other application services | CodeBuild, Kinesis shards, S3 Vectors, metrics, alarms, dashboards and schema changes on an already tagged AppSync API |

The [IAM fixture](../test/project-lifecycle-reference.json) records the AWS action and resource combinations exercised by these scenarios. It includes 304 distinct IAM actions across 28 service prefixes. The [test helper](../test/project-lifecycle-iam.mjs) rejects unfamiliar pairs. For example, the ECS service authorizes `DeregisterTaskDefinition` on `*` and `DeleteTaskDefinitions` on a revision ARN. A successful simulation of deletion alone misses a prerequisite. The employee API must validate the revision and check current references before submitting deregistration. The employee task has no direct global grant.

Two other wildcard actions have similar scope limitations. EventBridge `ListRules` and Kinesis `UpdateShardCount` have no resource type. Direct global grants for these actions are absent. For a known rule, the suite checks `DescribeRule` and `ListTargetsByRule`. For a provisioned stream, it checks `SplitShard` and `MergeShards`.

## Checking the reference

Use the [AWS Service Authorization Reference](https://docs.aws.amazon.com/service-authorization/latest/reference/reference.html) when adding a case. Identify the caller, resource types, conditions and the dependent actions actually used by that workflow. Add each exercised ARN format and action to the fixture. Keep a negative case for the protected resource and include the rollback or removal prerequisites.

The optional check below downloads only public AWS service reference documents to a temporary directory. It compares each recorded pair with the published action and resource tables. It uses no credentials. Review any changes before updating the fixture.

```sh
set -eu
reference=$(mktemp -d)
for service in $(node -p "Object.keys(require('./test/project-lifecycle-reference.json')).join(' ')")
do
  curl -fsS --max-time 30 "https://servicereference.us-east-1.amazonaws.com/v1/$service/$service.json" \
    -o "$reference/$service.json"
done
PROJECT_AWS_REFERENCE_DIR="$reference" node --test test/project-lifecycle.test.mjs
```

## What still needs live evidence

These are identity-policy assertions on modeled contexts. They do not execute a stateful deployment, discover all dependencies, prove tag propagation, or include the account's permission boundary, service control policies or resource policies. The caller supplies representative values. For example, the Fargate task listing check represents the documented container-instance resource type with an ID wildcard and an explicit cluster condition. The namespace metrics check omits the optional dataset. Shared resources and generated IDs still require ownership checks. Employees share the application's installation namespace.

Check account-level prerequisites separately. The employee IAM grant excludes service-linked role creation. ECS and load balancing rely on existing service-linked roles. The [Aurora Express prerequisites](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/CHAP_GettingStartedAurora.AuroraPostgreSQL.ExpressConfig.html#CHAP_GettingStartedAurora.AuroraPostgreSQL.ExpressConfig.Prerequisites) also list this IAM action. Confirm RDS setup before relying on Express.

Before claiming a hosted result, verify the deployed documents and [run the IAM checks](DELIVERY.md#policy-capacity-and-rollout). Record any missing simulator context separately. For an approved disposable workload, capture the actual role, action, target, region, request ID and outcome for each phase. Verify service health and the disappearance of retired resources independently. A simulation or an accepted deletion request alone cannot establish those outcomes. Follow the [deployment check](DELIVERY.md#operator-deployment-check) and [cleanup scope](ASSESSMENT-RESET.md) for live work.

## Effective authorization after deployment

Use the [release smoke command](DELIVERY.md#policy-capacity-and-rollout) on the exact hosted revision. Simulate task registration, employee and API role passing, cluster and service tagging, service placement, inventory, retirement and deletion as separate actions. Treat missing or conflicting boundary detail for an expected allow as incomplete. Record unrelated-resource controls with missing context separately from a verified deny. Retain the response counts and exception categories privately.

For an ECS retirement, the employee API verifies an exact tagged revision with a project execution role. It checks project references within a bounded inventory of 32 calls and 10 seconds. It refuses a revision without a verifiable execution role or when the inventory cannot finish. Retain those revisions for operator reconciliation. Keep service-linked role lookup failures separate from confirmed service creation failures. Check the DNS role separately from the employee’s direct discovery rights.
