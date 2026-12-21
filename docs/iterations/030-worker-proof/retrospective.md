# 030 · H19 · Direct employee-role AWS checks · Retrospective

Status: reconstructed

**A deployed employee role passed five discovery reads. Two worker releases each published, updated, rolled back and retired a disposable public application.**

## Scorecard

| Dimension | Evidence and limits |
| --- | --- |
| Product and delivery | Two fixtures each served three verified public responses, with matching database receipts and log events. The worker runtimes were 6m 11s and 6m 19s. No customer product was assessed. |
| Autonomy | Operators specified the architecture, deliberate failure and expected results. CloudFormation performed the automatic rollback. The trials establish what employee credentials could do for this workload. Independent employee decision-making remains unscored. |
| Organization | An operator launched disposable worker tasks without commissioning a company or hiring employees. |
| Collaboration | The worker reported its results and an operator independently checked identity and cleanup. There was no employee delegation or peer review. |
| Reliability | Each worker recovered version two at the original URL after the failed update, observed denial on the protected table and removed its own stack. The operator verified the guard table remained empty and removed it. |
| Economics | The tasks ran operator-supplied checks without model inference. The receipts establish task durations. They contain no complete service-cost measurement. |

## Findings

The earlier release could pass its tests while an employee lacked regional stack listing and task inspection. A correctly scoped DNS permission in the role policy also failed at the shared permissions boundary. Simulating the role or observing a privileged service call left gaps. The discovery trial closed five of them by checking what the employee session actually returned. [Historical failures and live discovery](../../../infra/EMPLOYEE-AWS-ACCESS.md#what-failed)

The second public application trial matters because the worker policy had changed. It reproduced the first result after the employee API’s provisioning path was removed and broad service grants were separated from focused protections. Across both runs, a successful HTTPS response, a durable write, a log receipt and independent resource cleanup could be traced to the same workload. Protection evidence covers the separately verified table and the attempted action. [Provisioning change](https://github.com/The-CarL/perottino-co-platform/commit/462c23768104c2a635db00d1d33ebb537135a1a4) · [Policy reorganization](https://github.com/The-CarL/perottino-co-platform/commit/a57780abf185f5b1994bc9be3f5dc345c374d682)

## Follow-up

Feature 12 remains open for the other native operations and protections. A historical rehearsal of 119 modeled cases found 13 unmet requirements on the earlier deployed policies, ten on the candidate with existing settings, and three with direct placement and native DNS enabled. Those are configuration-dependent offline results. The public Lambda exercise does not establish direct ECS service placement, all DNS mutations, queue integration, every retirement permission or behavior on a later release. [Remaining direct operations](../../../infra/EMPLOYEE-AWS-ACCESS.md#employee-access-review) · [Feature 12](../../FEATURES.md)

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
