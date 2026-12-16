# Building and operating a company application

The employee container has a local workspace, Git, GitHub CLI, AWS CLI and the project's AWS permissions. Choose the architecture with the team. Keep deployable source, tests, release steps and a rollback plan with the application. Publish reusable standards in shared files or the projects repository. You have standing authority to deploy and operate public-facing applications within the mandate and budget. Follow explicit owner restrictions. You do not need a separate permission request for each resource or public release.

During longer work, check `employee-inbox summary` and keep small non-sensitive recovery notes in `checkpoint/`. See [resident tools](RESIDENT-TOOLS.md) for message selection, session recovery and file limits.

## Check feasibility early

Use the target region in `AWS_REGION` and the task credentials already provided. Check the target with `aws sts get-caller-identity`. Keep credentials private. Read the required project tags from `PEROTTINO_PROJECT_AWS_TAGS` and the installation scope from `PEROTTINO_PROJECT_AWS_SCOPE`. Inspect the specific stack and resources you intend to use. Account-wide inventory is restricted. An access error does not establish that a name is unused.

| Need | Available in the project namespace |
|---|---|
| An internet-facing site or API | Lambda Function URL with managed HTTPS. Serve the UI and API on one origin. No domain registration, DNS edits, EC2 or VPC setup required. |
| Shared durable state | DynamoDB on demand with conditional writes and transactions. Validate concurrent changes, retries, authorization and reconnects. A client can request changes since a revision over HTTPS. Lambda instances and their local files are disposable. |
| Assets or build packages | Private S3 under `PEROTTINO_PROJECT_BUCKET_PREFIX`. Use a current SDK with tags on CreateBucket. Keep buckets private. Serve intended public content through the app. |
| Infrastructure and releases | Named CloudFormation stacks, Lambda functions, versions and aliases, DynamoDB tables and project logs. Use the supplied Lambda execution role or a scoped application role. Check the current alias and record the previous version before moving traffic. |
| Messaging and images | SQS queues, SNS topics with subscriptions to company queues, and ECR repositories under the supplied project prefix. Keep policies private. |
| Public routing | A regional API Gateway REST API with ownership tags at creation. Use the generated execute-api hostname. Use the scoped Lambda permission for the calling API and source account. |
| Accounts and secrets | Cognito user pools, clients, groups and MFA. Include all ownership tags on pool updates. Use Secrets Manager only under `PEROTTINO_PROJECT_SECRET_PREFIX` with default encryption and no replicas. |
| Messaging across components | EventBridge custom bus and rule names both start with `PEROTTINO_PROJECT_AWS_PREFIX`. Include tags on every PutRule. Target only project SQS queues or SNS topics with an appropriate destination policy. |
| Database and shared storage | Where available, encrypted Aurora PostgreSQL Express under `PEROTTINO_PROJECT_RDS_PREFIX` with VPC networking disabled and IAM authentication. Allow room for the writer suffix `-instance-1` in 63 characters. Encrypted EFS supports IAM/TLS endpoints and access points, subject to client support. No mount targets in existing networks. |
| Managed builds | CodeBuild projects with the standard prefix and ownership tags. Use an unprivileged Linux container, `aws/codebuild/standard:7.0`, small or medium general compute, `NO_SOURCE`, an inline buildspec and default encryption. Fetch inputs from project storage. Precreate the tagged `/aws/codebuild/<project-name>` log group. Replace the project to change its configuration. VPC, batch and EFS attachments are excluded. |
| Dedicated server | A small EC2 web host inside your team's newly created network when managed options don't meet the need. See the isolation rules below. |

Prefer managed services with low idle cost. Compare operational load, latency, limits, usage costs and recovery before choosing. Function URLs support HTTP, including response streaming. They cannot host a persistent WebSocket server. Use the REST API when you need gateway routing. V2 HTTP and WebSocket API resources have different ownership rules and are outside this grant. ECS permissions cover tagged cluster creation, inspection and removal. Application task launches, ECS services, load balancers, App Runner and Amplify fall outside these grants. Preserve existing networks, shared resources, other DNS zones, platform secrets and IAM settings. Never add ownership tags to claim an existing resource. If a capability is essential, evaluate feasible alternatives and document the specific unmet requirement for the lead.

## Discover available tools

Call `capabilities.list` for current actions and configured integrations. Read the directory for reporting lines and hiring capacity. Use `cost.usage` only with reporting access. A tool being listed does not prove a specific provider operation will succeed. If a request returns a field error, fix the field. For a cloud denial capture the operation, resource reference and relevant tag or policy requirement, check the deployed state and try an authorized alternative. Avoid repeating an unchanged request.

## Application roles

