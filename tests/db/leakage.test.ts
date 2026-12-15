// A19: what each role can read of the audit and export output, and that nothing holding
// token or secret material comes back from a listing, detail or export function.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError, api, closePool, gatewaySignIn, key, makeWorld, newUser, proof, signIn, sql, type Actor, type World } from '../helpers/db.ts';
import { decide, detail, onboardAnswers, start, submit, tasksOf, verifyTask } from '../helpers/flows.ts';
import { sendInvitation } from '../helpers/flows.ts';
import { providerUser } from '../helpers/db.ts';

afterAll(closePool);

// Everything secret-like is built here, at run time, from random parts.
const marker = randomBytes(6).toString('hex');
const fakeSecret = ['sec', 'ret', marker, randomBytes(10).toString('hex')].join('_');
const fakeToken = ['tok', 'en', marker, randomBytes(10).toString('base64url')].join('-');
const providerBlob = ['synthetic', 'encrypted', 'provider', 'tokens'].join('-');
const secretRef = `GRAPH_${marker.toUpperCase()}`;
const tenantRef = randomUUID();
const internalNote = `internal-note-${marker}`;
const evidenceRef = `EVD-${marker}`;

/** The JSON text of a value, plus the other encodings a binary secret could leak in. */
function forms(value: Buffer | string): string[] {
  if (typeof value === 'string') return [value];
  return [value.toString('hex'), value.toString('base64'), value.toString('base64url'), `\\x${value.toString('hex')}`];
}

async function tryCall(actor: Actor, fn: string, args: Record<string, unknown> = {}): Promise<unknown> {
  try {
    return await api(actor, fn, args);
  } catch (error) {
    if (error instanceof ApiError) return undefined;
    throw error;
  }
}

/** Names of the keys that actually carry a value (a key present with null holds nothing). */
function keysOf(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) for (const v of value) keysOf(v, into);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (v !== null && v !== undefined && v !== '') into.add(k);
      keysOf(v, into);
    }
  }
  return into;
}

