# Platform architecture charter

These are standing decisions for the platform development partner. Use them with the [engineering contract](../ENGINEERING.md#product-architecture-decisions) and [employee autonomy rules](../AGENTS.md#employee-autonomy) when reviewing a design, a diff or a release. These records do not enter employee prompts.

| Principle | Review question |
| --- | --- |
| [Dedicated compute](decisions/004-resident-compute.md) | Does each active employee retain a dedicated, long-running Fargate task, identity, local workspace and ability to receive messages during work? |
| [Employee ownership](decisions/002-employee-ownership.md) | Can employees do the work directly, use temporary help or hire for continuing ownership? Can they wait quietly when there is nothing useful to do? |
| [Organic staffing](decisions/005-staffing.md) | Can the company choose its roles and reporting structure? Can any active employee hire within headcount? Do directory relationships govern dismissals and transfers? Does the owner alone edit SOUL? |
| [Communications](decisions/006-communications.md) | Can the owner reach any employee? Do we verify sender authority, separate personal delivery from team visibility and distinguish a reply from follow-through? |
| [Work and memory](decisions/007-work-and-memory.md) | Do goals and notes stay with the employee? Can employees share durable files and use the board voluntarily? Are automated notices identifiable? |
| [Technology freedom](decisions/009-product-delivery.md) | Would another architecture meeting the owner’s actual outcome pass? Are shared tools and integrations optional where the mandate leaves the choice open? |
| [Employee tools](decisions/003-employee-cli.md) | Can employees discover and use each custom company capability through `employee help` and the `employee` CLI? Keep established tools such as AWS CLI, Git and GitHub CLI directly available. |
| [Development and review](decisions/010-workspaces-and-review.md) | Can every employee write, run, test and push code directly? Can a different employee independently review the exact revision through a distinct GitHub identity? |
| [Direct AWS use](decisions/008-employee-infrastructure.md) | Does the employee task role have exactly one unconditional Allow for all actions on all resources across all attached and inline policies? Can an employee choose a new service and deploy directly without a new grant or intermediary? |
| [Resource protection](decisions/008-employee-infrastructure.md#release-checks) | Does the dedicated worker boundary protect existing infrastructure and DNS? Is every supplemental statement a necessary, explained Deny? Test both employee workloads and protected targets, including the platform, unrelated projects, credentials and account controls. |
| [Configuration](decisions/011-model-routing.md) | Can the owner steer instructions, models and effort without a release and see what each resident loaded? |
| [Costs and credentials](decisions/012-costs-and-credentials.md) | Are estimates, reported charges, warnings, purchasing authority and access to credentials distinct? Can we show who can read shared checkout before approval and who can rotate it? |
| [Visibility and control](decisions/013-owner-visibility.md) | Can the owner see actions, outcomes, decisions and costs, set authority and choose when to suspend or resume? Keep sensitive information private. |
| [Reproducibility](decisions/014-platform-delivery.md) | Can a fresh operator reproduce the release from Git, infrastructure as code and separately managed configuration? Keep company products separate from platform code. |
| [Assessment integrity](decisions/015-assessment-protocol.md) | Did the team deliver the customer outcome independently? Can we identify the exact attempt, interventions, missing proof and verified result? |

Follow the [project lifecycle](decisions/001-platform-lifecycle.md). When a decision changes, record the date, reason and superseded choice in the [decision history](decisions/README.md). Reconcile conflicting instructions in the same update. Keep proposals in their iteration until the owner decides.
