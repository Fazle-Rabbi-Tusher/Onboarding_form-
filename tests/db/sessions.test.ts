// A01, A02, A03: the session store the gateway relies on, and the rule that nothing in api.*
// answers without a live, fully authenticated portal session.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  accessExpiry, activate, api, apiAnon, challenge, closePool, expectApiError, gateway, gatewayRow, gatewaySignIn,
  listFunctions, makeWorld, newHandle, newUser, one, promote, proof, providerFactor, providerSession,
  providerSessionSet, providerUser, selectContext, signIn, sql, sweep, tag,
  type Actor, type FnInfo, type SweepOutcome, type TestUser, type World,
} from '../helpers/db.ts';

let w: World;
let apiFns: FnInfo[];
// The two storage policy helpers answer false instead of raising; everything else must raise.
const POLICY_HELPERS = ['storage_can_read', 'storage_can_write'];

beforeAll(async () => {
  w = await makeWorld();
  apiFns = await listFunctions('api');
});
afterAll(closePool);

const BLOB = Buffer.from('synthetic-encrypted-provider-tokens');

/** Every api.* function must answer 401; the storage helpers must answer false. */
function expectAllUnauthenticated(outcomes: SweepOutcome[]): void {
  expect(outcomes.length).toBe(apiFns.length);
  expect(outcomes.length).toBeGreaterThan(100);
  const wrong = outcomes.filter((o) =>
    POLICY_HELPERS.includes(o.fn) ? o.status !== null || o.value !== false : o.status !== 401 || o.code !== 'unauthenticated');
  expect(wrong).toEqual([]);
}

async function sessionRow(handle: Buffer): Promise<{ stage: string; revoked_at: string | null; revoke_reason: string | null; otp_failures: number; otp_send_count: number }> {
  const rows = await sql<{ stage: string; revoked_at: string | null; revoke_reason: string | null; otp_failures: number; otp_send_count: number }>(
    'select stage, revoked_at::text, revoke_reason, otp_failures, otp_send_count from portal_private.sessions where handle_digest = $1', [handle]);
  const row = rows[0];
  if (!row) throw new Error('no session row for that handle');
  return row;
}

/** A person with a portal profile and a membership awaiting identity review, but no authenticator yet. */
async function pendingPerson(name: string): Promise<{ id: string; email: string }> {
  const person = await providerUser(name, w.domain);
  await sql('select portal_fixture.profile($1, $2, $3)', [person.id, person.email, name]);
  await sql("insert into portal.memberships (company_id, user_id, state, created_by) values ($1, $2, 'pending_review', $3)", [w.company, person.id, w.admin.id]);
  await sql("insert into portal.membership_roles (company_id, user_id, role, granted_by) values ($1, $2, 'requester', $3)", [w.company, person.id, w.admin.id]);
  return person;
}

