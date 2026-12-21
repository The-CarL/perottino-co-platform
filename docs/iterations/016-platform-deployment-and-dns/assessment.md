# 016 · 14 December 2026 · Employee deployment checks · Assessment

Status: reconstructed

## Run record

Record type: Platform iteration

Platform release: 6a7b8340cf1814b9a439fa53fba539dc4774d101

The release field identifies the final checkpoint. Hosted readbacks verified all four worker revisions and their images. Startup diagnostics, task receipts, IAM simulations, public observations and certificate status establish different parts of the result.

## Timeline

| UTC on 14 Dec | Evidence |
| --- | --- |
| 16:05–16:07 | [cf5d17c](https://github.com/The-CarL/perottino-co-platform/commit/cf5d17cb907deb762fefbae7daf795080a30d538) shipped ownership checks. The worker exited before the first check because Node could not load the packaged probe. No AWS authorization result was recorded. |
| 16:18–16:26 | [964efcb](https://github.com/The-CarL/perottino-co-platform/commit/964efcb7ac27c91cacfa473080b3bb239acd61a6) corrected directory permissions and checked the import as the non-root user during the image build. The live retry completed in 7m 23s. |
| 19:04–19:19 | After [child-zone setup](https://github.com/The-CarL/perottino-co-platform/commit/83f8f01685cb8a5f1a240f6cc3fd0c5a10d9faa9), [fba02db](https://github.com/The-CarL/perottino-co-platform/commit/fba02db2406e445598cfcd4dbaf332f2b08937d5) expanded project permissions. A worker used CloudFormation to publish and remove a test entry. Public checks observed both changes. |
| 19:39–19:49 | ACM issued the [retained wildcard](https://github.com/The-CarL/perottino-co-platform/commit/7be7f48455f0f719deefa75131482e35ca7cd87b). [6a7b834](https://github.com/The-CarL/perottino-co-platform/commit/6a7b8340cf1814b9a439fa53fba539dc4774d101) supplied its reference to workers. A worker confirmed the match. The final readback showed a suspended, empty company with zero running or pending tasks. |

## Delivery evidence

**Live recovery.** The worker verified ownership tags for Lambda, DynamoDB and CloudWatch Logs. The first release and the update each served HTTP 200 and left database and log receipts. A deliberately rejected third release triggered rollback. A fresh request confirmed the second release still served traffic and recorded the request. The check verified removal afterward.

**Scope.** The expanded policy simulation returned 11 allows and eight denials. A separate simulation explicitly denied direct DNS writes. The public DNS check used the restricted service role. Issuance and discovery left TLS attachment to a customer application and renewal untested.

[Design](design.md) · [Assessment](assessment.md) · [Retrospective](retrospective.md) · [Iteration history](../README.md)
