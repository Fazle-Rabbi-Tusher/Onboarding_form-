// A01 (invitations) and A09 (two-person control): who may let somebody in, who may raise
// somebody's rights, and why nobody can do either alone or for themselves.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  accessExpiry, activate, api, challenge, closePool, expectApiError, gateway, key, makeWorld, newHandle, newUser, one, pool,
  promote, proof, providerFactor, providerSessionSet, providerUser, rawAs, signIn, sql, tag,
  type Actor, type TestUser, type World,
} from '../helpers/db.ts';
import { formFor, localInDays } from '../helpers/db.ts';
import { outbox, sendInvitation } from '../helpers/flows.ts';

let w: World;
let admin: Actor;
let requester: Actor;
let op1: Actor;
let op2: Actor;
let op3User: TestUser;

const BLOB = Buffer.from('synthetic-encrypted-provider-tokens');

beforeAll(async () => {
  w = await makeWorld();
  admin = await signIn(w.admin, w.company);
  requester = await signIn(w.requester, w.company);
  op1 = await signIn(w.op1, w.company, 'control');
  op2 = await signIn(w.op2, w.company, 'control');
  // A third operator who is also a member of the client (an IC technician with a control role).
  op3User = await newUser('Otis Operator', `ict-${w.tag}.example`, w.op1.id);
  await sql('select portal_fixture.operator($1)', [op3User.id]);
  await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [w.company, op3User.id, ['technician'], w.op1.id, w.op2.id]);
});
afterAll(closePool);

const invite = (actor: Actor, email: string, roles: unknown, name = 'New Person', extra: Record<string, unknown> = {}) =>
  api(actor, 'invitation_create', { p_ctx: actor.ctx, p_key: key(), p_payload: { email, displayName: name, roles, ...extra } });
const ready = (actor: Actor, invitationId: string) => api(actor, 'invitation_ready', { p_ctx: actor.ctx, p_payload: { invitationId } });
const review = async (actor: Actor, invitationId: string, decision: string, proofDecision = decision) => {
  const token = await proof(actor, 'invitation.review', invitationId, null, { decision: proofDecision });
  return api(actor, 'invitation_review', { p_ctx: actor.ctx, p_key: key(), p_payload: { invitationId, decision }, p_proof: token });
};
const accept = (handle: Buffer, digest: Buffer, next: Buffer = newHandle()) => gateway('invitation_accept', [handle, next, digest, randomUUID()]);
const invitationState = (id: string) => one<string>('select state from portal.invitations where id = $1', [id]);
const freshEmail = (name: string) => `${name}.${tag()}@${w.domain}`;

/** Invite, register the provider identity, queue and send: returns everything a redemption needs. */
async function sentInvitation(name: string, inviter: Actor = admin): Promise<{ id: string; email: string; person: { id: string; email: string }; digest: Buffer }> {
  const email = freshEmail(name);
  const created = await invite(inviter, email, ['requester'], name);
  const person = await providerUser(name, w.domain, email);
  await ready(inviter, created.id);
  const { digest } = await sendInvitation(w.company, created.id);
  return { id: created.id, email, person, digest };
}

async function preauth(person: { id: string; email: string }) {
  const c = await challenge(person.email);
  return promote(person, c.handle);
}