describe('A01 email code challenge gives nothing away about the address', () => {
  it('answers a known, an unknown and a malformed address with the same shape', async () => {
    const known = await challenge(w.requester.email);
    const unknown = await challenge(`nobody.${tag()}@${w.domain}`);
    const malformed = await challenge('not an address');
    for (const c of [known, unknown, malformed]) {
      expect(Object.keys(c.begin).sort()).toEqual(['send', 'session_id']);
      expect(c.begin.session_id).toMatch(/^[0-9a-f-]{36}$/);
      const state = await gateway('challenge_state', [c.handle]);
      expect(Object.keys(state).sort()).toEqual(['email', 'locked', 'session_id']);
      expect(state.locked).toBe(false);
      expect((await sessionRow(c.handle)).stage).toBe('challenge');
    }
    // Only the gateway learns whether a code should really be requested from the provider.
    expect([known.begin.send, unknown.begin.send, malformed.begin.send]).toEqual([true, false, false]);
  });

  it('requests no code for a disabled profile or for a provider identity without a portal profile', async () => {
    const disabled = await newUser('Dana Disabled', w.domain, w.op1.id);
    await sql('update portal_private.profiles set disabled_at = now() where user_id = $1', [disabled.id]);
    expect((await challenge(disabled.email)).begin.send).toBe(false);
    const stranger = await providerUser('Sam Stranger', w.domain);
    expect((await challenge(stranger.email)).begin.send).toBe(false);
  });

  it('rejects a malformed handle digest', async () => {
    await expectApiError(gateway('challenge_begin', [randomBytes(16), w.requester.email, 'Chrome on Linux', randomBytes(32)]), 400, 'bad_request');
  });

  it('limits resends: none within 60 seconds, five in total, and a resend never clears failures', async () => {
    const c = await challenge(w.requester.email);
    const resend = () => gateway<{ session_id: string; send: boolean }>('challenge_begin', [c.handle, w.requester.email, 'Chrome on Linux', randomBytes(32)]);
    const age = () => sql("update portal_private.sessions set otp_sent_at = now() - interval '61 seconds' where handle_digest = $1", [c.handle]);
    const immediate = await resend();
    expect(immediate.session_id).toBe(c.begin.session_id);
    expect(immediate.send).toBe(false);
    await gateway('challenge_failed', [c.handle, randomUUID()]);
    await gateway('challenge_failed', [c.handle, randomUUID()]);
    const sends: boolean[] = [];
    for (let i = 0; i < 6; i += 1) {
      await age();
      sends.push((await resend()).send);
    }
    // One code was sent at the start; four more are allowed, then no more for this challenge.
    expect(sends).toEqual([true, true, true, true, false, false]);
    const row = await sessionRow(c.handle);
    expect(row.otp_send_count).toBe(5);
    expect(row.otp_failures).toBe(2);
    // The same browser handle cannot be re-pointed at a different address.
    await expectApiError(gateway('challenge_begin', [c.handle, w.approver.email, 'Chrome on Linux', randomBytes(32)]), 409, 'conflict');
  });

  it('locks the challenge after five wrong codes, even if the provider then accepts a code', async () => {
    const c = await challenge(w.requester.email);
    for (let i = 0; i < 4; i += 1) await gateway('challenge_failed', [c.handle, randomUUID()]);
    expect((await gateway('challenge_state', [c.handle])).locked).toBe(false);
    await gateway('challenge_failed', [c.handle, randomUUID()]);
    expect((await gateway('challenge_state', [c.handle])).locked).toBe(true);
    await expectApiError(promote(w.requester, c.handle), 401, 'unauthenticated');
    expect((await sessionRow(c.handle)).stage).toBe('challenge');
    const failures = await one<number>(
      "select count(*)::int from portal.audit_events where action = 'auth.email_code' and result = 'failed' and object_id = $1", [c.begin.session_id]);
    expect(failures).toBe(5);
  });

  it('refuses to promote an expired challenge', async () => {
    const c = await challenge(w.requester.email);
    await sql("update portal_private.sessions set absolute_expires_at = now() - interval '1 second' where handle_digest = $1", [c.handle]);
    await expectApiError(promote(w.requester, c.handle), 401, 'unauthenticated');
    expect(await gateway('challenge_state', [c.handle])).toBeNull();
  });

  it('keeps persistent throttle counters with a block period', async () => {
    const scope = 'test_scope';
    const keyHash = randomBytes(32);
    const hit = () => gateway<{ allowed: boolean; retry_after: number }>('throttle_hit', [scope, keyHash, 60, 3, 120]);
    expect([(await hit()).allowed, (await hit()).allowed, (await hit()).allowed]).toEqual([true, true, true]);
    expect(await hit()).toEqual({ allowed: false, retry_after: 120 });
    const again = await hit();
    expect(again.allowed).toBe(false);
    expect(again.retry_after).toBeGreaterThan(0);
    expect(again.retry_after).toBeLessThanOrEqual(120);
    expect((await gateway('throttle_peek', [scope, keyHash])).allowed).toBe(false);
    // Another key is unaffected, and an unseen key peeks as allowed.
    expect((await gateway('throttle_hit', [scope, randomBytes(32), 60, 3, 120])).allowed).toBe(true);
    expect(await gateway('throttle_peek', [scope, randomBytes(32)])).toEqual({ allowed: true, retry_after: 0 });
    await expectApiError(gateway('throttle_hit', [scope, randomBytes(8), 60, 3, 120]), 400, 'bad_request');
    await expectApiError(gateway('throttle_hit', [scope, randomBytes(32), 0, 3, 120]), 400, 'bad_request');
  });
});

