// Private worker Edge Function (Deno). Wiring only: the scheduler POSTs {"task":"tick"|"hourly"|"daily"}
// with `Authorization: Bearer <WORKER_SHARED_SECRET>`; `handleWorkerRequest` enforces POST,
// compares the secret in constant time and runs the task. Everything else is the shared core.
//
// Configuration problems stop the function before any request is served. Errors name a
// variable, never a value. The database login is the restricted `portal_worker` role.
import nodemailer from 'npm:nodemailer@10.6.7';
import pg from 'npm:pg@8.23.1';
import {
  createLogger,
  createSqlDb,
  createSupabaseObjectStore,
  createTransportMailer,
  createWorkerState,
  envSecretSource,
  handleWorkerRequest,
  parseSharedSecret,
  parseWorkerConfig,
  runTask,
  systemClock,
  type SmtpTransport,
  type WorkerDeps,
} from '../_shared/worker/index.ts';

const env = Deno.env.toObject();
const sharedSecret = parseSharedSecret(env);
const { config, connections } = parseWorkerConfig(env);
const logger = createLogger((line: string) => console.log(line), systemClock);

const pool = new pg.Pool({
  connectionString: connections.databaseUrl,
  max: 3,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 5_000,
  application_name: 'portal-worker',
  ...(connections.databaseLoopback ? {} : { ssl: connections.databaseCa === null ? { rejectUnauthorized: true } : { ca: connections.databaseCa, rejectUnauthorized: true } }),
});
pool.on('error', () => undefined);

const transport =
  connections.smtpUrl === null
    ? null
    : nodemailer.createTransport({ url: connections.smtpUrl, connectionTimeout: 5_000, greetingTimeout: 5_000, socketTimeout: 15_000 });

const deps: WorkerDeps = {
  config,
  db: createSqlDb(pool),
  mailer: transport === null ? null : createTransportMailer(transport as unknown as SmtpTransport),
  clock: systemClock,
  logger,
  secrets: envSecretSource(env),
  fetch: (input, init) => fetch(input, init),
  objectStore:
    config.storageUrl !== null && connections.storageServiceKey !== null
      ? createSupabaseObjectStore({ fetch: (input, init) => fetch(input, init), baseUrl: config.storageUrl, serviceKey: connections.storageServiceKey })
      : null,
  // Recorded Graph answers exist only for tests and the local runner.
  graphFixtures: null,
  state: createWorkerState(),
  workerId: `edge:${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
};

Deno.serve((request: Request) => handleWorkerRequest(request, { sharedSecret, logger, run: (task) => runTask(deps, task) }));