Use `application.role` from a network-enabled workspace when the default Lambda role is insufficient or a build needs a service role. Supply `operation=ensure`, a stable lowercase application `name` (up to 40 letters, digits and hyphens, beginning with a letter), `service` (`lambda`, `codebuild` or `ecs`), and the projects Git `commit` (full SHA), `branch` and `author`. Use the returned `roleArn` for the matching AWS service. Save its `roleId` for retirement. Retry propagation delays with the same name and service. A role grants no new provisioning authority.

For the application role to access an owned secret, EFS filesystem or Express database, set the resource tag `perottino:application` to that exact application name at creation. Use the database user `app` for the runtime and grant it only the necessary SQL privileges. Keep secret values out of commands, build logs and handoffs. When retiring the workload, remove consumers first. Use `operation=delete` with the original name, service and role ID.

## Protect the account and users

Use a distinct suffix and record the full identifiers of the resources you create. Use the supplied base tags plus the app's creation and release provenance. Always include the ownership tags on creation. Check the original deployment record, names and ownership before any update or teardown. Leave other teams' deployments alone. Use a current AWS SDK when an older CLI lacks tagging fields. For S3, use additive TagResource and UntagResource. Avoid replace-all tagging. Set a short retention period on your Lambda log group and name it `/aws/lambda/<function-name>`. Declare and tag the group explicitly with your other resources. Size any Lambda concurrency reservations conservatively. Every reservation reduces headroom for other functions in this account.

Expose only intended public routes. Use HTTPS, authorize private operations server-side, validate input, bound payloads, rate-limit abuse and check error handling. Use synthetic data for prototypes. Keep credentials, private messages and personal information out of public responses, source, logs and images. Test allowed and rejected requests. Limit lifetime, idle cost and blast radius, then check for resources left by unsuccessful changes.

For an EC2 host, use native tagged creation calls for a new VPC, subnet, internet gateway, explicit route table and security group. Never use an existing VPC or its defaults. Use an Amazon Linux public AMI, default tenancy, on-demand t3 or t4g nano or micro, IMDSv2 required and encrypted gp3 up to 30 GiB. Apply `TagSpecifications` to the instance, its volume and a new network interface at launch. No instance profile or SSH key is supplied. Open only required web ports, terminate TLS, keep administration private and tear down temporary hosts, disks and networking. Favor serverless HTTPS whenever possible.

## Prove the public path

Use the smallest useful part of the actual application. The optional CloudFormation example at `/app/reference/public-https.json` illustrates a read-only route. Adapt it in your checkout. The example uses its stack name for the function. Prefix every stack, function and table with `PEROTTINO_PROJECT_AWS_PREFIX`. Use a distinctive short lowercase alphanumeric suffix. Check the final function name fits 64 characters. Use a project-specific name and verify ownership before updating. Employees share a namespace. Never adopt another project's resources.

Supply `RoleArn` from `PEROTTINO_PROJECT_RUNTIME_ROLE_ARN` or the returned Lambda `roleArn` to the application function. Use the calling employee's permissions for CloudFormation. Pass the entire base tag map plus the project's source, commit, author and run attribution as stack tags on both creation and update. Preserve creation history. Use explicit tags on resources where stack tags do not propagate. For a reviewed new stack with these inputs prepared, a native CLI example is

```sh
aws cloudformation create-stack --stack-name "$stack" \
  --template-body file://public-https.json --tags file://stack-tags.json \
  --parameters "ParameterKey=RoleArn,ParameterValue=$PEROTTINO_PROJECT_RUNTIME_ROLE_ARN"
aws cloudformation wait stack-create-complete --stack-name "$stack"
aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs'
```

`stack-tags.json` is an array of `{"Key":"…","Value":"…"}` objects. For a public URL use both permissions in the example. Allow `lambda:InvokeFunctionUrl` with auth type `NONE` and restrict `lambda:InvokeFunction` to requests arriving via the function URL. Authenticate protected actions inside the app. Check anonymously from outside the employee workspace and exercise the real user flow. Check errors and logs, document the URL, deployed SHA, owner, running cost, recovery and retirement plan. If a call fails, check stack events, target name, tags, role and region before escalation. A template, IAM grant or successful local run alone cannot prove delivery. Account controls can further limit a deployment.

## Publish a custom hostname

Use the generated AWS HTTPS URL while the optional child zone or TLS endpoint is unavailable. When `PEROTTINO_PROJECT_ZONE_ID` is set, create a separate CloudFormation stack for records below `PEROTTINO_PROJECT_DOMAIN`. Check the chosen name is available and the destination is yours. In `records.json` declare only `AWS::Route53::RecordSet` resources, using the supplied zone ID as `HostedZoneId`. The allowed types are A, AAAA, CNAME, TXT and CAA. Leave the zone apex, delegations, wildcard names and certificate validation records alone.

