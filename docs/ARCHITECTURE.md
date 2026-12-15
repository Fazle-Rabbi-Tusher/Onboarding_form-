# Architecture

One responsive web application for IC Technology staff and the people at each client
company who raise or approve onboarding, offboarding, access change and licence purchase
requests.

```
Browser (React, no tokens, no storage)
   │  same origin, HTTPS, __Host- cookie (HttpOnly, Secure, SameSite=Strict) + CSRF header
   ▼
Netlify Functions gateway  /api/*        netlify/gateway
   │  per-person provider token (sealed at rest, AES-256-GCM)      restricted DB login
   ▼                                                               (portal_gateway: sessions only)
Supabase Auth  ── email code + authenticator app (aal2)
Supabase Postgres ── allow-listed `api` schema of SECURITY DEFINER functions, RLS forced
Supabase Storage  ── private bucket `client-files`, quarantine first (off until a scanner exists)
   ▲
   │  durable outbox, leases, fencing tokens
Supabase Cron ─► private worker (Edge Function)  supabase/functions/worker
                 mail · helpdesk adapters (mock / email / ConnectWise) · licence source sync
```

## How a person reaches their company

1. An administrator invites a named person at a named company. The address must be on a
   domain verified for that company. **The domain narrows who may be invited; it never
   enrols anyone by itself.**
2. The person signs in with a one-time email code, then an authenticator app code.
   Unknown and known addresses get the same answer in about the same time.
3. Their first authenticator is confirmed by a second person (phone on file, in person or
   verified video) before the account can act.
4. Every request carries the person's company context. Each tab asserts the company it
   believes it is in; a mismatch is refused (`409 stale_context`) rather than guessed.
5. The forms, software catalogue, licence stock, approval rules, branding and helpdesk
   routing shown are the ones configured for that company.

## Trust boundaries

| Boundary | Rule |
|---|---|
| Browser → gateway | Exact `Origin`, `Sec-Fetch-Site`, CSRF HMAC, strict body schemas, idempotency keys. Nothing from the browser is authority: no actor, role, approval result, file key or SQL identifier is accepted from it. |
| Gateway → database | Routine reads and writes run as the signed-in person through `api.*` functions. The gateway's own database login can only call the session-store functions. There is no admin database password in the application. |
| Database | Application roles hold **zero** table privileges. All access is through reviewed functions that derive company and permissions from the session. RLS is enabled and forced on every table as a second layer. `portal_private.assert_invariants()` fails a migration set that weakens this. |
| Worker → world | Starts in `mock` mode: nothing leaves. Each adapter must be enabled per company, with credentials held in Vault by reference. No database lock is held during an external call. An uncertain delivery is recorded as *unknown* and reconciled, never blindly repeated for ticket creation. |

## Code map

| Path | Purpose |
|---|---|
| `src/` | React application. No inline script or style, no browser storage, no third-party requests. |
| `shared/` | Code used by browser and server: form engine, CSV, security headers. |
| `netlify/gateway/` | Session, CSRF, throttling, routing and the 120 API routes. |
| `supabase/migrations/` | 18 migrations: identity, companies, forms, workflow, stock, audit, sessions, worker API, scheduler. |
| `supabase/functions/` | Worker core (shared with the local runner) and the Edge entry. |
| `scripts/` | Local stack, seeding, dev server, worker loop, checks. |
| `tests/` | `unit`, `db`, `integration`, `e2e`. |

## Entity model (main tables)

- **Identity** – `profiles`, `user_security`, `factor_bindings`, `sessions`, `operators`,
  `operator_permissions`, `support_grants`, `recovery_cases`.
- **Company** – `companies`, `company_domains`, `company_contacts`, `memberships`,
  `membership_roles`, `invitations`, `control_changes`, `retention_settings`, `legal_holds`.
- **Requests** – `forms`, `form_versions`, `drafts`, `requests`, `request_revisions`,
  `request_lines`, `request_requirements`, `decisions`, `tasks`, `request_events`, `employees`.
- **Licences** – `products`, `stock`, `stock_movements`, `reservations`, `assignments`,
  `import_batches`, `stock_sources`, `sync_snapshots`, `stock_disputes`.
- **Delivery** – `outbox_events`, `delivery_attempts`, `integration_mappings`,
  `ticket_links`, `alerts`, `reconciliation_items`, `mock_tickets` (local only).
- **Evidence** – `audit_events` (hash chained, sealed per company), `audit_chain_heads`,
  `idempotency_keys`, `export_jobs`, `purge_jobs`, `files`.

Every tenant table carries `company_id`; composite keys stop a row in one company from
referencing a row in another.

## What version one does not do

It records and routes work for people. It never disables a Microsoft account, revokes
Microsoft sessions, deletes mail, sets forwarding, orders licences, changes groups or
provisions vendor access. Submitting a leaver request does not disconnect anyone, and the
screens say so.
