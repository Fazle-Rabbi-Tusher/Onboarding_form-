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
| `npm run test:db` | 14 files, 254 / 254 passed, 1 marked to-do (see A11) |
| `npm run test:integration` | 3 files, 28 / 28 passed |
| `npm run test:e2e` | 42 tests. Last full run on a freshly reset database: 41 passed, 1 failed because the preview server predated the new revoke route; after restarting it that file passed 3 / 3 (see note 1) |
| `npm run build` | succeeds; one bundle-size advisory (573 kB, 166 kB gzipped) |
| `npm run scan:secrets` | nothing found |
| `npm run test:load -- --sessions 20 --seconds 20` | 873 requests, all 200; p50 431 ms, p95 1049 ms, p99 1350 ms |
| Static check of every PL/pgSQL function (`plpgsql_check`) | 235 functions, 0 errors |
| `select portal_private.assert_invariants()` | `ok` |
| GitHub Actions on the branch (commit `83fc015`) | all three jobs succeeded: static checks; database and integration on a fresh local Supabase; browser tests on Chromium |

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
| A11 | Uploads: clean, scanner offline, quarantined, replaced digest, direct listing, revoked reader | partly passed | Passed at database and worker-step level: `tests/db/uploads.test.ts` (17 tests: unreadable until a clean verdict with a matching digest; scanner offline, unclassified or infected never readable; replaced digest refused; private bucket, no listing or writes by any API role; revoked technician and disabled requester lose the file). Not tested: refusing to enable attachments when no scanner is configured (1 to-do; the flag is platform-wide). Blocked: a real scanner and real file bytes end to end. The scanner is simulated, and attachments stay off for every company until one is configured |
| A12 | Two connections race for one seat | passed | `tests/db/stock.test.ts` ("commits one reservation and one shortage") |
| A13 | The 100 / 92 example arithmetic | passed | `tests/db/stock.test.ts` (92/0/0/8 → 92/1/0/7 → 93/0/0/7 → 93/0/1/7; unknown usage never shows availability) |
| A14 | Replayed CSV, stale Graph page, mismatched tenant, partial vendor sync, concurrent import | partly passed | Passed: `tests/db/imports.test.ts` (27 tests: replayed file hash refused, concurrent confirms produce exactly one winner and counts never double, wrong or missing tenant discarded, six kinds of partial snapshot discarded with counts unchanged, a missing SKU marks the product disputed and never zero, stale, future, repeated and out-of-order snapshots refused, bad or looping continuation links refused); `tests/integration/workflow.test.ts` (CSV preview and confirm through the gateway). Blocked: a real Microsoft Graph tenant. The Graph reader ran against recorded fixtures only |
| A15 | Idempotency | passed | `tests/db/idempotency.test.ts` (replay, conflict on different payload, key bound to one person, concurrent duplicates); `tests/integration/workflow.test.ts` ("submits once even when the same request is sent twice") |
| A16 | Both ticket modes, timeout after remote success, worker crash, expired lease, wrong PSA mapping | partly passed | Passed: `tests/db/tickets.test.ts` (both modes, lease and fence, crash leaves creation "unknown" and never repeated, expired lease); `tests/integration/worker.test.ts` (timeout after send held as unknown, never sent twice); `tests/unit/worker-run.test.ts`. The ConnectWise adapter was exercised against a recorded contract only; a wrong mapping against a real PSA board is blocked (no PSA, and writing to one is not authorised) |
| A17 | Immediate leaver during an email outage, Sydney and Brisbane cutoffs, ambiguous local time | partly passed | Passed: `tests/db/timing.test.ts` (urgency, zones, repeated and non-existent local times); `tests/e2e/offboarding.spec.ts` (immediate leaver end to end, phone procedure shown, cutoff tasks refused before the effective time). The email-outage case is covered at worker level by retry and escalation unit tests only; no end-to-end outage drill was run: untested |
| A18 | Purchase approval without delivery, unauthorised forwarding, hidden form branches, outdated template | passed | `tests/db/forms.test.ts` |
| A19 | Logs, bundles, browser storage, exports, cache and errors inspected per role | partly passed | Passed: `tests/db/leakage.test.ts` (20 tests: requester sees no tasks, evidence or internal notes; audit detail keeps only allow-listed keys; exports are fixed-column, single-retrieval and role-limited; about 25 read functions return no seeded secret to any routine role; errors never echo input); `tests/e2e/security.spec.ts` (f) (browser storage, IndexedDB and caches empty, one HttpOnly cookie) and (e) (no console errors); `npm run scan:secrets` over source. Not done: a manual per-role review of the worker and gateway log output, and a scan of the built bundle for secrets (the scan covers source files) |
| A20 | Restore database and file bytes in isolation with delivery disabled | blocked | Needs a hosted project with backups and a second isolated project. The procedure is written in `docs/OPERATIONS.md`; it has not been rehearsed |
| A21 | 100 companies, multi-company user, slow vendor, busy client, client 101 added; p95 latency and queue lag | partly passed | Passed locally: 20 simultaneous signed-in sessions for 20 s, 873 requests, no errors, p95 1049 ms (dashboard 1211 ms, request list 712 ms, licence position 933 ms), on one container while the database suite was also running. Untested: 100 companies, a slow vendor, one busy client beside quiet ones, adding client 101 under load, and queue lag. Numbers from a development container say nothing about hosted performance |
| A22 | Unauthorised direct access to legacy functions, exposed schemas, Storage and worker endpoints | partly passed | Passed: `tests/db/isolation.test.ts` ("no role reaches a table or a privileged function directly", private bucket), `tests/db/static.test.ts` (structural invariants). The Edge Function worker endpoint's shared-secret check is unit-tested but the Deno entry point was never executed here (no Deno): untested. The old Netlify form's functions are outside this repository: untested, listed as a cut-over step in `docs/OPERATIONS.md` |

## Notes

1. The browser suite found one defect: the task progress bar was drawn in the error colour when
   every task was done. It is fixed and its test is enabled. The retest passed in the
   full run. The revise-request and revoke-support-access screens were added afterwards and have
   their own browser tests (`revise.spec.ts`, `support-grant.spec.ts`). One full run failed once
   at sign-in immediately after a database reset (no code arrived in the mail catcher) and passed
   when repeated; treated as a start-up race, not investigated further.
2. Accessibility: axe (WCAG 2.0 A/AA, 2.1 AA, 2.2 AA rule tags) reported 0 violations on ten
   screens, and a keyboard-only sign-in passes. axe marks colour contrast on each page as "needs
   manual review"; that manual review has not been done. This is an automated scan, not a
   conformance audit.
3. Never executed in this environment: the Supabase Edge Function entry (`supabase/functions/worker/index.ts`,
   no Deno available), `scripts/quickstart.ps1` (no PowerShell), a Netlify deploy, real SMTP, a
   real ConnectWise board, a real Microsoft Graph tenant, a real malware scanner.
