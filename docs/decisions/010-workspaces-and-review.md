# 010 · Working locally, publishing code and reviewing a peer
Reconstructed 2026-12-28 · [Decision history](README.md)

## Current decision

**Native development is in use. Hosted independent review still needs enrollment and proof.** Every employee can clone the projects repository, branch, edit, build, test, commit and push in their own container. They can use the network, browser and AWS tools directly. The owner wanted the same development capabilities for a new hire as for the first engineer.

ECS resolves the repository-scoped writer PAT from Secrets Manager at task launch. Git uses the GitHub CLI credential helper. Project processes share that credential, so the checkout is a workspace with real authority. GitHub sees one writer account. Keep employee attribution in the handoff. Push recoverable changes and save other essential files before replacing a task. Rotate the writer secret by replacing checkpointed tasks.

## How it changed

- **27–29 Nov.** [Service checks](../iterations/003-service-checks/assessment.md) established individual capabilities. In [Hello World](../iterations/006-hello-chain/assessment.md) and [its repeat](../iterations/007-hello-repeat/assessment.md), peer feedback could become a comment while protected approval remained missing. Another employee using the same writer account still looked like the author to GitHub.
- **3–8 Dec.** [Employee workspaces](../iterations/008-platform-employee-workspaces/assessment.md) moved ordinary development out of the central commit worker. Build, site and sandbox helpers gave way to employee execution. The owner deferred separate desktops. Local Chromium and hosted AgentCore Browser support web work, including interactive sessions, configured profiles and owner takeover. See [runtime and authority](../../ENGINEERING.md#runtime-and-authority).
- **14–19 Dec.** [Field Day](../iterations/012-field-day/assessment.md) exposed the difference between an available artifact and a reproducible release. [Release handoff](../iterations/031-meridian-release/assessment.md) and [the later preview](../iterations/033-iron-meridian/assessment.md) show why review, merge, deployed revision and public availability need separate evidence.

## Verification and open questions

The [review Lambda](../../infra/PROJECTS.md) holds the separate GitHub App identity. A peer inspects and tests the exact head. Recheck approval, protection, required checks and head before merging with `gh`. A later push requires fresh verification. Keep [feature 1](../FEATURES.md) open through a live protected merge. Check public source for private details ([BUG-015](../../BUGS.md#bug-015--private-owner-contact-detail-appeared-in-project-source)). The [browser fixture](../../test/hosted/README.md) covers a controlled test surface. Actual customer behavior needs separate evidence.
