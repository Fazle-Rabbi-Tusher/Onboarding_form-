// The main journeys through the real gateway: submit, approve with a fresh authenticator
// check, fulfil, licence arithmetic, imports, exports, invitations and the IC workspace.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeStore } from '../../netlify/gateway/store.ts';
import { closePool, one, sql, tag } from '../helpers/db.ts';
import { PortalClient, idempotencyKey, makeRealWorld, type RealWorld } from '../helpers/portal.ts';

let w: RealWorld;
let requester: PortalClient;
let approver: PortalClient;
let tech: PortalClient;
let admin: PortalClient;
let auditor: PortalClient;
let requestId = '';
let reference = '';

const csv = (text: string) => ({ raw: { type: 'text/csv', bytes: new TextEncoder().encode(text) } });

beforeAll(async () => {
  w = await makeRealWorld();
  [requester, approver, tech, admin, auditor] = await Promise.all([
    PortalClient.create(), PortalClient.create(), PortalClient.create(), PortalClient.create(), PortalClient.create(),
  ]);
  await requester.signIn(w.requester);
  await approver.signIn(w.approver);
  await tech.signIn(w.tech);
  await admin.signIn(w.admin);
  await auditor.signIn(w.auditor);
});
afterAll(async () => {
  await closeStore();
  await closePool();
});

