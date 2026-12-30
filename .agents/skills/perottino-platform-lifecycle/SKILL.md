---
name: perottino-platform-lifecycle
description: Guide Perottino & Co. platform work from design through build, deploy, live company assessment, monitoring, performance review and follow-up. Use in this repository to resume an iteration, record a bug or feature, or run any requested phase. Applies to the development partner, never to employee agents.
---

# Perottino & Co. platform lifecycle

Operate from the platform repository root. For example, `$perottino-platform-lifecycle review the last run` requests analysis. A user can also request any phase in plain language.

## Resume before acting

1. Read [AGENTS.md](../../../AGENTS.md), [STATE.md](../../../docs/STATE.md), [principles](../../../docs/PRINCIPLES.md), the active design and latest retrospective. Read the applicable [engineering contract](../../../ENGINEERING.md) and phase reference. Follow the project’s factory activation and origin checks for repository work.
2. Identify the requested outcome, current authorization and last verified checkpoint. Compare the branch, commits, outstanding changes and applicable private receipts. Repository HEAD, deployed platform and hosted product are separate facts. Resolve discrepancies before a dependent action. Never use an old run to infer the current target.
3. Start at the requested phase. A short answer, brainstorming or a read-only scan needs no new files or phase change. Honor explicit read-only instructions over standing recording conventions. A tracking request ends at the tracker. Carry already authorized work through without pausing for routine tests. No phase grants permission for the next external action.

## Follow the requested scope

| Phase | Work and evidence | Guide |
| --- | --- | --- |
| design | Compare findings with the owner’s objective. Propose scope and measurable success. Record the decision before building it. | [Design](references/design.md) |
| build | Implement agreed changes, test, review the diff and record unresolved gaps and exact source. | [Delivery](references/delivery.md) |
| deploy | Verify the target, deploy the authorized revision and check live behavior. Preserve company state. | [Delivery](references/delivery.md) |
| prepare | Check the private inventory, approved cleanup, clean environment, budget, run identity and brief. Set customer tests, weights and comparison windows. | [Assessment](references/assessment.md) |
| execute | On authorization commission once, send once and verify trusted receipt. | [Assessment](references/assessment.md) |
| monitor | Observe this run only. Distinguish work from idle compute. Report material changes and owner decisions. | [Assessment](references/assessment.md) |
| analyze | Evaluate company performance and customer outcomes separately. Compare interventions, results and cost over matching windows. | [E2E rubric](references/performance.md) |
| capture | Link defects, opportunities and limits to the run. Record defects as encountered. In read-only mode flag them for the next authorized record update. | [Performance](references/performance.md) |
| review | Present the verdict and tradeoffs. Take the owner's priorities into the next design. | [Design](references/design.md) |

## Record conventions

Use plain Markdown fields on their own lines. Preserve the numbered headings and section names in the templates. For an assessment, record `Platform release` as the verified 40-character platform commit or `pending` before verification.

| Record | Status values |
| --- | --- |
| Design | `proposed` until the owner accepts the scope, then `accepted` |
| Assessment | `planned` during preparation, `active` after trusted receipt, `concluded` at the end of observation |
| Retrospective | `draft` from analysis onward, then `reviewed` after review |

When closing an assessment, add at least the draft retrospective, including an inconclusive or failed outcome. For a historical baseline use `reconstructed` on all three records. Only a reconstruction may use `Platform release: unknown`, with a `Release gap:` line explaining the missing evidence. Keep the verified SHA for every active or concluded live run. Do not backdate an approval.

## Keep the record resumable

- Use [E2E v1](references/performance.md) for each new company delivery attempt. Set acceptance criteria before the brief, update evidence in the assessment and copy the local checker's verdict into the reviewed retrospective. Back each rating with evidence. Preserve uncertainty and contrary results. For a `Supporting check` or `Platform iteration`, use the relevant measures and omit company grading. Preserve reconstructed records without retroactive scores.
- Keep one canonical folder per iteration in [docs/iterations](../../../docs/iterations/README.md). Number from 001 in UTC start order with no gaps. The final ID, the active folder in STATE.md and the last dated index row must agree. Continue an existing proposal in its current folder. For a new iteration or repeat trial, use the next consecutive ID and link the prior design. Preserve prior results.
- For backfills use the original work dates. Merge details of an existing trial into its own records. Insert any distinct earlier iteration in its chronological position, keeping same-day events in their documented order. Update affected folders, headings, references, STATE.md and private evidence keys together. Verify every moved record against its original contents. For scoped maintenance outside a trial, update the relevant existing record without creating a fictional assessment.
- Maintain the same folder throughout the run. Update [design.md](templates/design.md) with scope, decisions, build and deployment evidence. Add [assessment.md](templates/assessment.md) at preparation and append dated milestones, interventions, handoffs and the end state. Put measured results, limitations and tracker links in [retrospective.md](templates/retrospective.md). Link each file from the iteration index when created. Use this structure for historical reconstructions too.
- Keep cross-run comparisons in [docs/history](../../../docs/history/README.md) with links back to the numbered records. Create stand-alone exports only on request. During a read-only watch, defer writes as instructed and bring the findings into the run folder at the next authorized update.
- At material milestones update the affected record and [STATE.md](../../../docs/STATE.md). Use its existing field names, a UTC timestamp and one of the phase names above. State the next authorized step or open decision. Mark blockers in the current phase. Correct stale records explicitly. Avoid committing routine monitoring polls.
- Public Git gets redacted evidence and stable references. Keep the exact brief, full configuration, private identifiers, account details, emails, customer information, logs, secrets and inventories in the authorized private workspace. Store the private cross-reference by iteration number. If evidence cannot safely be published, describe what it established and its limits.
- Before committing, recheck the principles, staged changes and publication scope. Run `node .agents/skills/perottino-platform-lifecycle/scripts/check.mjs` and `git diff --cached --check`. The local checker validates records only. Review its output and run the relevant technical checks separately.
- Commit and push authorized milestones on the existing platform branch, verify the remote SHA and link the changed records. Report local-only work accurately if publication is blocked. No new CI, service, recurring watch or approval process is implied.