describe('A01 invitation for an exact address: issue, send, redeem once', () => {
  it('a company administrator invites a requester on the company domain; the token works exactly once', async () => {
    const email = freshEmail('nia.newstarter');
    const created = await invite(admin, email, ['requester'], 'Nia Newstarter');
    expect(created).toMatchObject({ email, roles: ['requester'], state: 'pending_identity', needsReview: false, domainException: false });

    // Nothing is queued until the provider identity for that exact address exists.
    await expectApiError(ready(admin, created.id), 409, 'conflict', 'identity_not_ready');
    expect((await challenge(email)).begin.send).toBe(false);
    const person = await providerUser('Nia Newstarter', w.domain, email);
    const queued = await ready(admin, created.id);
    expect(queued.state).toBe('pending');
    expect(new Date(queued.expiresAt).getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    expect((await ready(admin, created.id)).state).toBe('pending');
    const emails = (await outbox(w.company, 'invitation.send')).filter((e) => e.dedupe_key === `invitation.send:${created.id}`);
    expect(emails).toHaveLength(1);

    // Queued but not yet sent: there is no token, and the address still has no access.
    const early = await preauth(person);
    expect(early.result).toEqual({ next: 'no_access' });

    const { digest } = await sendInvitation(w.company, created.id);
    expect(await invitationState(created.id)).toBe('sent');
    const stored = await sql<{ token_digest: Buffer }>('select token_digest from portal.invitations where id = $1', [created.id]);
    expect(Buffer.compare(stored[0]!.token_digest, digest)).toBe(0);

    const pre = await preauth(person);
    expect(pre.result.next).toBe('invite_required');
    expect(await accept(pre.handle, randomBytes(32))).toEqual({ accepted: false, next: 'invite_required' });
    const rotated = newHandle();
    expect(await accept(pre.handle, digest, rotated)).toEqual({ accepted: true, next: 'enrol', rotated: true });
    expect(await invitationState(created.id)).toBe('accepted');

    // Membership exists but stays pending until the first authenticator is independently confirmed.
    const membership = await sql<{ state: string; created_by: string }>(
      'select state, created_by from portal.memberships where company_id = $1 and user_id = $2', [w.company, person.id]);
    expect(membership).toEqual([{ state: 'pending_review', created_by: w.admin.id }]);
    const listed = (await api(admin, 'members_list', { p_ctx: admin.ctx })).members.find((m: { userId: string }) => m.userId === person.id);
    expect(listed).toMatchObject({ state: 'pending_review', roles: ['requester'], binding: 'none' });

    // Second use of the same token, from the same person: the same refusal as any wrong token.
    const reuse = await accept(rotated, digest);
    const wrong = await accept(rotated, randomBytes(32));
    expect(reuse).toEqual({ accepted: false, next: 'enrol' });
    expect(wrong).toEqual(reuse);
    expect(await one<number>('select count(*)::int from portal.memberships where user_id = $1', [person.id])).toBe(1);
  });

  it('a token is bound to the invited address: nobody else can redeem it', async () => {
    const target = await sentInvitation('bo.bound');
    const other = await sentInvitation('cy.curious');
    const stranger = await preauth(other.person);
    expect(await accept(stranger.handle, target.digest)).toEqual({ accepted: false, next: 'invite_required' });
    // An existing, fully signed-in member cannot take it either.
    expect(await accept(requester.handle, target.digest)).toEqual({ accepted: false, next: 'challenge' });
    expect(await invitationState(target.id)).toBe('sent');
    expect(await one<number>('select count(*)::int from portal.memberships where company_id = $1 and user_id = $2', [w.company, w.requester.id])).toBe(1);
    // The rightful person still can.
    const rightful = await preauth(target.person);
    expect((await accept(rightful.handle, target.digest)).accepted).toBe(true);
  });

  it('revoked, reissued, expired and unknown tokens all get the same generic refusal', async () => {
    const email = freshEmail('gen.eric');
    const person = await providerUser('Gen Eric', w.domain, email);
    // 1: sent, then revoked.
    const first = await invite(admin, email, ['requester'], 'Gen Eric');
    await ready(admin, first.id);
    const revokedToken = (await sendInvitation(w.company, first.id)).digest;
    expect(await api(admin, 'invitation_revoke', { p_ctx: admin.ctx, p_payload: { invitationId: first.id } })).toEqual({ revoked: true });
    expect(await invitationState(first.id)).toBe('revoked');
    await expectApiError(api(admin, 'invitation_revoke', { p_ctx: admin.ctx, p_payload: { invitationId: first.id } }), 409, 'conflict', 'state_changed');
    // 2: sent, then reissued (the earlier token stops working).
    const second = await invite(admin, email, ['requester'], 'Gen Eric');
    await ready(admin, second.id);
    const supersededToken = (await sendInvitation(w.company, second.id)).digest;
    const third = await api(admin, 'invitation_reissue', { p_ctx: admin.ctx, p_key: key(), p_payload: { invitationId: second.id } });
    expect(third.state).toBe('pending_identity');
    expect(third.id).not.toBe(second.id);
    expect(await invitationState(second.id)).toBe('superseded');
    await ready(admin, third.id);
    const liveToken = (await sendInvitation(w.company, third.id)).digest;

    const pre = await preauth(person);
    const refusals = [
      await accept(pre.handle, randomBytes(32)),
      await accept(pre.handle, revokedToken),
      await accept(pre.handle, supersededToken),
    ];
    for (const r of refusals) expect(r).toEqual({ accepted: false, next: 'invite_required' });

    // 3: expired. Even the right token is refused, exactly like an unknown one.
    await sql("update portal.invitations set expires_at = now() - interval '1 minute' where id = $1", [third.id]);
    const expired = await accept(pre.handle, liveToken);
    expect(expired).toEqual(await accept(pre.handle, randomBytes(32)));
    expect(expired.accepted).toBe(false);
    expect(Object.keys(expired).sort()).toEqual(['accepted', 'next']);
    expect(await one<number>('select count(*)::int from portal.memberships where user_id = $1', [person.id])).toBe(0);

    // Every refusal was recorded, without saying which invitation was tried.
    const denials = await sql<{ object_id: string | null }>(
      "select object_id from portal.audit_events where action = 'invitation.accept' and result = 'denied' and actor_id = $1", [person.id]);
    expect(denials.length).toBe(5);
    expect(denials.every((d) => d.object_id === null)).toBe(true);

    // Within its lifetime the live token works.
    await sql("update portal.invitations set expires_at = now() + interval '1 hour' where id = $1", [third.id]);
    expect((await accept(pre.handle, liveToken)).accepted).toBe(true);
  });

  it('a revoked invitation that was never sent cancels its queued email', async () => {
    const email = freshEmail('una.unsent');
    await providerUser('Una Unsent', w.domain, email);
    const created = await invite(admin, email, ['requester'], 'Una Unsent');
    await ready(admin, created.id);
    await api(admin, 'invitation_revoke', { p_ctx: admin.ctx, p_payload: { invitationId: created.id } });
    const emails = (await outbox(w.company, 'invitation.send')).filter((e) => e.dedupe_key === `invitation.send:${created.id}`);
    expect(emails.map((e) => e.state)).toEqual(['cancelled']);
  });

  it('the inviter\'s authority is checked again at redemption', async () => {
    const second = await newUser('Ada Admin', w.domain, w.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [w.company, second.id, ['company_admin'], w.op1.id, w.op2.id]);
    const secondAdmin = await signIn(second, w.company);
    const inv = await sentInvitation('ivy.invited', secondAdmin);
    // The inviting administrator loses the role before the invitation is used.
    await api(op1, 'member_role_revoke', { p_ctx: op1.ctx, p_key: key(), p_payload: { userId: second.id, role: 'company_admin' } });
    const pre = await preauth(inv.person);
    expect(await accept(pre.handle, inv.digest)).toEqual({ accepted: false, next: 'invite_required' });
    expect(await one<number>('select count(*)::int from portal.memberships where user_id = $1', [inv.person.id])).toBe(0);
  });
});

describe('A01 A09 what an inviter may and may not propose', () => {
  it('a company administrator can invite ordinary requesters on a verified company domain only', async () => {
    const email = freshEmail('pat.privileged');
    await expectApiError(invite(admin, email, ['approver']), 403, 'forbidden');
    await expectApiError(invite(admin, email, ['requester', 'company_admin']), 403, 'forbidden');
    await expectApiError(invite(admin, `someone.${tag()}@elsewhere-${w.tag}.example`, ['requester']), 422, 'validation', 'email_domain');
    await expectApiError(invite(admin, w.admin.email, ['requester']), 403, 'forbidden');
    await expectApiError(invite(admin, email, ['owner']), 422, 'validation', 'roles');
    await expectApiError(invite(admin, email, 'requester'), 422, 'validation', 'roles');
    await expectApiError(invite(admin, 'not-an-address', ['requester']), 422, 'validation', 'email');
    await expectApiError(invite(requester, email, ['requester']), 403, 'forbidden');
    expect(await one<number>('select count(*)::int from portal.invitations where company_id = $1 and email_norm = $2', [w.company, email])).toBe(0);
  });

  it('values smuggled into the payload do not raise the invitation', async () => {
    const email = freshEmail('sly.smuggler');
    const created = await invite(admin, email, ['requester'], 'Sly Smuggler', {
      state: 'sent', invitedBy: w.op1.id, inviterContext: 'control', grantReviewedBy: w.op2.id, domainException: true, role: 'company_admin',
    });
    expect(created.state).toBe('pending_identity');
    const row = await sql<{ state: string; invited_by: string; inviter_context: string; grant_reviewed_by: string | null; roles: string[]; token_digest: Buffer | null }>(
      'select state, invited_by, inviter_context, grant_reviewed_by, roles, token_digest from portal.invitations where id = $1', [created.id]);
    expect(row[0]).toEqual({ state: 'pending_identity', invited_by: w.admin.id, inviter_context: 'member', grant_reviewed_by: null, roles: ['requester'], token_digest: null });
  });

  it('needs a fresh authenticator check', async () => {
    const stale = await signIn(w.admin, w.company);
    await sql("update portal_private.sessions set step_up_at = now() - interval '6 minutes' where handle_digest = $1", [stale.handle]);
    await expectApiError(invite(stale, freshEmail('late.comer'), ['requester']), 403, 'step_up_required');
  });

  it('a privileged role is only a proposal until a different operator approves it', async () => {
    const email = freshEmail('pru.privileged');
    const proposal = await invite(op1, email, ['approver'], 'Pru Privileged');
    expect(proposal).toMatchObject({ state: 'pending_review', needsReview: true, roles: ['approver'] });
    await expectApiError(invite(op1, email, ['approver'], 'Pru Privileged'), 409, 'conflict', 'invitation_open');
    await expectApiError(ready(op1, proposal.id), 409, 'conflict', 'state_changed');
    // The proposer cannot approve their own proposal; a company administrator has no say.
    await expectApiError(review(op1, proposal.id, 'approve'), 403, 'forbidden', 'independent_review_required');
    await expectApiError(review(admin, proposal.id, 'approve'), 403, 'forbidden');
    // A proof issued for a different decision does not carry over.
    await expectApiError(review(op2, proposal.id, 'approve', 'reject'), 403, 'step_up_required');
    expect(await invitationState(proposal.id)).toBe('pending_review');
    const approved = await review(op2, proposal.id, 'approve');
    expect(approved.state).toBe('pending_identity');
    await expectApiError(review(op2, proposal.id, 'approve'), 409, 'conflict', 'state_changed');
    const row = await sql<{ invited_by: string; grant_reviewed_by: string }>('select invited_by, grant_reviewed_by from portal.invitations where id = $1', [proposal.id]);
    expect(row[0]).toEqual({ invited_by: w.op1.id, grant_reviewed_by: w.op2.id });
  });

  it('an address outside the verified domains is an exception that needs review, and the invitee cannot review it', async () => {
    const outside = await invite(op1, w.op2.email, ['requester'], 'Oscar Operator');
    expect(outside).toMatchObject({ state: 'pending_review', domainException: true });
    await expectApiError(review(op2, outside.id, 'approve'), 403, 'forbidden', 'independent_review_required');
    const op3 = await signIn(op3User, w.company, 'control');
    expect((await review(op3, outside.id, 'reject')).state).toBe('rejected');
    await expectApiError(ready(op1, outside.id), 409, 'conflict', 'state_changed');
  });
});

describe('A09 membership removal and the last administrator', () => {
  it('a company administrator can disable a requester, whose access ends at once', async () => {
    const temp = await newUser('Tess Temporary', w.domain, w.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [w.company, temp.id, ['requester'], w.op1.id, w.op2.id]);
    const session = await signIn(temp, w.company);
    expect((await api(session, 'me')).roles).toEqual(['requester']);
    const payload = { userId: temp.id };
    const idem = key();
    const result = await api(admin, 'member_disable', { p_ctx: admin.ctx, p_key: idem, p_payload: payload });
    expect(result).toEqual({ userId: temp.id, state: 'disabled' });
    expect(await api(admin, 'member_disable', { p_ctx: admin.ctx, p_key: idem, p_payload: payload })).toEqual({ ...result, replayed: true });
    await expectApiError(api(session, 'me'), 401, 'unauthenticated');
    // Signing in again does not bring the company back.
    const again = await signIn(temp, w.company);
    await expectApiError(api(again, 'requests_list', { p_ctx: again.ctx, p_filters: {} }), 403, 'context_unavailable');
    expect((await api(again, 'contexts')).member).toEqual([]);
    await expectApiError(gateway('context_select', [again.handle, newHandle(), w.company, 'member', randomUUID()]), 404, 'not_found');
  });

  it('a company administrator cannot disable privileged members or themselves, nor revoke roles', async () => {
    const disable = (userId: string) => api(admin, 'member_disable', { p_ctx: admin.ctx, p_key: key(), p_payload: { userId } });
    await expectApiError(disable(w.approver.id), 403, 'forbidden');
    await expectApiError(disable(w.tech.id), 403, 'forbidden');
    await expectApiError(disable(w.admin.id), 403, 'forbidden');
    await expectApiError(disable(randomUUID()), 404, 'not_found');
    await expectApiError(api(admin, 'member_role_revoke', { p_ctx: admin.ctx, p_key: key(), p_payload: { userId: w.approver.id, role: 'approver' } }), 403, 'forbidden');
    await expectApiError(api(requester, 'member_disable', { p_ctx: requester.ctx, p_key: key(), p_payload: { userId: w.requester2.id } }), 403, 'forbidden');
    expect(await one<string>('select state from portal.memberships where company_id = $1 and user_id = $2', [w.company, w.approver.id])).toBe('active');
  });

  it('the last active administrator can be neither disabled nor stripped of the role', async () => {
    const admins = await one<number>(
      `select count(*)::int from portal.memberships m join portal.membership_roles r on r.company_id = m.company_id and r.user_id = m.user_id
        where m.company_id = $1 and m.state = 'active' and r.role = 'company_admin'`, [w.company]);
    expect(admins).toBe(1);
    await expectApiError(api(op1, 'member_disable', { p_ctx: op1.ctx, p_key: key(), p_payload: { userId: w.admin.id } }), 409, 'last_admin');
    await expectApiError(api(op1, 'member_role_revoke', { p_ctx: op1.ctx, p_key: key(), p_payload: { userId: w.admin.id, role: 'company_admin' } }), 409, 'last_admin');
    expect((await api(admin, 'me')).roles).toEqual(['company_admin']);

    // With a second administrator in place, one of them can go; the remaining one is protected again.
    const spare = await newUser('Sol Spare', w.domain, w.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [w.company, spare.id, ['company_admin'], w.op1.id, w.op2.id]);
    const spareSession = await signIn(spare, w.company);
    const removed = await api(op1, 'member_role_revoke', { p_ctx: op1.ctx, p_key: key(), p_payload: { userId: spare.id, role: 'company_admin' } });
    expect(removed).toMatchObject({ userId: spare.id, role: 'company_admin', revoked: true });
    // A role change ends that person's sessions.
    await expectApiError(api(spareSession, 'me'), 401, 'unauthenticated');
    await expectApiError(api(op1, 'member_disable', { p_ctx: op1.ctx, p_key: key(), p_payload: { userId: w.admin.id } }), 409, 'last_admin');
    expect((await api(admin, 'me')).roles).toEqual(['company_admin']);
  });
});

describe('A09 role and authority grants take two different people', () => {
  const propose = (actor: Actor, payload: Record<string, unknown>) =>
    api(actor, 'control_change_propose', { p_ctx: actor.ctx, p_key: key(), p_payload: payload });
  const decide = async (actor: Actor, changeId: string, decision: string, proofDecision = decision) => {
    const token = await proof(actor, 'control_change.review', changeId, null, { decision: proofDecision });
    return api(actor, 'control_change_review', { p_ctx: actor.ctx, p_key: key(), p_payload: { changeId, decision }, p_proof: token });
  };

  it('nobody proposes or reviews a grant for themselves, and the proposer cannot review', async () => {
    const op3 = await signIn(op3User, w.company, 'control');
    await expectApiError(propose(op3, { kind: 'role_grant', userId: op3User.id, roles: ['approver'] }), 403, 'forbidden', 'self_grant');

    const change = await propose(op1, {
      kind: 'role_grant', userId: op3User.id, roles: ['approver'], reference: 'CHG-1042',
      // None of these are honoured: the server decides state, proposer and reviewer.
      state: 'approved', proposedBy: w.op2.id, reviewedBy: w.op2.id,
    });
    expect(change).toMatchObject({ kind: 'role_grant', state: 'proposed', subjectUserId: op3User.id, payload: { roles: ['approver'] }, proposedByMe: true });
    const stored = await sql<{ state: string; proposed_by: string; reviewed_by: string | null; payload: unknown }>(
      'select state, proposed_by, reviewed_by, payload from portal.control_changes where id = $1', [change.id]);
    expect(stored[0]).toEqual({ state: 'proposed', proposed_by: w.op1.id, reviewed_by: null, payload: { roles: ['approver'] } });

    await expectApiError(decide(op1, change.id, 'approve'), 403, 'forbidden', 'independent_review_required');
    await expectApiError(decide(op3, change.id, 'approve'), 403, 'forbidden', 'independent_review_required');
    await expectApiError(decide(op2, change.id, 'approve', 'reject'), 403, 'step_up_required');
    expect(await one<number>("select count(*)::int from portal.membership_roles where company_id = $1 and user_id = $2 and role = 'approver'", [w.company, op3User.id])).toBe(0);

    const approved = await decide(op2, change.id, 'approve');
    expect(approved.state).toBe('approved');
    const role = await sql<{ granted_by: string; reviewed_by: string }>(
      "select granted_by, reviewed_by from portal.membership_roles where company_id = $1 and user_id = $2 and role = 'approver'", [w.company, op3User.id]);
    expect(role).toEqual([{ granted_by: w.op1.id, reviewed_by: w.op2.id }]);
    // The subject's sessions end; a decided change cannot be decided again.
    await expectApiError(api(op3, 'me'), 401, 'unauthenticated');
    await expectApiError(decide(op2, change.id, 'approve'), 409, 'conflict', 'state_changed');
    await expectApiError(decide(op2, randomUUID(), 'approve'), 404, 'not_found');
  });

  it('an authority is granted the same way, and only a known authority to a current member', async () => {
    await expectApiError(propose(op1, { kind: 'authority_grant', userId: w.requester2.id, authority: 'approve.everything' }), 422, 'validation', 'authority');
    await expectApiError(propose(op1, { kind: 'authority_grant', userId: randomUUID(), authority: 'export.bulk' }), 404, 'not_found');
    await expectApiError(propose(op1, { kind: 'role_grant', userId: w.requester2.id, roles: ['owner'] }), 422, 'validation', 'roles');
    await expectApiError(propose(op1, { kind: 'make_me_admin', userId: w.requester2.id }), 422, 'validation', 'kind');
    const change = await propose(op1, { kind: 'authority_grant', userId: w.approver2.id, authority: 'export.bulk' });
    const listed = await api(op2, 'control_changes_list', { p_ctx: op2.ctx });
    expect(listed.changes.map((c: { id: string }) => c.id)).toContain(change.id);
    expect((await decide(op2, change.id, 'reject')).state).toBe('rejected');
    expect(await one<number>("select count(*)::int from portal.membership_authorities where company_id = $1 and user_id = $2 and authority = 'export.bulk'", [w.company, w.approver2.id])).toBe(0);
    const second = await propose(op2, { kind: 'authority_grant', userId: w.approver2.id, authority: 'export.bulk' });
    await decide(op1, second.id, 'approve');
    const authority = await sql<{ granted_by: string; reviewed_by: string }>(
      "select granted_by, reviewed_by from portal.membership_authorities where company_id = $1 and user_id = $2 and authority = 'export.bulk'", [w.company, w.approver2.id]);
    expect(authority).toEqual([{ granted_by: w.op2.id, reviewed_by: w.op1.id }]);
  });

  it('company members cannot use the control-change path at all', async () => {
    await expectApiError(propose(admin, { kind: 'role_grant', userId: w.requester.id, roles: ['approver'] }), 403, 'forbidden');
    await expectApiError(api(admin, 'control_changes_list', { p_ctx: admin.ctx }), 403, 'forbidden');
    await expectApiError(propose(requester, { kind: 'authority_grant', userId: w.requester.id, authority: 'approve.purchase' }), 403, 'forbidden');
  });

  it('the tables themselves refuse a self-grant or an unreviewed privileged role', async () => {
    const violates = async (text: string, params: unknown[]) => {
      await expect(sql(text, params)).rejects.toMatchObject({ code: '23514' });
    };
    await violates("insert into portal.membership_roles (company_id, user_id, role, granted_by) values ($1, $2, 'approver', $3)", [w.company, w.requester.id, w.op1.id]);
    await violates("insert into portal.membership_roles (company_id, user_id, role, granted_by, reviewed_by) values ($1, $2, 'approver', $2, $3)", [w.company, w.requester.id, w.op1.id]);
    await violates("insert into portal.membership_roles (company_id, user_id, role, granted_by, reviewed_by) values ($1, $2, 'approver', $3, $3)", [w.company, w.requester.id, w.op1.id]);
    await violates("insert into portal.membership_authorities (company_id, user_id, authority, granted_by, reviewed_by) values ($1, $2, 'approve.purchase', $2, $3)", [w.company, w.requester.id, w.op1.id]);
    await violates(
      "update portal_private.factor_bindings set reviewed_by = user_id, review_channel = 'in_person' where user_id = $1 and state = 'approved'", [w.requester.id]);
    await violates(
      "insert into portal.control_changes (company_id, kind, subject_user_id, payload, proposed_by) values ($1, 'role_grant', $2, '{}', $2)", [w.company, w.op1.id]);
  });
});

describe('A09 role injection through tokens, context or payloads is ignored', () => {
  it('claims and context fields that assert a role change nothing', async () => {
    const forged: Actor = {
      ...requester,
      claims: {
        ...requester.claims,
        app_metadata: { role: 'company_admin', roles: ['company_admin', 'approver'], company_id: w.company },
        user_metadata: { role: 'company_admin', is_operator: true },
        portal_role: 'company_admin', roles: ['company_admin'], permissions: ['member.read', 'audit.read'], is_operator: true,
      },
    };
    const me = await api(forged, 'me');
    expect(me.roles).toEqual(['requester']);
    expect(me.isOperator).toBe(false);
    expect(me.permissions).not.toContain('member.read');
    const inflated = { ...requester.ctx, role: 'company_admin', roles: ['company_admin'], kind: 'control', permissions: ['member.read', 'audit.read'], userId: w.admin.id };
    await expectApiError(api(forged, 'members_list', { p_ctx: inflated }), 403, 'forbidden');
    await expectApiError(api(forged, 'audit_list', { p_ctx: inflated, p_filters: {} }), 403, 'forbidden');
    await expectApiError(api(forged, 'admin_operators'), 403, 'forbidden');
    await expectApiError(api(forged, 'admin_companies', { p_search: null, p_limit: 10, p_offset: 0 }), 403, 'forbidden');
  });

  it('a request payload cannot name its creator, state or approver', async () => {
    const form = await formFor(w.company, 'onboard');
    const base = { kind: 'onboard', formId: form.id, formVersion: form.version, effectiveLocal: localInDays(7), answers: { firstName: 'Ira', lastName: 'Injected', jobTitle: 'Drafter' } };
    for (const extra of [{ createdBy: w.admin.id }, { state: 'approved' }, { approvedBy: w.approver.id }, { role: 'approver' }, { companyId: w.company }]) {
      await expectApiError(api(requester, 'request_submit', { p_ctx: requester.ctx, p_key: key(), p_payload: { ...base, ...extra } }), 422, 'validation');
    }
    expect(await one<number>("select count(*)::int from portal.requests where company_id = $1 and created_by = $2", [w.company, w.requester.id])).toBe(0);
  });
});

describe('A09 reviewed recovery of a lost authenticator', () => {
  it('freezes access first and needs an independent reviewer to restore it', async () => {
    const person = await newUser('Rory Recover', w.domain, w.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [w.company, person.id, ['requester'], w.op1.id, w.op2.id]);
    const before = await signIn(person, w.company);
    expect((await api(before, 'me')).userId).toBe(person.id);

    // A company administrator has no recovery authority.
    const adminProof = await proof(admin, 'recovery.open', person.id, null, { userId: person.id });
    await expectApiError(api(admin, 'recovery_open', { p_ctx: admin.ctx, p_key: key(), p_payload: { userId: person.id }, p_proof: adminProof }), 403, 'forbidden');

    const token = await proof(op1, 'recovery.open', person.id, null, { userId: person.id });
    const opened = await api(op1, 'recovery_open', { p_ctx: op1.ctx, p_key: key(), p_payload: { userId: person.id }, p_proof: token });
    expect(opened).toMatchObject({ state: 'open', factorIdToRemove: person.factorId });
    await expectApiError(api(before, 'me'), 401, 'unauthenticated');
    expect((await api(op1, 'members_list', { p_ctx: op1.ctx })).members.find((m: { userId: string }) => m.userId === person.id)).toMatchObject({ frozen: true, binding: 'none' });

    // Frozen and not yet verified: the email code leads nowhere.
    const early = await preauth(person);
    expect(early.result.next).toBe('frozen');
    expect(await gateway('enrol_begin', [early.handle])).toEqual({ allowed: false });

    await expectApiError(api(op1, 'recovery_verify', { p_ctx: op1.ctx, p_key: key(), p_payload: { caseId: opened.caseId, channel: 'email' } }), 422, 'validation', 'channel');
    const verified = await api(op1, 'recovery_verify', { p_ctx: op1.ctx, p_key: key(), p_payload: { caseId: opened.caseId, channel: 'phone_on_file' } });
    expect(verified.state).toBe('verified');

    // Now, and only now, the person may enrol a replacement authenticator. It starts unreviewed.
    const pre = await preauth(person);
    expect(pre.result.next).toBe('enrol');
    const factor = await providerFactor(person.id, 'verified');
    expect(await gateway('enrol_set_pending', [pre.handle, factor])).toBe(true);
    await providerSessionSet(pre.providerSessionId, 'aal2', factor);
    const registered = await gateway('binding_register', [pre.handle, BLOB, 'v1', accessExpiry(), randomUUID()]);
    expect(registered.next).toBe('pending_review');
    await expectApiError(gateway('session_activate', [pre.handle, newHandle(), BLOB, 'v1', accessExpiry(), randomUUID()]), 403, 'forbidden');

    // The operator who opened and verified the case cannot also approve the new binding.
    const decide = async (actor: Actor) => {
      const reviewProof = await proof(actor, 'identity.review', registered.binding_id, null, { decision: 'approve' });
      return api(actor, 'identity_review_decide', {
        p_ctx: actor.ctx, p_key: key(), p_payload: { bindingId: registered.binding_id, decision: 'approve', channel: 'video_verified' }, p_proof: reviewProof,
      });
    };
    await expectApiError(decide(op1), 403, 'forbidden', 'independent_review_required');
    // A company administrator may confirm a first binding of a requester, but never a recovery.
    await expectApiError(decide(admin), 403, 'forbidden');
    expect((await decide(op2)).state).toBe('approved');

    const state = await sql<{ frozen: boolean; case_state: string; channel: string }>(
      `select us.frozen_at is not null as frozen, rc.state as case_state, fb.review_channel as channel
         from portal_private.user_security us
         join portal_private.recovery_cases rc on rc.user_id = us.user_id
         join portal_private.factor_bindings fb on fb.user_id = us.user_id and fb.state = 'approved'
        where us.user_id = $1`, [person.id]);
    expect(state).toEqual([{ frozen: false, case_state: 'completed', channel: 'recovery_review' }]);

    // The old authenticator is dead, the new one signs in.
    const active = await activate(pre, factor);
    expect(active.result.company_id).toBe(w.company);
    const claims = { sub: person.id, session_id: pre.providerSessionId, aal: 'aal2', role: 'authenticated', email: person.email };
    expect((await api({ claims }, 'me')).userId).toBe(person.id);
    const old = await preauth(person);
    await providerSessionSet(old.providerSessionId, 'aal2', person.factorId);
    await expectApiError(gateway('session_activate', [old.handle, newHandle(), BLOB, 'v1', accessExpiry(), randomUUID()]), 403, 'forbidden');
  });
});

describe('A09 operators: proposals, review and the closed bootstrap', () => {
  const proposeOperator = (actor: Actor, email: string, permissions: unknown, name = 'Nell Newoperator') =>
    api(actor, 'admin_operator_propose', { p_payload: { email, displayName: name, permissions } });
  const reviewOperator = async (actor: Actor, proposalId: string, decision: string) => {
    const token = await proof(actor, 'operator.review', proposalId, null, { decision });
    return api(actor, 'admin_operator_review', { p_payload: { proposalId, decision }, p_proof: token });
  };

  it('a new operator needs a proposer, a different reviewer and an independently confirmed authenticator', async () => {
    const email = `nell.newoperator.${tag()}@ict-${w.tag}.example`;
    const wanted = ['control.company.read', 'control.jobs.manage'];
    await expectApiError(proposeOperator(op1, w.op1.email, wanted), 403, 'forbidden', 'self_grant');
    await expectApiError(proposeOperator(op1, email, ['control.everything']), 422, 'validation', 'permissions');
    await expectApiError(proposeOperator(admin, email, wanted), 403, 'forbidden');
    const proposal = await proposeOperator(op1, email, wanted);
    expect(proposal).toMatchObject({ state: 'pending_identity', email });
    await expectApiError(proposeOperator(op2, email, wanted), 409, 'conflict', 'proposal_open');
    await expectApiError(api(op1, 'admin_operator_ready', { p_payload: { proposalId: proposal.id } }), 409, 'conflict', 'identity_not_ready');
    // Not reviewable before the identity exists.
    await expectApiError(reviewOperator(op2, proposal.id, 'approve'), 409, 'conflict', 'state_changed');
    const person = await providerUser('Nell Newoperator', `ict-${w.tag}.example`, email);
    expect((await api(op1, 'admin_operator_ready', { p_payload: { proposalId: proposal.id } })).state).toBe('pending_review');

    await expectApiError(reviewOperator(op1, proposal.id, 'approve'), 403, 'forbidden', 'independent_review_required');
    expect(await one<number>('select count(*)::int from portal_private.operators where user_id = $1', [person.id])).toBe(0);
    expect(await reviewOperator(op2, proposal.id, 'approve')).toEqual({ id: proposal.id, decision: 'approve' });
    const granted = await sql<{ permission: string; granted_by: string; reviewed_by: string }>(
      'select permission, granted_by, reviewed_by from portal_private.operator_permissions where user_id = $1 order by permission', [person.id]);
    expect(granted).toEqual(wanted.map((permission) => ({ permission, granted_by: w.op1.id, reviewed_by: w.op2.id })));

    // Being an operator is not enough to sign in: the first authenticator waits for another operator.
    const pre = await preauth(person);
    expect(pre.result.next).toBe('enrol');
    const factor = await providerFactor(person.id, 'verified');
    await gateway('enrol_set_pending', [pre.handle, factor]);
    await providerSessionSet(pre.providerSessionId, 'aal2', factor);
    const registered = await gateway('binding_register', [pre.handle, BLOB, 'v1', accessExpiry(), randomUUID()]);
    await expectApiError(gateway('session_activate', [pre.handle, newHandle(), BLOB, 'v1', accessExpiry(), randomUUID()]), 403, 'forbidden');
    const pending = await api(op1, 'admin_identity_reviews');
    expect(pending.reviews.map((r: { bindingId: string }) => r.bindingId)).toContain(registered.binding_id);
    const reviewProof = await proof(op1, 'identity.review', registered.binding_id, null, { decision: 'approve' });
    const decided = await api(op1, 'admin_identity_review_decide', {
      p_payload: { bindingId: registered.binding_id, decision: 'approve', channel: 'in_person' }, p_proof: reviewProof,
    });
    expect(decided.state).toBe('approved');

    const active = await activate(pre, factor);
    expect(active.result.company_id).toBeNull();
    const claims = { sub: person.id, session_id: pre.providerSessionId, aal: 'aal2', role: 'authenticated', email };
    const me = await api({ claims }, 'me');
    expect(me.isOperator).toBe(true);
    expect(me.controlPermissions).toEqual(wanted);
    // Exactly the reviewed permissions: no operator administration, no audit.
    await expectApiError(api({ claims }, 'admin_operators'), 403, 'forbidden');
    await expectApiError(api({ claims }, 'admin_audit', { p_filters: {} }), 403, 'forbidden');
    expect((await api({ claims }, 'admin_companies', { p_search: `Test Client ${w.tag}`, p_limit: 5, p_offset: 0 })).total).toBe(1);

    // Disabling is protective and takes one authorised operator - but never oneself.
    const selfProof = await proof(op1, 'operator.disable', w.op1.id, null, { userId: w.op1.id });
    await expectApiError(api(op1, 'admin_operator_disable', { p_payload: { userId: w.op1.id }, p_proof: selfProof }), 403, 'forbidden');
    const disableProof = await proof(op1, 'operator.disable', person.id, null, { userId: person.id });
    expect(await api(op1, 'admin_operator_disable', { p_payload: { userId: person.id }, p_proof: disableProof })).toEqual({ userId: person.id, state: 'disabled' });
    await expectApiError(api({ claims }, 'me'), 401, 'unauthenticated');
  });

  it('changing an existing operator\'s permissions is also two-person, and the operator cannot review their own change', async () => {
    const change = await proposeOperator(op1, op3User.email, ['control.company.read'], 'Otis Operator');
    expect(change.state).toBe('pending_review');
    const op3 = await signIn(op3User, null);
    await expectApiError(reviewOperator(op3, change.id, 'approve'), 403, 'forbidden', 'independent_review_required');
    await reviewOperator(op2, change.id, 'approve');
    await expectApiError(api(op3, 'me'), 401, 'unauthenticated');
    const reduced = await signIn(op3User, null);
    expect((await api(reduced, 'me')).controlPermissions).toEqual(['control.company.read']);
    await expectApiError(api(reduced, 'admin_operators'), 403, 'forbidden');
    await expectApiError(proposeOperator(reduced, `x.${tag()}@ict-${w.tag}.example`, ['control.company.read']), 403, 'forbidden');
  });

  it('bootstrap is closed while two operators can review each other, and is never reachable by an application role', async () => {
    expect(await one<boolean>('select portal_private.bootstrap_open()')).toBe(false);
    const candidate = await providerUser('Bea Bootstrap', `ict-${w.tag}.example`);
    await expect(sql('select portal_private.bootstrap_operator($1, $2)', [candidate.email, 'Bea Bootstrap'])).rejects.toThrow(/bootstrap is closed/);
    await expect(sql('select portal_private.bootstrap_approve_binding($1)', [w.op1.email])).rejects.toThrow(/bootstrap is closed/);
    expect(await one<number>('select count(*)::int from portal_private.operators where user_id = $1', [candidate.id])).toBe(0);
    for (const role of ['anon', 'authenticated', 'service_role', 'portal_gateway', 'portal_worker']) {
      await expectApiError(rawAs(role, op1.claims, 'select portal_private.bootstrap_operator($1, $2)', [candidate.email, 'Bea Bootstrap']), 403, 'permission_denied');
      await expectApiError(rawAs(role, op1.claims, 'select portal_private.bootstrap_approve_binding($1)', [candidate.email]), 403, 'permission_denied');
      await expectApiError(rawAs(role, op1.claims, 'select portal_private.bootstrap_open()'), 403, 'permission_denied');
    }
  });

  it('bootstrap admits exactly two operators and then closes (simulated in a transaction that is rolled back)', async () => {
    const first = await providerUser('Fern First', `ict-${w.tag}.example`);
    const second = await providerUser('Sage Second', `ict-${w.tag}.example`);
    const third = await providerUser('Theo Third', `ict-${w.tag}.example`);
    const client = await pool().connect();
    try {
      await client.query('begin');
      const scalar = async (text: string, params: unknown[] = []) => (await client.query({ text, values: params, rowMode: 'array' })).rows[0]?.[0];
      const refused = async (text: string, params: unknown[], pattern: RegExp) => {
        await client.query('savepoint attempt');
        await expect(client.query(text, params)).rejects.toThrow(pattern);
        await client.query('rollback to savepoint attempt');
      };
      // An installation with no usable operators: only visible inside this transaction.
      await client.query("update portal_private.operators set state = 'disabled'");
      expect(await scalar('select portal_private.bootstrap_open()')).toBe(true);
      await refused('select portal_private.bootstrap_operator($1, $2)', [`ghost.${tag()}@ict-${w.tag}.example`, 'Ghost'], /create and confirm the identity provider user/);
      expect(await scalar('select portal_private.bootstrap_operator($1, $2)', [first.email, 'Fern First'])).toMatch(/operator registered/);
      await refused('select portal_private.bootstrap_approve_binding($1)', [first.email], /no authenticator waiting/);
      const pendingBinding = "insert into portal_private.factor_bindings (user_id, factor_id, state) values ($1, gen_random_uuid(), 'pending_review')";
      await client.query(pendingBinding, [first.id]);
      expect(await scalar('select portal_private.bootstrap_approve_binding($1)', [first.email])).toMatch(/authenticator confirmed/);
      // One operator cannot review anybody: still open for exactly one more.
      expect(await scalar('select portal_private.bootstrap_open()')).toBe(true);
      await scalar('select portal_private.bootstrap_operator($1, $2)', [second.email, 'Sage Second']);
      await client.query(pendingBinding, [second.id]);
      await scalar('select portal_private.bootstrap_approve_binding($1)', [second.email]);
      expect(await scalar('select portal_private.bootstrap_open()')).toBe(false);
      await refused('select portal_private.bootstrap_operator($1, $2)', [third.email, 'Theo Third'], /bootstrap is closed/);
      const logged = await scalar('select count(*)::int from portal_private.bootstrap_log where user_id = any($1::uuid[])', [[first.id, second.id]]);
      expect(logged).toBe(4);
    } finally {
      await client.query('rollback').catch(() => undefined);
      client.release();
    }
    expect(await one<number>('select count(*)::int from portal_private.operators where user_id = any($1::uuid[])', [[first.id, second.id, third.id]])).toBe(0);
    expect(await one<boolean>('select portal_private.bootstrap_open()')).toBe(false);
  });
});
