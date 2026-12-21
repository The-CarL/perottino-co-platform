# H18 · Iron Divide · Retrospective

Status: reconstructed

**AWS denied routine discovery. The team still created application infrastructure, and customer acceptance remained open.**

## Scorecard

| Dimension | Evidence and limits |
| --- | --- |
| Product and delivery | The service and DNS stack existed. The team explicitly described outstanding acceptance. No preserved founder launch handoff proves the full customer experience. |
| Autonomy | The team provisioned a service and DNS despite discovery failures. A test role could not resolve the open owner verification. |
| Organization | Six employees worked on the launch. |
| Collaboration | The CEO surfaced account verification and admin questions. Neither request is evidence that the user completed the check. |
| Reliability | CloudFormation ListStacks and ECS DescribeTaskDefinition lacked identity-policy access. The effective boundary blocked Route 53 ListResourceRecordSets. These were different failure layers. |
| Economics | The early usage result had no priced total. Later billing was not attributable to this run. Cost remains unknown. |

## Findings

Discovery failures can coexist with a functioning deployment. Conversely, successful creates do not establish that workers can inspect, update or remove what they made.

## Follow-up

See [Feature 12](../../FEATURES.md) and [direct worker verification](../H19-worker-proof/assessment.md). The owner rejected recurring operator workarounds and extra CI prerequisites.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [History](../README.md)
