# 027 · H16 · Flux Ridge · Retrospective

Status: reconstructed

**A live streaming playtest still had unresolved account, deployment and device risks.**

## Scorecard

| Dimension | Evidence and limits |
| --- | --- |
| Product and delivery | Health and owner-facing launch evidence support a public playtest. QA reported mutual movement and desktop and emulated-touch control. Full real-device and verified account acceptance remained open. |
| Autonomy | The owner challenged unnecessary dependency on a particular platform authentication option. |
| Organization | Eight employees included separate rendering, product design, gameplay, operations and QA leads, plus identity and account UI specialists and the CEO. |
| Collaboration | Technical provisioning and mailbox questions reached the owner. The team eventually distinguished the requested user experience from external provider setup. |
| Reliability | The team reported concurrent servers during an update, slow software rendering and a multi-tab account issue reproduced locally. No evidence here establishes a customer data incident. |
| Economics | $77.25 provisional at 14:44 UTC, including $7.57 for 13 metered helper turns. Of 104 direct calls, four lacked usage and seven were partial. The later authentication work falls outside this window. |

## Findings

A live stream did not guarantee smooth rendering. The shared sign-in option also became a perceived design constraint. The owner wanted the team free to choose its own technology.

## Follow-up

[66b5310](https://github.com/The-CarL/perottino-co-platform/commit/66b53103447787a5818146df873f6a0f4151bc1a) widened employee service access. The [verification notes](https://github.com/The-CarL/perottino-co-platform/commit/b43d41399db91b4b128b7aa1a541bc57bd96937b) distinguish those IAM changes from the worker release and document remaining boundary restrictions. The later [Iron Divide](../029-iron-divide/assessment.md) trial exposed discovery gaps again.

[160e994](https://github.com/The-CarL/perottino-co-platform/commit/160e994d7384e7d135d674d90d598110a8088115) revised product guidance. See [BUG-012](../../../BUGS.md#bug-012--a-game-update-briefly-runs-two-writers-for-one-world) and [BUG-013](../../../BUGS.md#bug-013--game-session-state-can-become-inconsistent-across-browser-tabs) for historical risks. [Feature 14](../../FEATURES.md) is a separate credential-request opportunity. Google remains withdrawn from this brief.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
