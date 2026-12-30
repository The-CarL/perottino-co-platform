# 026 · 17 December 2026 · Bedrock model choice and pricing · Assessment

Status: reconstructed

## Run record

Record type: Platform iteration

Platform release: e1976e7cf666d0f3b7660f5f5a910688612d284c

The release above completed the pricing rollout. Hosted readbacks for the [catalog release](https://github.com/The-CarL/perottino-co-platform/commit/146364b02c782a1c550f636a2a32b4166bdc1c9a) and [pricing release](https://github.com/The-CarL/perottino-co-platform/commit/e1976e7cf666d0f3b7660f5f5a910688612d284c) verified the expected images, one employee, a suspended company and zero running or pending tasks. Evidence also includes configuration readbacks, provider availability, IAM simulations, CloudWatch metrics and the first employee usage samples.

## Timeline

| UTC on 17 Dec | Recorded event |
| --- | --- |
| 01:57–02:05 | Discovery returned 129 foundation models and 106 inference profiles. Two direct operator probes against Amazon Nova Lite through Bedrock Converse returned tool requests. |
| 02:33–02:34 | Company, role and employee editors each reported 235 catalog entries and 131 selectable options, including 103 outside OpenAI. Ten IAM simulations matched expectations, including blocked direct cross-region access and subscription changes. |
| 02:59–07:16 | The owner’s requested override was saved. Readback showed Astra at `xhigh` for the CEO and Sol at company level. |
| 07:17 | The US Astra profile was active across three destinations. Bedrock reported its agreement unavailable even though authorization, entitlement and region checks passed. |
| 09:20–09:23 | CloudWatch recorded one invocation on the **global** Astra profile during the reported owner test. A subsequent check found the agreement available. IAM simulation allowed the worker’s US profile and its three destinations for both regular and streaming invocation. |
| 09:42 | Pricing readiness listed only Sol. Employee usage showed zero calls, the application allowance was unset and the operator could not read AWS Budgets. |
| 12:23–13:09 | After the pricing release, readiness showed complete rate entries for the configured US Astra and Sol profiles. The CEO remained paused. |

## Delivery evidence

[Provider routing](https://github.com/The-CarL/perottino-co-platform/blob/146364b02c782a1c550f636a2a32b4166bdc1c9a/infra/HOSTED.md#bedrock-model-access) kept native Codex support for GPT Responses and adapted other compatible providers through Converse. The [adapter tests](https://github.com/The-CarL/perottino-co-platform/blob/146364b02c782a1c550f636a2a32b4166bdc1c9a/test/bedrock-converse.test.mjs) used simulated responses. The live Nova probes established that the model requested tools. They did not exercise a full employee session.

The workforce resumed at 13:18 UTC for [Flux Ridge](../027-flux-ridge/assessment.md). The trusted brief arrived at 13:19:23. In the 13:19–13:30 minute buckets, CloudWatch recorded 148 US Astra invocations and 677 US Sol invocations under the default Bedrock project. These metrics show both profiles in use during the trial. They cannot identify the caller of each invocation or prove the reasoning setting sent on each request.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
