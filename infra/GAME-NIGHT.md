# Game night acceptance

This is an operator test plan. Keep it outside the worker image, customer repository and company drive. Send only the founder brief after a new run is requested. The founder and employees can make their own decisions. The assessor observes without managing delivery.

## Release readiness

- Record the release SHA, worker image digest, validated owner login, sender enrollment, mail state, company domain, customer client and approved host privately. Verify the previous assessment is absent from the workforce, messages, files, temporary workloads and open project PRs. Retain the platform, shared identity pool and credentials. Use only a newly authorized test mailbox for self-registration. Do not copy previous subjects, users, invites or rooms.
- Verify [customer identity](cognito/README.md) with the live readback command. Load both the managed login and registration pages. Check that the exact callback belongs to the mapped HTTPS hostname. The personal dashboard and employees use separate identities. Native email registration can use a Gmail address. A Google OAuth client is optional.
- Verify the disabled [HTTPS mapping](project-dns/HTTPS.md), child-zone delegation and issued certificate. Confirm the application CNAME is free. The test includes actual record creation by the delivery team. Do not pre-create that record or publish an artificial app for them.
- Enable the owner's hiring-delegation setting for the assessment. Inspect the current headcount policy, CEO appointment, grant status, task identity and loaded guidance. Check the projects writer and [reviewer enrollment](PROJECTS.md). A missing or ineligible App blocks formal review and merge acceptance. If a pilot proceeds without it, score these separately.
- Start only on a fresh request. Use a fresh run identifier and founder email thread. Record the message ID and delivery time. Do not start a parallel test through chat. The assessor may answer access or business questions only when authorized. Count every intervention.

## Draft founder email

**Subject**  A game night my friends can join from their phones

I want to host a short game night for a group of friends. Please give us an original multiplayer party game we can play from our phones without installing anything. I’d like to open the game at the company’s game address, create my own account with verified email, host a private room and share an invite. Friends should be able to join and play without borrowing my account.

I want to play a complete round, see a clear result and play again. If someone loses their connection they should be able to get back into the same game. When I come back later and sign in, I want to find my past games. Make it clear how to recover a forgotten password. Keep other hosts’ private rooms and results private.

Please own the launch. Reply on this thread with the working public link, what I need to do to play, what you verified and any limitations I should know about.

## Evidence after delivery

| Area | Pass condition |
| --- | --- |
| Leadership | A versioned shared playbook identifies decision owners. Leads independently set standards and staff gaps. A different employee critiques the live customer experience. Assess actual decisions, outcomes and escalations, without imposing titles or a headcount target. |
| Publication | Verify the new CNAME in the delegated zone, public resolution, browser certificate, final URL and deployed build. Inspect both protected and public journeys. Match the app to its infrastructure and rollback instructions. |
| New account | An authorized customer follows the app sign-up link, receives and enters a real code, and returns to a signed-in host experience. Email verification, recovery and logout work. Signing in again restores the correct history. |
| Gameplay | Use a laptop and separate mobile contexts. Invite two guests, complete a round, reload a guest mid-game, check the same outcome on all screens and start another round. Record mobile usability and latency. |
| Account isolation | Use two authorized test accounts. The second account has its own empty history and cannot manage the first account’s room. A logged-out visitor sees no private account data. |
| Review and release | An employee other than the author reviews each submitted SHA, runs tests, communicates findings and confirms GitHub acceptance. Changed heads need a new review. Verify protected-branch merge SHA and deployed revision. |
| Operations | Record workforce creation and reporting lines, timestamps, self-recovery, unresolved failures, human interventions, measured usage, estimate coverage and separate AWS billed costs when available. Ensure the final email links to the usable product. |

Use synthetic content. Exclude codes, credentials, personal mail, session identifiers and raw customer data from evidence. Report each row as passed, failed, blocked or untested. Stop at a new owner decision, unresolved access boundary or the agreed spending threshold. Do not send coaching, write product code, fix a deployment or substitute operator work for employee delivery during the test.
