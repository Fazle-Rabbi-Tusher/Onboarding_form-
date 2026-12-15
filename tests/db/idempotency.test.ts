// A15: idempotency keys. One key, one effect.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, closePool, expectApiError, formFor, key, localInDays, makeWorld, one, signIn, sql, type Actor, type World } from '../helpers/db.ts';
import { onboardAnswers } from '../helpers/flows.ts';

let w: World;
let requester: Actor;
let requester2: Actor;
let form: { id: string; version: number };

beforeAll(async () => {
  w = await makeWorld();
  requester = await signIn(w.requester, w.company);
  requester2 = await signIn(w.requester2, w.company);
  form = await formFor(w.company, 'onboard');
});
afterAll(closePool);

const payload = (firstName: string) => ({
  kind: 'onboard', formId: form.id, formVersion: form.version, effectiveLocal: localInDays(7),
  answers: onboardAnswers(null, { firstName }),
});
const submitWith = (actor: Actor, k: string, p: Record<string, unknown>) =>
  api(actor, 'request_submit', { p_ctx: actor.ctx, p_key: k, p_payload: p });
const requestCount = () => one<number>('select count(*)::int from portal.requests where company_id = $1', [w.company]);

describe('A15 the same key with the same payload replays', () => {
  it('returns the original result, marked as a replay, and creates nothing new', async () => {
    const k = key();
    const p = payload('Replay');
    const first = await submitWith(requester, k, p);
    const before = await requestCount();
    const second = await submitWith(requester, k, p);
    expect(second.id).toBe(first.id);
    expect(second.reference).toBe(first.reference);
    expect(second.replayed).toBe(true);
    expect(first.replayed).toBeUndefined();
    expect(await requestCount()).toBe(before);
  });

  it('writes the replay and the original as one audit event and one queued notification', async () => {
    const k = key();
    const p = payload('Audit');
    const first = await submitWith(requester, k, p);
    await submitWith(requester, k, p);
    await submitWith(requester, k, p);
    expect(await one<number>("select count(*)::int from portal.audit_events where company_id = $1 and action = 'request.submit' and object_id = $2", [w.company, first.id])).toBe(1);
    expect(await one<number>("select count(*)::int from portal.outbox_events where company_id = $1 and request_id = $2 and kind = 'notify.email'", [w.company, first.id])).toBe(1);
  });
});

describe('A15 the same key with a different payload is a conflict', () => {
  it('answers 409 idempotency_mismatch and keeps the first request untouched', async () => {
    const k = key();
    const first = await submitWith(requester, k, payload('Original'));
    const before = await requestCount();
    await expectApiError(submitWith(requester, k, payload('Different')), 409, 'idempotency_mismatch');
    await expectApiError(submitWith(requester, k, { ...payload('Original'), effectiveLocal: localInDays(9) }), 409, 'idempotency_mismatch');
    expect(await requestCount()).toBe(before);
    const stored = await sql<{ answers: { answers?: { firstName?: string } } }>('select answers from portal.request_revisions where request_id = $1', [first.id]);
    expect(JSON.stringify(stored[0]!.answers)).toContain('Original');
  });

  it('a malformed or missing key is refused before any work', async () => {
    const before = await requestCount();
    await expectApiError(submitWith(requester, 'short', payload('NoKey')), 400, 'idempotency_key_required');
    await expectApiError(submitWith(requester, 'has spaces in it which is not allowed', payload('NoKey')), 400, 'idempotency_key_required');
    await expectApiError(submitWith(requester, null as unknown as string, payload('NoKey')), 400, 'idempotency_key_required');
    expect(await requestCount()).toBe(before);
  });
});

describe('A15 a key belongs to one person', () => {
  it('somebody else using the same key text creates their own, separate request', async () => {
    const k = key();
    const p = payload('Shared');
    const mine = await submitWith(requester, k, p);
    const theirs = await submitWith(requester2, k, p);
    expect(theirs.id).not.toBe(mine.id);
    expect(theirs.replayed).toBeUndefined();
  });
});

describe('A15 concurrent duplicates', () => {
  it('five simultaneous submissions with one key create exactly one request', async () => {
    const k = key();
    const p = payload('Concurrent');
    const before = await requestCount();
    const settled = await Promise.allSettled(Array.from({ length: 5 }, () => submitWith(requester, k, p)));
    const ok = settled.filter((s): s is PromiseFulfilledResult<any> => s.status === 'fulfilled');
    // A loser may be told to retry while the winner is still open; it must never create a second request.
    for (const s of settled) {
      if (s.status === 'rejected') expect((s.reason as { detail?: string }).detail).toBe('idempotency_retry');
    }
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(new Set(ok.map((s) => s.value.id)).size).toBe(1);
    expect(ok.filter((s) => s.value.replayed !== true)).toHaveLength(1);
    expect(await requestCount()).toBe(before + 1);
  });

  it('ten simultaneous submissions with ten different keys create ten requests with unique references', async () => {
    const before = await requestCount();
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => submitWith(requester, key(), payload(`Many${i}`))));
    expect(new Set(results.map((r) => r.reference)).size).toBe(10);
    expect(await requestCount()).toBe(before + 10);
  });
});
