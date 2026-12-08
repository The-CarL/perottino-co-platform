# Reset the company assessment data

Use the operator-only reset when the owner wants permanent removal of the operational records, correspondence and files from an email-enabled assessment. A platform deploy, employee restart or routine CEO succession uses the normal lifecycle. The existing retirement command remains available for an owner who wants to preserve company files and history.

## Inventory and scope

Use AWS CLI v2, Python 3.10+ and the authorized assessment operator role. Supply the AWS account, region, hosted stack and its mail stack. The script verifies stack ownership, the state table ID, the versioned company bucket, the mail stack’s raw MIME bucket when present, employee cluster, email functions and dead-letter queue. Keep the CLI manifests outside Git on a private disk. They contain keys, version IDs, counts and hashes, which are sufficient to review and resume removal.

The targets include:

- Every current and historical goal, task, project record, event, employee/control binding, mailbox, chat, turn, memory, journal, browser record, payment request, grant, reservation, file index, old alias, delivery and queue entry in the company database.
- Every object version, delete marker and unfinished multipart upload in the stack-owned corporate files bucket and, on installations with email attachments, the versioned raw MIME bucket.
- The contents of the paired mail failure queue, including delayed and in-flight messages.

Current company and role settings, company governance policy and an owner billing read grant survive. Provider resources, Secrets Manager credentials and centrally configured deployment settings survive. Factory deployment and operator idempotency receipts remain private, including IDs that prevent an earlier commissioning or CloudFormation request from being replayed. The completed reset replaces the consumed retirement marker and removes the old chief pointer.

The tool targets the live application stores. CloudWatch logs, provider-retained recovery windows such as DynamoDB point-in-time recovery, separately owned project infrastructure, GitHub and account-level resources have independent retention and ownership. Inventory these explicitly in the owner's cleanup plan. It never takes a backup.

## Operate the reset

Set these arguments for the verified destination and use a new private manifest path for each plan.

```bash
target=(--account "$ASSESSMENT_ACCOUNT" --region "$ASSESSMENT_REGION" --stack "$HOSTED_STACK" --mail-stack "$MAIL_STACK")
python3 scripts/reset-assessment.py "${target[@]}" --plan "$PRIVATE_DIR/online.json"
```

1. Review the initial inventory and the impact on chat, email, agents, files and the mail failure queue. Get explicit owner approval for those targets and the temporary service interruption. Pause the company through its existing owner lifecycle operation. Wait for all employee tasks, employee task bindings and browser sessions to drain. Save a new manifest while the company is suspended.
2. Quiesce inbound mail, the outbox schedule and the stack-owned Lambda writers. The suspended manifest records the prior state of the mail stack’s `OutboxClock` EventBridge rule and each Lambda concurrency reservation. The reset verifies the rule’s default bus, schedule and sole dispatch target, disables an enabled clock, and allows a minute for propagation while the sender can still accept its final tick. For an installation with a raw MIME bucket, the script first checks the dedicated SES receipt rule against the configured domain, inbound SNS topic and raw bucket prefix, then disables that rule. SES can otherwise persist a message before Lambda processes it. Incoming mail to that domain can be interrupted during maintenance. Include that interruption in the reset approval. The operator needs SES `DescribeReceiptRule` and `UpdateReceiptRule` access for this operation. It then sets reservations to zero, waits out the longest Lambda timeout, and saves a stable second inventory. The dashboard, API and mail processors are unavailable during this window. The operations role needs `events:DescribeRule`, `events:ListTargetsByRule`, `events:DisableRule` and `events:EnableRule` on that exact rule as well as permission to inspect and change the inventoried reservations. Keep one reset operator at a time. Avoid changing the clock or reservations during maintenance.
3. Compare the stable inventory with the approved scope. Run the deletion with the exact digest printed for the stable manifest. If scope has grown, keep the deletion pending for owner review or cancel the preparation.
4. The command verifies that all targeted rows, versions, pending uploads and failure-queue entries are gone, records the retirement, and restores and verifies the original reservations. It restores the mail clock after the Lambda reservations and the inbound SES rule last, preserving each control’s original state. The company remains suspended and has no employees. When the owner wants a new company, explicitly commission a CEO with a fresh request ID.

```bash
python3 scripts/reset-assessment.py "${target[@]}" --plan "$PRIVATE_DIR/suspended.json"
python3 scripts/reset-assessment.py "${target[@]}" --quiesce "$PRIVATE_DIR/suspended.json" \
  --confirm "$SUSPENDED_PLAN_SHA256" --save-plan "$PRIVATE_DIR/quiesced.json"
python3 scripts/reset-assessment.py "${target[@]}" --apply "$PRIVATE_DIR/quiesced.json" \
  --confirm "$QUIESCED_PLAN_SHA256"
```

After an interrupted preparation, reuse the suspended manifest to complete preparation or restore the reservations. To cancel prior to deletion, use `--restore-traffic "$PRIVATE_DIR/suspended.json" --confirm "$SUSPENDED_PLAN_SHA256"`. An interrupted deletion keeps the writers quiesced. Resume it with the same approved manifest and digest. The script allows only a subset of the identical original targets, fails closed on new/changed data, and checks the company version on every database deletion batch. Its reset record and it alone authorize resuming a partial erasure. If a provider reports an unknown outcome, verify the stored reset status and provider inventory before taking corrective action. A completed reset can repeat its restoration/verification before another company is commissioned.

New preparations and deletions require a schema 2 manifest which records the clock. On installations with the raw MIME bucket, the manifest also binds the additional bucket, its exact version and upload IDs, and the original SES receipt rule. Complete or cancel a pending reset before deploying a change to those resources. For a schema 1 preparation, restore the original reservations first, then inventory again. A schema 1 manifest can still restore its Lambda reservations without changing EventBridge. If deletion is already marked in progress under that manifest, the operator must verify the same rule and sender, record the clock’s current state and hold it disabled before resuming. Restore that recorded state after verifying the deletion and reservations. Use the original digest for a marked deletion.

SES inbound compares the original receipt time with the current workforce. An event for a retired employee or an envelope received before the new employee existed is ineligible for delivery. Outbound intents require a running company and matching employee generation, and provider delivery feedback requires an existing outbound message. Recommission employees only after the reset completes.
