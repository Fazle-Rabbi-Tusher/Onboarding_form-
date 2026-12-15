# Operations and release gate

Nothing in this document has been carried out against a live environment. It is the
procedure to follow once IC Technology gives separate authority to deploy.

## 1. Run it locally

Requirements: Node 22+, Docker, the Supabase CLI.

```
npm ci
npm run local:start        # starts the local stack, generates .local/env.json
npm run db:reset:local     # refuses any target that is not this machine
npm run dev                # https://localhost:8443  (mail: http://127.0.0.1:54324)
npm run local:totp -- <email>   # authenticator code for a seeded person
```

Windows: `powershell -ExecutionPolicy Bypass -File scripts/quickstart.ps1`.

Checks: `npm run typecheck`, `npm run lint`, `npm test`, `npm run test:db`,
`npm run test:integration`, `npm run test:e2e`, `npm run build`, `npm run scan:secrets`.

## 2. Environments

| | Local | Staging | Production |
|---|---|---|---|
| Data | Synthetic (Acacia, Banksia) | Synthetic only | Real |
| Outbound | `mock`, nothing leaves | `mock` until each adapter is contract-tested | `live`, per company, per adapter |
| Reset | `db:reset:local` only | Recreate the project | **Never.** Forward-only migrations |

A separate Supabase project and Netlify site per environment. Never copy production data
down.

## 3. First deployment (planned, not executed)

1. Create the Supabase project in an Australian region on a paid plan (see costs).
2. Auth settings: email OTP on, sign-ups off, TOTP on, password sign-in off, site URL set
   to the portal origin, SMTP set to the approved mail provider.
3. Apply migrations in file-name order: `supabase db push` from a release tag. Confirm
   `select portal_private.assert_invariants();` returns `ok`.
4. Set passwords for the login roles `portal_gateway` and `portal_worker` (generated,
   stored only in the hosting secret stores). Expose only the `api` schema in the API
   settings.
5. Netlify: connect the repository, set the variables named in `.env.example` with scope
   *Functions*, enable the custom domain with HSTS. `PORTAL_OUTBOUND_MODE=mock`.
6. Deploy the worker Edge Function and set its secrets. It accepts only a POST carrying
   the shared bearer secret (`WORKER_SHARED_SECRET`); it has no public behaviour. The Edge
   entry has been type-checked but not executed (no Deno runtime in the build
   environment): run it in staging first.
7. Scheduler: add two Vault secrets, `portal_worker_url` and `portal_worker_secret`
   (32+ random characters, the same value as the worker's `WORKER_SHARED_SECRET`). Until
   both exist the scheduled jobs do nothing, so a fresh or restored database never sends
   anything by itself. Rotate by adding the new value to the worker first, then Vault.
8. First operator bootstrap (below), then create companies in the portal.

## 4. First-operator bootstrap (restricted, one time)

The portal has no default administrator and no mailbox-only reset.

1. In the Supabase dashboard create the Auth user for the first operator's work email and
   mark the email confirmed.
2. From the SQL console (not from any application role, which is refused):
   `select portal_private.bootstrap_operator('person@ictechnology.example', 'Full Name');`
3. The person signs in with the email code and enrols an authenticator.
4. After confirming in person that they enrolled it themselves:
   `select portal_private.bootstrap_approve_binding('person@ictechnology.example');`
5. Repeat for a second operator. Once two operators can review each other the bootstrap
   functions refuse to run; all further operator changes are proposed by one operator and
   approved by another inside the portal.

Each use is written to `bootstrap_log` and the audit trail. Record who ran it and when in
the change register.

**Emergency recovery** (both operators locked out): the same console functions reopen only
when fewer than two operators can review each other. It requires database-owner access,
which should be held by a different person from day-to-day operators, with hardware-key
sign-in to the Supabase organisation.

## 5. Backups and restore

- Enable point-in-time recovery on the production project. Test a restore into a scratch
  project quarterly and record the result.
- A restored database has no Vault scheduler secrets unless restored with them: confirm
  `PORTAL_OUTBOUND_MODE` and the delivery pause before re-enabling the worker, so old
  queued work is reviewed rather than re-sent.
- Export sealed audit chain heads monthly to storage outside the platform.

## 6. Monitoring

| Signal | Where | Action |
|---|---|---|
| Urgent leaver request not acknowledged in the company's window | Alerts screen, on-call email | Phone the client; follow their emergency procedure |
| Worker has not reported for 5 minutes | `portal-watchdog` job → alert | Check Edge Function logs and Vault secrets |
| Ticket in *needs review* / *unknown* | Operations → Reconciliation | Look up in the PSA, link or retry |
| Audit chain verification fails | Audit → Verify | Treat as a security incident |
| Throttle spikes, repeated 401/403 | Function logs (correlation IDs, no personal data) | Investigate source |

## 7. Incident containment

In order of reach: revoke one person's sessions → remove a membership → **pause delivery**
for a company → **suspend** a company → set `PORTAL_OUTBOUND_MODE=mock` (stops all
outbound) → rotate `SESSION_TOKEN_KEYS` (signs everyone out) → rotate integration
credentials in Vault. Each is reversible and audited. Preserve logs and the audit export
before any clean-up. Assess notifiable data breach obligations with legal advice.

## 8. Rollback

- **Application**: republish the previous Netlify deploy (the shell is served
  `no-cache`, so it takes effect immediately).
- **Database**: migrations are forward-only; a faulty change is corrected by a new
  migration. Never run a destructive reset on a deployed project.
- **Real-world changes** (a ticket raised, an email sent) are never rolled back
  implicitly: they are reconciled by a person.

## 9. Release gate

Production use requires all of: every acceptance test passed or explicitly accepted
(`ACCEPTANCE.md`); an independent security review or penetration test; a contract test of
each live adapter against the real system in a sandbox; a restore test; a privacy and
retention review with legal advice; paid plans confirmed; two operators bootstrapped; the
old public form retired and redirected.

## 10. Costs needing confirmation

Indicative only; confirm current pricing with each vendor before committing. Nothing has
been purchased.

| Item | Why it is needed | Indicative |
|---|---|---|
| Supabase Pro (one project per environment) | No auto-pause, backups; urgent offboarding must not depend on a free tier | about US$25 per project per month, plus PITR add-on |
| Netlify paid plan | Team access controls, function limits, support | per-seat monthly fee |
| Transactional email provider | Sign-in codes and notifications with an Australian-friendly sender domain | usage based |
| Private malware scanner (optional) | Needed only to turn attachments on | hosting for a ClamAV service |
| ConnectWise PSA API member | Ticket creation | may need an API licence from ConnectWise |
| Penetration test | Release gate | one-off |

## 11. Moving off the current form

The current public form checks only a ticket number, keeps a draft in the browser and
sends by `mailto`. Migration plan: run both in parallel for a pilot client, invite that
client's requesters and approvers, confirm tickets arrive as expected, then replace the
old site with a notice that links to the portal sign-in. No data needs migrating because
the old form stores nothing server-side.
