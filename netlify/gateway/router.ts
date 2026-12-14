// Route table types and matching. Routes are declared once and drive request handling,
// input validation and the generated OpenAPI description.
import type { z } from 'zod';
import type { GatewayConfig } from './config.ts';
import type { Reply } from './http.ts';
import type { Live } from './session.ts';

export type Access =
  /** No session needed. */
  | 'public'
  /** A session in any stage (email code sent, code verified or active). */
  | 'session'
  /** A fully signed-in session: email code and approved authenticator. */
  | 'active';

export interface RawBody {
  types: readonly string[];
  maxBytes: number;
}

export interface RouteContext<B = unknown, Q = unknown> {
  config: GatewayConfig;
  request: Request;
  params: Record<string, string>;
  query: Q;
  body: B;
  raw: Uint8Array;
  /** Idempotency-Key header, present on routes that declare `idempotent`. */
  key: string;
  correlationId: string;
  clientIp: string;
  live: Live | null;
  /**
   * The company context this browser tab believes is current. It is an assertion, not
   * authority: the database compares it with the session and refuses a stale tab.
   */
  ctx: { companyId: string | null; contextVersion: string | null };
  rpc<T = unknown>(fn: string, args?: Record<string, unknown>): Promise<T>;
  proof(action: string, objectId: string | null, revision: number | null, content: unknown): Promise<string>;
  defer(work: Promise<unknown>): void;
}

export class Out {
  readonly reply: Reply;
  constructor(reply: Reply) {
    this.reply = reply;
  }
}

export interface Route {
  method: 'GET' | 'POST';
  path: string;
  summary: string;
  tag: string;
  access: Access;
  body?: z.ZodType;
  query?: z.ZodType;
  raw?: RawBody;
  idempotent?: boolean;
  /** Skip the per-request idle-timer touch (used by passive polling). */
  passive?: boolean;
  // Each route narrows the body and query types itself, after validation.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler(c: RouteContext<any, any>): Promise<unknown>;
  pattern: RegExp;
  names: string[];
}

export type RouteSpec = Omit<Route, 'pattern' | 'names' | 'method' | 'path'>;

export function defineRoute(method: 'GET' | 'POST', path: string, spec: RouteSpec): Route {
  const names: string[] = [];
  const source = path
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) {
        names.push(segment.slice(1));
        return '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { ...spec, method, path, names, pattern: new RegExp(`^${source}$`) };
}

export interface Match {
  route: Route;
  params: Record<string, string>;
}

/** Every path parameter is a UUID by construction, so nothing else can reach a handler. */
export function matchRoute(routes: readonly Route[], method: string, path: string): Match | 'method' | null {
  let pathMatched = false;
  for (const route of routes) {
    const m = route.pattern.exec(path);
    if (!m) continue;
    pathMatched = true;
    if (route.method !== method) continue;
    const params: Record<string, string> = {};
    route.names.forEach((name, i) => {
      params[name] = m[i + 1] ?? '';
    });
    return { route, params };
  }
  return pathMatched ? 'method' : null;
}
