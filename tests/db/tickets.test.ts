// A16: when a helpdesk ticket is raised, and how outbox deliveries move through their states
// under the worker's lease and fence.
import { afterAll, describe, expect, it } from 'vitest';
import { closePool, makeWorld, signIn, sql, worker, workerScoped, type World } from '../helpers/db.ts';
import { begin, claimEvent, decide, deliverTicket, finish, mustClaim, onboardAnswers, outbox, submit } from '../helpers/flows.ts';

afterAll(closePool);

async function setup(mode: 'on_approval' | 'on_submission') {
  const w = await makeWorld({ ticketMode: mode });
  const requester = await signIn(w.requester, w.company);
  const approver = await signIn(w.approver, w.company);
  return { w, requester, approver };
}

const link = async (requestId: string) =>
  (await sql<{ state: string; pending_marker: boolean; external_ref: string | null }>(
    'select state, pending_marker, external_ref from portal.ticket_links where request_id = $1', [requestId]))[0]!;

async function approvedWithQueuedTicket() {
  const s = await setup('on_approval');
  const r = await submit(s.requester, s.w, 'onboard', onboardAnswers(null));
  await decide(s.approver, r.id, 'approve', 1);
  const event = (await outbox(s.w.company, 'ticket.create', r.id))[0]!;
  return { ...s, r, event };
}

const reap = (w: World) => workerScoped([w.company], 'reap', [10]);
const expireLease = (id: string) => sql("update portal.outbox_events set lease_until = now() - interval '1 minute' where id = $1", [id]);
const makeAvailable = (id: string) => sql("update portal.outbox_events set available_at = now() - interval '1 second' where id = $1", [id]);

describe('A16 ticket mode: on approval', () => {
  it('raises nothing at submission', async () => {
    const { w, requester } = await setup('on_approval');
    const r = await submit(requester, w, 'onboard', onboardAnswers(null));
    expect(r.ticketState).toBe('none');
    expect(await outbox(w.company, 'ticket.create', r.id)).toEqual([]);
    expect(await link(r.id)).toMatchObject({ state: 'none', pending_marker: false });
  });

  it('queues a plain create when the request is approved, and delivers it with a reference', async () => {
    const { w, requester, approver } = await setup('on_approval');
    const r = await submit(requester, w, 'onboard', onboardAnswers(null));
    await decide(approver, r.id, 'approve', 1);
    const event = (await outbox(w.company, 'ticket.create', r.id))[0]!;
    expect(event).toMatchObject({ action: 'create', state: 'pending' });
    expect(await link(r.id)).toMatchObject({ state: 'queued', pending_marker: false });
    const claimed = await mustClaim(w.company, event.id);
    const sent = await deliverTicket(claimed);
    expect(sent.begun.ticket).toMatchObject({ pending: false, state: 'approved', reference: r.reference });
    expect(sent.externalRef).toBeTruthy();
    expect((await outbox(w.company, 'ticket.create', r.id))[0]!.state).toBe('delivered');
    expect(await link(r.id)).toMatchObject({ state: 'linked', external_ref: sent.externalRef });
  });
});

describe('A16 ticket mode: on submission', () => {
  it('queues a pending ticket at submission, marked as awaiting approval', async () => {
    const { w, requester } = await setup('on_submission');
    const r = await submit(requester, w, 'onboard', onboardAnswers(null));
    expect(r.ticketState).toBe('queued');
    const event = (await outbox(w.company, 'ticket.create', r.id))[0]!;
    expect(event).toMatchObject({ action: 'create_pending', state: 'pending' });
    expect(await link(r.id)).toMatchObject({ state: 'queued', pending_marker: true });
  });

  it('describes the request as pending while it is unapproved, then updates the same ticket after approval', async () => {
    const { w, requester, approver } = await setup('on_submission');
    const r = await submit(requester, w, 'onboard', onboardAnswers(null));
    const created = await deliverTicket(await mustClaim(w.company, (await outbox(w.company, 'ticket.create', r.id))[0]!.id));
    expect(created.begun.ticket).toMatchObject({ pending: true, state: 'submitted', action: 'create_pending' });
    expect(await link(r.id)).toMatchObject({ state: 'linked', pending_marker: true });

    await decide(approver, r.id, 'approve', 1);
    // No second ticket: an update to the existing one is queued behind the create.
    expect(await outbox(w.company, 'ticket.create', r.id)).toHaveLength(1);
    const update = (await outbox(w.company, 'ticket.update', r.id))[0]!;
    expect(update).toMatchObject({ action: 'approved', state: 'pending' });
    const sent = await deliverTicket(await mustClaim(w.company, update.id));
    expect(sent.begun.ticket).toMatchObject({ pending: false, state: 'approved', externalRef: created.externalRef });
    expect(await link(r.id)).toMatchObject({ state: 'linked', pending_marker: false });
  });

  it('an update cannot be claimed before the create it follows has finished (one stream per request)', async () => {
    const { w, requester, approver } = await setup('on_submission');
    const r = await submit(requester, w, 'onboard', onboardAnswers(null));
    await decide(approver, r.id, 'approve', 1);
    const create = (await outbox(w.company, 'ticket.create', r.id))[0]!;
    const update = (await outbox(w.company, 'ticket.update', r.id))[0]!;
    expect(update.stream).toBe(create.stream);
    expect(await claimEvent(w.company, update.id)).toBeNull();
    const c = await mustClaim(w.company, create.id);
    expect(await claimEvent(w.company, update.id)).toBeNull();
    await deliverTicket(c);
    expect(await claimEvent(w.company, update.id)).not.toBeNull();
  });
});

