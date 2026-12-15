// A04, A05, A06 and A22: one company's people can never read, list, count, change or even
// name another company's data, whatever identifier they send, and losing the basis for being
// in a company stops everything for that company on the very next call.
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApiError, api, closePool, expectApiError, formFor, key, listFunctions, localInDays, makeWorld, newUser, one, pool, proof,
  providerUser, rawAs, selectContext, signIn, sql, sweep, tag,
  type Actor, type FnInfo, type FormRef, type TestUser, type World,
} from '../helpers/db.ts';
import { decide, offboardAnswers, onboardAnswers, start, submit, tasksOf, type Submitted, type TaskView } from '../helpers/flows.ts';

interface Cast {
  requester: Actor;
  requester2: Actor;
  approver: Actor;
  approver2: Actor;
  tech: Actor;
  admin: Actor;
  auditor: Actor;
  op1: Actor;
  op2: Actor;
}

/** Everything one company owns that somebody else might try to name. */
interface Estate {
  form: FormRef;
  submitted: Submitted;
  approved: Submitted;
  working: Submitted;
  workingTask: TaskView;
  urgent: Submitted;
  triage: Submitted;
  triageTask: TaskView;
  draft: string;
  batch: string;
  mapping: string;
  alert: string;
  event: string;
  recon: string;
  exportId: string;
  hold: string;
  contact: string;
  invitation: string;
  change: string;
  cleanFile: string;
  storageKey: string;
  quarantineFile: string;
  quarantineKey: string;
  pendingUser: { id: string; email: string };
  binding: string;
  frozenUser: TestUser;
  recoveryCase: string;
  surname: string;
  storageObjects: string[];
}

const hex = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

async function cast(w: World): Promise<Cast> {
  const member = (u: TestUser) => signIn(u, w.company);
  const [requester, requester2, approver, approver2, tech, admin, auditor] = await Promise.all([
    member(w.requester), member(w.requester2), member(w.approver), member(w.approver2), member(w.tech), member(w.admin), member(w.auditor),
  ]);
  const op1 = await signIn(w.op1, w.company, 'control');
  const op2 = await signIn(w.op2, w.company, 'control');
  return { requester, requester2, approver, approver2, tech, admin, auditor, op1, op2 };
}

/** Builds the same kinds of object in a company through the public functions (and two fixture rows for files). */
async function estate(w: World, c: Cast): Promise<Estate> {
  const surname = `Quux${w.tag}`;
  const form = await formFor(w.company, 'onboard');

  const submitted = await submit(c.requester, w, 'onboard', onboardAnswers(w.products.bluebeam, { firstName: 'Zebedee', lastName: surname }));
  const approved = await submit(c.requester, w, 'onboard', onboardAnswers(w.products.m365, { firstName: 'Yolanda', lastName: surname }));
  await decide(c.approver, approved.id, 'approve', 1);
  // Autodesk usage is unknown, so approval isolates the line as a reconciliation item.
  const working = await submit(c.requester, w, 'onboard', onboardAnswers(w.products.autodesk, { firstName: 'Xavier', lastName: surname }));
  await decide(c.approver, working.id, 'approve', 1);
  await start(c.tech, working.id);
  const workingTask = (await tasksOf(c.tech, working.id)).find((t) => t.state === 'pending');
  if (!workingTask) throw new Error('no pending task on the started request');
  const urgent = await submit(c.requester, w, 'offboard', offboardAnswers('E1001'), { immediate: true });
  // A leaver nobody can match: fulfilment waits for a restricted identity check.
  const triage = await submit(c.requester, w, 'offboard', offboardAnswers(`nobody-${w.tag}`));
  await decide(c.approver, triage.id, 'approve', 1);
  await start(c.tech, triage.id);
  const triageTask = (await tasksOf(c.tech, triage.id)).find((t) => t.kind === 'triage');
  if (!triageTask) throw new Error('no identity task on the unresolved request');

  const draft = await api(c.requester, 'draft_save', {
    p_ctx: c.requester.ctx,
    p_payload: { formId: form.id, formVersion: form.version, answers: { firstName: 'Wilhelmina', lastName: surname } },
    p_expected_version: null,
  });
  const preview = await api(c.tech, 'stock_import_preview', {
    p_ctx: c.tech.ctx,
    p_payload: {
      fileHash: hex(`import ${w.tag}`),
      rows: [{ vendor: 'Bluebeam', sku: 'BB-COMPLETE', capacity: '100', used: '92', source: 'vendor portal', checked_at: new Date().toISOString().slice(0, 10) }],
    },
  });
  const exportToken = await proof(c.auditor, 'export.create', null, null, { kind: 'audit_csv' });
  const exported = await api(c.auditor, 'export_create', { p_ctx: c.auditor.ctx, p_key: key(), p_payload: { kind: 'audit_csv' }, p_proof: exportToken });
  const hold = await api(c.op1, 'legal_hold_place', { p_ctx: c.op1.ctx, p_payload: { scope: 'company', reasonCode: 'litigation', reference: `MAT-${w.tag}` } });
  const invitation = await api(c.admin, 'invitation_create', {
    p_ctx: c.admin.ctx, p_key: key(), p_payload: { email: `vera.visitor.${tag()}@${w.domain}`, displayName: 'Vera Visitor', roles: ['requester'] },
  });
  const change = await api(c.op1, 'control_change_propose', {
    p_ctx: c.op1.ctx, p_key: key(), p_payload: { kind: 'authority_grant', userId: w.approver2.id, authority: 'export.bulk' },
  });

  // A person whose first authenticator is still waiting for review.
  const pendingUser = await providerUser('Petra Pending', w.domain);
  await sql('select portal_fixture.profile($1, $2, $3)', [pendingUser.id, pendingUser.email, 'Petra Pending']);
  await sql(
    `insert into portal.memberships (company_id, user_id, state, created_by) values ($1, $2, 'pending_review', $3)`,
    [w.company, pendingUser.id, w.admin.id]);
  await sql(
    `insert into portal.membership_roles (company_id, user_id, role, granted_by) values ($1, $2, 'requester', $3)`,
    [w.company, pendingUser.id, w.admin.id]);
  const binding = await one<string>(
    `insert into portal_private.factor_bindings (user_id, factor_id, state, company_id)
     values ($1, gen_random_uuid(), 'pending_review', $2) returning id`,
    [pendingUser.id, w.company]);

  // A person in reviewed recovery.
  const frozenUser = await newUser('Fenella Frozen', w.domain, w.op1.id);
  await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [w.company, frozenUser.id, ['requester'], w.op1.id, w.op2.id]);
  const recoveryToken = await proof(c.op1, 'recovery.open', frozenUser.id, null, { userId: frozenUser.id });
  const recovery = await api(c.op1, 'recovery_open', { p_ctx: c.op1.ctx, p_key: key(), p_payload: { userId: frozenUser.id }, p_proof: recoveryToken });

  // Attachments need a scanner, which this file does not configure: the two file rows and
  // their stored objects are placed as fixtures (tests/db/files.test.ts drives the real path).
  const cleanFile = randomUUID();
  const storageKey = `${w.company}/requests/${approved.id}/${cleanFile}`;
  await sql(
    `insert into portal.files (company_id, id, request_id, uploader_id, display_name, mime, size_bytes, upload_sha256, sha256,
       scan_state, quarantine_key, storage_key, scanned_at, promoted_at)
     values ($1, $2, $3, $4, 'offer-letter.pdf', 'application/pdf', 1200, $5, $5, 'clean', $6, $7, now(), now())`,
    [w.company, cleanFile, approved.id, w.requester.id, Buffer.from(hex(`clean ${w.tag}`), 'hex'), `_quarantine/${randomUUID()}`, storageKey]);
  const quarantineFile = randomUUID();
  const quarantineKey = `_quarantine/${randomUUID()}`;
  await sql(
    `insert into portal.files (company_id, id, request_id, uploader_id, display_name, mime, size_bytes, upload_sha256, quarantine_key)
     values ($1, $2, $3, $4, 'passport.png', 'image/png', 900, $5, $6)`,
    [w.company, quarantineFile, approved.id, w.requester.id, Buffer.from(hex(`quarantine ${w.tag}`), 'hex'), quarantineKey]);
  const storageObjects = (await sql<{ id: string }>(
    `insert into storage.objects (bucket_id, name, metadata) values ('client-files', $1, '{"size":1200}'), ('client-files', $2, '{"size":900}') returning id`,
    [storageKey, quarantineKey])).map((r) => r.id);

  const alert = await one<string>("select id from portal.alerts where company_id = $1 and dedupe_key = $2", [w.company, `urgent:${urgent.id}`]);
  const recon = await one<string>("select id from portal.reconciliation_items where company_id = $1 and request_id = $2", [w.company, working.id]);
  const mapping = await one<string>("select id from portal.integration_mappings where company_id = $1 and state = 'approved'", [w.company]);
  const contact = await one<string>("select id from portal.company_contacts where company_id = $1 and kind = 'escalation'", [w.company]);
  // Park the company's queue so that nothing else on the shared database has work to do for
  // it while its rows are being compared; one delivery is left as a failed, retryable job.
  await sql("update portal.outbox_events set state = 'cancelled' where company_id = $1 and state = 'pending'", [w.company]);
  const event = await one<string>(
    `update portal.outbox_events set state = 'failed', last_error_code = 'smtp_unavailable'
      where id = (select id from portal.outbox_events where company_id = $1 and kind = 'notify.email' order by seq limit 1)
      returning id`,
    [w.company]);
  for (const [name, value] of Object.entries({ alert, recon, mapping, contact, event })) {
    if (!value) throw new Error(`fixture has no ${name}`);
  }
  return {
    form, submitted, approved, working, workingTask, urgent, triage, triageTask, draft: draft.draftId, batch: preview.batchId, mapping, alert, event,
    recon, exportId: exported.exportId, hold: hold.id, contact, invitation: invitation.id, change: change.id, cleanFile, storageKey,
    quarantineFile, quarantineKey, pendingUser, binding, frozenUser, recoveryCase: recovery.caseId, surname, storageObjects,
  };
}

