# Acceptance record (A01–A22)

Recorded 15 December 2026 against the **local** stack only: local Supabase (Postgres, Auth,
Storage, mail catcher), the gateway and built app on `https://localhost:8443`, every external
adapter in mock mode with outbound traffic off, synthetic companies Acacia and Banksia.

Nothing here was run against a deployed environment. This record is not a claim of production
readiness or of legal or standards compliance.

Status words: **passed** (an automated check ran and passed), **partly passed** (the listed parts
passed, the rest is named as untested or blocked), **blocked** (cannot be run without something
this environment does not have), **untested**.

## Commands and observed results

| Command | Observed result |
|---|---|
| `npm run typecheck` | clean |
| `npm run lint` | clean, 0 warnings |
| `npm test` | 12 files, 227 / 227 passed |
| `npm run test:db` | see "Database suite" below |
| `npm run test:integration` | 3 files, 28 / 28 passed |
| `npm run test:e2e` | 33 passed, 1 skipped (a known screen defect, since fixed and un-skipped; see note 1) |
| `npm run build` | succeeds; one bundle-size advisory (573 kB, 166 kB gzipped) |
| `npm run scan:secrets` | nothing found |
| `npm run test:load` | see A21 |
| Static check of every PL/pgSQL function (`plpgsql_check`) | 235 functions, 0 errors |
| `select portal_private.assert_invariants()` | `ok` |
| GitHub Actions on the branch | see "Continuous integration" below |

DATABASE_SUITE_PLACEHOLDER

CI_PLACEHOLDER

## Results by check

