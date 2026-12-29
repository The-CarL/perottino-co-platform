# Release into a target AWS account

The release runner builds the images and prepares the CloudFormation change set. The owner needs no development machine. The active hosted stack uses a managed HTTPS API, Lambda functions, DynamoDB, EventBridge and one standalone Fargate task per active employee. The target supplies its own account, public subnet, permissions boundary and Bedrock access. [Architecture, cost and recovery](HOSTED.md)

## Select the target

Use a reviewed source revision and a scoped AWS commercial-region deployment identity. Confirm its account and region with STS before creating resources. Use a private copy of the [provenance example](example-provenance.json) and retain the original creation metadata on updates. The derived scope is the project UUID, a hyphen and the environment name. Supply the complete resulting tag set, including `factory:s`, as a private CloudFormation JSON array of `Key` and `Value` records. Stack and function names, model access, browser availability and image digests are specific to the target.

Select public IPv4 subnets in the specified VPC with working DNS and an internet-gateway default route. Fargate assigns a temporary public IPv4 address to the running task for ECR, Bedrock and permitted outbound requests. Its security group has no inbound rules. The API, factory and employee broker use the Lambda-managed network. A resident uses the broker for company records and AgentCore Browser. It invokes Bedrock with its scoped task role. The standard API Gateway HTTPS URL works without a custom domain, hosted zone, certificate, load balancer or NAT gateway.

Bedrock Runtime authorizes each Responses API request against both the inference target and the account's regional default project. The worker role grants invocation on the configured profile and destination models. Its separate `bedrock:InvokeModel` grant on `arn:aws:bedrock:<region>:<account>:project/default` has a `bedrock:ModelArn` condition matching the exact profile. The template derives the default project ARN from the target account and region. [AWS Responses API permissions](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-responses-api.html#bedrock-mantle-responses-runtime)

For a Marketplace-backed model, have a subscription-authorized account operator activate the model in the destination account. When a live model-access test is requested after activation, use a fresh conversation for the native worker reply. AWS can allow initial requests while its background subscription is pending, so one successful response can precede a later access denial. Keep Marketplace subscription permissions with the operator. [Bedrock model access](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html)

### Optional application DNS

