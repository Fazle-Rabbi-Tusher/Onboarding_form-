// A14: data exchange. CSV opening snapshots (replay, concurrency) and the read-only vendor
// licence sync (wrong tenant, partial, stale, out of order), at the database and worker layers.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { api, closePool, expectApiError, key, makeWorld, overlap, proof, signIn, sql, type Actor, type World } from '../helpers/db.ts';
import { begin, finish, mustClaim, outbox } from '../helpers/flows.ts';
import { GRAPH_ORIGIN, GRAPH_SKUS_PATH, readSubscribedSkus, validNextLink, type GraphPage, type GraphPageSource } from '../../supabase/functions/_shared/worker/graph/client.ts';

afterAll(closePool);

const hash = () => createHash('sha256').update(randomBytes(32)).digest('hex');
const yesterday = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const stockRow = async (w: World, productId = w.products.bluebeam) =>
  (await sql<{ used: number | null; assignable: number | null; contracted: number | null; version: number; disputed: boolean; last_sync_error: string | null; usage_state: string }>(
    'select used, assignable, contracted, version, disputed, last_sync_error, usage_state from portal.stock where company_id = $1 and product_id = $2',
    [w.company, productId]))[0]!;
const movements = async (w: World, kind: string) =>
  (await sql<{ n: number }>('select count(*)::int as n from portal.stock_movements where company_id = $1 and product_id = $2 and kind = $3', [w.company, w.products.bluebeam, kind]))[0]!.n;

