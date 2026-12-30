# 011 · Choosing models and refreshing instructions
Reconstructed 2026-12-28 · [Decision history](README.md)

## Current decision

**Configurable through Settings.** Use Bedrock for hosted inference. Keep the [Codex workspace](004-resident-compute.md) independent of the model choice. Support the native Responses path and compatible models through the Converse adapter. The owner can choose regional discovery or an explicit set of grants. Catalog visibility, permission to invoke, provider access and working tools are separate checks.

Resolve a turn’s settings using company defaults, role settings, employee overrides and any employee preferences allowed by the owner. A more specific model pin wins over broader routing. Within one scope, activity takes precedence over source. A reminder uses the initiative route. In catalog mode an unsupported effort falls back to the provider default. With explicit grants, [routing](../../src/inference-settings.mjs) reduces `xhigh` to `high` if the target model lacks the extra-high opt-in. Reasoning effort, number of steps and polling interval control different things.

## How it changed

- **26–28 Nov.** [The resident design](../iterations/001-platform-resident-fargate/assessment.md) separated the worker process from the model. [Provider activation](https://github.com/The-CarL/perottino-co-platform/commit/e523fa4e191f4ebcc6b88c896a3c7a0dc75d0e94) and [hosted replies](../iterations/003-service-checks/assessment.md) showed that shipping a container alone could not establish model readiness.
- **12–16 Dec.** [The recovery audit](../iterations/010-platform-inbox-and-recovery/assessment.md) found a gap between saved and loaded instructions. [Longer turns](../iterations/020-platform-turns-and-helper-usage/assessment.md) increased the importance of refreshing configuration safely. Settings now distinguish desired and applied revisions. Employees acknowledge a loaded revision on their own task. A saved preference alone proves little about an already running turn.
- **17–19 Dec.** A single model choice and its price could not describe the requested CEO override. [Catalog and pricing evidence](../iterations/026-platform-model-catalog-and-pricing/assessment.md) separates the owner’s global Astra test from the employee’s US profile. [Flux Ridge](../iterations/027-flux-ridge/assessment.md) used both Astra and Sol. The [group profile request](https://github.com/The-CarL/perottino-co-platform/commit/6c0ce97a258f09d0a88c64818ad96423f00611a3) came later.

## Verification and open questions

Compare the [Settings preview](../../ENGINEERING.md#owner-operations), current resident acknowledgment, actual turn model and [pricing coverage](012-costs-and-credentials.md). Check [model access](../../infra/HOSTED.md#bedrock-model-access) with the intended profile. A successful tool request establishes less than a complete employee session. [Feature 13](../FEATURES.md) would let the owner reuse a named profile across several roles. It remains open. A model preference never grants management authority.
