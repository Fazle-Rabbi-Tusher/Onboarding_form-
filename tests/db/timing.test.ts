// A17: leaver timing. Local times resolve to exact instants in the company's or the named
// zone; daylight-saving edge cases need an explicit answer.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, closePool, expectApiError, formFor, key, makeWorld, one, signIn, sql, type Actor, type World } from '../helpers/db.ts';
import { offboardAnswers, onboardAnswers } from '../helpers/flows.ts';

let w: World;
let requester: Actor;
let offboard: { id: string; version: number };
let onboard: { id: string; version: number };

beforeAll(async () => {
  w = await makeWorld({ timeZone: 'Australia/Sydney' });
  requester = await signIn(w.requester, w.company);
  offboard = await formFor(w.company, 'offboard');
  onboard = await formFor(w.company, 'onboard');
});
afterAll(closePool);

const resolve = (payload: Record<string, unknown>) => api(requester, 'time_resolve', { p_ctx: requester.ctx, p_payload: payload });

const leaver = (timing: Record<string, unknown>) =>
  api(requester, 'request_submit', {
    p_ctx: requester.ctx, p_key: key(),
    p_payload: { kind: 'offboard', formId: offboard.id, formVersion: offboard.version, answers: offboardAnswers('E1001'), ...timing },
  });

const stored = async (id: string) =>
  (await sql<{ effective_at: Date; time_zone: string; utc_offset: string; urgent: boolean; immediate: boolean }>(
    'select effective_at, time_zone, utc_offset, urgent, immediate from portal.requests where id = $1', [id]))[0]!;

/** A wall-clock time in Sydney a number of whole hours from now, as the form would send it. */
const sydneyIn = (hours: number) =>
  one<string>(`select to_char((now() + make_interval(hours => $1)) at time zone 'Australia/Sydney', 'YYYY-MM-DD"T"HH24:MI')`, [hours]);

describe('A17 urgency of a leaver', () => {
  it('an immediate leaver is urgent, takes effect at the server clock and raises an unacknowledged alert', async () => {
    const before = Date.now();
    const r = await leaver({ immediate: true });
    const row = await stored(r.id);
    expect(r.urgent).toBe(true);
    expect(row.immediate).toBe(true);
    expect(Math.abs(row.effective_at.getTime() - before)).toBeLessThan(30_000);
    const alerts = await sql<{ kind: string; state: string }>('select kind, state from portal.alerts where company_id = $1 and object_id = $2', [w.company, r.id]);
    expect(alerts).toEqual([{ kind: 'urgent_unacknowledged', state: 'open' }]);
  });

  it('the browser clock is not trusted: an effective time sent with "immediate" is ignored', async () => {
    const r = await leaver({ immediate: true, effectiveLocal: '2027-06-01T09:00' });
    expect(Math.abs((await stored(r.id)).effective_at.getTime() - Date.now())).toBeLessThan(30_000);
  });

  it('a cutoff within four hours is urgent and one five hours away is not', async () => {
    expect((await leaver({ effectiveLocal: await sydneyIn(2) })).urgent).toBe(true);
    expect((await leaver({ effectiveLocal: await sydneyIn(3) })).urgent).toBe(true);
    expect((await leaver({ effectiveLocal: await sydneyIn(5) })).urgent).toBe(false);
    expect((await leaver({ effectiveLocal: await sydneyIn(48) })).urgent).toBe(false);
  });

  it('"immediate" is for leavers only', async () => {
    await expectApiError(
      api(requester, 'request_submit', {
        p_ctx: requester.ctx, p_key: key(),
        p_payload: { kind: 'onboard', formId: onboard.id, formVersion: onboard.version, immediate: true, answers: onboardAnswers(null) },
      }), 422, 'validation');
  });
});

