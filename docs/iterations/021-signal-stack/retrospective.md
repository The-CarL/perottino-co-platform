# 021 · H12 · Signal Stack · Retrospective

Status: reconstructed

**A live room and a working identity provider still left the customer without a sign-up path.**

## Scorecard

| Dimension | Evidence and limits |
| --- | --- |
| Product and delivery | Public lobby verified after 25m 26s. The team reported a three-session reconnect check. The available evidence does not show the later account, complete-round, replay and history candidate in production. |
| Autonomy | The founder had to ask whether the missing account flow was deliberate. |
| Organization | Six employees across three levels within four minutes. Two leads independently staffed the teams beneath them. |
| Collaboration | The CEO acknowledged that the first handoff had not made the limitation clear. A milestone date did not identify who would validate the experience. |
| Reliability | The managed provider returned working pages independently. The customer-facing lobby had no sign-up entry point. |
| Economics | $10.28 provisional estimate across 255 calls. Seventeen failures and four missing usage records. The runtime listed GPT-6.2 Sol. The archive does not establish reasoning effort or separately priced helper turns. |

## Findings

The team validated individual services and a room while the owner was waiting for the entire host journey. The team delegated staffing and testing quickly, yet the public result still lacked a named validator for the full host journey. A future date and a draft candidate gave no evidence of acceptance.

## Follow-up

Subsequent changes extended [resident work and inbox access](https://github.com/The-CarL/perottino-co-platform/commit/dca9eef7dc1a3bf13b4da342d45d079e1a79dffe), enabled [parallel helpers and a 500-step default](https://github.com/The-CarL/perottino-co-platform/commit/d8b71cda76afd1f96525e8d3b3b74e1bcda50593) and added [separate helper metering](https://github.com/The-CarL/perottino-co-platform/commit/9d33fbf81fa77c88ad80b8509ee1324c4cf266ef). These differences limit cost comparisons with later runs. See [Feature 6](../../FEATURES.md). Compare [Lantern Relay](../023-lantern-relay/retrospective.md), which exposed the same gap for guest play.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