/** A digest of every row a company owns, table by table. */
async function fingerprint(w: World, e: Estate): Promise<Record<string, string>> {
  const tables = await sql<{ t: string }>(
    `select c.relname as t from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       join pg_attribute a on a.attrelid = c.oid and a.attname = 'company_id' and not a.attisdropped
      where n.nspname = 'portal' and c.relkind = 'r' order by 1`);
  const out: Record<string, string> = {};
  for (const { t } of tables) {
    out[t] = await one<string>(
      `select count(*) || ':' || md5(coalesce(string_agg(md5(x::text), '' order by md5(x::text)), '')) from portal.${t} x where x.company_id = $1`,
      [w.company]);
  }
  out.company = await one<string>('select md5(c::text) from portal.companies c where c.id = $1', [w.company]);
  const people = [w.requester.id, w.requester2.id, w.approver.id, w.approver2.id, w.tech.id, w.admin.id, w.auditor.id, e.pendingUser.id, e.frozenUser.id];
  out.security = await one<string>(
    "select md5(string_agg(us::text, '' order by us.user_id)) from portal_private.user_security us where us.user_id = any($1::uuid[])", [people]);
  out.bindings = await one<string>(
    "select md5(string_agg(fb::text, '' order by fb.id)) from portal_private.factor_bindings fb where fb.user_id = any($1::uuid[])", [people]);
  out.recovery = await one<string>(
    "select md5(coalesce(string_agg(rc::text, '' order by rc.id), '')) from portal_private.recovery_cases rc where rc.company_id = $1", [w.company]);
  out.sessions = await one<string>(
    "select count(*) filter (where s.revoked_at is not null)::text from portal_private.sessions s where s.user_id = any($1::uuid[])", [people]);
  out.storage = await one<string>(
    "select md5(string_agg(o.id::text || o.name, '' order by o.id)) from storage.objects o where o.id = any($1::uuid[])", [e.storageObjects]);
  return out;
}

async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'allowed';
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return [error.status, error.code, error.detail].filter((part) => part !== null && part !== '').join(' ');
  }
}

let a: World;
let b: World;
let A: Cast;
let B: Cast;
let mine: Estate;
let theirs: Estate;
let apiFunctions: FnInfo[];

beforeAll(async () => {
  [a, b] = await Promise.all([makeWorld(), makeWorld()]);
  [A, B] = await Promise.all([cast(a), cast(b)]);
  // One requester in the first company may look people up in its own directory.
  await sql('select portal_fixture.member($1, $2, $3, $4, $5, $6)', [a.company, a.requester2.id, ['requester'], ['employee.directory.read'], a.op1.id, a.op2.id]);
  mine = await estate(a, A);
  theirs = await estate(b, B);
  apiFunctions = await listFunctions('api');
});

afterAll(async () => {
  const objects = [...(mine?.storageObjects ?? []), ...(theirs?.storageObjects ?? [])];
  if (objects.length > 0) {
    const client = await pool().connect();
    try {
      await client.query('begin');
      await client.query("set local storage.allow_delete_query = 'true'");
      await client.query('delete from storage.objects where id = any($1::uuid[])', [objects]);
      await client.query('commit');
    } finally {
      client.release();
    }
  }
  await closePool();
});

describe('A04 A06 the company named by the browser can only make a call fail', () => {
  it('every function that takes a context refuses another company\'s id, whoever asks', async () => {
    const scoped = apiFunctions.filter((f) => f.args.includes('p_ctx'));
    expect(scoped.length).toBeGreaterThan(90);
    for (const actor of [A.requester, A.approver, A.tech, A.admin, A.auditor, A.op1]) {
      const results = await sweep('authenticated', actor.claims, scoped, { p_ctx: { companyId: b.company, contextVersion: 1 } });
      expect(results.filter((r) => r.status !== 409 || r.code !== 'stale_context')).toEqual([]);
    }
  });

  it('a context without a company, with a wrong version or with extra claims is refused the same way', async () => {
    const scoped = apiFunctions.filter((f) => f.args.includes('p_ctx'));
    const variants: unknown[] = [
      {}, { contextVersion: 1 }, { companyId: a.company, contextVersion: 2 }, { companyId: a.company, contextVersion: '1 or 1=1' },
      { companyId: `${a.company}' or '1'='1`, contextVersion: 1 }, { companyId: [a.company, b.company], contextVersion: 1 }, { companyId: null, contextVersion: null },
    ];
    for (const ctx of variants) {
      const results = await sweep('authenticated', A.approver.claims, scoped, { p_ctx: ctx });
      expect(results.filter((r) => r.status !== 409 || r.code !== 'stale_context')).toEqual([]);
    }
  });
});

describe('A04 A06 context version is mandatory', () => {
  // SUSPECTED SQL DEFECT: portal_private.company_ctx() lets { companyId: <own company> } without a
  // contextVersion through, because `NULL !~ regex` is NULL (not true) and `<>` against NULL is NULL.
  // Expected 409 stale_context on every function taking p_ctx; observed: they run (200 or 403/422).
  it('a context with the right company but no contextVersion is refused as stale', async () => {
    const scoped = apiFunctions.filter((f) => f.args.includes('p_ctx'));
    const results = await sweep('authenticated', A.approver.claims, scoped, { p_ctx: { companyId: a.company } });
    expect(results.filter((r) => r.status !== 409 || r.code !== 'stale_context')).toEqual([]);
  });
});

