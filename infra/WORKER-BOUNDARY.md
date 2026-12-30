# Employee permissions boundary

Use a dedicated permissions boundary on the employee Fargate task role (`WorkerRole`). Its [one wildcard Allow](EMPLOYEE-AWS-ACCESS.md#ownership-default) requires the boundary and all necessary supplemental denies. Keep the shared boundary, execution role, application roles and factory roles unchanged. An offline bootstrap template alone is insufficient for a hosted release.

## Prepare a private review

1. Resolve the active task definition and its task role. Verify the role ARN, tags and installation against the hosted stack and the running employee. Collect IAM `GetRole`, `GetPolicy` for the attached boundary, and `GetPolicyVersion` for its current default version. Save one private JSON object with those three responses under their AWS keys `Role`, `Policy` and `PolicyVersion`. Use a decoded JSON object for `Document`. Review the actual policy, protected inventory, applicable organization controls and deployment role. Record a SHA-256 of the exact reviewed source file.
2. Match the private `protectedResourceArns` list to the installation's existing and platform resources. Verify the public delegated zone, `projectDns.protectedRecords` inventory and any previous reservations. Prefix-only installations use `projectDns.nativeRecords` separately. Omit both settings for discovery-only boundary review. Check service-linked role ARNs and registered workload roles against the account inventory.
3. Use a fresh private output directory. Keep the source, template and deployment evidence outside Git.

```sh
umask 077
node infra/synth-hosted.mjs --config "$CONFIG" --provenance "$PROVENANCE" \
  --boundary-source "$REVIEWED_SOURCE" --boundary-sha256 "$APPROVED_SHA256" \
  --outdir "$PRIVATE_OUTDIR"
```

The command writes a separate `worker-boundary.review.json`. Its only resource is a retained, content-addressed managed policy outside the normal factory IAM path. No role is attached. The proposal binds the exact existing worker ARN and installation scope, keeps the shared non-DNS ceiling and account safeguards, and replaces inherited DNS grants with the configured delegated-zone grants. It permits `iam:GetRole` for the named ECS and ELB service-linked roles. A separate deny still protects those roles from all other employee operations.

The generator checks the IAM quota of 6,144 characters. If the candidate would exceed it, the generator can strengthen conditional exclusions for Auto Scaling and Service Catalog into unconditional service denies when the worker has no matching identity grants. Direct DNS installations retain the project parameter exception described below. The generator rejects any remaining overflow. Review those differences and verify that every other explicit denial, including the private protected inventory, remains effective. An offline digest check verifies file integrity only. Verify the current default version, source hash and worker identity again before applying.

## Upgrade a dedicated discovery boundary to direct DNS

Use the same command above with an expanded private source file. Keep `workerPermissionsBoundaryArn` set to the **installed** worker boundary for this review. For broad direct access select only [`projectDns.protectedRecords`](DELIVERY.md#optional-dns-and-https). Check the entire zone, reserved names and absence of active legacy DNS stacks. Verify the worker can no longer pass the old DNS role or update stacks retaining it. The dedicated policy cannot override an explicit deny elsewhere.

| Input in the reviewed source file | Evidence |
| --- | --- |
| `Role`, `Policy`, `PolicyVersion` | Fresh employee role, attached dedicated policy and its current default version. Verify that the policy is used as a boundary only by this role and has zero ordinary attachments. |
| `Shared.Policy`, `Shared.PolicyVersion` | Fresh factory policy and its current default version from `permissionsBoundaryArn`. |
| `Previous` | The entire original private source object from the approved shared-to-dedicated migration, with its original JSON key order for content hashing. Verify its archived digest before including it. |

Hash and review the combined file. The generator compares permanent role IDs and ARNs, checks the shared policy identity, version and document, and reconstructs the installed discovery boundary from the original capture. The reconstructed ARN and document must match the dedicated binding and its live default version. A discrepancy requires a new review. Keep both role captures as returned by AWS.

This first assembly keeps the old binding and is for review only. After approval and separate provisioning, run the ordinary hosted synthesis again with the new worker boundary ARN, omitting the two boundary review flags. Check the role and both policy versions again immediately before deploying. The generator makes no IAM or DNS calls.

## Project parameters

An installation with a dedicated direct-DNS boundary that denies all Systems Manager actions can use the same review command with a private source object containing `Upgrade` set to `project-parameters`, the current `Role`, `Policy` and `PolicyVersion`. Include `PreviousDocument` from the reviewed template if AWS returned the keys in a different order. It must match the live document exactly and reproduce the policy name digest. Verify the current default version and sole boundary user. The [builder](worker-boundary.mjs) emits a detached replacement. It changes the blanket Systems Manager deny to deny all Systems Manager resources except `parameter/factory/<scope>/projects/*` in this region and account. The employee identity grants only parameter operations in that path. Recursive path reads remain unavailable. Other IAM roles and shared policies stay unchanged. Verify the parameter namespace before binding and preserve the previous version for rollback.

## Bind and verify

1. An authorized operator reviews the detached template and the proposed role change separately. Confirm the current provisioning role and factory controls permit the intended attachment. A factory restriction to one shared boundary can prevent the deployment role from managing an alternative. Record that conflict and require separately authorized provisioning. Never remove the existing boundary as an intermediate step.
2. If approved, provision the reviewed policy separately and compare its actual document with the candidate. Record the returned ARN in the private hosted setting `workerPermissionsBoundaryArn`. Confirm the change set assigns it only to the existing `WorkerRole`. The standalone review template itself does not change any role. Preserve the previous binding and policy version for rollback.
3. Verify actual policies, boundary versions and IAM simulation on all affected roles. Exercise ordinary AWS discovery, owned workload operations, delegated record changes and protected negative checks using the real task role. Record any denial separately. A successful simulation alone cannot certify service behavior. For rollback, restore the previous worker binding and matching task configuration. Verify protection before retiring the detached policy.

Keep the active boundary in place during review. Never reuse an exported policy without comparing it to the live default version.

## Add missing reads to an existing worker

This heading preserves the historical link. The [single-grant decision](../docs/decisions/008-employee-infrastructure.md) retires the standalone discovery procedure. Never add another Allow. Verify the action, resource, region, actual principal and effective denies.

For an upgrade, preserve the previous deployment receipt and inventory. Check the standalone stack ID, exact template and physical policy, scope, worker role ID and inline policy document. Require a single worker-only resource, with no other roles, groups or users. Remove it only within the approved [protected transition](DELIVERY.md#policy-capacity-and-rollout) and verify its absence before enabling the wildcard. Confirm direct stack listing and task-definition discovery afterwards.
