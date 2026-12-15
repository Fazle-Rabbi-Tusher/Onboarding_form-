// The whole API against the local database and mail catcher: sign-in by domain, requests
// that adjust licence counts and email the helpdesk, and the IC Technology admin screens.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { latestCode, waitForMail } from '../../scripts/lib/mail.ts';
import { Client, MAIL, closeDb, seats, sql, tag, testCompany, type TestCompany } from '../helpers/portal.ts';

const HELPDESK = 'helpdesk@ictechnology.com.au';
const starter = (licenceId?: string) => ({
  firstName: 'Jordan', lastName: `Lee ${tag()}`, jobTitle: 'Architect', startDate: '2027-01-11',
  distributionLists: ['All Staff', 'Design'], sharedMailboxes: 'not_applicable', sharepoint: ['Projects'],
  ...(licenceId ? { licences: [{ licenceId, quantity: 1 }] } : {}),
});

let acme: TestCompany;
let other: TestCompany;

beforeAll(async () => {
  acme = await testCompany([{ name: 'Microsoft 365', total: 3, used: 2 }, { name: 'Adobe Acrobat', total: 1, used: 1 }]);
  other = await testCompany([{ name: 'Microsoft 365', total: 5, used: 0 }]);
});

afterAll(async () => {
  await closeDb();
});

describe('sign-in', () => {
  it('lets anyone on a company domain sign in with an emailed code', async () => {
    const client = new Client();
    const reply = await client.signIn(`pat@${acme.domain}`);
    expect(reply.body.me).toEqual({ email: `pat@${acme.domain}`, staff: false, company: { id: acme.id, name: acme.name, logoVersion: null } });
    const session = await client.get('/session');
    expect(session.body.signedIn).toBe(true);
    expect(session.body.csrf).toBe(client.csrf);
  });

  it('treats the address case-insensitively', async () => {
    const client = new Client();
    const reply = await client.signIn(`Pat.Upper@${acme.domain.toUpperCase()}`);
    expect(reply.body.me.email).toBe(`pat.upper@${acme.domain}`);
  });

  it('refuses a domain that is not set up, without sending anything', async () => {
    const client = new Client();
    const address = `someone@nowhere-${tag()}.example`;
    const reply = await client.post('/auth/code', { email: address });
    expect(reply.status).toBe(422);
    expect(reply.body.error.code).toBe('domain_not_allowed');
  });

  it('rejects a wrong code, then stops after five tries', async () => {
    const client = new Client();
    const address = `wrong-${tag()}@${acme.domain}`;
    const since = Date.now();
    await client.post('/auth/code', { email: address });
    const code = await latestCode(MAIL, address, since);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i += 1) expect((await client.post('/auth/verify', { email: address, code: wrong })).body.error.code).toBe('invalid_code');
    expect((await client.post('/auth/verify', { email: address, code: wrong })).body.error.code).toBe('too_many_attempts');
    // Even the right code no longer works.
    expect((await client.post('/auth/verify', { email: address, code })).status).toBe(401);
    expect(client.cookie).toBeNull();
  });

  it('only the newest code works, and only once', async () => {
    const client = new Client();
    const address = `twice-${tag()}@${acme.domain}`;
    let since = Date.now();
    await client.post('/auth/code', { email: address });
    const first = await latestCode(MAIL, address, since);
    since = Date.now();
    await client.post('/auth/code', { email: address });
    const second = await latestCode(MAIL, address, since);
    if (first !== second) expect((await client.post('/auth/verify', { email: address, code: first })).status).toBe(401);
    expect((await client.post('/auth/verify', { email: address, code: second })).status).toBe(200);
    expect((await new Client().post('/auth/verify', { email: address, code: second })).body.error.code).toBe('code_expired');
  });

  it('limits how many codes one address can ask for', async () => {
    const client = new Client();
    const address = `many-${tag()}@${acme.domain}`;
    for (let i = 0; i < 5; i += 1) expect((await client.post('/auth/code', { email: address })).status).toBe(200);
    expect((await client.post('/auth/code', { email: address })).status).toBe(429);
  });

  it('signs out', async () => {
    const client = await Client.signedIn(`out-${tag()}@${acme.domain}`);
    expect((await client.post('/auth/logout')).status).toBe(200);
    expect(client.cookie).toBeNull();
    expect((await client.get('/requests')).status).toBe(401);
  });

  it('needs the request-forgery token for every change', async () => {
    const client = await Client.signedIn(`csrf-${tag()}@${acme.domain}`);
    const reply = await client.call('POST', '/requests', { kind: 'onboard', answers: starter() }, { csrf: null });
    expect(reply.status).toBe(403);
    expect((await client.call('POST', '/requests', { kind: 'onboard', answers: starter() }, { csrf: 'x'.repeat(43) })).status).toBe(403);
  });
});

