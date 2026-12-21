# 027 · H16 · Flux Ridge · Assessment

Status: reconstructed

## Run record

Record type: Company delivery attempt

Platform release: e1976e7cf666d0f3b7660f5f5a910688612d284c

17 Dec 2026 · [Platform source](https://github.com/The-CarL/perottino-co-platform/commit/e1976e7cf666d0f3b7660f5f5a910688612d284c)

Projects [PR #29](https://github.com/The-CarL/perottino-co-projects/pull/29), archived health response, QA activity, staff and usage snapshots and original founder correspondence. [PR #30](https://github.com/The-CarL/perottino-co-projects/pull/30) proposed removal of starter files. Both PRs closed unmerged.

## Timeline

| UTC | Recorded event |
| --- | --- |
| 13:19:23 | Trusted founder brief arrived. |
| 13:21–13:27 | Employee diagnostics logged ten AWS denials. Route 53 record listing had an explicit deny. IAM role lookup, ECS cluster and task definition reads, Cognito client and domain reads and secret metadata lookup lacked identity-policy grants. |
| 13:49–14:28 | The CEO announced play, then recommended a limited playtest. The team reported a brief overlap of servers during an update. |
| 14:27 | QA reported public guest verification on `6bf9078`. A second browser saw keyboard movement both before and after the desktop guest reloaded. |
| 14:44 | Eight employees were online. The archived health response matched `6bf9078`. |
| 14:58–15:20 | The owner requested and then withdrew Google sign-in. The team acknowledged the change. |
| 15:38 | The CEO disclosed a locally reproduced account issue and distinguished a candidate correction from the public build. |

## Delivery evidence

The two-browser QA report distinguishes first entry from re-entry. On a single host without GPU acceleration it recorded 3.6 seconds to desktop entry and 9.4 seconds for the second, emulated phone client. Desktop re-entry took 3.6 seconds while the peer remained connected. These measurements describe that setup. Physical phone behavior remained unverified.

After the server overlap, the team held further switches. The controller team reported local process tests with a real QA database covering process loss, network partition and handoff. That evidence did not cover the deployed ECS role or a live failover. The multi-tab account issue also remained a local reproduction.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
