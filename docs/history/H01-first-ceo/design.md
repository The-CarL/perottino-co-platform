# H01 · First CEO and owner console · Design

Status: reconstructed

## Objective

Could a founder bring up one employee, talk to it and watch it operate in an existing AWS account?

## Success criteria

Bring up an authenticated console, keep a CEO online, exercise a tool and show a delegated exchange that the owner can understand.

## Scope and decisions

The owner moved from per-event compute to one long-running, standalone Fargate task per employee. The configured ceiling of 100 was capacity policy. No evidence here tests that scale.

## Delivery evidence

See the [run record](assessment.md) for the evidence available from 26–27 Nov 2026. The criteria above describe the original intent as reconstructed after the exercise.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [History](../README.md)