describe('onboarding through the gateway', () => {
  it('shows the requester their company, forms and stock without raw counts they may not see', async () => {
    const me = await requester.get('/me');
    expect(me.body.company.name).toContain('Real Client');
    const dashboard = await requester.get('/dashboard');
    expect(dashboard.status).toBe(200);
    const forms = await requester.get('/forms');
    expect(forms.status).toBe(200);
    expect(forms.body.forms.map((f: any) => f.kind).sort()).toEqual(['change', 'offboard', 'onboard', 'purchase']);
    const stock = await requester.get('/stock');
    const bluebeam = stock.body.products.find((p: any) => p.id === w.products.bluebeam);
    expect([bluebeam.stock.used, bluebeam.stock.reserved, bluebeam.stock.available]).toEqual([92, 0, 8]);
    // Detail (named holders) is for technicians only.
    expect((await requester.get(`/stock/${w.products.bluebeam}`)).status).toBe(403);
  });

  it('submits once even when the same request is sent twice', async () => {
    const forms = await requester.get('/forms');
    const onboard = forms.body.forms.find((f: any) => f.kind === 'onboard');
    const form = await requester.get(`/forms/${onboard.id}`);
    expect(form.status).toBe(200);
    expect(form.body.form.schema.sections.length).toBeGreaterThan(0);
    const body = {
      kind: 'onboard', formId: onboard.id, formVersion: onboard.publishedVersion,
      effectiveLocal: new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10) + 'T09:00',
      answers: { firstName: 'Jordan', lastName: 'Ellis', jobTitle: 'Graduate Architect', software: [{ productId: w.products.bluebeam, quantity: 1 }] },
    };
    const key = idempotencyKey();
    const first = await requester.post('/requests', body, { key });
    expect(first.status).toBe(200);
    expect(first.body.reference).toMatch(/^[A-Z]{2,6}-\d{4}$/);
    expect(first.body.state).toBe('submitted');
    const again = await requester.post('/requests', body, { key });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.replayed).toBe(true);
    const changed = await requester.post('/requests', { ...body, answers: { ...body.answers, firstName: 'Other' } }, { key });
    expect(changed.status).toBe(409);
    expect((await requester.post('/requests', body, { key: false })).status).toBe(400);
    requestId = first.body.id;
    reference = first.body.reference;
    const count = await one<number>('select count(*)::int from portal.requests where company_id = $1', [w.company]);
    expect(count).toBe(1);
  });

  it('keeps the requester from approving and requires a fresh authenticator check from the approver', async () => {
    const self = await requester.post(`/requests/${requestId}/decide`, { decision: 'approve', revision: 1 });
    expect(self.status).toBe(403);

    // The approver signed in a while ago: the proof cannot be issued until they step up.
    await sql("update portal_private.sessions set step_up_at = now() - interval '6 minutes' where user_id = $1 and revoked_at is null", [w.approver.id]);
    const stale = await approver.post(`/requests/${requestId}/decide`, { decision: 'approve', revision: 1 });
    expect(stale.status).toBe(403);
    expect(stale.body.error.code).toBe('step_up_required');
    await approver.stepUp(w.approver);

    // A decision for a revision that is not current is refused.
    const wrongRevision = await approver.post(`/requests/${requestId}/decide`, { decision: 'approve', revision: 2 });
    expect([403, 409]).toContain(wrongRevision.status);

    const decided = await approver.post(`/requests/${requestId}/decide`, { decision: 'approve', revision: 1 });
    expect(decided.status).toBe(200);
    expect(decided.body.state).toBe('approved');
    const stock = await requester.get('/stock');
    const bluebeam = stock.body.products.find((p: any) => p.id === w.products.bluebeam);
    expect([bluebeam.stock.used, bluebeam.stock.reserved, bluebeam.stock.available]).toEqual([92, 1, 7]);
  });

  it('lets the technician fulfil, verify each task and complete', async () => {
    expect((await tech.post(`/requests/${requestId}/start`)).status).toBe(200);
    const detail = await tech.get(`/requests/${requestId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.request.reference).toBe(reference);
    expect(detail.body.tasks.length).toBeGreaterThan(0);
    // Completion is refused while anything is still open.
    expect((await tech.post(`/requests/${requestId}/complete`)).status).toBe(409);
    for (const task of detail.body.tasks) {
      const done = await tech.post(`/requests/${requestId}/verify-task`, {
        taskId: task.id, outcome: 'done', expectedVersion: task.version, evidenceRef: 'CHK-2001',
      });
      expect(done.status, task.code).toBe(200);
    }
    const completed = await tech.post(`/requests/${requestId}/complete`);
    expect(completed.status).toBe(200);
    expect(completed.body.state).toBe('completed');
    const stock = await requester.get('/stock');
    const bluebeam = stock.body.products.find((p: any) => p.id === w.products.bluebeam);
    expect([bluebeam.stock.used, bluebeam.stock.reserved, bluebeam.stock.available]).toEqual([93, 0, 7]);
    // The requester sees their request and its status, but not the technician's task list.
    const mine = await requester.get(`/requests/${requestId}`);
    expect(mine.status).toBe(200);
    expect(mine.body.request.state).toBe('completed');
    expect(mine.body.tasks ?? []).toEqual([]);
    const list = await requester.get('/requests?scope=mine&limit=10');
    expect(list.body.requests.map((r: any) => r.id)).toContain(requestId);
  });
});

describe('inventory through the gateway', () => {
  it('records a verified movement bound to its exact content', async () => {
    const detail = await tech.get(`/stock/${w.products.bluebeam}`);
    expect(detail.status).toBe(200);
    const version = detail.body.product.stock.version;
    const body = { kind: 'capacity_change', productId: w.products.bluebeam, expectedVersion: version, reason: 'Two seats added on renewal', contracted: 102, assignable: 102 };
    const moved = await tech.post('/stock/movements', body);
    expect(moved.status).toBe(200);
    const stock = await requester.get('/stock');
    const bluebeam = stock.body.products.find((p: any) => p.id === w.products.bluebeam);
    expect([bluebeam.stock.assignable, bluebeam.stock.used, bluebeam.stock.available]).toEqual([102, 93, 9]);
    // The same version cannot be used twice.
    expect((await tech.post('/stock/movements', body)).status).toBe(409);
    // A requester cannot move stock at all.
    expect((await requester.post('/stock/movements', { ...body, expectedVersion: version + 1 })).status).toBe(403);
  });

  it('previews and confirms a CSV import, and refuses a malformed or replayed file', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const bad = await tech.post('/stock/imports', undefined, csv(`vendor,sku,capacity\nBluebeam,BB-COMPLETE,100\n`));
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields[0].code).toBe('header');
    const quoted = await tech.post('/stock/imports', undefined, csv(`vendor,sku,capacity,used,source,checked_at\nBluebeam,"BB-COMPLETE,104,95,console,${today}\n`));
    expect(quoted.status).toBe(422);

    const file = `vendor,sku,capacity,used,source,checked_at\nBluebeam,BB-COMPLETE,104,95,Vendor console,${today}\nNobody,NOPE,1,1,console,${today}\n`;
    const preview = await tech.post('/stock/imports', undefined, csv(file));
    expect(preview.status).toBe(200);
    expect(preview.body.rowCount).toBe(2);
    expect(preview.body.errorCount).toBe(1);
    expect(preview.body.canConfirm).toBe(false);

    const clean = `vendor,sku,capacity,used,source,checked_at\nBluebeam,BB-COMPLETE,104,95,Vendor console,${today}\n`;
    const ok = await tech.post('/stock/imports', undefined, csv(clean));
    expect(ok.status).toBe(200);
    expect(ok.body.canConfirm).toBe(true);
    // Nothing has changed yet.
    let stock = await requester.get('/stock');
    expect(stock.body.products.find((p: any) => p.id === w.products.bluebeam).stock.assignable).toBe(102);
    const confirmed = await tech.post(`/stock/imports/${ok.body.batchId}/confirm`);
    expect(confirmed.status).toBe(200);
    stock = await requester.get('/stock');
    const bluebeam = stock.body.products.find((p: any) => p.id === w.products.bluebeam);
    expect([bluebeam.stock.assignable, bluebeam.stock.used, bluebeam.stock.available]).toEqual([104, 95, 9]);
    const replay = await tech.post('/stock/imports', undefined, csv(clean));
    expect(replay.status).toBe(409);
  });
});

