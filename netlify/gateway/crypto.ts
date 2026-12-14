// Session handles, token sealing and request-forgery tokens.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { GatewayConfig } from './config.ts';

const AAD = Buffer.from('ict-portal/session-tokens/v1');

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

export interface ProviderTokens {
  access: string;
  refresh: string;
}

/** AES-256-GCM. Layout: 12-byte nonce, 16-byte tag, ciphertext. */
export function sealTokens(config: GatewayConfig, tokens: ProviderTokens): { ciphertext: Buffer; version: string } {
  const key = config.tokenKeys.get(config.activeTokenKey);
  if (!key) throw new Error('active token key missing');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(AAD);
  const body = Buffer.concat([cipher.update(JSON.stringify(tokens), 'utf8'), cipher.final()]);
  return { ciphertext: Buffer.concat([nonce, cipher.getAuthTag(), body]), version: config.activeTokenKey };
}

export function openTokens(config: GatewayConfig, ciphertext: Buffer, version: string): ProviderTokens | null {
  const key = config.tokenKeys.get(version);
  if (!key || ciphertext.length < 29) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, ciphertext.subarray(0, 12));
    decipher.setAAD(AAD);
    decipher.setAuthTag(ciphertext.subarray(12, 28));
    const text = Buffer.concat([decipher.update(ciphertext.subarray(28)), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(text) as Partial<ProviderTokens>;
    if (typeof parsed.access !== 'string' || typeof parsed.refresh !== 'string') return null;
    return { access: parsed.access, refresh: parsed.refresh };
  } catch {
    return null;
  }
}

/** Bound to the session handle, so it changes whenever the handle rotates. */
export function csrfTokenFor(config: GatewayConfig, handle: string): string {
  return createHmac('sha256', config.csrfKey).update('csrf:').update(handle).digest('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Keyed hash for throttle buckets: addresses and emails are never stored in the clear. */
export function throttleKey(config: GatewayConfig, scope: string, value: string): Buffer {
  return createHmac('sha256', config.throttlePepper).update(scope).update('\0').update(value).digest();
}

export function newProof(): { token: string; digest: Buffer } {
  const token = randomBytes(32).toString('base64url');
  return { token, digest: digestOf(token) };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
