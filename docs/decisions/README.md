# Decision history

Start with the [architecture charter](../PRINCIPLES.md) for review questions and [current state](../STATE.md) for what is live. The [owner feedback](../history/owner-feedback.md) traces the requests. The [iteration index](../iterations/README.md) orders the evidence by date. [AGENTS.md](../../AGENTS.md#project-references) connects these records to implementation and review.

Decisions 001–003 retain their original acceptance dates. We reconstructed 004–015 by subject on 28 December 2026 from the surviving instructions, changes and assessments. These numbers identify decisions independently of iteration numbers. Each historical entry separates the current direction from older choices and open verification. A reconstruction date carries no new approval.

## Decisions by subject

| ID | Topic | What to preserve |
| --- | --- | --- |
| 001 | [Development lifecycle](001-platform-lifecycle.md) | Record decisions, releases and findings in the platform repository. Keep the operator skill out of employee prompts. |
| 002 | [Continuing ownership](002-employee-ownership.md) | The person accepting an outcome stays responsible. Use direct work, a temporary helper or a hire according to the need. |
| 003 | [Employee CLI](003-employee-cli.md) | Expose custom tools consistently. Keep established tools native and shared tools optional. |
| 004 | [Resident compute](004-resident-compute.md) | A dedicated Fargate task stays available. A quiet poll needs no inference. Turn state and durable state have different lifetimes. |
| 005 | [Staffing and authority](005-staffing.md) | Any active employee can hire within headcount. Management follows reporting lines. Only the owner edits SOUL. |
| 006 | [Mail and chat](006-communications.md) | Use personal addresses, unambiguous aliases and authenticated owner direction. Separate inbox delivery from company-wide reading. |
| 007 | [Work and memory](007-work-and-memory.md) | Keep notes personal, share artifacts by reference and use epics and tasks when helpful. A notice carries its source. |
| 008 | [Employee AWS access](008-employee-infrastructure.md) | One unconditional wildcard Allow on the worker role. The dedicated boundary protects existing infrastructure and DNS. Only necessary supplemental denies. Verify effective access under the employee identity. |
| 009 | [Product delivery](009-product-delivery.md) | Employees choose their stack, including customer identity and HTTPS. Verify the real customer journey on the intended host. |
| 010 | [Workspaces and review](010-workspaces-and-review.md) | Develop and test in the employee container. Separate the shared writer identity from an independent review of the exact revision. |
| 011 | [Model routing](011-model-routing.md) | Configure Bedrock models and effort by scope. Check what each resident actually loaded. |
| 012 | [Costs and credentials](012-costs-and-credentials.md) | Distinguish measured usage, estimated cost, reported AWS charges, payment authority and secret enrollment. |
| 013 | [Owner visibility](013-owner-visibility.md) | Connect events to employee actions and verified outcomes. Keep private content out of operational traces. |
| 014 | [Platform delivery](014-platform-delivery.md) | Reproduce one platform branch locally and through IaC. Confirm the deployed revision separately from the source. |
| 015 | [Assessment protocol](015-assessment-protocol.md) | Observe one authorized assignment, disclose interventions and distinguish suspension, reset and removal of a product. |

## Tracker coverage

The [feature list](../FEATURES.md) and [bug tracker](../../BUGS.md) own status and follow-up. Each row points to the decisions that explain the request or failure. A feature can remain open even when part of the design has shipped. Bug references confer no permission to implement a fix.

| Owner concern | Feature or principle | Related defects | Decisions |
| --- | --- | --- | --- |
| One writer account and a distinct reviewer | [1 Review and merge](../FEATURES.md#feature-1) | [BUG-015](../../BUGS.md#bug-015--private-owner-contact-detail-appeared-in-project-source) | [010](010-workspaces-and-review.md) · [014](014-platform-delivery.md) |
| Reach employees and correspond externally | [2 Outbound mail](../FEATURES.md#feature-2) · [10 Shared mailboxes](../FEATURES.md#feature-10) | [BUG-001](../../BUGS.md#bug-001--ceo-redirects-the-founder-to-the-ceo) · [BUG-002](../../BUGS.md#bug-002--employees-do-not-recognize-the-owner-by-email-at-their-regular-addresses) · [BUG-009](../../BUGS.md#bug-009--threaded-reply-loses-earlier-context-after-a-week) · [BUG-010](../../BUGS.md#bug-010--project-handoffs-arrive-outside-the-founder-inbox) | [006](006-communications.md) · [007](007-work-and-memory.md) |
| Distribute native apps through both stores | [3 Mobile publishing](../FEATURES.md#feature-3) | — | [009](009-product-delivery.md) · [014](014-platform-delivery.md) |
| Carry employee identity across services | [4 Employee identity](../FEATURES.md#feature-4) | — | [005](005-staffing.md) · [006](006-communications.md) |
| Separate authority to pay from access to integrations | [5 CFO approval](../FEATURES.md#feature-5) · [14 Shared secrets](../FEATURES.md#feature-14) | [BUG-016](../../BUGS.md#bug-016--employee-operating-guidance-is-tied-to-worker-releases) | [011](011-model-routing.md) · [012](012-costs-and-credentials.md) |
| Verify public play, accounts and controls | [6 Customer accounts and HTTPS](../FEATURES.md#feature-6) | [BUG-003](../../BUGS.md#bug-003--staged-game-sign-in-returns-http-503) · [BUG-004](../../BUGS.md#bug-004--first-playable-frame-lags-behind-multiplayer-connection) · [BUG-005](../../BUGS.md#bug-005--a-guest-can-die-before-a-second-device-joins) · [BUG-006](../../BUGS.md#bug-006--browser-stall-causes-an-unnecessary-multiplayer-reconnect) · [BUG-012](../../BUGS.md#bug-012--a-game-update-briefly-runs-two-writers-for-one-world) · [BUG-013](../../BUGS.md#bug-013--game-session-state-can-become-inconsistent-across-browser-tabs) · [BUG-014](../../BUGS.md#bug-014--verified-staging-handoff-leaves-public-release-unresolved) | [009](009-product-delivery.md) · [015](015-assessment-protocol.md) |
| Transfer reports without changing their titles | [7 Reorganization and pending title edits](../FEATURES.md#feature-7) | — | [005](005-staffing.md) |
| Finish delegated work and own the service afterward | [8 Persistent workspace](../FEATURES.md#feature-8) · [9 Ongoing ownership](../FEATURES.md#feature-9) | [BUG-011](../../BUGS.md#bug-011--employee-goes-on-standby-after-reporting-only-a-component) | [002](002-employee-ownership.md) · [004](004-resident-compute.md) · [005](005-staffing.md) · [007](007-work-and-memory.md) |
| See decisions, response delays and follow-through | [11 Observability](../FEATURES.md#feature-11) | [BUG-007](../../BUGS.md#bug-007--ceo-acts-on-urgent-owner-email-without-promptly-acknowledging-it) · [BUG-008](../../BUGS.md#bug-008--work-continues-while-a-managers-stop-messages-wait-behind-earlier-conversations) | [006](006-communications.md) · [012](012-costs-and-credentials.md) · [013](013-owner-visibility.md) |
| Exercise direct employee authority through cleanup | [12 AWS access](../FEATURES.md#feature-12) | [BUG-017](../../BUGS.md#bug-017--worker-ownership-fallback-bypasses-a-reserved-name) · [BUG-018](../../BUGS.md#bug-018--first-tag-on-a-lambda-event-source-mapping-is-denied) | [008](008-employee-infrastructure.md) · [014](014-platform-delivery.md) |
| Verify platform deployments and repeat local checks | — | [BUG-019](../../BUGS.md#bug-019--the-deployment-runner-cannot-inspect-release-protections) · [BUG-020](../../BUGS.md#bug-020--local-reset-integration-can-exceed-the-test-timeout) · [BUG-021](../../BUGS.md#bug-021--iam-release-check-rejects-an-image-update) | [014](014-platform-delivery.md) |
| Apply a reusable setting across several roles | [13 Named profiles](../FEATURES.md#feature-13) | — | [011](011-model-routing.md) |
| Coordinate without a central work dispatcher | [15 Shared board](../FEATURES.md#feature-15) · [17 Notice attribution](../FEATURES.md#feature-17) | — | [002](002-employee-ownership.md) · [007](007-work-and-memory.md) |
| Use one interface for custom tools | [16 Reserved as a principle](../FEATURES.md#feature-16) | — | [003](003-employee-cli.md) · [008](008-employee-infrastructure.md) · [010](010-workspaces-and-review.md) |
| Collect revenue from company products | [18 Customer payments](../FEATURES.md#feature-18) | — | [009](009-product-delivery.md) · [012](012-costs-and-credentials.md) |
| Evaluate payment options designed for AI agents | [19 Stripe Link or a comparable provider](../FEATURES.md#feature-19) | — | [012](012-costs-and-credentials.md) |

## Maintaining the record

Keep a proposed alternative in its iteration until accepted. For a lasting change, use the next free decision ID. Record the decision date and status, owner direction, alternatives, consequences, evidence, verification gaps and conditions for reconsideration. Cite the source iteration here and link the decision from its dated row. Preserve superseded choices and link their successors both ways. Reconcile the charter, operating instructions, affected guides and tracker references in the same change.

For backfills, label the reconstruction date and distinguish an owner request, a source change and a verified result. Leave unknowns explicit. Keep private evidence outside Git. Use the [project lifecycle](../../.agents/skills/perottino-platform-lifecycle/SKILL.md) for the next assessment.
