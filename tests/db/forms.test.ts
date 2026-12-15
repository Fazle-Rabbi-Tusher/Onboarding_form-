// A18: what a submitted form may and may not do to stock, mail forwarding, hidden answers and
// versions.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, closePool, expectApiError, formFor, key, localInDays, makeWorld, one, proof, signIn, sql, stockOf, type Actor, type World } from '../helpers/db.ts';
import { complete, decide, offboardAnswers, onboardAnswers, start, submit, tasksOf, verifyTask } from '../helpers/flows.ts';

let w: World;
let requester: Actor;
let approver: Actor;
let tech: Actor;

beforeAll(async () => {
  w = await makeWorld();
  requester = await signIn(w.requester, w.company);
  approver = await signIn(w.approver, w.company);
  tech = await signIn(w.tech, w.company);
  await signIn(w.admin, w.company);
});
afterAll(closePool);

const stockSummary = async (productId: string) => {
  const s = await stockOf(requester, productId);
  return [s.assignable, s.used, s.reserved, s.pendingReturn, s.available];
};

const storedAnswers = async (requestId: string) =>
  (await one<Record<string, unknown>>('select answers from portal.request_revisions where request_id = $1 and revision = 1', [requestId]));

describe('A18 an approved purchase does not add seats', () => {
  it('assignable, used and available stay put through approval, work and completion', async () => {
    const form = await formFor(w.company, 'purchase');
    const opening = await stockSummary(w.products.acrobat);
    expect(opening).toEqual([10, 10, 0, 0, 0]);
    const r = await api(requester, 'request_submit', {
      p_ctx: requester.ctx, p_key: key(),
      p_payload: { kind: 'purchase', formId: form.id, formVersion: form.version, answers: { items: [{ productId: w.products.acrobat, quantity: 3 }], justification: 'Three more designers start' } },
    });
    expect(await stockSummary(w.products.acrobat)).toEqual(opening);
    await decide(approver, r.id, 'approve', 1);
    expect(await stockSummary(w.products.acrobat)).toEqual(opening);
    await start(tech, r.id);
    const tasks = await tasksOf(tech, r.id);
    expect(tasks.map((t) => t.code)).toEqual(['procurement.confirm']);
    await verifyTask(tech, r.id, tasks[0]!);
    expect((await complete(tech, r.id)).state).toBe('completed');
    // Buying is not the same as having the seats: only a verified count change moves the numbers.
    expect(await stockSummary(w.products.acrobat)).toEqual(opening);
  });

  it('the purchase line is recorded as a purchase, not as a seat reservation', async () => {
    const form = await formFor(w.company, 'purchase');
    const r = await api(requester, 'request_submit', {
      p_ctx: requester.ctx, p_key: key(),
      p_payload: { kind: 'purchase', formId: form.id, formVersion: form.version, answers: { items: [{ productId: w.products.m365, quantity: 2 }], justification: 'Growth' } },
    });
    await decide(approver, r.id, 'approve', 1);
    const lines = await sql<{ kind: string; stock_state: string }>('select kind, stock_state from portal.request_lines where request_id = $1', [r.id]);
    expect(lines.map((l) => l.kind)).toEqual(['purchase']);
    expect(lines[0]!.stock_state).not.toBe('reserved');
    expect(await stockSummary(w.products.m365)).toEqual([60, 55, 0, 0, 5]);
  });
});

describe('A18 external mail forwarding is blocked by default', () => {
  const forwarding = (destination: string) => {
    const end = localInDays(30).slice(0, 10);
    return offboardAnswers('E1001', { forwardingEnabled: true, forwardingDestination: destination, forwardingEnd: end });
  };

  it('an address outside the verified company domains is refused and nothing is stored', async () => {
    const before = await one<number>('select count(*)::int from portal.requests where company_id = $1', [w.company]);
    const err = await expectApiError(submit(requester, w, 'offboard', forwarding('someone@outside.example')), 422, 'validation');
    expect(err.detail).toContain('forwarding_external_blocked');
    expect(await one<number>('select count(*)::int from portal.requests where company_id = $1', [w.company])).toBe(before);
  });

  it('look-alike domains do not pass as the company domain', async () => {
    for (const bad of [`someone@${w.domain}.evil.example`, `someone@evil-${w.domain}`, `someone@sub.${w.domain}`]) {
      const err = await expectApiError(submit(requester, w, 'offboard', forwarding(bad)), 422, 'validation');
      expect(err.detail, bad).toContain('forwarding_external_blocked');
    }
  });

  it('an address inside the company is accepted and not marked sensitive', async () => {
    const r = await submit(requester, w, 'offboard', forwarding(`manager@${w.domain}`));
    expect(await one<boolean>('select sensitive_forwarding from portal.requests where id = $1', [r.id])).toBe(false);
  });

  it('where the company policy allows it, the request is accepted but flagged as needing its own sign-off', async () => {
    const other = await makeWorld();
    await sql('update portal.companies set external_forwarding_allowed = true where id = $1', [other.company]);
    const rq = await signIn(other.requester, other.company);
    const r = await submit(rq, other, 'offboard', forwarding('partner@outside.example'));
    expect(await one<boolean>('select sensitive_forwarding from portal.requests where id = $1', [r.id])).toBe(true);
  });
});

