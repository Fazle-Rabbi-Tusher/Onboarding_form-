// Server-side sessions. The browser holds one opaque cookie; the provider's tokens stay
// encrypted in the session store and are refreshed under a database lease with a fencing token.
import type { GatewayConfig } from './config.ts';
import { digestOf, isHandle, newHandle, openTokens, sealTokens } from './crypto.ts';
import { COOKIE_NAME, HttpError, readCookie, sessionCookie, sleep, unauthenticated } from './http.ts';
import { loadSessionRow, storeCall, type SessionRow } from './store.ts';
import { refreshGrant, type TokenGrant } from './upstream.ts';

export interface Live {
  handle: string;
  digest: Buffer;
  row: SessionRow;
}

export async function loadLive(config: GatewayConfig, request: Request, touch: boolean): Promise<Live | null> {
  const handle = readCookie(request, COOKIE_NAME);
  if (!handle || !isHandle(handle)) return null;
  const digest = digestOf(handle);
  const row = await loadSessionRow(config, digest, touch);
  return row ? { handle, digest, row } : null;
}

/** A fresh handle and its cookie. Every privilege change rotates the handle. */
export function rotation(): { handle: string; digest: Buffer; cookie: string } {
  const handle = newHandle();
  return { handle, digest: digestOf(handle), cookie: sessionCookie(handle) };
}

export function seal(config: GatewayConfig, grant: TokenGrant): { ciphertext: Buffer; version: string } {
  return sealTokens(config, { access: grant.access, refresh: grant.refresh });
}

const REFRESH_MARGIN_MS = 45_000;

function usable(config: GatewayConfig, row: SessionRow): string | null {
  if (!row.token_ciphertext || !row.token_key_version || !row.access_expires_at) return null;
  if (row.access_expires_at.getTime() - Date.now() <= REFRESH_MARGIN_MS) return null;
  return openTokens(config, row.token_ciphertext, row.token_key_version)?.access ?? null;
}

/**
 * Returns a provider access token that is valid for at least the refresh margin. Only one
 * request refreshes at a time: the lease is taken in the database, the provider is called
 * with no lock held, and the result is committed only if the fencing token still matches.
 */
export async function accessToken(config: GatewayConfig, live: Live): Promise<string> {
  const direct = usable(config, live.row);
  if (direct) return direct;
  if (!live.row.token_ciphertext || !live.row.token_key_version) throw unauthenticated();

  for (let attempt = 0; attempt < 12; attempt += 1) {
    const lease = await storeCall<{ granted: boolean; fence: string | number | null }>(config, 'session_refresh_begin', [live.digest, 10]);
    if (lease.granted && lease.fence !== null) {
      const fence = String(lease.fence);
      const current = await loadSessionRow(config, live.digest, false);
      if (!current || !current.token_ciphertext || !current.token_key_version) {
        throw unauthenticated();
      }
      const already = usable(config, current);
      if (already) {
        await storeCall(config, 'session_refresh_abort', [live.digest, fence, false]);
        live.row = current;
        return already;
      }
      const tokens = openTokens(config, current.token_ciphertext, current.token_key_version);
      if (!tokens) {
        await storeCall(config, 'session_refresh_abort', [live.digest, fence, true]);
        throw unauthenticated();
      }
      let grant: TokenGrant | 'invalid';
      try {
        grant = await refreshGrant(config, tokens.refresh);
      } catch (error) {
        await storeCall(config, 'session_refresh_abort', [live.digest, fence, false]).catch(() => undefined);
        throw error;
      }
      if (grant === 'invalid') {
        await storeCall(config, 'session_refresh_abort', [live.digest, fence, true]);
        throw unauthenticated();
      }
      const sealed = seal(config, grant);
      const committed = await storeCall<boolean>(config, 'session_refresh_commit', [
        live.digest, fence, grant.sessionId, sealed.ciphertext, sealed.version, grant.expiresAt,
      ]);
      if (!committed) throw unauthenticated();
      live.row = { ...current, token_ciphertext: sealed.ciphertext, token_key_version: sealed.version, access_expires_at: grant.expiresAt };
      return grant.access;
    }
    await sleep(200);
    const again = await loadSessionRow(config, live.digest, false);
    if (!again) throw unauthenticated();
    const fresh = usable(config, again);
    if (fresh) {
      live.row = again;
      return fresh;
    }
  }
  throw new HttpError(503, 'unavailable');
}
