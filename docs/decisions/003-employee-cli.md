# 003 · One CLI for custom employee tools

Accepted 2026-12-28 · [Iteration 034](../iterations/034-employee-ownership/design.md)

Reviewing the shared board showed that employees already discover most company operations through [`employee help`](../../infra/RESIDENT-TOOLS.md#use-company-tools-during-work). Carlo chose this as the design principle for custom tools. A separate command for each feature would make employees learn multiple ways to discover and use company capabilities.

Expose custom company operations through `employee`. Show the operations available in the current turn, their inputs and how to recover from errors. Follow the existing JSON, authorization and telemetry conventions. Keep established tools such as AWS CLI, Git, GitHub CLI, language toolchains and Codex SDK tools native. Employees choose whether to use optional facilities such as the shared board.

When adding or changing a custom tool, verify discovery, success and failure from an employee session. Preserve existing callers when bringing a separate entry point into the CLI. The current `employee-inbox` and local workspace scripts remain available. Revisit this convention if a native tool covers a custom operation or the CLI cannot preserve its access restrictions.

See [shared work](007-work-and-memory.md) for notice attribution, [employee infrastructure](008-employee-infrastructure.md) for direct AWS access and [development workspaces](010-workspaces-and-review.md) for native Git and GitHub CLI. [Decision history](README.md)
