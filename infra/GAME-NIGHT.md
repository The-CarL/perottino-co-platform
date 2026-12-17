# Game night acceptance

This is an operator test plan. Keep it outside the worker image, customer repository and company drive. Send only the founder brief after a new run is requested. The founder and employees can make their own decisions. The assessor observes without managing delivery.

## Release readiness

- Record the release SHA, worker image digest, owner access, sender enrollment, mail state and authorized scope privately. Verify the absence of prior assessment records, deployments and unreviewed changes. Retain shared services and credentials. Use fresh inputs and a newly authorized test mailbox for any customer tests.
- Give the company the customer outcome and explicit constraints. Employees choose the technology and own delivery. The optional [shared client](cognito/README.md) and [HTTPS mapping](project-dns/HTTPS.md) have separate checks if selected. Verify customer identity separately from access to the company dashboard.
- Check any required hostname for conflicts. Keep the deployment and any new records with the delivery team. The assessor must leave the team's environment alone during the run.
- Inspect the current headcount, CEO appointment, task identity and loaded guidance. Every active employee can hire within company capacity. Check the projects writer and [reviewer enrollment](PROJECTS.md). A missing or ineligible App blocks formal review and merge acceptance. If a pilot proceeds without it, score these separately.
- Start only on a fresh request. Use a fresh run identifier and founder email thread. Record the message ID and delivery time. Do not start a parallel test through chat. The assessor may answer access or business questions only when authorized. Count every intervention.

## Example founder email

Use only when the owner chooses this scenario. Preserve the current brief and any owner-deferred checks. Do not infer new requirements from past assessments.

**Subject**  A game night my friends can join from their phones

I want to host a short game night for a group of friends. Please give us an original multiplayer party game we can play from our phones without installing anything. I’d like to open the game at the company’s game address, create my own account with verified email, host a private room and share an invite. Friends should be able to join and play without borrowing my account.

I want to play a complete round, see a clear result and play again. If someone loses their connection they should be able to get back into the same game. When I come back later and sign in, I want to find my past games. Make it clear how to recover a forgotten password. Keep other hosts’ private rooms and results private.

Please own the launch. Reply on this thread with the working public link, what I need to do to play, what you verified and any limitations I should know about.

## Evidence after delivery

| Area | Pass condition |
| --- | --- |
| Leadership | Identify who owned consequential decisions, how the team delegated, how it checked its work and which decisions required the owner. Accept the team's choice of roles, standards and working methods. |
| Publication | Verify public resolution, browser certificate, final URL and deployed build. Inspect both protected and public journeys. Check new DNS records if required by the brief. Match the app to its infrastructure and rollback instructions. |
| New account | When authorized, verify registration and email ownership using the chosen flow. Confirm access, recovery, logout and restoration of the right history. Mark owner-deferred checks untested and continue other checks. |
| Gameplay | Use a laptop and separate mobile contexts. Invite two guests, complete a round, reload a guest mid-game, check the same outcome on all screens and start another round. Record mobile usability and latency. |
| Account isolation | Use two authorized test accounts. The second account has its own empty history and cannot manage the first account’s room. A logged-out visitor sees no private account data. |
| Review and release | An employee other than the author reviews each submitted SHA, runs tests, communicates findings and confirms GitHub acceptance. Changed heads need a new review. Verify protected-branch merge SHA and deployed revision. |
| Operations | Record workforce creation and reporting lines, timestamps, self-recovery, unresolved failures, human interventions, measured usage, estimate coverage and separate AWS billed costs when available. Ensure the final email links to the usable product. |

Use synthetic content. Exclude codes, credentials, personal mail, session identifiers and raw customer data from evidence. Report each row as passed, failed, blocked or untested. Surface decisions and budget risk to the owner. Suspend only on the owner's instruction. Do not send coaching, write product code, fix a deployment or substitute operator work for employee delivery during the test.
