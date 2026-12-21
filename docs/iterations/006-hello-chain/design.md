# 006 · H04 · Hello World hiring chain · Design

Status: reconstructed

## Objective

Follow an email through CEO → CTO → engineer, review, delivery and a founder response.

## Success criteria

Verify the reporting line, a browser-tested HTTPS page, a reviewed commit, provider approval, a protected merge and a threaded handoff.

## Scope and decisions

The founder asked the CEO to hire the CTO, the CTO to hire the engineer, and the engineer to deploy Hello World to AWS and submit its source in a PR. The CTO owned review, merge and reporting back to the CEO. The brief specified the hiring chain, leaving little room to assess spontaneous staffing.

## Delivery evidence

The [governance test](https://github.com/The-CarL/perottino-co-platform/blob/0828556ea38af8dc84110028a9774b7bd79a5166/test/company-governance.test.mjs#L30-L54) illustrates how promotion worked. In its local example a contributor with 500 cents available still could not allocate 101 cents under a 100-cent grant. The test also checked that only one of two simultaneous hires could consume a single authorized opening. Those amounts are fixture values. The [hosted exchange](assessment.md) records a founder intervention without the same level of detail.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