describe('records through the gateway', () => {
  it('shows the auditor the audit trail and exports it as a safe CSV, once', async () => {
    const audit = await auditor.get('/audit?limit=50');
    expect(audit.status).toBe(200);
    expect(audit.body.events.length).toBeGreaterThan(5);
    expect(audit.body.events.some((e: any) => e.action === 'request.submit' || e.action === 'request.submitted')).toBe(true);
    expect((await auditor.get('/audit/verify')).status).toBe(200);
    expect((await requester.get('/audit')).status).toBe(403);

    const exported = await auditor.post('/exports', { kind: 'audit_csv' });
    expect(exported.status).toBe(200);
    expect(exported.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(exported.headers.get('content-disposition')).toContain('attachment');
    expect(exported.headers.get('cache-control')).toBe('private, no-store');
    const text = new TextDecoder().decode(exported.bytes);
    expect(text.split('\r\n').length).toBeGreaterThan(5);
    // The requester has no export permission of any kind.
    expect((await requester.post('/exports', { kind: 'requests_csv' })).status).toBe(403);
  });

  it('keeps attachments off until a scanner is configured', async () => {
    // A completed request takes no further attachments at all.
    const pdf = new TextEncoder().encode('%PDF-1.4\n% synthetic test file\n');
    const late = await requester.post(`/requests/${requestId}/files`, undefined, {
      raw: { type: 'application/pdf', bytes: pdf }, headers: { 'X-File-Name': encodeURIComponent('induction.pdf') },
    });
    expect(late.status).toBe(403);

    const forms = await requester.get('/forms');
    const onboard = forms.body.forms.find((f: any) => f.kind === 'onboard');
    const open = await requester.post('/requests', {
      kind: 'onboard', formId: onboard.id, formVersion: onboard.publishedVersion,
      effectiveLocal: new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10) + 'T09:00',
      answers: { firstName: 'Casey', lastName: 'Nguyen', jobTitle: 'Site Engineer' },
    });
    expect(open.status).toBe(200);
    const openId = open.body.id as string;
    const upload = await requester.post(`/requests/${openId}/files`, undefined, {
      raw: { type: 'application/pdf', bytes: pdf }, headers: { 'X-File-Name': encodeURIComponent('induction.pdf') },
    });
    expect(upload.status).toBe(409);
    expect(upload.body.error.code).toBe('setup_dependency');
    const notPdf = await requester.post(`/requests/${openId}/files`, undefined, {
      raw: { type: 'application/pdf', bytes: new TextEncoder().encode('MZ this is not a pdf') }, headers: { 'X-File-Name': 'x.pdf' },
    });
    expect(notPdf.status).toBe(422);
  });
});

