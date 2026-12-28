# Platform architecture charter

These are standing decisions for the platform development partner. Use them with the [engineering contract](../ENGINEERING.md#product-architecture-decisions) and [employee autonomy rules](../AGENTS.md#employee-autonomy) when reviewing a design, a diff or a release. These records do not enter employee prompts.

| Principle | Review question |
| --- | --- |
| Dedicated compute | Does each active employee retain a dedicated, long-running Fargate task, identity, local workspace and ability to receive messages during work? |
| Employee ownership | Do employees control their own goals, notes, decisions and organization? Does [shared work](decisions/002-employee-ownership.md) leave execution with employees? Can they wait quietly when there is nothing useful to do? |
| Organic staffing | Can the company choose its own roles, hiring, delegation and reporting structure within owner policy, without a hardcoded executive hierarchy? |
| Technology freedom | Would another architecture meeting the owner’s actual outcome pass? Are shared tools and integrations optional where the mandate leaves the choice open? |
| [Employee tools](decisions/003-employee-cli.md) | Can employees discover and use each custom company capability through `employee help` and the `employee` CLI? Keep established tools such as AWS CLI, Git and GitHub CLI directly available. |
| Direct AWS use | Can employees build and publish through their task role with broad native service access? Avoid inserting an infrastructure intermediary. |
| Resource protection | Do focused restrictions preserve existing infrastructure, unrelated projects, DNS, credentials and account administration? Check [all four policy families](../infra/EMPLOYEE-AWS-ACCESS.md#employee-policy-families) and the effective boundary. |
| Visibility and control | Can the owner see actions, outcomes, decisions and costs, set authority and choose when to suspend or resume? Keep sensitive information private. |
| Reproducibility | Can a fresh operator reproduce the release from Git, infrastructure as code and separately managed configuration? Keep company products separate from platform code. |

When a project decision changes, record the date, reason and superseded choice in the [decision history](decisions/README.md). Reconcile conflicting instructions in the same update. Keep proposals, such as mandatory subagent execution, in their iteration until the owner decides.
