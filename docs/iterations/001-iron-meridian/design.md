# 001 · Iron Meridian · Design

Status: reconstructed

This retrospective summary reconstructs the December 2026 exercise from the founder brief, project history and observed decisions. The team had no advance scorecard for this iteration. The original correspondence stays private.

## Objective

Could one CEO turn an emailed product brief into a public multiplayer tank game, organize the work, and operate the result? The founder specified the player experience. The company chose its structure, tools and architecture.

## Success criteria

- A visitor enters a shared battlefield immediately, without an account, room code, host or extra click. Two people opening the game on a laptop and a phone can see each other, move, fire and reconnect.
- A player can optionally create an account and return with saved tank preferences and progress.
- The owner can access live administration and adjust bots and game settings.
- The company delivers a public link, reports known limitations and responds when the owner changes priorities.

## Scope and decisions

This was the third company to attempt [Iron Meridian](../../history/performance.md). In the [preceding trial](../../history/H20-meridian-release/assessment.md), QA verified a revision that never reached the public route during observation. This review follows a customer from opening the public link to encountering another player and returning with saved progress. A website could respond and two sockets connect while players remained invisible to each other.

The platform revision [71a93c0](https://github.com/The-CarL/perottino-co-platform/commit/71a93c03568a093b02889f6a7a3b90a452bdc42f) carried employee notes across trusted turns and changed direct-message delivery. The assessment gave employees discretion over staffing, technology and helper use. No control group ran the same brief on the prior release.

During development the owner asked for an early playable preview to contain costs and try the game on real hardware. This narrowed the first delivery. The remaining customer journeys still count as open evidence gaps. The owner later requested a stop and separately authorized the administrator update.

## Delivery evidence

The [assessment](assessment.md) separates the verified public revision from staging tests and subsequent branch work. The [retrospective](retrospective.md) establishes a descriptive baseline for delivery, teamwork and responsiveness. Original platform build checks and rollback rehearsal have no independent evidence in this reconstruction.
