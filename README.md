# IC Technology client portal

A small portal where staff at IC Technology's client companies raise **new starter**,
**leaver**, **access change** and **licence purchase** requests. Each request is emailed
straight to **helpdesk@ictechnology.com.au**, and each company has its own licence counts.

- **Sign-in by email domain.** IC Technology sets up each client company with one or more
  email domains (for example `acacia.com.au`). Anyone with an address on those domains signs
  in with a 6-digit code sent to their email. No passwords, no accounts to create.
- **Requests go straight to the helpdesk.** There is no approval step. Submitting a request
  emails the helpdesk, copies the person who raised it, and sets Reply-To to them.
- **Licence counts per company.** A new starter (or an access change that adds a licence)
  takes a seat when submitted; a leaver (or a removal) returns one. A seat cannot be taken
  when none are free: the person is told to raise a licence purchase request instead.
- **Everyone at a company sees that company's requests and licence counts**, and nothing from
  any other company.
- **IC Technology staff** (anyone with an `@ictechnology.com.au` address) see every company:
  they add companies and domains, set licence totals and in-use counts, and see every request.

## Run it locally

You need Node 22+, Docker and the Supabase CLI (installed by `npm ci`). Nothing here sends
real email: a local mail catcher receives everything.

```bash
npm ci
npm run local:start       # local Postgres and mail catcher in Docker
npm run db:reset:local    # creates the tables and two fictional companies
npm run dev               # https://localhost:8443  (accept the self-signed certificate once)
```

Windows: `powershell -ExecutionPolicy Bypass -File scripts/quickstart.ps1`

| To | Do |
|---|---|
| Sign in as a client | any address `@acacia.example` or `@banksia.example` |
| Sign in as IC Technology | any address `@ictechnology.com.au` |
| Read sign-in codes and helpdesk emails | http://127.0.0.1:54324, or `npm run local:mail -- someone@acacia.example` |

## Checks

```bash
npm run typecheck && npm run lint && npm test   # types, lint, unit tests
npm run test:integration                        # the API against the local database and mail catcher
npm run test:e2e                                # browser tests (Chromium), including accessibility checks
npm run build && npm run scan:secrets
```

## How it fits together

| Part | Where |
|---|---|
| Screens (React, Vite) | `src/` |
| The four forms, shared by the screens, the API and the email | `shared/catalog.ts`, `shared/forms.ts` |
| API: one Netlify Function for `/api/*` | `netlify/functions/api.ts` → `netlify/gateway/` |
| Database (Postgres, schema `portal`) | `supabase/migrations/`, fictional data in `supabase/seed.sql` |
| Local tooling | `scripts/` |

The browser only ever talks to `/api` on its own origin. Sessions are an HttpOnly cookie
holding a random handle (only its hash is stored), with a request-forgery token on every
change. The API connects to the database as a restricted `portal_app` role and decides on
every call, from the email domain, whether the person is IC Technology staff, belongs to a
company, or no longer has access (removing a domain signs those people out at once).

Deployment and day-to-day running: [`docs/OPERATIONS.md`](docs/OPERATIONS.md).
