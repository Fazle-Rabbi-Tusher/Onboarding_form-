// Error codes are the only thing about a failure that leaves the worker: they go to the
// database (`worker_api.complete`), to the liveness record and to the log. Error messages
// never do, because driver and provider messages can contain hosts, addresses and input.
import { MailError } from './types.ts';

/** The shape the database accepts for an error code (`portal_private.safe_code`). */
const SAFE_CODE = /^[a-z0-9_.]{2,60}$/;

export function sanitiseCode(code: unknown, fallback = 'unclassified'): string {
  return typeof code === 'string' && SAFE_CODE.test(code) ? code : fallback;
}

/** A failure the worker raised itself, already reduced to a code. */
export class WorkerError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(sanitiseCode(code));
    this.name = 'WorkerError';
    this.code = sanitiseCode(code);
  }
}

/** Connection failures that prove nothing left this machine. */
const NOT_SENT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function codeOf(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const code = (value as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

/**
 * True only when a thrown network error proves the request never left: the connection was
 * refused or the name did not resolve. Anything else has to be treated as possibly sent.
 */
export function definitelyNotSent(error: unknown): boolean {
  const direct = codeOf(error);
  if (direct !== null && NOT_SENT_CODES.has(direct)) return true;
  const cause = typeof error === 'object' && error !== null ? (error as { cause?: unknown }).cause : undefined;
  const nested = codeOf(cause);
  return nested !== null && NOT_SENT_CODES.has(nested);
}

export function isAbort(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

/** Reduces anything thrown to a short code that is safe to store and to log. */
export function safeErrorCode(error: unknown): string {
  if (error instanceof WorkerError || error instanceof MailError) return sanitiseCode(error.code);
  if (isAbort(error)) return 'timeout';
  const code = codeOf(error) ?? codeOf(typeof error === 'object' && error !== null ? (error as { cause?: unknown }).cause : null);
  if (code !== null) {
    // SQLSTATE from the database driver, e.g. 57014 or PT422.
    if (/^[0-9A-Z]{5}$/.test(code)) return `db_${code.toLowerCase()}`;
    // System error names such as ECONNREFUSED.
    if (/^[A-Z][A-Z0-9_]{2,40}$/.test(code)) return `sys_${code.toLowerCase()}`;
  }
  if (error instanceof SyntaxError) return 'invalid_response';
  if (error instanceof TypeError) return 'network_error';
  return 'unclassified';
}
