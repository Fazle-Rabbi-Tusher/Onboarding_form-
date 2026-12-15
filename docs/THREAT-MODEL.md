# Threat model

Method: assets → actors → STRIDE per boundary → controls → residual risk. "Tested" means
an automated test in this repository exercises the control; see `ACCEPTANCE.md` for what
was actually run.

## Assets

1. Employee personal information in requests (names, roles, leaving dates, HR notes).
2. The authority to approve work that changes access to client systems.
3. Session and provider tokens; integration credentials.
4. Licence stock figures (commercial decisions rely on them).
5. The audit trail.

## Actors

Anonymous internet user · invited person not yet verified · requester · approver ·
company administrator · auditor · IC Technology technician · operator · a compromised
mailbox · a malicious insider at one client · a compromised dependency · a lost device.

## Threats and controls

| # | Threat | Controls | Residual |
|---|---|---|---|
| T1 | **Cross-company data access** (the main risk with 20–100 clients in one system) | Company derived from the session, never the browser; definer functions filter by it; forced RLS as a second layer; composite foreign keys; other companies' records return the same `404` as missing ones; tab context assertion. Tested (integration and db isolation suites). | A defect in a definer function. Mitigated by invariants check, isolation tests per function family, and review of every migration. |
| T2 | **Someone signs up because their email matches a client domain** | Invitation only. `shouldCreateUser:false`. Domain is a filter on who may be invited. First authenticator needs a second person's confirmation. | Social engineering of an administrator. Two-person rule for elevated roles. |
| T3 | **Mailbox compromise** | Email code alone never grants access: authenticator required (`aal2`). No mailbox-only reset. Recovery needs a verified channel and a second person. Step-up for approvals and sensitive changes. | Attacker with mailbox *and* authenticator device. Session list and "sign out everywhere". |
| T4 | **Account enumeration and code guessing** | Generic responses, response-time floor, throttles by address, IP and session; codes never logged. Tested. | Distributed slow guessing; bounded by code lifetime and provider limits. |
| T5 | **Session theft / fixation / XSS** | Opaque `__Host-` cookie, HttpOnly, Secure, SameSite=Strict; only a digest stored; provider tokens sealed server-side; 15-minute idle and absolute limits; strict CSP with no inline code; no `dangerouslySetInnerHTML`, no browser storage (lint-enforced); no third-party scripts or fonts. | A browser or dependency zero-day. |
| T6 | **CSRF and cross-origin calls** | Exact Origin and `Sec-Fetch-Site`, HMAC token bound to the session, no state-changing GET, no CORS. Tested. | – |
| T7 | **Invitation link leakage** (previews, logs, referrers) | Token in the URL fragment (never sent to servers), accepted only by a signed-in POST, stored as a digest, single use, expiring; `Referrer-Policy: no-referrer`. A GET never consumes it. | Forwarded email used by the intended address's mailbox owner only. |
| T8 | **Self-approval or approval replay** | Requester cannot decide their own request; decision bound to the exact revision; step-up; idempotency keys; stale version → `409`. Tested. | Collusion between two authorised people (audited). |
| T9 | **Duplicate or lost helpdesk tickets** | Outbox with leases and fencing tokens; "unknown outcome" state for ticket creation; reconciliation before retry; "Pending approval · Do not action" marker for tickets raised on submission. Tested with the mock adapter. | Real PSA behaviour differs from the mock; needs a contract test with the real system before go-live. |
| T10 | **Overselling licences / invented counts** | `available = max(0, assignable − used − reserved)` under row locks; purchases add no seats until supply is verified; disabling an account never counts as a release; every figure shows its source and age. Tested. | A wrong figure typed in or imported; shown with source and disputed-count workflow. |
| T11 | **Malicious upload** | Attachments are **off** until a private scanner is configured. When on: PDF/PNG/JPEG by magic bytes, 3 MiB, five per request, quarantine, broker download with `nosniff` and attachment disposition. | Scanner evasion. Never sent to public scanning services. |
| T12 | **Insider at IC Technology** | Operators have no standing access to client request content; time-boxed support grants approved by a second operator; every read through a grant is audited; two-person control changes. | Two colluding operators. |
| T13 | **Audit tampering** | Append-only table, per-company hash chain, periodic seal, verification endpoint; application roles cannot update or delete. | A database owner could rewrite history; mitigated by exported sealed heads kept off-platform (operational step). |
| T14 | **Secrets exposure** | No secrets in the bundle (env prefix that is never set), `.env.example` names only, secret scan script, push protection, structured logs with redaction (tested), Vault references for integration credentials. | Human error in a hosting console. |
| T15 | **Supply chain** | Exact dependency versions, lockfile, `npm ci`, audit step in CI, small dependency set, CSP blocks exfiltration to other origins. | A compromised transitive package at build time. |
| T16 | **Denial of service / free-tier pause** | Throttles; no heavy unauthenticated routes; urgent offboarding always shows the phone procedure and never depends on the portal alone. | Platform outage. Paid plans required before production (see `OPERATIONS.md`). |
| T17 | **Unsafe employee form content** | Field names that look like credentials are refused; forms never ask for passwords or tokens; notes fields warn against credentials; server re-validates every answer against the published form version. | Free text can still contain anything a person types. |

## Out of scope for version one

Direct changes to Microsoft 365 or vendor systems; single sign-on with client identity
providers; mobile apps; public self-registration.
