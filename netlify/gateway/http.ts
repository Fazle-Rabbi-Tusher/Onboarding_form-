// Request and response plumbing shared by every route.
import { API_SECURITY_HEADERS } from '../../shared/security-headers.ts';

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: string | null;
  readonly headers: Record<string, string>;
  constructor(status: number, code: string, detail: string | null = null, headers: Record<string, string> = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.headers = headers;
  }
}

export const unauthenticated = (): HttpError => new HttpError(401, 'unauthenticated');
export const notFound = (): HttpError => new HttpError(404, 'not_found');

export const COOKIE_NAME = '__Host-portal';

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

/** Session cookie only: no Expires, so it is not persisted across browser restarts. */
export function sessionCookie(handle: string): string {
  return `${COOKIE_NAME}=${handle}; Path=/; Secure; HttpOnly; SameSite=Strict`;
}

export function clearedCookie(): string {
  return `${COOKIE_NAME}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
}

export interface Reply {
  status?: number;
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
}

export function jsonResponse(reply: Reply, correlationId: string): Response {
  const headers = new Headers(API_SECURITY_HEADERS);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('X-Correlation-Id', correlationId);
  for (const [k, v] of Object.entries(reply.headers ?? {})) headers.set(k, v);
  if (reply.cookie) headers.append('Set-Cookie', reply.cookie);
  const status = reply.status ?? 200;
  const body = status === 204 ? null : JSON.stringify(reply.body ?? {});
  return new Response(body, { status, headers });
}

export function errorResponse(error: HttpError, correlationId: string, cookie?: string): Response {
  const body: Record<string, unknown> = { error: { code: error.code } };
  if (error.detail !== null) {
    const info = body.error as Record<string, unknown>;
    // Validation problems arrive as a JSON list of field errors; anything else is a short code.
    if (error.status === 422 && error.detail.startsWith('[')) {
      try {
        info.fields = JSON.parse(error.detail) as unknown;
      } catch {
        info.detail = 'validation';
      }
    } else if (/^[a-z0-9_.:-]{1,64}$/i.test(error.detail)) {
      info.detail = error.detail;
    }
  }
  body.correlationId = correlationId;
  return jsonResponse({ status: error.status, body, headers: error.headers, ...(cookie ? { cookie } : {}) }, correlationId);
}

/** Downloads: exact type, never sniffed, never cached, always an attachment. */
export function fileResponse(bytes: Uint8Array, mime: string, fileName: string, correlationId: string): Response {
  const headers = new Headers(API_SECURITY_HEADERS);
  const ascii = fileName.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120) || 'download';
  headers.set('Content-Type', mime);
  headers.set('Content-Length', String(bytes.byteLength));
  headers.set('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName).slice(0, 400)}`);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('X-Correlation-Id', correlationId);
  return new Response(bytes as unknown as ConstructorParameters<typeof Response>[0], { status: 200, headers });
}

/** Reads at most `limit` bytes. A larger body is refused without buffering all of it. */
export async function readBody(request: Request, limit: number): Promise<Uint8Array> {
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d{1,12}$/.test(declared) || Number(declared) > limit)) {
    throw new HttpError(413, 'too_large');
  }
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError(413, 'too_large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function parseJson(bytes: Uint8Array): unknown {
  if (bytes.byteLength === 0) return {};
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new HttpError(400, 'bad_request', 'json');
  }
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Structured log line. Callers pass identifiers, codes and durations only. */
export function log(level: 'info' | 'warn' | 'error', event: string, fields: Record<string, string | number | boolean | null> = {}): void {
  const line = JSON.stringify({ level, event, at: new Date().toISOString(), ...fields });
  // The platform collects standard output as the application log.
  // eslint-disable-next-line no-console
  if (level === 'error') console.error(line);
  // eslint-disable-next-line no-console
  else console.log(line);
}