describe('A01 the email code binds the challenge to the verified provider identity', () => {
  it('moves an approved person to the authenticator step and rotates the handle', async () => {
    const c = await challenge(w.requester.email);
    const pre = await promote(w.requester, c.handle);
    expect(pre.result.next).toBe('challenge');
    expect(await gatewayRow('session_load', [c.handle, false])).toBeNull();
    const loaded = await gatewayRow('session_load', [pre.handle, false]);
    expect(loaded.stage).toBe('email_verified');
    expect(loaded.next_step).toBe('challenge');
    expect(loaded.active_company_id).toBeNull();
    expect(loaded.approved_factor_id).toBe(w.requester.factorId);
  });

  it('ends the challenge when the provider session belongs to somebody else', async () => {
    const c = await challenge(w.requester.email);
    const foreign = await providerSession(w.approver.id, 'aal1', null);
    const result = await gateway('session_promote', [c.handle, newHandle(), w.requester.id, foreign, BLOB, 'v1', accessExpiry(), randomUUID()]);
    expect(result).toEqual({ next: 'no_access' });
    expect((await sessionRow(c.handle)).revoke_reason).toBe('provider_mismatch');
  });

  it('ends the challenge when the verified provider address differs from the challenged one', async () => {
    const c = await challenge(w.requester.email);
    const session = await providerSession(w.approver.id, 'aal1', null);
    const result = await gateway('session_promote', [c.handle, newHandle(), w.approver.id, session, BLOB, 'v1', accessExpiry(), randomUUID()]);
    expect(result).toEqual({ next: 'no_access' });
    expect((await sessionRow(c.handle)).revoked_at).not.toBeNull();
  });

  it('does not enrol an uninvited person just because their address is on a verified company domain', async () => {
    const stranger = await providerUser('Uma Uninvited', w.domain);
    const c = await challenge(stranger.email);
    expect(c.begin.send).toBe(false);
    // Even if the provider were to verify a code for that address, the portal grants nothing.
    const pre = await promote(stranger, c.handle);
    expect(pre.result).toEqual({ next: 'no_access' });
    expect((await sessionRow(c.handle)).revoke_reason).toBe('no_access');
    expect(await one<number>('select count(*)::int from portal.memberships where user_id = $1', [stranger.id])).toBe(0);
    expect(await one<number>('select count(*)::int from portal_private.profiles where user_id = $1', [stranger.id])).toBe(0);
    // A profile alone (no membership, no operator role, no invitation) is still no access.
    await sql('select portal_fixture.profile($1, $2, $3)', [stranger.id, stranger.email, 'Uma Uninvited']);
    const second = await challenge(stranger.email);
    expect((await promote(stranger, second.handle)).result).toEqual({ next: 'no_access' });
    expect(await one<number>('select count(*)::int from portal.memberships where user_id = $1', [stranger.id])).toBe(0);
  });
});

