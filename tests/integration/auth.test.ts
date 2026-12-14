// Sign-in and session behaviour through the real gateway and the real local identity service.
// Covers A01, A02, A03 and the request-forgery parts of A10.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeStore } from '../../netlify/gateway/store.ts';
import { API_SECURITY_HEADERS } from '../../shared/security-headers.ts';
import { nextTotp } from '../../scripts/lib/totp.ts';
import { awaitSendWindow, latestCode, mailFor } from '../../scripts/lib/mail.ts';
import { closePool, sql, tag } from '../helpers/db.ts';
import { PortalClient, makeRealWorld, newcomer, type RealWorld } from '../helpers/portal.ts';

let w: RealWorld;

beforeAll(async () => {
  w = await makeRealWorld();
});
afterAll(async () => {
  await closeStore();
  await closePool();
});

describe('A01 unknown and uninvited addresses look exactly like known ones', () => {
  it('answers a code request identically and sends nothing to an unknown address', async () => {
    const known = await PortalClient.create();
    const unknown = await PortalClient.create();
    const uninvited = await PortalClient.create();
    const strangerAddress = `nobody.${tag()}@unknown-${tag()}.example`;
    const sameDomainAddress = `uninvited.${tag()}@${w.domain}`;
    const since = await awaitSendWindow(w.requester.email);

    const a = await known.post('/auth/code', { email: w.requester.email });
    const b = await unknown.post('/auth/code', { email: strangerAddress });
    const c = await uninvited.post('/auth/code', { email: sameDomainAddress });

    for (const reply of [a, b, c]) {
      expect(reply.status).toBe(200);
      expect(Object.keys(reply.body).sort()).toEqual(['csrf', 'next']);
      expect(reply.body.next).toBe('code');
      expect(typeof reply.body.csrf).toBe('string');
    }
    expect(known.cookie).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(unknown.cookie).toMatch(/^[A-Za-z0-9_-]{43}$/);

    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect((await mailFor(known.status.mailUrl, w.requester.email, since)).length).toBe(1);
    expect((await mailFor(known.status.mailUrl, strangerAddress, since)).length).toBe(0);
    // A matching company domain is not an invitation: no account, no code.
    expect((await mailFor(known.status.mailUrl, sameDomainAddress, since)).length).toBe(0);
    const created = await sql('select 1 from auth.users where email = any($1)', [[strangerAddress, sameDomainAddress]]);
    expect(created.length).toBe(0);

    // A wrong code gets the same generic answer either way.
    const wrongKnown = await known.post('/auth/verify', { code: '000000' });
    const wrongUnknown = await unknown.post('/auth/verify', { code: '000000' });
    expect(wrongKnown.status).toBe(401);
    expect(wrongUnknown.status).toBe(401);
    expect(wrongKnown.body.error).toEqual(wrongUnknown.body.error);
  });

  it('locks a challenge after repeated wrong codes', async () => {
    const client = await PortalClient.create();
    await awaitSendWindow(w.approver.email);
    await client.post('/auth/code', { email: w.approver.email });
    for (let i = 0; i < 5; i += 1) {
      expect((await client.post('/auth/verify', { code: '111111' })).status).toBe(401);
    }
    const locked = await sql<{ n: number }>(
      "select otp_failures as n from portal_private.sessions where email_norm = $1 order by created_at desc limit 1", [w.approver.email]);
    expect(locked[0]?.n).toBeGreaterThanOrEqual(5);
    // Once locked, even the correct code is refused for this challenge.
    const code = await latestCode(client.status.mailUrl, w.approver.email, Date.now() - 20_000);
    expect((await client.post('/auth/verify', { code })).status).toBe(401);
    expect((await client.get('/me')).status).toBe(401);
  });
});

describe('A01 sign-in attempts are throttled persistently', () => {
  it('limits code requests from one address and says when to retry', async () => {
    const client = await PortalClient.create();
    let limited: Awaited<ReturnType<PortalClient['post']>> | null = null;
    for (let i = 0; i < 40 && !limited; i += 1) {
      const fresh = await PortalClient.create();
      fresh.clientIp = client.clientIp;
      const reply = await fresh.post('/auth/code', { email: `burst.${tag()}@nowhere-${tag()}.example` });
      if (reply.status === 429) limited = reply;
      else expect(reply.status).toBe(200);
    }
    expect(limited).not.toBeNull();
    expect(limited?.body.error.code).toBe('throttled');
    expect(Number(limited?.headers.get('retry-after'))).toBeGreaterThan(0);
    // The limit is stored in the database, so a new gateway instance sees it too.
    const other = await PortalClient.create();
    other.clientIp = client.clientIp;
    expect((await other.post('/auth/code', { email: `again.${tag()}@nowhere.example` })).status).toBe(429);
  });
});

