# H19 · Direct employee-role AWS checks · Retrospective

Status: reconstructed

**A real worker identity proved specific reads and a complete disposable Lambda lifecycle.**

## Scorecard

| Dimension | Evidence and limits |
| --- | --- |
| Product and delivery | The five reads and the disposable public application checks passed in their stated scopes. The second task ran 6m 11s. |
| Autonomy | There was no independent employee decision-making to score. |
| Organization | The operator used disposable worker tasks with the employee role. |
| Collaboration | An operator cross-checked resource identity, the protected table and final cleanup. These checks did not exercise hiring or delegation. |
| Reliability | The protected table remained empty. The trial did not establish arbitrary ECS placement, all DNS mutations, complete teardown authority or every service family. |
| Economics | No model execution in the delivery task. Compute and service charges were not established. |

## Findings

The worker credential, its effective boundary, the workload role and the actual operation each mattered. A passing simulation or a successful privileged helper could not establish direct employee capability.

## Follow-up

[462c237](https://github.com/The-CarL/perottino-co-platform/commit/462c23768104c2a635db00d1d33ebb537135a1a4) removed the infrastructure delegation path. [a57780a](https://github.com/The-CarL/perottino-co-platform/commit/a57780abf185f5b1994bc9be3f5dc345c374d682) separated broad grants and focused protections. See [Feature 12](../../FEATURES.md) for the outstanding proof.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [History](../README.md)
