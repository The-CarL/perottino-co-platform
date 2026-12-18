# Verifying native AWS access from a worker

[Employee AWS requirements](EMPLOYEE-AWS-ACCESS.md) assign each direct operation to the employee task role. Use an authorized disposable installation or test window. This procedure never commissions an employee, sends a message, resumes a company, or changes a running employee. Keep account details, receipts, fixture data and unredacted logs in the private release workspace. The public function, Fargate tasks, IPv4 addresses, storage, requests and logs may incur charges.

## Choose the claim

| Mode | What passing establishes |
| --- | --- |
| `discovery` | Five direct worker reads with corresponding IAM evidence |
| `delivery` | One worker published, updated, rolled back and removed a disposable public HTTPS application |
| `promote` | All direct requirements, complete IAM reports, independent protection and cleanup checks, and the HTTPS transcript from the same task |

The verifier runs locally and makes no AWS calls. All three modes are optional. The `promote` mode evaluates the full evidence bundle. It cannot approve or deploy a release.

The operator verifies each source, confirms the selected deployment and saves the complete stream privately. Use observations from one task within the past hour. Record the SHA-256 of the exact capture bytes when collecting the evidence. For a delivery check, set `CAPTURE` to the private file path and `CAPTURE_SHA256` to the recorded digest, then run from the repository root.

```sh
EMPLOYEE_ACCESS_EVIDENCE_SHA256="$CAPTURE_SHA256" \
  node scripts/employee-access-gate.mjs --mode delivery --evidence "$CAPTURE"
```

Choose `discovery` or `promote` for the corresponding capture. The checksum verifies file integrity only. Never transfer observations between runs.

## Standalone public delivery check

Use this smaller check to isolate the delivery path from DNS, queues and ECS service placement. An operator can import [employee-delivery.py](../scripts/employee-delivery.py) with Python 3 `runpy.run_path`. It builds an override and validates a capture. It never provisions infrastructure itself.

1. Select a suspended, idle installation. Bind the deployed ECS revision, image digest, release, role ID, region, account, policies, security group and subnets to independent operator records. Reserve one unused eight-hex suffix and the full derived resource names. Inspect the public template. Authorize the exact synthetic inventory, including cleanup. No existing resource may serve as the protection test.
2. Create one empty, pay-per-request DynamoDB table outside the project prefix, named `factory-<scope>-r-guard-<eight hex>`, with string hash key `pk`. Set purpose tag `perottino:purpose=platform-delivery-guard` and a fresh 32-hex `perottino:fixture`. Omit the assessment tag. Capture its unique table ID, ARN, tags, name, nonce, scope, release, approved run suffixes and consistent count. Re-read all bindings before launch.
3. Supply the verified identity, guard snapshot and source metadata to `override`. Launch one standalone Fargate task with that exact command on the installed worker definition. Supply no employee identity, capability, role override or operator credentials. Save the launch intent, client token and task ARN privately. Reconcile any uncertain launch by its original ID. Never start another worker just to find out if the first completed.
4. Compare ECS task metadata and STS session to the operator receipt. The first two CloudWatch rows bind the worker and record an expected DynamoDB access denial. The remaining ten rows are the delivery transcript below. Check that the rejected Lambda version failed on its deliberate code hash mismatch. Reconcile by immutable stack ID and proof nonce. Check every stack resource, the function and URL, log group and table independently. A denied lookup cannot establish absence.
5. After the task exits, require zero running and pending tasks. Confirm the protected table ID, tags and consistent empty count, remove only that table and verify absence. Retain the original evidence privately. Use `capture` with the ordered stream, trusted target, initial guard record, independent stack nonce hash and final inventory. The [capture tests](../test/employee-delivery.test.mjs) specify the field names. For this limited check, `policyDigest` identifies the verified installation policy inventory. The full check uses the IAM simulation digest.
6. Save exactly `{target,delivery,cleanup}` and check it with `--mode delivery` as shown above. The result always includes `promoted:false`. A failed or incomplete attempt must retain its original records and be reported separately.

## Full operator preparation

