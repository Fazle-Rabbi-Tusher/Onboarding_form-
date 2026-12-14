// The gateway's only database access: the session-store functions in schema gateway_api,
// reached as the restricted login role portal_gateway. It cannot read a single table.
import pg from 'pg';
import type { GatewayConfig } from './config.ts';
import { HttpError, log } from './http.ts';

let pool: pg.Pool | undefined;
let poolFor: string | undefined;

function getPool(config: GatewayConfig): pg.Pool {
  if (!pool || poolFor !== config.databaseUrl) {
    pool = new pg.Pool({
      connectionString: config.databaseUrl,
      max: 4,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 4_000,
      // Hosted Postgres is reached over TLS; the local stack has none.
      ...(config.env === 'local' ? {} : { ssl: { rejectUnauthorized: true } }),
    });
    pool.on('error', () => undefined);
    poolFor = config.databaseUrl;
  }
  return pool;
}

export async function closeStore(): Promise<void> {
  if (pool) {
    const p = pool;
    pool = undefined;
    await p.end();
  }
}

function encode(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return value;
}

function convert(error: unknown, fn: string): unknown {
  const e = error as { code?: string; message?: string; detail?: string };
  if (typeof e.code === 'string' && /^PT\d{3}$/.test(e.code)) {
    return new HttpError(Number(e.code.slice(2)), e.message ?? 'error', e.detail ?? null);
  }
  // Only the function name and the database's five-character state code are logged.
  log('error', 'gateway.store_error', { fn, sqlstate: typeof e.code === 'string' ? e.code.slice(0, 16) : 'none' });
  return new HttpError(503, 'unavailable');
}

/** Calls gateway_api.<fn> and returns its single scalar/JSON result. */
export async function storeCall<T>(config: GatewayConfig, fn: string, args: unknown[]): Promise<T> {
  if (!/^[a-z_]{3,40}$/.test(fn)) throw new Error('invalid store function');
  const list = args.map((_, i) => `$${i + 1}`).join(', ');
  try {
    const result = await getPool(config).query({ text: `select gateway_api.${fn}(${list})`, values: args.map(encode), rowMode: 'array' });
    return (result.rows[0] as unknown[] | undefined)?.[0] as T;
  } catch (error) {
    throw convert(error, fn);
  }
}

export interface SessionRow {
  session_id: string;
  stage: 'challenge' | 'email_verified' | 'active';
  user_id: string | null;
  email: string | null;
  provider_session_id: string | null;
  token_ciphertext: Buffer | null;
  token_key_version: string | null;
  access_expires_at: Date | null;
  refresh_fence: string;
  refresh_lease_until: Date | null;
  active_company_id: string | null;
  context_kind: 'member' | 'control' | 'support' | null;
  context_version: number;
  step_up_at: Date | null;
  pending_factor_id: string | null;
  approved_factor_id: string | null;
  idle_expires_at: Date;
  absolute_expires_at: Date;
  next_step: string;
}

/** Loads the live session for a handle digest, or null when there is none. */
export async function loadSessionRow(config: GatewayConfig, digest: Buffer, touch: boolean): Promise<SessionRow | null> {
  try {
    const result = await getPool(config).query<SessionRow>('select * from gateway_api.session_load($1, $2)', [digest, touch]);
    return result.rows[0] ?? null;
  } catch (error) {
    throw convert(error, 'session_load');
  }
}
