# OWASP ASVS 4.0.3 Level 2 mapping

A self-assessment of design intent against ASVS chapters. It is **not** a certification
and has not been independently verified. "Evidence" names where to look.

| Chapter | Position | Evidence |
|---|---|---|
| V1 Architecture | Documented boundaries, threat model, single enforcement point per layer | `ARCHITECTURE.md`, `THREAT-MODEL.md` |
| V2 Authentication | Email OTP + TOTP, no passwords, invitation only, generic responses, throttling, reviewed first factor, controlled recovery | `netlify/gateway/routes/auth.ts`, `tests/integration/auth.test.ts` |
| V3 Session management | Opaque server-side sessions, `__Host-` cookie, idle and absolute timeouts, revocation, session list | `netlify/gateway/session.ts`, `tests/db/sessions.test.ts` |
| V4 Access control | Deny by default; permissions derived server-side; forced RLS; indistinguishable 404; step-up for sensitive actions | migrations, `tests/db/isolation.test.ts`, `tests/integration/workflow.test.ts` |
| V5 Validation and encoding | Strict zod schemas (unknown keys refused), server-side form validation, React escaping, no HTML injection sinks, CSV formula neutralising | `netlify/gateway/routes/*`, `shared/forms.ts`, `shared/csv.ts` |
| V6 Cryptography | AES-256-GCM with versioned keys, HMAC-SHA-256, SHA-256 digests for handles and tokens, platform TLS | `netlify/gateway/crypto.ts` |
| V7 Errors and logging | Generic errors with correlation IDs; structured logs with redaction; tamper-evident audit | `netlify/gateway/http.ts`, worker `logger.ts`, audit migrations |
| V8 Data protection | `no-store` on API, no browser storage, retention settings, legal holds, purge jobs | `shared/security-headers.ts`, retention migrations |
| V9 Communications | HTTPS only, HSTS preload, no mixed content, same-origin API | `netlify.toml` |
| V10 Malicious code | Pinned dependencies, lockfile, secret scan, lint bans on dangerous sinks | `package.json`, `eslint.config.js`, CI |
| V11 Business logic | State machine in SQL, idempotency, revision-bound approvals, stock under locks, no self-approval | workflow migrations and tests |
| V12 Files | Off until scanner; type by magic bytes, size and count limits, quarantine, broker | `routes/requests.ts`, files migration |
| V13 API | Same-origin JSON only, CSRF, content-type checks, no state-changing GET, OpenAPI description | `docs/openapi.json` |
| V14 Configuration | Security headers tested against config, fail-closed configuration loader, local-only guards on reset | `tests/unit/security-headers.test.ts`, `netlify/gateway/config.ts` |

Known gaps against L2 before production: independent penetration test; dependency
provenance attestation; formal key-rotation runbook rehearsal; accessibility audit by a
person (automated axe checks only cover part of WCAG 2.2 AA).
