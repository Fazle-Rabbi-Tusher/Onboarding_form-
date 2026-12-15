// A07: the exact role matrix. Each ordinary company role can call what it needs and nothing else.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, apiAnon, closePool, formFor, key, makeWorld, proof, signIn, type Actor, type World } from '../helpers/db.ts';
import { submit, onboardAnswers } from '../helpers/flows.ts';

type Role = 'requester' | 'approver' | 'tech' | 'admin' | 'auditor';
const ROLES: Role[] = ['requester', 'approver', 'tech', 'admin', 'auditor'];

let w: World;
const actors = {} as Record<Role, Actor>;
let requestId: string;

beforeAll(async () => {
  w = await makeWorld();
  actors.requester = await signIn(w.requester, w.company);
  actors.approver = await signIn(w.approver, w.company);
  actors.tech = await signIn(w.tech, w.company);
  actors.admin = await signIn(w.admin, w.company);
  actors.auditor = await signIn(w.auditor, w.company);
  requestId = (await submit(actors.requester, w, 'onboard', onboardAnswers(null))).id;
});
afterAll(closePool);

/** 'ok' when the call succeeds, otherwise the HTTP status of the refusal. */
async function outcome(call: Promise<unknown>): Promise<string> {
  try {
    await call;
    return 'ok';
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === undefined) throw error;
    return String(status);
  }
}

const uniq = () => Math.random().toString(16).slice(2, 8);

// Read-only functions: safe to call for every role. Value = roles that may call.
const reads: Array<[string, Role[], (a: Actor) => Promise<unknown>]> = [
  ['members_list', ['admin'], (a) => api(a, 'members_list', { p_ctx: a.ctx })],
  ['company_get', ['admin'], (a) => api(a, 'company_get', { p_ctx: a.ctx })],
  ['contacts_list', ['admin'], (a) => api(a, 'contacts_list', { p_ctx: a.ctx })],
  ['retention_get', ['admin'], (a) => api(a, 'retention_get', { p_ctx: a.ctx })],
  ['audit_list', ['auditor'], (a) => api(a, 'audit_list', { p_ctx: a.ctx, p_filters: {} })],
  ['audit_verify', ['auditor'], (a) => api(a, 'audit_verify', { p_ctx: a.ctx })],
  ['jobs_list', [], (a) => api(a, 'jobs_list', { p_ctx: a.ctx, p_filters: {} })],
  ['mappings_list', [], (a) => api(a, 'mappings_list', { p_ctx: a.ctx })],
  ['drafts_list', ['requester'], (a) => api(a, 'drafts_list', { p_ctx: a.ctx })],
  ['requests_list', ['requester', 'approver', 'tech'], (a) => api(a, 'requests_list', { p_ctx: a.ctx, p_filters: {} })],
  ['products_list', ['requester', 'approver', 'tech', 'admin'], (a) => api(a, 'products_list', { p_ctx: a.ctx, p_include_inactive: false })],
  ['stock_list', ['requester', 'approver', 'tech', 'admin'], (a) => api(a, 'stock_list', { p_ctx: a.ctx })],
  ['forms_list', ['requester', 'approver', 'tech', 'admin'], (a) => api(a, 'forms_list', { p_ctx: a.ctx })],
  ['employees_search', ['tech'], (a) => api(a, 'employees_search', { p_ctx: a.ctx, p_query: 'thornton' })],
  ['dashboard', ROLES, (a) => api(a, 'dashboard', { p_ctx: a.ctx })],
  ['me', ROLES, (a) => api(a, 'me')],
];

describe('A07 read functions by role', () => {
  for (const [name, allowed, call] of reads) {
    it(`${name}: ${allowed.length === ROLES.length ? 'every role' : allowed.length ? allowed.join(', ') : 'no company role'}`, async () => {
      for (const role of ROLES) {
        const expected = allowed.includes(role) ? 'ok' : '403';
        expect(await outcome(call(actors[role])), `${name} as ${role}`).toBe(expected);
      }
    });
  }
});

