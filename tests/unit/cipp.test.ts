import { describe, expect, it } from 'vitest';
import { LookupError, bulkRequests, createCippLookup, readBulk, sampleLookup, toLookup } from '../../netlify/gateway/cipp.ts';

const SETTINGS = {
  url: 'https://cipp.example.com', tenantId: 'ict.example', clientId: '11111111-2222-3333-4444-555555555555',
  clientSecret: 'not-a-real-secret-0123456789', scope: 'api://11111111-2222-3333-4444-555555555555/.default',
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const REPLY = [
  { id: 'user', status: 200, body: { displayName: 'Sam Patel', userPrincipalName: 'sam@acacia.example', accountEnabled: true, jobTitle: 'Planner', department: null } },
  { id: 'signin', status: 403, body: { error: { code: 'Authorization_RequestDenied' } } },
  { id: 'licences', status: 200, body: { value: [{ skuPartNumber: 'SPB' }, { skuPartNumber: 'SOMETHING_NEW' }, { skuPartNumber: 'SPB' }] } },
  { id: 'groups', status: 200, body: { value: [
    { displayName: 'Planners', groupTypes: ['Unified'], mailEnabled: true, securityEnabled: false },
    { '@odata.type': '#microsoft.graph.directoryRole', displayName: 'Global Administrator' },
    { displayName: 'All Staff', groupTypes: [], mailEnabled: true, securityEnabled: false },
  ] } },
  { id: 'devices', status: 200, body: { value: [{ deviceName: 'LT-042', operatingSystem: 'Windows', complianceState: 'noncompliant', lastSyncDateTime: '2026-12-15T01:00:00Z', serialNumber: 'ABC' }] } },
  { id: 'drive', status: 404, body: null },
  { id: 'manager', status: 404, body: null },
];

describe('reading a CIPP bulk reply', () => {
  it('accepts a bare list or one wrapped in Results', () => {
    expect(readBulk(REPLY).get('user')?.status).toBe(200);
    expect(readBulk({ Results: REPLY }).size).toBe(REPLY.length);
    expect(() => readBulk({ nothing: true })).toThrow(LookupError);
  });

  it('turns the Graph reads into the person, and lists what could not be read', () => {
    const person = toLookup(readBulk(REPLY));
    expect(person.found).toBe(true);
    expect(person.licences).toEqual(['Microsoft 365 Business Premium', 'SOMETHING_NEW']);
    expect(person.groups).toEqual([
      { name: 'Global Administrator', kind: 'Admin role' },
      { name: 'All Staff', kind: 'Distribution list' },
      { name: 'Planners', kind: 'Microsoft 365 group' },
    ]);
    expect(person.devices[0]).toMatchObject({ name: 'LT-042', compliance: 'noncompliant', serial: 'ABC' });
    // No OneDrive and no manager are answers (404), not gaps; the blocked sign-in read is a gap.
    expect(person.oneDriveUsedBytes).toBeNull();
    expect(person.manager).toBeNull();
    expect(person.missing).toEqual(['last sign-in']);
  });

  it('says when the person does not exist', () => {
    expect(toLookup(readBulk([{ id: 'user', status: 404, body: {} }])).found).toBe(false);
  });

  it('asks only for reads, with the address encoded', () => {
    const requests = bulkRequests('o’neil+x@acacia.example');
    expect(requests.every((item) => item.method === 'GET')).toBe(true);
    expect(requests[0]?.url).toMatch(/^\/users\/o%E2%80%99neil%2Bx%40acacia\.example\?/);
  });
});

describe('createCippLookup', () => {
  it('signs in once, then sends one bulk request for the tenant', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const lookup = createCippLookup(SETTINGS, {
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, body: String(init.body) });
        return url.includes('/oauth2/') ? json({ access_token: 'tok', expires_in: 3600 }) : json({ Results: REPLY });
      }) as typeof fetch,
    });
    const first = await lookup.lookup('acacia.example', 'sam@acacia.example');
    await lookup.lookup('acacia.example', 'sam@acacia.example');
    expect(first.displayName).toBe('Sam Patel');
    expect(calls.filter((call) => call.url.includes('/oauth2/'))).toHaveLength(1);
    expect(calls[0]?.body).toContain(`scope=${encodeURIComponent(SETTINGS.scope)}`);
    expect(calls[1]?.url).toBe('https://cipp.example.com/api/ListGraphBulkRequest');
    expect(JSON.parse(calls[1]?.body ?? '{}').tenantFilter).toBe('acacia.example');
  });

  it('reports a refusal or a hang as a short code, inside its time budget', async () => {
    const refused = createCippLookup(SETTINGS, { fetch: (async (url: string) => (url.includes('/oauth2/') ? json({ access_token: 't' }) : json({ error: 'no' }, 403))) as typeof fetch });
    await expect(refused.lookup('t', 'a@b.example')).rejects.toMatchObject({ code: 'cipp_403' });

    const hanging = createCippLookup(SETTINGS, {
      budgetMs: 300,
      fetch: ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch,
    });
    const started = Date.now();
    await expect(hanging.lookup('t', 'a@b.example')).rejects.toMatchObject({ code: 'cipp_timeout' });
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('sampleLookup', () => {
  it('makes up a plausible person, or none for a "nobody" address', () => {
    expect(sampleLookup('alex.smith@acacia.example')).toMatchObject({ found: true, displayName: 'Alex Smith', missing: [] });
    expect(sampleLookup('nobody@acacia.example').found).toBe(false);
  });
});
