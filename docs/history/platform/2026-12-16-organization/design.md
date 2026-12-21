# 16 December 2026 · Persistent Codex workspaces and reporting changes · Design

Status: reconstructed

## Objective

Could the company change reporting relationships without firing people, losing context or restarting employees? In [Lantern Relay](../../H13-lantern-relay/assessment.md) a late CTO hire left the original technical leads reporting to the CEO.

## Success criteria

Keep the employee identity and workspace stable, require the proposer’s own manager to approve the move, apply the approved version once, and announce the change to the affected employees. Preserve outstanding questions through a change of manager.

## Scope and decisions

The owner wanted a manager to propose a change and initiate it after approval. The implementation separated approval from application, derived authority from the reporting line, and sent proposals from the CEO to the owner. A title change remained a separate request.

## Delivery evidence

The local exercise included two employee runtimes and directory persistence. The hosted readback used an empty company. The [assessment](assessment.md) identifies the limit on the hosted evidence.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../../../iterations/README.md)
