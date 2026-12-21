# 17 December 2026 · Bedrock model choice and pricing · Design

Status: reconstructed

## Objective

After [Relay Iron](../../H15-relay-iron/retrospective.md), the owner found a single model choice in the dashboard. Could the owner choose a provider and reasoning level for one employee, keep a different company default and understand what each choice cost?

## Success criteria

- Discover Bedrock models and inference profiles in the region. Explain which entries can support employee conversations and tools.
- Save GPT‑6.3 Astra with extra-high reasoning for the CEO while retaining GPT‑6.2 Sol as the company default. Verify the effective settings before resuming work.
- Distinguish catalog eligibility, provider access, a successful request and usage attributable to an employee.
- Let the owner update rates independently of a release. Show missing measurements and estimates separately from AWS charges.

## Scope and decisions

The company stayed suspended during the platform checks. The operator could probe Bedrock independently. The owner retained control of provider agreements and the choice to begin a customer assessment. The assessment allowance remained advisory.

## Delivery evidence

The [assessment](assessment.md) separates the catalog rollout, a later pricing correction and the first evidence from [Flux Ridge](../../H16-flux-ridge/assessment.md). These criteria reconstruct the owner’s feedback across those changes.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../../../iterations/README.md)