describe('A02 nothing in api.* answers before the authenticator and an approved binding', () => {
  it('401 for every function with a well-formed token that has no portal session', async () => {
    const ghost = { sub: randomUUID(), session_id: randomUUID(), aal: 'aal2', role: 'authenticated', email: 'ghost@nowhere.example' };
    expectAllUnauthenticated(await sweep('authenticated', ghost, apiFns));
    // A real person's id with a session id the portal never registered.
    const borrowed = { sub: w.requester.id, session_id: randomUUID(), aal: 'aal2', role: 'authenticated', email: w.requester.email };
    expectAllUnauthenticated(await sweep('authenticated', borrowed, apiFns));
  });

  it('401 for every function when only the email code has been passed', async () => {
    const c = await challenge(w.requester.email);
    const pre = await promote(w.requester, c.handle);
    const aal1 = { sub: w.requester.id, session_id: pre.providerSessionId, aal: 'aal1', role: 'authenticated', email: w.requester.email };
    expectAllUnauthenticated(await sweep('authenticated', aal1, apiFns, { p_ctx: { companyId: w.company, contextVersion: 1 } }));
    // Even if the token claimed the second factor, the portal session itself has not reached it.
    expectAllUnauthenticated(await sweep('authenticated', { ...aal1, aal: 'aal2' }, apiFns, { p_ctx: { companyId: w.company, contextVersion: 1 } }));
  });

  it('401 for every function when the token is aal1 although the portal session is active', async () => {
    const actor = await signIn(w.requester, w.company);
    expect((await api(actor, 'me')).userId).toBe(w.requester.id);
    expectAllUnauthenticated(await sweep('authenticated', { ...actor.claims, aal: 'aal1' }, apiFns, { p_ctx: actor.ctx }));
    // ...and when the session id is right but the subject is somebody else.
    expectAllUnauthenticated(await sweep('authenticated', { ...actor.claims, sub: w.approver.id }, apiFns, { p_ctx: actor.ctx }));
    // ...and when the token is not an end-user token at all.
    expectAllUnauthenticated(await sweep('authenticated', { ...actor.claims, role: 'service_role' }, apiFns, { p_ctx: actor.ctx }));
    expect((await api(actor, 'me')).userId).toBe(w.requester.id);
  });

  it('an enrolled but unreviewed authenticator cannot activate a session or read anything', async () => {
    const person = await pendingPerson('Nia Newstarter');
    const c = await challenge(person.email);
    expect(c.begin.send).toBe(true);
    const pre = await promote(person, c.handle);
    expect(pre.result.next).toBe('enrol');
    expect(await gateway('enrol_begin', [pre.handle])).toEqual({ allowed: true, stale_factor_id: null });

    // The factor must belong to this person and be verified at the provider.
    const foreignFactor = await providerFactor(w.approver.id, 'verified');
    expect(await gateway('enrol_set_pending', [pre.handle, foreignFactor])).toBe(false);
    const factor = await providerFactor(person.id, 'unverified');
    expect(await gateway('enrol_set_pending', [pre.handle, factor])).toBe(true);
    await expectApiError(gateway('binding_register', [pre.handle, BLOB, 'v1', accessExpiry(), randomUUID()]), 403, 'forbidden');
    await sql("update auth.mfa_factors set status = 'verified' where id = $1", [factor]);
    // Verified factor, but the provider session has not been raised to aal2 with it.
    await expectApiError(gateway('binding_register', [pre.handle, BLOB, 'v1', accessExpiry(), randomUUID()]), 403, 'forbidden');
    await providerSessionSet(pre.providerSessionId, 'aal2', factor);
    const registered = await gateway('binding_register', [pre.handle, BLOB, 'v1', accessExpiry(), randomUUID()]);
    expect(registered.next).toBe('pending_review');

    const binding = await sql<{ state: string; reviewed_by: string | null }>(
      'select state, reviewed_by from portal_private.factor_bindings where id = $1', [registered.binding_id]);
    expect(binding[0]).toEqual({ state: 'pending_review', reviewed_by: null });
    expect((await gatewayRow('session_load', [pre.handle, false])).next_step).toBe('pending_review');
    expect(await gateway('approved_factor', [pre.handle])).toBeNull();

    // The provider says aal2, yet the portal refuses to activate and every function is 401.
    await expectApiError(gateway('session_activate', [pre.handle, newHandle(), BLOB, 'v1', accessExpiry(), randomUUID()]), 403, 'forbidden');
    const claims = { sub: person.id, session_id: pre.providerSessionId, aal: 'aal2', role: 'authenticated', email: person.email };
    expectAllUnauthenticated(await sweep('authenticated', claims, apiFns, { p_ctx: { companyId: w.company, contextVersion: 1 } }));

    // Defence in depth: even an (impossible) active session row bound to the unreviewed factor resolves to nothing.
    const forged = randomUUID();
    await sql(
      `insert into portal_private.sessions
         (handle_digest, stage, email_norm, user_id, provider_user_id, provider_session_id, factor_id, security_epoch,
          active_company_id, context_kind, context_version, step_up_at, signed_in_at, idle_expires_at, absolute_expires_at)
       select $1, 'active', $2, $3, $3, $4, $5, us.security_epoch, $6, 'member', 1, now(), now(),
              now() + interval '15 minutes', now() + interval '8 hours'
         from portal_private.user_security us where us.user_id = $3`,
      [newHandle(), person.email, person.id, forged, factor, w.company]);
    expectAllUnauthenticated(await sweep('authenticated', { ...claims, session_id: forged }, apiFns, { p_ctx: { companyId: w.company, contextVersion: 1 } }));

    // The reviewers are told, once.
    const notices = await one<number>(
      "select count(*)::int from portal.outbox_events where company_id = $1 and dedupe_key = $2", [w.company, `identity_review:${registered.binding_id}`]);
    expect(notices).toBe(1);

    // After an independent review the same person can finish signing in.
    const admin = await signIn(w.admin, w.company);
    const listed = await api(admin, 'identity_reviews_list', { p_ctx: admin.ctx });
    expect(listed.reviews.map((r: { bindingId: string }) => r.bindingId)).toContain(registered.binding_id);
    const token = await proof(admin, 'identity.review', registered.binding_id, null, { decision: 'approve' });
    const decided = await api(admin, 'identity_review_decide', {
      p_ctx: admin.ctx, p_key: randomBytes(18).toString('base64url'),
      p_payload: { bindingId: registered.binding_id, decision: 'approve', channel: 'phone_on_file', reference: 'CALL-2231' }, p_proof: token,
    });
    expect(decided.state).toBe('approved');
    const active = await activate(pre, factor);
    expect(active.result.company_id).toBe(w.company);
    const me = await api({ claims }, 'me');
    expect(me.userId).toBe(person.id);
    expect(me.roles).toEqual(['requester']);
  });

  it('the anonymous role cannot execute any api function', async () => {
    const outcomes = await sweep('anon', { role: 'anon' }, apiFns);
    expect(outcomes.filter((o) => o.status !== 403 || o.code !== 'permission_denied')).toEqual([]);
    await expectApiError(apiAnon('me'), 403, 'permission_denied');
  });
});

