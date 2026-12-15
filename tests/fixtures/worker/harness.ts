// Shared scaffolding for the worker unit tests: in-memory stand-ins for everything the core
// has injected. Nothing here opens a socket or reads the process environment.
import { parseWorkerConfig, type Env, type WorkerConfig } from '../../../supabase/functions/_shared/worker/config.ts';
import { createLogger, type Logger } from '../../../supabase/functions/_shared/worker/logger.ts';
import { createWorkerState, type WorkerDeps } from '../../../supabase/functions/_shared/worker/runtime.ts';
import {
  MailError,
  type Clock,
  type Db,
  type MailFailure,
  type MailMessage,
  type Mailer,
  type ObjectStore,
  type SecretSource,
} from '../../../supabase/functions/_shared/worker/types.ts';

/** A complete, valid local environment. Values are synthetic. */
export function localEnv(overrides: Record<string, string | undefined> = {}): Env {
  return {
    PORTAL_ENV: 'local',
    PORTAL_PUBLIC_URL: 'https://localhost:8443',
    WORKER_DATABASE_URL: 'postgresql://portal_worker:synthetic-local-password@127.0.0.1:54322/postgres',
    SMTP_URL: 'smtp://127.0.0.1:54325',
    MAIL_FROM: 'portal@ictechnology.example',
    ...overrides,
  };
}

/** A complete, valid deployed environment with outbound switched on. Values are synthetic. */
export function liveEnv(overrides: Record<string, string | undefined> = {}): Env {
  return {
    PORTAL_ENV: 'staging',
    PORTAL_OUTBOUND_MODE: 'live',
    PORTAL_PUBLIC_URL: 'https://portal.ictechnology.example',
    WORKER_DATABASE_URL: 'postgresql://portal_worker.projectref:synthetic-password@db.internal.invalid:6543/postgres',
    SMTP_URL: 'smtps://relay.mail.invalid:465',
    MAIL_FROM: 'portal@ictechnology.example',
    ...overrides,
  };
}

export function localConfig(overrides: Record<string, string | undefined> = {}): WorkerConfig {
  return parseWorkerConfig(localEnv(overrides)).config;
}

export function liveConfig(overrides: Record<string, string | undefined> = {}): WorkerConfig {
  return parseWorkerConfig(liveEnv(overrides)).config;
}

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------
export interface TestClock extends Clock {
  advance(ms: number): void;
  set(ms: number): void;
}

export function testClock(start = Date.UTC(2026, 11, 14, 1, 0, 0)): TestClock {
  let now = start;
  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
    set: (ms) => {
      now = ms;
    },
  };
}

// ---------------------------------------------------------------------------
// Log capture
// ---------------------------------------------------------------------------
export interface CapturedLog {
  readonly logger: Logger;
  readonly lines: string[];
  records(): Array<Record<string, unknown>>;
  events(): string[];
}