describe('requests', () => {
  it('takes a seat, saves the request and emails the helpdesk', async () => {
    const requester = `raise-${tag()}@${acme.domain}`;
    const client = await Client.signedIn(requester);
    const licenceId = acme.licences['Microsoft 365'] as string;
    const before = await seats(licenceId);
    const since = Date.now();
    const answers = starter(licenceId);
    const reply = await client.post('/requests', { kind: 'onboard', answers });
    expect(reply.status).toBe(200);
    expect(reply.body.emailStatus).toBe('sent');
    expect(reply.body.reference).toMatch(/^ICT-\d{4,}$/);
    expect(await seats(licenceId)).toEqual({ total: before.total, used: before.used + 1 });

    const mail = await waitForMail(MAIL, HELPDESK, new RegExp(reply.body.reference), since);
    expect(mail.subject).toBe(`${reply.body.reference} New starter: Jordan ${answers.lastName} (${acme.name})`);
    expect(mail.to).toBe(HELPDESK);
    expect(mail.cc).toEqual([requester]);
    expect(mail.replyTo).toEqual([requester]);
    expect(mail.text).toContain('Seat taken: Microsoft 365');
    expect(mail.text).toContain('Start date: 11/01/2027');
    expect(mail.text).toContain('Email / distribution groups: \n  All Staff\n  Design');
    expect(mail.text).toContain('Shared mailbox access: Not applicable');

    const detail = await client.get(`/requests/${reply.body.id}`);
    expect(detail.body.request.emailStatus).toBe('sent');
    expect(detail.body.request.licenceChanges).toEqual([{ name: 'Microsoft 365', change: 1, usedAfter: before.used + 1, totalAfter: before.total }]);
  });

  it('refuses a seat when none are free, and changes nothing', async () => {
    const client = await Client.signedIn(`full-${tag()}@${acme.domain}`);
    const licenceId = acme.licences['Adobe Acrobat'] as string;
    const [{ count }] = await sql<{ count: string }>('select count(*) from portal.requests where company_id = $1', [acme.id]) as [{ count: string }];
    const reply = await client.post('/requests', { kind: 'onboard', answers: starter(licenceId) });
    expect(reply.status).toBe(422);
    expect(reply.body.error.fields).toEqual([{ field: 'licences', code: 'no_seats' }]);
    expect(await seats(licenceId)).toEqual({ total: 1, used: 1 });
    const [after] = await sql<{ count: string }>('select count(*) from portal.requests where company_id = $1', [acme.id]);
    expect(after?.count).toBe(count);
  });

  it('returns a seat for a leaver', async () => {
    const client = await Client.signedIn(`leave-${tag()}@${acme.domain}`);
    const licenceId = acme.licences['Adobe Acrobat'] as string;
    const reply = await client.post('/requests', {
      kind: 'offboard',
      answers: { employeeName: 'Sam Smith', employeeEmail: `sam@${acme.domain}`, lastWorkingDay: '2027-01-15', mailbox: 'convert_shared', licences: [{ licenceId, quantity: 1 }] },
    });
    expect(reply.status).toBe(200);
    expect(await seats(licenceId)).toEqual({ total: 1, used: 0 });
  });

  it('does not let one company use, see or count another company’s licences', async () => {
    const client = await Client.signedIn(`cross-${tag()}@${acme.domain}`);
    const theirs = other.licences['Microsoft 365'] as string;
    const reply = await client.post('/requests', { kind: 'onboard', answers: starter(theirs) });
    expect(reply.status).toBe(422);
    expect(reply.body.error.fields).toEqual([{ field: 'licences', code: 'option' }]);
    expect(await seats(theirs)).toEqual({ total: 5, used: 0 });

    expect((await client.call('GET', `/licences?companyId=${other.id}`)).status).toBe(403);
    expect((await client.call('POST', '/requests', { kind: 'onboard', answers: starter(), companyId: other.id })).status).toBe(403);
  });

  it('hides another company’s requests', async () => {
    const mine = await Client.signedIn(`mine-${tag()}@${other.domain}`);
    const raised = await mine.post('/requests', { kind: 'onboard', answers: starter() });
    expect(raised.status).toBe(200);
    const outsider = await Client.signedIn(`peek-${tag()}@${acme.domain}`);
    expect((await outsider.get(`/requests/${raised.body.id}`)).status).toBe(404);
    expect((await outsider.post(`/requests/${raised.body.id}/resend`)).status).toBe(404);
    const list = await outsider.get('/requests');
    expect(list.body.requests.some((row: { id: string }) => row.id === raised.body.id)).toBe(false);
    // Colleagues at the same company see each other's requests.
    const colleague = await Client.signedIn(`colleague-${tag()}@${other.domain}`);
    expect((await colleague.get(`/requests/${raised.body.id}`)).status).toBe(200);
  });

  it('validates answers on the server', async () => {
    const client = await Client.signedIn(`bad-${tag()}@${acme.domain}`);
    const reply = await client.post('/requests', { kind: 'onboard', answers: { firstName: 'Only' } });
    expect(reply.status).toBe(422);
    expect(reply.body.error.fields.map((item: { field: string }) => item.field).sort())
      .toEqual(['distributionLists', 'jobTitle', 'lastName', 'sharedMailboxes', 'sharepoint', 'startDate']);
    expect((await client.post('/requests', { kind: 'approve', answers: {} })).status).toBe(422);
  });
});