describe('A01 A03 sign-in through the gateway functions', () => {
  it('opens the only company of a single-company member directly', async () => {
    const actor = await gatewaySignIn(w.requester);
    expect(actor.companyId).toBe(w.company);
    const me = await api(actor, 'me');
    expect(me.context).toMatchObject({ companyId: w.company, kind: 'member', version: 1, available: true });
    expect(me.roles).toEqual(['requester']);
    expect(me.isOperator).toBe(false);
    const loaded = await gatewayRow('session_load', [actor.handle, true]);
    expect(loaded.stage).toBe('active');
    expect(loaded.next_step).toBe('active');
  });

  it('opens no company for an operator until a context is chosen', async () => {
    const actor = await gatewaySignIn(w.op1);
    expect(actor.companyId).toBeNull();
    const me = await api(actor, 'me');
    expect(me.context).toBeNull();
    expect(me.isOperator).toBe(true);
    await expectApiError(api(actor, 'company_get', { p_ctx: { companyId: w.company, contextVersion: 1 } }), 409, 'no_context');
    const inControl = await selectContext(actor, w.company, 'control');
    expect(inControl.ctx.contextVersion).toBe(2);
    expect((await api(inControl, 'company_get', { p_ctx: inControl.ctx })).company.id).toBe(w.company);
    // The handle was rotated by the context switch; the old one is gone.
    expect(await gatewayRow('session_load', [actor.handle, false])).toBeNull();
  });

  it('refuses activation while the provider session is not aal2 for the approved factor', async () => {
    const c = await challenge(w.approver.email);
    const pre = await promote(w.approver, c.handle);
    const attempt = () => gateway('session_activate', [pre.handle, newHandle(), BLOB, 'v1', accessExpiry(), randomUUID()]);
    await expectApiError(attempt(), 403, 'forbidden');
    await providerSessionSet(pre.providerSessionId, 'aal2', randomUUID());
    await expectApiError(attempt(), 403, 'forbidden');
    await providerSessionSet(pre.providerSessionId, 'aal2', w.approver.factorId);
    await sql("update auth.sessions set not_after = now() - interval '1 minute' where id = $1", [pre.providerSessionId]);
    await expectApiError(attempt(), 403, 'forbidden');
    await sql('update auth.sessions set not_after = null where id = $1', [pre.providerSessionId]);
    // A wrong authenticator code is recorded by the gateway on its own connection.
    await gateway('totp_failed', [pre.handle, randomUUID()]);
    expect((await attempt()).session_id).toBe(pre.result.session_id);
    const audit = await sql<{ action: string; result: string }>(
      "select action, result from portal.audit_events where object_id = $1 and action in ('auth.totp', 'auth.sign_in') order by id", [pre.result.session_id]);
    expect(audit).toEqual([{ action: 'auth.totp', result: 'failed' }, { action: 'auth.sign_in', result: 'success' }]);
  });

  it('context selection: only companies the person may enter, indistinguishable otherwise', async () => {
    const other = await makeWorld();
    const actor = await gatewaySignIn(w.requester);
    await expectApiError(gateway('context_select', [actor.handle, newHandle(), other.company, 'member', randomUUID()]), 404, 'not_found');
    await expectApiError(gateway('context_select', [actor.handle, newHandle(), randomUUID(), 'member', randomUUID()]), 404, 'not_found');
    await expectApiError(gateway('context_select', [actor.handle, newHandle(), w.company, 'control', randomUUID()]), 404, 'not_found');
    await expectApiError(gateway('context_select', [actor.handle, newHandle(), w.company, 'support', randomUUID()]), 404, 'not_found');
    // The failed attempts changed nothing: same handle, same context, same version.
    const still = await api(actor, 'me');
    expect(still.context).toMatchObject({ companyId: w.company, version: 1 });
    const reselected = await selectContext(actor, w.company, 'member');
    expect(reselected.ctx.contextVersion).toBe(2);
    // The old tab's context version is now stale for every company-scoped call.
    await expectApiError(api(reselected, 'requests_list', { p_ctx: actor.ctx, p_filters: {} }), 409, 'stale_context');
    expect((await api(reselected, 'requests_list', { p_ctx: reselected.ctx, p_filters: {} })).requests).toEqual([]);
  });
});

