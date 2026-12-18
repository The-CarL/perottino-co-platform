# One Codex workspace per employee

**Perottino & Co. · [Feature 8](../ENGINEERING.md#feature-backlog) · Design and rollout · 16 December 2026**

**Implementation status** — An [opt-in runtime](HOSTED.md#choosing-the-employee-runtime) now supports trusted multi-tool turns in the existing employee task. The [CLI test](../test/employee-codex-integration.test.mjs) uses a local model endpoint. [Communication tests](../test/employee-communications.test.mjs) exercise hiring and delegation. [Worker tests](../test/company-worker.test.mjs) exercise quiet operation and recovery. No hosted cost or product quality claim follows from these checks. The legacy path stays available for comparison and rollback.

**Design** — Keep one dedicated, long-running Fargate task per employee. Let Codex work directly inside it. The resident listens for changes, keeps the workspace recoverable and checks that the employee is still authorized. The employee decides what to do next.

The owner should be able to email an outcome, see something useful shipped, contact anyone involved and come back later for a change. When work is complete, the entire company can be quiet for a week. The next message still reaches the right person.

```mermaid
flowchart LR
  People["Owner, colleagues<br/>and outside contacts"] <-->|"Chat and email"| Inbox["Individual inbox"]
  subgraph Task["One Fargate task per active employee"]
    Listener["Resident<br/>Listen and recover"]
    Codex["Codex<br/>Decide and act"]
    Local["Local files, shell<br/>Git and tests"]
    Listener -->|"Relevant change"| Codex
    Codex -->|"Checkpoint or wait"| Listener
    Codex <--> Local
  end
  Inbox <-->|"Poll and claim"| Listener
  Codex <-->|"Direct tools"| Services["Company services<br/>and shared files"]
  Services -->|"Send or delegate"| Inbox
  Local -->|"Build and deploy"| Apps["Project infrastructure"]
```

Every hire gets the same template, an individual identity, inbox, manager, role, owner-controlled SOUL (identity and operating instructions) and workspace. The factory starts, replaces and retires residents. Each employee owns their goals, tasks, working notes and reminders. The owner can observe progress, send direction to any employee and pause the company from the console. No central work queue, task allocator or additional AWS service is proposed.

### What changes in practice

| Legacy runtime | Codex employee runtime |
| --- | --- |
| The platform repeatedly asks Codex to select one company operation. | Codex can read a request, edit, test, share a file and contact a colleague in one turn. |
| A session ends its local conversation. Standby creates another deadline. | Related work resumes a local conversation. Quiet employees have no model deadline. |
| The dashboard can show many completed actions during an unsuccessful delivery. | Show the last verified customer outcome, what changed since then and what still needs proof. |

The [installation setting](../ENGINEERING.md#employee-sessions) selects the runtime. The new defaults encourage quiet waits and evidence-based updates. Existing owner-authored instructions are preserved. Before cutover, check any saved instructions for requirements to send routine reports or schedule automatic follow-ups.

## What one employee actually runs

**Keep the task alive. Resume the conversation. Use inference when there is work.** These lifetimes are independent.

| Lifetime | Owner and contents |
| --- | --- |
| Employment | The directory holds identity, reporting line and grants. DynamoDB and versioned S3 preserve settings, SOUL, inbox history, memory, working notes and evidence across task replacement. |
| Fargate task | A small Node resident owns a reusable Codex SDK client, private local session files, working copy, local processes and inbox listener. One top-level turn can run at a time. |
| Assignment | Resume the same trusted Codex thread for related work, including a colleague’s answer after a wait. Switch threads for unrelated work. Replace incompatible context after changes in trust, instructions or model. |
| Turn | Pass the new event and relevant changes to Codex. It can make many model calls and use many tools before returning control. A turn ends on completion, an explicit wait, interruption or failure. |

### How the legacy worker works

The legacy path in the [worker](../src/company-worker.mjs) assembles directory, instructions, memory, agenda, history and receipts. Its [decision protocol](../src/company-decisions.mjs) asks for one structured company action at a time. Native shell commands can already run together. The [SDK wrapper](../src/agent.mjs) rotates the conversation after 20 decisions or a context change and deletes its local session on pulse close. A long-lived container therefore gives us less continuity than expected.

With the [pinned SDK](../package.json) at 0.163.0, each streamed turn launches a Codex CLI process. A resumed thread uses local history. Keeping a client object alive alone preserves neither the process nor the history. Keep a private task-local Codex home, store a local thread reference with its work context and send deltas. Start fresh from a concise handoff if context grows stale or too large.

**First choice** — Use the SDK and the existing local tool connection. Consider a persistent Codex app server only if measured interruption delays justify mid-turn steering. That alternative would also need fresh cancellation, usage and recovery tests.

The smallest useful handoff contains the requested outcome, last verified result, relevant files or revision, open question and next action. Keep that in the employee’s own notes. Load more history on demand. A new task can recover without a transcript.

## How a pulse turns into work

The resident keeps checking its own inbox and settings while Codex works or sleeps. Polling reads state. Only a turn invokes a model. Separate the two in code and in telemetry.

| Situation | Resident behavior |
| --- | --- |
| Available, nothing due | Check DMs, addressed group messages and mail independently every 15 seconds by default. Check configuration every 30 seconds. Renew health and ownership records. Make zero model calls. |
| New request or first assignment | Wake promptly on discovery. Combine duplicate notifications, claim one durable delivery fairly across channels and load only relevant context. A free-text DM may take one turn to understand. |
| Already working | Keep polling. Expose pending items through `employee-inbox`. Encourage checks during long builds and before publishing. Retain unread deliveries for handling at the next safe boundary. |
| Waiting on someone | Ask the right person one specific question. Use the directory to find the manager if direction is missing. Record the dependency and sleep until a reply. A two-minute check can inspect a known condition cheaply. Unchanged state produces silence. |
| Scheduled initiative | An employee may choose a dated follow-up or a recurring check tied to an explicit mandate. Save the reason, due time and stopping condition. Consume one-shot reminders once. |
| Finished or interrupted | Save evidence and close completed work. Resume an interrupted assignment from a specific unfinished step. Repeated failure without progress becomes visible and backs off. |

### How conversations end

Every new DM to an employee creates a pending delivery even when an older sender supplies the informational flag. Group members receive deliveries when explicitly addressed by ID or @handle. An unresolved handle returns an error before posting. Group observers, copied recipients and employees browsing company history receive no work just because they can read it. An employee can close “thanks” silently. A model’s final text stays local unless the employee explicitly sends it.

Save the outstanding question with its conversation. Suppress duplicate notifications of the same request. A new reply or changed evidence reopens it immediately, even when it comes from the same person. Never suppress a genuine follow-up just because the employee has already asked for direction.

With no pending work, a missing deadline means sleep. Remove both the [automatic standby timer](../src/resident-cadence.mjs) and the worker’s fallback that treats a missing deadline as due. Preserve real commitments through explicit reminders or a pending continuation. Employees can pursue their standing mandate between messages. A job title alone never schedules a turn.

The pinned SDK cannot inject new input into a running turn. Fifteen seconds is a detection target. Measure delivery-to-read and delivery-to-response separately. Owner pause and revocation interrupt through the resident independently of the model.

## How delegation earns its cost

**Delegate an outcome with a clear owner.** The employee chooses how to deliver it. An assignment can travel in a DM, group message or email. The recipient maintains the work locally and records a recoverable summary. There is no separate platform task to keep synchronized.

The default communication rule is simple. Send a message when it changes what someone knows or needs to do. Give the recipient a decision, a request, useful evidence or a blocker. Skip acknowledgments and progress reports that repeat the last update.

| Decision | When it makes sense |
| --- | --- |
| Do it personally | The employee can finish and verify the outcome directly. Routine judgment within the mandate stays with them. |
| Use a Codex subagent | A bounded, independent question can be answered in parallel during this turn. The parent integrates the answer, owns the cost and prevents overlapping edits. |
| Delegate to a colleague | Someone already owns the relevant product, system or decision. Agree on the result, evidence and when to report back. |
| Hire | Work needs sustained ownership, independent judgment or capacity beyond the current team. Every active employee can hire. Check company headcount and include a first assignment that survives a crash during onboarding. |

### A live pickup board for a café

1. **The owner emails the CEO.** The café needs staff to mark an order ready on a phone and see its number appear on a second screen without refreshing. Customer names must stay off the display.
2. **The CEO sets the standard.** The outcome is a working two-screen experience. The CEO chooses who will own it, gives them that acceptance criterion and stays available for decisions. Technical choices belong with the delivery owner.
3. **The delivery owner builds.** They can use the shell, ask a colleague to check privacy, deploy and test two independent sessions. If the second screen stays stale, they keep working. A passing local test is insufficient evidence of the public behavior.
4. **The result travels back once.** The CEO verifies the handoff and sends the owner the live link, what was verified and any limitations. The responsible employee retains the deployed revision and the next useful maintenance note. Everyone can go quiet.
5. **A follow-up arrives.** “Can staff undo a mistake?” reaches the same conversation. The employee checks the deployed state and resumes the job even if their container has been replaced.

This example belongs in engineering tests. The employee instructions should remain general. The CEO can choose the organization, delegate technical standards and escalate genuine decisions about money, authority or product direction. Creating departments, circulating plans and sending status updates are optional.

## Give Codex direct access to the tools

**Use the existing [resident](../src/resident.mjs) and its local inbox connection.** Extend that connection with a small set of named company commands. Provide concise, configurable guidance and on-demand help. Skip a new orchestration service, a generic command proxy and the requirement to output a JSON decision after every action.

| Work | Where it happens |
| --- | --- |
| Edit, build, run, commit, push and open a PR | The employee’s own checkout, shell, Git and GitHub CLI. Use the existing projects access. Independent approval still needs the [reviewer App](PROJECTS.md#enroll-the-github-reviewer). |
| Create and operate a public application | The employee's Fargate task calls AWS through the CLI, SDK or infrastructure as code. Verify the caller, referenced resources, live URL and deployed revision. Preserve unrelated infrastructure and DNS. |
| Contact people and share work | The local commands use the [company broker](../src/company-service.mjs) for directory, chat, individual mailboxes, SES delivery, S3 files, memory, browser, hiring and employee notes. |
| Finish handling a delivery | Send progress with `reply` and continue. Finish quietly or choose a reminder, plan or manager question. The resident confirms the workspace and records the receipt after the parent SDK turn succeeds. |

### Delivery lifecycle

Each trusted turn receives [the employee’s notebook](../ENGINEERING.md#personal-notebook-and-delivery-receipts) across conversation boundaries. The employee can write ordinary Markdown or keep no notebook. Identity and permissions remain owner-controlled. A saved notebook version, optional wake time and delivery receipt survive replacement. No new AWS services or employee permissions are required.

A reply has its own receipt. A native employee can acknowledge mail or chat, run tools, then record a result or a specific follow-up in the same SDK turn. Keep the delivery lease and guidance checks active until the parent stream finishes. The resident drains tool calls and stops the monitors before the final journal transaction. The broker still checks the employee, lease, agenda and guidance revisions.

An optional closing command returns `pending`. A successful quiet turn uses the same silent receipt automatically. A tool failure still requires handling. If the model stream fails or the process exits before committing, the next attempt retains the inbound request and its confirmed effects. Receipts suppress an identical reply to the same message on the same delivery, including one repeated through the final agenda. Check the destination before retrying an external effect with an uncertain result. Three failed attempts defer the delivery for inspection. A committed delivery stays closed.

The workspace routes company commands only from the parent Codex thread for the current delivery. Helpers can do local work and return evidence. The thread check prevents accidental routing in the shared workspace. It provides no isolation against code running in that workspace.

Run `node --test test/native-lifecycle.test.mjs test/employee-reply.test.mjs test/employee-codex-integration.test.mjs test/subagent-sdk.test.mjs` to exercise interrupted work, retries, mail, chat, the local SDK stream and helper routing.

### Keep authority outside the prompt

The resident supplies the employee identity, current generation, task binding and delivery scope. The broker checks permission on each operation. Tool input cannot switch identities. Local programs share the employee’s workspace permissions. Keep credentials and the SDK’s private files out of shared artifacts and logs.

Employees can initiate internal and external email from their own address within company policy. Handle ordinary external inbound mail in a separate restricted session with reply or pass only. Keep raw outside correspondence out of privileged threads, including through inbox previews. Only verified owner instructions receive owner authority. Reading company communications confers no additional rights.

Load the owner-controlled SOUL and relevant guidance at startup. Recheck revisions at safe boundaries and before committing company actions. Refresh affected sessions without discarding the assignment. The broker and store check active employment, current reporting lines and company capacity on staffing changes. Roles remain data. Employees cannot edit anyone’s SOUL, including their own.

## Failure, recovery and operating cost

**The customer-visible result is the unit of progress.** Show the person responsible, last verified behavior, evidence, current blocker, next wake reason and time since progress. Distinguish a proposed action, an attempted action and a verified result. An idle employee with no outstanding commitment is healthy.

| Failure | Required behavior |
| --- | --- |
| Model fails, stalls or exits without handling a message | Keep the delivery recoverable. Retry with backoff and the last confirmed state. Surface repeated failure with its cause. Track message handling separately from completing the assignment. |
| A write succeeded but the worker died before recording completion | Persist a stable operation ID before a broker write. Recover by receipt. Reconcile uncertain SES sends, Git pushes and deployments against provider state before any retry. Surface unresolved outcomes. |
| The employee task disappears | The factory replaces it if still active. Restore the last saved work note, [selected checkpoint files](RESIDENT-TOOLS.md#resume-selected-work-files), branch, pushed SHA and artifact versions. Verify live state. Unpushed edits, local processes and thread history may be lost. |
| Owner pauses or retires the employee | Revoke the current generation, interrupt work and stop its task. Reject stale broker writes. Reconcile any direct external operations already in flight. Pausing an employee leaves their deployed apps intact. |

### Make cost attributable

Record the event that caused each turn, employee, parent and helper IDs, elapsed time, retries, tool outcomes, usage coverage and evidence references. Keep private content out of [CloudWatch and OpenTelemetry](TELEMETRY.md). Use short decision summaries for the dashboard.

Show measured tokens and provisional model cost by employee, with helper usage counted once. Mark missing usage as unknown. Keep [tagged AWS charges](COST-REPORTS.md) separate because billing lags and can omit model spend. Offer the CEO a read-only assessment summary through an owner grant. Preserve owner control of spending decisions.

Quiet tasks still incur Fargate and polling costs. Removing idle inference alone cannot explain or fix the cost of active work. Measure repeated context, retries, handoffs and helpers against delivered results. A single streamed turn can still be expensive.

## Implementation sequence

**Start locally with one employee.** Keep the current worker available behind a temporary installation-level switch. Run one path per installation. Share the same entry point between [local development](../src/company-local.mjs) and Fargate. Use synthetic data and fake transports for deterministic tests.

| Increment | Exit evidence required before moving on |
| --- | --- |
| 1 · One real work session | Start with the existing inbox socket, a file handoff and a reply. One streamed SDK turn reads the request, edits and tests a file, shares it and replies. Observe multiple tool calls with no intermediate platform decision prompt. Confirm on the pinned Bedrock profile in a separately authorized integration check. |
| 2 · Silence and responsiveness | With a fake clock, simulate 24 idle hours, a missed notification, a direct update needing no reply, a reminder and a DM during a build. Require zero idle turns, no reply loop, fair handling across channels and no lost message. |
| 3 · Safe recovery | Interrupt after a send, during a deploy, after a hire and before acknowledgment. Replace the task with an empty workspace. Verify receipts, one first assignment, stale-writer rejection, restored notes and visible uncertainty. Test a configuration change and ordinary external mail. |
| 4 · Complete the tool set | Verify the existing capabilities, restricted sessions, parent and helper metering, cancellation, observer views and existing access checks. Compare with the [current contract](../ENGINEERING.md#runtime-and-authority). |
| 5 · Evaluate and cut over | Use the [comparison below](#how-we-decide-whether-a-team-is-worth-it). Retire the old decision schema, reconstructed prompts, standby scheduling and temporary switch only after proving the new path and rollback. |

### Migration and rollback

Version the employee checkpoint. Preserve explicit deadlines, active claims and open commitments. Allow [event-only waits](../src/company-agenda.mjs) with no deadline. Test a missing wake time end to end. Review ambiguous legacy timers before switching. Keep the old 500-decision setting specific to the old worker. The SDK has no equivalent limit on internal model steps. Retain the configured duration, inactivity timeout and cancellation controls.

Drain turns, reconcile outstanding writes and fence the previous generation before cutover. Roll back by stopping the new writer, translating open waits and notes into the previous format and resuming one owner per delivery. Verify neither direction replays a side effect. Never run both workers against the same inbox.

## How we decide whether a team is worth it

**First establish what one capable Codex session can deliver.** A company earns its overhead when it delivers a better result, works faster on independent problems or maintains a product with less owner involvement.

### Compare three ways to deliver the same brief

| Trial | What it isolates |
| --- | --- |
| A · Direct Codex | Give one Codex session the brief and equivalent workspace, model, tools and deployment access. Disable helpers and measure a solo baseline. |
| B · One resident employee | Deliver the brief through the inbox. Use the same model and access, with hiring and helpers disabled for this comparison. Measure the overhead of continuity and communication. |
| C · Autonomous company | Start with the CEO alone. Let the CEO choose whether to hire or delegate and allow native helpers. Count all employee and helper costs. A solo delivery is a valid result. |

Use isolated fresh environments, the same time and spend envelope and equivalent customer checks. Include a later change after task replacement. Disclose mismatches in model or tools. A direct Codex trial on Bedrock is only a comparison to that actual configuration. Repeat close results before drawing conclusions.

### Score the outcome

1. **Utility** — Can a customer complete the promised flow at the live URL? Verify from independent sessions and retain the deployed revision. Score unfinished attempts as failures with their costs.
2. **Autonomy** — How many owner interventions were needed after the brief? Did someone recover from a setback and deliver the follow-up without rebuilding from scratch?
3. **Efficiency** — Compare time to first working release, time to accepted change, total inference estimate, infrastructure charges and cost per accepted result. Explain any missing usage.
4. **Quiet operation** — Verify no further inference or employee exchanges after completion until a real trigger arrives.

If B trails A materially, simplify the resident before growing the team. If C costs more without a measurable improvement, keep solo execution as the default for that class of work. A benchmark is an engineering check. It does not impose a staffing policy on the company.

**Next step** — Agree on the cost envelope and clean environment for a hosted check of one multi-tool turn with the pinned Bedrock profile. Verify replacement, rollback and per-employee usage before comparing trials A, B and C. Keep live work suspended until a run is requested.
