// RFC 6238 time-based codes (SHA-1, 30 s, 6 digits), for local sign-in helpers and tests.
import { createHmac } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(secret: string): Buffer {
  let bits = '';
  for (const ch of secret.replace(/=+$/, '').replace(/\s+/g, '').toUpperCase()) {
    const index = ALPHABET.indexOf(ch);
    if (index < 0) throw new Error('invalid base32');
    bits += index.toString(2).padStart(5, '0');
  }
  const out: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(Number.parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}

export function totp(secret: string, at: number = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const mac = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 15;
  const value = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(value).padStart(6, '0');
}

/** Milliseconds until the current 30-second step ends. */
export function totpRemainingMs(at: number = Date.now()): number {
  return 30_000 - (at % 30_000);
}

/**
 * A code that has not been used before for this secret. The provider refuses a repeated
 * code, so a caller that signs in twice inside one 30-second step waits for the next step.
 */
const lastStep = new Map<string, number>();
export async function nextTotp(secret: string): Promise<string> {
  for (;;) {
    const now = Date.now();
    const step = Math.floor(now / 30_000);
    if ((lastStep.get(secret) ?? -1) < step && totpRemainingMs(now) > 1_500) {
      lastStep.set(secret, step);
      return totp(secret, now);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(totpRemainingMs(now) + 50, 1_000)));
  }
}