describe('A03 a session stops working on the very next call', () => {
  let actor: Actor;
  const fresh = async (user: TestUser = w.requester) => {
    actor = await signIn(user, w.company);
    expect((await api(actor, 'me')).userId).toBe(user.id);
    return actor;
  };
  const expectDead = async (reason: string | null) => {
    await expectApiError(api(actor, 'me'), 401, 'unauthenticated');
    await expectApiError(api(actor, 'requests_list', { p_ctx: actor.ctx, p_filters: {} }), 401, 'unauthenticated');
    expect(await gatewayRow('session_load', [actor.handle, true])).toBeNull();
    if (reason) expect((await sessionRow(actor.handle)).revoke_reason).toBe(reason);
  };

  it('sign-out through the gateway', async () => {
    await fresh();
    const revoked = await gatewayRow('session_revoke', [actor.handle, 'sign_out', randomUUID()]);
    expect(revoked.session_id).toMatch(/^[0-9a-f-]{36}$/);
    await expectDead('sign_out');
    // Revoking again is a no-op.
    expect(await gatewayRow('session_revoke', [actor.handle, 'sign_out', randomUUID()])).toBeNull();
  });

  it('revoking one of my sessions from another one, and never somebody else\'s', async () => {
    const first = await fresh();
    const second = await signIn(w.requester, w.company);
    const stranger = await signIn(w.approver, w.company);
    const mine = await api(second, 'account_sessions');
    expect(mine.map((s: { current: boolean }) => s.current).filter(Boolean)).toHaveLength(1);
    const firstId = await one<string>('select id from portal_private.sessions where handle_digest = $1', [first.handle]);
    const strangerId = await one<string>('select id from portal_private.sessions where handle_digest = $1', [stranger.handle]);
    expect(mine.map((s: { id: string }) => s.id)).toContain(firstId);
    expect(mine.map((s: { id: string }) => s.id)).not.toContain(strangerId);
    await expectApiError(api(second, 'account_session_revoke', { p_session_id: strangerId }), 404, 'not_found');
    expect((await api(stranger, 'me')).userId).toBe(w.approver.id);
    expect(await api(second, 'account_session_revoke', { p_session_id: firstId })).toEqual({ revoked: true, current: false });
    await expectDead('user_revoked');
    expect((await api(second, 'me')).userId).toBe(w.requester.id);
    // Already revoked: indistinguishable from a session that never existed.
    await expectApiError(api(second, 'account_session_revoke', { p_session_id: firstId }), 404, 'not_found');
    // Revoking the session I am using ends it too, and is audited.
    const secondId = await one<string>('select id from portal_private.sessions where handle_digest = $1', [second.handle]);
    expect(await api(second, 'account_session_revoke', { p_session_id: secondId })).toEqual({ revoked: true, current: true });
    await expectApiError(api(second, 'me'), 401, 'unauthenticated');
    const audited = await one<number>(
      "select count(*)::int from portal.audit_events where action = 'auth.session_revoke' and company_id = $1 and object_id = any($2::uuid[])",
      [w.company, [firstId, secondId]]);
    expect(audited).toBe(2);
  });

  it('sign out everywhere', async () => {
    const first = await fresh(w.requester2);
    const second = await signIn(w.requester2, w.company);
    const other = await signIn(w.approver, w.company);
    expect(await api(second, 'account_revoke_all')).toEqual({ revoked: true });
    await expectDead('user_revoked_all');
    await expectApiError(api(second, 'me'), 401, 'unauthenticated');
    expect(first.user.id).toBe(w.requester2.id);
    // Nobody else is signed out.
    expect((await api(other, 'me')).userId).toBe(w.approver.id);
    const audited = await one<number>(
      "select count(*)::int from portal.audit_events where action = 'auth.session_revoke_all' and company_id = $1 and actor_id = $2",
      [w.company, w.requester2.id]);
    expect(audited).toBe(1);
    // A new sign-in works again under the new security epoch.
    expect((await api(await signIn(w.requester2, w.company), 'me')).userId).toBe(w.requester2.id);
  });

  it('a security epoch change', async () => {
    await fresh();
    await sql('update portal_private.user_security set security_epoch = security_epoch + 1 where user_id = $1', [w.requester.id]);
    await expectDead('security_change');
  });

  it('idle expiry', async () => {
    await fresh();
    await sql("update portal_private.sessions set idle_expires_at = now() - interval '1 second' where handle_digest = $1", [actor.handle]);
    await expectDead('idle_timeout');
  });

  it('absolute expiry, which activity cannot extend', async () => {
    await fresh();
    await sql("update portal_private.sessions set absolute_expires_at = now() + interval '5 minutes' where handle_digest = $1", [actor.handle]);
    const touched = await gatewayRow('session_load', [actor.handle, true]);
    expect(new Date(touched.idle_expires_at).getTime()).toBeLessThanOrEqual(new Date(touched.absolute_expires_at).getTime());
    await sql("update portal_private.sessions set absolute_expires_at = now() - interval '1 second' where handle_digest = $1", [actor.handle]);
    await expectDead(null);
    expect(['idle_timeout', 'absolute_timeout']).toContain((await sessionRow(actor.handle)).revoke_reason);
  });

  it('a disabled profile', async () => {
    const person = await newUser('Dee Departing', w.domain, w.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [w.company, person.id, ['requester'], w.op1.id, w.op2.id]);
    await fresh(person);
    await sql('update portal_private.profiles set disabled_at = now() where user_id = $1', [person.id]);
    await expectDead('profile_disabled');
    expect((await challenge(person.email)).begin.send).toBe(false);
  });

  it('a frozen account', async () => {
    const person = await newUser('Fay Frozen', w.domain, w.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [w.company, person.id, ['requester'], w.op1.id, w.op2.id]);
    await fresh(person);
    await sql("update portal_private.user_security set frozen_at = now(), frozen_reason = 'recovery' where user_id = $1", [person.id]);
    await expectDead('access_frozen');
    // A frozen person cannot get past the email code either.
    const c = await challenge(person.email);
    const pre = await promote(person, c.handle);
    expect(pre.result.next).toBe('frozen');
    await providerSessionSet(pre.providerSessionId, 'aal2', person.factorId);
    await expectApiError(gateway('session_activate', [pre.handle, newHandle(), BLOB, 'v1', accessExpiry(), randomUUID()]), 403, 'forbidden');
  });

  it('a revoked authenticator binding', async () => {
    const person = await newUser('Rae Rebound', w.domain, w.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [w.company, person.id, ['requester'], w.op1.id, w.op2.id]);
    await fresh(person);
    await sql("update portal_private.factor_bindings set state = 'revoked', revoked_at = now(), revoked_reason = 'test' where user_id = $1", [person.id]);
    await expectDead('binding_invalid');
  });
});