describe('A04 identifiers of another company resolve to nothing', () => {
  interface Probe {
    name: string;
    expected?: string;
    run: () => Promise<unknown>;
  }
  const ctxOf = (actor: Actor) => ({ p_ctx: actor.ctx });
  const withProof = async (actor: Actor, fn: string, action: string, objectId: string | null, revision: number | null, content: unknown, payload: Record<string, unknown>, keyed = true) =>
    api(actor, fn, { ...ctxOf(actor), ...(keyed ? { p_key: key() } : {}), p_payload: payload, p_proof: await proof(actor, action, objectId, revision, content) });
  const call = (actor: Actor, fn: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    api(actor, fn, { ...ctxOf(actor), p_payload: payload, ...extra });
  const keyed = (actor: Actor, fn: string, payload: Record<string, unknown>) => call(actor, fn, payload, { p_key: key() });

  const probes = (): Probe[] => {
    const t = theirs;
    const submitBase = (form: FormRef, answers: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      ({ kind: form.kind, formId: form.id, formVersion: form.version, effectiveLocal: localInDays(7), answers, ...extra });
    return [
      // Requests: reading
      { name: 'approver reads their request', run: () => api(A.approver, 'request_get', { ...ctxOf(A.approver), p_request_id: t.submitted.id }) },
      { name: 'requester reads their request', run: () => api(A.requester, 'request_get', { ...ctxOf(A.requester), p_request_id: t.submitted.id }) },
      { name: 'technician reads their work', run: () => api(A.tech, 'request_get', { ...ctxOf(A.tech), p_request_id: t.working.id }) },
      { name: 'operator reads their request', run: () => api(A.op1, 'request_get', { ...ctxOf(A.op1), p_request_id: t.working.id }) },
      // Requests: every transition
      { name: 'approve', run: () => withProof(A.approver, 'request_decide', 'request.decide', t.submitted.id, 1, { decision: 'approve' }, { requestId: t.submitted.id, decision: 'approve', revision: 1 }) },
      { name: 'reject', run: () => withProof(A.approver, 'request_decide', 'request.decide', t.submitted.id, 1, { decision: 'reject' }, { requestId: t.submitted.id, decision: 'reject', revision: 1, reason: 'Not ours' }) },
      { name: 'acknowledge', run: () => call(A.tech, 'request_acknowledge', { requestId: t.urgent.id }) },
      { name: 'start', run: () => keyed(A.tech, 'request_start', { requestId: t.approved.id }) },
      { name: 'verify task', run: () => keyed(A.tech, 'request_verify_task', { requestId: t.working.id, taskId: t.workingTask.id, outcome: 'done', expectedVersion: t.workingTask.version, evidenceRef: 'CHK-1' }) },
      { name: 'verify their task on our request', run: () => keyed(A.tech, 'request_verify_task', { requestId: mine.working.id, taskId: t.workingTask.id, outcome: 'done', expectedVersion: t.workingTask.version, evidenceRef: 'CHK-1' }) },
      { name: 'verify our task on their request', run: () => keyed(A.tech, 'request_verify_task', { requestId: t.working.id, taskId: mine.workingTask.id, outcome: 'done', expectedVersion: mine.workingTask.version, evidenceRef: 'CHK-1' }) },
      { name: 'sign off task', run: () => withProof(A.approver, 'request_task_signoff', 'request.task_signoff', t.workingTask.id, null, { taskId: t.workingTask.id }, { requestId: t.working.id, taskId: t.workingTask.id }, false) },
      { name: 'retry stock', run: () => call(A.tech, 'request_stock_retry', { requestId: t.working.id }) },
      { name: 'revise', run: () => keyed(A.requester, 'request_revise', { requestId: t.submitted.id, expectedRevision: 1, ...submitBase(mine.form, onboardAnswers(null)) }) },
      { name: 'cancel as requester', run: () => keyed(A.requester, 'request_cancel', { requestId: t.submitted.id, reasonCode: 'duplicate' }) },
      { name: 'cancel as approver', run: () => keyed(A.approver, 'request_cancel', { requestId: t.approved.id, reasonCode: 'duplicate' }) },
      { name: 'cancel review', run: () => withProof(A.approver, 'request_cancel_review', 'request.cancel_review', t.working.id, 1, { decision: 'confirm' }, { requestId: t.working.id, decision: 'confirm' }) },
      { name: 'complete', run: () => keyed(A.tech, 'request_complete', { requestId: t.working.id }) },
      { name: 'link ticket by hand', run: () => keyed(A.tech, 'ticket_link_manual', { requestId: t.working.id, externalRef: 'HD-9001', evidenceRef: 'CALL-1' }) },
      { name: 'authorise ticket retry', run: () => keyed(A.tech, 'ticket_retry', { requestId: t.working.id, confirmNoTicket: true, evidenceRef: 'CALL-1' }) },
      // Submissions that point at their form, product, person or draft
      { name: 'submit on their form', run: () => keyed(A.requester, 'request_submit', submitBase(t.form, onboardAnswers(null))) },
      { name: 'submit with their product', expected: '422 validation', run: () => keyed(A.requester, 'request_submit', submitBase(mine.form, onboardAnswers(b.products.bluebeam))) },
      {
        name: 'submit about their employee', expected: '422 validation',
        run: async () => keyed(A.requester2, 'request_submit', submitBase(await formFor(a.company, 'offboard'), offboardAnswers(b.employees.maya))),
      },
      { name: 'resolve an identity to their employee', expected: '422 validation employeeId', run: () => keyed(A.tech, 'request_verify_task', { requestId: mine.triage.id, taskId: mine.triageTask.id, outcome: 'done', expectedVersion: mine.triageTask.version, employeeId: b.employees.maya, evidenceRef: 'ID-1' }) },
      // Drafts
      { name: 'read draft', run: () => api(A.requester, 'draft_get', { ...ctxOf(A.requester), p_draft_id: t.draft }) },
      { name: 'delete draft', run: () => call(A.requester, 'draft_delete', { draftId: t.draft }) },
      { name: 'overwrite draft', run: () => call(A.requester, 'draft_save', { draftId: t.draft, formId: mine.form.id, formVersion: mine.form.version, answers: {} }, { p_expected_version: 1 }) },
      { name: 'draft on their form', run: () => call(A.requester, 'draft_save', { formId: t.form.id, formVersion: t.form.version, answers: {} }, { p_expected_version: null }) },
      // Forms
      { name: 'read form as requester', run: () => api(A.requester, 'form_get', { ...ctxOf(A.requester), p_form_id: t.form.id, p_version: null }) },
      { name: 'read form as administrator', run: () => api(A.admin, 'form_get', { ...ctxOf(A.admin), p_form_id: t.form.id, p_version: 1 }) },
      { name: 'save form draft', run: () => call(A.admin, 'form_draft_save', { formId: t.form.id, schema: { sections: [] }, note: 'x' }, { p_expected_version: null }) },
      { name: 'publish form', run: () => withProof(A.admin, 'form_publish', 'form.publish', t.form.id, 2, { schemaHash: hex('x') }, { formId: t.form.id, version: 2 }) },
      { name: 'roll form back', run: () => call(A.admin, 'form_rollback_draft', { formId: t.form.id, fromVersion: 1 }) },
      { name: 'discard form draft', run: () => call(A.admin, 'form_draft_discard', { formId: t.form.id }) },
      // Catalogue, directory and stock
      { name: 'edit product', run: () => call(A.admin, 'product_upsert', { id: b.products.bluebeam, name: 'Renamed', category: 'bluebeam', model: 'seat' }, { p_expected_version: 1 }) },
      { name: 'stock detail', run: () => api(A.tech, 'stock_detail', { ...ctxOf(A.tech), p_product_id: b.products.bluebeam }) },
      { name: 'stock movement', run: () => { const p = { kind: 'verify', productId: b.products.bluebeam, expectedVersion: 1 }; return withProof(A.tech, 'stock_movement', 'stock.movement', b.products.bluebeam, null, p, p); } },
      { name: 'name their employee as a seat holder', run: async () => {
        const version = await one<number>('select version from portal.stock where company_id = $1 and product_id = $2', [a.company, a.products.m365]);
        const p = { kind: 'link_existing', productId: a.products.m365, employeeId: b.employees.liam, expectedVersion: version, reason: 'Cross-company holder' };
        return withProof(A.tech, 'stock_movement', 'stock.movement', a.products.m365, null, p, p);
      } },
      { name: 'stock refresh', run: () => call(A.tech, 'stock_refresh', { productId: b.products.m365 }) },
      { name: 'link product to vendor source', run: () => call(A.op1, 'product_source_set', { productId: b.products.m365, source: 'manual' }, { p_expected_version: 1 }) },
      { name: 'edit employee', run: () => call(A.tech, 'employee_upsert', { id: b.employees.maya, employeeRef: 'E1001', givenName: 'Maya', familyName: 'Renamed' }, { p_expected_version: 1 }) },
      { name: 'confirm their import', run: () => withProof(A.tech, 'stock_import_confirm', 'stock.import_confirm', t.batch, null, { batchId: t.batch }, { batchId: t.batch }) },
      // Helpdesk destination, reconciliation, alerts, jobs
      { name: 'approve mapping', run: () => withProof(A.op2, 'mapping_review', 'mapping.review', t.mapping, 1, { decision: 'approve' }, { mappingId: t.mapping, decision: 'approve' }) },
      { name: 'revoke mapping', run: () => call(A.op1, 'mapping_revoke', { mappingId: t.mapping }) },
      { name: 'check mapping', run: () => call(A.op1, 'mapping_check', { mappingId: t.mapping }) },
      { name: 'claim reconciliation item', run: () => call(A.tech, 'reconciliation_claim', { itemId: t.recon }) },
      { name: 'resolve reconciliation item', run: () => call(A.tech, 'reconciliation_resolve', { itemId: t.recon, resolution: 'confirmed', evidenceRef: 'EV-1' }) },
      { name: 'acknowledge alert', run: () => call(A.tech, 'alert_update', { alertId: t.alert, action: 'acknowledge' }) },
      { name: 'resolve alert as operator', run: () => call(A.op1, 'alert_update', { alertId: t.alert, action: 'resolve' }) },
      { name: 'retry job', run: () => call(A.op1, 'job_retry', { eventId: t.event }) },
      // Files
      { name: 'attach to their request', run: () => keyed(A.requester, 'file_register', { requestId: t.submitted.id, displayName: 'note.pdf', mime: 'application/pdf', sizeBytes: 10, sha256: hex('note') }) },
      { name: 'download their file as requester', run: () => api(A.requester, 'file_authorise', { ...ctxOf(A.requester), p_file_id: t.cleanFile }) },
      { name: 'download their file as technician', run: () => api(A.tech, 'file_authorise', { ...ctxOf(A.tech), p_file_id: t.cleanFile }) },
      { name: 'download their file as approver', run: () => api(A.approver, 'file_authorise', { ...ctxOf(A.approver), p_file_id: t.cleanFile }) },
      { name: 'mark their upload finished', run: () => call(A.requester, 'file_uploaded', { fileId: t.quarantineFile }) },
      { name: 'discard their upload', run: () => call(A.requester, 'file_discard', { fileId: t.quarantineFile }) },
      { name: 'report their file as damaged', run: () => call(A.tech, 'file_integrity_report', { fileId: t.cleanFile }) },
      // Exports, retention, holds
      { name: 'collect their export', run: () => api(A.auditor, 'export_rows', { ...ctxOf(A.auditor), p_export_id: t.exportId }) },
      { name: 'release their hold', run: () => withProof(A.op2, 'legal_hold_release', 'legal_hold.release', t.hold, null, { holdId: t.hold }, { holdId: t.hold }, false) },
      { name: 'hold their request', run: () => call(A.op1, 'legal_hold_place', { scope: 'request', objectId: t.submitted.id, reasonCode: 'litigation' }) },
      { name: 'hold their employee', run: () => call(A.op1, 'legal_hold_place', { scope: 'employee', objectId: b.employees.maya, reasonCode: 'litigation' }) },
      // Company record
      { name: 'verify their contact', run: () => withProof(A.op2, 'contact_verify', 'contact.verify', t.contact, null, { contactId: t.contact }, { contactId: t.contact }, false) },
      { name: 'remove their contact', run: () => call(A.op1, 'contact_remove', { contactId: t.contact }) },
      { name: 'verify their domain', run: () => withProof(A.op2, 'domain_verify', 'domain.verify', a.company, null, { domain: b.domain, method: 'dns_txt' }, { domain: b.domain, method: 'dns_txt' }, false) },
      { name: 'remove their domain', run: () => call(A.op1, 'domain_remove', { domain: b.domain }) },
      // People
      { name: 'queue their invitation', run: () => call(A.admin, 'invitation_ready', { invitationId: t.invitation }) },
      { name: 'reissue their invitation', run: () => keyed(A.admin, 'invitation_reissue', { invitationId: t.invitation }) },
      { name: 'revoke their invitation', run: () => call(A.admin, 'invitation_revoke', { invitationId: t.invitation }) },
      { name: 'review their invitation', run: () => withProof(A.op2, 'invitation_review', 'invitation.review', t.invitation, null, { decision: 'approve' }, { invitationId: t.invitation, decision: 'approve' }) },
      { name: 'disable their member', run: () => keyed(A.admin, 'member_disable', { userId: b.requester.id }) },
      { name: 'disable their member as operator', run: () => keyed(A.op1, 'member_disable', { userId: b.admin.id }) },
      { name: 'revoke their role', run: () => keyed(A.op1, 'member_role_revoke', { userId: b.approver.id, role: 'approver' }) },
      { name: 'grant an authority to their member', run: () => keyed(A.op1, 'control_change_propose', { kind: 'authority_grant', userId: b.approver.id, authority: 'export.bulk' }) },
      { name: 'grant a role to their member', run: () => keyed(A.op1, 'control_change_propose', { kind: 'role_grant', userId: b.requester.id, roles: ['approver'] }) },
      { name: 'review their control change', run: () => withProof(A.op2, 'control_change_review', 'control_change.review', t.change, null, { decision: 'approve' }, { changeId: t.change, decision: 'approve' }) },
      { name: 'approve their authenticator as administrator', run: () => withProof(A.admin, 'identity_review_decide', 'identity.review', t.binding, null, { decision: 'approve' }, { bindingId: t.binding, decision: 'approve', channel: 'in_person', reference: 'DESK' }) },
      { name: 'approve their authenticator as operator', run: () => withProof(A.op1, 'identity_review_decide', 'identity.review', t.binding, null, { decision: 'approve' }, { bindingId: t.binding, decision: 'approve', channel: 'in_person', reference: 'DESK' }) },
      { name: 'reject their authenticator', run: () => withProof(A.op1, 'identity_review_decide', 'identity.review', t.binding, null, { decision: 'reject' }, { bindingId: t.binding, decision: 'reject' }) },
      { name: 'open recovery for their member', run: () => withProof(A.op1, 'recovery_open', 'recovery.open', b.requester.id, null, { userId: b.requester.id }, { userId: b.requester.id }) },
      { name: 'verify their recovery case', run: () => keyed(A.op2, 'recovery_verify', { caseId: t.recoveryCase, channel: 'phone_on_file' }) },
    ];
  };

  it('every read and write that names their object is refused, and nothing of theirs changes', async () => {
    const before = await fingerprint(b, theirs);
    const list = probes();
    expect(list.length).toBeGreaterThan(70);
    const wrong: Array<{ name: string; expected: string; got: string }> = [];
    for (const probe of list) {
      const expected = probe.expected ?? '404 not_found';
      const got = await outcome(probe.run);
      if (!(got === expected || (expected === '422 validation' && got.startsWith('422 validation')))) wrong.push({ name: probe.name, expected, got });
    }
    expect(wrong).toEqual([]);
    expect(await fingerprint(b, theirs)).toEqual(before);
    // The draft named in a foreign submission is still there, and nothing of ours points at them.
    expect(await one<number>('select count(*)::int from portal.drafts where company_id = $1 and id = $2', [b.company, theirs.draft])).toBe(1);
    expect(await one<number>(
      'select count(*)::int from portal.legal_holds where company_id = $1 and object_id = any($2::uuid[])', [a.company, [theirs.submitted.id, b.employees.maya]])).toBe(0);
    expect(await one<number>(
      'select count(*)::int from portal.assignments where company_id = $1 and employee_id = $2', [a.company, b.employees.liam])).toBe(0);
  });

  it('the validation answer for their product or person is the one a made-up id gets', async () => {
    const form = mine.form;
    const base = { kind: 'onboard', formId: form.id, formVersion: form.version, effectiveLocal: localInDays(7) };
    const real = await expectApiError(
      api(A.requester, 'request_submit', { p_ctx: A.requester.ctx, p_key: key(), p_payload: { ...base, answers: onboardAnswers(b.products.bluebeam) } }), 422, 'validation');
    const invented = await expectApiError(
      api(A.requester, 'request_submit', { p_ctx: A.requester.ctx, p_key: key(), p_payload: { ...base, answers: onboardAnswers(randomUUID()) } }), 422, 'validation');
    expect(real.detail).toBe(invented.detail);
    const offboard = await formFor(a.company, 'offboard');
    const leaver = (employeeId: string) => api(A.requester2, 'request_submit', {
      p_ctx: A.requester2.ctx, p_key: key(),
      p_payload: { kind: 'offboard', formId: offboard.id, formVersion: offboard.version, effectiveLocal: localInDays(7), answers: offboardAnswers(employeeId) },
    });
    const theirPerson = await expectApiError(leaver(b.employees.maya), 422, 'validation');
    const nobody = await expectApiError(leaver(randomUUID()), 422, 'validation');
    expect(theirPerson.detail).toBe(nobody.detail);
    // The same requester can name a person in their own directory.
    expect((await leaver(a.employees.priya)).state).toBe('submitted');
  });

  it('the same calls work for the people the objects belong to', async () => {
    const t = theirs;
    expect((await api(B.approver, 'request_get', { p_ctx: B.approver.ctx, p_request_id: t.submitted.id })).request.id).toBe(t.submitted.id);
    expect((await api(B.requester, 'draft_get', { p_ctx: B.requester.ctx, p_draft_id: t.draft })).draftId).toBe(t.draft);
    expect((await api(B.requester, 'form_get', { p_ctx: B.requester.ctx, p_form_id: t.form.id, p_version: null })).form.id).toBe(t.form.id);
    expect((await api(B.tech, 'stock_detail', { p_ctx: B.tech.ctx, p_product_id: b.products.bluebeam })).product.id).toBe(b.products.bluebeam);
    expect((await api(B.requester, 'file_authorise', { p_ctx: B.requester.ctx, p_file_id: t.cleanFile })).storageKey).toBe(t.storageKey);
    expect((await api(B.op1, 'mapping_check', { p_ctx: B.op1.ctx, p_payload: { mappingId: t.mapping } })).mappingId).toBe(t.mapping);
    expect((await api(B.tech, 'reconciliation_claim', { p_ctx: B.tech.ctx, p_payload: { itemId: t.recon } })).ownedByMe).toBe(true);
    expect((await api(B.op1, 'job_retry', { p_ctx: B.op1.ctx, p_payload: { eventId: t.event } })).state).toBe('pending');
    await sql("update portal.outbox_events set state = 'cancelled' where id = $1", [t.event]);
    expect((await api(B.auditor, 'export_rows', { p_ctx: B.auditor.ctx, p_export_id: t.exportId })).exportId).toBe(t.exportId);
    expect((await api(B.tech, 'request_acknowledge', { p_ctx: B.tech.ctx, p_payload: { requestId: t.urgent.id } })).id).toBe(t.urgent.id);
    const recoveryList = await api(B.op1, 'recovery_list', { p_ctx: B.op1.ctx });
    expect(recoveryList.cases.map((x: { caseId: string }) => x.caseId)).toEqual([t.recoveryCase]);
  });
});

describe('A04 lists, searches, counts and exports stay inside the company', () => {
  const needles = (): string[] => {
    const t = theirs;
    return [
      b.company, b.tag, b.domain, t.surname,
      b.requester.id, b.requester2.id, b.approver.id, b.approver2.id, b.tech.id, b.tech2.id, b.admin.id, b.auditor.id, b.op1.id, b.op2.id,
      ...Object.values(b.products), ...Object.values(b.employees),
      t.submitted.id, t.approved.id, t.working.id, t.urgent.id, t.triage.id, t.workingTask.id, t.draft, t.form.id, t.batch, t.mapping, t.alert, t.event,
      t.recon, t.exportId, t.hold, t.contact, t.invitation, t.change, t.cleanFile, t.quarantineFile, t.pendingUser.id, t.binding, t.frozenUser.id, t.recoveryCase,
    ];
  };

  const views = (): Array<[string, Actor, string, Record<string, unknown>]> => {
    const ctx = (x: Actor) => ({ p_ctx: x.ctx });
    const out: Array<[string, Actor, string, Record<string, unknown>]> = [];
    for (const [who, actor] of Object.entries(A) as Array<[string, Actor]>) {
      out.push([who, actor, 'me', {}], [who, actor, 'contexts', {}], [who, actor, 'account_sessions', {}], [who, actor, 'dashboard', ctx(actor)]);
      out.push([who, actor, 'alerts_list', { ...ctx(actor), p_filters: {} }], [who, actor, 'reconciliation_list', { ...ctx(actor), p_filters: {} }]);
    }
    for (const who of ['requester', 'approver', 'tech', 'op1'] as const) {
      const actor = A[who];
      if (who !== 'op1') {
        for (const scope of ['all', 'mine', 'awaiting_me', 'open']) out.push([who, actor, 'requests_list', { ...ctx(actor), p_filters: { scope, limit: 50 } }]);
        out.push([who, actor, 'requests_list', { ...ctx(actor), p_filters: { reference: theirs.submitted.reference } }]);
        out.push([who, actor, 'forms_list', ctx(actor)], [who, actor, 'stock_list', ctx(actor)]);
      }
      out.push([who, actor, 'products_list', { ...ctx(actor), p_include_inactive: true }]);
    }
    out.push(
      ['requester', A.requester, 'drafts_list', ctx(A.requester)],
      ['requester', A.requester, 'form_get', { ...ctx(A.requester), p_form_id: mine.form.id, p_version: null }],
      ['tech', A.tech, 'stock_detail', { ...ctx(A.tech), p_product_id: a.products.bluebeam }],
      ['tech', A.tech, 'stock_source_get', ctx(A.tech)],
      ['tech', A.tech, 'request_get', { ...ctx(A.tech), p_request_id: mine.working.id }],
      ['approver', A.approver, 'request_get', { ...ctx(A.approver), p_request_id: mine.submitted.id }],
      ['admin', A.admin, 'company_get', ctx(A.admin)], ['admin', A.admin, 'members_list', ctx(A.admin)],
      ['admin', A.admin, 'invitations_list', ctx(A.admin)], ['admin', A.admin, 'contacts_list', ctx(A.admin)],
      ['admin', A.admin, 'identity_reviews_list', ctx(A.admin)], ['admin', A.admin, 'forms_list', ctx(A.admin)],
      ['admin', A.admin, 'retention_get', ctx(A.admin)], ['admin', A.admin, 'products_list', { ...ctx(A.admin), p_include_inactive: true }],
      ['auditor', A.auditor, 'audit_list', { ...ctx(A.auditor), p_filters: { limit: 100 } }],
      ['auditor', A.auditor, 'audit_list', { ...ctx(A.auditor), p_filters: { objectId: theirs.submitted.id } }],
      ['auditor', A.auditor, 'audit_list', { ...ctx(A.auditor), p_filters: { actorId: b.requester.id } }],
      ['auditor', A.auditor, 'audit_list', { ...ctx(A.auditor), p_filters: { companyId: b.company } }],
      ['auditor', A.auditor, 'audit_verify', ctx(A.auditor)],
      ['op1', A.op1, 'company_get', ctx(A.op1)], ['op1', A.op1, 'members_list', ctx(A.op1)], ['op1', A.op1, 'invitations_list', ctx(A.op1)],
      ['op1', A.op1, 'contacts_list', ctx(A.op1)], ['op1', A.op1, 'mappings_list', ctx(A.op1)],
      ['op1', A.op1, 'jobs_list', { ...ctx(A.op1), p_filters: { limit: 100 } }], ['op1', A.op1, 'control_changes_list', ctx(A.op1)],
      ['op1', A.op1, 'identity_reviews_list', ctx(A.op1)], ['op1', A.op1, 'recovery_list', ctx(A.op1)],
      ['op1', A.op1, 'retention_get', ctx(A.op1)], ['op1', A.op1, 'stock_source_get', ctx(A.op1)],
      ['op1', A.op1, 'audit_list', { ...ctx(A.op1), p_filters: { limit: 100 } }],
    );
    return out;
  };

  it('nothing any role can list or open mentions the other company', async () => {
    const forbidden = needles();
    const leaks: string[] = [];
    let answered = 0;
    for (const [who, actor, fn, args] of views()) {
      let text: string;
      try {
        text = JSON.stringify(await api(actor, fn, args));
        answered += 1;
      } catch (error) {
        // A role without the permission is simply refused; that is not a leak either.
        if (error instanceof ApiError && error.status === 403 && error.code === 'forbidden') continue;
        throw new Error(`${who} ${fn}: ${String(error)}`, { cause: error });
      }
      for (const needle of forbidden) {
        if (text.includes(needle)) leaks.push(`${who} ${fn} shows ${needle}`);
      }
    }
    expect(leaks).toEqual([]);
    expect(answered).toBeGreaterThan(70);
  });

  it('the same views do show the company\'s own records, so the comparison above is not empty', async () => {
    const queue = await api(A.approver, 'requests_list', { p_ctx: A.approver.ctx, p_filters: { limit: 50 } });
    const ownRequests = await one<number>('select count(*)::int from portal.requests where company_id = $1', [a.company]);
    expect(queue.requests).toHaveLength(ownRequests);
    expect(queue.requests.map((r: { id: string }) => r.id)).toContain(mine.submitted.id);
    expect(JSON.stringify(await api(A.admin, 'members_list', { p_ctx: A.admin.ctx }))).toContain(a.requester.id);
    expect(JSON.stringify(await api(A.op1, 'jobs_list', { p_ctx: A.op1.ctx, p_filters: { limit: 100 } }))).toContain(mine.event);
    const audit = await api(A.auditor, 'audit_list', { p_ctx: A.auditor.ctx, p_filters: { limit: 100 } });
    expect(audit.events.length).toBeGreaterThan(10);
    expect(new Set(audit.events.map((e: { companyId: string }) => e.companyId))).toEqual(new Set([a.company]));
  });

  it('counts are the company\'s own counts', async () => {
    // The other company gets many more open requests; none of our numbers may move.
    const openBefore = (await api(A.approver, 'dashboard', { p_ctx: A.approver.ctx })).counts;
    const theirOpenBefore = (await api(B.approver, 'dashboard', { p_ctx: B.approver.ctx })).counts.open;
    const jobsBefore = (await api(A.op1, 'jobs_list', { p_ctx: A.op1.ctx, p_filters: {} })).counts;
    for (let i = 0; i < 6; i += 1) {
      await submit(B.requester2, b, 'onboard', onboardAnswers(null, { firstName: `Extra${i}`, lastName: theirs.surname }));
    }
    await sql("update portal.outbox_events set state = 'cancelled' where company_id = $1 and state = 'pending'", [b.company]);
    expect((await api(A.approver, 'dashboard', { p_ctx: A.approver.ctx })).counts).toEqual(openBefore);
    expect((await api(A.op1, 'jobs_list', { p_ctx: A.op1.ctx, p_filters: {} })).counts).toEqual(jobsBefore);
    const own = await one<{ open: number; urgent: number }>(
      `select json_build_object(
         'open', count(*) filter (where state in ('submitted', 'approved', 'in_progress', 'cancellation_review')),
         'urgent', count(*) filter (where urgent and state in ('submitted', 'approved', 'in_progress')))
       from portal.requests where company_id = $1`, [a.company]);
    expect(openBefore.open).toBe(own.open);
    expect(openBefore.urgentOpen).toBe(own.urgent);
    const theirOpen = (await api(B.approver, 'dashboard', { p_ctx: B.approver.ctx })).counts.open;
    expect(theirOpen - theirOpenBefore).toBe(6);
  });

  it('directory search never completes a name from the other company', async () => {
    // Both companies employ a Maya Thornton; each side finds only its own record.
    const ours = await api(A.tech, 'employees_search', { p_ctx: A.tech.ctx, p_query: 'thornton' });
    expect(ours.employees.map((e: { id: string }) => e.id)).toEqual([a.employees.maya]);
    await sql(
      'select portal_fixture.employee($1, $2, $3, $4, $5, $6, $7)',
      [b.company, 'E7777', 'Ulrika', theirs.surname, `ulrika@${b.domain}`, 'Partner', 'Board']);
    for (const query of [theirs.surname, 'ulrika', 'E7777', b.domain, b.tag, 'ulr', '%%', '__']) {
      const found = await api(A.tech, 'employees_search', { p_ctx: A.tech.ctx, p_query: query });
      expect(found.employees.filter((e: { workEmail: string | null }) => !(e.workEmail ?? `@${a.domain}`).endsWith(`@${a.domain}`))).toEqual([]);
      expect(JSON.stringify(found)).not.toContain(theirs.surname);
    }
    expect((await api(B.tech, 'employees_search', { p_ctx: B.tech.ctx, p_query: 'ulrika' })).employees).toHaveLength(1);
    // A reference that exists in the other company only resolves to nobody here.
    const r = await submit(A.requester, a, 'offboard', offboardAnswers('E7777'));
    expect(await one<boolean>('select subject_unresolved from portal.requests where id = $1', [r.id])).toBe(true);
    expect(await one<string | null>('select subject_employee_id from portal.requests where id = $1', [r.id])).toBeNull();
  });

  it('an export contains the exporting company\'s rows only', async () => {
    const token = await proof(A.auditor, 'export.create', null, null, { kind: 'audit_csv' });
    const created = await api(A.auditor, 'export_create', { p_ctx: A.auditor.ctx, p_key: key(), p_payload: { kind: 'audit_csv' }, p_proof: token });
    const rows = await api(A.auditor, 'export_rows', { p_ctx: A.auditor.ctx, p_export_id: created.exportId });
    expect(rows.rows.length).toBeGreaterThan(10);
    const text = JSON.stringify(rows);
    for (const needle of needles()) expect(text.includes(needle)).toBe(false);
    const expected = await one<number>(
      `select count(*)::int from portal.audit_events e, portal.export_jobs j
        where e.company_id = $1 and j.id = $2 and e.occurred_at >= (j.filters ->> 'from')::timestamptz
          and e.occurred_at < (j.filters ->> 'to')::timestamptz`, [a.company, created.exportId]);
    expect(rows.rows.length).toBe(Math.min(expected, 5000));
  });

  it('an idempotency key is private to the company and person that used it', async () => {
    const shared = key();
    const form = theirs.form;
    const first = await api(B.requester, 'request_submit', {
      p_ctx: B.requester.ctx, p_key: shared,
      p_payload: { kind: 'onboard', formId: form.id, formVersion: form.version, effectiveLocal: localInDays(9), answers: onboardAnswers(null) },
    });
    const ours = await api(A.requester, 'request_submit', {
      p_ctx: A.requester.ctx, p_key: shared,
      p_payload: { kind: 'onboard', formId: mine.form.id, formVersion: mine.form.version, effectiveLocal: localInDays(9), answers: onboardAnswers(null) },
    });
    expect(ours.id).not.toBe(first.id);
    expect(ours.replayed).toBeUndefined();
    expect(await one<string>('select company_id from portal.requests where id = $1', [ours.id])).toBe(a.company);
    await sql("update portal.outbox_events set state = 'cancelled' where company_id = $1 and state = 'pending'", [b.company]);
  });
});

describe('A04 A05 a person in several companies works in one at a time', () => {
  it('sees only the active company and must switch through the session to see the other', async () => {
    const person = await newUser('Morgan Multi', a.domain, a.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [a.company, person.id, ['requester'], a.op1.id, a.op2.id]);
    await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [b.company, person.id, ['approver'], b.op1.id, b.op2.id]);
    let session = await signIn(person, a.company);

    const contexts = await api(session, 'contexts');
    expect(contexts.member.map((c: { companyId: string }) => c.companyId).sort()).toEqual([a.company, b.company].sort());
    expect((await api(session, 'me')).roles).toEqual(['requester']);
    // In the first company this person is only a requester: an approver's queue elsewhere changes nothing.
    expect((await api(session, 'requests_list', { p_ctx: session.ctx, p_filters: {} })).requests).toEqual([]);
    await expectApiError(api(session, 'request_get', { p_ctx: session.ctx, p_request_id: theirs.submitted.id }), 404, 'not_found');
    await expectApiError(api(session, 'request_get', { p_ctx: session.ctx, p_request_id: mine.submitted.id }), 404, 'not_found');
    await expectApiError(api(session, 'requests_list', { p_ctx: { companyId: b.company, contextVersion: 1 }, p_filters: {} }), 409, 'stale_context');
    await expectApiError(
      api(session, 'request_decide', {
        p_ctx: session.ctx, p_key: key(), p_payload: { requestId: theirs.submitted.id, decision: 'approve', revision: 1 },
        p_proof: await proof(session, 'request.decide', theirs.submitted.id, 1, { decision: 'approve' }),
      }), 403, 'forbidden');

    // The same key in two companies is two separate operations.
    const shared = key();
    const inFirst = await api(session, 'request_submit', {
      p_ctx: session.ctx, p_key: shared,
      p_payload: { kind: 'onboard', formId: mine.form.id, formVersion: mine.form.version, effectiveLocal: localInDays(8), answers: onboardAnswers(null) },
    });

    const previous = session.ctx;
    session = await selectContext(session, b.company);
    expect(session.ctx).toEqual({ companyId: b.company, contextVersion: 2 });
    // The page that was open on the first company is now stale, for reads and writes alike.
    await expectApiError(api(session, 'requests_list', { p_ctx: previous, p_filters: {} }), 409, 'stale_context');
    await expectApiError(api(session, 'request_cancel', { p_ctx: previous, p_key: key(), p_payload: { requestId: inFirst.id } }), 409, 'stale_context');
    expect((await api(session, 'me')).roles).toEqual(['approver']);
    const queue = await api(session, 'requests_list', { p_ctx: session.ctx, p_filters: { limit: 50 } });
    expect(queue.requests.map((r: { id: string }) => r.id)).toContain(theirs.submitted.id);
    expect(queue.requests.map((r: { id: string }) => r.id)).not.toContain(inFirst.id);
    await expectApiError(api(session, 'request_get', { p_ctx: session.ctx, p_request_id: inFirst.id }), 404, 'not_found');
    // An approver here cannot create requests, so the reused key creates nothing in this company.
    await expectApiError(
      api(session, 'request_submit', {
        p_ctx: session.ctx, p_key: shared,
        p_payload: { kind: 'onboard', formId: mine.form.id, formVersion: mine.form.version, effectiveLocal: localInDays(8), answers: onboardAnswers(null) },
      }), 403, 'forbidden');
    // A proof issued while the first company was active is useless after the switch.
    await sql("update portal.outbox_events set state = 'cancelled' where company_id = $1 and state = 'pending'", [b.company]);
  });

  it('a proof is bound to the company that was active when it was issued', async () => {
    const person = await newUser('Parker Proof', a.domain, a.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [a.company, person.id, ['approver'], a.op1.id, a.op2.id]);
    await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [b.company, person.id, ['approver'], b.op1.id, b.op2.id]);
    let session = await signIn(person, a.company);
    const target = await submit(B.requester2, b, 'onboard', onboardAnswers(null, { firstName: 'Proof', lastName: theirs.surname }));
    // Issued while company A is active, for an object in company B.
    const early = await proof(session, 'request.decide', target.id, 1, { decision: 'approve' });
    session = await selectContext(session, b.company);
    await expectApiError(
      api(session, 'request_decide', { p_ctx: session.ctx, p_key: key(), p_payload: { requestId: target.id, decision: 'approve', revision: 1 }, p_proof: early }),
      403, 'step_up_required');
    expect(await one<string>('select state from portal.requests where id = $1', [target.id])).toBe('submitted');
    const fresh = await proof(session, 'request.decide', target.id, 1, { decision: 'approve' });
    const decided = await api(session, 'request_decide', { p_ctx: session.ctx, p_key: key(), p_payload: { requestId: target.id, decision: 'approve', revision: 1 }, p_proof: fresh });
    expect(decided.state).toBe('approved');
    await sql("update portal.outbox_events set state = 'cancelled' where company_id = $1 and state = 'pending'", [b.company]);
  });
});