// ---------------------------------------------------------------------------------------
// CSV opening snapshot
// ---------------------------------------------------------------------------------------
describe('A14 CSV import', () => {
  async function setup() {
    const w = await makeWorld();
    const tech = await signIn(w.tech, w.company);
    return { w, tech };
  }
  const row = (used: number | null = 90, capacity = 100) => ({
    vendor: 'Bluebeam', sku: 'BB-COMPLETE', capacity, used: used === null ? '' : used, source: 'Vendor export', checked_at: yesterday(),
  });
  const preview = (actor: Actor, fileHash: string, rows: unknown[] = [row()]) =>
    api<{ batchId: string; errorCount: number; canConfirm: boolean; preview: any[] }>(actor, 'stock_import_preview', {
      p_ctx: actor.ctx, p_payload: { fileHash, rows },
    });
  const confirmArgs = async (actor: Actor, batchId: string, idem = key()) => ({
    p_ctx: actor.ctx, p_key: idem, p_payload: { batchId }, p_proof: await proof(actor, 'stock.import_confirm', batchId, null, { batchId }),
  });
  const confirm = async (actor: Actor, batchId: string, idem = key()) => api(actor, 'stock_import_confirm', await confirmArgs(actor, batchId, idem));

  it('applies a previewed file once and records one snapshot movement', async () => {
    const { w, tech } = await setup();
    const p = await preview(tech, hash());
    expect(p).toMatchObject({ errorCount: 0, canConfirm: true });
    // Previewing changes nothing.
    expect(await stockRow(w)).toMatchObject({ used: 92, assignable: 100, version: 1 });
    expect(await confirm(tech, p.batchId)).toMatchObject({ applied: 1, state: 'confirmed' });
    expect(await stockRow(w)).toMatchObject({ used: 90, assignable: 100, version: 2, usage_state: 'verified' });
    expect(await movements(w, 'snapshot')).toBe(1);
  });

  it('refuses a replayed file: the same hash a second time changes nothing', async () => {
    const { w, tech } = await setup();
    const fileHash = hash();
    const first = await preview(tech, fileHash);
    await confirm(tech, first.batchId);
    const after = await stockRow(w);
    await expectApiError(preview(tech, fileHash), 409, 'conflict', 'import_replayed');
    // Even a file whose rows differ is a replay when its hash is the same one.
    await expectApiError(preview(tech, fileHash, [row(10)]), 409, 'conflict', 'import_replayed');
    expect(await stockRow(w)).toEqual(after);
    expect(await movements(w, 'snapshot')).toBe(1);
    expect(await sql("select 1 from portal.import_batches where company_id = $1 and file_hash = decode($2, 'hex')", [w.company, fileHash])).toHaveLength(1);
  });

  it('refuses a second confirmation of the same batch, and returns the recorded answer for the same key', async () => {
    const { w, tech } = await setup();
    const p = await preview(tech, hash());
    const idem = key();
    const args = await confirmArgs(tech, p.batchId, idem);
    const done = await api(tech, 'stock_import_confirm', args);
    expect(await api(tech, 'stock_import_confirm', { ...args, p_proof: await proof(tech, 'stock.import_confirm', p.batchId, null, { batchId: p.batchId }) }))
      .toEqual({ ...done, replayed: true });
    await expectApiError(confirm(tech, p.batchId), 409, 'conflict', 'batch_not_confirmable');
    expect(await movements(w, 'snapshot')).toBe(1);
    expect((await stockRow(w)).version).toBe(2);
  });

  it('refuses the second of two previews of one file once the first is confirmed', async () => {
    const { w, tech } = await setup();
    const fileHash = hash();
    const a = await preview(tech, fileHash);
    const b = await preview(tech, fileHash);
    await confirm(tech, a.batchId);
    await expectApiError(confirm(tech, b.batchId), 409, 'conflict', 'import_replayed');
    expect(await movements(w, 'snapshot')).toBe(1);
  });

  it('lets exactly one of two connections win when the same file is confirmed concurrently', async () => {
    const { w, tech } = await setup();
    const fileHash = hash();
    const a = await preview(tech, fileHash);
    const b = await preview(tech, fileHash);
    const result = await overlap(
      { actor: tech, fn: 'stock_import_confirm', args: await confirmArgs(tech, a.batchId) },
      { actor: tech, fn: 'stock_import_confirm', args: await confirmArgs(tech, b.batchId) });
    expect(result.blocked).toBe(true);
    expect([result.first.ok, result.second.ok].filter(Boolean)).toHaveLength(1);
    const loser = result.first.ok ? result.second : result.first;
    expect(loser.error?.status).toBe(409);
    // The totals moved once, not twice, and the ledger holds a single snapshot.
    expect(await stockRow(w)).toMatchObject({ used: 90, assignable: 100, version: 2 });
    expect(await movements(w, 'snapshot')).toBe(1);
    expect(await sql("select 1 from portal.import_batches where company_id = $1 and file_hash = decode($2, 'hex') and state = 'confirmed'", [w.company, fileHash])).toHaveLength(1);
  });

  it('lets exactly one connection win when two files change the same product at once', async () => {
    const { w, tech } = await setup();
    const a = await preview(tech, hash(), [row(80, 100)]);
    const b = await preview(tech, hash(), [row(70, 120)]);
    const result = await overlap(
      { actor: tech, fn: 'stock_import_confirm', args: await confirmArgs(tech, a.batchId) },
      { actor: tech, fn: 'stock_import_confirm', args: await confirmArgs(tech, b.batchId) });
    expect([result.first.ok, result.second.ok].filter(Boolean)).toHaveLength(1);
    const loser = result.first.ok ? result.second : result.first;
    // The loser was previewed against counts that no longer hold.
    expect(loser.error).toMatchObject({ status: 409, code: 'stale', detail: 'stale_preview' });
    const winner = result.first.ok ? [80, 100] : [70, 120];
    expect(await stockRow(w)).toMatchObject({ used: winner[0], assignable: winner[1], version: 2 });
    expect(await movements(w, 'snapshot')).toBe(1);
  });

  it('lets exactly one connection win when the same batch is confirmed twice at once', async () => {
    const { w, tech } = await setup();
    const p = await preview(tech, hash());
    const result = await overlap(
      { actor: tech, fn: 'stock_import_confirm', args: await confirmArgs(tech, p.batchId) },
      { actor: tech, fn: 'stock_import_confirm', args: await confirmArgs(tech, p.batchId) });
    expect(result.blocked).toBe(true);
    expect([result.first.ok, result.second.ok].filter(Boolean)).toHaveLength(1);
    const loser = result.first.ok ? result.second : result.first;
    expect(loser.error).toMatchObject({ status: 409, code: 'conflict', detail: 'batch_not_confirmable' });
    expect(await movements(w, 'snapshot')).toBe(1);
    expect((await stockRow(w)).version).toBe(2);
  });

  it('cannot confirm a batch with bad rows, and an unauthorised column makes a row an error', async () => {
    const { w, tech } = await setup();
    const p = await preview(tech, hash(), [row(), { vendor: 'Nobody', sku: 'NONE', capacity: 1, used: 1, source: 'x', checked_at: yesterday() }, { ...row(), notes: 'extra' }]);
    expect(p.canConfirm).toBe(false);
    expect(p.preview.filter((r) => r.error).map((r) => r.error)).toEqual(['unknown_product', 'unauthorised_field']);
    await expectApiError(confirm(tech, p.batchId), 409, 'conflict', 'batch_not_confirmable');
    expect(await stockRow(w)).toMatchObject({ used: 92, version: 1 });
  });

  it('refuses a preview made against older counts', async () => {
    const { w, tech } = await setup();
    const p = await preview(tech, hash(), [row(80)]);
    const other = await preview(tech, hash(), [row(85)]);
    await confirm(tech, other.batchId);
    await expectApiError(confirm(tech, p.batchId), 409, 'stale', 'stale_preview');
    expect(await stockRow(w)).toMatchObject({ used: 85, version: 2 });
  });

  it('is limited to people with the reconciliation authority, with a fresh authenticator check', async () => {
    const { w } = await setup();
    const requester = await signIn(w.requester, w.company);
    await expectApiError(preview(requester, hash()), 403, 'forbidden');
    const tech2 = await signIn(w.tech2, w.company);
    await expectApiError(preview(tech2, hash()), 403, 'forbidden');
  });
});