describe('A03 token refresh lease, step-up and proofs', () => {
  it('grants one refresh lease at a time and ignores a stale fence', async () => {
    const actor = await gatewaySignIn(w.approver);
    const first = await gateway('session_refresh_begin', [actor.handle, 10]);
    expect(first.granted).toBe(true);
    const second = await gateway('session_refresh_begin', [actor.handle, 10]);
    expect(second).toEqual({ granted: false, fence: null });
    expect(await gateway('session_refresh_commit', [actor.handle, Number(first.fence) + 1, actor.sid, BLOB, 'v2', accessExpiry()])).toBe(false);
    expect(await gateway('session_refresh_commit', [actor.handle, first.fence, actor.sid, BLOB, 'v2', accessExpiry()])).toBe(true);
    expect((await gatewayRow('session_load', [actor.handle, false])).token_key_version).toBe('v2');
    expect((await gateway('session_refresh_begin', [actor.handle, 10])).granted).toBe(true);
  });

  it('ends the portal session when a refresh finds the provider session downgraded', async () => {
    const actor = await gatewaySignIn(w.approver);
    const lease = await gateway('session_refresh_begin', [actor.handle, 10]);
    await providerSessionSet(actor.sid, 'aal1', null);
    expect(await gateway('session_refresh_commit', [actor.handle, lease.fence, actor.sid, BLOB, 'v2', accessExpiry()])).toBe(false);
    expect((await sessionRow(actor.handle)).revoke_reason).toBe('provider_mismatch');
    await expectApiError(api(actor, 'me'), 401, 'unauthenticated');
  });

  it('a refresh abort can end the session when the provider session is gone', async () => {
    const actor = await gatewaySignIn(w.approver);
    const lease = await gateway('session_refresh_begin', [actor.handle, 10]);
    await gateway('session_refresh_abort', [actor.handle, lease.fence, true]);
    expect((await sessionRow(actor.handle)).revoke_reason).toBe('provider_session_ended');
    await expectApiError(api(actor, 'me'), 401, 'unauthenticated');
  });

  it('step-up rotates the handle and needs the provider session at aal2 for the bound factor', async () => {
    const actor = await gatewaySignIn(w.approver);
    await sql("update portal_private.sessions set step_up_at = now() - interval '6 minutes' where handle_digest = $1", [actor.handle]);
    await expectApiError(gateway('proof_issue', [actor.handle, randomBytes(32), 'request.decide', randomUUID(), 1, {}]), 403, 'step_up_required');
    await providerSessionSet(actor.sid, 'aal1', null);
    expect(await gateway('session_step_up', [actor.handle, newHandle(), BLOB, 'v1', accessExpiry(), randomUUID()])).toBe(false);
    await providerSessionSet(actor.sid, 'aal2', w.approver.factorId);
    const rotated = newHandle();
    expect(await gateway('session_step_up', [actor.handle, rotated, BLOB, 'v1', accessExpiry(), randomUUID()])).toBe(true);
    expect(await gatewayRow('session_load', [actor.handle, false])).toBeNull();
    const issued = await gateway('proof_issue', [rotated, randomBytes(32), 'request.decide', randomUUID(), 1, {}]);
    expect(new Date(issued.expires_at).getTime()).toBeGreaterThan(Date.now());
    expect(new Date(issued.expires_at).getTime()).toBeLessThanOrEqual(Date.now() + 121_000);
  });

  it('no proof is issued to a pre-authentication, revoked or unknown session', async () => {
    const c = await challenge(w.approver.email);
    const pre = await promote(w.approver, c.handle);
    const issue = (handle: Buffer) => gateway('proof_issue', [handle, randomBytes(32), 'request.decide', randomUUID(), 1, {}]);
    await expectApiError(issue(pre.handle), 403, 'step_up_required');
    await expectApiError(issue(newHandle()), 403, 'step_up_required');
    const actor = await gatewaySignIn(w.approver);
    await gatewayRow('session_revoke', [actor.handle, 'sign_out', randomUUID()]);
    await expectApiError(issue(actor.handle), 403, 'step_up_required');
  });
});
