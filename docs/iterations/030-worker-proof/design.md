# 030 · H19 · Direct employee-role AWS checks · Design

Status: reconstructed

## Objective

Could a Fargate task using the deployed employee role discover its dependencies, publish a public application, recover a working version after a failed update, and remove its own resources while a separate protected resource stayed intact?

The prior release had passed 46 checks across four test files. Those checks encoded the absence of two ordinary worker reads, allowed an employee API to act under another role, and skipped a DNS check when its zone was unspecified. A separate policy check exposed direct service creation and update denials. The archived trials narrowed the question to actions an actual worker could demonstrate in this installation. [Failure analysis](../../../infra/EMPLOYEE-AWS-ACCESS.md#what-failed)

## Success criteria

- **Discovery.** Use the employee role from a disposable task with the deployed image and network settings. Read the exact discovery stack, worker task revision, a known record in the delegated DNS zone and the ECS and Elastic Load Balancing service-linked roles. Preserve the shared account boundary and the six existing employee tasks.
- **Application delivery.** Use an employee task to publish a disposable public Lambda function URL, update the response at that URL, then deliberately cause a publication failure. Verify the response after rollback. Correlate each successful HTTPS request with a database receipt and a log event.
- **Protection and retirement.** Attempt a synthetic write to a separate protected table. Have the operator independently check that it stayed empty and that all six workload resources were removed. Repeat the application exercise after the employee permission policies changed.

## Scope and decisions

The history contains one live discovery trial and two live application trials on 18 December. The later application trial repeated the same fixture on a different platform release. Operators selected the workload and supplied the verification steps. No company was commissioned for these probes. Hiring, architecture selection, user acceptance and model-led recovery belonged to separate assessments. [Run record](assessment.md)

## Delivery evidence

Check the worker’s actual role and release, the expected discovery results, HTTP responses, corresponding database and log entries, protected-table contents and independent retirement inventory. Keep the later policy comparison separate from the three live worker trials.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
