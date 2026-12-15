// Route table shape and matching, plus the request checks the gateway makes before it ever
// looks for a session. Nothing here reaches a database: every request below is refused first.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { handle } from '../../netlify/gateway/app.ts';
import { defineRoute, matchRoute, type Route } from '../../netlify/gateway/router.ts';
import { ROUTES } from '../../netlify/gateway/routes/index.ts';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const ORIGIN = 'https://localhost:8443';

const noop = async (): Promise<unknown> => ({});
const table: Route[] = [
  defineRoute('GET', '/things', { summary: 'List', tag: 'T', access: 'active', handler: noop }),
  defineRoute('POST', '/things', { summary: 'Add', tag: 'T', access: 'active', handler: noop }),
  defineRoute('GET', '/things/:id', { summary: 'One', tag: 'T', access: 'active', handler: noop }),
  defineRoute('POST', '/things/:id/notes/:noteId', { summary: 'Note', tag: 'T', access: 'active', handler: noop }),
  defineRoute('GET', '/a.b', { summary: 'Dot', tag: 'T', access: 'public', handler: noop }),
];

describe('defineRoute and matchRoute', () => {
  it('matches by method and path', () => {
    const match = matchRoute(table, 'POST', '/things');
    expect(match).not.toBeNull();
    expect(match !== 'method' && match?.route.summary).toBe('Add');
  });

  it('captures UUID path parameters by name', () => {
    const other = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
    const match = matchRoute(table, 'POST', `/things/${ID}/notes/${other}`);
    expect(match !== null && match !== 'method' ? match.params : null).toEqual({ id: ID, noteId: other });
  });

  it('only lets lowercase UUIDs reach a parameter', () => {
    expect(matchRoute(table, 'GET', '/things/42')).toBeNull();
    expect(matchRoute(table, 'GET', `/things/${ID.toUpperCase()}`)).toBeNull();
    expect(matchRoute(table, 'GET', `/things/${ID}/`)).toBeNull();
    expect(matchRoute(table, 'GET', `/things/${ID}x`)).toBeNull();
    expect(matchRoute(table, 'GET', '/things/../things')).toBeNull();
  });

  it('reports a known path with the wrong method separately from an unknown path', () => {
    expect(matchRoute(table, 'DELETE', '/things')).toBe('method');
    expect(matchRoute(table, 'POST', `/things/${ID}`)).toBe('method');
    expect(matchRoute(table, 'GET', '/nothing')).toBeNull();
  });

  it('treats literal path characters literally', () => {
    expect(matchRoute(table, 'GET', '/a.b')).not.toBeNull();
    expect(matchRoute(table, 'GET', '/aXb')).toBeNull();
  });
});

