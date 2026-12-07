# Reset the company assessment data

Use the operator-only reset when the owner wants permanent removal of the operational records, correspondence and files from an email-enabled assessment. A platform deploy, employee restart or routine CEO succession uses the normal lifecycle. The existing retirement command remains available for an owner who wants to preserve company files and history.

## Inventory and scope

Use AWS CLI v2, Python 3.10+ and the authorized assessment operator role. Supply the AWS account, region, hosted stack and its mail stack. The script verifies stack ownership, the state table ID, the versioned company bucket, employee cluster, email functions and dead-letter queue. Keep the CLI manifests outside Git on a private disk. They contain keys, version IDs, counts and hashes, which are sufficient to review and resume removal.

The targets include:

- Every current and historical goal, task, project record, event, employee/control binding, mailbox, chat, turn, memory, journal, browser record, payment request, grant, reservation, file index, old alias, delivery and queue entry in the company database.
- Every object version, delete marker and unfinished multipart upload in the stack-owned corporate files bucket.
- The contents of the paired mail failure queue, including delayed and in-flight messages.

Current company and role settings, company governance policy and an owner billing read grant survive. Provider resources, Secrets Manager credentials and centrally configured deployment settings survive. Factory deployment and operator idempotency receipts remain private, including IDs that prevent an earlier commissioning or CloudFormation request from being replayed. The completed reset replaces the consumed retirement marker and removes the old chief pointer.

The tool targets the live application stores. CloudWatch logs, provider-retained recovery windows such as DynamoDB point-in-time recovery, separately owned project infrastructure, GitHub and account-level resources have independent retention and ownership. Inventory these explicitly in the owner's cleanup plan. It never takes a backup.

## Operate the reset

Set these arguments for the verified destination and use a new private manifest path for each plan.

```bash
target=(--account "$ASSESSMENT_ACCOUNT" --region "$ASSESSMENT_REGION" --stack "$HOSTED_STACK" --mail-stack "$MAIL_STACK")
python3 scripts/reset-assessment.py "${target[@]}" --plan "$PRIVATE_DIR/online.json"
```

1. Review the initial inventory and the impact on chat, email, agents, files and the mail failure queue. Get explicit owner approval for those targets and the temporary service interruption. Pause the company through its existing owner lifecycle operation. Wait for all employee tasks, registered seats and browser sessions to drain. Save a new manifest while the company is suspended.
2. Quiesce the exact stack-owned Lambda writers. The original concurrency reservations, including an unset reservation, are in the suspended manifest. The operation sets them to zero, waits out their longest configured timeout and saves a stable second inventory. The dashboard, API and mail processors are unavailable during this window. Use the reviewed operations role with permission to inspect and change those exact reservations. A permission error before deletion restores the captured limits.
3. Compare the stable inventory with the approved scope. Run the deletion with the exact digest printed for the stable manifest. If scope has grown, keep the deletion pending for owner review or cancel the preparation.
4. The command verifies that all targeted rows, versions, pending uploads and failure-queue entries are gone, records the retirement, and restores the original reservations. The company remains suspended and has no employees. When the owner wants a new company, explicitly commission a CEO with a fresh request ID.

```bash
python3 scripts/reset-assessment.py "${target[@]}" --plan "$PRIVATE_DIR/suspended.json"
python3 scripts/reset-assessment.py "${target[@]}" --quiesce "$PRIVATE_DIR/suspended.json" \
  --confirm "$SUSPENDED_PLAN_SHA256" --save-plan "$PRIVATE_DIR/quiesced.json"
python3 scripts/reset-assessment.py "${target[@]}" --apply "$PRIVATE_DIR/quiesced.json" \
  --confirm "$QUIESCED_PLAN_SHA256"
```

After an interrupted preparation, reuse the suspended manifest to complete preparation or restore the reservations. To cancel prior to deletion, use `--restore-traffic "$PRIVATE_DIR/suspended.json" --confirm "$SUSPENDED_PLAN_SHA256"`. An interrupted deletion keeps the writers quiesced. Resume it with the same approved manifest and digest. The script allows only a subset of the identical original targets, fails closed on new/changed data, and checks the company version on every database deletion batch. Its reset record and it alone authorize resuming a partial erasure. If a provider reports an unknown outcome, verify the stored reset status and provider inventory before taking corrective action. A completed reset can repeat its restoration/verification before another company is commissioned.

SES inbound compares the original receipt time with the current workforce. An event for a retired employee or an envelope received before the new employee existed is ineligible for delivery. Outbound intents require a running company and matching employee generation, and provider delivery feedback requires an existing outbound message. Recommission employees only after the reset completes.
