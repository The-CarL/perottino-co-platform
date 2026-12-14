# Building and operating a company application

The employee container has a local workspace, Git, GitHub CLI, AWS CLI and the project's AWS permissions. Choose the architecture with the team. Keep deployable source, tests, release steps and a rollback plan with the application. Publish reusable standards in shared files or the projects repository. You have standing authority to deploy and operate public-facing applications within the mandate and budget. Follow explicit owner restrictions. You do not need a separate permission request for each resource or public release.

## Check feasibility early

Use the target region in `AWS_REGION` and the task credentials already provided. Check the target with `aws sts get-caller-identity`. Keep credentials private. Read the required project tags from `PEROTTINO_PROJECT_AWS_TAGS` and the installation scope from `PEROTTINO_PROJECT_AWS_SCOPE`. Inspect the specific stack and resources you intend to use. Account-wide inventory is restricted. An access error does not establish that a name is unused.

| Need | Available in the project namespace |
|---|---|
| An internet-facing site or API | Lambda Function URL with managed HTTPS. Serve the UI and API on one origin. No domain registration, DNS edits, EC2 or VPC setup required. |
| Shared durable state | DynamoDB on demand with conditional writes and transactions. Validate concurrent changes, retries, authorization and reconnects. A client can request changes since a revision over HTTPS. Lambda instances and their local files are disposable. |
| Assets or build packages | Private S3 under `PEROTTINO_PROJECT_BUCKET_PREFIX`. Use a current SDK with tags on CreateBucket. Keep buckets private. Serve intended public content through the app. |
| Infrastructure and releases | Named CloudFormation stacks, Lambda functions, versions and aliases, DynamoDB tables and project logs. Use the existing Lambda execution role. Check the current alias and record the previous version before moving traffic. |
| Messaging and images | SQS queues, SNS topics with subscriptions to company queues, and ECR repositories under the supplied project prefix. Keep policies private. |
| Public routing | A regional API Gateway REST API with ownership tags at creation. Use the generated execute-api hostname. Use the scoped Lambda permission for the calling API and source account. |
| Dedicated server | A small EC2 web host inside your team's newly created network when managed options don't meet the need. See the isolation rules below. |

Prefer managed services with low idle cost. Compare operational load, latency, limits, usage costs and recovery before choosing. Function URLs support HTTP, including response streaming. They cannot host a persistent WebSocket server. Use the REST API when you need gateway routing. V2 HTTP and WebSocket API resources have different ownership rules and are outside this grant. Do not edit DNS, existing networks, shared resources, IAM, secrets, or the company platform. Never add ownership tags to claim an existing resource. If a capability is essential, evaluate feasible alternatives and document the specific unmet requirement for the lead.

## Protect the account and users

Use a distinct suffix and record the full identifiers of the resources you create. Use the supplied base tags plus the app's creation and release provenance. Always include the ownership tags on creation. Check the original deployment record, names and ownership before any update or teardown. Leave other teams' deployments alone. Use a current AWS SDK when an older CLI lacks tagging fields. For S3, use additive TagResource and UntagResource. Avoid replace-all tagging. Set a short retention period on your Lambda log group and name it `/aws/lambda/<function-name>`. Declare and tag the group explicitly with your other resources. Size any Lambda concurrency reservations conservatively. Every reservation reduces headroom for other functions in this account.

Expose only intended public routes. Use HTTPS, authorize private operations server-side, validate input, bound payloads, rate-limit abuse and check error handling. Use synthetic data for prototypes. Keep credentials, private messages and personal information out of public responses, source, logs and images. Test allowed and rejected requests. Limit lifetime, idle cost and blast radius, then check for resources left by unsuccessful changes.

For an EC2 host, use native tagged creation calls for a new VPC, subnet, internet gateway, explicit route table and security group. Never use an existing VPC or its defaults. Use an Amazon Linux public AMI, default tenancy, on-demand t3 or t4g nano or micro, IMDSv2 required and encrypted gp3 up to 30 GiB. Apply TagSpecifications to the instance, its volume and a new network interface at launch. No instance profile or SSH key is supplied. Open only required web ports, terminate TLS, keep administration private and tear down temporary hosts, disks and networking. Favor serverless HTTPS whenever possible.

## Prove the public path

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
