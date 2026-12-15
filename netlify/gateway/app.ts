// The API. One function handles every /api/* request: origin and forgery checks, bounded
// input, who is calling, validation, then the route.
import { randomUUID } from 'node:crypto';
import { ConfigError, loadConfig, type GatewayConfig } from './config.ts';
import { csrfTokenFor, safeEqual } from './crypto.ts';
import { db as database } from './db.ts';
import { HttpError, clearedCookie, errorResponse, jsonResponse, log, parseJson, readBody, unauthenticated } from './http.ts';
import { loadSession, resolve, type Me } from './identity.ts';
import { Out, matchRoute, type RouteContext } from './router.ts';
import { ROUTES } from './routes/index.ts';

export interface RequestMeta {
  clientIp?: string | null;
}

const JSON_LIMIT = 256 * 1024;

let cached: { source: NodeJS.ProcessEnv; config: GatewayConfig } | undefined;

function configFor(env: NodeJS.ProcessEnv): GatewayConfig {
  if (!cached || cached.source !== env) cached = { source: env, config: loadConfig(env) };
  return cached.config;
}

function clientAddress(request: Request, config: GatewayConfig, meta: RequestMeta): string {
  if (meta.clientIp) return meta.clientIp;
  if (config.clientIpHeader) {
    const value = request.headers.get(config.clientIpHeader);
    if (value) return value.split(',')[0]?.trim() || 'unknown';
  }
  return 'unknown';
}

function checkOrigin(request: Request, config: GatewayConfig, unsafe: boolean): void {
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin') throw new HttpError(403, 'forbidden');
  const origin = request.headers.get('origin');
  // A state-changing request must come from the portal's own pages. No CORS is offered.
  if (unsafe ? origin !== config.origin : origin !== null && origin !== config.origin) throw new HttpError(403, 'forbidden');
}

function queryObject(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of url.searchParams) {
    if (k in out) throw new HttpError(400, 'bad_request');
    out[k] = v;
  }
  return out;
}

function validation(issues: ReadonlyArray<{ path: PropertyKey[]; code?: string }>): HttpError {
  return new HttpError(422, 'validation', issues.slice(0, 20).map((issue) => ({
    field: issue.path.map(String).join('.') || '_form',
    code: issue.code === 'unrecognized_keys' ? 'unknown_field' : 'invalid',
  })));
}

const NOBODY: Me = { email: '', staff: false, company: null };

async function run(request: Request, config: GatewayConfig, meta: RequestMeta, correlationId: string): Promise<Response> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'not_found');
  const path = url.pathname.slice(4);
  if (path.length > 200) throw new HttpError(404, 'not_found');

  const match = matchRoute(ROUTES, request.method, path);
  if (match === null) throw new HttpError(404, 'not_found');
  if (match === 'method') throw new HttpError(405, 'method_not_allowed');
  const route = match.route;
  const unsafe = route.method !== 'GET';
  checkOrigin(request, config, unsafe);

  let body: unknown = {};
  if (unsafe) {
    const type = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (type !== 'application/json') throw new HttpError(415, 'unsupported_media_type');
    body = parseJson(await readBody(request, JSON_LIMIT));
    if (route.body) {
      const parsed = route.body.safeParse(body);
      if (!parsed.success) throw validation(parsed.error.issues);
      body = parsed.data;
    }
  }
  let query: unknown = {};
  const rawQuery = queryObject(url);
  if (route.query) {
    const parsed = route.query.safeParse(rawQuery);
    if (!parsed.success) throw validation(parsed.error.issues);
    query = parsed.data;
  } else if (Object.keys(rawQuery).length > 0) {
    throw new HttpError(400, 'bad_request');
  }

  const db = database(config);
  const session = await loadSession(db, request);
  let me = NOBODY;
  if (route.access !== 'public') {
    if (!session) throw unauthenticated();
    const resolved = await resolve(config, db, session.email);
    // The person's domain was removed from its company since they signed in.
    if (!resolved) throw unauthenticated();
    me = resolved;
    if (route.access === 'staff' && !me.staff) throw new HttpError(403, 'forbidden');
  }
  if (unsafe && session) {
    // A signed-in browser must prove the call came from the portal's own script.
    const token = request.headers.get('x-csrf-token') ?? '';
    if (!safeEqual(token, csrfTokenFor(config, session.handle))) throw new HttpError(403, 'csrf');
  }

  const context: RouteContext = {
    config, db, request, params: match.params, query, body, correlationId,
    clientIp: clientAddress(request, config, meta), session, me,
  };
  const result = await route.handler(context);
  if (result instanceof Response) return result;
  if (result instanceof Out) return jsonResponse(result.reply, correlationId);
  return jsonResponse({ body: result ?? {} }, correlationId);
}

/** Entry point shared by the Netlify Function, the local server and the tests. */
export async function handle(request: Request, meta: RequestMeta = {}, env: NodeJS.ProcessEnv = process.env): Promise<Response> {
  const correlationId = randomUUID();
  const started = Date.now();
  let config: GatewayConfig;
  try {
    config = configFor(env);
  } catch (error) {
    // Fail closed. The reason goes to the operator's log, never to the caller.
    log('error', 'api.config_invalid', { reason: error instanceof ConfigError ? error.message : 'unexpected' });
    return errorResponse(new HttpError(503, 'unavailable'), correlationId);
  }
  let path = '';
  try {
    path = new URL(request.url).pathname;
    const response = await run(request, config, meta, correlationId);
    log('info', 'api.request', { method: request.method, path: redact(path), status: response.status, ms: Date.now() - started, correlationId });
    return response;
  } catch (error) {
    if (error instanceof HttpError) {
      log(error.status >= 500 ? 'warn' : 'info', 'api.request', { method: request.method, path: redact(path), status: error.status, code: error.code, ms: Date.now() - started, correlationId });
      // A dead session's cookie is cleared so the browser stops presenting it.
      return errorResponse(error, correlationId, error.status === 401 && error.code === 'unauthenticated' ? clearedCookie() : undefined);
    }
    log('error', 'api.unhandled', { method: request.method, path: redact(path), correlationId, kind: error instanceof Error ? error.name : 'unknown' });
    return errorResponse(new HttpError(500, 'internal'), correlationId);
  }
}

/** Identifiers in paths are replaced so logs carry route shapes, not record references. */
function redact(path: string): string {
  return path.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, ':id').slice(0, 120);
}
