// The only way the browser talks to the server: same-origin calls to /api.
//
// The session is an HttpOnly cookie that script cannot read. The request-forgery token is
// kept in memory only. Nothing is written to browser storage.

export interface FieldError {
  field: string;
  code: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields: FieldError[];
  readonly correlationId: string | null;
  readonly retryAfter: number | null;

  constructor(status: number, code: string, fields: FieldError[], correlationId: string | null, retryAfter: number | null) {
    super(code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.correlationId = correlationId;
    this.retryAfter = retryAfter;
  }
}

let csrf: string | null = null;
let onSignedOut: () => void = () => {};

export function setCsrf(value: string | null): void {
  csrf = value;
}

export function setSignedOutHook(hook: () => void): void {
  onSignedOut = hook;
}

export interface CallOptions {
  query?: Record<string, string | number | boolean | null | undefined>;
  signal?: AbortSignal;
  /** Do not react to a missing session (used while probing the session itself). */
  quiet?: boolean;
}

function buildUrl(path: string, query?: CallOptions['query']): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
  }
  const text = params.toString();
  return `/api${path}${text ? `?${text}` : ''}`;
}

async function send<T>(method: 'GET' | 'POST', path: string, body: unknown, options: CallOptions): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
    if (csrf) headers['X-CSRF-Token'] = csrf;
  }
  let response: Response;
  try {
    response = await fetch(buildUrl(path, options.query), {
      method, headers, body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(0, 'network', [], null, null);
  }
  if (response.ok) return (response.status === 204 ? undefined : await response.json()) as T;

  let code = 'error';
  let fields: FieldError[] = [];
  let correlationId: string | null = response.headers.get('X-Correlation-Id');
  try {
    const parsed = (await response.json()) as { error?: { code?: string; fields?: FieldError[] }; correlationId?: string };
    code = parsed.error?.code ?? code;
    fields = Array.isArray(parsed.error?.fields) ? parsed.error.fields : [];
    correlationId = parsed.correlationId ?? correlationId;
  } catch {
    // A non-JSON error (for example from the hosting edge) keeps the generic code.
  }
  const retryHeader = Number(response.headers.get('Retry-After'));
  if (response.status === 401 && code === 'unauthenticated' && !options.quiet) onSignedOut();
  throw new ApiError(response.status, code, fields, correlationId, Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : null);
}

export const api = {
  get<T = unknown>(path: string, options: CallOptions = {}): Promise<T> {
    return send<T>('GET', path, undefined, options);
  },
  post<T = unknown>(path: string, body?: unknown, options: CallOptions = {}): Promise<T> {
    return send<T>('POST', path, body, options);
  },
};