describe('A19 leakage', () => {
  let w: World;
  let requester: Actor;
  let approver: Actor;
  let tech: Actor;
  let admin: Actor;
  let auditor: Actor;
  let control: Actor;
  let exporter: Actor;
  let requestId: string;
  const secrets: string[] = [];
  const reads = new Map<string, Array<{ fn: string; value: unknown }>>();

  /** Every listing, detail and settings read a routine role can make. */
  async function readAll(name: string, actor: Actor): Promise<Array<{ fn: string; value: unknown }>> {
    const ctx = { p_ctx: actor.ctx };
    const calls: Array<[string, Record<string, unknown>]> = [
      ['me', {}], ['contexts', {}], ['account_sessions', {}],
      ['dashboard', ctx], ['requests_list', { ...ctx, p_filters: { scope: 'all' } }], ['request_get', { ...ctx, p_request_id: requestId }],
      ['members_list', ctx], ['invitations_list', ctx], ['contacts_list', ctx], ['products_list', { ...ctx, p_include_inactive: true }],
      ['stock_list', ctx], ['stock_detail', { ...ctx, p_product_id: w.products.bluebeam }], ['stock_source_get', ctx],
      ['company_get', ctx], ['audit_list', { ...ctx, p_filters: { limit: 100 } }], ['audit_verify', ctx],
      ['alerts_list', { ...ctx, p_filters: {} }], ['jobs_list', { ...ctx, p_filters: {} }], ['mappings_list', ctx],
      ['retention_get', ctx], ['employees_search', { ...ctx, p_query: 'Maya' }], ['forms_list', ctx], ['drafts_list', ctx],
      ['reconciliation_list', { ...ctx, p_filters: {} }], ['recovery_list', ctx], ['identity_reviews_list', ctx],
    ];
    const out: Array<{ fn: string; value: unknown }> = [];
    for (const [fn, args] of calls) {
      const value = await tryCall(actor, fn, args);
      if (value !== undefined) out.push({ fn, value });
    }
    reads.set(name, out);
    return out;
  }

  beforeAll(async () => {
    w = await makeWorld();
    // The requester signs in through the real gateway functions, so a real encrypted token
    // blob and a real session handle sit in the session store.
    requester = await gatewaySignIn(w.requester);
    approver = await signIn(w.approver, w.company);
    tech = await signIn(w.tech, w.company);
    admin = await signIn(w.admin, w.company);
    auditor = await signIn(w.auditor, w.company);
    control = await signIn(w.op1, w.company, 'control');
    // An approver who also holds the bulk export authority.
    const bulk = await newUser('Bella Bulk', w.domain, w.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, $4, $5, $6)', [w.company, bulk.id, ['approver'], ['export.bulk'], w.op1.id, w.op2.id]);
    exporter = await signIn(bulk, w.company);

    // Credential references for the vendor sync, as an operator would record them.
    await sql(
      `insert into portal.stock_sources (company_id, source, state, tenant_ref, secret_ref, consent_recorded_at)
       values ($1, 'graph', 'enabled', $2, $3, now())`, [w.company, tenantRef, secretRef]);

    // A request worked through to evidence, so the staff-only fields hold marker values.
    requestId = (await submit(requester, w, 'onboard', onboardAnswers(null))).id;
    await decide(approver, requestId, 'approve', 1);
    await start(tech, requestId);
    for (const task of await tasksOf(tech, requestId)) {
      try {
        await verifyTask(tech, requestId, task, 'not_applicable', { note: internalNote, evidenceRef });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
      }
    }

    // Hostile free text in places that must never carry it into the audit trail.
    await sql(
      `select portal_private.audit_write($1, $2, 'user', 'test.probe', 'company', $1, 'success', $3::jsonb)`,
      [w.company, w.tech.id, JSON.stringify({ count: 3, reason_code: 'ok', note: internalNote, secret: fakeSecret, token: fakeToken, kind: `has spaces ${fakeSecret}`, password: fakeToken })]);

    // An invitation whose token and digest have been minted.
    const email = `invitee.${marker}@${w.domain}`;
    const invitation = await api(admin, 'invitation_create', { p_ctx: admin.ctx, p_key: key(), p_payload: { email, displayName: 'Invited Person', roles: ['requester'] } });
    await providerUser('Invited Person', w.domain, email);
    await api(admin, 'invitation_ready', { p_ctx: admin.ctx, p_payload: { invitationId: invitation.id } });
    const sent = await sendInvitation(w.company, invitation.id);
    secrets.push(sent.token, ...forms(sent.digest));

    // Session material of every signed-in actor, proof tokens and idempotency keys.
    for (const actor of [requester, approver, tech, admin, auditor, control]) secrets.push(...forms(actor.handle));
    secrets.push(...forms(Buffer.from(providerBlob)), providerBlob, fakeSecret, fakeToken, secretRef, tenantRef);
    const stored = await sql<{ handle_digest: Buffer }>('select handle_digest from portal_private.sessions where provider_session_id = $1', [requester.sid]);
    for (const row of stored) secrets.push(...forms(row.handle_digest));
    const spent = await proof(requester, 'request.decide', requestId, 1, { decision: 'approve' });
    secrets.push(spent);
    const reused = key();
    secrets.push(reused);
    await api(requester, 'draft_save', { p_ctx: requester.ctx, p_key: reused, p_payload: { kind: 'onboard', answers: { firstName: 'Casey' } } }).catch(() => undefined);

    for (const [name, actor] of [['requester', requester], ['approver', approver], ['tech', tech], ['admin', admin], ['auditor', auditor]] as const) {
      await readAll(name, actor);
    }
  });

  describe('what a requester sees of the work', () => {
    it('gets no tasks, evidence or internal notes in the request, the list or the dashboard', async () => {
      const view = await detail(requester, requestId);
      expect(view.tasks).toBeNull();
      expect(view.subject).toBeNull();
      const text = JSON.stringify([view, ...(reads.get('requester') ?? []).map((r) => r.value)]);
      expect(text).not.toContain(internalNote);
      expect(text).not.toContain(evidenceRef);
      expect(text).not.toMatch(/evidenceNote|evidenceRef|blockedReason|resolvedBy/);
    });

    it('shows the technician their own evidence (the control for the check above)', async () => {
      const view = await detail(tech, requestId);
      expect(JSON.stringify(view.tasks)).toContain(internalNote);
      expect(JSON.stringify(view.tasks)).toContain(evidenceRef);
    });

    it('gives the timeline of the requester no actor names for system actions and no note text', async () => {
      const view = await detail(requester, requestId);
      expect(JSON.stringify(view.timeline)).not.toContain(internalNote);
      for (const event of view.timeline as Array<{ actorKind: string; actor: string | null }>) {
        if (event.actorKind === 'worker' || event.actorKind === 'system') expect(event.actor).toBeNull();
      }
    });

    it('keeps another requester out of the request altogether', async () => {
      const other = await signIn(w.requester2, w.company);
      expect(await tryCall(other, 'request_get', { p_ctx: other.ctx, p_request_id: requestId })).toBeUndefined();
      const list = (await api(other, 'requests_list', { p_ctx: other.ctx, p_filters: {} })) as { requests: unknown[] };
      expect(list.requests).toEqual([]);
    });
  });

  describe('audit output', () => {
    it('is closed to everyone but the auditor and an operator with the audit permission', async () => {
      for (const actor of [requester, approver, tech, admin]) expect(await tryCall(actor, 'audit_list', { p_ctx: actor.ctx, p_filters: {} })).toBeUndefined();
      expect(await tryCall(auditor, 'audit_list', { p_ctx: auditor.ctx, p_filters: {} })).toBeDefined();
    });

    it('keeps only allow-listed, short, plain detail: free text, notes, secrets and tokens are dropped', async () => {
      const list = (await api(auditor, 'audit_list', { p_ctx: auditor.ctx, p_filters: { action: 'test.probe' } })) as { events: Array<{ detail: Record<string, unknown> }> };
      expect(list.events).toHaveLength(1);
      expect(list.events[0]!.detail).toEqual({ count: 3, reason_code: 'ok' });
    });

    it('never contains the evidence notes, secret references, tokens or session material', async () => {
      const everything = JSON.stringify(reads.get('auditor'));
      for (const secret of [internalNote, evidenceRef, fakeSecret, fakeToken, secretRef, tenantRef, ...secrets]) expect(everything).not.toContain(secret);
      // The stored trail itself only ever holds the allow-listed keys.
      const keys = await sql<{ k: string }>(
        'select distinct jsonb_object_keys(detail) as k from portal.audit_events where company_id = $1', [w.company]);
      for (const { k } of keys) expect(k).not.toMatch(/secret|token|password|note|answer|email|name/i);
    });

    it('lets the auditor see names and results, but no request content', async () => {
      const list = (await api(auditor, 'audit_list', { p_ctx: auditor.ctx, p_filters: { limit: 100 } })) as { events: Array<Record<string, unknown>> };
      expect(list.events.length).toBeGreaterThan(3);
      for (const event of list.events) expect(Object.keys(event).sort()).toEqual(
        ['action', 'actor', 'actorKind', 'companyId', 'correlationId', 'detail', 'id', 'objectId', 'objectType', 'occurredAt', 'result', 'sealed']);
      expect(JSON.stringify(list)).not.toContain('Jordan');
    });
  });

  describe('exports', () => {
    const create = async (actor: Actor, kind: string) =>
      api<{ exportId: string }>(actor, 'export_create', {
        p_ctx: actor.ctx, p_key: key(), p_payload: { kind }, p_proof: await proof(actor, 'export.create', null, null, { kind }) });
    const rows = (actor: Actor, id: string) => api<{ columns: string[]; rows: unknown[][] }>(actor, 'export_rows', { p_ctx: actor.ctx, p_export_id: id });

    it('gives the auditor an audit export of fixed, plain columns with no secret or note', async () => {
      const made = await create(auditor, 'audit_csv');
      const out = await rows(auditor, made.exportId);
      expect(out.columns).toEqual(['occurred_utc', 'actor_kind', 'actor', 'action', 'object_type', 'object_id', 'result', 'correlation_id']);
      expect(out.rows.length).toBeGreaterThan(3);
      const text = JSON.stringify(out);
      for (const secret of [internalNote, evidenceRef, fakeSecret, fakeToken, secretRef, tenantRef, ...secrets]) expect(text).not.toContain(secret);
      for (const row of out.rows) expect(row).toHaveLength(out.columns.length);
    });

    it('is retrievable once, and only by the person who asked', async () => {
      const made = await create(auditor, 'audit_csv');
      const other = await signIn(w.approver, w.company);
      await expect(rows(other, made.exportId)).rejects.toMatchObject({ status: 404 });
      await rows(auditor, made.exportId);
      await expect(rows(auditor, made.exportId)).rejects.toMatchObject({ status: 404 });
    });

    it('is refused to roles without the export authority', async () => {
      for (const actor of [requester, tech, admin]) {
        for (const kind of ['audit_csv', 'requests_csv', 'stock_csv']) {
          await expect(create(actor, kind)).rejects.toMatchObject({ status: 403 });
        }
      }
      // The auditor holds the audit export only, not the request or stock exports.
      await expect(create(auditor, 'requests_csv')).rejects.toMatchObject({ status: 403 });
    });

    it('gives an approver with bulk export only reference-level request columns', async () => {
      await expect(create(approver, 'requests_csv')).rejects.toMatchObject({ status: 403 });
      const made = await create(exporter, 'requests_csv');
      const out = await rows(exporter, made.exportId);
      expect(out.columns).toEqual(['reference', 'type', 'status', 'urgent', 'submitted_utc', 'effective_utc', 'decided_utc', 'completed_utc', 'helpdesk_status']);
      const text = JSON.stringify(out);
      expect(text).not.toContain(internalNote);
      expect(text).not.toContain('Jordan');
      expect(text).not.toContain('Ellis');
    });
  });

  describe('token and secret material', () => {
    it('is not in any listing, detail or settings read of a routine role', async () => {
      for (const [role, results] of reads) {
        expect(results.length, `${role} could read something`).toBeGreaterThan(3);
        for (const { fn, value } of results) {
          const text = JSON.stringify(value);
          for (const secret of secrets) expect(text.includes(secret), `${role} ${fn} returned secret material`).toBe(false);
          // Queue readers (the approver) are staff views of a request, so only the roles below are held to it.
          if (['requester', 'admin', 'auditor'].includes(role)) expect(text.includes(internalNote), `${role} ${fn} returned an evidence note`).toBe(false);
        }
      }
    });

    it('has no key that names a token, secret, password, digest or handle in those results', async () => {
      const found: string[] = [];
      for (const [role, results] of reads) {
        for (const { fn, value } of results) {
          for (const k of keysOf(value)) if (k !== 'credentialVersion' && /token|secret|password|digest|handle|credential|cookie/i.test(k)) found.push(`${role}.${fn}.${k}`);
        }
      }
      expect(found).toEqual([]);
    });

    it('does not show the vendor tenant or credential reference to a technician or administrator', async () => {
      for (const actor of [tech, admin, requester]) {
        const view = (await tryCall(actor, 'stock_source_get', { p_ctx: actor.ctx })) as { sources: Array<Record<string, unknown>> } | undefined;
        if (view === undefined) continue;
        for (const source of view.sources) expect(source.tenantRef ?? null).toBeNull();
        expect(JSON.stringify(view)).not.toContain(secretRef);
      }
    });

    it('lists only a credential reference name, never a credential, even to the operator who manages it', async () => {
      const view = (await api(control, 'stock_source_get', { p_ctx: control.ctx })) as { sources: Array<Record<string, unknown>> };
      expect(view.sources[0]).toMatchObject({ secretRef, tenantRef });
      expect(Object.keys(view.sources[0]!).sort()).toEqual(
        ['consentRecordedAt', 'credentialVersion', 'lastErrorCode', 'lastSequence', 'lastSuccessAt', 'nextRetryAt', 'secretRef', 'source', 'state', 'tenantRef']);
    });

    it('does not list the sessions of other people, or the handle of the caller\'s own', async () => {
      const mine = (await api(requester, 'account_sessions', {})) as unknown;
      const text = JSON.stringify(mine);
      for (const actor of [approver, tech, admin, auditor]) for (const form of forms(actor.handle)) expect(text).not.toContain(form);
      for (const form of forms(requester.handle)) expect(text).not.toContain(form);
      expect(text).not.toContain(providerBlob);
    });

    it('keeps tables that hold digests and tokens closed to every API role', async () => {
      const tables = await sql<{ table_schema: string; table_name: string; grantee: string }>(
        `select table_schema, table_name, grantee from information_schema.role_table_grants
          where grantee in ('anon', 'authenticated') and table_schema in ('portal', 'portal_private')`);
      expect(tables).toEqual([]);
    });
  });

  describe('error details', () => {
    const hostile = [fakeSecret, fakeToken, `${internalNote} <script>`];

    it('never echo the values a caller sent', async () => {
      const bad = hostile[0]!;
      const attempts: Array<[Actor, string, Record<string, unknown>]> = [
        [requester, 'request_submit', { p_ctx: requester.ctx, p_key: key(), p_payload: { kind: bad, formId: bad, answers: { firstName: bad } } }],
        [requester, 'file_register', { p_ctx: requester.ctx, p_key: key(), p_payload: { requestId, displayName: bad, mime: bad, sizeBytes: bad, sha256: bad } }],
        [requester, 'requests_list', { p_ctx: requester.ctx, p_filters: { state: bad, reference: bad, scope: bad } }],
        [auditor, 'audit_list', { p_ctx: auditor.ctx, p_filters: { action: bad, result: bad, beforeId: bad, from: bad, objectId: bad } }],
        [auditor, 'export_create', { p_ctx: auditor.ctx, p_key: key(), p_payload: { kind: bad, from: bad }, p_proof: bad }],
        [tech, 'stock_import_preview', { p_ctx: tech.ctx, p_payload: { fileHash: bad, rows: [{ vendor: bad }] } }],
        [tech, 'stock_movement', { p_ctx: tech.ctx, p_key: key(), p_payload: { kind: bad, productId: bad, reason: bad }, p_proof: bad }],
        [admin, 'company_update', { p_ctx: admin.ctx, p_payload: { [bad]: bad, timeZone: bad, brandPrimary: bad }, p_expected_version: 1 }],
        [admin, 'invitation_create', { p_ctx: admin.ctx, p_key: key(), p_payload: { email: bad, displayName: bad, roles: [bad] } }],
        [admin, 'member_disable', { p_ctx: admin.ctx, p_key: key(), p_payload: { userId: bad } }],
        [control, 'stock_source_set', { p_ctx: control.ctx, p_payload: { state: bad, tenantRef: bad, secretRef: bad }, p_proof: bad }],
        [requester, 'file_authorise', { p_ctx: requester.ctx, p_file_id: randomUUID() }],
      ];
      let refused = 0;
      for (const [actor, fn, args] of attempts) {
        try {
          await api(actor, fn, args);
        } catch (error) {
          // Any failure that is not a structured API error would be a raw database message.
          expect(error, `${fn} failed with a raw database error`).toBeInstanceOf(ApiError);
          const e = error as ApiError;
          refused += 1;
          for (const value of [...hostile, bad.slice(0, 12)]) {
            expect(e.message, `${fn} echoed input in its code`).not.toContain(value);
            expect(e.detail ?? '', `${fn} echoed input in its detail`).not.toContain(value);
          }
          expect(e.code).toMatch(/^[a-z_]{3,40}$/);
          // Either a short code, or the list of {field, code} pairs a form check returns.
          const shown = e.detail ?? '';
          if (shown.startsWith('[')) {
            for (const entry of JSON.parse(shown) as Array<Record<string, string>>) {
              expect(Object.keys(entry).sort()).toEqual(['code', 'field']);
              expect(`${entry.field}${entry.code}`).toMatch(/^[A-Za-z0-9_.]+$/);
            }
          } else {
            expect(shown).toMatch(/^[A-Za-z0-9_.]{0,60}$/);
          }
        }
      }
      expect(refused).toBe(attempts.length);
    });

    it('is not written into the audit trail either', async () => {
      const rowsText = await sql<{ t: string }>(`select detail::text as t from portal.audit_events where company_id = $1`, [w.company]);
      for (const { t } of rowsText) for (const value of hostile) expect(t).not.toContain(value);
    });
  });
});
