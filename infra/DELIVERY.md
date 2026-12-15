# Deploying an employee-built project

Workers read the [workspace deployment guide](WORKSPACE.md) at `/app/reference/WORKSPACE.md`. The [public HTTPS example](examples/public-https.json) is packaged alongside it. Every trusted workspace has a local Chromium executable and Playwright for loopback UI tests. A small task can reuse a single browser with independent contexts. Use AgentCore Browser for an independent check of a hosted application.

The project role supports versioned Lambda releases, alias updates and rollback within the application prefix. Employee and application roles can include condition checks in DynamoDB transactions on project tables. Publishing an endpoint uses the supplied execution role and a project function's own HTTPS URL. The two resource permissions restrict anonymous invocations to that URL. No extra platform deployer or DNS access is needed. The namespace belongs to the entire installation. Employees can affect other applications in it. Reserve it for company workloads and keep unrelated infrastructure outside it.

Every resident employee can build from its own Fargate workspace. The assignment defines the outcome. A command-line tool might need a tested executable and a pull request. A web service might also need a running endpoint, persistent data and a way to remove the deployment. An employee can publish guidance in the projects repository or a versioned company file for others to follow. [Git workflow](PROJECTS.md)

For multi-turn local work use [resident processes and browser contexts](RESIDENT-TOOLS.md). For a stable custom host provision a [mapped HTTPS endpoint](project-dns/HTTPS.md) before publishing the worker release. For customer registration supply the verified [Cognito client configuration](cognito/README.md). These optional installation steps leave the site disabled until the delivery team publishes its own tagged origin and DNS record. The [game night assessment](GAME-NIGHT.md) defines independent live acceptance.

## From an assignment to a running application

1. Read the project’s README, applicable `AGENTS.md` files, the requested outcome, its own agenda and linked company guidance. Recover an existing checkout from the recorded repository, branch and SHA when continuing work. Keep build and deployment instructions alongside the application so another employee can reproduce them.
2. Make and test the change in the employee checkout. When the assignment includes infrastructure, put the IaC in the same project and inspect the changes against the intended AWS account, region and existing stack. Use the AWS CLI or SDK with the ECS task credentials. A project that uses CDK can synthesize locally and submit its template to CloudFormation with the CLI under the task role.
3. Push with Git and open the PR with `gh`. For projects using the company catalog, record the PR, branch and exact head with `project.handoff`. A second employee checks out that head and runs the relevant checks. The GitHub review Lambda publishes the peer’s verdict through the independent GitHub App. The authorized employee merges with `gh` and confirms the result through `project.merge.confirm`.
4. Deploy when the project’s instructions call for it. Check the workload through its actual entry point. Include the released SHA, test commands and results, stack and endpoint if applicable, and any expiry or cleanup instructions in the task handoff. A replacement employee can find the project from the goal, recover the source, and inspect the deployment before changing it.

## AWS resources and credentials

The employee obtains short-lived AWS credentials through the ECS task role provider. `AWS_REGION` identifies the deployment region. The worker environment provides `PEROTTINO_PROJECT_AWS_PREFIX` for stack, Lambda function and DynamoDB table names (Lambda logs use `/aws/lambda/<function-name>`), a separate `PEROTTINO_PROJECT_BUCKET_PREFIX` for private S3 buckets, `PEROTTINO_PROJECT_AWS_SCOPE` for attribution, and `PEROTTINO_PROJECT_RUNTIME_ROLE_ARN` for the project Lambda execution role. Both name prefixes include a trailing hyphen. Choose a distinctive short project suffix and stay within the target service’s name limits.

The worker supplies a base tag map in `PEROTTINO_PROJECT_AWS_TAGS`. Include it when synthesizing application infrastructure and add the deployment’s own source revision and run attribution. The required ownership tags include `factory:s` and `perottino:assessment` set to the supplied scope, and `perottino:purpose=project-workload`. Use the reviewed names and tags on the stack and its resources. The role supports project CloudFormation stacks, Lambda functions and Function URLs, CloudWatch Logs, DynamoDB, private S3, SQS, SNS, ECR, API Gateway REST APIs and isolated EC2/VPC workloads. Pass the provided runtime role or a matching scoped service role to application Lambda functions. Submit CloudFormation calls under the employee task credentials in the target region. The identity policy and destination permissions boundary together determine which calls succeed. All employees share the installation’s project resource namespace. Use the project’s own suffix and check resource ownership before updating existing infrastructure. A custom project endpoint and its AWS usage persist independently of an employee’s task. [Hosted configuration](HOSTED.md) · [Assessment costs](ASSESSMENT-BUDGET.md)

## Shared account permissions

The role combines inline grants with [immutable managed policies](project-permissions.mjs) and [isolated networking](project-network.mjs). Employees deploy workloads directly with the AWS CLI or SDK. The employee API provisions bounded service roles. All employees share one project area. IAM isolates that area from the platform and other projects in the account. Within it, use distinct application names, check deployment records and coordinate changes with the owning team. Employees have no account administration role. The app execution role gets project data, messaging and log access. It cannot deploy apps.

