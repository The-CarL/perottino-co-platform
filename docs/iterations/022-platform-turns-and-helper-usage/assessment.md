# 022 · 16 December 2026 · Resident sessions and helper accounting · Assessment

Status: reconstructed

## Run record

Record type: Platform iteration

Platform release: 9d33fbf81fa77c88ad80b8509ee1324c4cf266ef

The release field records the last of three revisions. Archived source, implementation reviews, deployment receipts and settings readbacks agree on the sequence. Each hosted readback confirmed the expected revision and images, disabled automatic CEO creation, a suspended company, zero employees and zero running or pending tasks.

## Timeline

| UTC on 16 Dec | Evidence |
| --- | --- |
| 08:22–08:27 | [Resident loop changes](https://github.com/The-CarL/perottino-co-platform/commit/dca9eef7dc1a3bf13b4da342d45d079e1a79dffe) added inbox awareness and recovery. A [packaged test correction](https://github.com/The-CarL/perottino-co-platform/commit/2b23f50b595a3afc35bab005453dcf9567c2b862) required the restore event and checked the workspace was writable. |
| 08:36 | Release record for `2b23f50`. The first settings check showed a 100-step limit. A follow-up readback confirmed 500 before the next release. |
| 08:54 | Release record for [d8b71cd](https://github.com/The-CarL/perottino-co-platform/commit/d8b71cda76afd1f96525e8d3b3b74e1bcda50593). Source defaults now matched the 500-step setting. Trusted sessions could delegate to parallel helpers. Review flagged that the parent SDK report could omit helper tokens. |
| 09:45 | Release record for [9d33fbf](https://github.com/The-CarL/perottino-co-platform/commit/9d33fbf81fa77c88ad80b8509ee1324c4cf266ef). The worker attributed helper usage separately and deduplicated receipts. |
| Before 10:41 | A separate readiness check confirmed empty company files and raw mail, no mail failures, enabled inbound delivery and available Git writing. The independent reviewer was unavailable. No live model usage had yet been recorded. |

## Delivery evidence

**Local and packaged.** The implementer reported 576, 579 and 593 passing tests on the three successive releases. These suites overlap. Packaged checks exercised idle restore, two messages on the same resident and recovery across processes. A worker test completed 500 decisions. A separate pinned SDK fixture ran two helpers concurrently and joined the results. With simulated Bedrock and tracing, two employee decisions produced 90 direct tokens and 350 helper tokens. Emitted metrics totaled 440. Repeated delivery and resumed decisions were covered by local tests.

**Hosted.** The deployed API exposed the new usage fields. Both post-release and readiness checks returned zero calls, zero helper turns and no price estimate. The final settings matched the next trial’s recorded configuration. GPT-6.2 Sol used high reasoning effort, a 30-minute session limit, 15-second direct, group and email checks, a 30-second configuration check and 60-second checkpoints. Extra-high effort remained unverified.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
