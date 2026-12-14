// The backend-for-frontend. One function handles every /api/* request:
// origin and forgery checks, bounded input, session, validation, then the route.
import { randomUUID } from 'node:crypto';
import { ConfigError, loadConfig, type GatewayConfig } from './config.ts';
import { csrfTokenFor, newProof, safeEqual } from './crypto.ts';
import {
  HttpError, clearedCookie, errorResponse, jsonResponse, log, parseJson, readBody, unauthenticated,
} from './http.ts';
import { Out, matchRoute, type Route, type RouteContext } from './router.ts';
import { ROUTES } from './routes/index.ts';
import { accessToken, loadLive, type Live } from './session.ts';
import { storeCall } from './store.ts';
import { rpc } from './upstream.ts';

export interface RequestMeta {
  clientIp?: string | null;
  waitUntil?: (work: Promise<unknown>) => void;
}

const JSON_LIMIT = 256 * 1024;
const KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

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
  if (site !== null && site !== 'same-origin') throw new HttpError(403, 'forbidden', 'origin');
  const origin = request.headers.get('origin');
  if (unsafe) {
    // A state-changing request must come from the portal's own pages. No CORS is offered.
    if (origin !== config.origin) throw new HttpError(403, 'forbidden', 'origin');
  } else if (origin !== null && origin !== config.origin) {
    throw new HttpError(403, 'forbidden', 'origin');
  }
}

function queryObject(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of url.searchParams) {
    if (k in out) throw new HttpError(400, 'bad_request', 'query');
    out[k] = v;
  }
  return out;
}

function validation(issues: ReadonlyArray<{ path: PropertyKey[]; code?: string }>): HttpError {
  const fields = issues.slice(0, 20).map((issue) => ({
    field: issue.path.map(String).join('.') || '_form',
    code: issue.code === 'unrecognized_keys' ? 'unknown_field' : 'invalid',
  }));
  return new HttpError(422, 'validation', JSON.stringify(fields));
}

async function run(request: Request, config: GatewayConfig, meta: RequestMeta, correlationId: string): Promise<Response> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'not_found');
  const path = url.pathname.slice(4);
  if (path.length > 200) throw new HttpError(404, 'not_found');

  const match = matchRoute(ROUTES, request.method, path);
  if (match === null) throw new HttpError(404, 'not_found');
  if (match === 'method') throw new HttpError(405, 'method_not_allowed');
  const route: Route = match.route;
  const unsafe = route.method !== 'GET';
  checkOrigin(request, config, unsafe);

  // Bounded input, read before any work is done on the caller's behalf.
  let raw: Uint8Array = new Uint8Array();
  let body: unknown = {};
  if (unsafe) {
    const type = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (route.raw) {
      if (!route.raw.types.includes(type)) throw new HttpError(415, 'unsupported_media_type');
      raw = await readBody(request, route.raw.maxBytes);
    } else {
      if (type !== 'application/json') throw new HttpError(415, 'unsupported_media_type');
      raw = await readBody(request, JSON_LIMIT);
      body = parseJson(raw);
      if (route.body) {
        const parsed = route.body.safeParse(body);
        if (!parsed.success) throw validation(parsed.error.issues);
        body = parsed.data;
      } else if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0) {
        throw new HttpError(422, 'validation', '[{"field":"_form","code":"unknown_field"}]');
      }
    }
  }
  let query: unknown = {};
  const rawQuery = queryObject(url);
  if (route.query) {
    const parsed = route.query.safeParse(rawQuery);
    if (!parsed.success) throw validation(parsed.error.issues);
    query = parsed.data;
  } else if (Object.keys(rawQuery).length > 0) {
    throw new HttpError(400, 'bad_request', 'query');
  }

  let key = '';
  if (route.idempotent) {
    key = request.headers.get('idempotency-key') ?? '';
    if (!KEY_PATTERN.test(key)) throw new HttpError(400, 'idempotency_key_required');
  }

  const live: Live | null = await loadLive(config, request, !route.passive);
  if (route.access !== 'public' && !live) throw unauthenticated();
  if (route.access === 'active' && live?.row.next_step !== 'active') throw unauthenticated();
  if (unsafe && live) {
    const token = request.headers.get('x-csrf-token') ?? '';
    if (!safeEqual(token, csrfTokenFor(config, live.handle))) {
      // A session exists, so the request must prove it came from the portal's own script.
      if (route.access !== 'public') throw new HttpError(403, 'forbidden', 'csrf');
    }
  }

  const company = request.headers.get('x-portal-company');
  const version = request.headers.get('x-portal-context');
  const context: RouteContext = {
    config,
    request,
    params: match.params,
    query,
    body,
    raw,
    key,
    correlationId,
    clientIp: clientAddress(request, config, meta),
    live,
    ctx: {
      companyId: company && /^[0-9a-f-]{36}$/.test(company) ? company : null,
      contextVersion: version && /^[0-9]{1,9}$/.test(version) ? version : null,
    },
    async rpc<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
      if (!live) throw unauthenticated();
      return rpc<T>(config, await accessToken(config, live), fn, args);
    },
    async proof(action, objectId, revision, content): Promise<string> {
      if (!live) throw unauthenticated();
      const { token, digest } = newProof();
      await storeCall(config, 'proof_issue', [live.digest, digest, action, objectId, revision, content ?? {}]);
      return token;
    },
    defer(work: Promise<unknown>): void {
      const guarded = work.catch(() => undefined);
      if (meta.waitUntil) meta.waitUntil(guarded);
    },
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
    log('error', 'gateway.config_invalid', { reason: error instanceof ConfigError ? error.message : 'unexpected' });
    return errorResponse(new HttpError(503, 'unavailable'), correlationId);
  }
  let path = '';
  try {
    path = new URL(request.url).pathname;
    const response = await run(request, config, meta, correlationId);
    log('info', 'gateway.request', { method: request.method, path: redact(path), status: response.status, ms: Date.now() - started, correlationId });
    return response;
  } catch (error) {
    if (error instanceof HttpError) {
      log(error.status >= 500 ? 'warn' : 'info', 'gateway.request', {
        method: request.method, path: redact(path), status: error.status, code: error.code, ms: Date.now() - started, correlationId,
      });
      // A dead session's cookie is cleared so the browser stops presenting it.
      return errorResponse(error, correlationId, error.status === 401 && error.code === 'unauthenticated' ? clearedCookie() : undefined);
    }
    log('error', 'gateway.unhandled', { method: request.method, path: redact(path), correlationId, kind: error instanceof Error ? error.name : 'unknown' });
    return errorResponse(new HttpError(500, 'internal'), correlationId);
  }
}

/** Identifiers in paths are replaced so logs carry route shapes, not record references. */
function redact(path: string): string {
  return path.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, ':id').slice(0, 120);
}