Omit `projectDns` by default. To enable it, first [install and verify the child zone](project-dns/README.md) in the target account. Use the resulting receipt’s `projectDns` object with `domain` and `zoneId` in the private hosted configuration. The domain must equal `apps.` followed by the configured `mailDomain`. For direct DNS, inventory every existing name, set [`projectDns.protectedRecords`](DELIVERY.md#optional-dns-and-https) and verify the worker boundary. The legacy DNS role is unavailable to employees in this mode. Retain the operator installation and its receipts across platform upgrades and employee resets. Never reuse another account’s zone ID. The automated DNS installer expects the parent and child zones in the same account. When moving only the application to a dedicated account, use its AWS endpoint until the parent-zone operator has arranged a separate delegation. CloudFront certificates remain in `us-east-1` even if the application runs elsewhere.

Before handing the installation to employees, use the [native worker proof](EMPLOYEE-PROOF.md) to find the operator's DNS fixture and verify direct record changes on a vacant test name. Check the zone after cleanup. `scripts/prove-dns.mjs` separately tests the legacy CloudFormation role. For a custom hostname, [provision the shared certificate](DELIVERY.md#shared-wildcard-certificate) once in the target account. After issuance, include its `certificateArn` in `projectDns`. An HTTPS endpoint with the matching alias is also required.

### Optional project-owned network

If the target has no suitable shared network, create a separate stack from the [pilot network template](pilot-network.yaml). Set `AvailabilityZoneA` and `AvailabilityZoneB` to distinct standard AZ names in the target account and region. Use an unused, aligned RFC 1918 `VpcCidr` of size /22. The default `10.230.0.0/22` produces `10.230.0.0/23` and `10.230.2.0/23`, each with 507 assignable addresses. The stack creates one internet gateway and a shared public route. The employee factory explicitly requests a public IPv4 address when it starts each task. This network requires no NAT gateway, load balancer or public DNS changes.

Pass the complete project provenance through the stack’s `--tags` option at creation and on updates. CloudFormation propagates stack tags to taggable VPC, gateway, subnet and route-table resources. After `CREATE_COMPLETE`, record the stack outputs privately. Set `vpcId` to `VpcId` and `publicSubnetIds` to [`PublicSubnetA`, `PublicSubnetB`] in the hosted configuration. Preserve these CIDR and zone inputs across releases while employees use the network.

## Bootstrap once per target

| Template | What it provisions |
| --- | --- |
| [Runtime bootstrap](runtime-bootstrap.yaml) | An immutable ECR repository, a private versioned release-template bucket and an empty Secrets Manager slot for the owner verifier. |
| [Deployment credentials](#prepare-credentials-and-the-hosted-assembly) | The release command prepares retained Secrets Manager entries for [shared checkout](PAYMENT-METHODS.md#hosted-lifecycle), [GitHub writes and independent reviews](PROJECTS.md#git-credentials). The owner supplies credentials separately. |

### Choose names before provisioning

Use a distinct project UUID and environment combination per installation in the same account. Keep the full scope in IAM paths, names protected by the factory and provenance tags. A readable prefix such as `perottino-co-dev` identifies the installation on labels and ordinary resource names. Set `RESOURCE_NAME_PREFIX` to a unique slug of up to 32 characters and use it for `resourceNamePrefix` in hosted configuration and `ResourceNamePrefix` on the bootstrap, network and mail stacks. The Git credential stack can be shared separately.

On a fresh release runner install the locked dependencies with `npm ci` under Node 24. Set `FACTORY_SCOPED_NAMES` and the hosted boolean `factoryScopedNames` according to the deployment role. Compute the raw CloudFormation parameter once with the command below and pass the same result to the bootstrap and [inbound mail](INBOUND-EMAIL.md) stacks. Staging verifies the bootstrap parameters before publishing policies or uploading the template.

| Hosted setting | Environment | Raw `FactoryScopedNames` | Names |
| --- | --- | --- | --- |
| `false` | 1–32 characters | `false` | Readable prefix. Supply an explicit prefix when `perottino-co-<environment>` would exceed 32 characters. |
| `true` | 1–3 characters, e.g. `dev` | `true` | Original guarded names, including `factory-<scope>-r-owner-console`. |
| `true` | 4–7 characters, e.g. `prod` or `staging` | `compact` | Exact same guarded prefix with shorter purpose names, e.g. `factory-<scope>-r-console`. The raw mail bucket uses that prefix and the first eight hex digits of its stack UUID. |

Lambda allows 64 characters and S3 allows 63. A guarded seven-character environment leaves four characters after `factory-<scope>-r-work-` for project Lambda names, and three characters after the service code for custom application roles. When a name is occupied, inspect its full ARN, tags, service trust and role ID. Choose a different name for a new role. Prefer a short environment for large guarded installations. For longer names choose a shorter environment identifier before creating the installation or use readable names where the deployment role permits them. Keep the original settings for existing resources. Changing an installation’s scope or name mode can replace resources.

Use a distinct stack for each template. The bootstrap stack name ends in `-release-bootstrap`. Set `ExistingDeployment=false` for a fresh target or keep `true` for a deployment that predates descriptive naming. The fresh release bucket uses `<prefix>-release-templates-<suffix>` with 12 hex digits from the stack UUID. For an existing installation use an UPDATE change set against the stack that owns the resources and inspect replacement actions before applying it.

```sh
TEMPLATE_NAMING=$(node infra/naming.mjs "$PROJECT_SCOPE" "$FACTORY_SCOPED_NAMES" "$RESOURCE_NAME_PREFIX") || exit 1
aws cloudformation create-stack --region "$AWS_REGION" --stack-name "$BOOTSTRAP_STACK" \
  --template-body file://infra/runtime-bootstrap.yaml --enable-termination-protection \
  --parameters "ParameterKey=ProjectScope,ParameterValue=$PROJECT_SCOPE" \
    "ParameterKey=ResourceNamePrefix,ParameterValue=$RESOURCE_NAME_PREFIX" \
    "ParameterKey=ExistingDeployment,ParameterValue=false" \
    "ParameterKey=FactoryScopedNames,ParameterValue=$TEMPLATE_NAMING" \
  --tags file://"$PRIVATE_TAG_FILE"
aws cloudformation wait stack-create-complete --region "$AWS_REGION" --stack-name "$BOOTSTRAP_STACK"
aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name "$BOOTSTRAP_STACK" --query 'Stacks[0].Outputs'
```

Before initializing owner access, check the owner slot's version metadata. For a new installation, use the owner setup command with a temporary protected `DATA_DIR` and a password supplied on stdin. Save the resulting `owner.json` as the bootstrap `OwnerSecretArn`'s value from a protected file. This JSON contains only `username` and the salted Argon2id `passwordHash`. Preserve existing secrets across ordinary releases. Set `projectsRepository` to the GitHub `owner/name` for employee work. A public projects repository publishes the committed code and PRs publicly. [Projects and handoffs](PROJECTS.md)

## Publish and synthesize

Run the [publisher](../scripts/publish-images.sh) with Git, AWS CLI v2 and Docker Buildx on the release runner. It verifies the destination account and registry, publishes Linux x86_64 worker and Lambda images from the selected commit, and prints the destination manifest digests. Account for ECR storage when retaining older images for rollback. Use a system-installed Buildx plugin and the default engine or an explicit `DOCKER_HOST`. For a TLS-intercepting build environment the public trust certificate can be supplied through `BUILD_CA_FILE`.

```sh
TARGET_ACCOUNT="$DESTINATION_ACCOUNT" AWS_REGION="$DESTINATION_REGION" \
  BOOTSTRAP_STACK="$BOOTSTRAP_STACK" bash scripts/publish-images.sh > "$PRIVATE_IMAGES_JSON"
```

Fill the private hosted configuration with `workerImage` and `lambdaImage` from the publisher, the owner secret ARN, matching subnet and role configuration, and the permitted model and browser resources. See [the synthetic example](example-hosted.json). The release runner needs permission to push to the specific ECR repository. The deployer needs scoped creation rights for the resources in the synthesized template, including `iam:PassRole` for the declared roles. Prepare the ECS service-linked role in accounts that restrict AWS service-linked role creation.

### Prepare credentials and the hosted assembly

For a fresh target, omit `projectsGitSecretArn` and `projectsGitReviewerSecretArn` from the private config, including when adapting the synthetic example. For an existing installation preserve both full ARNs from its credential stack, including the original shared paths if used. Keep the same project scope and naming settings on rebuilds.

Run this on the release runner with the target AWS identity. It needs identity and stack inspection, stack creation for missing resources, and Secrets Manager metadata and version listing. Allow creation and tagging for new slots and initial version writes and stage promotion for empty writer and checkout entries. No credential value reads are necessary. The paths below are examples of private locations outside the checkout.

```sh
umask 077
PRIVATE_ASSEMBLY=/private/hosted
npm run deploy:credentials -- --config /private/config.json --provenance /private/provenance.json --outdir /private/hosted
```

This command checks the account and region, provisions missing retained secrets through CloudFormation and inspects version metadata without reading credential values. It initializes only versionless checkout and writer secrets. It preserves owner versions on retries and rebuilds. Keep real values out of source, configuration, templates, command arguments and release receipts.

| Entry | Default path | First deployment |
| --- | --- | --- |
| Shared checkout | `/factory/<scope>/projects/finance/checkout` | Editable blank card JSON. The owner can replace it with a restricted provider token. |
| GitHub writer | `/<prefix>/github/pat` | Plaintext `REPLACE_WITH_GITHUB_PAT`. The hosted template omits writer access while this placeholder is current. |
| GitHub reviewer | `/<prefix>/github/reviewer` | No initial value. The owner enrolls the GitHub App separately. |

Here `<prefix>` is `resourceNamePrefix` or `perottino-co-<environment>`. The command emits `/private/hosted/Hosted.template.json`. Continue with the [reviewed hosted change set](#review-and-execute-the-change-set) below. To enable Git, the owner creates a [repository-scoped PAT](PROJECTS.md#git-credentials) on GitHub and replaces the entire writer placeholder in Secrets Manager. Rerun the same command and deploy the regenerated hosted assembly. A current version alone cannot establish that GitHub accepts the token or that a payment method works.

Use `npm run synth:hosted` for offline inspection and tests only. It synthesizes the literal config and skips live credential provisioning and placeholder checks.

## Review and execute the change set

The hosted template exceeds CloudFormation’s 51,200-byte inline limit. The release stager verifies the assembly target, source tags, pinned images, caller identity, bootstrap stack and the private bucket’s versioning and public-access configuration. It conditionally writes `releases/<source-sha>/<template-sha256>/Hosted.template.json`, verifies the S3 checksum and version, and prints the exact HTTPS URL used for the change set. A retry with identical bytes reuses the stored object version. CloudFormation accepts up to 1 MiB using `TemplateURL`. [CreateChangeSet](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_CreateChangeSet.html) · [Conditional S3 writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)

For an existing release bootstrap, target its recorded stack name and set `ExistingDeployment=true` to preserve the enrolled repository, bucket and owner verifier. Update bootstrap before functions so ECR can authorize the previous and new function ARNs during replacement. Use the matching `existingDeployment` hosted setting and inspect the stack change sets for storage replacement or changes to public endpoints. Read `ReleaseTemplateBucketName` from the bootstrap outputs. The staging identity needs `sts:GetCallerIdentity`, `cloudformation:DescribeStacks`, and `s3:GetBucketLocation`, `s3:GetBucketTagging`, `s3:GetBucketVersioning` and `s3:GetBucketPublicAccessBlock` on that bucket. Limit `s3:PutObject`, `s3:PutObjectTagging`, `s3:GetObject` and `s3:GetObjectVersion` to its `releases/*` prefix. The identity used by CloudFormation must be able to fetch the pinned template. The bootstrap provisioner additionally needs the S3 bucket configuration and policy actions declared in the template. The release bucket is reserved for the platform deployment identity. Before upgrading a release with the former shared site or temporary-queue services, inventory its published projects and queue consumers. [Project migration](DELIVERY.md#upgrading-an-existing-company)

Before staging, review [the exclusive workload namespace and employee policy grants](DELIVERY.md#shared-account-permissions). Check the destination’s managed-policy quota against the full attachment count. Rebuild `protectedResourceArns` for that account, including the target platform. Use an assumed role with scoped IAM policy creation, tagging and readback permissions. Staging creates missing content-addressed policies in the selected project path. CloudFormation attaches the worker policies to the employee role. Check the separate application runtime policy ARN and application boundary ARN in the worker environment. Keep the runtime policy off the worker itself. Verify the employee API holds no project provisioning grants. Check the policy ARNs in the private receipt against the change set. When retiring a platform include those documents and any older unattached versions in the reviewed inventory.

If this release changes the physical name of the factory behind an existing `ResidentCompany`, follow the four-phase [resident upgrade](#upgrade-a-hosted-stack-that-already-has-resident-employees) before executing a hosted change set. Use AWS CLI v2 with conditional S3 PutObject support, Node 24 and the verified release identity. Set the source revision to the 40-character commit recorded in `factory:last-source-commit`. Match the bootstrap scope and hosted naming settings. Set `EXISTING_DEPLOYMENT` to `true` for an upgrade from the earlier naming scheme. Save the receipt in the private release inventory.

```bash
naming_args=(--resource-name-prefix "$RESOURCE_NAME_PREFIX")
if [[ "$FACTORY_SCOPED_NAMES" == true ]]; then naming_args+=(--factory-scoped-names); fi
if [[ "${EXISTING_DEPLOYMENT:-false}" == true ]]; then naming_args+=(--existing-deployment); fi
TEMPLATE_URL=$(node scripts/stage-hosted-template.mjs "${naming_args[@]}" \
  --assembly "$PRIVATE_ASSEMBLY" --account "$DESTINATION_ACCOUNT" --region "$AWS_REGION" \
  --scope "$PROJECT_SCOPE" --source "$SOURCE_SHA" --bootstrap-stack "$BOOTSTRAP_STACK" \
  --receipt "$PRIVATE_RELEASE_DIR/hosted-template-receipt.json") || exit 1
aws cloudformation create-change-set --region "$AWS_REGION" --stack-name "$HOSTED_STACK" \
  --change-set-name "$RELEASE_ID" --change-set-type "$CHANGE_TYPE" \
  --client-token "$RELEASE_ID" --template-url "$TEMPLATE_URL" \
  --capabilities CAPABILITY_NAMED_IAM --tags file://"$PRIVATE_TAG_FILE"
aws cloudformation wait change-set-create-complete --region "$AWS_REGION" \
  --stack-name "$HOSTED_STACK" --change-set-name "$RELEASE_ID"
aws cloudformation describe-change-set --region "$AWS_REGION" \
  --stack-name "$HOSTED_STACK" --change-set-name "$RELEASE_ID"
```

Choose `CREATE` for a fresh stack and `UPDATE` for an existing one. Read `HOSTED_STACK` from `artifacts.Hosted.properties.stackName` in the assembly manifest. Review IAM permissions, source attribution and replacement of retained resources before executing the named change set. Wait for stack completion and enable termination protection. Retain the private target parameters, template receipt, both image digests and stack ID. V2 conversations, work and audit records live under the `V2#` namespace. An upgrade from the pre-V2 pilot needs a separately verified migration to include earlier messages, notes, goals and leases in V2 views.

Verify the existing roster, owner login, deployed image digests and expected resident heartbeats after the update. For a separately requested live work test, start a fresh V2 conversation and a new goal identified by that run. For an installation built on the older single-host SQLite design, preserve its data and suspended work, test a separate import and rehearse rollback before switching traffic.

### Read-only IAM release check

Run the [IAM release check](../scripts/smoke-release-iam.mjs) from an approved operator session after deployment and before a live assessment. Use Node 24 and AWS CLI v2. Obtain the target, 40-character deployment SHA, expected permissions boundary ARNs and delegated zone ID from the approved installation records. Use the installation boundary as the worker boundary unless the employee has a dedicated one. Keep the report private.

The operator needs `sts:GetCallerIdentity`, `cloudformation:DescribeStacks`, `cloudformation:ListStackResources`, `ecs:DescribeTaskDefinition`, `iam:GetRole`, `iam:ListAttachedRolePolicies`, `iam:ListRolePolicies`, `iam:GetRolePolicy`, `iam:GetPolicy`, `iam:GetPolicyVersion` and `iam:SimulatePrincipalPolicy`. All calls are read-only.

```sh
umask 077
node scripts/smoke-release-iam.mjs --account "$DESTINATION_ACCOUNT" --region "$AWS_REGION" \
  --scope "$PROJECT_SCOPE" --stack "$HOSTED_STACK" --release "$SOURCE_SHA" \
  --boundary-arn "$INSTALLATION_BOUNDARY_ARN" --worker-boundary-arn "$WORKER_BOUNDARY_ARN" \
  --zone-id "$CHILD_ZONE_ID" \
  > "$PRIVATE_RELEASE_DIR/iam-release.json"
```

Use `--worker-source` only for the full SHA of a separate worker policy update. The `--api-boundary-arn` and `--runtime-boundary-arn` options override the expected installation boundary for those principals only. Missing boundary or zone inputs leave affected cases unverified. Installations without a delegated zone cannot claim child-zone coverage.

The check binds the stack, scope, release tags, worker image digest, active task definition, runtime and execution roles, employee API, project Lambda role and installed service roles. It verifies the worker’s environment against those identities. It records hashes of identifiers, trust documents, inline policies, permissions boundaries and managed policies with their default version IDs. It repeats the inventory after simulation and discards the report on drift. Rerun with `--expected-evidence-digest` and the recorded `evidenceDigest` to compare the same deployment before and after the [native worker proof](EMPLOYEE-PROOF.md). A null digest cannot bind a proof.

Requests include verified role tags, principal and transport context, the service’s endpoint region and relevant resource context. Supply one `--subnet-ids` argument per approved fixture subnet for ECS service probes. Without that input the service probe uses a synthetic subnet. The separate `RunTask` case omits that service-only condition.

Inspect employee and application runtime paths independently. The employee checks include regional stack listing and task inspection, service-linked role reads, child DNS listing and lifecycle, CloudFormation recovery, ECS placement, mapping management and resource protections. An account-wide denial on `ecs:DeregisterTaskDefinition` protects unrelated revisions but also prevents retirement of an owned revision. Keep any unresolved operation visible even when setup, discovery or cleanup by another identity succeeds.

| Exit | Meaning |
| --- | --- |
| `0` | Every simulated requirement matched and had complete evidence. The open native retirement requirement prevents this result today. |
| `1` | Target verification failed or at least one decision differed from expectations. |
| `2` | A required read was unavailable or the simulator returned incomplete evidence. |

Inspect `results` for each action. `boundary` records the simulator’s permissions-boundary decision when supplied. `unreported` means that detail was absent. Missing context keys are listed under `missing` and classified as incomplete. Resolve missing evidence before treating an apparent denial as a policy defect. If there are both mismatches and incomplete cases, the exit code is 1 and the report counts both.

IAM can report missing keys for unrelated services on an implicit denial. Keep that result incomplete. Reconcile separately by listing every inline and attached policy on that deployed role, checking the live policy versions, and inspecting all applicable grants including wildcards and exceptions. Confirm that the action has no matching grant or that the resource falls outside every allowed ARN. Record the identity-policy finding separately from the simulation. Never supply invented condition values to force a pass.

Simulation cannot establish the service's actual request context, service-linked role behavior, organization policies, network endpoints, resource policies, quotas or deployment success. Keep explicit denials and missing evidence visible. Require real employee operations and independent fixture verification for the claimed scope. [IAM simulator limitations](https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_testing-policies.html)

### Upgrade a hosted stack that already has resident employees

This procedure applies when the deployed `ResidentCompany` uses a factory Lambda whose physical name will change. CloudFormation cannot update a custom resource's `ServiceToken` in place. The factory also treats a `Delete` callback as an instruction to disable the company and drain its employees. The following four UPDATE change sets transfer the callback on the **same stack and table**. Keep the release runner available through verification and rollback. [CloudFormation custom resource service token](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-cloudformation-customresource.html#cfn-cloudformation-customresource-servicetoken) · [CloudFormation retention](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-deletionpolicy.html)

1. **Capture the installation.** Confirm STS account and region, the full hosted stack ID, current parameters, tags, stable stack status and protection. Save its outputs, resource inventory and image digests privately. Record the company's current suspension state, roster and CEO ID, active work and resident bindings. Verify the table, corporate bucket, cluster, APIs, DNS and credential slots against the recorded physical IDs. Retrieve the deployed JSON template with `GetTemplate` and `TemplateStage=Original`. The source checkout can differ from the template CloudFormation is running.

   ```bash
   aws cloudformation get-template --region "$AWS_REGION" --stack-name "$HOSTED_STACK_ID" \
     --template-stage Original --output json > "$PRIVATE_RELEASE_DIR/hosted-original-response.json"
   jq -e '.TemplateBody | if type == "string" then fromjson else . end' \
     "$PRIVATE_RELEASE_DIR/hosted-original-response.json" > "$PRIVATE_RELEASE_DIR/hosted-original.json"
   ```

2. **Prepare four immutable templates.** Keep the original response for rollback. In the original and target templates, verify that `Resources.ResidentCompany.Type` is `Custom::ResidentCompany` and that `Properties.ServiceToken` resolves to the intended old and new factory function respectively. Use the target hosted assembly synthesized with `existingDeployment: true` and the applicable `factoryScopedNames` setting. Compare both assemblies and review the updated bootstrap ECR policy granting image retrieval to the exact old and new function ARNs before proceeding. The release must preserve the recorded stack, stores, cluster, credential references and public endpoints.

   | Phase | Start with | Edit |
   | --- | --- | --- |
   | A · retain | Deployed original | On `Resources.ResidentCompany` set both `DeletionPolicy` and `UpdateReplacePolicy` to `Retain`. Add a temporary stack output such as `LifecycleNamingMigration` with constant value `in-progress`. Confirm that output key was unused. It makes the policy-only change visible to CloudFormation. |
   | B · detach | Phase A | Remove only `Resources.ResidentCompany`. Keep the output and all other resources and properties. Confirm no remaining resource refers to the removed logical ID. |
   | C · rebind | Target release | Keep the target's new `ResidentCompany` and its new factory token. Add the same two `Retain` policies to this logical ID and the temporary output. Retention protects the company if CloudFormation rolls back the new resource. |
   | D · finish | Unmodified target release | The logical ID and token match phase C. This removes the temporary output and restores the release's normal lifecycle policies. |

   Use a separate private assembly directory, receipt and change set for each phase. Copy the target's same-stack manifest and put the appropriate phase template at `Hosted.template.json`. Use the release stager above with `--existing-deployment` and the installation's naming settings. For A and B use the deployed `WebFn`'s `PEROTTINO_RELEASE`, which must match the worker task definition. Use the target source SHA for C and D. Preserve original source attribution on A and B. Record each staged object's checksum and version, change-set ID and stack events. Carry forward the existing stack parameters, tags, permissions and termination protection.

3. **Execute A and verify retention.** The diff should contain only the two policy attributes and the marker. Execute the reviewed change set and wait for `UPDATE_COMPLETE`. Retrieve the stack's original-stage template again. Verify both `Retain` attributes, the unchanged service token and the marker before preparing B.

4. **Execute B and verify detachment.** Review the change set's removal of only `ResidentCompany` with `PolicyAction=Retain`. Wait for `UPDATE_COMPLETE`. Check the retained removal in stack events (`DELETE_SKIPPED`), the logical ID's absence from the current template and the unchanged table, roster and company state. This step leaves the old factory and its event rules running.

5. **Quiesce before C.** Stop submitting work. Check the work board, active leases and agent activity. Wait for any build, deploy, review, email send or shell checkout in progress to complete or checkpoint its work durably. Record outstanding handoffs. If the company was running, invoke `pause-company` on the **old** `OwnerFactoryArn` using a unique request ID. A successful pause may only have scheduled container stops. Confirm the durable company record shows suspension, the work gate is closed and all recorded employee tasks are stopped. Check for pending launches and replacement tasks, including after the next repair pulse. An employee with an uncommitted checkout needs a durable handoff before this step. [Owner pause and repair](HOSTED.md#lifecycle-and-trust)

6. **Execute C and verify the new binding.** The change set must **add** `ResidentCompany` to the detached stack. Review replacements of named functions and their consumers, including invoke permissions, EventBridge targets and the web integration. Execute it and wait for `UPDATE_COMPLETE`. Confirm the custom resource's `CREATE_COMPLETE`, resolved factory ARN, new function image digests and invocation permissions. The durable company must still be enabled and suspended, with the same CEO and employee IDs, pending work, data resources and public URLs. Verify the console, authenticated owner API, mail targets when enabled, and absence of running worker tasks before resuming. The same-stack create reuses the recorded company and preserves suspension.

7. **Resume and finish.** If the company was running before step 5, send `resume-company` to the **current** `OwnerFactoryArn` using a fresh request ID. Verify the same eligible employees acquire their new bindings, reach ECS `RUNNING`, publish a fresh heartbeat and recover existing work. Preserve a pre-existing suspension. Execute D and wait for `UPDATE_COMPLETE`. Read back the final template and verify the token, restored lifecycle policies and removal of the marker. Compare final outputs, state, roster and endpoints to the baseline. Save the receipts and observed task generations in the private inventory.

**Rollback.** If any phase fails or its outcome is uncertain, let CloudFormation settle and inspect its events and current original-stage template before another update. After A, restoring the original template uses the same old token. From a detached B baseline, first re-add the old `ResidentCompany` using the saved phase A template with both retention policies, verify the old binding and company state, then restore the original template. After a successful C or D, first quiesce and pause any running employees. Apply and verify both retention policies on the **current** binding, then detach that logical ID in a separate update and verify retained removal. Restore the old workload and re-add its callback from the saved phase A template, preserving both retention policies until the old functions, bindings and data have been checked. Restore the original template and the prior suspension state. If a `Delete` callback disabled the company, the factory rejects a later `Create` for that disabled record. Keep the stack and durable data intact and investigate the shutdown event before recovery.

## Remove a deployment

Capture the deployed stack IDs, physical resource IDs, project tags, protection settings, backup inventory and DNS bindings before deletion. Store this inventory privately. Confirm which company records and recovery points the owner wants to keep.

1. Suspend the company through the owner factory and verify that the cluster drains. Keep the factory and its permissions available for the hosted stack's deletion callback.
2. Delete the hosted stack and check its terminal events. Reconcile the retained employee table, log group and every revision of the worker task-definition family against the inventory. Check for running tasks and remaining task network interfaces before removing a dedicated network stack.
3. After the functions and workers are gone, inventory the release-bootstrap and credential stacks. Leave any shared stacks in place. Removing dedicated stacks retains the image repository, release-template bucket and credential slots for reuse or explicit cleanup. Inventory every version and delete marker in the release bucket before deleting it. Its lifecycle expires current template objects after 365 days and noncurrent versions after 30 further days. Keep any longer-lived archive under the owner’s retention policy. The hosted corporate-files bucket has separate owners, version history and data-retention decisions. Verify each physical resource and its scope before deleting it. Record the chosen Secrets Manager recovery deadline.
4. Apply the owner's data decision to the retained table and any backups. Check DynamoDB backup inventory again after deletion. Verify the former API, compute, images, IAM roles, monitoring and project-owned network resources individually. Record provider-managed history and any pending deletion separately.

## Cost at pilot scale

Monthly estimates below use 730 hours at US East (N. Virginia) Linux x86 on-demand rates, before credits or taxes. Each active employee runs continuously, including while waiting for work. A paused employee stops incurring task compute and public IPv4 charges when Fargate releases those resources.

| Active employees | Fargate compute | Public IPv4 | Monthly subtotal |
| ---: | ---: | ---: | ---: |
| 1 | $10.63 | $3.65 | $14.28 |
| 2 | $21.27 | $7.30 | $28.57 |
| 30 | $318.99 | $109.50 | $428.49 |
| 100 | $1,063.29 | $365.00 | $1,428.29 |

Each task uses 0.25 vCPU and 1 GB. Compute is `3600 × (0.25 × $0.000011244 + $0.000001235)` per hour. Public IPv4 is $0.005 per address-hour. Subtotals use unrounded rates. [Fargate pricing](https://aws.amazon.com/fargate/pricing/) · [VPC pricing](https://aws.amazon.com/vpc/pricing/)

Add Bedrock tokens, AgentCore Browser sessions, on-demand DynamoDB reads on pulses, writes/checkpoints, backups, HTTP API, Lambda, EventBridge where applicable, logs, CloudWatch metrics and alarms, traces, data transfer, image storage and any enabled mail infrastructure. The model and browser incur charges as used. At $0.40 per secret per month, the owner verifier, shared checkout, writer and reviewer cost about $1.60 per month together plus API calls, including while retained. Measure dwell time, model calls per completed assignment, and end-to-end response latency in a live pilot. [DynamoDB](https://aws.amazon.com/dynamodb/pricing/) · [Bedrock](https://aws.amazon.com/bedrock/pricing/) · [AgentCore](https://aws.amazon.com/bedrock/agentcore/pricing/) · [Secrets Manager](https://aws.amazon.com/secrets-manager/pricing/)

The optional SES stack takes the hosted table name, mail domain, release image digest and source-account bindings. The hosted brokers need the same `mailDomain`. Enable `mailOutbound` after verifying the SES identity, receiving rules and configuration set. Select a verified recipient or the SES simulator while the account remains in the sandbox. The projects PAT, owner mail capability and console sign-in verifier use separate secret slots. [Mail setup](INBOUND-EMAIL.md)
