# Building and operating a company application

The employee container has a local workspace, Git, GitHub CLI, AWS CLI and the project's AWS permissions. Choose the architecture with the team. Keep deployable source, tests, release steps and a rollback plan with the application. Publish reusable standards in shared files or the projects repository. Follow the owner's scope for public exposure, cost and destructive changes.

## Check feasibility early

Use the target region in `AWS_REGION` and the task credentials already provided. Check the target with `aws sts get-caller-identity`. Keep credentials private. Read the required project tags from `PEROTTINO_PROJECT_AWS_TAGS` and the installation scope from `PEROTTINO_PROJECT_AWS_SCOPE`. Inspect the specific stack and resources you intend to use. Account-wide inventory is restricted. An access error does not establish that a name is unused.

| Need | Available in the project namespace |
|---|---|
| An internet-facing site or API | Lambda Function URL with managed HTTPS. Serve the UI and API on one origin. No domain registration, DNS edits, EC2 or VPC setup required. |
| Shared durable state | DynamoDB on demand with conditional writes and transactions. Validate concurrent changes, retries, authorization and reconnects. A client can request changes since a revision over HTTPS. Lambda instances and their local files are disposable. |
| Assets or build packages | Private S3 under `PEROTTINO_PROJECT_BUCKET_PREFIX`. Keep buckets private. Serve intended public content through the app. |
| Infrastructure and releases | Named CloudFormation stacks, Lambda functions, versions and aliases, DynamoDB tables and project logs. Use the existing Lambda execution role. Check the current alias and record the previous version before moving traffic. |

Prefer managed services with low idle cost. Compare operational load, latency, limits, usage costs and recovery before choosing. Function URLs support HTTP, including response streaming. They cannot host a persistent WebSocket server. EC2, API Gateway, new IAM roles, changes to existing DNS and other account infrastructure are outside the employee role. If a capability is essential, evaluate feasible alternatives and document the specific unmet requirement for the lead.

## Prove the public path when authorized

Use the smallest useful part of the actual application. The optional CloudFormation example at `/app/reference/public-https.json` illustrates a read-only route. Adapt it in your checkout. The example uses its stack name for the function. Prefix every stack, function and table with `PEROTTINO_PROJECT_AWS_PREFIX`. Use a distinctive short lowercase alphanumeric suffix. Check the final function name fits 64 characters. Use a project-specific name and verify ownership before updating. Employees share a namespace. Never adopt another project's resources.

Supply `RoleArn` from `PEROTTINO_PROJECT_RUNTIME_ROLE_ARN` to the application function. Use the calling employee's permissions for CloudFormation. Pass the entire base tag map plus the project's source, commit, author and run attribution as stack tags on both creation and update. Preserve creation history. Use explicit tags on resources where stack tags do not propagate. For a reviewed new stack with these inputs prepared, a native CLI example is

```sh
aws cloudformation create-stack --stack-name "$stack" \
  --template-body file://public-https.json --tags file://stack-tags.json \
  --parameters "ParameterKey=RoleArn,ParameterValue=$PEROTTINO_PROJECT_RUNTIME_ROLE_ARN"
aws cloudformation wait stack-create-complete --stack-name "$stack"
aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs'
```

`stack-tags.json` is an array of `{"Key":"…","Value":"…"}` objects. For a public URL use both permissions in the example. Allow `lambda:InvokeFunctionUrl` with auth type `NONE` and restrict `lambda:InvokeFunction` to requests arriving via the function URL. Authenticate protected actions inside the app. Check anonymously from outside the employee workspace and exercise the real user flow. Check errors and logs, document the URL, deployed SHA, owner, running cost, recovery and retirement plan. If a call fails, check stack events, target name, tags, role and region before escalation. A template, IAM grant or successful local run alone cannot prove delivery. Account controls can further limit a deployment.

## Review the experience

For trusted local builds, start the app on loopback. In Node use `const {chromium} = require('/app/node_modules/playwright-core')` and `await chromium.launch({executablePath:'/usr/bin/chromium-headless-shell'})`. Reuse one browser with separate contexts for different users. Close it after testing. Use the managed browser for the public entry point and untrusted pages. Review first use on small and large screens, keyboard navigation, recovery from mistakes and concurrent use. Share findings and evidence with the author and verify fixes independently.
