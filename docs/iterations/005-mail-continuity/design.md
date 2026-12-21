# 005 · H03 · Real week-later email continuity · Design

Status: reconstructed

## Objective

Can the founder return to a real email conversation and rely on prior context?

## Success criteria

Receive a threaded response immediately and later recover four exclusions present only in the first message. Inspect quoted content to distinguish recall from repetition.

## Scope and decisions

The original exchange requested text only. A follow-up after seven days deliberately omitted the answers. The test reused its original thread by design.

## Delivery evidence

The Nov 27 [local maintenance fixture](https://github.com/The-CarL/perottino-co-platform/blob/7c81a34f3dfd4cfdcd47745c714c5c408cf07d68/test/company-acceptance.test.mjs#L70-L130) sent a duplicate country-code brief, expected one inbound record and restarted a local process over the same data with its clock advanced seven days. It checked that the old preview expired, the same engineer added regions on top of the first commit, a new preview worked and two file versions existed. The fixture used local Git. The [mailbox exercise](assessment.md) measured recall over real elapsed time and requested no code change.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
