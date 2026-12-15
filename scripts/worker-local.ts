// Local worker runner: `npm run worker:local` (loop) or `npm run worker:local -- --once [tick|hourly|daily]`.
//
// Runs the same worker core as the Edge Function, against the local stack only. It refuses
// to start unless PORTAL_ENV is `local` and the database is on this machine. Configuration
// comes from `.local/env.json` (written by `npm run local:start`) overlaid by the process
// environment; nothing here prints a configuration value.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import nodemailer from 'nodemailer';
import pg from 'pg';
import {
  ConfigError,
  backoffDelayMs,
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
  type MockFaultPlan,
  type ParsedWorkerConfig,
  type RunSummary,
  type SmtpTransport,
  type WorkerDeps,
  type WorkerTask,
} from '../supabase/functions/_shared/worker/index.ts';
import { ENV_FILE, LOCAL_ADMIN_DB, loadLocalEnv } from './lib/local.ts';

const TICK_MS = 5_000;
/** Longest pause after consecutive failed ticks. */
const MAX_PAUSE_MS = 60_000;
const HOURLY_MS = 60 * 60_000;
const DAILY_MS = 24 * 60 * 60_000;
const LOCAL_SMTP = 'smtp://127.0.0.1:54325';
const LOCAL_MAIL_FROM = 'portal@ictechnology.example';

export interface LocalRunOptions {
  /** Stops the loop when aborted. Defaults to SIGINT/SIGTERM when run directly. */
  readonly signal?: AbortSignal;
  /** Receives one line per log record and per notice. Defaults to standard output. */
  readonly out?: (line: string) => void;
}

export interface LocalWorkerOptions {
  readonly out?: (line: string) => void;
  /** Fault injection for the stand-in helpdesk. Code only (tests); no variable sets this. */
  readonly mockFaults?: MockFaultPlan;
  readonly workerId?: string;
}

export interface LocalWorker {
  readonly deps: WorkerDeps;
  readonly parsed: ParsedWorkerConfig;
  close(): Promise<void>;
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

/**
 * The local defaults on top of the given environment: the local mail catcher, a reserved
 * sender address, and the restricted `portal_worker` login built from the generated local
 * password when no connection string was given. Values are never printed.
 */
export function localWorkerSettings(env: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  const settings: Record<string, string | undefined> = {
    ...env,
    SMTP_URL: env.SMTP_URL ?? LOCAL_SMTP,
    MAIL_FROM: env.MAIL_FROM ?? LOCAL_MAIL_FROM,
  };
  const password = env.LOCAL_WORKER_DB_PASSWORD;
  if ((env.WORKER_DATABASE_URL ?? '').trim() === '' && password !== undefined && password !== '') {
    const admin = new URL(LOCAL_ADMIN_DB);
    const url = new URL(`postgresql://${admin.host}${admin.pathname}`);
    url.username = 'portal_worker';
    url.password = password;
    settings.WORKER_DATABASE_URL = url.toString();
  }
  return settings;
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

/**
 * Builds the worker's dependencies for this machine. Throws `ConfigError` (which names the
 * variable, never its value) when the configuration is not a valid local one.
 */
export function createLocalWorker(env: Readonly<Record<string, string | undefined>>, options: LocalWorkerOptions = {}): LocalWorker {
  if (env.PORTAL_ENV !== 'local') throw new ConfigError('PORTAL_ENV', 'must be local for worker-local');
  const settings = localWorkerSettings(env);
  const parsed = parseWorkerConfig(settings);
  const { config, connections } = parsed;
  if (!connections.databaseLoopback) throw new ConfigError('WORKER_DATABASE_URL', 'must point at this machine');

  const pool = new pg.Pool({
    connectionString: connections.databaseUrl,
    max: 4,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    application_name: 'portal-worker-local',
  });
  // A dropped idle connection must not crash the loop; the next call opens a new one.
  pool.on('error', () => undefined);

  // Bounded SMTP waits: a stalled conversation ends well inside the job's own time limit.
  const transport =
    connections.smtpUrl === null
      ? null
      : nodemailer.createTransport({ url: connections.smtpUrl, connectionTimeout: 5_000, greetingTimeout: 5_000, socketTimeout: 15_000 });

  const out = options.out ?? ((line: string) => console.log(line));
  const deps: WorkerDeps = {
    config,
    db: createSqlDb(pool),
    mailer: transport === null ? null : createTransportMailer(transport as unknown as SmtpTransport),
    clock: systemClock,
    logger: createLogger(out, systemClock),
    secrets: envSecretSource(settings),
    fetch: (input, init) => fetch(input, init),
    objectStore:
      config.storageUrl !== null && connections.storageServiceKey !== null
        ? createSupabaseObjectStore({ fetch: (input, init) => fetch(input, init), baseUrl: config.storageUrl, serviceKey: connections.storageServiceKey })
        : null,
    graphFixtures: settings.GRAPH_FIXTURE_DIR ? fixtureProvider(settings.GRAPH_FIXTURE_DIR) : null,
    mockFaults: options.mockFaults,
    state: createWorkerState(),
    workerId: options.workerId ?? `worker-local:${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`,
  };
  return {
    deps,
    parsed,
    async close() {
      transport?.close();
      await pool.end().catch(() => undefined);
    },
  };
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

  let worker: LocalWorker;
  try {
    worker = createLocalWorker(env, { out });
  } catch (error) {
    out(`worker-local refuses to start: ${error instanceof ConfigError ? error.message : 'invalid configuration'}`);
    return 2;
  }
  const { deps } = worker;

  async function run(task: WorkerTask): Promise<boolean> {
    try {
      const summary: RunSummary = await runTask(deps, task);
      out(JSON.stringify({ summary }));
      return summary.ok;
    } catch (error) {
      out(JSON.stringify({ summary: { task, ok: false, error: safeErrorCode(error) } }));
      return false;
    }
  }

  const controller = new AbortController();
  const stop = (): void => controller.abort();
  try {
    if (args.once !== null) return (await run(args.once)) ? 0 : 1;

    const signal = options.signal ?? controller.signal;
    if (options.signal === undefined) {
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    }
    out(`worker-local running as ${deps.workerId} (outbound ${deps.config.outboundMode}); Ctrl+C to stop`);
    let hourlyAt = 0;
    let dailyAt = 0;
    let failures = 0;
    while (!signal.aborted) {
      const started = Date.now();
      const ok = await run('tick');
      // Consecutive failed ticks (database down, mail catcher gone) back off with jitter
      // instead of hammering the stack every five seconds.
      failures = ok ? 0 : failures + 1;
      if (!signal.aborted && started - hourlyAt >= HOURLY_MS) {
        hourlyAt = started;
        await run('hourly');
      }
      if (!signal.aborted && started - dailyAt >= DAILY_MS) {
        dailyAt = started;
        await run('daily');
      }
      const pause = failures === 0 ? TICK_MS : backoffDelayMs(failures, { baseMs: TICK_MS, maxMs: MAX_PAUSE_MS });
      await sleep(Math.max(250, pause - (Date.now() - started)), signal);
    }
    out('worker-local stopped');
    return 0;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await worker.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let fileEnv: Record<string, string> = {};
  try {
    fileEnv = existsSync(ENV_FILE) ? loadLocalEnv() : {};
  } catch {
    console.error('worker-local: .local/env.json is unreadable or not local; run `npm run local:start`');
    process.exitCode = 2;
  }
  if (process.exitCode === undefined) {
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
}
