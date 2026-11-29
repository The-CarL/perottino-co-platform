# Retire every hosted employee

This operation permanently removes every employee profile, including the CEO, paused employees and former employees. The operator supplies the account, region, and the hosted CloudFormation stack. Use the infrastructure operator identity that manages this stack, AWS CLI v2, and Python 3. The CLI uses credentials already bound to that identity.

1. Invoke the stack’s `OwnerFactoryArn` with the documented `pause-company` operation. Use one request ID for retries. Check the company remains suspended. Allow active browser sessions to stop or expire and wait for Fargate tasks to finish draining. See [Hosted operations](HOSTED.md).
2. Review a consistent read of the target table and ECS cluster. The result contains the CloudFormation stack ARN, planned counts by kind, and a digest of the exact records selected.

   ```sh
   python3 scripts/retire-workforce.py --account "$company_account" --region "$company_region" --stack "$hosted_stack"
   ```

3. Pass the returned digest to apply the deletion. The tool checks the same target, company version, and suspended state during each transaction. A changed plan requires reviewing its new digest. After an interruption, repeat the plan and apply the remaining records.

   ```sh
   python3 scripts/retire-workforce.py --account "$company_account" --region "$company_region" --stack "$hosted_stack" --apply "$plan_digest"
   ```

4. Read the plan again. Verify zero selected rows, zero running or pending tasks, and a persisted retirement marker. Check the owner directory is empty. A successful retirement records `remainingIdentityKeys: 0` and `directoryCount: 0`. The absent headcount record represents an unprovisioned roster. Scheduling remains suspended. CloudFormation updates and scheduled repair preserve the empty roster with either value of `bootstrapCeo`. This assessment sets it to false to document its intent.

The retained stack contains historical work, conversations, mail, staffing receipts, financial records, project artifacts and files. Personal files such as former employees’ SOUL.md documents can remain in that shared historical workspace. Live mail addresses and role aliases resolve from the employee directory. Inbound receipt retries validate the recipient still exists. The outbox checks an active sender and uses a transaction fenced by the company gate, directory entry and generation before it sends. The retirement command does not invoke SES.

The current supported way to start an entirely fresh company after retirement is to create a new hosted stack with its own state table and corporate file space and explicitly enable the initial CEO bootstrap there. Complete any intended mail-domain transfer before accepting instructions for a new company. The built-in CEO identifier is fixed, so reusing the retired table or file space would expose historical work or identities to a new CEO. Keep the existing control state and retirement marker with the retired stack.