describe('people and the IC workspace through the gateway', () => {
  it('lets a company admin invite a requester: the provider user appears only after the invitation is valid', async () => {
    const email = `nina.newstarter.${tag()}@${w.domain}`;
    expect((await sql('select 1 from auth.users where email = $1', [email])).length).toBe(0);
    const outside = await admin.post('/admin/invitations', { email: `eve.${tag()}@elsewhere.example`, displayName: 'Eve Outside', roles: ['requester'] });
    expect(outside.status).toBe(422);
    const elevated = await admin.post('/admin/invitations', { email, displayName: 'Nina Newstarter', roles: ['approver'] });
    expect(elevated.status).toBe(403);
    const invited = await admin.post('/admin/invitations', { email, displayName: 'Nina Newstarter', roles: ['requester'] });
    expect(invited.status).toBe(200);
    expect(invited.body.state).toBe('pending');
    expect((await sql('select 1 from auth.users where email = $1', [email])).length).toBe(1);
    const queued = await sql("select 1 from portal.outbox_events where company_id = $1 and kind = 'invitation.send'", [w.company]);
    expect(queued.length).toBe(1);
    const list = await admin.get('/admin/invitations');
    expect(list.body.invitations.map((i: any) => i.email)).toContain(email);
    expect((await requester.get('/admin/invitations')).status).toBe(403);
  });

  it('gives an operator the workspace, a control context and nothing outside their permissions', async () => {
    const op = await PortalClient.create();
    await op.signIn(w.op1);
    const me = await op.get('/me');
    expect(me.body.isOperator).toBe(true);
    const companies = await op.get(`/admin/companies?search=${encodeURIComponent('Real Client')}`);
    expect(companies.status).toBe(200);
    expect(companies.body.companies.some((c: any) => c.id === w.company)).toBe(true);
    // Workspace calls are refused for people who are not operators.
    expect((await admin.get('/admin/companies')).status).toBe(403);
    expect((await admin.get('/admin/operators')).status).toBe(403);

    const selected = await op.selectCompany(w.company, 'control');
    expect(selected.status).toBe(200);
    const company = await op.get('/company');
    expect(company.status).toBe(200);
    expect(company.body.checklist.domainVerified).toBe(true);
    expect(company.body.blockers).toEqual([]);
    // A control context configures the company; it does not open HR requests. The answer
    // is the same as for a request that does not exist.
    expect((await op.get(`/requests/${requestId}`)).status).toBe(404);
    expect((await op.get('/requests')).body.requests ?? []).toEqual([]);

    const created = await op.post('/admin/companies', { displayName: `Waratah Works ${tag()}`, timeZone: 'Australia/Brisbane', referencePrefix: 'WAR' });
    expect(created.status).toBe(200);
    expect(created.body.state).toBe('setup');
    const jobs = await op.get('/admin/jobs');
    expect(jobs.status).toBe(200);
  });

  it('refuses a company the person does not belong to, indistinguishably from one that does not exist', async () => {
    const other = await makeRealWorld();
    const a = await requester.selectCompany(other.company);
    const b = await requester.selectCompany('00000000-0000-4000-8000-000000000000');
    expect(a.status).toBe(404);
    expect(b.status).toBe(404);
    expect(a.body.error).toEqual(b.body.error);
    // Asserting another company in the context headers changes nothing.
    const forged = await requester.get('/requests', { headers: { 'X-Portal-Company': other.company } });
    expect(forged.status).toBe(409);
    const otherRequester = await PortalClient.create();
    await otherRequester.signIn(other.requester);
    expect((await otherRequester.get(`/requests/${requestId}`)).status).toBe(404);
    expect((await otherRequester.get(`/stock/${w.products.bluebeam}`)).status).toBeGreaterThanOrEqual(403);
  });
});
