# Projects, source and handoffs

Platform source, infrastructure definitions, build scripts and tests ship together on `feature/reproducible-ceo` in the platform repository through a single PR to `main`. Employee-built applications use the projects repository. [Platform deployment PR](https://github.com/The-CarL/perottino-co-platform/pull/1)

Employees can use Git and GitHub CLI directly on every working turn. Their checkout belongs to their employee identity. They choose a branch, edit files, run the repository’s tests and push work with the projects PAT. A company task ID is optional. Record the branch, PR, exact SHA and any uncommitted work in durable storage when continuity matters. A replacement Fargate task starts with fresh local disk and can restore a published branch.

For projects using the shared catalog:

1. Call `project.create` with a name, or use `project.list` to find an existing project. Files stored under `apps/<projectId>` are available through the catalog’s snapshot reader.
2. Read repository guidance, work on the chosen branch, run the tests and open a PR against the default branch. Call `project.handoff` with the project ID, branch, PR number and exact commit SHA. For updates, include the previous catalog SHA as `previousSha`. The service verifies the head and PR target with GitHub.
3. Ask another employee for feedback in chat or email. For formal approval the reviewer checks out and tests the proposed SHA. Their `project.review` publishes the independent verdict using the enrolled reviewer GitHub App. Include the project ID, commit SHA, decision and note.
4. An employee can merge an approved PR from their checkout using `gh pr merge --match-head-commit`. With `project.merge.confirm`, the company records GitHub’s observed merge for the reviewed SHA. [GitHub CLI merge](https://cli.github.com/manual/gh_pr_merge)

Existing task-bound catalog handoffs retain their original branch and reviewer checks.

## Git credentials

Configure `projectsRepository` as the GitHub `owner/name` and initialize its default branch. Scope the writer PAT to that repository with **Contents** and **Pull requests** set to **Read and write** and **Metadata** set to **Read**. Keep the platform repository and production deployment credentials separate. [GitHub fine-grained PAT permissions](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)

ECS uses the task execution role to resolve the writer secret and inject `GH_TOKEN` at container launch. GitHub CLI reads it directly and Git uses the CLI's HTTPS credential helper for github.com. Processes launched for project work can access this token. GitHub attributes writer operations to the shared account. The platform tracks authors and reviewers by employee ID. Rotate the secret and replace resident tasks after checkpointing to pick up a new value.

The Git Lambda reads GitHub PR metadata and committed source for handoffs and independent reviews. Only the Lambda can read the reviewer App secret. Enrolling the App is required for a hosted employee approval or change request. Existing handoffs and review history retain their original PR and SHA.

## Provision or recover the credential slot

Deploy the [credential stack](github-pat.yaml) once per target account and region. Its stable writer and reviewer paths, `/perottino-co/github/pat` and `/perottino-co/github/reviewer`, bind to the company projects repository and can serve multiple release environments. Reuse the owning stack and its outputs when the slots already exist. Pass its `ProjectsGitTokenArn` output to the hosted configuration as `projectsGitSecretArn`. For a new installation with an empty writer slot, omit the Git secret ARNs from the hosted configuration until the owner supplies the PAT. ECS needs an AWSCURRENT writer version to launch a task that references it. In Secrets Manager, edit the secret value in **Plaintext** and enter the token itself. Keep the value out of CloudFormation parameters, project files and logs.

If a previous deployment retained the slot, record its full ARN using `DescribeSecret`. If it is in the recovery window, use `RestoreSecret` and verify that its deletion date has cleared. Preserve its existing versions. To adopt it into a new tagged stack, first create the stack with its final project tags and an empty resource set. A template can declare a conditional `AWS::CloudFormation::WaitConditionHandle` with a false condition for this step. Keep that declaration while importing `ProjectsGitToken` from the credential template, using the full secret ARN as the resource identifier `Id` and its existing retention policies. Leave tags and outputs unchanged during the import. Review the change set for exactly one `Import` action and confirm the physical ARN after execution. Then update the stack to the repository template, verify the ARN output, and enable termination protection. [Import resources into a stack](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/resource-import-existing-stack.html)

## Enroll the GitHub reviewer

The credential stack creates a separate retained, empty Secrets Manager secret, `/perottino-co/github/reviewer`. Pass its `ProjectsGitReviewerSecretArn` output as `projectsGitReviewerSecretArn` in the hosted configuration. Only the review Lambda reads it. GitHub branches requiring a native approval count approvals from eligible independent GitHub identities.

For a company-owned reviewer, register a GitHub App with repository **Pull requests** set to **Read and write** and the webhook disabled. Install it only on the projects repository. Record the App ID from its settings and the installation ID from the installation settings URL. Generate an RSA private key in the App settings. In Secrets Manager’s **Key/value** editor add `appId`, `installationId` and `privateKey`; paste the entire multiline PEM in the last value. The resulting secret is a JSON object. The review Lambda exchanges that key for a short-lived installation token scoped to the projects repository and its pull requests. [Register a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) · [Install a GitHub App](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app)

## Local verification

The local backend keeps a bare Git repository under its data directory. The deterministic company simulator uses local Git commits and review refs. Run `node --test test/employee-checkout.test.mjs test/native-workflow.test.mjs` to exercise the pinned Codex CLI against a local Bedrock response fixture, Git in separate employee checkouts, and publication and merge readback against a GitHub API fixture. A protected merge on GitHub also requires the installed reviewer App.