// ---------------------------------------------------------------------------------------
// Vendor licence sync through the worker's begin/complete steps
// ---------------------------------------------------------------------------------------
describe('A14 vendor sync', () => {
  const tenant = () => randomUUID();

  interface Sync {
    w: World;
    tech: Actor;
    tenantId: string;
    skuId: string;
  }
  async function setup(): Promise<Sync> {
    const w = await makeWorld();
    const tech = await signIn(w.tech, w.company);
    const tenantId = tenant();
    const skuId = randomUUID();
    await sql("update portal.products set source = 'graph', external_sku_id = $3 where company_id = $1 and id = $2", [w.company, w.products.bluebeam, skuId]);
    await sql("update portal.stock set last_verified_at = now() - interval '1 day' where company_id = $1 and product_id = $2", [w.company, w.products.bluebeam]);
    await sql(
      `insert into portal.stock_sources (company_id, source, state, tenant_ref, secret_ref, consent_recorded_at)
       values ($1, 'graph', 'enabled', $2, 'GRAPH_TEST_REF', now())`, [w.company, tenantId]);
    return { w, tech, tenantId, skuId };
  }
  const snapshot = (s: Sync, over: Record<string, unknown> = {}, item: Record<string, unknown> = {}) => ({
    sequence: 1, fetchedAt: new Date().toISOString(), tenantId: s.tenantId, complete: true,
    items: [{ skuId: s.skuId, appliesTo: 'User', capabilityStatus: 'Enabled', enabled: 110, consumed: 92, ...item }],
    ...over,
  });
  /** One real delivery: refresh queued by a technician, claimed, begun and completed by the worker. */
  async function deliver(s: Sync, snap: unknown, outcome = 'delivered', result: Record<string, unknown> | null = null) {
    await api(s.tech, 'stock_refresh', { p_ctx: s.tech.ctx, p_payload: { productId: s.w.products.bluebeam } });
    const event = (await outbox(s.w.company, 'stock.sync'))[0]!;
    const claimed = await mustClaim(s.w.company, event.id);
    const begun = await begin(claimed);
    expect(begun).toMatchObject({ action: 'send', tenantRef: s.tenantId, sequence: 1 });
    return finish(claimed, outcome, result ?? { snapshot: snap });
  }
  const source = async (s: Sync) =>
    (await sql<{ last_sequence: string; last_error_code: string | null; last_success_at: Date | null }>(
      "select last_sequence::text, last_error_code, last_success_at from portal.stock_sources where company_id = $1 and source = 'graph'", [s.w.company]))[0]!;
  const snapshots = async (s: Sync) =>
    sql<{ state: string; sequence: string }>('select state, sequence::text from portal.sync_snapshots where company_id = $1 order by created_at', [s.w.company]);
  const applyDirect = async (s: Sync, snap: unknown) =>
    (await sql<{ r: { state: string } }>("select portal_private.stock_sync_apply($1, 'graph', $2::jsonb) as r", [s.w.company, JSON.stringify(snap)]))[0]!.r;

  it('applies a whole snapshot for the right tenant', async () => {
    const s = await setup();
    const done = await deliver(s, snapshot(s));
    expect(done).toMatchObject({ applied: true, sync: { state: 'applied', applied: 1, flagged: 0 } });
    expect(await stockRow(s.w)).toMatchObject({ used: 92, assignable: 110, usage_state: 'verified', disputed: false, version: 2 });
    expect((await source(s)).last_sequence).toBe('1');
    expect(await movements(s.w, 'sync_applied')).toBe(1);
  });

  it('refuses a snapshot from a different tenant and keeps the last counts', async () => {
    const s = await setup();
    const done = await deliver(s, snapshot(s, { tenantId: tenant() }));
    expect(done.sync).toMatchObject({ state: 'discarded_tenant', applied: 0 });
    expect(await stockRow(s.w)).toMatchObject({ used: 92, assignable: 100, version: 1, last_sync_error: 'discarded_tenant' });
    expect(await snapshots(s)).toMatchObject([{ state: 'discarded_tenant' }]);
    expect((await source(s)).last_sequence).toBe('0');
    expect(await sql("select 1 from portal.alerts where company_id = $1 and kind = 'sync_failed'", [s.w.company])).toHaveLength(1);
  });

  it('refuses a snapshot with no tenant at all', async () => {
    const s = await setup();
    expect((await applyDirect(s, snapshot(s, { tenantId: undefined }))).state).toBe('discarded_tenant');
    expect(await stockRow(s.w)).toMatchObject({ used: 92, version: 1 });
  });

  it('never lowers or invents counts from a partial snapshot', async () => {
    const s = await setup();
    for (const over of [{ complete: false }, { complete: undefined }, { items: undefined }, { items: 'all' }, { sequence: 'one' }, { fetchedAt: 'not-a-date' }]) {
      expect((await applyDirect(s, snapshot(s, over))).state).toBe('discarded_partial');
    }
    // Rows present in the file but zero consumed would be an invented count: with `complete` unset it is ignored.
    expect((await applyDirect(s, snapshot(s, { complete: 'false', items: [] }))).state).toBe('discarded_partial');
    expect(await stockRow(s.w)).toMatchObject({ used: 92, assignable: 100, contracted: 100, version: 1 });
    expect((await snapshots(s)).every((r) => r.state === 'discarded_partial')).toBe(true);
    expect((await source(s)).last_sequence).toBe('0');
  });

  it('marks a product missing from a complete snapshot as ambiguous instead of zero', async () => {
    const s = await setup();
    const done = await applyDirect(s, snapshot(s, { items: [] }));
    expect(done.state).toBe('ambiguous');
    expect(await stockRow(s.w)).toMatchObject({ used: 92, assignable: 100, disputed: true, last_sync_error: 'sku_missing' });
    expect(await sql("select 1 from portal.stock_disputes where company_id = $1 and state = 'open'", [s.w.company])).toHaveLength(1);
  });

  it('does not take a higher vendor total that the portal cannot explain', async () => {
    const s = await setup();
    // Nothing is outstanding on the portal side, so one more seat in use at the vendor is a surprise.
    const done = await applyDirect(s, snapshot(s, {}, { consumed: 93 }));
    expect(done.state).toBe('ambiguous');
    expect(await stockRow(s.w)).toMatchObject({ used: 92, assignable: 100, disputed: true, last_sync_error: 'unexplained_change' });
  });

  it('flags a total that is below the people already named rather than lowering the seat count', async () => {
    const s = await setup();
    for (const employee of Object.values(s.w.employees)) await sql('select portal_fixture.holder($1, $2, $3)', [s.w.company, s.w.products.bluebeam, employee]);
    const done = await applyDirect(s, snapshot(s, {}, { consumed: 1 }));
    expect(done.state).toBe('ambiguous');
    expect(await stockRow(s.w)).toMatchObject({ used: 92, disputed: true, last_sync_error: 'count_mismatch' });
  });

  it('flags a vendor row that is not a user licence or has an unreadable number', async () => {
    for (const [item, flag] of [[{ appliesTo: 'Company' }, 'sku_not_user'], [{ capabilityStatus: 'Suspended' }, 'sku_not_enabled'], [{ consumed: null }, 'sku_invalid'], [{ enabled: -3 }, 'sku_invalid']] as const) {
      const s = await setup();
      expect((await applyDirect(s, snapshot(s, {}, item))).state).toBe('ambiguous');
      expect(await stockRow(s.w)).toMatchObject({ used: 92, assignable: 100, last_sync_error: flag });
    }
  });

  it('refuses a stale snapshot, a repeated sequence and one older than the last good read', async () => {
    const s = await setup();
    expect((await applyDirect(s, snapshot(s, { fetchedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }))).state).toBe('discarded_stale');
    expect((await applyDirect(s, snapshot(s, { fetchedAt: new Date(Date.now() + 3_600_000).toISOString() }))).state).toBe('discarded_stale');
    expect((await source(s)).last_sequence).toBe('0');
    // A good one lands.
    expect((await applyDirect(s, snapshot(s, { sequence: 5, fetchedAt: new Date(Date.now() - 60_000).toISOString() }))).state).toBe('applied');
    expect(await stockRow(s.w)).toMatchObject({ used: 92, assignable: 110, version: 2 });
    // The same page replayed, and a lower sequence number, are refused.
    expect((await applyDirect(s, snapshot(s, { sequence: 5, fetchedAt: new Date().toISOString() }, { consumed: 50 }))).state).toBe('discarded_out_of_order');
    expect((await applyDirect(s, snapshot(s, { sequence: 4, fetchedAt: new Date().toISOString() }, { consumed: 50 }))).state).toBe('discarded_out_of_order');
    // A newer sequence that was fetched before the last success is stale.
    expect((await applyDirect(s, snapshot(s, { sequence: 6, fetchedAt: new Date(Date.now() - 600_000).toISOString() }, { consumed: 50 }))).state).toBe('discarded_stale');
    expect(await stockRow(s.w)).toMatchObject({ used: 92, assignable: 110, version: 2 });
    expect((await source(s)).last_sequence).toBe('5');
  });

  it('keeps the last counts and shows the failure when the worker reports no snapshot', async () => {
    const s = await setup();
    const done = await deliver(s, null, 'retry', { errorCode: 'graph_partial' });
    expect(done).toMatchObject({ applied: true });
    expect(await stockRow(s.w)).toMatchObject({ used: 92, assignable: 100, version: 1, last_sync_error: 'graph_partial' });
    expect((await source(s)).last_error_code).toBe('graph_partial');
    expect(await movements(s.w, 'sync_applied')).toBe(0);
  });

  it('ignores a snapshot while the source is disabled', async () => {
    const s = await setup();
    await sql("update portal.stock_sources set state = 'disabled' where company_id = $1", [s.w.company]);
    expect(await applyDirect(s, snapshot(s))).toMatchObject({ state: 'disabled', applied: 0 });
    expect(await stockRow(s.w)).toMatchObject({ used: 92, version: 1 });
  });

  it('refuses to queue a refresh for a manual product or a disabled source', async () => {
    const w = await makeWorld();
    const tech = await signIn(w.tech, w.company);
    await expectApiError(api(tech, 'stock_refresh', { p_ctx: tech.ctx, p_payload: { productId: w.products.bluebeam } }), 409, 'setup_dependency', 'manual_product');
    await sql("update portal.products set source = 'graph' where company_id = $1 and id = $2", [w.company, w.products.bluebeam]);
    await expectApiError(api(tech, 'stock_refresh', { p_ctx: tech.ctx, p_payload: { productId: w.products.bluebeam } }), 409, 'setup_dependency', 'source_not_enabled');
  });

  it('refuses to enable a source without a tenant, a credential reference and recorded consent', async () => {
    const w = await makeWorld();
    const admin = await signIn(w.admin, w.company);
    const control = await signIn(w.op1, w.company, 'control');
    const payload = { state: 'enabled', tenantRef: tenant(), secretRef: 'GRAPH_TEST_REF' };
    const set = async (a: Actor, p: Record<string, unknown>) =>
      api(a, 'stock_source_set', { p_ctx: a.ctx, p_payload: p, p_proof: await proof(a, 'stock.source', a.companyId, null, p) });
    await expectApiError(set(admin, payload), 403, 'forbidden');
    await expectApiError(set(control, payload), 422, 'validation', 'consent_required');
    await expectApiError(set(control, { ...payload, tenantRef: 'contoso' , consentRecorded: true }), 422, 'validation', 'tenantRef');
    expect(await set(control, { ...payload, consentRecorded: true })).toMatchObject({ state: 'enabled' });
  });
});