describe('A16 outbox transitions under lease and fence', () => {
  it('pending -> claimed (fence 1) -> delivered', async () => {
    const { w, event } = await approvedWithQueuedTicket();
    expect(event).toMatchObject({ state: 'pending', fence: '0', attempts: 0 });
    const c = await mustClaim(w.company, event.id);
    expect(c.fence).toBe(1);
    expect((await outbox(w.company, 'ticket.create'))[0]).toMatchObject({ state: 'claimed', fence: '1', attempts: 1 });
    await deliverTicket(c);
    expect((await outbox(w.company, 'ticket.create'))[0]!.state).toBe('delivered');
  });

  it('a claimed event cannot be claimed again by another worker', async () => {
    const { w, event } = await approvedWithQueuedTicket();
    await mustClaim(w.company, event.id, 60, 'worker-one');
    expect(await claimEvent(w.company, event.id, 60, 'worker-two')).toBeNull();
  });

  it('a wrong fence, or an event nobody holds, cannot begin or commit anything', async () => {
    const { w, event } = await approvedWithQueuedTicket();
    expect(await worker('begin', [event.id, 0, {}])).toEqual({ action: 'lost' });
    expect(await worker('complete', [event.id, 0, 'delivered', { externalRef: 'FORGED' }])).toEqual({ applied: false });
    const c = await mustClaim(w.company, event.id);
    expect(await worker('begin', [c.id, c.fence + 1, {}])).toEqual({ action: 'lost' });
    expect(await worker('complete', [c.id, c.fence + 1, 'delivered', { externalRef: 'FORGED' }])).toEqual({ applied: false });
    expect((await outbox(w.company, 'ticket.create'))[0]!.state).toBe('claimed');
  });

  it('after a lease runs out and the event is claimed again, the old holder is fenced off', async () => {
    const { w, r, event } = await approvedWithQueuedTicket();
    const stale = await mustClaim(w.company, event.id);
    await expireLease(event.id);
    expect(await reap(w)).toMatchObject({ retried: 1 });
    expect((await outbox(w.company, 'ticket.create'))[0]).toMatchObject({ state: 'pending', last_error_code: 'lease_expired' });
    await makeAvailable(event.id);
    const current = await mustClaim(w.company, event.id, 60, 'worker-two');
    expect(current.fence).toBe(stale.fence + 1);

    expect((await begin(stale)).action).toBe('lost');
    expect(await finish(stale, 'delivered', { externalRef: 'STALE-1' })).toEqual({ applied: false });
    expect((await outbox(w.company, 'ticket.create'))[0]!.state).toBe('claimed');
    expect((await link(r.id)).external_ref).toBeNull();

    const sent = await deliverTicket(current);
    expect(sent.done).toMatchObject({ applied: true, state: 'delivered' });
    expect((await link(r.id)).external_ref).toBe(sent.externalRef);
    expect(sent.externalRef).not.toBe('STALE-1');
  });

  it('a worker that vanishes after it may have sent leaves the creation unknown, never silently repeated', async () => {
    const { w, r, event } = await approvedWithQueuedTicket();
    const c = await mustClaim(w.company, event.id);
    expect((await begin(c)).action).toBe('send');
    await expireLease(event.id);
    expect(await reap(w)).toMatchObject({ unknown: 1, retried: 0 });
    expect((await outbox(w.company, 'ticket.create'))[0]!.state).toBe('unknown');
    expect((await link(r.id)).state).toBe('needs_review');
    // The old holder cannot commit, and the event is not offered to another worker as a plain retry.
    expect(await finish(c, 'delivered', { externalRef: 'LATE-1' })).toEqual({ applied: false });
    expect(await claimEvent(w.company, event.id)).toBeNull();
  });

  it('an expired lease stops a worker from beginning, even before anyone has reclaimed the event', async () => {
    const { w, event } = await approvedWithQueuedTicket();
    const c = await mustClaim(w.company, event.id);
    await expireLease(event.id);
    expect(await begin(c)).toEqual({ action: 'lost' });
  });

  it('a retry outcome returns the event to pending with a back-off and the error code', async () => {
    const { w, event } = await approvedWithQueuedTicket();
    const c = await mustClaim(w.company, event.id);
    await begin(c);
    expect(await finish(c, 'retry', { errorCode: 'http_503' })).toMatchObject({ applied: true, state: 'pending' });
    const row = (await outbox(w.company, 'ticket.create'))[0]!;
    expect(row).toMatchObject({ state: 'pending', last_error_code: 'http_503', attempts: 1 });
    expect(row.available_in).toBeGreaterThan(0);
    expect(await claimEvent(w.company, event.id)).toBeNull();
  });

  it('an unknown outcome name is refused and changes nothing', async () => {
    const { w, event } = await approvedWithQueuedTicket();
    const c = await mustClaim(w.company, event.id);
    await expect(finish(c, 'bogus')).rejects.toMatchObject({ status: 422 });
    expect((await outbox(w.company, 'ticket.create'))[0]!.state).toBe('claimed');
  });

  it('a delivered event cannot be committed a second time', async () => {
    const { w, event } = await approvedWithQueuedTicket();
    const c = await mustClaim(w.company, event.id);
    await deliverTicket(c);
    expect(await finish(c, 'failed', { errorCode: 'late' })).toEqual({ applied: false });
    expect((await outbox(w.company, 'ticket.create'))[0]!.state).toBe('delivered');
  });
});