| ID | What it asks | Status | Evidence |
|---|---|---|---|
| A01 | Unknown email, uninvited domain, expired or revoked invitation, token reuse | passed | `tests/db/identity.test.ts`, `tests/db/sessions.test.ts`, `tests/integration/auth.test.ts` (identical answers for known and unknown addresses, persistent throttling, invitation redeemed once); `tests/e2e/security.spec.ts` (a), (b) |
| A02 | Email code only, unapproved authenticator, provider token without a portal session | passed | `tests/db/sessions.test.ts`; `tests/integration/auth.test.ts` ("email code alone opens nothing", "an enrolled but unapproved authenticator opens nothing", "a genuine provider token with no portal session is refused by the data API") |
| A03 | Sign-in, factor change, idle expiry, logout, recovery with an old token | passed | `tests/db/sessions.test.ts`; `tests/integration/auth.test.ts` ("signs in, then logout, idle expiry and a security change each stop the old session"); `tests/db/identity.test.ts` (reviewed recovery); `tests/e2e/security.spec.ts` (g) |
| A04 | Remove a membership or suspend Acacia mid-session; Banksia unaffected | passed | `tests/db/isolation.test.ts` ("losing the basis for access stops the next call", "a person in several companies works in one at a time") |
| A05 | Identifier tampering across detail, lists, joins, counts, autocomplete, exports, jobs, object paths | passed | `tests/db/isolation.test.ts` ("identifiers of another company resolve to nothing", "lists, searches, counts and exports stay inside the company", file-bucket boundary); `tests/e2e/security.spec.ts` (c) |
| A06 | Switch company in one tab during a pending fetch or draft edit | partly passed | Server side passed: a stale or missing context version always fails with 409 (`tests/db/isolation.test.ts`, `tests/integration/auth.test.ts` "refuses a request from a tab whose company context is stale"). The two-tab browser race itself has no automated browser test: untested |
| A07 | Role matrix | passed | `tests/db/roles.test.ts` (every read and write function against every role, plus anonymous) |
| A08 | Independent approval, self-approval, stale proof, changed request | passed | `tests/db/approval.test.ts`; `tests/integration/workflow.test.ts`; `tests/e2e/onboarding.spec.ts` and `offboarding.spec.ts` (requester has no approve control; approver steps up) |
| A09 | Concurrent removal of the final administrator, role injection | passed | `tests/db/identity.test.ts` (last administrator, two-person grants, injection through tokens, context or payloads ignored, closed bootstrap) |
| A10 | Cross-origin mutation, missing CSRF, unsafe form field, oversized input, deployed response headers | partly passed | Passed locally: `tests/integration/auth.test.ts` (origin, CSRF, content type, size, unknown fields, headers on every API response); `tests/unit/security-headers.test.ts` (`netlify.toml` equals the code's header set); `tests/e2e/security.spec.ts` (d) on the built app. **Deployed** response headers: blocked, nothing is deployed |
| A11 | Uploads: clean, scanner offline, quarantined, replaced digest, direct listing, revoked reader | A11_STATUS | A11_EVIDENCE |
| A12 | Two connections race for one seat | passed | `tests/db/stock.test.ts` ("commits one reservation and one shortage") |
| A13 | The 100 / 92 example arithmetic | passed | `tests/db/stock.test.ts` (92/0/0/8 → 92/1/0/7 → 93/0/0/7 → 93/0/1/7; unknown usage never shows availability) |
| A14 | Replayed CSV, stale Graph page, mismatched tenant, partial vendor sync, concurrent import | A14_STATUS | A14_EVIDENCE |
| A15 | Idempotency | passed | `tests/db/idempotency.test.ts` (replay, conflict on different payload, key bound to one person, concurrent duplicates); `tests/integration/workflow.test.ts` ("submits once even when the same request is sent twice") |
| A16 | Both ticket modes, timeout after remote success, worker crash, expired lease, wrong PSA mapping | partly passed | Passed: `tests/db/tickets.test.ts` (both modes, lease and fence, crash leaves creation "unknown" and never repeated, expired lease); `tests/integration/worker.test.ts` (timeout after send held as unknown, never sent twice); `tests/unit/worker-run.test.ts`. The ConnectWise adapter was exercised against a recorded contract only; a wrong mapping against a real PSA board is blocked (no PSA, and writing to one is not authorised) |
| A17 | Immediate leaver during an email outage, Sydney and Brisbane cutoffs, ambiguous local time | partly passed | Passed: `tests/db/timing.test.ts` (urgency, zones, repeated and non-existent local times); `tests/e2e/offboarding.spec.ts` (immediate leaver end to end, phone procedure shown, cutoff tasks refused before the effective time). The email-outage case is covered at worker level by retry and escalation unit tests only; no end-to-end outage drill was run: untested |
| A18 | Purchase approval without delivery, unauthorised forwarding, hidden form branches, outdated template | passed | `tests/db/forms.test.ts` |
| A19 | Logs, bundles, browser storage, exports, cache and errors inspected per role | A19_STATUS | A19_EVIDENCE |
| A20 | Restore database and file bytes in isolation with delivery disabled | blocked | Needs a hosted project with backups and a second isolated project. The procedure is written in `docs/OPERATIONS.md`; it has not been rehearsed |
| A21 | 100 companies, multi-company user, slow vendor, busy client, client 101 added; p95 latency and queue lag | A21_STATUS | A21_EVIDENCE |
| A22 | Unauthorised direct access to legacy functions, exposed schemas, Storage and worker endpoints | partly passed | Passed: `tests/db/isolation.test.ts` ("no role reaches a table or a privileged function directly", private bucket), `tests/db/static.test.ts` (structural invariants). The Edge Function worker endpoint's shared-secret check is unit-tested but the Deno entry point was never executed here (no Deno): untested. The old Netlify form's functions are outside this repository: untested, listed as a cut-over step in `docs/OPERATIONS.md` |

## Notes

1. The browser suite found one defect: the task progress bar was drawn in the error colour when
   every task was done. It is fixed and its test is enabled. NOTE1_RETEST
2. Accessibility: axe (WCAG 2.0 A/AA, 2.1 AA, 2.2 AA rule tags) reported 0 violations on ten
   screens, and a keyboard-only sign-in passes. axe marks colour contrast on each page as "needs
   manual review"; that manual review has not been done. This is an automated scan, not a
   conformance audit.
3. Never executed in this environment: the Supabase Edge Function entry (`supabase/functions/worker/index.ts`,
   no Deno available), `scripts/quickstart.ps1` (no PowerShell), a Netlify deploy, real SMTP, a
   real ConnectWise board, a real Microsoft Graph tenant, a real malware scanner.
