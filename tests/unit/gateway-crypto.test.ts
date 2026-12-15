import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { GatewayConfig } from '../../netlify/gateway/config.ts';
import {
  csrfTokenFor, digestOf, isHandle, newHandle, newProof, openTokens, safeEqual, sealTokens, sha256Hex, throttleKey,
} from '../../netlify/gateway/crypto.ts';

/** Only the key material matters to these functions; every key is generated for the run. */
function config(keys: Record<string, Buffer>, active: string, extra: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    env: 'local',
    origin: 'https://localhost:8443',
    supabaseUrl: 'http://127.0.0.1:54321',
    anonKey: 'unused',
    serviceKey: 'unused-too',
    databaseUrl: 'unused',
    tokenKeys: new Map(Object.entries(keys)),
    activeTokenKey: active,
    csrfKey: randomBytes(32),
    throttlePepper: randomBytes(32),
    clientIpHeader: null,
    authFloorMs: 0,
    ...extra,
  };
}

const tokens = { access: `access-${randomBytes(8).toString('hex')}`, refresh: `refresh-${randomBytes(8).toString('hex')}` };

describe('session handles', () => {
  it('are 32 random bytes in base64url and never repeat', () => {
    const a = newHandle();
    const b = newHandle();
    expect(isHandle(a)).toBe(true);
    expect(a).not.toBe(b);
    expect(Buffer.from(a, 'base64url')).toHaveLength(32);
  });

  it('rejects anything that is not handle-shaped', () => {
    expect(isHandle('')).toBe(false);
    expect(isHandle('a'.repeat(42))).toBe(false);
    expect(isHandle('a'.repeat(44))).toBe(false);
    expect(isHandle(`${'a'.repeat(42)}=`)).toBe(false);
    expect(isHandle(`${'a'.repeat(42)}+`)).toBe(false);
  });

  it('digests are SHA-256 and stable', () => {
    const handle = newHandle();
    expect(digestOf(handle)).toHaveLength(32);
    expect(digestOf(handle).equals(digestOf(handle))).toBe(true);
    expect(digestOf(handle).equals(digestOf(newHandle()))).toBe(false);
  });

  it('proof tokens come with their own digest', () => {
    const { token, digest } = newProof();
    expect(isHandle(token)).toBe(true);
    expect(digest.equals(digestOf(token))).toBe(true);
  });
});

describe('token sealing', () => {
  it('round-trips under the active key and names its version', () => {
    const c = config({ k1: randomBytes(32) }, 'k1');
    const sealed = sealTokens(c, tokens);
    expect(sealed.version).toBe('k1');
    expect(openTokens(c, sealed.ciphertext, sealed.version)).toEqual(tokens);
  });

  it('never seals the same tokens to the same bytes and never stores them in the clear', () => {
    const c = config({ k1: randomBytes(32) }, 'k1');
    const a = sealTokens(c, tokens).ciphertext;
    const b = sealTokens(c, tokens).ciphertext;
    expect(a.equals(b)).toBe(false);
    expect(a.toString('latin1')).not.toContain(tokens.access);
  });

  it('detects tampering with the nonce, tag or body', () => {
    const c = config({ k1: randomBytes(32) }, 'k1');
    const { ciphertext } = sealTokens(c, tokens);
    for (const at of [0, 12, 28, ciphertext.length - 1]) {
      const bad = Buffer.from(ciphertext);
      bad[at] = (bad[at] as number) ^ 0x01;
      expect(openTokens(c, bad, 'k1')).toBeNull();
    }
    expect(openTokens(c, ciphertext.subarray(0, 28), 'k1')).toBeNull();
    expect(openTokens(c, Buffer.concat([ciphertext, Buffer.from([0])]), 'k1')).toBeNull();
  });

  it('refuses an unknown version or the wrong key', () => {
    const c = config({ k1: randomBytes(32) }, 'k1');
    const { ciphertext } = sealTokens(c, tokens);
    expect(openTokens(c, ciphertext, 'k2')).toBeNull();
    expect(openTokens(config({ k1: randomBytes(32) }, 'k1'), ciphertext, 'k1')).toBeNull();
  });

  it('keeps old sessions readable after the active key rotates, and drops them once the old key is removed', () => {
    const k1 = randomBytes(32);
    const k2 = randomBytes(32);
    const before = config({ k1 }, 'k1');
    const old = sealTokens(before, tokens);

    const rotated = config({ k1, k2 }, 'k2');
    expect(openTokens(rotated, old.ciphertext, old.version)).toEqual(tokens);
    const fresh = sealTokens(rotated, tokens);
    expect(fresh.version).toBe('k2');
    expect(openTokens(rotated, fresh.ciphertext, 'k1')).toBeNull();

    const retired = config({ k2 }, 'k2');
    expect(openTokens(retired, old.ciphertext, old.version)).toBeNull();
    expect(openTokens(retired, fresh.ciphertext, fresh.version)).toEqual(tokens);
  });

  it('refuses to seal when the active key is missing', () => {
    expect(() => sealTokens(config({ k1: randomBytes(32) }, 'k2'), tokens)).toThrow('active token key missing');
  });
});

describe('request-forgery tokens', () => {
  it('verify for the same handle and differ for another handle or key', () => {
    const c = config({ k1: randomBytes(32) }, 'k1');
    const handle = newHandle();
    const token = csrfTokenFor(c, handle);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(safeEqual(token, csrfTokenFor(c, handle))).toBe(true);
    expect(safeEqual(token, csrfTokenFor(c, newHandle()))).toBe(false);
    expect(safeEqual(token, csrfTokenFor(config({ k1: randomBytes(32) }, 'k1'), handle))).toBe(false);
  });
});

describe('safeEqual', () => {
  it('compares exactly, including length and multi-byte text', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', '')).toBe(true);
    expect(safeEqual('é', 'e')).toBe(false);
  });
});

describe('throttle keys and file digests', () => {
  it('are keyed by the pepper and separated by scope', () => {
    const c = config({ k1: randomBytes(32) }, 'k1');
    const a = throttleKey(c, 'email', 'jo@client.example');
    expect(a).toHaveLength(32);
    expect(a.equals(throttleKey(c, 'email', 'jo@client.example'))).toBe(true);
    expect(a.equals(throttleKey(c, 'ip', 'jo@client.example'))).toBe(false);
    const other = config({ k1: randomBytes(32) }, 'k1');
    expect(a.equals(throttleKey(other, 'email', 'jo@client.example'))).toBe(false);
  });

  it('hashes file bytes to lowercase hex', () => {
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
