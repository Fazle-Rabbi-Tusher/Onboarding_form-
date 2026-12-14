// Typed, fail-safe gateway configuration. Anything missing or malformed stops the gateway
// from serving at all: it never runs half-configured, and it never echoes a value.

export type PortalEnv = 'local' | 'staging' | 'production';

export interface GatewayConfig {
  env: PortalEnv;
  /** The single origin the portal is served from, e.g. https://portal.example. */
  origin: string;
  supabaseUrl: string;
  anonKey: string;
  /** Used only for identity-provider administration. Never for data. */
  serviceKey: string;
  databaseUrl: string;
  tokenKeys: ReadonlyMap<string, Buffer>;
  activeTokenKey: string;
  csrfKey: Buffer;
  throttlePepper: Buffer;
  /** Header that carries the client address when the platform does not supply it directly. */
  clientIpHeader: string | null;
  /** Floor for sign-in responses so known and unknown addresses take similar time. */
  authFloorMs: number;
}

export class ConfigError extends Error {
  constructor(variable: string, problem: string) {
    super(`Configuration error: ${variable} ${problem}`);
    this.name = 'ConfigError';
  }
}

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') throw new ConfigError(name, 'is not set');
  return value.trim();
}

function key32(env: Env, name: string): Buffer {
  const raw = required(env, name);
  const bytes = Buffer.from(raw, 'base64');
  if (bytes.length !== 32 || bytes.toString('base64').replace(/=+$/, '') !== raw.replace(/=+$/, '')) {
    throw new ConfigError(name, 'must be 32 random bytes, base64 encoded');
  }
  return bytes;
}

function httpUrl(env: Env, name: string, allowHttpLoopback: boolean): URL {
  let url: URL;
  try {
    url = new URL(required(env, name));
  } catch {
    throw new ConfigError(name, 'is not a valid URL');
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(allowHttpLoopback && loopback && url.protocol === 'http:')) {
    throw new ConfigError(name, 'must use https');
  }
  if (url.username || url.password) throw new ConfigError(name, 'must not contain credentials');
  return url;
}

export function loadConfig(env: Env): GatewayConfig {
  const mode = required(env, 'PORTAL_ENV');
  if (mode !== 'local' && mode !== 'staging' && mode !== 'production') {
    throw new ConfigError('PORTAL_ENV', 'must be local, staging or production');
  }
  const local = mode === 'local';

  const originUrl = httpUrl(env, 'PORTAL_ORIGIN', false);
  if (originUrl.pathname !== '/' || originUrl.search || originUrl.hash) {
    throw new ConfigError('PORTAL_ORIGIN', 'must be an origin without a path');
  }
  const originLoopback = originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1';
  if (local !== originLoopback) {
    throw new ConfigError('PORTAL_ORIGIN', local ? 'must be a loopback origin in local mode' : 'must not be a loopback origin outside local mode');
  }

  const supabaseUrl = httpUrl(env, 'SUPABASE_URL', local);
  const supabaseLoopback = supabaseUrl.hostname === 'localhost' || supabaseUrl.hostname === '127.0.0.1';
  if (local && !supabaseLoopback) {
    // A developer machine must never point at a deployed project.
    throw new ConfigError('SUPABASE_URL', 'must be the local stack in local mode');
  }

  const databaseUrl = required(env, 'GATEWAY_DATABASE_URL');
  let db: URL;
  try {
    db = new URL(databaseUrl);
  } catch {
    throw new ConfigError('GATEWAY_DATABASE_URL', 'is not a valid connection string');
  }
  if (db.protocol !== 'postgres:' && db.protocol !== 'postgresql:') {
    throw new ConfigError('GATEWAY_DATABASE_URL', 'must be a postgres connection string');
  }
  if (decodeURIComponent(db.username).split('.')[0] !== 'portal_gateway') {
    // No admin database password in the application: only the restricted session-store role.
    throw new ConfigError('GATEWAY_DATABASE_URL', 'must connect as the portal_gateway role');
  }
  const dbLoopback = db.hostname === 'localhost' || db.hostname === '127.0.0.1';
  if (local !== dbLoopback) {
    throw new ConfigError('GATEWAY_DATABASE_URL', local ? 'must be the local database in local mode' : 'must not be a loopback database outside local mode');
  }

  const keys = new Map<string, Buffer>();
  for (const part of required(env, 'SESSION_TOKEN_KEYS').split(',')) {
    const at = part.indexOf(':');
    const version = at > 0 ? part.slice(0, at).trim() : '';
    const material = at > 0 ? Buffer.from(part.slice(at + 1).trim(), 'base64') : Buffer.alloc(0);
    if (!/^[a-z0-9]{1,16}$/.test(version) || material.length !== 32 || keys.has(version)) {
      throw new ConfigError('SESSION_TOKEN_KEYS', 'must be a list of version:base64key entries with 32-byte keys');
    }
    keys.set(version, material);
  }
  const active = required(env, 'SESSION_TOKEN_KEY_ACTIVE');
  if (!keys.has(active)) throw new ConfigError('SESSION_TOKEN_KEY_ACTIVE', 'does not name a configured key');

  const anonKey = required(env, 'SUPABASE_ANON_KEY');
  const serviceKey = required(env, 'SUPABASE_SERVICE_ROLE_KEY');
  if (anonKey === serviceKey) throw new ConfigError('SUPABASE_ANON_KEY', 'must not equal the service key');

  const header = env.PORTAL_CLIENT_IP_HEADER?.trim().toLowerCase() || null;
  if (header !== null && !/^[a-z0-9-]{1,64}$/.test(header)) {
    throw new ConfigError('PORTAL_CLIENT_IP_HEADER', 'is not a valid header name');
  }

  const floor = env.PORTAL_AUTH_FLOOR_MS === undefined ? 450 : Number(env.PORTAL_AUTH_FLOOR_MS);
  if (!Number.isInteger(floor) || floor < 0 || floor > 5000) {
    throw new ConfigError('PORTAL_AUTH_FLOOR_MS', 'must be a whole number of milliseconds up to 5000');
  }
  if (!local && floor < 300) throw new ConfigError('PORTAL_AUTH_FLOOR_MS', 'must be at least 300 outside local mode');

  return {
    env: mode,
    origin: originUrl.origin,
    supabaseUrl: supabaseUrl.origin,
    anonKey,
    serviceKey,
    databaseUrl,
    tokenKeys: keys,
    activeTokenKey: active,
    csrfKey: key32(env, 'CSRF_KEY'),
    throttlePepper: key32(env, 'THROTTLE_PEPPER'),
    clientIpHeader: header,
    authFloorMs: floor,
  };
}
