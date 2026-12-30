# How owner feedback changed the platform

The owner wanted a company that could take a product brief, organize itself and maintain what it shipped. Each trial exposed a different gap between having a capability and using it well. This history reconstructs the feedback in the [assessment archive](README.md) and [chronological record](../iterations/README.md). Commit links date changes to the source. Where we have hosted results, we identify the scope of that evidence separately.

## The starting point

The owner used Naïve, Paperclip and OpenCompany as early reference points. The question was whether an owner-controlled installation could build a team on demand and maintain a real product in the owner's AWS account. The repository documents the [custom platform](../decisions/014-platform-delivery.md). Its history gives no comparative benchmark against those alternatives.

The early proposal paired a CEO mailbox with a recruiting service, promotion grants, durable assignments, short-lived tasks and template-based provisioning. The owner's later direction kept individual identities and a company directory, moved [execution](../decisions/004-resident-compute.md) and [work tracking](../decisions/007-work-and-memory.md) into employees’ hands, opened [hiring](../decisions/005-staffing.md) to every active employee and put [product infrastructure](../decisions/008-employee-infrastructure.md) under the employee task role. Use the later decisions when reviewing new work.

The original test was a small public-data application. One founder email would reach a CEO who could hire an engineer, deliver a preview, and take a change on the same thread a week later. The owner wanted to know what worked, how long it took, what it cost and when people had to intervene. The scope eventually grew to a live multiplayer game. The evidence for the original maintenance question is still split between [real elapsed time on a mail thread](../iterations/005-mail-continuity/assessment.md) and [a working same-day application change](../iterations/012-field-day/assessment.md).

