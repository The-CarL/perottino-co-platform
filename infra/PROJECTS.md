# Projects, source and handoffs

Platform source, infrastructure definitions, build scripts and tests ship together on `feature/reproducible-ceo` in the platform repository through a single PR to `main`. Employee-built applications use the projects repository. [Platform deployment PR](https://github.com/The-CarL/perottino-co-platform/pull/1)

A project belongs to an accountable employee and starts under a work goal. Its record holds its ID, repository, application path, originating goal and most recent committed handoff. An owner, CEO or accountable employee can attach a later goal, so a change request can continue the original application. An employee with an active, assigned task on an attached goal can publish the work. The project retains its identity when the employee process restarts.

## Write, test and push

Every hosted employee with project access has a writable directory in its own resident Fargate container. During a coding assignment it can clone the projects repository over HTTPS, create a branch, edit files, and run builds and tests with its native shell. A normal Git commit is local. The same employee uses `git push` and `gh pr create` when its change is ready.

1. Create or look up the project. For maintenance work, attach the new goal to the existing project and check its latest handoff and the target branch on GitHub.
2. Use the task branch `jobs/<projectId>/<taskId>` and the application directory `apps/<projectId>`. Reuse the branch and PR on retries. Read applicable AGENTS.md and README instructions in the checkout and any team guidance linked from the goal. Run the project’s test commands in that checkout. Check the diff and commit locally.
3. Push the branch, open the PR against the repository's default branch and use `git rev-parse HEAD` for its exact commit. Register that result with `project.handoff`, supplying `projectId`, `prNumber` and `commitSha`. For a subsequent handoff, supply the previous recorded project SHA as `previousSha`. The broker verifies the PR on GitHub and records its branch, SHA, employee and task. Record the test commands, results and any requested deployment evidence in the task submission. [Deploying application infrastructure](DELIVERY.md)
4. Ordinary pulses reuse the employee's workspace. Fargate discards the task's local disk when it stops. Push work in progress and record its branch and SHA in task progress before a planned stop. A replacement task can clone the same branch and recover the PR and handoff. Unpushed edits can be lost.

## Review and merge a project PR

Submission queues the work for its designated reviewer. A manager can also assign a separate review task to another employee under a goal attached to the project. For example, Ada opens the PR and Kai reviews it.

1. Kai opens the PR in his own checkout, reads the diff against the base, checks out its submitted commit and runs the relevant tests. He verifies `git rev-parse HEAD` against the submitted SHA and records his findings.
2. Kai calls `project.review` with the project, producing task ID, reviewed SHA, `approve` or `changes`, and a note. The broker checks his assignment and that he is a different employee from the author. The review Lambda submits his verdict using a short-lived GitHub App installation token. GitHub shows the App as the reviewer and the review identifies Kai and the commit. The note is available in the company workspace.
3. If changes are needed, Ada fixes the existing branch and updates the handoff. Kai reviews the new SHA. When the assignment calls for integration and the required checks and approval pass, Kai uses `gh pr merge <number> --merge --match-head-commit <reviewed-sha>`. The projects PAT authenticates this ordinary merge. Configure branch protection on the projects repository to require a review, dismiss stale approvals when new commits are pushed, and disallow bypass for the writer.
4. Kai calls `project.merge.confirm` with the project, producing task and reviewed SHA. The broker reads the GitHub result, records the merge SHA and makes it available for the manager's handoff. An open or changed PR cannot establish a completed merge. [GitHub CLI merge](https://cli.github.com/manual/gh_pr_merge)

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