describe('A05 losing the basis for access stops the next call', () => {
  const ctxFunctions = () => apiFunctions.filter((f) => f.args.includes('p_ctx'));

  it('a removed member is refused by every company function at once; everyone else carries on', async () => {
    const person = await newUser('Leslie Leaver', a.domain, a.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, $4, $5, $6)', [a.company, person.id, ['requester', 'approver', 'technician', 'company_admin', 'auditor'], ['approve.purchase', 'stock.reconcile', 'audit.export', 'export.bulk'], a.op1.id, a.op2.id]);
    const session = await signIn(person, a.company);
    expect((await api(session, 'requests_list', { p_ctx: session.ctx, p_filters: {} })).requests.length).toBeGreaterThan(0);
    expect(await api(session, 'storage_can_read', { p_name: mine.storageKey })).toBe(true);

    const removed = await api(A.op1, 'member_disable', { p_ctx: A.op1.ctx, p_key: key(), p_payload: { userId: person.id } });
    expect(removed.state).toBe('disabled');
    // The operator's action also ends the person's sessions; a session that somehow survives
    // (here: a new one for the same company) still gets nothing.
    await expectApiError(api(session, 'me'), 401, 'unauthenticated');
    const survivor = await signIn(person, a.company);
    const results = await sweep('authenticated', survivor.claims, ctxFunctions(), { p_ctx: survivor.ctx });
    expect(results.filter((r) => r.status !== 403 || r.code !== 'context_unavailable')).toEqual([]);
    expect((await api(survivor, 'contexts')).member).toEqual([]);
    expect((await api(survivor, 'me')).roles ?? []).toEqual([]);
    expect(await api(survivor, 'storage_can_read', { p_name: mine.storageKey })).toBe(false);
    expect(await rawAs<number>('authenticated', survivor.claims, "select count(*)::int from storage.objects where bucket_id = 'client-files'")).toBe(0);
    await expect(selectContext(survivor, a.company)).rejects.toMatchObject({ status: 404 });

    // Nobody else noticed.
    expect((await api(A.requester, 'requests_list', { p_ctx: A.requester.ctx, p_filters: {} })).requests.length).toBeGreaterThan(0);
    expect((await api(B.requester, 'requests_list', { p_ctx: B.requester.ctx, p_filters: {} })).requests.length).toBeGreaterThan(0);
  });

  it('a membership switched off underneath a live session has the same effect', async () => {
    const person = await newUser('Sasha Switched', a.domain, a.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [a.company, person.id, ['approver'], a.op1.id, a.op2.id]);
    await sql('select portal_fixture.member($1, $2, $3, null, $4, $5)', [b.company, person.id, ['requester'], b.op1.id, b.op2.id]);
    const session = await signIn(person, a.company);
    expect((await api(session, 'dashboard', { p_ctx: session.ctx })).counts.open).toBeGreaterThan(0);
    // No session clean-up at all: only the membership row changes.
    await sql("update portal.memberships set state = 'disabled', disabled_at = now(), disabled_by = $3 where company_id = $1 and user_id = $2", [a.company, person.id, a.op1.id]);
    const results = await sweep('authenticated', session.claims, ctxFunctions(), { p_ctx: session.ctx });
    expect(results.filter((r) => r.status !== 403 || r.code !== 'context_unavailable')).toEqual([]);
    // The person's other company is untouched and reachable through a proper switch.
    const contexts = await api(session, 'contexts');
    expect(contexts.member.map((c: { companyId: string }) => c.companyId)).toEqual([b.company]);
    const moved = await selectContext(session, b.company);
    expect((await api(moved, 'dashboard', { p_ctx: moved.ctx })).actions.length).toBeGreaterThan(0);
  });

  it('a removed role or an expired authority is gone on the next call', async () => {
    const person = await newUser('Robin Reduced', a.domain, a.op1.id);
    await sql('select portal_fixture.member($1, $2, $3, $4, $5, $6)', [a.company, person.id, ['requester', 'auditor'], ['audit.export'], a.op1.id, a.op2.id]);
    const session = await signIn(person, a.company);
    expect((await api(session, 'audit_list', { p_ctx: session.ctx, p_filters: {} })).canExport).toBe(true);
    await sql("update portal.membership_authorities set expires_at = now() - interval '1 second' where company_id = $1 and user_id = $2", [a.company, person.id]);
    expect((await api(session, 'audit_list', { p_ctx: session.ctx, p_filters: {} })).canExport).toBe(false);
    const token = await proof(session, 'export.create', null, null, { kind: 'audit_csv' });
    await expectApiError(api(session, 'export_create', { p_ctx: session.ctx, p_key: key(), p_payload: { kind: 'audit_csv' }, p_proof: token }), 403, 'forbidden');
    await sql("delete from portal.membership_roles where company_id = $1 and user_id = $2 and role = 'auditor'", [a.company, person.id]);
    await expectApiError(api(session, 'audit_list', { p_ctx: session.ctx, p_filters: {} }), 403, 'forbidden');
    expect((await api(session, 'dashboard', { p_ctx: session.ctx })).actions.length).toBeGreaterThan(0);
  });

  it('suspending a company stops its members at once and leaves other companies working', async () => {
    const c = await makeWorld();
    const C = await cast(c);
    const request = await submit(C.requester, c, 'onboard', onboardAnswers(null));
    expect((await api(C.approver, 'requests_list', { p_ctx: C.approver.ctx, p_filters: {} })).requests).toHaveLength(1);

    // One operator is enough to stop a company, but only with a proof for exactly this.
    await expectApiError(api(C.op1, 'company_suspend', { p_ctx: C.op1.ctx, p_payload: { reasonCode: 'security_incident' }, p_proof: null }), 403, 'step_up_required');
    await expectApiError(api(C.admin, 'company_suspend', { p_ctx: C.admin.ctx, p_payload: { reasonCode: 'security_incident' }, p_proof: null }), 403, 'forbidden');
    const token = await proof(C.op1, 'company.suspend', c.company, null, { reasonCode: 'security_incident' });
    expect(await api(C.op1, 'company_suspend', { p_ctx: C.op1.ctx, p_payload: { reasonCode: 'security_incident' }, p_proof: token })).toEqual({ state: 'suspended' });

    // Sessions that were inside the company are ended...
    for (const actor of [C.requester, C.approver, C.tech, C.admin, C.auditor]) {
      await expectApiError(api(actor, 'me'), 401, 'unauthenticated');
      await expectApiError(api(actor, 'request_get', { p_ctx: actor.ctx, p_request_id: request.id }), 401, 'unauthenticated');
    }
    expect(await one<number>(
      "select count(*)::int from portal_private.sessions where active_company_id = $1 and context_kind = 'member' and revoke_reason = 'company_suspended'", [c.company])).toBe(7);
    // ...and a session that points at it later gets nothing either: the context check reads the company state.
    const late = await signIn(c.approver, c.company);
    const results = await sweep('authenticated', late.claims, apiFunctions.filter((f) => f.args.includes('p_ctx')), { p_ctx: late.ctx });
    expect(results.filter((r) => r.status !== 403 || r.code !== 'context_unavailable')).toEqual([]);
    expect((await api(late, 'contexts')).member).toEqual([]);
    await expect(selectContext(late, c.company)).rejects.toMatchObject({ status: 404 });
    expect(await api(late, 'storage_can_read', { p_name: `${c.company}/requests/${request.id}/${randomUUID()}` })).toBe(false);

    // Operators keep their control view of the suspended company; its deliveries are paused.
    const view = await api(C.op2, 'company_get', { p_ctx: C.op2.ctx });
    expect(view.company).toMatchObject({ state: 'suspended', deliveryPaused: true });
    await expectApiError(api(C.op2, 'company_delivery_pause', { p_ctx: C.op2.ctx, p_payload: { paused: false } }), 409, 'conflict', 'company_not_active');
    const again = await proof(C.op2, 'company.suspend', c.company, null, { reasonCode: 'investigation' });
    await expectApiError(api(C.op2, 'company_suspend', { p_ctx: C.op2.ctx, p_payload: { reasonCode: 'investigation' }, p_proof: again }), 409, 'conflict', 'state_changed');

    // The other companies did not notice.
    expect((await api(A.approver, 'dashboard', { p_ctx: A.approver.ctx })).counts.open).toBeGreaterThan(0);
    expect((await api(B.tech, 'stock_list', { p_ctx: B.tech.ctx })).products.length).toBe(5);
    expect(await one<string>('select state from portal.companies where id = $1', [a.company])).toBe('active');
  });
});

