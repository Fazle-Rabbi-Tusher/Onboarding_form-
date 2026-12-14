// A12 and A13: licence arithmetic through the real request workflow.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, closePool, expectApiError, key, makeWorld, pool, proof, signIn, sql, stockOf, type Actor, type World } from '../helpers/db.ts';
import { decide, detail, offboardAnswers, onboardAnswers, start, submit, tasksOf, verifyTask } from '../helpers/flows.ts';

const pick = (s: { used: number | null; reserved: number; pendingReturn: number; available: number | null }) =>
  [s.used, s.reserved, s.pendingReturn, s.available];

describe('A13 Bluebeam Complete, 100 assignable', () => {
  let w: World;
  let requester: Actor;
  let approver: Actor;
  let tech: Actor;
  let starterRequest: string;
  let starterEmployee: string;
  let starterRef: string;

  beforeAll(async () => {
    w = await makeWorld();
    requester = await signIn(w.requester, w.company);
    approver = await signIn(w.approver, w.company);
    tech = await signIn(w.tech, w.company);
  });
  afterAll(closePool);

  it('opens at used 92, reserved 0, pending return 0, available 8', async () => {
    expect(pick(await stockOf(requester, w.products.bluebeam))).toEqual([92, 0, 0, 8]);
  });

  it('does not move on submission', async () => {
    const r = await submit(requester, w, 'onboard', onboardAnswers(w.products.bluebeam));
    starterRequest = r.id;
    starterRef = r.reference;
    expect(r.state).toBe('submitted');
    expect(pick(await stockOf(requester, w.products.bluebeam))).toEqual([92, 0, 0, 8]);
  });

  it('reserves one seat on approval: 92/1/0/7', async () => {
    const result = await decide(approver, starterRequest, 'approve', 1);
    expect(result.state).toBe('approved');
    expect(pick(await stockOf(requester, w.products.bluebeam))).toEqual([92, 1, 0, 7]);
  });

  it('converts the reservation when the assignment is confirmed: 93/0/0/7', async () => {
    await start(tech, starterRequest);
    const tasks = await tasksOf(tech, starterRequest);
    const assign = tasks.find((t) => t.kind === 'licence_assign');
    expect(assign).toBeDefined();
    await verifyTask(tech, starterRequest, assign!);
    expect(pick(await stockOf(requester, w.products.bluebeam))).toEqual([93, 0, 0, 7]);
    const view = await detail(tech, starterRequest);
    starterEmployee = view.subject.id;
    expect(starterEmployee).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('refuses a duplicate assignment for the same person', async () => {
    const view = await api(tech, 'stock_detail', { p_ctx: tech.ctx, p_product_id: w.products.bluebeam });
    const payload = { kind: 'link_existing', productId: w.products.bluebeam, employeeId: starterEmployee, expectedVersion: view.product.stock.version, reason: 'Checking duplicate handling' };
    const token = await proof(tech, 'stock.movement', w.products.bluebeam, null, payload);
    await expectApiError(
      api(tech, 'stock_movement', { p_ctx: tech.ctx, p_key: key(), p_payload: payload, p_proof: token }),
      409, 'conflict', 'already_assigned');
    expect(pick(await stockOf(requester, w.products.bluebeam))).toEqual([93, 0, 0, 7]);
  });

  it('holds the seat as pending return when the leaver is approved: 93/0/1/7', async () => {
    const r = await submit(requester, w, 'offboard', offboardAnswers(starterRef, { revokeAll: true }));
    await decide(approver, r.id, 'approve', 1);
    expect(pick(await stockOf(requester, w.products.bluebeam))).toEqual([93, 0, 1, 7]);
    await start(tech, r.id);
    const release = (await tasksOf(tech, r.id)).find((t) => t.kind === 'licence_release');
    expect(release).toBeDefined();
    // Disabling the account is not a confirmed vendor release: nothing changes until the
    // release task itself is verified.
    expect(pick(await stockOf(requester, w.products.bluebeam))).toEqual([93, 0, 1, 7]);
    // ...and it cannot be verified before the leaver's cutoff has passed.
    await expectApiError(verifyTask(tech, r.id, release!), 409, 'conflict', 'before_effective_time');
    expect(pick(await stockOf(requester, w.products.bluebeam))).toEqual([93, 0, 1, 7]);
    await sql("update portal.requests set effective_at = now() - interval '1 minute' where id = $1", [r.id]);
    await verifyTask(tech, r.id, release!);
    expect(pick(await stockOf(requester, w.products.bluebeam))).toEqual([92, 0, 0, 8]);
  });

  it('never shows availability when usage is unknown', async () => {
    const s = await stockOf(requester, w.products.autodesk);
    expect(s.status).toBe('usage_unknown');
    expect(s.used).toBeNull();
    expect(s.available).toBeNull();
  });

  it('links an unnamed existing seat without changing the count', async () => {
    const before = await api(tech, 'stock_detail', { p_ctx: tech.ctx, p_product_id: w.products.m365 });
    const payload = { kind: 'link_existing', productId: w.products.m365, employeeId: w.employees.maya, expectedVersion: before.product.stock.version, reason: 'Named from the vendor console' };
    const token = await proof(tech, 'stock.movement', w.products.m365, null, payload);
    await api(tech, 'stock_movement', { p_ctx: tech.ctx, p_key: key(), p_payload: payload, p_proof: token });
    const after = await stockOf(requester, w.products.m365);
    expect(pick(after)).toEqual([55, 0, 0, 5]);
  });
});

describe('A12 two connections race for the last seat', () => {
  it('commits one reservation and one shortage', async () => {
    const w = await makeWorld({ bluebeam: [100, 99] });
    const requester = await signIn(w.requester, w.company);
    const requester2 = await signIn(w.requester2, w.company);
    const approver = await signIn(w.approver, w.company);
    const approver2 = await signIn(w.approver2, w.company);
    const a = await submit(requester, w, 'onboard', onboardAnswers(w.products.bluebeam, { firstName: 'Casey', lastName: 'North' }));
    const b = await submit(requester2, w, 'onboard', onboardAnswers(w.products.bluebeam, { firstName: 'Devon', lastName: 'South' }));
    const proofA = await proof(approver, 'request.decide', a.id, 1, { decision: 'approve' });
    const proofB = await proof(approver2, 'request.decide', b.id, 1, { decision: 'approve' });

    // Two independent connections. The first holds its transaction open after reserving,
    // so the second genuinely overlaps and has to wait on the stock row.
    const c1 = await pool().connect();
    const c2 = await pool().connect();
    try {
      const call = 'select api.request_decide(p_ctx => $1, p_key => $2, p_payload => $3, p_proof => $4)';
      const begin = async (c: typeof c1, actor: Actor) => {
        await c.query('begin');
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(actor.claims)]);
        await c.query('set local role authenticated');
      };
      await begin(c1, approver);
      await begin(c2, approver2);
      await c1.query(call, [JSON.stringify(approver.ctx), key(), JSON.stringify({ requestId: a.id, decision: 'approve', revision: 1 }), proofA]);
      let secondSettled = false;
      const second = c2
        .query(call, [JSON.stringify(approver2.ctx), key(), JSON.stringify({ requestId: b.id, decision: 'approve', revision: 1 }), proofB])
        .then((r) => { secondSettled = true; return r; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      // Real overlap: the second approval is blocked while the first is uncommitted.
      expect(secondSettled).toBe(false);
      const waiting = await pool().query(
        "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%request_decide%'");
      expect(waiting.rows[0].n).toBeGreaterThanOrEqual(1);
      await c1.query('commit');
      await second;
      await c2.query('commit');
    } finally {
      c1.release();
      c2.release();
    }

    const s = await stockOf(requester, w.products.bluebeam);
    expect([s.used, s.reserved, s.available, s.deficit]).toEqual([99, 1, 0, 0]);
    const lines = await pool().query(
      `select l.stock_state from portal.request_lines l where l.company_id = $1 and l.product_id = $2 order by l.stock_state`,
      [w.company, w.products.bluebeam]);
    expect(lines.rows.map((r) => r.stock_state)).toEqual(['reserved', 'short']);
  });
});
