// The only way the browser talks to the server: same-origin calls to /api.
//
// Nothing here is kept beyond the life of the page. The request-forgery token and the
// company context live in memory; the session itself is an HttpOnly cookie that script
// cannot read. No tokens, answers or HR data are written to localStorage, sessionStorage,
// IndexedDB or a service worker cache.

export interface FieldError {
  field: string;
  code: string;
  /** For an ambiguous local time: the UTC offsets to choose between. */
  offsets?: string[];
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: string | null;
  readonly fields: FieldError[];
  readonly correlationId: string | null;
  readonly retryAfter: number | null;

  constructor(status: number, code: string, detail: string | null, fields: FieldError[], correlationId: string | null, retryAfter: number | null) {
    super(code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.fields = fields;
    this.correlationId = correlationId;
    this.retryAfter = retryAfter;
  }
}

export interface TabContext {
  companyId: string | null;
  version: number | null;
}

interface Hooks {
  /** The session is gone: return to sign-in. */
  onSignedOut(): void;
  /** This tab's company or access no longer matches the session. */
  onStaleContext(): void;
  /** Ask for a fresh authenticator code. Resolves true once the check succeeded. */
  requestStepUp(): Promise<boolean>;
}

let csrf: string | null = null;
let tab: TabContext = { companyId: null, version: null };
let hooks: Hooks = { onSignedOut: () => {}, onStaleContext: () => {}, requestStepUp: async () => false };

export function setCsrf(value: string | null): void {
  csrf = value;
}
export function setTabContext(value: TabContext): void {
  tab = value;
}
export function getTabContext(): TabContext {
  return tab;
}
export function setApiHooks(value: Partial<Hooks>): void {
  hooks = { ...hooks, ...value };
}

/** A new key for one user intent. Reuse the same key when retrying that same intent. */
export function newKey(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface CallOptions {
  query?: Record<string, string | number | boolean | null | undefined>;
  /** Idempotency key for a retryable command. */
  key?: string;
  /** Raw upload instead of JSON. */
  raw?: { type: string; body: Blob | ArrayBuffer | string; fileName?: string };
  signal?: AbortSignal;
  /** Do not react to a missing session (used while probing the session itself). */
  quiet?: boolean;
}

export interface FileResult {
  blob: Blob;
  fileName: string;
  truncated: boolean;
}

function buildUrl(path: string, query?: CallOptions['query']): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
  }
  const text = params.toString();
  return `/api${path}${text ? `?${text}` : ''}`;
}

async function refreshCsrf(): Promise<boolean> {
  try {
    const response = await fetch('/api/session', { credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json' } });
    if (!response.ok) return false;
    const body = (await response.json()) as { csrf: string | null };
    csrf = body.csrf;
    return csrf !== null;
  } catch {
    return false;
  }
}

async function send(method: 'GET' | 'POST', path: string, body: unknown, options: CallOptions, attempt: number): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  // The context headers say what this tab believes; the server compares and refuses a stale tab.
  if (tab.companyId) headers['X-Portal-Company'] = tab.companyId;
  if (tab.version !== null) headers['X-Portal-Context'] = String(tab.version);
  let payload: BodyInit | undefined;
  if (method === 'POST') {
    if (csrf) headers['X-CSRF-Token'] = csrf;
    if (options.key) headers['Idempotency-Key'] = options.key;
    if (options.raw) {
      headers['Content-Type'] = options.raw.type;
      if (options.raw.fileName) headers['X-File-Name'] = encodeURIComponent(options.raw.fileName);
      payload = options.raw.body;
    } else {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body ?? {});
    }
  }
  let response: Response;
  try {
    response = await fetch(buildUrl(path, options.query), {
      method, headers, body: payload, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      referrerPolicy: 'no-referrer', signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(0, 'network', null, [], null, null);
  }
  if (response.ok) {
    // Lets the idle warning know the session was just used.
    if (path !== '/session') window.dispatchEvent(new Event('portal:api-call'));
    return response;
  }

  let code = 'error';
  let detail: string | null = null;
  let fields: FieldError[] = [];
  let correlationId: string | null = response.headers.get('X-Correlation-Id');
  try {
    const parsed = (await response.json()) as { error?: { code?: string; detail?: string; fields?: FieldError[] }; correlationId?: string };
    code = parsed.error?.code ?? code;
    detail = parsed.error?.detail ?? null;
    fields = Array.isArray(parsed.error?.fields) ? parsed.error.fields : [];
    correlationId = parsed.correlationId ?? correlationId;
  } catch {
    // A non-JSON error (for example from the hosting edge) keeps the generic code.
  }
  const retryHeader = Number(response.headers.get('Retry-After'));
  const retryAfter = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : null;

  // The handle rotated in another tab: fetch the new forgery token and try once more. The
  // context headers are deliberately left as this tab last knew them, so a changed company
  // is still refused below rather than silently adopted.
  if (response.status === 403 && detail === 'csrf' && attempt === 0 && (await refreshCsrf())) {
    return send(method, path, body, options, 1);
  }
  if (response.status === 403 && code === 'step_up_required' && attempt < 2 && path !== '/auth/step-up') {
    if (await hooks.requestStepUp()) return send(method, path, body, options, 2);
  }
  if (response.status === 401 && code === 'unauthenticated' && !options.quiet) hooks.onSignedOut();
  if (response.status === 409 && (code === 'stale_context' || code === 'no_context') && !options.quiet) hooks.onStaleContext();
  throw new ApiError(response.status, code, detail, fields, correlationId, retryAfter);
}

async function json<T>(response: Response): Promise<T> {
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export const api = {
  async get<T = unknown>(path: string, options: CallOptions = {}): Promise<T> {
    return json<T>(await send('GET', path, undefined, options, 0));
  },
  async post<T = unknown>(path: string, body?: unknown, options: CallOptions = {}): Promise<T> {
    return json<T>(await send('POST', path, body, options, 0));
  },
  /** A call whose answer is a file (CSV export or an attachment). */
  async file(method: 'GET' | 'POST', path: string, body?: unknown, options: CallOptions = {}): Promise<FileResult> {
    const response = await send(method, path, body, options, 0);
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const match = /filename="([^"]{1,200})"/.exec(disposition);
    return {
      blob: await response.blob(),
      fileName: match?.[1] ?? 'download',
      truncated: response.headers.get('X-Export-Truncated') === 'true',
    };
  },
};

/** Hand a downloaded file to the browser's save dialog without navigating to it. */
export function saveFile(result: FileResult): void {
  const url = URL.createObjectURL(result.blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = result.fileName;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
