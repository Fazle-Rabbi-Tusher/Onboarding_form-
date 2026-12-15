// Session handles, sign-in code hashes and request-forgery tokens.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { GatewayConfig } from './config.ts';

/** A new opaque session handle. Only its digest is ever stored. */
export function newHandle(): string {
  return randomBytes(32).toString('base64url');
}

export function isHandle(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function digestOf(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Six digits, uniformly random. */
export function newCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** Keyed hash of a sign-in code, bound to the address it was sent to. */
export function codeHash(config: GatewayConfig, email: string, code: string): Buffer {
  return createHmac('sha256', config.secret).update('code\0').update(email).update('\0').update(code).digest();
}

/** Keyed hash of the client address, for rate limits without storing addresses. */
export function clientHash(config: GatewayConfig, address: string): Buffer {
  return createHmac('sha256', config.secret).update('client\0').update(address).digest();
}

/** Bound to the session handle, so it changes with every sign-in. */
export function csrfTokenFor(config: GatewayConfig, handle: string): string {
  return createHmac('sha256', config.secret).update('csrf\0').update(handle).digest('base64url');
}

export function safeEqual(a: Uint8Array | string, b: Uint8Array | string): boolean {
  const x = typeof a === 'string' ? Buffer.from(a, 'utf8') : Buffer.from(a);
  const y = typeof b === 'string' ? Buffer.from(b, 'utf8') : Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
