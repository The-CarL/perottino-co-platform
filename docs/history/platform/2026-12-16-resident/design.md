# 16 December 2026 · Resident sessions and helper accounting · Design

Status: reconstructed

## Objective

After [Signal Stack](../../H12-signal-stack/retrospective.md), the owner questioned why a team could stage a lobby, defer the host experience and wait for an unspecified validator. Could employees sustain longer work, stay reachable during execution and delegate parallel work with visible costs?

## Success criteria

- Let an employee check direct messages, group chat and mail while working, preserve pending deliveries and recover its own workspace across interruptions.
- Allow up to 500 decisions per session within the configured time limit. Give every trusted employee access to temporary Codex helpers.
- Distinguish a persistent hire from temporary execution. The employee retains responsibility for integrating and validating the result.
- Attribute each observed helper turn to the employee, count only new usage on resume and make incomplete measurements visible.

## Scope and decisions

This was a platform change between customer trials. Scheduling stayed inside each employee’s dedicated task. Longer sessions and permission to use helpers left the company free to decide how to organize. The owner’s wider concern about product ownership still required a separate customer assessment.

## Delivery evidence

The [release sequence](assessment.md) covers three deployments to a suspended installation. The next live company was [Lantern Relay](../../H13-lantern-relay/assessment.md).

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../../../iterations/README.md)
