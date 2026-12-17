// The staff runbook against the local database: company setup, backups, notes on people,
// each company's steps, and on each request its own steps and the person's Microsoft 365
// details (sample data locally). None of it is open to client people.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, closeDb, sql, tag, testCompany, type TestCompany } from '../helpers/portal.ts';

let acme: TestCompany;
let staff: Client;
let member: Client;
let productId: string;

const leaver = (email: string) => ({
  employeeName: 'Sam Patel', employeeEmail: email, lastWorkingDay: '2027-02-05', mailbox: 'convert_shared',
});

beforeAll(async () => {
  acme = await testCompany([{ name: 'Microsoft 365', total: 5, used: 2 }]);
  staff = await Client.signedIn(`ops-${tag()}@ictechnology.com.au`);
  member = await Client.signedIn(`office-${tag()}@${acme.domain}`);
  const [row] = await sql<{ id: string }>(`insert into portal.backup_products (name) values ($1) returning id`, [`Test Backup ${tag()}`]);
  productId = row?.id as string;
});

afterAll(async () => {
  await sql('delete from portal.company_backups where product_id = $1', [productId]);
  await sql('delete from portal.backup_products where id = $1', [productId]);
  await closeDb();
});

describe('company runbook', () => {
  it('is staff only', async () => {
    expect((await member.get(`/admin/companies/${acme.id}/runbook`)).status).toBe(403);
    expect((await member.post(`/admin/companies/${acme.id}/setup`, { setupNotes: 'x', m365Tenant: null })).status).toBe(403);
    expect((await member.get('/admin/backup-products')).status).toBe(403);
  });

  it('records setup, backups, people and steps', async () => {
    expect((await staff.post(`/admin/companies/${acme.id}/setup`, { setupNotes: 'Cloud only, Intune laptops', m365Tenant: 'Acme.OnMicrosoft.com' })).status).toBe(200);
    expect((await staff.post(`/admin/companies/${acme.id}/backups`, { productId, covers: ['mailbox', 'onedrive'], allUsers: false, notes: 'Keep 12 months' })).status).toBe(200);
    const sam = `sam.${tag()}@${acme.domain}`;
    expect((await staff.post(`/admin/companies/${acme.id}/people`, { email: sam.toUpperCase(), notes: 'Also has the Xero admin login', backupProductIds: [productId] })).status).toBe(200);
    expect((await staff.post(`/admin/companies/${acme.id}/checklists`, { kind: 'offboard', steps: ['Block {email}', 'Tell {requestedBy} it is done'] })).status).toBe(200);

    const runbook = (await staff.get(`/admin/companies/${acme.id}/runbook`)).body;
    expect(runbook.setupNotes).toBe('Cloud only, Intune laptops');
    expect(runbook.m365Tenant).toBe('acme.onmicrosoft.com');
    expect(runbook.lookupSource).toBe('sample');
    expect(runbook.backups).toEqual([expect.objectContaining({ productId, covers: ['mailbox', 'onedrive'], allUsers: false })]);
    expect(runbook.people).toEqual([expect.objectContaining({ email: sam, backupProductIds: [productId] })]);
    expect(runbook.checklists.offboard).toEqual({ steps: ['Block {email}', 'Tell {requestedBy} it is done'], custom: true });
    expect(runbook.checklists.onboard.custom).toBe(false);
  });

  it('keeps notes to the company’s own people and backups', async () => {
    const elsewhere = await staff.post(`/admin/companies/${acme.id}/people`, { email: `x@not-${tag()}.example`, notes: '', backupProductIds: [] });
    expect(elsewhere.status).toBe(422);
    expect(elsewhere.body.error.fields).toEqual([{ field: 'email', code: 'not_company_domain' }]);
    const [unused] = await sql<{ id: string }>(`insert into portal.backup_products (name) values ($1) returning id`, [`Unused ${tag()}`]);
    const wrong = await staff.post(`/admin/companies/${acme.id}/people`, { email: `y@${acme.domain}`, notes: '', backupProductIds: [unused?.id] });
    expect(wrong.status).toBe(422);
    // A product in use cannot be deleted; an unused one can.
    expect((await staff.post(`/admin/backup-products/${productId}/delete`, {})).status).toBe(409);
    expect((await staff.post(`/admin/backup-products/${unused?.id}/delete`, {})).status).toBe(200);
  });
});

