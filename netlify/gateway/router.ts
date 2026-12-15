// Route table types and matching.
import type { z } from 'zod';
import type { GatewayConfig } from './config.ts';
import type { Db } from './db.ts';
import type { Reply } from './http.ts';
import type { Me, Session } from './identity.ts';

export type Access =
  /** No sign-in needed. */
  | 'public'
  /** Anyone signed in: client company people and IC Technology staff. */
  | 'user'
  /** IC Technology staff only. */
  | 'staff';

export interface RouteContext<B = unknown, Q = unknown> {
  config: GatewayConfig;
  db: Db;
  request: Request;
  params: Record<string, string>;
  query: Q;
  body: B;
  correlationId: string;
  clientIp: string;
  session: Session | null;
  /** Present on every route except public ones. */
  me: Me;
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
  access: Access;
  body?: z.ZodType;
  query?: z.ZodType;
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