Reserve workload names and paths exclusively for employees. Check new prefixes before adding permissions, including CodeBuild projects and log groups, ECS clusters and logs, custom EventBridge buses, Aurora clusters and writers, project secrets and the application role path. Before the first rollout or a namespace change, verify that no existing stacks, Lambda functions or log groups, tables, queues, topics, registries or buckets occupy the corresponding names. For the shared factory deployment, the new prefix ends in `-r-work-`. Resources under the former `-r-app-` prefix are outside the grant. Inventory and explicitly migrate any active applications before upgrading. Keep existing DNS and unrelated resources unchanged. No bulk tagging is necessary. A prefix is an ownership boundary for AWS operations that lack tag conditions. Never allocate names in it to unrelated infrastructure.

Use [release staging](../scripts/stage-hosted-template.mjs) for every new installation and upgrade. It derives the exact policies from the account, region and installation, reads back existing versions, and creates missing ones with full provenance tags. AWS::IAM::ManagedPolicy cannot tag at creation. The operator requires IAM GetPolicy, GetPolicyVersion, ListPolicyTags, CreatePolicy and TagPolicy under the project path and authority to attach and detach those policies from the worker role through CloudFormation. The release receipt lists the worker policy ARNs. The template's employee API environment also pins a separate `application-runtime` managed policy. Staging verifies this extra policy alongside the worker policies. Keep it off the employee task role. Verify the destination boundary permits the required actions and record both sets of ARNs privately. A policy change gets a new content-derived name. Rollback reattaches the earlier documents. Inventory unattached policy versions for separately reviewed retirement. Staging never edits or deletes them. Keep these artifacts with the platform when clearing company data.

In this region, DescribeLogGroups and selected EC2 discovery calls expose account metadata. Log content remains restricted to application groups. Resource tags on the generated REST API ID constrain child operations. Network writes require create-time tagging or previously owned dependencies. Some limits, including instance count, security group ports, aggregate cost and reserved concurrency, require operational oversight. The employee guide covers those responsibilities. A separate account is the path to broader access for services that lack safe isolation here.

## Expanded application permissions

The [employee instructions](WORKSPACE.md) cover service choices, exact role inputs and DNS commands. These grants describe the intended scope. Verify account boundaries, regional availability and the live workflow separately.

- [Application roles](project-roles.mjs) use the existing employee API and the `application.role` operation. The [role manager](../src/project-roles.mjs) fixes trust to a single service, requires the destination permissions boundary, and checks the role identity and attached policy. It generates role names under `/factory/<scope>/work/`. Employees can pass each role only to its matching service. Inventory existing application roles before changing the pinned runtime policy. Older attachments need an explicit migration.
- [Builds and compute](project-compute.mjs) support isolated CodeBuild projects and their CloudWatch logs. ECS cluster management does not grant task placement. RunTask lacks subnet IAM conditions, and service-linked target registration can affect shared load balancers. Keep workload deployments on supported paths.
- [Data](project-data.mjs) includes scoped Cognito pools, Secrets Manager, Aurora PostgreSQL Express and encrypted EFS endpoints. The task supplies separate RDS and secret prefixes. The application role checks the `perottino:application` tag for secret reads, EFS data and database connections. DynamoDB and S3 remain shared within the installation.
- [Events and telemetry](project-events.mjs) restrict custom buses and rules by prefix and ownership, and every target to a project queue or topic. Application roles can emit traces and telemetry to regional X-Ray. Open **AWS permission failures** on the dashboard for observed denials, employee, action, reason and available resource fingerprints. This view depends on errors surfacing in supported tool output. Check AWS service events directly for missing evidence.

## Optional DNS and HTTPS

Follow the [delegation procedure](project-dns/README.md) with an authorized DNS operator. Only after verification, add the private `projectDns` output to the factory-scoped hosted configuration and redeploy. The child name must equal `apps.<mailDomain>`. Workers receive four DNS variables and pass one dedicated CloudFormation role for record-only stacks. The employee role retains its direct Route 53 deny. The operator owns the single parent NS delegation. Keep existing parent records unchanged.

### Shared wildcard certificate

The platform owns one non-exportable, DNS-validated ACM public certificate for `*.apps.<mailDomain>` in `us-east-1`. A certificate for `*.co.example.org` covers `game.co.example.org`. For `game.apps.co.example.org`, use `*.apps.co.example.org`. Each wildcard matches exactly one label. It cannot cover the zone apex or multiple levels.

