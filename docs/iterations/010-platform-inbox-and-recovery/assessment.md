# 010 · 12–13 December 2026 · Instructions, inbox fairness and recovery · Assessment

Status: reconstructed

## Run record

Record type: Platform iteration

Platform release: unknown

Release gap: This review used source changes and local reproductions. The later hosted trial exercised a different workload.

The source sequence ends at [4903b0d](https://github.com/The-CarL/perottino-co-platform/commit/4903b0d539afdb936104635861b50559c6b9ded4). Git dates and the owner’s recorded review supply the chronology. The later [quote comparison](../011-printer-quotes/assessment.md) identifies this revision as its hosted release. That later success did not replay the failure conditions here.

## Timeline

| UTC | Observed gap | Change found in source |
| --- | --- | --- |
| 12 Dec 01:06–01:27 | Blocking coworkers still left the employee’s own edits in scope. A reused handle could also belong to someone else. | [e6e7de3](https://github.com/The-CarL/perottino-co-platform/commit/e6e7de3f51508d22c6211cb35f19fc944b3219e4) tied revisions to employee identity. [bd0675c](https://github.com/The-CarL/perottino-co-platform/commit/bd0675c830375fe19358f4a5663de029ac700dd8) reserved editing to the owner, including when the employee is the CEO. |
| 02:00 | A second clarification could disappear. A founder DM remained unread through 12 email and timer turns in a reproduction. | [d4a5220](https://github.com/The-CarL/perottino-co-platform/commit/d4a5220ded17236a8becd8acb31d3731240967fe) covered replacing an answered question, alternating inbound channels and checking for messages between timers. |
| 02:00 | Three failed model attempts could end as completed work. The normal prompt could omit instructions after 4,000 characters or use a stale revision. | The same change added terminal failure reporting, checks of full accepted guidance and reevaluation when a revision changed during work. |
| 02:00 | A failed file synchronization could interrupt checks of other residents. A departing manager could leave reports behind. | The factory tests isolated failed file projections and checked progress past a failed ECS lookup. Retirement tests covered a concurrent hire and an interrupted multi-transaction removal. |
| 03:41 | Delayed receipts, outages and alias changes could outlive a single attempt. | [13ca47e](https://github.com/The-CarL/perottino-co-platform/commit/13ca47e86b4cb86d8f9aa06dbe41b67c26c62bb3) added cross-channel clarification, internal mail identity, long-note retrieval and lost-response cases. |
| 13 Dec 07:12 | A disconnected browser could already have performed a click. Interrupted mail still had to resume on the right work. | [4903b0d](https://github.com/The-CarL/perottino-co-platform/commit/4903b0d539afdb936104635861b50559c6b9ded4) covered unknown dispatch outcomes across restarts and preservation of the original mail journal. |

## Delivery evidence

The contemporary [engineering contract](https://github.com/The-CarL/perottino-co-platform/blob/4903b0d539afdb936104635861b50559c6b9ded4/ENGINEERING.md#L64-L74) distinguishes polling, a personal reminder and a follow-up on a manager question. Git confirms test definitions and code changes. An archived pass count and an independent live reproduction for this exact sequence are unavailable.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
