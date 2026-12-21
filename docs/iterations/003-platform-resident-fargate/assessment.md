# 003 · 26–27 November 2026 · A resident process for each employee · Assessment

Status: reconstructed

## Run record

Record type: Platform iteration

Platform release: unknown

Release gap: The surviving pilot notes identify several source revisions without tying a deployed worker image to a specific turn.

Branch history, dated engineering notes and the founder’s pilot observations survive. This record covers the runtime redesign behind H01. The individual source revisions below cannot be assigned to particular hosted turns.

## Timeline

| UTC | Evidence |
| --- | --- |
| 26 Nov 23:57 | [469ab01](https://github.com/The-CarL/perottino-co-platform/commit/469ab015d8ee8c4fcd78d1cd97c64ac3141b37e4) used on-demand Fargate for employee turns. |
| 27 Nov 00:25 | [8252b92](https://github.com/The-CarL/perottino-co-platform/commit/8252b929874dfb04a634bd45b69a635a116fb4cb) put the employee loop inside a standalone Fargate task. [b3fbc80](https://github.com/The-CarL/perottino-co-platform/commit/b3fbc80e5323c9f4a8edc48011c34439d3589068) addressed manager sessions surviving a pause. [e9e507b](https://github.com/The-CarL/perottino-co-platform/commit/e9e507b9f054b77a7d8e42537841aa1f795febb8) set a headcount ceiling of 100. |
| 27 Nov, pilot | [08b49e2](https://github.com/The-CarL/perottino-co-platform/commit/08b49e28fdd877ffcb40f994e0f13b20e8dd133d) added isolated networking for accounts lacking shared public subnets. [5604d53](https://github.com/The-CarL/perottino-co-platform/commit/5604d53c55e03a27a6601b2799c23a03444a9da4) retained worker definition revisions on updates. [5bc4155](https://github.com/The-CarL/perottino-co-platform/commit/5bc4155ddf96126a9b2b4fc02d72bf1628dbfcc2) placed tool-free decisions in the worker and [91b63dc](https://github.com/The-CarL/perottino-co-platform/commit/91b63dc9e2b80d014d5d7e3510537eaae1d60356) added Bedrock Runtime authorization. |
| 27 Nov, connectivity | [f28f1e6](https://github.com/The-CarL/perottino-co-platform/commit/f28f1e6ba3fea1884feca393fc4cb779a759c78c) recorded verified owner access. [7c1be0a](https://github.com/The-CarL/perottino-co-platform/commit/7c1be0a9acd44a7b7f289581591770cb3650b9c8) supplied trusted TLS roots to the worker. A signature relay landed at 02:04:51 [89d6899](https://github.com/The-CarL/perottino-co-platform/commit/89d689980fbb65eb265d595c79d694d0ae1af9f3) and was reverted at 02:06:33 [cc6cdbb](https://github.com/The-CarL/perottino-co-platform/commit/cc6cdbbc0af95873e14f0e863ad011ee9ba5d89e). [131f17a](https://github.com/The-CarL/perottino-co-platform/commit/131f17a6fd2dddaaead919ef5c71cc0b5c487130) recorded failure classes and retries. [e523fa4](https://github.com/The-CarL/perottino-co-platform/commit/e523fa4e191f4ebcc6b88c896a3c7a0dc75d0e94) documented account model activation. |
| 27 Nov, follow-up | [51bb0f3](https://github.com/The-CarL/perottino-co-platform/commit/51bb0f3a60689747a4f8123106b9326c24e88689) scoped messages to participants. [0d91033](https://github.com/The-CarL/perottino-co-platform/commit/0d910337d8f349c612048101557841a790708dd6) introduced goals and reviewed tasks. [8531756](https://github.com/The-CarL/perottino-co-platform/commit/8531756e27d514bc2cc7856bf6e2c80c587cd4a3) added tracing and mediated database access. [b0e2a5d](https://github.com/The-CarL/perottino-co-platform/commit/b0e2a5de07bf4e428f0cd111048bb666b4396995) exposed a separate conversation inspector. |

## Delivery evidence

Owner login and a browser read succeeded. The owner saw a peer assignment in a DM, a generic acknowledgment and repeated decision-format failures. No preserved correlation ID connects those failures to that assignment. The short-lived relay gives no evidence of a lasting fix.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