describe('A22 no role reaches a table or a privileged function directly', () => {
  /**
   * As the given role, tries to read, insert into, update and delete from every table and
   * view of the application schemas, and reports each statement that was NOT refused for
   * lack of privilege. Everything runs in one transaction that is always rolled back.
   */
  async function directStatements(role: string, claims: Record<string, unknown> | null): Promise<{ tried: number; allowed: string[] }> {
    const client = await pool().connect();
    try {
      await client.query('begin');
      if (claims) await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      await client.query(`set local role ${role}`);
      await client.query(`
        do $probe$
        declare
          t record;
          stmt text;
          allowed text[] := array[]::text[];
          tried integer := 0;
        begin
          for t in
            select n.nspname as s, c.relname as r,
                   (select a.attname from pg_catalog.pg_attribute a
                     where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped order by a.attnum limit 1) as col
            from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
            where n.nspname in ('portal', 'portal_private', 'portal_fixture', 'api', 'gateway_api', 'worker_api')
              and c.relkind in ('r', 'p', 'v', 'm')
            order by 1, 2
          loop
            foreach stmt in array array[
              format('select 1 from %I.%I limit 1', t.s, t.r),
              format('insert into %I.%I default values', t.s, t.r),
              format('update %I.%I set %I = %I', t.s, t.r, t.col, t.col),
              format('delete from %I.%I', t.s, t.r),
              format('truncate %I.%I', t.s, t.r)]
            loop
              tried := tried + 1;
              begin
                execute stmt;
                allowed := allowed || stmt;
              exception
                when insufficient_privilege then null;
                when others then allowed := allowed || (stmt || ' -> ' || sqlstate);
              end;
            end loop;
          end loop;
          perform set_config('portal_test.direct', json_build_object('tried', tried, 'allowed', allowed)::text, true);
        end
        $probe$`);
      const result = await client.query<{ v: string }>("select current_setting('portal_test.direct') as v");
      return JSON.parse(result.rows[0]?.v ?? '{}') as { tried: number; allowed: string[] };
    } finally {
      await client.query('rollback').catch(() => undefined);
      client.release();
    }
  }

  const callers = (): Array<[string, string, Record<string, unknown> | null]> => [
    ['anonymous', 'anon', { role: 'anon' }],
    ['signed-in company administrator', 'authenticated', A.admin.claims],
    ['signed-in operator', 'authenticated', A.op1.claims],
    ['provider login without a portal session', 'authenticated', { sub: randomUUID(), session_id: randomUUID(), aal: 'aal2', role: 'authenticated' }],
    ['service role', 'service_role', { role: 'service_role' }],
    ['gateway role', 'portal_gateway', null],
    ['worker role', 'portal_worker', null],
  ];

  it('select, insert, update, delete and truncate are refused on every table for every outside role', async () => {
    for (const [name, role, claims] of callers()) {
      const result = await directStatements(role, claims);
      expect(result.tried, name).toBeGreaterThan(300);
      expect(result.allowed, name).toEqual([]);
    }
  });

  it('no outside role can become a privileged role (membership, not SET ROLE from a superuser session)', async () => {
    // SET ROLE is not probed directly: the test connection is a superuser session, which may always switch.
    const rows = await sql<{ r: string; t: string }>(
      `select o.r, t.t from unnest(array['anon','authenticated','service_role','authenticator']) o(r),
         unnest(array['portal_definer','portal_session_definer','portal_job_definer','portal_gateway','portal_worker','postgres']) t(t)
       where pg_has_role(o.r, t.t, 'member') and o.r <> t.t`);
    expect(rows).toEqual([]);
  });

  it('a few literal statements, as PostgREST would send them', async () => {
    const statements = [
      'select * from portal.requests limit 1',
      'select * from portal_private.sessions limit 1',
      'select * from portal_private.action_proofs limit 1',
      'select * from portal.audit_events limit 1',
      `update portal.membership_roles set role = 'company_admin' where user_id = '${a.requester.id}'`,
      `insert into portal.memberships (company_id, user_id, state) values ('${b.company}', '${a.requester.id}', 'active')`,
      `delete from portal.audit_events where company_id = '${a.company}'`,
      'select portal_private.rls_company()',
      `select portal_private.effective_permissions('${a.admin.id}', '${a.company}', 'member', null)`,
      `select portal_fixture.session('${a.admin.id}', '${b.company}')`,
      'create table portal.leak (x int)',
      'create function api.leak() returns int language sql as $f$ select 1 $f$',
    ];
    for (const [name, role, claims] of callers()) {
      for (const statement of statements) {
        await expectApiError(rawAs(role, claims, statement), 403, 'permission_denied').catch((error: unknown) => {
          throw new Error(`${name}: ${statement}: ${String(error)}`);
        });
      }
    }
  });

  it('each role can execute only its own entry points', async () => {
    const schemas: Record<string, FnInfo[]> = {};
    for (const schema of ['api', 'gateway_api', 'worker_api', 'portal_private', 'portal_fixture']) schemas[schema] = await listFunctions(schema);
    expect(schemas.api?.length).toBeGreaterThan(100);
    expect(schemas.portal_private?.length).toBeGreaterThan(70);
    const forbidden: Array<[string, string, Record<string, unknown> | null, string[]]> = [
      ['anonymous', 'anon', { role: 'anon' }, ['api', 'gateway_api', 'worker_api', 'portal_private', 'portal_fixture']],
      ['signed-in operator', 'authenticated', A.op1.claims, ['gateway_api', 'worker_api', 'portal_private', 'portal_fixture']],
      ['signed-in administrator', 'authenticated', A.admin.claims, ['gateway_api', 'worker_api', 'portal_private', 'portal_fixture']],
      ['service role', 'service_role', { role: 'service_role' }, ['api', 'gateway_api', 'worker_api', 'portal_private', 'portal_fixture']],
      ['gateway role', 'portal_gateway', null, ['api', 'worker_api', 'portal_private', 'portal_fixture']],
      ['worker role', 'portal_worker', null, ['api', 'gateway_api', 'portal_private', 'portal_fixture']],
    ];
    for (const [name, role, claims, list] of forbidden) {
      for (const schema of list) {
        const results = await sweep(role, claims, schemas[schema] ?? []);
        expect(results.filter((r) => r.status !== 403 || r.code !== 'permission_denied'), `${name} on ${schema}`).toEqual([]);
      }
    }
  });

  it('the gateway and worker roles hold a live operator token no better than anyone else', async () => {
    // Even with a real operator's claims in the transaction, the service logins cannot use the user API.
    await expectApiError(rawAs('portal_gateway', A.op1.claims, 'select api.me()'), 403, 'permission_denied');
    await expectApiError(rawAs('portal_worker', A.op1.claims, 'select api.admin_companies(null, 10, 0)'), 403, 'permission_denied');
    await expectApiError(rawAs('portal_worker', A.op1.claims, `select api.requests_list('${JSON.stringify(A.op1.ctx)}'::jsonb, '{}'::jsonb)`), 403, 'permission_denied');
  });

  it('the release invariants hold after everything above', async () => {
    expect(await one<string>('select portal_private.assert_invariants()')).toBe('ok');
  });
});