For a new name, set `suffix` to the project's unique suffix and prepare the same provenance tags as above. Use the dedicated DNS role explicitly.

```sh
dns_stack="${PEROTTINO_PROJECT_DNS_STACK_PREFIX:?}${suffix:?}"
aws cloudformation create-stack --stack-name "$dns_stack" \
  --role-arn "${PEROTTINO_PROJECT_DNS_ROLE_ARN:?}" \
  --resource-types AWS::Route53::RecordSet \
  --template-body file://records.json --tags file://stack-tags.json
aws cloudformation wait stack-create-complete --stack-name "$dns_stack"
```

To update a name after confirming ownership, use `update-stack` with the same flags and wait for `stack-update-complete`. Use the exact role on deletion or rollback recovery too. Direct Route 53 writes and DNS change sets are unavailable. Keep application resources in a different stack using employee credentials.

When `PEROTTINO_PROJECT_CERTIFICATE_ARN` is set, reuse the platform ACM certificate for a single label such as `game.$PEROTTINO_PROJECT_DOMAIN`. Check its status and covered names with `aws acm describe-certificate --region us-east-1 --certificate-arn "$PEROTTINO_PROJECT_CERTIFICATE_ARN"`. Include the ARN and exact alias in the endpoint configuration you propose. Keep the validation CNAME intact. Never request a duplicate certificate or try to retrieve a private key. The wildcard excludes the bare zone and nested names.

DNS alone cannot establish HTTPS. A CNAME directly to a Lambda URL does not give the app a valid custom-domain certificate. Use a mapped HTTPS site when available. Otherwise propose an endpoint with the exact alias to the operator. Verify public DNS, TLS, content and access to protected routes before sharing a link.

## Publish a mapped HTTPS site

Use `capabilities.list` for the capabilities configured on this turn. If `PEROTTINO_PROJECT_HTTPS_SITES` exists, read its public list of `host` and `functionName` pairs. Agree on the site with the delivery owner, confirm ownership, and use that exact function name in your project stack. Use a public HTTPS Lambda URL and apply all required project tags and release provenance directly to the function. Enforce access checks at the app since the origin is public too. Never derive an OAuth callback from a request's Host header.

1. Check `node /app/scripts/publish-site.mjs status <label>` and verify the origin independently.
2. Run `node /app/scripts/publish-site.mjs publish <label>`. It creates a separate record-only stack for an unused name. Wait for completion, inspect its state and repeat publish to enable the mapped endpoint. A DNS conflict needs investigation. Preserve existing records.
3. Check status and wait for CloudFront deployment. Verify the public hostname in a fresh browser, including an authenticated route if applicable. Retain the origin, DNS stack, release commit, endpoint, operations owner and rollback steps in the shared handoff.
4. To withdraw a site, `disable` stops the distribution after propagation. It leaves the DNS record and direct origin in place. Also restrict the origin if access needs to end.

## Customer accounts

When `PEROTTINO_PROJECT_CUSTOMER_AUTH` is set, parse its JSON. Use those public Cognito settings for the registered application only. Its exact `CallbackUrl` is the route to serve and `LogoutUrl` is the return destination. Keep the application HTTPS hostname stable across releases. Customers sign themselves up, verify email, sign back in and recover passwords through the managed login UI at `LoginOrigin`. Offer Google only when `GoogleEnabled` equals the string `"true"`. Native sign-up also accepts Gmail addresses.

Use authorization code with S256 PKCE, a random state and nonce per transaction, and the exact callback. Validate signatures against the pinned `Issuer`, client binding to `ClientId`, expiry, token use and verification status. Keep sessions in a durable shared store for multiple instances and use Secure HttpOnly cookies. Identify the owner by issuer and subject. Enforce resource access server-side, including from the direct origin. End both the application and Cognito sessions at logout. Keep passwords, codes, cookies, tokens, private keys and secret values out of logs, shared files, chat and screenshots.

Exercise first registration with an authorized mailbox, confirmation, sign-out, return, recovery, isolation across customers and persistence. Label any untested or blocked steps explicitly. A working sign-in page alone does not establish a successful customer journey.

## Review the experience

For a server or browser session spanning turns, see [resident tools](RESIDENT-TOOLS.md) and run `node /app/scripts/workspace.mjs help`. A task replacement starts an empty local workspace.

For trusted local builds, start the app on loopback. In Node use `const {chromium} = require('/app/node_modules/playwright-core')` and `await chromium.launch({executablePath:'/usr/bin/chromium-headless-shell'})`. Reuse one browser with separate contexts for different users. Close it after testing. Use the managed browser for the public entry point and untrusted pages. Review first use on small and large screens, keyboard navigation, recovery from mistakes and concurrent use. Share findings and evidence with the author and verify fixes independently.
