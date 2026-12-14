// Typed clients for the three Supabase services the gateway talks to. Data calls always carry
// the signed-in person's own token; the service key appears only in the identity admin calls.
import type { GatewayConfig } from './config.ts';
import { HttpError } from './http.ts';

const TIMEOUT_MS = 8_000;

async function send(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
  } catch {
    throw new HttpError(503, 'unavailable');
  }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const value = (await response.json()) as unknown;
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Identity provider (GoTrue)
// ---------------------------------------------------------------------------
export interface TokenGrant {
  access: string;
  refresh: string;
  expiresAt: Date;
  userId: string;
  sessionId: string;
  aal: string;
}

function decodeClaims(jwt: string): Record<string, unknown> {
  const part = jwt.split('.')[1];
  if (!part) return {};
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function grantFrom(body: Record<string, unknown>): TokenGrant | null {
  const access = body.access_token;
  const refresh = body.refresh_token;
  if (typeof access !== 'string' || typeof refresh !== 'string') return null;
  // The token comes straight from the identity service over a trusted channel; the claims
  // are read here only to label the session. The database verifies every signature itself.
  const claims = decodeClaims(access);
  const exp = typeof claims.exp === 'number' ? claims.exp : 0;
  if (typeof claims.sub !== 'string' || typeof claims.session_id !== 'string' || exp <= 0) return null;
  return {
    access,
    refresh,
    expiresAt: new Date(exp * 1000),
    userId: claims.sub,
    sessionId: claims.session_id,
    aal: typeof claims.aal === 'string' ? claims.aal : 'aal1',
  };
}

function authHeaders(config: GatewayConfig, bearer?: string): Record<string, string> {
  return {
    apikey: config.anonKey,
    'Content-Type': 'application/json',
    ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
  };
}

/** Asks the provider to email a one-time code. Never creates a user. */
export async function sendEmailCode(config: GatewayConfig, email: string): Promise<boolean> {
  const response = await send(`${config.supabaseUrl}/auth/v1/otp`, {
    method: 'POST',
    headers: authHeaders(config),
    body: JSON.stringify({ email, create_user: false }),
  });
  return response.ok;
}

export async function verifyEmailCode(config: GatewayConfig, email: string, code: string): Promise<TokenGrant | null> {
  const response = await send(`${config.supabaseUrl}/auth/v1/verify`, {
    method: 'POST',
    headers: authHeaders(config),
    body: JSON.stringify({ type: 'email', email, token: code }),
  });
  if (response.status >= 500) throw new HttpError(503, 'unavailable');
  if (!response.ok) return null;
  return grantFrom(await readJson(response));
}

export async function refreshGrant(config: GatewayConfig, refresh: string): Promise<TokenGrant | 'invalid'> {
  const response = await send(`${config.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: authHeaders(config),
    body: JSON.stringify({ refresh_token: refresh }),
  });
  if (response.status >= 500 || response.status === 429) throw new HttpError(503, 'unavailable');
  if (!response.ok) return 'invalid';
  return grantFrom(await readJson(response)) ?? 'invalid';
}

export interface Enrolment {
  factorId: string;
  secret: string;
  uri: string;
  qrSvg: string | null;
}

export async function enrolTotp(config: GatewayConfig, access: string, label: string): Promise<Enrolment> {
  const response = await send(`${config.supabaseUrl}/auth/v1/factors`, {
    method: 'POST',
    headers: authHeaders(config, access),
    body: JSON.stringify({ factor_type: 'totp', friendly_name: label, issuer: 'IC Technology Portal' }),
  });
  if (!response.ok) throw new HttpError(response.status >= 500 ? 503 : 409, response.status >= 500 ? 'unavailable' : 'conflict', 'enrolment');
  const body = await readJson(response);
  const totp = (body.totp ?? {}) as Record<string, unknown>;
  if (typeof body.id !== 'string' || typeof totp.secret !== 'string' || typeof totp.uri !== 'string') {
    throw new HttpError(503, 'unavailable');
  }
  return { factorId: body.id, secret: totp.secret, uri: totp.uri, qrSvg: typeof totp.qr_code === 'string' ? totp.qr_code : null };
}

/** Challenge and verify in one step. Returns the upgraded grant, or null for a wrong code. */
export async function verifyTotp(config: GatewayConfig, access: string, factorId: string, code: string): Promise<TokenGrant | null> {
  const challenge = await send(`${config.supabaseUrl}/auth/v1/factors/${factorId}/challenge`, {
    method: 'POST',
    headers: authHeaders(config, access),
    body: '{}',
  });
  if (challenge.status >= 500) throw new HttpError(503, 'unavailable');
  if (!challenge.ok) return null;
  const challengeId = (await readJson(challenge)).id;
  if (typeof challengeId !== 'string') return null;
  const verify = await send(`${config.supabaseUrl}/auth/v1/factors/${factorId}/verify`, {
    method: 'POST',
    headers: authHeaders(config, access),
    body: JSON.stringify({ challenge_id: challengeId, code }),
  });
  if (verify.status >= 500) throw new HttpError(503, 'unavailable');
  if (!verify.ok) return null;
  const grant = grantFrom(await readJson(verify));
  return grant && grant.aal === 'aal2' ? grant : null;
}

export async function removeOwnFactor(config: GatewayConfig, access: string, factorId: string): Promise<void> {
  await send(`${config.supabaseUrl}/auth/v1/factors/${factorId}`, { method: 'DELETE', headers: authHeaders(config, access) });
}

export async function providerLogout(config: GatewayConfig, access: string): Promise<void> {
  await send(`${config.supabaseUrl}/auth/v1/logout?scope=local`, { method: 'POST', headers: authHeaders(config, access) }).catch(() => undefined);
}

function adminHeaders(config: GatewayConfig): Record<string, string> {
  return { apikey: config.serviceKey, Authorization: `Bearer ${config.serviceKey}`, 'Content-Type': 'application/json' };
}

/**
 * Identity administration, the only use of the service key: make sure a provider user exists
 * for an address whose invitation or operator proposal has already been approved.
 */
export async function ensureProviderUser(config: GatewayConfig, email: string): Promise<void> {
  const response = await send(`${config.supabaseUrl}/auth/v1/admin/users`, {
    method: 'POST',
    headers: adminHeaders(config),
    body: JSON.stringify({ email, email_confirm: true }),
  });
  if (response.ok) return;
  if (response.status === 422 || response.status === 409) {
    const code = (await readJson(response)).error_code;
    if (code === 'email_exists' || code === 'user_already_exists') return;
  }
  throw new HttpError(503, 'unavailable', 'identity');
}

/** Removes an authenticator after a reviewed recovery or a rejected binding. */
export async function adminRemoveFactor(config: GatewayConfig, userId: string, factorId: string): Promise<void> {
  const response = await send(`${config.supabaseUrl}/auth/v1/admin/users/${userId}/factors/${factorId}`, {
    method: 'DELETE',
    headers: adminHeaders(config),
  });
  if (!response.ok && response.status !== 404) throw new HttpError(503, 'unavailable', 'identity');
}

// ---------------------------------------------------------------------------
// Data API (PostgREST), always with the person's own token
// ---------------------------------------------------------------------------
export async function rpc<T>(config: GatewayConfig, access: string, fn: string, args: Record<string, unknown>): Promise<T> {
  if (!/^[a-z_]{2,48}$/.test(fn)) throw new Error('invalid function name');
  const response = await send(`${config.supabaseUrl}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      apikey: config.anonKey,
      Authorization: `Bearer ${access}`,
      'Content-Type': 'application/json',
      'Content-Profile': 'api',
      'Accept-Profile': 'api',
    },
    body: JSON.stringify(args),
  });
  if (response.ok) {
    if (response.status === 204) return null as T;
    return (await response.json()) as T;
  }
  const body = await readJson(response);
  const code = typeof body.code === 'string' ? body.code : '';
  const message = typeof body.message === 'string' ? body.message : 'error';
  const details = typeof body.details === 'string' ? body.details : null;
  if (/^PT\d{3}$/.test(code)) throw new HttpError(Number(code.slice(2)), message, details);
  // The data API rejected the token itself (expired, revoked or malformed).
  if (response.status === 401 || code === 'PGRST301' || code === 'PGRST303') throw new HttpError(401, 'unauthenticated');
  if (code === '42501' || code === 'PGRST202' || response.status === 403 || response.status === 404) throw new HttpError(404, 'not_found');
  if (code === '57014' || response.status >= 500) throw new HttpError(503, 'unavailable');
  throw new HttpError(400, 'bad_request');
}

// ---------------------------------------------------------------------------
// Storage, always with the person's own token; row policies decide
// ---------------------------------------------------------------------------
const BUCKET = 'client-files';

function objectUrl(config: GatewayConfig, prefix: string, key: string): string {
  return `${config.supabaseUrl}/storage/v1/object/${prefix}${BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

export async function storageUpload(config: GatewayConfig, access: string, key: string, mime: string, bytes: Uint8Array): Promise<boolean> {
  const response = await send(objectUrl(config, '', key), {
    method: 'POST',
    headers: { apikey: config.anonKey, Authorization: `Bearer ${access}`, 'Content-Type': mime, 'x-upsert': 'false', 'Cache-Control': 'no-store' },
    body: bytes as unknown as NonNullable<RequestInit['body']>,
  });
  return response.ok;
}

export async function storageDownload(config: GatewayConfig, access: string, key: string, maxBytes: number): Promise<Uint8Array | null> {
  const response = await send(objectUrl(config, 'authenticated/', key), {
    method: 'GET',
    headers: { apikey: config.anonKey, Authorization: `Bearer ${access}` },
  });
  if (!response.ok) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  return bytes.byteLength <= maxBytes ? bytes : null;
}
