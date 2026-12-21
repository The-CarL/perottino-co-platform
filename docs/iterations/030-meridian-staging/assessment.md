# 030 · H17 · Iron Meridian · first staging trial · Assessment

Status: reconstructed

## Run record

Record type: Company delivery attempt

Platform release: 160e994d7384e7d135d674d90d598110a8088115

17 Dec 2026 · first Meridian trial · [Platform source](https://github.com/The-CarL/perottino-co-platform/commit/160e994d7384e7d135d674d90d598110a8088115)

The initial receipt bound [160e994](https://github.com/The-CarL/perottino-co-platform/commit/160e994d7384e7d135d674d90d598110a8088115). Later observers at 18:59–19:04 recorded [cf0ea2b](https://github.com/The-CarL/perottino-co-platform/commit/cf0ea2b17b68d02683f8e65d6cfac98d7ada1773) on the same trial. The hosted product reported f9d8f64. This is distinct from the two later products of the same name.

## Timeline

| UTC | Recorded event |
| --- | --- |
| 17:04–17:06 | The first message elicited a verification request. Trusted receipt followed at 17:06:51. |
| 17:11–17:41 | The inventoried infrastructure stack, created at 17:11, eventually rolled back its VPC and internet gateway. A separate ECS service had a creation time of 17:41. |
| 18:03–18:28 | The image inventory shows `96047df` and then `f9d8f64` after the initial `c458b66`. The worker logged an `ecs:ListTaskDefinitions` denial at 18:25. |
| 18:38–18:40 | QA reported a transport interruption and successful reconnect. No authorized QA mailbox was available for verification or recovery. |
| 18:59–19:04 | Six workers and a service were observed. The team reported two browser guests using an override. |
| 19:07–19:08 | The pre-cleanup inventory still showed a product task. No verified public DNS release was found. |

## Delivery evidence

The observer found one healthy target and a completed rollout matching `f9d8f64`. QA preserved the canonical host and TLS checks by overriding name resolution in its browsers. It reported two guests auto-entering one arena. After a real transport interruption the same desktop seat returned 3.6 seconds after connectivity was restored, with the touch peer still connected.

In a separate rendering check the team reported desktop and emulated-touch frame callback gaps at the 95th percentile of 600 and 400 ms respectively. It had evidence for isolated movement and firing, with gaps in simultaneous peer-visible handset firing and damage attribution. The single inventoried stack contained no DNS record.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