describe('company logos', () => {
  // A valid 1×1 PNG.
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  it('staff upload a logo; that company sees it and no other company can fetch it', async () => {
    const staff = await Client.signedIn(`logo-${tag()}@ictechnology.com.au`);
    const uploaded = await staff.post(`/admin/companies/${acme.id}/logo`, { contentType: 'image/png', data: PNG });
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.logoVersion).toMatch(/^\d+$/);

    const member = await Client.signedIn(`brand-${tag()}@${acme.domain}`);
    const me = (await member.get('/session')).body.me;
    expect(me.company.logoVersion).toBe(uploaded.body.logoVersion);
    const response = await member.raw('GET', `/companies/${acme.id}/logo?v=${me.company.logoVersion}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toContain('private');
    expect(Buffer.from(await response.arrayBuffer()).toString('base64')).toBe(PNG);

    const outsider = await Client.signedIn(`peek-logo-${tag()}@${other.domain}`);
    expect((await outsider.raw('GET', `/companies/${acme.id}/logo`)).status).toBe(403);
    expect((await new Client().raw('GET', `/companies/${acme.id}/logo`)).status).toBe(401);
  });

  it('only staff can change a logo', async () => {
    const member = await Client.signedIn(`nologo-${tag()}@${acme.domain}`);
    expect((await member.post(`/admin/companies/${acme.id}/logo`, { contentType: 'image/png', data: PNG })).status).toBe(403);
    expect((await member.post(`/admin/companies/${acme.id}/logo/remove`)).status).toBe(403);
  });

  it('refuses files that are not really images, SVGs and oversized files', async () => {
    const staff = await Client.signedIn(`badlogo-${tag()}@ictechnology.com.au`);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
    const fake = await staff.post(`/admin/companies/${other.id}/logo`, { contentType: 'image/png', data: svg });
    expect(fake.status).toBe(422);
    expect(fake.body.error.fields).toEqual([{ field: 'logo', code: 'image_type' }]);
    expect((await staff.post(`/admin/companies/${other.id}/logo`, { contentType: 'image/svg+xml', data: svg })).status).toBe(422);
    const big = Buffer.alloc(150 * 1024 + 1, 0); big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect((await staff.post(`/admin/companies/${other.id}/logo`, { contentType: 'image/png', data: big.toString('base64') })).status).toBe(422);
    expect((await staff.raw('GET', `/companies/${other.id}/logo`)).status).toBe(404);
  });

  it('removes a logo', async () => {
    const staff = await Client.signedIn(`rmlogo-${tag()}@ictechnology.com.au`);
    expect((await staff.post(`/admin/companies/${acme.id}/logo/remove`)).status).toBe(200);
    expect((await staff.raw('GET', `/companies/${acme.id}/logo`)).status).toBe(404);
    const member = await Client.signedIn(`after-${tag()}@${acme.domain}`);
    expect((await member.get('/session')).body.me.company.logoVersion).toBeNull();
  });
});

describe('IC Technology admin', () => {
  it('is staff only', async () => {
    const member = await Client.signedIn(`nosy-${tag()}@${acme.domain}`);
    expect((await member.get('/admin/companies')).status).toBe(403);
    expect((await member.post(`/admin/licences/${acme.licences['Microsoft 365']}`, { name: 'x', total: 999, used: 0 })).status).toBe(403);
    expect((await new Client().get('/admin/companies')).status).toBe(401);
  });

  it('sees every company and its requests', async () => {
    const staff = await Client.signedIn(`tech-${tag()}@ictechnology.com.au`);
    const me = (await staff.get('/session')).body.me;
    expect(me.staff).toBe(true);
    expect(me.company).toBeNull();
    const list = await staff.get('/admin/companies');
    const ids = list.body.companies.map((row: { id: string }) => row.id);
    expect(ids).toEqual(expect.arrayContaining([acme.id, other.id]));
    const requests = await staff.get('/requests');
    const companies = new Set(requests.body.requests.map((row: { companyId: string }) => row.companyId));
    expect(companies.has(acme.id) && companies.has(other.id)).toBe(true);
    expect((await staff.call('GET', `/requests?companyId=${other.id}`)).body.requests.every((row: { companyId: string }) => row.companyId === other.id)).toBe(true);
  });

  it('edits licence counts, and the history records it', async () => {
    const staff = await Client.signedIn(`counts-${tag()}@ictechnology.com.au`);
    const licenceId = other.licences['Microsoft 365'] as string;
    expect((await staff.post(`/admin/licences/${licenceId}`, { name: 'Microsoft 365', total: 12, used: 4 })).status).toBe(200);
    expect(await seats(licenceId)).toEqual({ total: 12, used: 4 });
    const added = await staff.post(`/admin/companies/${other.id}/licences`, { name: 'Bluebeam', total: 2, used: 0 });
    expect(added.status).toBe(200);
    const detail = await staff.get(`/admin/companies/${other.id}`);
    expect(detail.body.licences.map((row: { name: string }) => row.name)).toEqual(['Bluebeam', 'Microsoft 365']);
    expect(detail.body.events[0]).toMatchObject({ licenceName: 'Bluebeam', note: 'Licence added', totalAfter: 2 });
    expect(detail.body.events[1]).toMatchObject({ licenceName: 'Microsoft 365', totalBefore: 5, totalAfter: 12, usedAfter: 4 });
    // The client sees the new numbers straight away.
    const member = await Client.signedIn(`sees-${tag()}@${other.domain}`);
    const counts = (await member.get('/licences')).body.licences;
    expect(counts).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Microsoft 365', total: 12, used: 4, free: 8 })]));
    expect((await staff.post(`/admin/companies/${other.id}/licences`, { name: 'microsoft 365', total: 1, used: 0 })).status).toBe(409);
    expect((await staff.post(`/admin/licences/${licenceId}`, { name: 'x', total: -1, used: 0 })).status).toBe(422);
  });

  it('adds a company with domains, and removing a domain ends access at once', async () => {
    const staff = await Client.signedIn(`setup-${tag()}@ictechnology.com.au`);
    const domain = `new-${tag()}.example`;
    const created = await staff.post('/admin/companies', { name: `New Co ${tag()}`, domains: [domain] });
    expect(created.status).toBe(200);
    const person = await Client.signedIn(`first@${domain}`);
    expect((await person.get('/licences')).body.licences).toEqual([]);

    expect((await staff.post(`/admin/companies/${created.body.id}/domains/remove`, { domain })).status).toBe(200);
    expect((await person.get('/requests')).status).toBe(401);
    expect((await new Client().post('/auth/code', { email: `second@${domain}` })).body.error.code).toBe('domain_not_allowed');
  });

  it('will not hand a staff domain or a taken domain to a company', async () => {
    const staff = await Client.signedIn(`guard-${tag()}@ictechnology.com.au`);
    const staffDomain = await staff.post(`/admin/companies/${acme.id}/domains`, { domain: 'ictechnology.com.au' });
    expect(staffDomain.body.error.fields).toEqual([{ field: 'domain', code: 'staff_domain' }]);
    expect((await staff.post(`/admin/companies/${other.id}/domains`, { domain: acme.domain })).status).toBe(409);
  });

  it('keeps a company that has requests', async () => {
    const staff = await Client.signedIn(`keep-${tag()}@ictechnology.com.au`);
    expect((await staff.post(`/admin/companies/${acme.id}/delete`)).body.error.code).toBe('has_requests');
  });
});