The development contract also mattered from day one. Keep the platform and employee products in separate repositories, ship reproducible infrastructure, run local checks without asking the owner to operate them, and make the next account installable from source. The owner chose a single cumulative platform branch. Employees can use separate branches for independent product work. See the [early packaging work](https://github.com/The-CarL/perottino-co-platform/commit/8dc22b7c42963e2049ec485562f49bb52b6bb0c9) and the [infrastructure naming change](https://github.com/The-CarL/perottino-co-platform/commit/895a82d16a4c3167b084ab51c50b6e9f9e6636c2).

## 26–29 November · A resident employee needs room to act

**Compute.** The initial design ran an ECS task when work arrived. The owner wanted hiring to start an employee's own long-running, templated Fargate task. [Resident compute](https://github.com/The-CarL/perottino-co-platform/commit/8252b929874dfb04a634bd45b69a635a116fb4cb) addressed lifetime. A later cost-saving change [separated headcount from concurrent seats](https://github.com/The-CarL/perottino-co-platform/commit/55d3b267b617446c623a4e81a8a92fc9c1375085). That put the platform back in charge of who could work. A directory limit of 100 said little about how many employees could actually run.

**Communication.** A manager’s assignment to a new employee appeared in the owner’s personal conversation. A canned acknowledgment gave the impression that work had started. The owner wanted a clear distinction between participating in a DM and observing the company. The later request for company-wide visibility preserved that distinction. Employees should also be able to consult colleagues’ conversations without scanning everyone’s inbox on routine turns.

**Cost.** The owner withdrew the original proposal for hiring budgets and an inference wallet. [AWS reporting and payment requests](https://github.com/The-CarL/perottino-co-platform/commit/cadecc6f450e9f0ee1ab04dff03e34217d977766) separated spending analysis from obtaining a payment method. A monthly assessment allowance informs the owner. Only the owner decides when to suspend. CFO approval of actual purchases remains a separate [feature 5](../FEATURES.md).

## 3–8 December · Put the work inside the employee’s workspace

**Tools.** A central commit operation obscured where employees could clone, write and test code. The owner wanted ordinary developer tools available to every employee. [Native Git workspaces](https://github.com/The-CarL/perottino-co-platform/commit/e4a9a8b60ccfc550a7dc7bec1e8532adbbe3dad9) and [employee-run builds and deployments](https://github.com/The-CarL/perottino-co-platform/commit/e9b1b8a3d2124d25778bf368ea3e6aecee0a523e) moved those decisions into their containers. A shared GitHub writer can push code. Independent formal approval needs a distinct reviewer identity. Verify that GitHub accepted a review on the exact head before claiming that workflow passed.

**Owner experience.** The owner struggled to read the dashboard and reconstruct collaboration employee by employee. The [company feed](https://github.com/The-CarL/perottino-co-platform/commit/33298e3626f11e0c2823cb75f7e4d7a008929d24) brought chat and mail together for the current roster. The org chart should make reporting relationships visible to both the owner and the employees. Historical correspondence can survive ordinary staff changes. A fresh assessment requires an explicitly scoped cleanup.

**Shared context.** Every employee should have an address, access to coworkers by name, a browser, memory and space to work locally. A shared S3 location lets another employee pick up an artifact after a container exits. The [tool guidance](https://github.com/The-CarL/perottino-co-platform/commit/b6622cfb052a7d6f2f41c99ae4c78375eff77148) and [versioned attachments](https://github.com/The-CarL/perottino-co-platform/commit/30e9c92217e0dc71eceb21178e9d97659ec868f1) made collaboration more explicit. [Field Day](../iterations/012-field-day/retrospective.md) gave a concrete example when two peers recovered the designer’s work after a failed clone. Files, personal notes and the owner-controlled SOUL have different purposes and audiences.

**Work ownership.** The owner challenged the seats, central task transitions and mandatory review queues. [Personal agendas and dedicated compute](https://github.com/The-CarL/perottino-co-platform/commit/278f5d23bd6d6db6e4fa7587d938b10ac7790279) put work decisions and reminders in the resident. The owner can inspect commitments and outcomes. A worker with no worthwhile work can remain available quietly.

## 9–14 December · Separate external mail delivery from founder authority

The founder expected 50–100 messages a day and might initiate contact. The [9 December backlog](https://github.com/The-CarL/perottino-co-platform/commit/2e0ba0f5482d9bf1d2ca839528017ab305367207) still tracked production access, provider rules, complaints and opt-outs. By [14 December](../iterations/013-platform-executive-delegation/assessment.md), two installation checks recorded SES production access. Those checks do not date approval or establish permission for a particular outreach campaign.

In [Secret Pick](../iterations/017-secret-pick/assessment.md) the ordinary address reached the CEO, but hiring started only after a trusted delivery. [The 19 December trial](../iterations/033-iron-meridian/assessment.md) repeated the recognition problem. Mail transport, inbox placement, authority to begin a project and acknowledgment each had a different observable result.

## 12–16 December · Give teams judgment and measure the result

**Identity and staffing.** Protecting only a particular executive title missed the requirement. [Only the owner can edit any employee’s SOUL](https://github.com/The-CarL/perottino-co-platform/commit/bd0675c830375fe19358f4a5663de029ac700dd8). The initial promotion-gated hiring model also changed. Any employee can hire within company capacity. Actual reporting lines determine who can dismiss a report and its subtree or propose a [reorganization](../../ENGINEERING.md#reorganizing-a-team). A manager’s own manager reviews the proposal. A title alone grants no authority.

**Reliability.** A pre-trial review found that follow-up questions could disappear, email and timers could starve a DM, and failed model attempts could appear complete. Long instructions could be truncated, updates missed and one failed file synchronization could interrupt fleet recovery. The [resident and factory changes](https://github.com/The-CarL/perottino-co-platform/commit/d4a5220ded17236a8becd8acb31d3731240967fe) and [later recovery work](https://github.com/The-CarL/perottino-co-platform/commit/4903b0d539afdb936104635861b50559c6b9ded4) provide source and regression history. Those findings came from review and reproductions. They are separate from the hosted symptoms in [BUG-008](../../BUGS.md#bug-008--work-continues-while-a-managers-stop-messages-wait-behind-earlier-conversations).

**Pace of work.** After [Signal Stack](../iterations/019-signal-stack/assessment.md), the owner wanted employees to check their mail and chat while working and have time to finish a substantial piece of work. The historical changes introduced [15-second inbox checks during trusted sessions](https://github.com/The-CarL/perottino-co-platform/commit/dca9eef7dc1a3bf13b4da342d45d079e1a79dffe), [a 500-step default and parallel helpers](https://github.com/The-CarL/perottino-co-platform/commit/d8b71cda76afd1f96525e8d3b3b74e1bcda50593) and [separate helper metering](https://github.com/The-CarL/perottino-co-platform/commit/9d33fbf81fa77c88ad80b8509ee1324c4cf266ef). Those were settings at the time. A polling interval cannot tell us when an employee understood a new priority. A step ceiling gives room to work without requiring anyone to consume it.

**Leadership.** The owner wanted executives to delegate judgment, challenge product quality and set standards. Prescribing a CTO or product lead for every brief would obscure whether the company recognized those needs itself. The [persistent Codex workspace](https://github.com/The-CarL/perottino-co-platform/commit/a5bd48a2ab7d0340906792bd2e8bd6939a04ab45) changed how employees execute. It left the question of who owns the product after launch open.

**Evidence.** A game could connect two sessions while each player experienced a solo game. The owner clarified that opening the link should immediately put both players into shared action. Visual quality, controls and responsiveness mattered. A successful connection proves transport. A convincing customer demonstration requires observable interaction, including across guest and authenticated sessions where promised.

## 17–19 December · Test the real authority and the real handoff

**Infrastructure.** Repeated failures in logging, ECS, discovery and retirement exposed the cost of granting individual operations piecemeal. The owner wanted broad service access, including public hosting, while protecting existing projects, DNS, credentials and the platform. The source [removed API provisioning](https://github.com/The-CarL/perottino-co-platform/commit/462c23768104c2a635db00d1d33ebb537135a1a4) and [separated broad grants from protections](https://github.com/The-CarL/perottino-co-platform/commit/a57780abf185f5b1994bc9be3f5dc345c374d682). Shared DNS, certificates and authentication integrations remain optional. [The 14 December DNS check](../iterations/016-platform-deployment-and-dns/assessment.md) used a restricted CloudFormation role. The [18 December worker checks](../iterations/030-worker-proof/assessment.md) verified direct discovery, then two Lambda lifecycles with rollback and denied protected writes. Their scope leaves other ECS and DNS operations unverified.

**Release decisions.** In [the second Meridian company](../iterations/031-meridian-release/assessment.md), the CEO granted operations conditional release authority before QA completed its check. QA did contact operations directly as well as the CEO. The handoff reached both, but the later public route still pointed to the original build. The owner wanted a place to keep track of responsibilities and open decisions without forcing every message into a workflow. [Personal notes and direct messages](../iterations/032-platform-notes-and-handoffs/assessment.md) preceded the next trial. In that trial the team published a preview and later acted on an outdated request.

**Observability.** Sparse failure labels left the owner guessing which commands failed and why. [Feature 11](../FEATURES.md) tracks deeper diagnostics. Compare failed attempts with eventual outcomes. Measure helper usage once, identify missing pricing and distinguish provisional inference from delayed AWS charges. Model and effort choices should remain configurable across providers.

**Configuration.** The owner challenged a single selectable model and a meter that recognized only one price schedule. The [Bedrock catalog changes](https://github.com/The-CarL/perottino-co-platform/commit/146364b02c782a1c550f636a2a32b4166bdc1c9a) and [pricing and configuration changes](https://github.com/The-CarL/perottino-co-platform/commit/e832156b2b427956e7539061f9097c49f6b89046) dealt with selection and coverage separately. Applying different defaults to groups of employees remains an open request. Model profiles should leave staffing authority tied to relationships and policy.

**Administration.** A player needed to find and use the controls, set bot count and change game settings. In [RELAY // IRON](../iterations/025-relay-iron/retrospective.md) the owner struggled to find those controls. In [the last trial](../iterations/033-iron-meridian/assessment.md), a report of a successful grant still left actual use unverified. The employee dashboard, a game administrator and the owner’s authority to instruct the company are three separate concepts.

**Assessment conduct.** Operator coaching can produce a working demonstration while hiding a failure of autonomy. Use the [hands-off assessment procedure](../../.agents/skills/perottino-platform-lifecycle/references/assessment.md). Honor owner-reserved testing, log interventions and retire stale watches. A rollout never authorizes another founder email. The owner also declined additional CI and repository variables. Local checks and verified cloud outcomes belong in the existing platform delivery process.

## What remains unresolved

[Iron Meridian](../iterations/033-iron-meridian/retrospective.md) demonstrated rapid peer troubleshooting. The CEO still performed substantial engineering. Some employees acted on messages before their dedicated turns, while older requests could resurface after priorities changed. Physical two-device combat and owner use of live controls remained unverified.

The owner expects to email any employee directly. The first delivery reached the CEO's ordinary address but lacked owner authority. Later, a trusted instruction prompted internal action before the founder received an acknowledgment. A separate stop relay waited behind earlier work. [BUG-001, BUG-002, BUG-007 and BUG-008](../../BUGS.md) distinguish recipient understanding, sender recognition, acknowledgment and processing. Email transport alone cannot prove any of them.

**Responsibility and initiative.** The latest feedback favors hiring for a recurring obligation, such as responding to support requests, noticing dependency changes or following up on player behavior. Writing a patch or reviewing a design may need only a temporary helper. The owner wants employees to make useful decisions without inventing tasks to look busy. These examples leave job titles and team structure open.

## 21–28 December · Keep ownership and make coordination optional

On 21 December the owner asked to preserve each cycle of design, delivery, assessment and review in Git. The [project lifecycle](../decisions/001-platform-lifecycle.md) applies to the platform developer. The [decision history](../decisions/README.md) links earlier evidence to the rules that survived.

On 27 December the owner accepted [items 1–4](../iterations/034-employee-ownership/design.md). An employee can complete work directly, use a temporary helper or hire for an ongoing need. We considered requiring every employee to delegate execution. [The accepted approach](../decisions/002-employee-ownership.md) keeps that choice with the employee. Direct owner mail, responsiveness during work and visibility into follow-through still need live evidence.

On 28 December the owner confirmed that [the board](../decisions/007-work-and-memory.md) stays optional and that [custom tools](../decisions/003-employee-cli.md) should share a CLI. The board is deployed. Source labels passed local checks and await rollout. See [current state](../STATE.md) for rollout status.


## Where to find commitments outside the game trials

Use [the numbered feature list](../FEATURES.md) for current status and [tracker coverage](../decisions/README.md#tracker-coverage) for related defects and decisions. This map preserves why the owner raised each topic.

| Owner concern | Backlog reference |
| --- | --- |
| Let teammates formally review and merge the exact revision. A Git comment alone cannot demonstrate approval. | 1 · GitHub review |
| Let employees correspond externally. SES production access, permission to initiate outreach, inbox placement and shared functional addresses are separate questions. | 2 and 10 · Mail |
| Ship to the mobile stores and keep a verifiable employee identity through replacements and across services. These objectives went beyond browser gameplay. | 3 and 4 · Mobile publishing and employee identity |
| Distinguish a CFO-approved purchase from a request for an owner-supplied integration secret. The owner can enroll the latter in Secrets Manager without emailing its value. | 5 and 14 · Purchases and credentials |
| Make product registration and recovery usable on the public host. A particular third-party login provider was withdrawn from the game brief. | 6 · Customer accounts and HTTPS |
| Let managers change reporting lines through approval and let employees retain their work and own a business function beyond delivery. | 7, 8 and 9 · Structure, continuity and ownership |
| See commands and outcomes, investigate denials for the actual employee role and tailor model settings without a new platform release. | 11, 12 and 13 · Observability, AWS and configuration |
| Let the team share commitments and tell a generated notice from a personal message. Keep adoption voluntary. | 15 and 17 · Shared board and notice attribution |
| Use a consistent interface for custom company tools while leaving Git, GitHub CLI and AWS CLI available directly. | 16 · Reserved design principle |
