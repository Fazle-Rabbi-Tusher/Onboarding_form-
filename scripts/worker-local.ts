// Local worker runner: `npm run worker:local` (loop) or `npm run worker:local -- --once tick`.
//
// Runs the same worker core as the Edge Function, against the local stack only. It refuses
// to start unless PORTAL_ENV is `local` and the database is on this machine. Configuration
// comes from the `env` argument; nothing here prints a configuration value.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import nodemailer from 'nodemailer';
import pg from 'pg';
import {
  ConfigError,
  createGraphFixtureProvider,
  createLogger,
  createSqlDb,
  createSupabaseObjectStore,
  createTransportMailer,
  createWorkerState,
  envSecretSource,
  isWorkerTask,
  parseWorkerConfig,
  runTask,
  safeErrorCode,
  systemClock,
  type GraphFixtureProvider,
  type SmtpTransport,
  type WorkerDeps,
  type WorkerTask,
} from '../supabase/functions/_shared/worker/index.ts';
import { ENV_FILE, loadLocalEnv } from './lib/local.ts';

const TICK_MS = 5_000;
const HOURLY_MS = 60 * 60_000;
const DAILY_MS = 24 * 60 * 60_000;

export interface LocalRunOptions {
  /** Stops the loop when aborted. Defaults to SIGINT/SIGTERM when run directly. */
  readonly signal?: AbortSignal;
  /** Receives one line per log record and per notice. Defaults to standard output. */
  readonly out?: (line: string) => void;
}

type Parsed = { readonly once: WorkerTask | null } | { readonly error: string };

function parseArgs(argv: readonly string[]): Parsed {
  let once: WorkerTask | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--once') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        once = 'tick';
      } else if (isWorkerTask(next)) {
        once = next;
        i += 1;
      } else {
        return { error: '--once takes tick, hourly or daily' };
      }
    } else {
      return { error: 'usage: worker-local [--once [tick|hourly|daily]]' };
    }
  }
  return { once };
}

function fixtureProvider(dir: string): GraphFixtureProvider {
  const root = resolve(dir);
  return createGraphFixtureProvider(async (relativePath) => {
    const file = resolve(join(root, relativePath));
    if (isAbsolute(relativePath) || !file.startsWith(root + sep)) return null;
    try {
      return await readFile(file, 'utf8');
    } catch {
      return null;
    }
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    if (signal.aborted) return done();
    const timer = setTimeout(finish, ms);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      done();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

/** Runs the local worker. Returns the process exit code; never calls `process.exit`. */
export async function main(
  env: Record<string, string | undefined>,
  argv: string[],
  options: LocalRunOptions = {},
): Promise<number> {
  const out = options.out ?? ((line: string) => console.log(line));
  const args = parseArgs(argv);
  if ('error' in args) {
    out(args.error);
    return 2;
  }

  if (env.PORTAL_ENV !== 'local') {
    out('worker-local refuses to start: PORTAL_ENV must be local');
    return 2;
  }
  const settings: Record<string, string | undefined> = {
    ...env,
    SMTP_URL: env.SMTP_URL ?? 'smtp://127.0.0.1:54325',
    MAIL_FROM: env.MAIL_FROM ?? 'portal@ictechnology.example',
  };

  let parsed;
  try {
    parsed = parseWorkerConfig(settings);
  } catch (error) {
    // A ConfigError names the variable and the problem, never the value.
    out(`worker-local refuses to start: ${error instanceof ConfigError ? error.message : 'invalid configuration'}`);
    return 2;
  }
  const { config, connections } = parsed;
  if (!connections.databaseLoopback) {
    out('worker-local refuses to start: WORKER_DATABASE_URL must point at this machine');
    return 2;
  }

  const pool = new pg.Pool({
    connectionString: connections.databaseUrl,
    max: 4,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    application_name: 'portal-worker-local',
  });
  // A dropped idle connection must not crash the loop; the next call opens a new one.
  pool.on('error', () => undefined);

  const transport =
    connections.smtpUrl === null
      ? null
      : nodemailer.createTransport(connections.smtpUrl);

  const logger = createLogger(out, systemClock);
  const deps: WorkerDeps = {
    config,
    db: createSqlDb(pool),
    mailer: transport === null ? null : createTransportMailer(transport as unknown as SmtpTransport),
    clock: systemClock,
    logger,
    secrets: envSecretSource(settings),
    fetch: (input, init) => fetch(input, init),
    objectStore:
      config.storageUrl !== null && connections.storageServiceKey !== null
        ? createSupabaseObjectStore({ fetch: (input, init) => fetch(input, init), baseUrl: config.storageUrl, serviceKey: connections.storageServiceKey })
        : null,
    graphFixtures: settings.GRAPH_FIXTURE_DIR ? fixtureProvider(settings.GRAPH_FIXTURE_DIR) : null,
    state: createWorkerState(),
    workerId: `worker-local:${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`,
  };

  async function run(task: WorkerTask): Promise<boolean> {
    try {
      const summary = await runTask(deps, task);
      out(JSON.stringify({ summary }));
      return summary.ok;
    } catch (error) {
      out(JSON.stringify({ summary: { task, ok: false, error: safeErrorCode(error) } }));
      return false;
    }
  }

  try {
    if (args.once !== null) return (await run(args.once)) ? 0 : 1;

    const controller = new AbortController();
    const signal = options.signal ?? controller.signal;
    const stop = (): void => controller.abort();
    if (options.signal === undefined) {
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    }
    out(`worker-local running as ${deps.workerId} (outbound ${config.outboundMode}); Ctrl+C to stop`);
    let hourlyAt = 0;
    let dailyAt = 0;
    while (!signal.aborted) {
      const started = Date.now();
      await run('tick');
      if (!signal.aborted && started - hourlyAt >= HOURLY_MS) {
        hourlyAt = started;
        await run('hourly');
      }
      if (!signal.aborted && started - dailyAt >= DAILY_MS) {
        dailyAt = started;
        await run('daily');
      }
      await sleep(Math.max(250, TICK_MS - (Date.now() - started)), signal);
    }
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    out('worker-local stopped');
    return 0;
  } finally {
    transport?.close();
    await pool.end().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fileEnv = existsSync(ENV_FILE) ? loadLocalEnv() : {};
  main({ ...fileEnv, ...process.env }, process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      console.error('worker-local failed');
      process.exitCode = 1;
    },
  );
}
