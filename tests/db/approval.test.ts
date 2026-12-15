// A08: independent approval. The approver is never the requester, and a proof works once,
// for one person, one action, one object, one revision and one decision.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, closePool, expectApiError, key, makeWorld, newUser, proof, signIn, sql, formFor, localInDays, type Actor, type World } from '../helpers/db.ts';
import { decide, onboardAnswers, revise, submit } from '../helpers/flows.ts';

let w: World;
let requester: Actor;
let approver: Actor;
let approver2: Actor;

beforeAll(async () => {
  w = await makeWorld();
  requester = await signIn(w.requester, w.company);
  approver = await signIn(w.approver, w.company);
  approver2 = await signIn(w.approver2, w.company);
});
afterAll(closePool);

const fresh = (name = 'Casey') => submit(requester, w, 'onboard', onboardAnswers(null, { firstName: name, lastName: 'Proof' }));

function decideWith(actor: Actor, requestId: string, token: string, payload: Record<string, unknown> = {}) {
  return api(actor, 'request_decide', {
    p_ctx: actor.ctx, p_key: key(), p_payload: { requestId, decision: 'approve', revision: 1, ...payload }, p_proof: token,
  });
}

describe('A08 nobody approves their own request', () => {
  it('a person who is both requester and approver is refused on their own request', async () => {
    const dual = await newUser('Dana Dual', w.domain, w.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, $4, $5, $6)', [w.company, dual.id, ['requester', 'approver'], ['approve.purchase'], w.op1.id, w.op2.id]);
    const d = await signIn(dual, w.company);
    const form = await formFor(w.company, 'onboard');
    const own = await api(d, 'request_submit', {
      p_ctx: d.ctx, p_key: key(),
      p_payload: { kind: 'onboard', formId: form.id, formVersion: form.version, effectiveLocal: localInDays(7), answers: onboardAnswers(null) },
    });
    await expectApiError(decide(d, own.id, 'approve', 1), 403, 'forbidden', 'independent_review_required');
    await expectApiError(decide(d, own.id, 'reject', 1, 'Not needed right now'), 403, 'forbidden', 'independent_review_required');
    expect(await sql('select state from portal.requests where id = $1', [own.id])).toEqual([{ state: 'submitted' }]);
    // A different approver can decide it.
    expect((await decide(approver, own.id, 'approve', 1)).state).toBe('approved');
  });

  it('a requester without the approver role is refused as a plain permission failure', async () => {
    const r = await fresh();
    await expectApiError(decide(requester, r.id, 'approve', 1), 403, 'forbidden');
  });

  it('a different approver succeeds and the decision records who decided', async () => {
    const r = await fresh('Drew');
    const done = await decide(approver2, r.id, 'approve', 1);
    expect(done.state).toBe('approved');
    const row = await sql<{ actor_id: string; decision: string; proof_id: string | null }>(
      'select actor_id, decision, proof_id from portal.decisions where request_id = $1', [r.id]);
    expect(row).toHaveLength(1);
    expect(row[0]!.actor_id).toBe(w.approver2.id);
    expect(row[0]!.actor_id).not.toBe(w.requester.id);
    expect(row[0]!.proof_id).not.toBeNull();
  });
});

describe('A08 a proof is bound to what it approves', () => {
  it('no proof, or a made-up one, is a step-up requirement', async () => {
    const r = await fresh();
    await expectApiError(decideWith(approver, r.id, ''), 403, 'step_up_required');
    await expectApiError(decideWith(approver, r.id, 'not-a-real-proof'), 403, 'step_up_required');
  });

  it('a proof for another action is refused', async () => {
    const r = await fresh();
    const token = await proof(approver, 'request.cancel_review', r.id, 1, { decision: 'approve' });
    await expectApiError(decideWith(approver, r.id, token), 403, 'step_up_required');
  });

  it('a proof for another object is refused', async () => {
    const a = await fresh('Alpha');
    const b = await fresh('Bravo');
    const tokenForB = await proof(approver, 'request.decide', b.id, 1, { decision: 'approve' });
    await expectApiError(decideWith(approver, a.id, tokenForB), 403, 'step_up_required');
  });

  it('a proof for another revision is refused', async () => {
    const r = await fresh();
    const token = await proof(approver, 'request.decide', r.id, 2, { decision: 'approve' });
    await expectApiError(decideWith(approver, r.id, token), 403, 'step_up_required');
  });

  it('a proof for another decision (content) is refused: an approve proof cannot reject', async () => {
    const r = await fresh();
    const token = await proof(approver, 'request.decide', r.id, 1, { decision: 'approve' });
    await expectApiError(decideWith(approver, r.id, token, { decision: 'reject', reason: 'Not needed right now' }), 403, 'step_up_required');
  });

  it('a proof issued to somebody else is refused', async () => {
    const r = await fresh();
    const theirs = await proof(approver2, 'request.decide', r.id, 1, { decision: 'approve' });
    await expectApiError(decideWith(approver, r.id, theirs), 403, 'step_up_required');
  });

  it('the failed attempts above burn nothing: the right proof still works', async () => {
    const r = await fresh();
    const token = await proof(approver, 'request.decide', r.id, 1, { decision: 'approve' });
    await expectApiError(decideWith(approver, r.id, token, { revision: 2 }), 409, 'conflict', 'state_changed');
    expect((await decideWith(approver, r.id, token)).state).toBe('approved');
  });
});

describe('A08 a proof is single-use and short-lived', () => {
  it('cannot be used twice, not even on another request', async () => {
    const a = await fresh('One');
    const b = await fresh('Two');
    const token = await proof(approver, 'request.decide', a.id, 1, { decision: 'approve' });
    await decideWith(approver, a.id, token);
    // On the decided request the state check answers first; on another request the proof does.
    await expectApiError(decideWith(approver, a.id, token), 409, 'conflict', 'state_changed');
    await expectApiError(decideWith(approver, b.id, token), 403, 'step_up_required');
    expect(await sql('select state from portal.requests where id = $1', [b.id])).toEqual([{ state: 'submitted' }]);
  });

  it('is refused once it has expired', async () => {
    const r = await fresh();
    const token = await proof(approver, 'request.decide', r.id, 1, { decision: 'approve' });
    await sql("update portal_private.action_proofs set expires_at = now() - interval '1 minute' where object_id = $1 and consumed_at is null", [r.id]);
    await expectApiError(decideWith(approver, r.id, token), 403, 'step_up_required');
  });

  it('is stale after the request is revised: the old revision proof no longer decides the new one', async () => {
    const r = await fresh();
    const old = await proof(approver, 'request.decide', r.id, 1, { decision: 'approve' });
    const revised = await revise(requester, w, r.id, 1, 'onboard', onboardAnswers(null, { firstName: 'Changed', lastName: 'Proof' }));
    expect(revised.revision).toBe(2);
    await expectApiError(decideWith(approver, r.id, old, { revision: 2 }), 403, 'step_up_required');
    await expectApiError(decideWith(approver, r.id, old, { revision: 1 }), 409, 'conflict', 'state_changed');
    expect((await decide(approver, r.id, 'approve', 2)).state).toBe('approved');
  });

  it('a decided request cannot be decided again with a fresh proof', async () => {
    const r = await fresh();
    await decide(approver, r.id, 'approve', 1);
    await expectApiError(decide(approver2, r.id, 'reject', 1, 'Rejected too late'), 409, 'conflict');
  });
});