describe('A17 the same wall-clock time in different zones is a different instant', () => {
  it('Sydney (daylight time) and Brisbane (no daylight time) differ by one hour in January', async () => {
    const sydney = await resolve({ effectiveLocal: '2027-01-15T17:00', timeZone: 'Australia/Sydney' });
    const brisbane = await resolve({ effectiveLocal: '2027-01-15T17:00', timeZone: 'Australia/Brisbane' });
    expect([sydney.status, sydney.offset, new Date(sydney.instant).toISOString()]).toEqual(['ok', '+11:00', '2027-01-15T06:00:00.000Z']);
    expect([brisbane.status, brisbane.offset, new Date(brisbane.instant).toISOString()]).toEqual(['ok', '+10:00', '2027-01-15T07:00:00.000Z']);
  });

  it('they agree in winter, when Sydney is on standard time', async () => {
    const sydney = await resolve({ effectiveLocal: '2027-07-15T17:00', timeZone: 'Australia/Sydney' });
    const brisbane = await resolve({ effectiveLocal: '2027-07-15T17:00', timeZone: 'Australia/Brisbane' });
    expect(new Date(sydney.instant).getTime()).toBe(new Date(brisbane.instant).getTime());
  });

  it('without a named zone the company zone applies; a stored request keeps the zone and offset it was resolved with', async () => {
    const own = await leaver({ effectiveLocal: '2027-01-15T17:00' });
    const brisbane = await leaver({ effectiveLocal: '2027-01-15T17:00', timeZone: 'Australia/Brisbane' });
    const a = await stored(own.id);
    const b = await stored(brisbane.id);
    expect([a.time_zone, a.utc_offset]).toEqual(['Australia/Sydney', '+11:00']);
    expect([b.time_zone, b.utc_offset]).toEqual(['Australia/Brisbane', '+10:00']);
    expect(b.effective_at.getTime() - a.effective_at.getTime()).toBe(3_600_000);
  });

  it('an unknown zone or a malformed local time is invalid', async () => {
    expect((await resolve({ effectiveLocal: '2027-01-15T17:00', timeZone: 'Mars/Base' })).status).toBe('invalid');
    expect((await resolve({ effectiveLocal: 'next tuesday', timeZone: 'Australia/Sydney' })).status).toBe('invalid');
    expect((await resolve({ effectiveLocal: '2027-02-30T10:00', timeZone: 'Australia/Sydney' })).status).toBe('invalid');
  });
});

describe('A17 the daylight-saving repeat needs an offset', () => {
  // Sydney leaves daylight time on Sunday 4 April 2027: at 03:00 clocks go back to 02:00.
  const repeated = '2027-04-04T02:30';

  it('is ambiguous without an offset and names both candidates', async () => {
    const r = await resolve({ effectiveLocal: repeated, timeZone: 'Australia/Sydney' });
    expect(r.status).toBe('ambiguous');
    expect([...r.offsets].sort()).toEqual(['+10:00', '+11:00']);
  });

  it('each offset picks its own instant, an hour apart', async () => {
    const first = await resolve({ effectiveLocal: repeated, timeZone: 'Australia/Sydney', offset: '+11:00' });
    const second = await resolve({ effectiveLocal: repeated, timeZone: 'Australia/Sydney', offset: '+10:00' });
    expect(new Date(first.instant).toISOString()).toBe('2027-04-03T15:30:00.000Z');
    expect(new Date(second.instant).toISOString()).toBe('2027-04-03T16:30:00.000Z');
  });

  it('an offset that fits neither is a mismatch', async () => {
    const r = await resolve({ effectiveLocal: repeated, timeZone: 'Australia/Sydney', offset: '+09:00' });
    expect(r.status).toBe('offset_mismatch');
  });

  it('Brisbane has no repeat on that night', async () => {
    const r = await resolve({ effectiveLocal: repeated, timeZone: 'Australia/Brisbane' });
    expect([r.status, r.offset]).toEqual(['ok', '+10:00']);
  });

  it('a submission without the offset is refused as ambiguous, and with it is stored exactly', async () => {
    const err = await expectApiError(leaver({ effectiveLocal: repeated }), 422, 'validation');
    expect(err.detail).toContain('time_ambiguous');
    const r = await leaver({ effectiveLocal: repeated, offset: '+10:00' });
    const row = await stored(r.id);
    expect(row.effective_at.toISOString()).toBe('2027-04-03T16:30:00.000Z');
    expect(row.utc_offset).toBe('+10:00');
  });
});

describe('A17 a time that does not exist is refused', () => {
  // Sydney enters daylight time on Sunday 3 October 2027: 02:00 jumps to 03:00.
  const skipped = '2027-10-03T02:30';

  it('resolves as nonexistent, offset or not', async () => {
    expect((await resolve({ effectiveLocal: skipped, timeZone: 'Australia/Sydney' })).status).toBe('nonexistent');
    expect((await resolve({ effectiveLocal: skipped, timeZone: 'Australia/Sydney', offset: '+11:00' })).status).toBe('nonexistent');
  });

  it('is refused at submission and nothing is stored', async () => {
    const before = await one<number>('select count(*)::int from portal.requests where company_id = $1', [w.company]);
    const err = await expectApiError(leaver({ effectiveLocal: skipped, offset: '+11:00' }), 422, 'validation');
    expect(err.detail).toContain('time_nonexistent');
    expect(await one<number>('select count(*)::int from portal.requests where company_id = $1', [w.company])).toBe(before);
  });

  it('the hour after the gap is fine', async () => {
    const r = await resolve({ effectiveLocal: '2027-10-03T03:30', timeZone: 'Australia/Sydney' });
    expect([r.status, r.offset]).toEqual(['ok', '+11:00']);
  });
});
