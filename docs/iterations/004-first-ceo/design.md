# 004 · H01 · First CEO and owner console · Design

Status: reconstructed

## Objective

Could a founder bring up one employee, talk to it and watch it operate in an existing AWS account?

## Success criteria

Bring up an authenticated console, keep a CEO online, exercise a tool and show a delegated exchange that the owner can understand.

## Scope and decisions

The owner moved from per-event compute to one long-running, standalone Fargate task per employee. The configured ceiling of 100 was capacity policy. No evidence here tests that scale.

## Delivery evidence

The [first design](https://github.com/The-CarL/perottino-co-platform/commit/469ab015d8ee8c4fcd78d1cd97c64ac3141b37e4) dispatched accepted work through DynamoDB Streams and Step Functions to a short-lived Fargate task. Within half an hour the [resident design](https://github.com/The-CarL/perottino-co-platform/commit/8252b929874dfb04a634bd45b69a635a116fb4cb) moved the inbox check, work on a due goal and checkpointing into a task launched at bootstrap or hire. The [headcount change](https://github.com/The-CarL/perottino-co-platform/commit/e9e507b9f054b77a7d8e42537841aa1f795febb8) followed. The [hosted record](assessment.md) covers the resident pilot. No hosted comparison of the two designs survives.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