describe('A02 nothing is visible before both factors and an approved authenticator', () => {
  const protectedGets = ['/me', '/contexts', '/dashboard', '/forms', '/requests', '/stock', '/company', '/audit'];

  it('email code alone opens nothing', async () => {
    const client = await PortalClient.create();
    expect(await client.emailStep(w.requester.email)).toBe('challenge');
    for (const path of protectedGets) {
      const reply = await client.get(path);
      expect(reply.status, path).toBe(401);
      expect(JSON.stringify(reply.body)).not.toContain('Real Client');
    }
  });

  it('an enrolled but unapproved authenticator opens nothing', async () => {
    const pending = await newcomer('Pat Pending', w.domain);
    await sql('select portal_fixture.member($1, $2, $3, $4, $5, $6)', [w.company, pending.id, ['requester'], null, w.op1.id, w.op2.id]);
    const client = await PortalClient.create();
    const next = await client.emailStep(pending.email);
    expect(next).toBe('enrol');
    const enrol = await client.post('/auth/factor/enrol');
    expect(enrol.status).toBe(200);
    expect(typeof enrol.body.secret).toBe('string');
    const verified = await client.post('/auth/factor/verify', { code: await nextTotp(enrol.body.secret) });
    expect(verified.status).toBe(200);
    expect(verified.body.next).toBe('pending_review');
    for (const path of protectedGets) expect((await client.get(path)).status, path).toBe(401);
    // Signing in again still stops at the review gate.
    const again = await PortalClient.create();
    expect(await again.emailStep(pending.email)).toBe('pending_review');
    expect((await again.get('/me')).status).toBe(401);
  });

  it('a genuine provider token with no portal session is refused by the data API', async () => {
    // Signed-in at the identity provider directly, with both factors, bypassing the portal.
    const status = (await PortalClient.create()).status;
    const post = async (path: string, token: string | null, body: unknown) => {
      const response = await fetch(`${status.apiUrl}/auth/v1${path}`, {
        method: 'POST',
        headers: { apikey: status.publishableKey, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      });
      return (await response.json()) as Record<string, any>;
    };
    const since = await awaitSendWindow(w.admin.email);
    await post('/otp', null, { email: w.admin.email, create_user: false });
    const code = await latestCode(status.mailUrl, w.admin.email, since);
    const first = await post('/verify', null, { type: 'email', email: w.admin.email, token: code });
    const challenge = await post(`/factors/${w.admin.factorId}/challenge`, first.access_token, {});
    const second = await post(`/factors/${w.admin.factorId}/verify`, first.access_token, { challenge_id: challenge.id, code: await nextTotp(w.admin.secret) });
    expect(typeof second.access_token).toBe('string');

    for (const fn of ['me', 'contexts']) {
      const response = await fetch(`${status.apiUrl}/rest/v1/rpc/${fn}`, {
        method: 'POST',
        headers: { apikey: status.publishableKey, Authorization: `Bearer ${second.access_token}`, 'Content-Type': 'application/json', 'Content-Profile': 'api' },
        body: '{}',
      });
      expect(response.status, fn).toBe(401);
    }
    // Tables are not reachable through the data API at all.
    const direct = await fetch(`${status.apiUrl}/rest/v1/requests?select=*`, {
      headers: { apikey: status.publishableKey, Authorization: `Bearer ${second.access_token}`, 'Accept-Profile': 'portal' },
    });
    expect([400, 401, 403, 404, 406]).toContain(direct.status);
  });
});

describe('A03 only the live session works', () => {
  it('signs in, then logout, idle expiry and a security change each stop the old session', async () => {
    const client = await PortalClient.create();
    await client.signIn(w.requester);
    const me = await client.get('/me');
    expect(me.status).toBe(200);
    expect(me.body.email).toBe(w.requester.email);
    expect(me.body.company.id).toBe(w.company);
    expect(me.body.roles).toEqual(['requester']);

    // Logout: the old cookie is dead even though the provider token has not expired.
    const oldCookie = client.cookie;
    expect((await client.post('/auth/logout')).status).toBe(200);
    expect(client.cookie).toBeNull();
    expect((await client.get('/me', { cookie: oldCookie })).status).toBe(401);

    // Idle expiry.
    const idle = await PortalClient.create();
    await idle.signIn(w.requester);
    await sql("update portal_private.sessions set idle_expires_at = now() - interval '1 second' where user_id = $1 and revoked_at is null", [w.requester.id]);
    expect((await idle.get('/me')).status).toBe(401);

    // A security change (for example a reviewed recovery) invalidates every earlier session.
    const before = await PortalClient.create();
    await before.signIn(w.approver);
    expect((await before.get('/me')).status).toBe(200);
    await sql('update portal_private.user_security set security_epoch = security_epoch + 1 where user_id = $1', [w.approver.id]);
    expect((await before.get('/me')).status).toBe(401);
    expect((await before.get('/requests')).status).toBe(401);
  });

  it('rotates the session handle at each privilege change', async () => {
    const client = await PortalClient.create();
    const since = await awaitSendWindow(w.auditor.email);
    await client.post('/auth/code', { email: w.auditor.email });
    const first = client.cookie;
    const code = await latestCode(client.status.mailUrl, w.auditor.email, since);
    await client.post('/auth/verify', { code });
    const second = client.cookie;
    await client.post('/auth/factor/verify', { code: await nextTotp(w.auditor.secret) });
    const third = client.cookie;
    expect(new Set([first, second, third]).size).toBe(3);
    // Earlier handles no longer identify any session.
    expect((await client.get('/session', { cookie: first })).body.next).toBe('none');
    expect((await client.get('/session', { cookie: second })).body.next).toBe('none');
    expect((await client.get('/me')).status).toBe(200);
  });
});

describe('A10 forged and malformed requests are refused before any work is done', () => {
  let client: PortalClient;
  beforeAll(async () => {
    client = await PortalClient.create();
    await client.signIn(w.admin);
  });

  it('refuses another origin, a missing origin and a cross-site fetch', async () => {
    expect((await client.post('/account/sessions/revoke-all', {}, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await client.post('/account/sessions/revoke-all', {}, { origin: null })).status).toBe(403);
    expect((await client.get('/me', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
    expect((await client.get('/me')).status).toBe(200);
  });

  it('refuses a missing or wrong CSRF token', async () => {
    expect((await client.post('/account/sessions/revoke-all', {}, { csrf: null })).status).toBe(403);
    expect((await client.post('/account/sessions/revoke-all', {}, { csrf: 'x'.repeat(43) })).status).toBe(403);
    expect((await client.get('/me')).status).toBe(200);
  });

  it('refuses wrong content types, oversized bodies, unknown fields and stray query strings', async () => {
    const form = await client.post('/context/select', {}, { raw: { type: 'application/x-www-form-urlencoded', bytes: new TextEncoder().encode('companyId=x') } });
    expect(form.status).toBe(415);
    const big = await client.post('/company', {}, { raw: { type: 'application/json', bytes: new Uint8Array(300 * 1024).fill(0x20) } });
    expect(big.status).toBe(413);
    const unknownField = await client.post('/context/select', { companyId: w.company, kind: 'member', role: 'company_admin', actorId: w.op1.id });
    expect(unknownField.status).toBe(422);
    expect(unknownField.body.error.fields[0].code).toBe('unknown_field');
    expect((await client.get('/me?redirect=https://evil.example')).status).toBe(400);
    expect((await client.get('/requests/not-a-uuid')).status).toBe(404);
    expect((await client.call('POST', '/me')).status).toBe(405);
    // Nothing above echoed the hostile input back.
    expect(JSON.stringify(unknownField.body)).not.toContain(w.op1.id);
  });

  it('sends the security headers on every API response, including errors', async () => {
    const ok = await client.get('/me');
    const denied = await client.get('/requests/00000000-0000-4000-8000-000000000000');
    for (const reply of [ok, denied]) {
      for (const [name, value] of Object.entries(API_SECURITY_HEADERS)) expect(reply.headers.get(name), name).toBe(value);
      expect(reply.headers.get('x-correlation-id')).toMatch(/^[0-9a-f-]{36}$/);
      expect(reply.headers.get('access-control-allow-origin')).toBeNull();
    }
    expect(denied.status).toBe(404);
    expect(denied.body.error.code).toBe('not_found');
  });

  it('refuses a request from a tab whose company context is stale', async () => {
    const stale = await client.get('/dashboard', { headers: { 'X-Portal-Context': String((client.contextVersion ?? 1) + 5) } });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('stale_context');
    expect((await client.get('/dashboard')).status).toBe(200);
  });
});