export function captureLog(clock?: Clock): CapturedLog {
  const lines: string[] = [];
  const logger = createLogger((line) => lines.push(line), clock);
  const records = (): Array<Record<string, unknown>> => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { logger, lines, records, events: () => records().map((r) => String(r.event)) };
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
export type DbHandler = (args: unknown[]) => unknown;

export interface FakeDb extends Db {
  readonly calls: Array<{ fn: string; args: unknown[] }>;
  on(fn: string, handler: DbHandler): void;
  callsTo(fn: string): unknown[][];
}

/**
 * A scripted `worker_api`. Unscripted functions answer with the harmless empty result the
 * real function gives when there is nothing to do.
 */
export function fakeDb(handlers: Record<string, DbHandler> = {}): FakeDb {
  const table = new Map<string, DbHandler>(Object.entries(handlers));
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  const defaults: Record<string, DbHandler> = {
    claim: () => [],
    reap: () => ({ unknown: 0, retried: 0, failed: 0 }),
    reconcile_list: () => [],
    reconcile_result: () => ({ applied: true, state: 'linked' }),
    sweep: (args) => ({ scope: args[0], escalated: 0, portalCutoffs: 0, invitationsExpired: 0, staleProducts: 0, purged: 0, reminders: 0 }),
    audit_seal: () => ({ sealed: 0, heads: [] }),
    storage_cleanup_list: () => [],
    storage_cleanup_done: () => ({ updated: true }),
    run_start: () => ({ serverTime: '2026-12-14T01:00:00+00:00' }),
    run_finish: () => ({ serverTime: '2026-12-14T01:00:00+00:00' }),
    capabilities_report: (args) => {
      const report = args[0] as { scanner: string; outboundMode: string };
      return { scanner: report.scanner, outboundMode: report.outboundMode };
    },
    complete: () => ({ applied: true, state: 'delivered' }),
  };
  return {
    calls,
    on(fn, handler) {
      table.set(fn, handler);
    },
    callsTo(fn) {
      return calls.filter((c) => c.fn === fn).map((c) => c.args);
    },
    async call<T>(fn: string, args: unknown[]): Promise<T> {
      calls.push({ fn, args });
      const handler = table.get(fn) ?? defaults[fn];
      if (handler === undefined) throw new Error(`unexpected worker_api call: ${fn}`);
      return (await handler(args)) as T;
    },
  };
}

// ---------------------------------------------------------------------------
// Mail
// ---------------------------------------------------------------------------
export interface FakeMailer extends Mailer {
  readonly sent: MailMessage[];
  /** Makes the next sends to this address fail in the given way, one entry per send. */
  failNext(address: string, ...failures: MailFailure[]): void;
}

export function fakeMailer(): FakeMailer {
  const sent: MailMessage[] = [];
  const plan = new Map<string, MailFailure[]>();
  return {
    sent,
    failNext(address, ...failures) {
      plan.set(address, [...(plan.get(address) ?? []), ...failures]);
    },
    async send(message) {
      const failure = plan.get(message.to)?.shift();
      if (failure !== undefined) throw new MailError(failure, `smtp_${failure}`);
      sent.push(message);
      return { messageId: message.messageId };
    },
  };
}

// ---------------------------------------------------------------------------
// Object storage
// ---------------------------------------------------------------------------
export interface MemoryStore extends ObjectStore {
  readonly objects: Map<string, { bytes: Uint8Array; mime: string }>;
  readonly removed: string[];
}

export function memoryStore(initial: Record<string, Uint8Array> = {}): MemoryStore {
  const objects = new Map<string, { bytes: Uint8Array; mime: string }>();
  for (const [key, bytes] of Object.entries(initial)) objects.set(key, { bytes, mime: 'application/octet-stream' });
  const removed: string[] = [];
  return {
    objects,
    removed,
    async download(key) {
      return objects.get(key)?.bytes ?? null;
    },
    async upload(key, bytes, mime) {
      if (objects.has(key)) return 'exists';
      objects.set(key, { bytes, mime });
      return 'created';
    },
    async remove(key) {
      removed.push(key);
      return objects.delete(key) ? 'removed' : 'missing';
    },
  };
}

// ---------------------------------------------------------------------------
// Everything together
// ---------------------------------------------------------------------------
export function secretsFrom(values: Record<string, string>): SecretSource {
  return { get: (name) => values[name], names: () => Object.keys(values) };
}

/** A `fetch` that fails the test when anything tries to use the network. */
export const forbiddenFetch = (): Promise<Response> => Promise.reject(new Error('the worker must not use the network in this test'));

export function makeDeps(overrides: Partial<WorkerDeps> = {}): WorkerDeps {
  const clock = overrides.clock ?? testClock();
  return {
    config: localConfig(),
    db: fakeDb(),
    mailer: fakeMailer(),
    clock,
    logger: captureLog(clock).logger,
    secrets: secretsFrom({}),
    fetch: forbiddenFetch,
    objectStore: null,
    graphFixtures: null,
    state: createWorkerState(),
    workerId: 'worker-test:unit',
    ...overrides,
  };
}

export const UUIDS = {
  company: '11111111-1111-4111-8111-111111111111',
  event: '22222222-2222-4222-8222-222222222222',
  request: '33333333-3333-4333-8333-333333333333',
  file: '44444444-4444-4444-8444-444444444444',
  tenant: '55555555-5555-4555-8555-555555555555',
  otherTenant: '66666666-6666-4666-8666-666666666666',
} as const;

/** The ticket part of an instruction, as `worker_api.begin` returns it. */
export function ticketFacts(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: UUIDS.request,
    reference: 'ACME-000123',
    category: 'onboard',
    urgent: false,
    state: 'approved',
    revision: 1,
    effectiveAt: '2026-12-20T22:00:00+00:00',
    effectiveLocal: '2026-12-21T09:00',
    timeZone: 'Australia/Sydney',
    utcOffset: '+11:00',
    companyName: 'Acacia Architects',
    pending: false,
    cancelRequested: false,
    action: 'approved',
    externalRef: null,
    ...overrides,
  };
}

/** A `send` answer from `worker_api.begin` for a ticket, with the envelope the database adds. */
export function ticketInstruction(kind: 'ticket.create' | 'ticket.update', overrides: Record<string, unknown> = {}, ticket: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'send',
    kind,
    adapter: 'mock',
    destination: {},
    secretRef: null,
    mappingVersion: 1,
    ticket: ticketFacts(ticket),
    eventId: UUIDS.event,
    companyId: UUIDS.company,
    fence: 1,
    attempt: 1,
    ...overrides,
  };
}

export function claimed(kind: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: UUIDS.event, companyId: UUIDS.company, kind, action: null, fence: 1, attempt: 1, ...overrides };
}
