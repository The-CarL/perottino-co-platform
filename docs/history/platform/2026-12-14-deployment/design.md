# 14 December 2026 · Employee deployment checks · Design

Status: reconstructed

## Objective

[Bad Pitch](../../H10-bad-pitch/assessment.md) failed twice on logging permissions. Creating a log group failed during deployment and deleting it failed during recovery. Could an employee deploy a public service, recover from a bad update and remove what it created without touching existing projects?

## Success criteria

- Exercise the actual employee role in Fargate. Check ownership tags, public responses, durable writes and logs before and after an update and a forced rollback.
- Confirm removal independently. Prove a disposable change in the delegated application zone and verify that workers can discover the issued wildcard certificate.

## Scope and decisions

The owner wanted broad deployment freedom within the existing account and protection for unrelated infrastructure. The shared permissions boundary lacked room for a direct DNS grant. The owner approved a dedicated CloudFormation role limited to the child zone and a separately retained wildcard certificate. This describes the mechanism used in December.

## Delivery evidence

The [release checks](assessment.md) used disposable fixtures between company runs. [Secret Pick](../../H11-secret-pick/assessment.md) was the next product assessment.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../../../iterations/README.md)
