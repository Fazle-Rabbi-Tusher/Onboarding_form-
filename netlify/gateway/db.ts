// The API's database access, as the restricted login role portal_app.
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
      connectionTimeoutMillis: 5_000,
      // Hosted Postgres is reached over TLS; the local stack has none.
      ...(config.env === 'local' ? {} : { ssl: { rejectUnauthorized: true } }),
    });
    pool.on('error', () => undefined);
    poolFor = config.databaseUrl;
  }
  return pool;
}

export async function closeDb(): Promise<void> {
  if (pool) {
    const p = pool;
    pool = undefined;
    await p.end();
  }
}

export interface Db {
  query<R extends pg.QueryResultRow = Record<string, unknown>>(text: string, values?: unknown[]): Promise<R[]>;
}

function wrap(error: unknown): unknown {
  if (error instanceof HttpError) return error;
  const e = error as { code?: string };
  // A unique-key clash is the caller's problem ("that name is taken"), not an outage.
  if (e.code === '23505') return new HttpError(409, 'already_exists');
  if (e.code === '23514' || e.code === '22P02') return new HttpError(422, 'validation');
  log('error', 'db.error', { sqlstate: typeof e.code === 'string' ? e.code.slice(0, 16) : 'none' });
  return new HttpError(503, 'unavailable');
}

function asDb(client: pg.Pool | pg.PoolClient): Db {
  return {
    async query<R extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<R[]> {
      try {
        return (await client.query<R>(text, values)).rows;
      } catch (error) {
        throw wrap(error);
      }
    },
  };
}

export function db(config: GatewayConfig): Db {
  return asDb(getPool(config));
}

/** Runs `work` in one transaction; any error rolls everything back. */
export async function transaction<T>(config: GatewayConfig, work: (tx: Db) => Promise<T>): Promise<T> {
  let client: pg.PoolClient;
  try {
    client = await getPool(config).connect();
  } catch (error) {
    throw wrap(error);
  }
  try {
    await client.query('begin');
    const result = await work(asDb(client));
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw wrap(error);
  } finally {
    client.release();
  }
}
