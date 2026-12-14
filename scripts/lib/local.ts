// Local development plumbing: the Supabase CLI, generated local-only secrets, and the guard
// that keeps every destructive or seeding command pointed at this machine.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const LOCAL_DIR = join(ROOT, '.local');
export const ENV_FILE = join(LOCAL_DIR, 'env.json');
export const IDENTITY_FILE = join(LOCAL_DIR, 'identities.json');
export const LOCAL_ORIGIN = 'https://localhost:8443';
export const LOCAL_API = 'http://127.0.0.1:54321';
export const LOCAL_MAIL = 'http://127.0.0.1:54324';
/** The local stack's well-known demo password. It opens nothing outside this machine. */
export const LOCAL_ADMIN_DB = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
export const LOCAL_SUPERUSER_DB = 'postgresql://supabase_admin:postgres@127.0.0.1:54322/postgres';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Refuses anything that is not this machine. Reset and seed commands call this first. */
export function assertLocal(url: string, what: string): void {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`${what} is not a valid URL.`);
  }
  if (!LOOPBACK.has(host)) {
    throw new Error(`${what} does not point at this machine. Local commands never touch a deployed environment.`);
  }
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function supabaseCli(args: string[], inherit = false): Promise<CliResult> {
  for (const arg of args) {
    // The local scripts never pass a remote target to the CLI.
    if (/^--(linked|db-url|project-ref|include-seed)\b/.test(arg)) {
      return Promise.reject(new Error(`Refusing Supabase CLI option ${arg.split('=')[0]} in a local command.`));
    }
  }
  return new Promise((resolvePromise) => {
    const child = execFile(
      process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['supabase', ...args],
      {
        cwd: ROOT,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, DO_NOT_TRACK: '1', SUPABASE_TELEMETRY_DISABLED: '1' },
        shell: process.platform === 'win32',
      },
      (error, stdout, stderr) => {
        const code = error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
          ? ((error as unknown as { code: number }).code)
          : error ? 1 : 0;
        resolvePromise({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
    if (inherit) {
      child.stdout?.pipe(process.stdout);
      child.stderr?.pipe(process.stderr);
    }
  });
}

export interface StackStatus {
  apiUrl: string;
  dbUrl: string;
  publishableKey: string;
  secretKey: string;
  mailUrl: string;
}

/** Reads `supabase status`. Returns null when the local stack is not running. */
export async function stackStatus(): Promise<StackStatus | null> {
  const result = await supabaseCli(['status', '-o', 'json']);
  if (result.code !== 0) return null;
  const start = result.stdout.indexOf('{');
  if (start < 0) return null;
  let parsed: Record<string, string>;
  try {
    parsed = JSON.parse(result.stdout.slice(start)) as Record<string, string>;
  } catch {
    return null;
  }
  const apiUrl = parsed.API_URL;
  const dbUrl = parsed.DB_URL;
  const publishableKey = parsed.PUBLISHABLE_KEY ?? parsed.ANON_KEY;
  const secretKey = parsed.SECRET_KEY ?? parsed.SERVICE_ROLE_KEY;
  if (!apiUrl || !dbUrl || !publishableKey || !secretKey) return null;
  assertLocal(apiUrl, 'The Supabase API URL');
  assertLocal(dbUrl, 'The Supabase database URL');
  return { apiUrl, dbUrl, publishableKey, secretKey, mailUrl: parsed.MAILPIT_URL ?? parsed.INBUCKET_URL ?? LOCAL_MAIL };
}

export type LocalEnv = Record<string, string>;

function fresh(bytes: number): string {
  return randomBytes(bytes).toString('base64');
}

/**
 * Creates (once) the secrets this machine uses for local development and gives the two
 * restricted login roles a local password. Everything is random, stays in the git-ignored
 * `.local` directory and is meaningless anywhere else.
 */
export async function ensureLocalEnv(status: StackStatus): Promise<LocalEnv> {
  mkdirSync(LOCAL_DIR, { recursive: true });
  let stored: LocalEnv = {};
  if (existsSync(ENV_FILE)) {
    try {
      stored = JSON.parse(readFileSync(ENV_FILE, 'utf8')) as LocalEnv;
    } catch {
      stored = {};
    }
  }
  const gatewayPassword = stored.LOCAL_GATEWAY_DB_PASSWORD ?? randomBytes(24).toString('hex');
  const workerPassword = stored.LOCAL_WORKER_DB_PASSWORD ?? randomBytes(24).toString('hex');
  const db = new URL(status.dbUrl);
  const roleUrl = (role: string, password: string): string =>
    `postgresql://${role}:${password}@${db.hostname}:${db.port || '5432'}${db.pathname}`;

  const env: LocalEnv = {
    PORTAL_ENV: 'local',
    PORTAL_ORIGIN: LOCAL_ORIGIN,
    PORTAL_PUBLIC_URL: LOCAL_ORIGIN,
    PORTAL_AUTH_FLOOR_MS: stored.PORTAL_AUTH_FLOOR_MS ?? '150',
    PORTAL_OUTBOUND_MODE: 'mock',
    SUPABASE_URL: status.apiUrl,
    SUPABASE_ANON_KEY: status.publishableKey,
    SUPABASE_SERVICE_ROLE_KEY: status.secretKey,
    GATEWAY_DATABASE_URL: roleUrl('portal_gateway', gatewayPassword),
    WORKER_DATABASE_URL: roleUrl('portal_worker', workerPassword),
    SESSION_TOKEN_KEYS: stored.SESSION_TOKEN_KEYS ?? `k1:${fresh(32)}`,
    SESSION_TOKEN_KEY_ACTIVE: stored.SESSION_TOKEN_KEY_ACTIVE ?? 'k1',
    CSRF_KEY: stored.CSRF_KEY ?? fresh(32),
    THROTTLE_PEPPER: stored.THROTTLE_PEPPER ?? fresh(32),
    WORKER_SHARED_SECRET: stored.WORKER_SHARED_SECRET ?? randomBytes(32).toString('hex'),
    SMTP_URL: 'smtp://127.0.0.1:54325',
    MAIL_FROM: 'portal@ictechnology.example',
    PORTAL_SCANNER: stored.PORTAL_SCANNER ?? 'mock',
    LOCAL_GATEWAY_DB_PASSWORD: gatewayPassword,
    LOCAL_WORKER_DB_PASSWORD: workerPassword,
  };

  assertLocal(status.dbUrl, 'The database');
  const client = new pg.Client({ connectionString: status.dbUrl });
  await client.connect();
  try {
    // Passwords are hex, so they are safe to place in the statement.
    await client.query(`alter role portal_gateway with login password '${gatewayPassword}'`);
    await client.query(`alter role portal_worker with login password '${workerPassword}'`);
  } finally {
    await client.end();
  }
  writeFileSync(ENV_FILE, `${JSON.stringify(env, null, 2)}\n`, { mode: 0o600 });
  return env;
}

/** The environment written by `npm run local:start`. */
export function loadLocalEnv(): LocalEnv {
  if (!existsSync(ENV_FILE)) {
    throw new Error('Local environment not initialised. Run `npm run local:start` first.');
  }
  const env = JSON.parse(readFileSync(ENV_FILE, 'utf8')) as LocalEnv;
  assertLocal(env.SUPABASE_URL ?? '', 'SUPABASE_URL');
  assertLocal(env.GATEWAY_DATABASE_URL ?? '', 'GATEWAY_DATABASE_URL');
  return env;
}

export function fail(message: string): never {
  console.error(`\n${message}\n`);
  process.exit(1);
}

export const STACK_EXCLUDES = 'imgproxy,supavisor,postgres-meta,studio,realtime,logflare,vector';
