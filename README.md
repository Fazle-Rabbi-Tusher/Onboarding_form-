# IC Technology client portal

A secure, invite-only portal where client companies raise and approve **new starter**,
**leaver**, **access change** and **licence purchase** requests, and IC Technology actions
them. It replaces the public onboarding form.

- People sign in with their **company email** (one-time code) **and an authenticator app**.
- The company they belong to decides everything they see: forms, software catalogue,
  licence stock, approvers, branding and helpdesk routing.
- An email domain narrows who can be *invited* to a company. It never lets anyone in by
  itself.
- Each company's data is isolated in the database, not just in the screens.

> **Status: local build with simulated providers.** Nothing here has been deployed, no real
> mail is sent, and no helpdesk, Microsoft or vendor system is contacted. See
> [`docs/PROGRESS.md`](docs/PROGRESS.md) and [`docs/ACCEPTANCE.md`](docs/ACCEPTANCE.md) for
> what has actually been run, and [`docs/OPERATIONS.md`](docs/OPERATIONS.md) for the release
> gate before production use.

## Run it locally

You need Node 22+, Docker and the Supabase CLI. No real credentials are needed or wanted.

```bash
npm ci
npm run local:start       # local Supabase stack; writes random local keys to .local/ (git-ignored)
npm run db:reset:local    # applies migrations, loads two fictional companies and 13 fictional people
npm run dev               # https://localhost:8443  (accept the self-signed certificate once)
```

Windows: `powershell -ExecutionPolicy Bypass -File scripts/quickstart.ps1`

To sign in as a fictional person:

| What | Where |
|---|---|
| Who exists | `npm run local:totp` lists everyone with their current authenticator code |
| Email codes and invitations | http://127.0.0.1:54324 (local mailbox; nothing leaves your machine) or `npm run local:mail` |
| Example requester | `riley.requester@acacia.example` |
| Example approver | `avery.approver@acacia.example` |
| Example technician | `taylor.technician@ictechnology.example` |
| Example operator | `olivia.operator@ictechnology.example` |

`npm run build && npm run preview:gateway` serves the built app with exactly the production
security headers.

## Checks

```bash
npm run typecheck          # strict TypeScript, browser and server
npm run lint               # includes bans on inline HTML, browser storage and console
npm test                   # unit tests
npm run test:db            # database behaviour and isolation (needs the local stack)
npm run test:integration   # the API against the real local sign-in service
npm run test:e2e           # browser walk-throughs and accessibility checks
npm run build
npm run scan:secrets
```

## Documents

| | |
|---|---|
| [`docs/REVISION-3.md`](docs/REVISION-3.md) | Design ideas added to the brief, and how the current form's fields were carried over |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | How it fits together, trust boundaries, entity model |
| [`docs/THREAT-MODEL.md`](docs/THREAT-MODEL.md) | Threats, controls and what risk remains |
| [`docs/OPERATIONS.md`](docs/OPERATIONS.md) | Deployment steps, first-operator bootstrap, backups, incidents, rollback, costs |
| [`docs/ASVS-L2.md`](docs/ASVS-L2.md) | Self-assessment against OWASP ASVS Level 2 |
| [`docs/ACCEPTANCE.md`](docs/ACCEPTANCE.md) | Acceptance tests A01–A22: passed, failed, blocked or untested |
| [`docs/openapi.json`](docs/openapi.json) | API description generated from the route table |

## What version one deliberately does not do

It records and routes work for people. It does not disable Microsoft accounts, revoke
Microsoft sessions, delete or forward mail, order licences or change groups. Submitting a
leaver request does not disconnect anyone; for an urgent cutoff the client must also phone
IC Technology, and the screens say so.
