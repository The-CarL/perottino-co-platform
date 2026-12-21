# 003 · H02 · Hosted service checks and early code delivery · Design

Status: reconstructed

## Objective

Can employees collaborate, retain context across task replacement and use company tools beyond the owner console?

## Success criteria

Inspect conversation continuity, shared files, hiring and activity evidence. Keep local simulations separate from hosted results.

## Scope and decisions

The early architecture used a governed executor, a Git worker and a queue provisioner. Those historical paths differ from the later employee-owned workspace.

## Delivery evidence

The [assessment plan and live record](https://github.com/The-CarL/perottino-co-platform/blob/27c914db22ae2fafae899274949c41c6b72fd119/ENGINEERING.md#L83-L89) describe a $30 internal work wallet without automatic refill, 200 shared browser minutes per calendar month and a $100 monthly AWS target. The [capacity change](https://github.com/The-CarL/perottino-co-platform/commit/55d3b267b617446c623a4e81a8a92fc9c1375085) separated the number of employees on the books from the number of resident tasks allowed at once. Neither setting tells us how many employees worked concurrently during the [checks](assessment.md).

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
