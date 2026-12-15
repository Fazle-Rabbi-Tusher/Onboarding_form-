# Build progress

Last updated: 15 December 2026. Overall: **about 95 % of the local build is complete.** Nothing
is deployed; going live is a separate, later step that needs its own approval.

How the work was split, as requested: the planning model planned and reviewed, the coding model
(Opus) built, the testing model (Sonnet) wrote and ran tests.

| # | Area | Status | Evidence |
|---|------|--------|----------|
| 1 | Database: 18 migrations, row-level security forced on every table, 235 statically checked functions | Done | Clean rebuild; static check 0 errors; invariant check `ok` |
| 2 | Sign-in: invite-only email code + authenticator app, sessions, step-up, reviewed recovery | Done | Database, integration and browser tests pass |
| 3 | API gateway (`/api/*`, 119 routes): CSRF, origin checks, strict input, idempotency, throttling | Done | 28 / 28 integration tests |
| 4 | Licence stock arithmetic (100 / 92 example, last-seat race) | Done | Database tests pass |
| 5 | Database acceptance tests | Done | 14 files, 254 / 254 pass, 1 to-do |
| 6 | Background worker: helpdesk tickets, email, file scan, licence sync (all simulated) | Done locally | Unit and integration tests pass; the hosted (Deno) entry point has never been executed |
| 7 | Browser app: sign-in, dashboard, guided request forms, request detail and revise, inventory, CSV import, catalogue, employees, form builder, people, company settings, IC workspace, audit, account | Done | Type-check, lint, build clean; browser tests |
| 8 | Look and feel matched to the current onboarding site | Done | Screens reviewed against the reference |
| 9 | Local commands (`local:start`, `db:reset:local`, `dev`, `preview:gateway`) and 13 seeded fictional people | Done | Each command run here |
| 10 | Browser end-to-end, accessibility and mobile tests | Done | 33 passed on the last full run; two new screens being retested |
| 11 | Deployment files: `netlify.toml`, `.env.example`, CI workflow | Written | Header parity test passes; never deployed |
| 12 | Documents: architecture, threat model, operations, ASVS mapping, acceptance record, API description | Done | `docs/` |
| 13 | Load check | Partly | 20 sessions locally, p95 1.05 s, no errors; the 100-company scenario is not run |

## What is simulated
Everything external runs in mock mode with outbound traffic off: helpdesk (ConnectWise),
Microsoft Graph, file scanning and outbound email (captured by a local mailbox). No real
credentials, client data or paid services have been used.

## Not verified
Nothing is deployed. No restore drill, no real scanner, no real helpdesk or Microsoft tenant, no
manual accessibility or penetration review. See [`ACCEPTANCE.md`](ACCEPTANCE.md) for each check's
status. No claim of production readiness or compliance is made.