describe('the gateway route table', () => {
  it('declares every method and path once', () => {
    const seen = ROUTES.map((r) => `${r.method} ${r.path}`);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('gives every route a summary, a tag and a known access level', () => {
    for (const route of ROUTES) {
      expect(route.summary.length, route.path).toBeGreaterThan(3);
      expect(route.tag.length, route.path).toBeGreaterThan(0);
      expect(['public', 'session', 'active']).toContain(route.access);
      expect(route.path.startsWith('/'), route.path).toBe(true);
    }
  });

  it('keeps reads free of bodies and idempotency keys', () => {
    for (const route of ROUTES.filter((r) => r.method === 'GET')) {
      expect(route.body, route.path).toBeUndefined();
      expect(route.raw, route.path).toBeUndefined();
      expect(route.idempotent ?? false, route.path).toBe(false);
    }
  });

  it('never combines a JSON body schema with a raw upload', () => {
    for (const route of ROUTES) expect(Boolean(route.body && route.raw), route.path).toBe(false);
  });

  it('every route is reachable through matchRoute', () => {
    for (const route of ROUTES) {
      const path = route.path.replace(/:[A-Za-z]+/g, ID);
      const match = matchRoute(ROUTES, route.method, path);
      expect(match !== null && match !== 'method' ? `${match.route.method} ${match.route.path}` : null).toBe(`${route.method} ${route.path}`);
    }
  });
});

describe('gateway checks made before any session lookup', () => {
  const key = (): string => randomBytes(32).toString('base64');
  const env = {
    PORTAL_ENV: 'local',
    PORTAL_ORIGIN: ORIGIN,
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_ANON_KEY: `anon-${randomBytes(6).toString('hex')}`,
    SUPABASE_SERVICE_ROLE_KEY: `service-${randomBytes(6).toString('hex')}`,
    GATEWAY_DATABASE_URL: ['postgresql://portal_gateway:', randomBytes(6).toString('hex'), '@127.0.0.1:1/none'].join(''),
    SESSION_TOKEN_KEYS: `k1:${key()}`,
    SESSION_TOKEN_KEY_ACTIVE: 'k1',
    CSRF_KEY: key(),
    THROTTLE_PEPPER: key(),
  } as NodeJS.ProcessEnv;

  // The gateway writes one log line per request; keep the test output readable.
  beforeAll(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterAll(() => {
    vi.restoreAllMocks();
  });

  async function send(method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; body: any; headers: Headers }> {
    const init: RequestInit = { method, headers: { 'Sec-Fetch-Site': 'same-origin', ...headers } };
    if (body !== undefined) init.body = body;
    const response = await handle(new Request(`${ORIGIN}${path}`, init), {}, env);
    return { status: response.status, body: await response.json(), headers: response.headers };
  }

  const post = (path: string, headers: Record<string, string> = {}, body = '{}') =>
    send('POST', path, { Origin: ORIGIN, 'Content-Type': 'application/json', ...headers }, body);

  it('answers an unknown route with 404 in the shared error shape', async () => {
    const reply = await send('GET', '/api/nothing-here');
    expect(reply.status).toBe(404);
    expect(reply.body.error).toEqual({ code: 'not_found' });
    expect(reply.body.correlationId).toBe(reply.headers.get('x-correlation-id'));
    expect((await send('GET', '/not-api')).status).toBe(404);
    expect((await send('GET', `/api/${'x'.repeat(201)}`)).status).toBe(404);
  });

  it('answers a known path with the wrong method with 405', async () => {
    const reply = await send('DELETE', '/api/stock');
    expect(reply.status).toBe(405);
    expect(reply.body.error.code).toBe('method_not_allowed');
  });

  it('refuses a cross-site or foreign-origin request', async () => {
    expect((await send('GET', '/api/stock', { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect((await send('GET', '/api/stock', { Origin: 'https://evil.example' })).status).toBe(403);
    const missing = await send('POST', '/api/auth/logout', { 'Content-Type': 'application/json' }, '{}');
    expect(missing.status).toBe(403);
    expect(missing.body.error).toEqual({ code: 'forbidden', detail: 'origin' });
  });

  it('refuses a body that is not JSON, malformed JSON and unexpected fields', async () => {
    expect((await post('/api/auth/logout', { 'Content-Type': 'text/plain' })).status).toBe(415);
    const malformed = await post('/api/auth/logout', {}, '{');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error).toEqual({ code: 'bad_request', detail: 'json' });
    const extra = await post('/api/auth/logout', {}, '{"surprise":1}');
    expect(extra.status).toBe(422);
    expect(extra.body.error).toEqual({ code: 'validation', fields: [{ field: '_form', code: 'unknown_field' }] });
  });

  it('reports body validation problems field by field', async () => {
    const reply = await post(`/api/members/${ID}/roles/revoke`, {}, '{"role":"emperor","extra":true}');
    expect(reply.status).toBe(422);
    expect(reply.body.error.code).toBe('validation');
    expect(reply.body.error.fields).toEqual(expect.arrayContaining([{ field: 'role', code: 'invalid' }, { field: '_form', code: 'unknown_field' }]));
  });

  it('refuses an oversized body before reading it', async () => {
    const reply = await post('/api/auth/logout', { 'Content-Length': String(300 * 1024) }, '{}');
    expect(reply.status).toBe(413);
  });

  it('refuses unexpected or repeated query parameters', async () => {
    expect((await send('GET', '/api/stock?x=1')).status).toBe(400);
  });

  it.each([
    ['missing', undefined],
    ['too short', 'abc'],
    ['too long', 'a'.repeat(129)],
    ['bad characters', 'abcdefghijklmnop!'],
  ])('requires a well-formed Idempotency-Key on idempotent routes (%s)', async (_label, value) => {
    const route = ROUTES.find((r) => r.idempotent && !r.body && !r.raw);
    expect(route).toBeDefined();
    const path = `/api${(route as Route).path.replace(/:[A-Za-z]+/g, ID)}`;
    const reply = await post(path, value === undefined ? {} : { 'Idempotency-Key': value });
    expect(reply.status).toBe(400);
    expect(reply.body.error.code).toBe('idempotency_key_required');
  });

  it('fails closed with 503 when the configuration is invalid', async () => {
    const response = await handle(new Request(`${ORIGIN}/api/stock`), {}, { PORTAL_ENV: 'local' } as NodeJS.ProcessEnv);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'unavailable' } });
  });
});