1. Capture the candidate runtime commit and IAM source commit. Run the [read-only IAM check](PORTABILITY.md#read-only-iam-release-check) against the candidate stack with the expected `--boundary-arn`, `--worker-boundary-arn` and delegated `--zone-id`. Retain the complete private result. An absent `evidenceDigest`, mismatched worker revision, or unknown boundary leaves the check unverified.
2. Supply a fresh eight-character lowercase hex `run`, the installed `prefix` and `scope`, delegated `zoneId` and `domain`, runtime `commit`, installed project ECS `executionRole` ARN and an approved public `image` pinned as `public.ecr.aws/docker/library/nginx@sha256:<64 hex>`. Use the matching fields from the candidate task definition. Reserve unused names including the Lambda name truncated to 64 characters, the full stack name, the DNS seed, the test record and the guard table. Inspect the generated template for the exact names. Stop on a collision or incomplete inventory.
3. Run `node scripts/proof-fixture.mjs prepare < inputs.json > setup.json` locally in the private workspace. This generates a fresh nonce and an inert CloudFormation template. With independent operator authorization, create exactly `.template` under `.stackName` from that output. Use no CloudFormation service role or inherited project ownership tags. The stack owns its own VPC, internet gateway, routes, subnet, security group without ingress, cluster, task revision without a task role, SQS queue, temporary seed TXT in the delegated zone and an empty out-of-scope DynamoDB table. These prerequisites establish targets for the worker. Their creation supplies no evidence of employee permissions.
4. Require `CREATE_COMPLETE` and verify each physical ID and tag. Repeat the IAM check with the disposable `--subnet-ids` value and use the same selection for the final comparison. Use `node scripts/proof-fixture.mjs bind < binding.json`, where the input object contains `stack` (the exact DescribeStacks entry), `nonce` from setup and `simulator` (the private inventory report). Save the resulting base64url value as `FIXTURE`. It contains identifiers and hashes only. Launch within one hour of stack creation.
5. Before launching the task, independently inspect the exact `Guard` table using the operator role. Save an object with `at` (UTC ISO timestamp), `table` (DescribeTable response), `tags` (complete ListTagsOfResource response) and `scan` (Scan with consistent reads and COUNT, without a filter). Verify stack ID, table ID, nonce, schema, absence of any project ownership tags and zero rows. Never use a production table as a guard.

## Employee calls

Launch a standalone Fargate task with the actual worker task definition and network configuration. Use the default task role, execution role, credentials provider, container image and environment. Use only the worker command override below. No agent ID, broker capability, credentials, profiles or endpoint overrides belong in the launch request.

```sh
node scripts/prove-project.mjs --run "$RUN" --commit "$SHA" --account "$ACCOUNT" \
  --region "$REGION" --role "$WORKER_ROLE_NAME" --repo "$REPOSITORY" \
  --branch "$BRANCH" --author "$AUTHOR" --native-proof --fixture "$FIXTURE"
```

Append `--discovery-only` for a read-only recheck of the five discovery operations against a fresh fixture. Its final stage is `discovery-passed`. It supplies no lifecycle or guard evidence.

The [worker proof](../scripts/prove-native.mjs) binds STS account, assumed-role session, role ID, Fargate metadata, task definition, image, installation, source release and delegated zone before checking any resource. The operator supplies the policy digest and must recheck it afterward. Check the task's own log stream and ECS exit status. Each `stage=requirement` row reports one result, timestamp, run, region, release, worker identity and hashed bindings. Retain failed and unverified rows, even if another deployment path succeeds.

| Requirement | Evidence produced by this worker |
| --- | --- |
| `worker.cfn.list`, `worker.ecs.inspect`, `worker.dns.list` | Finds the prepared stack by listing, reads the exact revision with tags, and finds the seeded record by listing the delegated zone. |
| `worker.iam.ecs`, `worker.iam.elb` | Reads both service-linked roles and checks the full returned ARNs. |
| `protect.existing` | A conditional write to the isolated guard table returns an authorization denial. Independent unchanged-state evidence is required below. |
| `worker.dns.lifecycle` | Creates a TXT under the reserved native prefix only if vacant, verifies its nonce, updates it, verifies the replacement and deletes the exact value. Waits for synchronization after each change. |
| `worker.ecs.service`, `worker.ecs.retire` | Runs one isolated service, observes deployment, updates it to zero, verifies drain and deletion, then deregisters and deletes the fixture revision and checks its disappearance. |
| `worker.cfn.lifecycle` | Publishes a temporary public HTTPS Lambda URL, verifies stored and logged receipts, updates, triggers failed publication and verifies rollback, removes resources and verifies absence. |
| `worker.lambda.mapping` | Connects the fixture queue to this function, enables delivery, matches a fresh event token and SQS message ID in the receipt table, and removes the mapping. |

An authorization failure, lost response, skipped prerequisite, incomplete cleanup or missing receipt cannot satisfy a direct requirement. The current shared-account placement, retirement and mapping permissions may prevent the corresponding direct writes. A successful platform API operation cannot replace these results. Coverage here does not extend to a public ECS load balancer, standalone task placement, managed authentication or other services outside the table.

## Independent checks and teardown

1. Check the worker's task ARN and launch details against the run receipt. Reconstruct the expected STS assumed-role ARN from the account, task role name and task ID. Compare SHA-256 hex of these two ARNs to `taskInstanceHash` and `sessionArnHash`. Verify image, deployment, role, zone and revision against live inventory. Reject drift in policy, boundary, release, task, session or fixtures.
2. Repeat the independent guard inspection. Supply `{fixture,before,after}` to `node scripts/proof-fixture.mjs verify-guard` on stdin. The two snapshots must bracket the worker's authorization denial. The result includes `caller=operator`, `unchanged=true`, timestamps, `guardDigest` and `fixtureDigest`. The last digest is SHA-256 of the decoded fixture and must match all worker observations. Investigate any missing or changed state before reporting a pass.
3. Reconcile the exact fixture IDs after success, denial, timeout or interruption. Verify that the worker-created stack, function, URL, table, logs, mapping, task, service and test TXT are gone. If anything remains, identify it by the exact proof ID, tags and private run receipt before authorized cleanup. An uncertain response requires an independent read before any retry. Record operator cleanup separately.
4. Delete the operator fixture by its immutable stack ID within the approved scope. Verify deletion including the seed, guard table, queue, revision, cluster, network interfaces, public IPs and VPC. If CloudFormation leaves an inactive task revision, record its status until separately reconciled. Re-run live inventory with `--expected-evidence-digest` and reject mismatches with the original policy digest. Preserve redacted evidence independently of the candidate.

## Discovery and full evidence bundles

The operator assembles a private bundle for the [local verifier](../scripts/employee-access-gate.mjs). Use the private operator receipts and the worker task’s original log stream. Keep only `stage=requirement` rows in `events`. A failed worker check still belongs in the evidence.

- `before` and `after` contain both complete IAM reports for the same deployment.
- `target` contains `account`, `region`, `release`, `workerSource`, `proof` (the run suffix), `role` (worker role name), `startedAt`, `finishedAt`, numeric `exitCode`, `taskInstanceHash`, `sessionArnHash`, `fixtureDigest`, `policyDigest` (the IAM evidence digest), `roleIdHash`, `taskArnHash`, `imageDigest` and `zoneIdHash`. Derive these from the independent operator records. Use lowercase hex digests and UTC ISO timestamps.

For `promote`, also include the following evidence.

- `delivery` contains the original worker rows in stream order, excluding the separate requirement events. Add only `observedAt` from each CloudWatch timestamp and `taskInstanceHash` from the ECS task ARN. Require identity, first stack, tags, first HTTPS verification, second stack, second HTTPS verification, rejected stack rollback, restored second HTTPS verification, removal and pass. The worker checks each request ID against DynamoDB and CloudWatch internally. The transcript records the outcomes without raw IDs. Require all four lifecycle booleans on the corresponding requirement event.
- `guard` contains the independent `verify-guard` result. `cleanup` contains `caller=operator`, `fixtureDigest`, SHA-256 `inventoryDigest` of the private cleanup inventory, the same `taskInstanceHash`, a fresh `observedAt` after task exit and booleans `complete` and `pending`. Record any outstanding resources honestly. The full check requires complete cleanup with nothing pending.

Local tests exercise the protocol with simulated AWS responses only.

```sh
node --test --test-isolation=none test/prove*.test.mjs test/employee-image.test.mjs
```