describe('a request’s plan', () => {
  it('copies the company’s steps and the backups covering the person, and looks them up', async () => {
    const sam = `sam.${tag()}@${acme.domain}`;
    await staff.post(`/admin/companies/${acme.id}/people`, { email: sam, notes: 'Has a BYOD iPhone', backupProductIds: [productId] });
    const raised = await member.post('/requests', { kind: 'offboard', answers: leaver(sam) });
    expect(raised.status).toBe(200);

    // The client sees their request, but never the plan.
    expect((await member.get(`/requests/${raised.body.id}`)).status).toBe(200);
    expect((await member.get(`/admin/requests/${raised.body.id}/plan`)).status).toBe(403);
    expect((await member.post(`/admin/requests/${raised.body.id}/lookup`, {})).status).toBe(403);

    const plan = (await staff.get(`/admin/requests/${raised.body.id}/plan`)).body;
    expect(plan.steps.map((step: { text: string }) => step.text)).toEqual([
      `Block ${sam}`,
      `Tell ${member.email} it is done`,
      expect.stringMatching(/^Backup — Test Backup \w+ \(mailbox, onedrive\) covers Sam Patel\. .*Keep 12 months$/),
    ]);
    expect(plan.record).toMatchObject({ email: sam, notes: 'Has a BYOD iPhone' });
    expect(plan.setupNotes).toBe('Cloud only, Intune laptops');
    expect(plan.canLookUp).toBe(true);
    expect(plan.lookup).toBeNull();

    const looked = await staff.post(`/admin/requests/${raised.body.id}/lookup`, {});
    expect(looked.status).toBe(200);
    expect(looked.body.lookup).toMatchObject({ source: 'sample', error: null, data: { found: true, userPrincipalName: sam } });
    expect((await staff.get(`/admin/requests/${raised.body.id}/plan`)).body.lookup.data.licences.length).toBeGreaterThan(0);

    // Ticking a step records who and when; unticking clears it.
    const first = plan.steps[0].id as string;
    expect((await member.post(`/admin/steps/${first}`, { done: true })).status).toBe(403);
    await staff.post(`/admin/steps/${first}`, { done: true });
    let steps = (await staff.get(`/admin/requests/${raised.body.id}/plan`)).body.steps;
    expect(steps[0]).toMatchObject({ doneBy: staff.email, doneAt: expect.any(String) });
    await staff.post(`/admin/steps/${first}`, { done: false });
    steps = (await staff.get(`/admin/requests/${raised.body.id}/plan`)).body.steps;
    expect(steps[0]).toMatchObject({ doneBy: null, doneAt: null });
  });

  it('gives a new starter the default steps and no lookup; later checklist edits do not touch it', async () => {
    const raised = await member.post('/requests', {
      kind: 'onboard',
      answers: { firstName: 'Ava', lastName: 'Ng', jobTitle: 'Planner', startDate: '2027-01-11', distributionLists: 'not_applicable', sharedMailboxes: 'not_applicable', sharepoint: 'not_applicable' },
    });
    expect(raised.status).toBe(200);
    const before = (await staff.get(`/admin/requests/${raised.body.id}/plan`)).body;
    expect(before.canLookUp).toBe(false);
    expect(before.steps[1].text).toBe('Create the account for Ava Ng (the standard address) using the company naming standard');
    expect(before.steps.at(-1).text).toMatch(/^Backup — ask whether Ava Ng needs Test Backup/);
    expect((await staff.post(`/admin/requests/${raised.body.id}/lookup`, {})).status).toBe(409);

    await staff.post(`/admin/companies/${acme.id}/checklists`, { kind: 'onboard', steps: ['Something else'] });
    expect((await staff.get(`/admin/requests/${raised.body.id}/plan`)).body.steps).toEqual(before.steps);
  });
});

describe('finishing a request', () => {
  it('an engineer marks it done (the client sees it done, not who did it) and can reopen it', async () => {
    const raised = await member.post('/requests', { kind: 'offboard', answers: leaver(`done.${tag()}@${acme.domain}`) });
    const id = raised.body.id as string;
    expect((await member.get(`/requests/${id}`)).body.request).toMatchObject({ status: 'open', completedAt: null, completedBy: null });

    // Only ICTechnology can finish a request.
    expect((await member.post(`/admin/requests/${id}/status`, { status: 'done' })).status).toBe(403);
    expect((await staff.post(`/admin/requests/${id}/status`, { status: 'finished' })).status).toBe(422);

    expect((await staff.post(`/admin/requests/${id}/status`, { status: 'done' })).status).toBe(200);
    const asStaff = (await staff.get(`/requests/${id}`)).body.request;
    expect(asStaff).toMatchObject({ status: 'done', completedBy: staff.email, completedAt: expect.any(String) });
    expect((await member.get(`/requests/${id}`)).body.request).toMatchObject({ status: 'done', completedBy: 'ICTechnology' });
    const listed = (await member.get('/requests')).body.requests.find((row: { id: string }) => row.id === id);
    expect(listed).toMatchObject({ status: 'done', completedAt: asStaff.completedAt });

    // Marking it done again keeps the first completion; reopening clears it.
    await staff.post(`/admin/requests/${id}/status`, { status: 'done' });
    expect((await staff.get(`/requests/${id}`)).body.request.completedAt).toBe(asStaff.completedAt);
    await staff.post(`/admin/requests/${id}/status`, { status: 'open' });
    expect((await staff.get(`/requests/${id}`)).body.request).toMatchObject({ status: 'open', completedAt: null, completedBy: null });
  });
});
