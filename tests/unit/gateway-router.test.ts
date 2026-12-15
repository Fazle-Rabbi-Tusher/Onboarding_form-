// Route matching, plus the request checks the gateway makes before it ever looks for a
// session. Nothing here reaches a database: every request below is refused first.
import { describe, expect, it } from 'vitest';
import { handle } from '../../netlify/gateway/app.ts';
import { defineRoute, matchRoute, type Route } from '../../netlify/gateway/router.ts';
import { ROUTES } from '../../netlify/gateway/routes/index.ts';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const ORIGIN = 'https://localhost:8443';
const ENV = {
  PORTAL_ENV: 'local',
  PORTAL_ORIGIN: ORIGIN,
  // Nothing listens here; the tests below are all refused before a query is made.
  DATABASE_URL: 'postgresql://portal_app:pw@127.0.0.1:1/postgres',
  SMTP_URL: 'smtp://127.0.0.1:1',
  PORTAL_SECRET: Buffer.alloc(32, 1).toString('base64'),
  MAIL_FROM: 'portal@ictechnology.com.au',
} as NodeJS.ProcessEnv;

const noop = async (): Promise<unknown> => ({});
const table: Route[] = [
  defineRoute('GET', '/things', { access: 'user', handler: noop }),
  defineRoute('POST', '/things/:id/remove', { access: 'staff', handler: noop }),
];

async function call(method: string, path: string, init: { headers?: Record<string, string>; body?: string } = {}) {
  const response = await handle(new Request(`${ORIGIN}/api${path}`, { method, headers: init.headers, body: init.body }), {}, ENV);
  return { status: response.status, body: (await response.json()) as { error?: { code: string } } };
}

describe('matchRoute', () => {
  it('matches by method and path and captures UUID parameters', () => {
    const match = matchRoute(table, 'POST', `/things/${ID}/remove`);
    expect(match !== null && match !== 'method' ? match.params : null).toEqual({ id: ID });
    expect(matchRoute(table, 'POST', '/things')).toBe('method');
    expect(matchRoute(table, 'GET', '/nothing')).toBeNull();
  });

  it('only lets lowercase UUIDs reach a parameter', () => {
    expect(matchRoute(table, 'POST', '/things/42/remove')).toBeNull();
    expect(matchRoute(table, 'POST', `/things/${ID.toUpperCase()}/remove`)).toBeNull();
    expect(matchRoute(table, 'POST', '/things/../remove')).toBeNull();
  });

  it('has no duplicate routes, and only sign-in is public', () => {
    const keys = ROUTES.map((route) => `${route.method} ${route.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(ROUTES.filter((route) => route.access === 'public').map((route) => route.path).sort())
      .toEqual(['/auth/code', '/auth/logout', '/auth/verify', '/session']);
    expect(ROUTES.filter((route) => route.path.startsWith('/admin')).every((route) => route.access === 'staff')).toBe(true);
  });
});

describe('request checks before any session lookup', () => {
  it('refuses a state change from another origin', async () => {
    const reply = await call('POST', '/auth/code', { headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' });
    expect(reply.status).toBe(403);
  });

  it('refuses a state change with no origin', async () => {
    expect((await call('POST', '/auth/code', { headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(403);
  });

  it('refuses cross-site fetches', async () => {
    expect((await call('GET', '/session', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
  });

  it('refuses form posts', async () => {
    const reply = await call('POST', '/auth/code', { headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN }, body: 'email=a' });
    expect(reply.status).toBe(415);
  });

  it('validates the body before anything else', async () => {
    const reply = await call('POST', '/auth/code', { headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: '{"email":"x","extra":1}' });
    expect(reply.status).toBe(422);
    expect(reply.body.error?.code).toBe('validation');
  });

  it('answers unknown paths and methods without detail', async () => {
    expect((await call('GET', '/nothing')).status).toBe(404);
    expect((await call('GET', '/auth/code')).status).toBe(405);
  });

  it('fails closed when the configuration is broken', async () => {
    const response = await handle(new Request(`${ORIGIN}/api/session`), {}, { ...ENV, PORTAL_SECRET: 'short' });
    expect(response.status).toBe(503);
  });
});
