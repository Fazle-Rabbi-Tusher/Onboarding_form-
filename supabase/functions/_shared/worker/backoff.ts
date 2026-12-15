// Bounded exponential backoff with jitter, for the worker's own waiting.
//
// The delay before a queued job is tried again is decided in the database
// (`portal_private.job_backoff`: 15 s doubling to 30 min, plus up to 25 %). This module is
// for the worker process itself: how long the local loop waits after consecutive failed
// runs, and how a vendor's Retry-After header is read.

export interface BackoffOptions {
  readonly baseMs: number;
  readonly maxMs: number;
  /** Fraction added on top, 0 to 1. The default is 0.25. */
  readonly jitter?: number;
}

/**
 * Delay after `failures` consecutive failures: base, 2x base, 4x base ... capped at max,
 * plus a random share of up to `jitter`. `random` is injected so the result is testable.
 */
export function backoffDelayMs(failures: number, options: BackoffOptions, random: () => number = Math.random): number {
  const n = Number.isFinite(failures) ? Math.max(1, Math.min(Math.floor(failures), 30)) : 1;
  const jitter = Math.min(1, Math.max(0, options.jitter ?? 0.25));
  const base = Math.max(0, options.baseMs);
  const capped = Math.min(Math.max(base, options.maxMs), base * 2 ** (n - 1));
  const r = Math.min(1, Math.max(0, random()));
  return Math.round(capped * (1 + r * jitter));
}

/** The same curve the database applies to a queued job, in seconds, without the jitter. */
export function queueBackoffSeconds(attempt: number): number {
  const n = Number.isFinite(attempt) ? Math.max(1, Math.min(Math.floor(attempt), 8)) : 1;
  return Math.min(1800, 15 * 2 ** (n - 1));
}

/**
 * Reads a Retry-After header: a number of seconds or an HTTP date. Returns milliseconds,
 * bounded, or null when the header is absent or unreadable.
 */
export function parseRetryAfter(header: string | null | undefined, nowMs: number, maxMs = 3_600_000): number | null {
  if (header === null || header === undefined) return null;
  const value = header.trim();
  if (value === '') return null;
  if (/^[0-9]{1,9}$/.test(value)) return Math.min(maxMs, Number(value) * 1000);
  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;
  return Math.min(maxMs, Math.max(0, at - nowMs));
}