describe('A07 write functions by role', () => {
  it('invitation_create, company_update, product_upsert: company administrator only', async () => {
    const calls: Array<[string, (a: Actor) => Promise<unknown>]> = [
      ['invitation_create', (a) => api(a, 'invitation_create', { p_ctx: a.ctx, p_key: key(), p_payload: { email: `new.${uniq()}@${w.domain}`, displayName: 'Pat Person', roles: ['requester'] } })],
      ['company_update', (a) => api(a, 'company_update', { p_ctx: a.ctx, p_payload: { urgentAckMinutes: 20 }, p_expected_version: 1 })],
      ['product_upsert', (a) => api(a, 'product_upsert', { p_ctx: a.ctx, p_payload: { vendor: 'Vend', sku: `S${uniq()}`, name: `Thing ${uniq()}`, category: 'custom', model: 'unlimited' }, p_expected_version: 0 })],
    ];
    for (const [name, call] of calls) {
      for (const role of ROLES.filter((r) => r !== 'admin')) expect(await outcome(call(actors[role])), `${name} as ${role}`).toBe('403');
      expect(await outcome(call(actors.admin)), `${name} as admin`).toBe('ok');
    }
  });

  it('employee_upsert: technician only; the directory is not editable by the company administrator', async () => {
    const call = (a: Actor) => api(a, 'employee_upsert', {
      p_ctx: a.ctx, p_expected_version: 0,
      p_payload: { employeeRef: `E${uniq()}`, givenName: 'Ada', familyName: 'Byron', workEmail: `ada.${uniq()}@${w.domain}`, jobTitle: 'Engineer', state: 'active' },
    });
    for (const role of ['requester', 'approver', 'admin', 'auditor'] as Role[]) expect(await outcome(call(actors[role])), role).toBe('403');
    expect(await outcome(call(actors.tech))).toBe('ok');
  });

  it('request_decide: approver only (the proof alone does not grant the right)', async () => {
    for (const role of ['requester', 'tech', 'admin', 'auditor'] as Role[]) {
      const a = actors[role];
      const token = await proof(a, 'request.decide', requestId, 1, { decision: 'approve' });
      const call = api(a, 'request_decide', { p_ctx: a.ctx, p_key: key(), p_payload: { requestId, decision: 'approve', revision: 1 }, p_proof: token });
      expect(await outcome(call), role).toBe('403');
    }
    const a = actors.approver;
    const token = await proof(a, 'request.decide', requestId, 1, { decision: 'approve' });
    const done = await api(a, 'request_decide', { p_ctx: a.ctx, p_key: key(), p_payload: { requestId, decision: 'approve', revision: 1 }, p_proof: token });
    expect(done.state).toBe('approved');
  });

  it('request_start and request_complete: fulfilment staff only', async () => {
    for (const role of ['requester', 'approver', 'admin', 'auditor'] as Role[]) {
      const a = actors[role];
      expect(await outcome(api(a, 'request_start', { p_ctx: a.ctx, p_key: key(), p_payload: { requestId } })), role).toBe('403');
      expect(await outcome(api(a, 'request_complete', { p_ctx: a.ctx, p_key: key(), p_payload: { requestId } })), role).toBe('403');
    }
    const a = actors.tech;
    expect(await outcome(api(a, 'request_start', { p_ctx: a.ctx, p_key: key(), p_payload: { requestId } }))).toBe('ok');
  });

  it('request_submit: requesters only; staff, approvers, administrators and auditors cannot create requests', async () => {
    const form = await formFor(w.company, 'onboard');
    const payload = { kind: 'onboard', formId: form.id, formVersion: form.version, effectiveLocal: '2027-03-01T09:00', answers: onboardAnswers(null) };
    for (const role of ['approver', 'tech', 'admin', 'auditor'] as Role[]) {
      const a = actors[role];
      expect(await outcome(api(a, 'request_submit', { p_ctx: a.ctx, p_key: key(), p_payload: payload })), role).toBe('403');
    }
    const a = actors.requester;
    expect(await outcome(api(a, 'request_submit', { p_ctx: a.ctx, p_key: key(), p_payload: payload }))).toBe('ok');
  });

  it('visibility of one request: the creator and the people who work or approve see it; others get 404', async () => {
    const seen: Record<string, string> = {};
    for (const role of ROLES) seen[role] = await outcome(api(actors[role], 'request_get', { p_ctx: actors[role].ctx, p_request_id: requestId }));
    expect(seen.requester).toBe('ok');
    expect(seen.approver).toBe('ok');
    expect(seen.admin).toBe('404');
    expect(seen.auditor).toBe('404');
  });
});

describe('A07 roles outside the company context', () => {
  it('company roles cannot use the control workspace; operators work there under their own context', async () => {
    for (const role of ROLES) {
      expect(await outcome(api(actors[role], 'admin_companies', { p_search: null, p_limit: 5, p_offset: 0 })), role).toBe('403');
    }
    const control = await signIn(w.op1, null, 'control');
    expect(await outcome(api(control, 'admin_companies', { p_search: null, p_limit: 5, p_offset: 0 }))).toBe('ok');
  });

  it('an operator carries no company role into a client company without a grant', async () => {
    const control = await signIn(w.op1, null, 'control');
    const forged = { companyId: w.company, contextVersion: 1 };
    expect(await outcome(api(control, 'members_list', { p_ctx: forged }))).not.toBe('ok');
    expect(await outcome(api(control, 'requests_list', { p_ctx: forged, p_filters: {} }))).not.toBe('ok');
  });

  it('the anonymous role calls nothing', async () => {
    expect(await outcome(apiAnon('me'))).toBe('403');
    expect(await outcome(apiAnon('dashboard', { p_ctx: actors.requester.ctx }))).toBe('403');
  });
});