describe('A04 A22 the private file bucket follows the same boundary', () => {
  const visible = (actor: { claims: Record<string, unknown> | null }, role = 'authenticated') =>
    rawAs<string[]>(role, actor.claims, "select coalesce(array_agg(name order by name), '{}') from storage.objects where bucket_id = 'client-files'");

  it('the two policy functions answer only for the caller\'s own company', async () => {
    const read = (actor: Actor, name: string | null) => api<boolean>(actor, 'storage_can_read', { p_name: name });
    const write = (actor: Actor, name: string | null) => api<boolean>(actor, 'storage_can_write', { p_name: name });
    // Their own clean file: owner, technician and approver may read; nobody may write it.
    expect(await read(A.requester, mine.storageKey)).toBe(true);
    expect(await read(A.tech, mine.storageKey)).toBe(true);
    expect(await read(A.approver, mine.storageKey)).toBe(true);
    expect(await write(A.requester, mine.storageKey)).toBe(false);
    // Another requester, the administrator and the auditor of the same company may not.
    expect(await read(A.requester2, mine.storageKey)).toBe(false);
    expect(await read(A.admin, mine.storageKey)).toBe(false);
    expect(await read(A.auditor, mine.storageKey)).toBe(false);
    // Nothing of the other company, by any role, by exact key or by guesswork.
    for (const actor of [A.requester, A.requester2, A.approver, A.tech, A.admin, A.auditor, A.op1]) {
      for (const name of [theirs.storageKey, theirs.quarantineKey, `${b.company}/`, `${b.company}/requests/${theirs.approved.id}/`, '', '%', null]) {
        expect(await read(actor, name), `${actor.user.name} read ${name}`).toBe(false);
        expect(await write(actor, name), `${actor.user.name} write ${name}`).toBe(false);
      }
    }
    // The quarantine slot belongs to the person who registered the upload, in their company.
    expect(await write(A.requester, mine.quarantineKey)).toBe(true);
    expect(await write(A.requester2, mine.quarantineKey)).toBe(false);
    expect(await write(A.tech, mine.quarantineKey)).toBe(false);
    expect(await write(B.requester, mine.quarantineKey)).toBe(false);
    expect(await read(A.requester, mine.quarantineKey)).toBe(false);
    // A provider login with no portal session, and the anonymous role, get nothing.
    const ghost = { claims: { sub: a.requester.id, session_id: randomUUID(), aal: 'aal2', role: 'authenticated' } };
    expect(await api<boolean>(ghost, 'storage_can_read', { p_name: mine.storageKey })).toBe(false);
    expect(await api<boolean>(ghost, 'storage_can_write', { p_name: mine.quarantineKey })).toBe(false);
    await expectApiError(rawAs('anon', { role: 'anon' }, 'select api.storage_can_read($1)', [mine.storageKey]), 403, 'permission_denied');
  });

  it('listing the bucket directly shows a signed-in person exactly the files they may open', async () => {
    expect(await visible(A.requester)).toEqual([mine.storageKey]);
    expect(await visible(A.tech)).toEqual([mine.storageKey]);
    expect(await visible(A.requester2)).toEqual([]);
    expect(await visible(A.admin)).toEqual([]);
    expect(await visible(A.op1)).toEqual([]);
    expect(await visible(B.requester)).toEqual([theirs.storageKey]);
    expect(await visible({ claims: { sub: a.requester.id, session_id: randomUUID(), aal: 'aal2', role: 'authenticated' } })).toEqual([]);
    expect(await visible({ claims: { ...A.requester.claims, aal: 'aal1' } })).toEqual([]);
    expect(await visible({ claims: { role: 'anon' } }, 'anon')).toEqual([]);
  });

  it('objects cannot be written, replaced, renamed or deleted from the client side', async () => {
    const insert = (actor: Actor, name: string) =>
      rawAs('authenticated', actor.claims, "insert into storage.objects (bucket_id, name, owner) values ('client-files', $1, $2)", [name, actor.user.id]);
    // Somebody else's quarantine slot, another company's path, an invented path: all refused.
    await expectApiError(insert(A.requester, theirs.quarantineKey), 403, 'permission_denied');
    await expectApiError(insert(A.requester2, mine.quarantineKey), 403, 'permission_denied');
    await expectApiError(insert(A.requester, `${a.company}/requests/${mine.approved.id}/${randomUUID()}`), 403, 'permission_denied');
    await expectApiError(insert(A.tech, `${b.company}/requests/${theirs.approved.id}/${randomUUID()}`), 403, 'permission_denied');
    await expectApiError(rawAs('anon', { role: 'anon' }, "insert into storage.objects (bucket_id, name) values ('client-files', $1)", [mine.quarantineKey]), 403, 'permission_denied');

    const untouched = async () => one<string>(
      "select string_agg(name || ':' || bucket_id, ',' order by name) from storage.objects where id = any($1::uuid[])", [[...mine.storageObjects, ...theirs.storageObjects]]);
    const before = await untouched();
    for (const actor of [A.requester, A.tech, A.op1]) {
      // Updates match no row (there is no update policy), deletes are refused outright.
      expect(await rawAs<number>('authenticated', actor.claims,
        "with moved as (update storage.objects set name = name || '.x' where bucket_id = 'client-files' returning 1) select count(*)::int from moved")).toBe(0);
      expect(await rawAs<number>('authenticated', actor.claims,
        "with moved as (update storage.objects set bucket_id = 'elsewhere' where bucket_id = 'client-files' returning 1) select count(*)::int from moved")).toBe(0);
      const deleted = await outcome(() => rawAs('authenticated', actor.claims, "delete from storage.objects where bucket_id = 'client-files'"));
      expect(['allowed', '403 permission_denied Direct deletion from storage tables is not allowed. Use the Storage API instead.']).toContain(deleted);
    }
    expect(await untouched()).toBe(before);
  });
});
