# 009 · Product architecture, public delivery and customer identity
Reconstructed 2026-12-28 · [Decision history](README.md)

## Current decision

**Accepted, 17 December 2026.** [Employees choose the product architecture](../../ENGINEERING.md#product-architecture-decisions) and own it through operation. They may deploy public services using their [task role](008-employee-infrastructure.md), choose a native HTTPS endpoint or configure a custom hostname. [Product outputs](../../infra/PRODUCT-OUTPUTS.md) describe optional installed integrations. Missing shared configuration only rules out that particular integration. Teams may build their own authentication and interface within their authority.

The operator delegates [a public child zone](../../infra/project-dns/README.md) at `apps.<mailDomain>`. Parent DNS and personal sites stay protected. Under [direct DNS](../../infra/DELIVERY.md#optional-dns-and-https), employees can allocate new names after checking ownership. Reserve existing records and protect the apex, validation names, wildcards and zone authority. The retained [ACM certificate](../../infra/DELIVERY.md#shared-wildcard-certificate) in `us-east-1` covers one label under `*.apps.<mailDomain>`. A wildcard one level higher cannot secure `game.apps.<mailDomain>`.

## How it changed

- **14 December.** [016](../iterations/016-platform-deployment-and-dns/assessment.md) verified public DNS through a child-zone-only CloudFormation role. Direct writes were denied then. New direct installations remove that legacy pass-role path. Certificate issuance still left attachment to a serving endpoint to prove.
- **15–16 December.** [018](../iterations/018-platform-identity-readiness/assessment.md) installed [customer Cognito](../../infra/cognito/README.md) and an optional [CloudFront publisher](../../infra/project-dns/HTTPS.md). Registration forms loaded. [Signal Stack](../iterations/019-signal-stack/assessment.md) delivered a room preview and [Lantern Relay](../iterations/021-lantern-relay/assessment.md) exposed a solo build. Neither demonstrated a complete shared customer experience.
- **17 December.** After [Flux Ridge](../iterations/027-flux-ridge/assessment.md), [the architecture change](https://github.com/The-CarL/perottino-co-platform/commit/160e994d7384e7d135d674d90d598110a8088115) made the owner’s direction explicit. A shared auth client or publisher is a choice. Teams decide how to meet the customer requirement.
- **18–19 December.** [031](../iterations/031-meridian-release/assessment.md) left a verified fix on staging while the public service served an older revision. [033](../iterations/033-iron-meridian/assessment.md) separated staged sign-in, a public preview and the CEO’s report of an administrator grant.

## Verification and open questions

For [Features 6 and 9](../FEATURES.md), match the public endpoint to the deployed revision and independently verify the promised journey. For the game, test guest and signed-in interaction, registration, recovery, saved state, account isolation and visible administrator changes. Record device emulation and owner-reserved checks explicitly. Track rollout overlap, session consistency and missed publication in [BUG-012 through BUG-014](../../BUGS.md#bug-012--a-game-update-briefly-runs-two-writers-for-one-world).

[Ongoing support](../iterations/034-employee-ownership/design.md#5-verify-deployment-and-ongoing-operation--features-1-6-9-and-12) remains unproven. A real customer request should reach an accountable employee, receive resolution and follow-up, and leave the team free to go quiet.
