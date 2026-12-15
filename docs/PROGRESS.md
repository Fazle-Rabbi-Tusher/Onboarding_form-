# Build progress

Last updated: 15 December 2026, 02:35 UTC. Overall: **about 60 % complete.**

How the work is split, as requested: the planning model plans and reviews, the coding model
(Opus) builds, the testing model (Sonnet) writes and runs tests.

| # | Area | Status | Done | Evidence so far |
|---|------|--------|------|-----------------|
| 1 | Database: 18 migrations, row-level security on every table, 235 checked functions | Built | 95 % | Clean rebuild + static check: 0 errors; invariant check `ok` |
| 2 | Sign-in: invite-only email code + authenticator, sessions, step-up | Built | 90 % | 13 / 13 integration tests pass against the real local identity service |
| 3 | API gateway (`/api/*`, 120 routes): CSRF, origin checks, idempotency, throttling | Built | 90 % | 11 / 11 workflow integration tests pass |
| 4 | Licence stock arithmetic (the 100 / 92 Bluebeam example, last-seat race) | Built | 95 % | 9 / 9 database tests pass |
| 5 | Database acceptance tests A01–A22 | In progress (testing model) | 45 % | 5 files written, being completed |
| 6 | Background worker: helpdesk tickets (mock, email, ConnectWise contract), emails, file scan, Graph licence sync | In progress (coding model) | 60 % | Code on disk, being finished and tested |
| 7 | Browser app core: API client, session and cross-tab safety, sign-in screens | Built | 90 % | Type-check, lint and production build clean |
| 8 | Request screens: dashboard, list, new request (dynamic per-company form) | Built | 85 % | Type-check clean; browser test pending |
| 9 | Request detail, inventory, CSV import, catalogue, employees, form builder | In progress (coding model) | 10 % | |
| 10 | Company administration: people, invitations, settings, domains, retention, helpdesk mapping | In progress (coding model) | 10 % | |
| 11 | IC workspace: companies, operators, support access, connection health, audit, account | In progress (coding model) | 10 % | |
| 12 | Look and feel matched to the current onboarding site (charcoal rail, orange accent, guided steps) | In progress (coding model) | 15 % | Reference captured, fonts self-hosted |
| 13 | Local commands (`local:start`, `db:reset:local`, `dev`), seeded demo people | Written, not yet run end to end | 50 % | |
| 14 | Browser end-to-end tests and accessibility scan | Not started | 0 % | |
| 15 | Deployment files: `netlify.toml`, `.env.example`, CI workflow | Not started | 0 % | |
| 16 | Documents: threat model, operations and first-operator setup, rollback, costs, ASVS mapping, acceptance report | Not started | 5 % | |

## What is simulated
Everything external runs in mock mode with outbound traffic off: helpdesk (ConnectWise),
Microsoft Graph, file scanning and outbound email (captured by a local mailbox). No real
credentials, client data or paid services have been used.

## Not yet verified
No browser has driven the finished screens yet, nothing is deployed, and no claim of
production readiness or compliance is made.
