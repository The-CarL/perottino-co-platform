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

## Appoint a successor in this company

After a completed retirement, the owner can appoint a new CEO using the existing portal, company files, Git repository, mail domain and stack. Invoke the stack’s `OwnerFactoryArn` with `{"operation":"commission-ceo","requestId":"<new UUID>"}`. Use the same request ID to recover the result of an interrupted invocation. The factory checks the suspended company, empty roster and absence of employee task bindings, records the new executive and resumes the company. Ordinary updates, repairs and resumes cannot appoint a successor.

The successor has a new employee ID and a new personal handle. Company email addressed to the CEO role resolves to the current officeholder. The former CEO’s private conversations, inbox, personal memory, incomplete assignments and employee-specific permissions stay associated with the former employee ID. Shared corporate files and projects remain available under their ordinary permissions. When retiring a later workforce, the retirement tool archives the preceding appointment and records the new retirement.

The commissioned CEO's immutable identity selects the current run. The owner dashboard, Goals, Tasks, Activity and default Projects view open on this run. A replacement worker, pause/resume or platform update continues the same run. Freshly commissioned runs use dedicated work and project indexes. On an existing installation, a successor's original profile creation time identifies legacy records from its run. A legacy goal's original creation time controls its events even if a prior release touched it later. The original bootstrap CEO keeps all of its pre-upgrade work until retirement.

Explicitly attaching a shared project to a goal in the current run brings it back into the Projects list. The owner audit log retains historical access records. A full assessment data purge is a separate operation from retiring the workforce.

To create a separate company with separate corporate history, deploy a new stack with its own state table and file space. A mail-domain transfer is needed only if that company will use this company’s addresses.
