# 17 December 2026 · Bedrock model choice and pricing · Retrospective

Status: reconstructed

**The catalog expanded before the cost report could account for the CEO’s selected model.** The owner’s question about the estimate exposed this gap while the company was still paused.

## Scorecard

| Dimension | Evidence and limits |
| --- | --- |
| Product and delivery | The dashboard offered multiple providers and independent model choices. Selectable entries still depended on provider agreements and tool support. |
| Autonomy | The owner changed the CEO’s effective settings without assigning work or waking the company. |
| Organization | A single employee override coexisted with the company default. Role settings were visible. This exercise did not test automatic assignment by title. |
| Collaboration | The owner’s separate inference test supplied evidence for the global profile. The employee configuration used the US profile. |
| Reliability | The worker policy simulation passed. The earlier agreement result explains why readiness needed a separate provider check. |
| Economics | At 13:28 UTC the first model report had two Sol decisions, both missing usage. At 13:31 the employee report estimated $1.12 across six decisions with two missing usage records. These snapshots overlap the [later run estimate](../../H16-flux-ridge/retrospective.md). |

## Findings

A model being selectable answers only the first question. The [initial price list](https://github.com/The-CarL/perottino-co-platform/blob/146364b02c782a1c550f636a2a32b4166bdc1c9a/src/model-rates.mjs) supplied a single US Sol estimate. The [rate changes](https://github.com/The-CarL/perottino-co-platform/commit/e832156b2b427956e7539061f9097c49f6b89046) added dated, owner-editable prices. The [packaging correction](https://github.com/The-CarL/perottino-co-platform/commit/e1976e7cf666d0f3b7660f5f5a910688612d284c) included the JSON catalog in the Lambda image and checked packaged dependencies.

The [five initial rows](https://github.com/The-CarL/perottino-co-platform/blob/e1976e7cf666d0f3b7660f5f5a910688612d284c/src/model-rate-catalog.json) covered four exact profiles plus the legacy Sol assumption. Complete rate coverage for the two selected profiles still left other choices unpriced and some calls unmeasured. A single employee decision can generate many provider requests. Counting both as separate expenses would inflate the estimate.

## Follow-up

For comparisons, pair the effective employee configuration with the observed model, usage coverage and a common time window. Keep helper usage inside the parent total. Preserve unknown amounts when measurements are absent. [Telemetry definitions](https://github.com/The-CarL/perottino-co-platform/blob/e1976e7cf666d0f3b7660f5f5a910688612d284c/infra/TELEMETRY.md#employee-model-usage) explain the treatment of cache reads, writes, output and partial estimates. AWS billing remains a separate source.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../../../iterations/README.md)