// ---------------------------------------------------------------------------------------
// The worker's reader of Microsoft Graph pages
// ---------------------------------------------------------------------------------------
describe('A14 vendor reader (worker)', () => {
  const tenantId = randomUUID();
  const sku = randomUUID();
  const link = (token: string) => `${GRAPH_ORIGIN}${GRAPH_SKUS_PATH}?$skiptoken=${token}`;
  const body = (value: unknown[], next?: string) => JSON.stringify({ value, ...(next ? { '@odata.nextLink': next } : {}) });
  const entry = (over: Record<string, unknown> = {}) => ({ skuId: sku, accountId: tenantId, appliesTo: 'User', capabilityStatus: 'Enabled', prepaidUnits: { enabled: 100 }, consumedUnits: 93, ...over });
  const pages = (list: Array<GraphPage | Error>): GraphPageSource & { asked: Array<string | null> } => {
    const asked: Array<string | null> = [];
    let i = 0;
    return {
      asked,
      async page(next) {
        asked.push(next);
        const p = list[Math.min(i, list.length - 1)]!;
        i += 1;
        if (p instanceof Error) throw p;
        return p;
      },
    };
  };
  const read = (source: GraphPageSource) =>
    readSubscribedSkus(source, { tenantId, skuIds: [sku], sequence: 3, now: Date.now() }, new AbortController().signal);

  it('returns a whole snapshot only after every page is read', async () => {
    const src = pages([{ status: 200, body: body([entry({ skuId: randomUUID() })], link('p2')) }, { status: 200, body: body([entry()]) }]);
    const result = await read(src);
    expect(result).toMatchObject({ ok: true, pages: 2, snapshot: { sequence: 3, tenantId, complete: true, items: [{ skuId: sku, enabled: 100, consumed: 93 }] } });
    expect(src.asked).toEqual([null, link('p2')]);
  });

  it('reports a page that was cut short as partial, never as a smaller list', async () => {
    const cut = pages([{ status: 200, body: body([entry()], link('p2')) }, { status: 200, body: '{"value":[{"skuId":' }]);
    expect(await read(cut)).toMatchObject({ ok: false, errorCode: 'graph_partial' });
    expect(await read(pages([{ status: 200, body: '{"value": "none"}' }]))).toMatchObject({ ok: false, errorCode: 'graph_partial' });
    expect(await read(pages([{ status: 200, body: body([entry()], link('p2')) }, { status: 503, body: '' }]))).toMatchObject({ ok: false, errorCode: 'graph_http_503', permanent: false });
  });

  it('refuses a row from another tenant as permanent, and a list that cannot prove its tenant', async () => {
    expect(await read(pages([{ status: 200, body: body([entry(), entry({ accountId: randomUUID() })]) }]))).toMatchObject({ ok: false, errorCode: 'tenant_mismatch', permanent: true });
    expect(await read(pages([{ status: 200, body: body([entry({ accountId: undefined })]) }]))).toMatchObject({ ok: false, errorCode: 'graph_tenant_unverified' });
    expect(await read(pages([{ status: 200, body: body([]) }]))).toMatchObject({ ok: false, errorCode: 'graph_tenant_unverified' });
  });

  it('refuses a continuation link that points elsewhere or loops, and never turns a bad number into zero', async () => {
    for (const bad of ['https://evil.example/v1.0/subscribedSkus?$skiptoken=a', `${GRAPH_ORIGIN}/v1.0/users?$skiptoken=a`, 'file:///etc/passwd', 'not a url', 42]) {
      expect(await read(pages([{ status: 200, body: body([entry()], bad as string) }]))).toMatchObject({ ok: false, errorCode: 'graph_bad_link' });
    }
    expect(validNextLink(`https://user:pw@graph.microsoft.com${GRAPH_SKUS_PATH}`)).toBeNull();
    expect(validNextLink(link('ok'))).toBe(link('ok'));
    // A link that repeats an earlier one is a loop, not more data.
    expect(await read(pages([{ status: 200, body: body([entry()], link('same')) }]))).toMatchObject({ ok: false, errorCode: 'graph_bad_link' });
    const odd = await read(pages([{ status: 200, body: body([entry({ consumedUnits: '93', prepaidUnits: { enabled: -1 } })]) }]));
    expect(odd).toMatchObject({ ok: true, snapshot: { items: [{ enabled: null, consumed: null }] } });
  });
});