1. Verify the child zone, ARN ownership, installation scope and region. Check for existing certificate stacks, matching ACM requests and validation records before creation. Keep all release inputs and receipts private. For a fresh installation use the following shape for `CERT_CONFIG.json`, substituting the verified installation values. Use the same three project tags as the worker for input validation. The template gives the platform certificate its own `application-certificate` purpose and omits the assessment tag.

   ```json
   {
     "account": "111111111111",
     "region": "us-east-1",
     "scope": "01234567-89ab-cdef-0123-456789abcdef-dev",
     "factoryScopedNames": true,
     "domain": "apps.co.example.org",
     "zoneId": "ZEXAMPLE",
     "tags": {
       "factory:s": "01234567-89ab-cdef-0123-456789abcdef-dev",
       "perottino:assessment": "01234567-89ab-cdef-0123-456789abcdef-dev",
       "perottino:purpose": "project-workload"
     }
   }
   ```

2. Generate the template with `node infra/project-edge.mjs CERT_CONFIG.json PROVENANCE.json > certificate.json`. Use fresh platform provenance for the same scope. Review the single retained certificate resource, wildcard and validation zone. Use an authorized operator to create the protected stack `factory-<scope>-r-application-certificate` in `us-east-1` with the certificate's tags, a unique client token and termination protection. CloudFormation creates the validation CNAME in the child zone. Preserve that record across resets. If interrupted, reconcile the stack ID and ACM status before retrying.
3. Require stack completion, matching domain, ACM status `ISSUED`, successful DNS validation and public resolution of the expected CNAME. Copy the stack's `CertificateArn` to `projectDns.certificateArn` in the private hosted config. The release identity needs `acm:DescribeCertificate` on this ARN in `us-east-1`. Staging verifies the issued wildcard and DNS validation before creating any worker policies. Redeploy. Every worker receives the ARN in `PEROTTINO_PROJECT_CERTIFICATE_ARN`. Employee permissions allow inspection of that exact tagged certificate. The private key stays in ACM.
4. For an approved public origin, extend the private certificate configuration with the issued `certificateArn` and a nonempty `sites` array. Each entry supplies a single `host` label, the verified public Lambda URL or API Gateway `origin` hostname and optionally an API `stage`. Generate the separate distribution stack with `node infra/project-edge.mjs EDGE_CONFIG.json PROVENANCE.json > edge.json`. Use the application's own provenance. An operator provisions the distributions. Employees can publish the corresponding child records and invalidate the approved caches. Enforce access controls at the origin and verify HTTPS on the public alias.

Keep the certificate associated with a supported AWS service and the validation CNAME publicly resolvable for managed renewal. Monitor expiration and ACM renewal eligibility, especially if all sites are removed. A new unused certificate may be ineligible for renewal until associated. For a legacy distribution stack that owns a certificate, first apply retention to that resource in its original template. Migrate each distribution to the shared certificate and verify its aliases before separately reviewing retirement of the old certificate.

## Operator deployment check

Use the [one-shot check](../scripts/prove-project.mjs) with the deployed worker task definition in a suspended, empty assessment. Launch one standalone Fargate task with the usual network settings, a distinct group outside the employee lifecycle, no agent ID or capability, and a command override. Supply the actual deployed source identity and a never-used eight-digit lowercase hex run suffix.

```sh
node scripts/prove-project.mjs --run "$RUN" --commit "$SHA" --account "$ACCOUNT" \
  --region "$REGION" --role "$WORKER_ROLE_NAME" --repo "$REPOSITORY" \
  --branch "$BRANCH" --author "$AUTHOR"
```

With sufficient spare regional capacity, add `--concurrency` to reserve one execution for the temporary function. The check verifies the caller, rejects collisions, creates a public HTTPS endpoint with synthetic receipts, verifies response, logs and storage, publishes an update, forces a failed version publication and checks rollback. It removes its own stack by ID and verifies absence. Check the task's exit code and its `passed` event. Independently confirm the stack, table, function URL, function and log group are gone. If interrupted, match the exact proof tag and stack ID before recovery. Never retry under a broader employee identity.

## Upgrading an existing company

Earlier releases could serve static applications from one shared API and maintain temporary queues through a separate control stack. Before executing a change set that removes those endpoints, query both `V2#PUBLICSITE#PREVIEW` and `V2#PUBLICSITE#PRODUCTION` in the existing company table and check the `slots` record in `V2#INFRA#CONTROL`. Compare queue allocations with the actual scoped SQS resources in the designated region and identify consumers. Check the existing API, function names and any independently deployed queue stack against the release inventory.

For a project with an active publication, deploy from its recorded source into project-owned infrastructure and verify its new URL with its consumers. Account for every occupied queue and its messages before retiring the old queue stack and its expiry schedule. Once the dependencies have been accounted for, apply the hosted change set and retire any separately installed queue stack under its own reviewed change set or teardown. Project records, Git SHAs, prior build receipts and company audit history remain in the retained stores. An upgrade checks the current deployment through resource readbacks and health checks. A new end-to-end test starts a fresh run and thread. [Platform release procedure](PORTABILITY.md)
