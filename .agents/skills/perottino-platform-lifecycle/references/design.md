# Design and review

Start with [state](../../../../docs/STATE.md), [principles](../../../../docs/PRINCIPLES.md), the prior retrospective, [features](../../../../docs/FEATURES.md) and [bugs](../../../../BUGS.md). Use the pinned product co-architecture standard in [ENGINEERING.md](../../../../ENGINEERING.md#factory-continuity) for material changes.

1. Restate the owner’s outcome. Identify who benefits, the evidence of a problem, the comparison point and the smallest change that can answer the question. Separate employee behavior from platform responsibilities and operator conduct.
2. Identify decisions the owner has already made. Preserve explicit constraints. Distinguish proposed ideas, accepted work and deferred alternatives. Ask only about consequential unresolved choices. Do not design a recorded bug fix without specific direction.
3. Define observable acceptance criteria, tests, known risks, scope exclusions, cost implications and conditions for stopping the experiment. For a comparison, identify what will change, what stays constant and what would disprove the hypothesis.
4. Once recording is in scope, continue the existing proposal or copy the [design template](../templates/design.md) to `docs/iterations/NNN-short-name/design.md` for a new iteration. Use the highest allocated ID plus one. Replace all angle-bracket fields. Link the design in the [iteration index](../../../../docs/iterations/README.md). Point state at that folder and use phase `design`. A proposal can remain here indefinitely.
5. On agreement, record the approved subset, decision date and exclusions. Set design status to `accepted`. Keep changes within that agreement. Add a [decision record](../../../../docs/decisions/README.md) for durable architectural changes and reconcile the charter and operating instructions together.

At review, report the business outcome, the strongest contrary evidence, cost confidence and open questions. Link the assessment, retrospective and affected tracker IDs. Keep the current phase at `review` until the next direction. Never infer approval from a positive retrospective.