describe('A18 answers in a hidden branch are cleared', () => {
  it('with "revoke all" ticked, the individual removal ticks are dropped from the stored answers', async () => {
    const r = await submit(requester, w, 'offboard', offboardAnswers('E1001', { revokeAll: true, networkVpn: true, groups: true, teams: true }));
    const answers = await storedAnswers(r.id);
    expect(answers).toMatchObject({ revokeAll: true });
    for (const hidden of ['networkVpn', 'groups', 'teams']) expect(answers).not.toHaveProperty(hidden);
  });

  it('without "revoke all" the same ticks are kept', async () => {
    const r = await submit(requester, w, 'offboard', offboardAnswers('E1001', { revokeAll: false, networkVpn: true, groups: true }));
    expect(await storedAnswers(r.id)).toMatchObject({ networkVpn: true, groups: true });
  });

  it('a forwarding address typed before forwarding was switched off is not kept', async () => {
    const r = await submit(requester, w, 'offboard', offboardAnswers('E1001', { forwardingEnabled: false, forwardingDestination: 'old@outside.example' }));
    const answers = await storedAnswers(r.id);
    expect(answers).not.toHaveProperty('forwardingDestination');
    expect(JSON.stringify(answers)).not.toContain('outside.example');
  });

  it('a hidden answer cannot trigger the work it would have asked for', async () => {
    const r = await submit(requester, w, 'offboard', offboardAnswers('E1001', { revokeAll: true, networkVpn: true }));
    await decide(approver, r.id, 'approve', 1);
    await start(tech, r.id);
    const codes = (await tasksOf(tech, r.id)).map((t) => t.code);
    expect(codes).toContain('account.block_sign_in');
    expect(codes.filter((c) => c === 'network.vpn')).toHaveLength(1); // from "revoke all", not twice
  });
});

describe('A18 an outdated form version is refused', () => {
  it('request_submit with an older, newer or missing version answers 409 form_version_changed', async () => {
    const form = await formFor(w.company, 'onboard');
    const base = { kind: 'onboard', formId: form.id, effectiveLocal: localInDays(7), answers: onboardAnswers(null) };
    const before = await one<number>('select count(*)::int from portal.requests where company_id = $1', [w.company]);
    for (const formVersion of [form.version - 1, form.version + 1, 'latest', undefined]) {
      const payload = formVersion === undefined ? base : { ...base, formVersion };
      await expectApiError(api(requester, 'request_submit', { p_ctx: requester.ctx, p_key: key(), p_payload: payload }), 409, 'form_version_changed');
    }
    expect(await one<number>('select count(*)::int from portal.requests where company_id = $1', [w.company])).toBe(before);
  });

  it('draft_save refuses a draft for a version that is no longer published', async () => {
    const form = await formFor(w.company, 'onboard');
    await expectApiError(
      api(requester, 'draft_save', { p_ctx: requester.ctx, p_payload: { formId: form.id, formVersion: form.version - 1, answers: {} }, p_expected_version: 0 }),
      409, 'form_version_changed');
    const saved = await api(requester, 'draft_save', { p_ctx: requester.ctx, p_payload: { formId: form.id, formVersion: form.version, answers: { firstName: 'Kept' } }, p_expected_version: 0 });
    expect(saved.draftId).toBeTruthy();
  });

  it('after the company publishes a new version, a form opened on the old one has to be reviewed again', async () => {
    const other = await makeWorld();
    const rq = await signIn(other.requester, other.company);
    const ad = await signIn(other.admin, other.company);
    const form = await formFor(other.company, 'onboard');
    const open = await api(ad, 'form_get', { p_ctx: ad.ctx, p_form_id: form.id, p_version: form.version });
    const schema = open.form.schema;
    expect(schema).toBeTruthy();
    // Save the same schema as a new draft and publish it as the next version.
    const draft = await api(ad, 'form_draft_save', { p_ctx: ad.ctx, p_payload: { formId: form.id, schema: { ...schema, intro: 'Updated wording for this form.' }, note: 'Wording change' }, p_expected_version: 0 });
    const next = draft.version as number;
    const hash = await one<string>("select encode(schema_hash, 'hex') from portal.form_versions where form_id = $1 and version = $2", [form.id, next]);
    const token = await proof(ad, 'form.publish', form.id, next, { schemaHash: hash });
    await api(ad, 'form_publish', { p_ctx: ad.ctx, p_key: key(), p_payload: { formId: form.id, version: next }, p_proof: token });
    expect((await formFor(other.company, 'onboard')).version).toBe(next);
    const stale = { kind: 'onboard', formId: form.id, formVersion: form.version, effectiveLocal: localInDays(7), answers: onboardAnswers(null) };
    await expectApiError(api(rq, 'request_submit', { p_ctx: rq.ctx, p_key: key(), p_payload: stale }), 409, 'form_version_changed');
    const fresh = await api(rq, 'request_submit', { p_ctx: rq.ctx, p_key: key(), p_payload: { ...stale, formVersion: next } });
    expect(fresh.state).toBe('submitted');
  });
});
