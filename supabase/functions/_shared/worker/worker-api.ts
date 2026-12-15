// The worker's whole view of the database: the `worker_api` functions, one autocommitted
// call each. Nothing here opens a transaction, so no database lock can be held while the
// worker talks to a mailbox, a helpdesk or a vendor.
//
// Every answer is checked for the shape the SQL promises before the worker acts on it. An
// answer that does not fit stops that step with the code `db_contract`.
import { WorkerError } from './errors.ts';
import { type CompleteOutcome, type Db } from './types.ts';

/** Function name -> number of arguments. Nothing else can be called through `createSqlDb`. */
export const WORKER_API_ARITY = {
  claim: 3,
  begin: 3,
  complete: 4,
  reap: 1,
  reconcile_list: 1,
  reconcile_result: 4,
  sweep: 1,
  audit_seal: 1,
  storage_cleanup_list: 1,
  storage_cleanup_done: 4,
  mock_ticket_create: 4,
  mock_ticket_update: 4,
  mock_ticket_lookup: 2,
  run_start: 2,
  run_finish: 2,
  capabilities_report: 1,
} as const;

export type WorkerApiFunction = keyof typeof WORKER_API_ARITY;

/** The one method of a `pg` pool or client the worker needs. */
export interface SqlClient {
  query(text: string, values: unknown[]): Promise<{ rows: ReadonlyArray<Record<string, unknown>> }>;
}

function encodeArgument(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  // Objects and arrays travel as JSON text for the jsonb parameters.
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
}

/**
 * Builds the `Db` the worker uses from a SQL client connected as `portal_worker`. The
 * function name is taken from a fixed list, never from data, and every value is a bound
 * parameter.
 */
export function createSqlDb(client: SqlClient): Db {
  return {
    async call<T>(fn: string, args: unknown[]): Promise<T> {
      if (!Object.hasOwn(WORKER_API_ARITY, fn)) throw new WorkerError('db_unknown_function');
      if (WORKER_API_ARITY[fn as WorkerApiFunction] !== args.length) throw new WorkerError('db_argument_count');
      const placeholders = args.map((_, i) => `$${i + 1}`).join(', ');
      const result = await client.query(`select worker_api.${fn}(${placeholders}) as result`, args.map(encodeArgument));
      return result.rows[0]?.result as T;
    },
  };
}

// ---------------------------------------------------------------------------
// Shape checks
// ---------------------------------------------------------------------------
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function contract(): never {
  throw new WorkerError('db_contract');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : contract();
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : contract();
}

function uuid(value: unknown): string {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : contract();
}

function text(value: unknown, max = 200): string {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : contract();
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : contract();
}

function optionalText(value: unknown, max = 200): string | null {
  if (value === null || value === undefined) return null;
  return text(value, max);
}

// ---------------------------------------------------------------------------
// Typed answers
// ---------------------------------------------------------------------------
export interface ClaimedJob {
  readonly id: string;
  readonly companyId: string;
  readonly kind: string;
  readonly action: string | null;
  readonly fence: number;
  readonly attempt: number;
}

export type BeginAnswer =
  | { readonly action: 'lost' }
  | { readonly action: 'skip'; readonly reason: string }
  /** The raw instruction. Each handler parses the part it needs and nothing else. */
  | { readonly action: 'send'; readonly instruction: Readonly<Record<string, unknown>> };

export interface CompleteAnswer {
  readonly applied: boolean;
  /** `delivered`, `pending`, `unknown`, `failed` or `superseded`; null when nothing was applied. */
  readonly state: string | null;
  /** How the database judged a licence snapshot: applied, ambiguous, disabled or discarded_*. */
  readonly syncState: string | null;
}

export interface ReapAnswer {
  readonly unknown: number;
  readonly retried: number;
  readonly failed: number;
}

export interface ReconcileCandidate {
  readonly eventId: string;
  readonly fence: number;
  readonly companyId: string;
  readonly adapter: string;
  readonly destination: unknown;
  readonly secretRef: string | null;
  readonly reference: string;
  readonly requestId: string;
}

export interface ReconcileAnswer {
  readonly applied: boolean;
  readonly state: string | null;
}

export interface SweepAnswer {
  readonly escalated: number;
  readonly portalCutoffs: number;
  readonly invitationsExpired: number;
  readonly staleProducts: number;
  readonly purged: number;
  readonly reminders: number;
}

export interface SealAnswer {
  readonly sealed: number;
  readonly chains: number;
}

export interface CleanupItem {
  readonly fileId: string;
  readonly companyId: string;
  readonly quarantineKey: string | null;
  readonly objectKey: string | null;
}

export interface CapabilityReport {
  readonly outboundMode: 'mock' | 'live';
  readonly scanner: 'none' | 'mock' | 'clamav';
  readonly adapters: readonly string[];
  /** Names of configured credential references. Never a value. */
  readonly secretRefs: readonly string[];
}

export type WorkerStateName = 'delivery' | 'sweep' | 'seal';

export interface WorkerApi {
  claim(workerId: string, limit: number, leaseSeconds: number): Promise<ClaimedJob[]>;
  begin(eventId: string, fence: number, extra: Readonly<Record<string, unknown>>): Promise<BeginAnswer>;
  complete(eventId: string, fence: number, outcome: CompleteOutcome, result: Readonly<Record<string, unknown>>): Promise<CompleteAnswer>;
  reap(limit: number): Promise<ReapAnswer>;
  reconcileList(limit: number): Promise<ReconcileCandidate[]>;
  reconcileResult(eventId: string, fence: number, found: boolean, externalRef: string | null): Promise<ReconcileAnswer>;
  sweep(scope: 'minute' | 'hourly' | 'daily'): Promise<SweepAnswer>;
  auditSeal(limit: number): Promise<SealAnswer>;
  storageCleanupList(limit: number): Promise<CleanupItem[]>;
  storageCleanupDone(companyId: string, fileId: string, quarantineRemoved: boolean, objectRemoved: boolean): Promise<boolean>;
  mockTicketCreate(companyId: string, reference: string, status: string, pending: boolean): Promise<string>;
  mockTicketUpdate(companyId: string, externalRef: string, status: string, pending: boolean): Promise<boolean>;
  mockTicketLookup(companyId: string, reference: string): Promise<{ count: number; externalRef: string | null }>;
  runStart(name: WorkerStateName, outboundMode: 'mock' | 'live'): Promise<void>;
  runFinish(name: WorkerStateName, errorCode: string | null): Promise<void>;
  capabilitiesReport(report: CapabilityReport): Promise<{ scanner: string; outboundMode: string }>;
}

export function createWorkerApi(db: Db): WorkerApi {
  return {
    async claim(workerId, limit, leaseSeconds) {
      const rows = list(await db.call<unknown>('claim', [workerId, limit, leaseSeconds]));
      return rows.map((row) => {
        const r = record(row);
        return {
          id: uuid(r.id),
          companyId: uuid(r.companyId),
          kind: text(r.kind, 40),
          action: optionalText(r.action, 40),
          fence: count(r.fence),
          attempt: count(r.attempt),
        };
      });
    },

    async begin(eventId, fence, extra) {
      const r = record(await db.call<unknown>('begin', [eventId, fence, extra]));
      if (r.action === 'lost') return { action: 'lost' };
      if (r.action === 'skip') return { action: 'skip', reason: text(r.reason, 60) };
      if (r.action === 'send') return { action: 'send', instruction: r };
      return contract();
    },

    async complete(eventId, fence, outcome, result) {
      const r = record(await db.call<unknown>('complete', [eventId, fence, outcome, result]));
      if (typeof r.applied !== 'boolean') return contract();
      const sync = isRecord(r.sync) ? optionalText(r.sync.state, 60) : null;
      return { applied: r.applied, state: optionalText(r.state, 40), syncState: sync };
    },

    async reap(limit) {
      const r = record(await db.call<unknown>('reap', [limit]));
      return { unknown: count(r.unknown), retried: count(r.retried), failed: count(r.failed) };
    },

    async reconcileList(limit) {
      const rows = list(await db.call<unknown>('reconcile_list', [limit]));
      return rows.map((row) => {
        const r = record(row);
        return {
          eventId: uuid(r.eventId),
          fence: count(r.fence),
          companyId: uuid(r.companyId),
          adapter: text(r.adapter, 40),
          destination: r.destination,
          secretRef: optionalText(r.secretRef, 61),
          reference: text(r.reference, 20),
          requestId: uuid(r.requestId),
        };
      });
    },

    async reconcileResult(eventId, fence, found, externalRef) {
      const r = record(await db.call<unknown>('reconcile_result', [eventId, fence, found, externalRef]));
      if (typeof r.applied !== 'boolean') return contract();
      return { applied: r.applied, state: optionalText(r.state, 40) };
    },

    async sweep(scope) {
      const r = record(await db.call<unknown>('sweep', [scope]));
      return {
        escalated: count(r.escalated),
        portalCutoffs: count(r.portalCutoffs),
        invitationsExpired: count(r.invitationsExpired),
        staleProducts: count(r.staleProducts),
        purged: count(r.purged),
        reminders: count(r.reminders),
      };
    },

    async auditSeal(limit) {
      const r = record(await db.call<unknown>('audit_seal', [limit]));
      return { sealed: count(r.sealed), chains: list(r.heads).length };
    },

    async storageCleanupList(limit) {
      const rows = list(await db.call<unknown>('storage_cleanup_list', [limit]));
      return rows.map((row) => {
        const r = record(row);
        return {
          fileId: uuid(r.fileId),
          companyId: uuid(r.companyId),
          quarantineKey: optionalText(r.quarantineKey, 120),
          objectKey: optionalText(r.objectKey, 160),
        };
      });
    },

    async storageCleanupDone(companyId, fileId, quarantineRemoved, objectRemoved) {
      const r = record(await db.call<unknown>('storage_cleanup_done', [companyId, fileId, quarantineRemoved, objectRemoved]));
      return r.updated === true;
    },

    async mockTicketCreate(companyId, reference, status, pending) {
      const r = record(await db.call<unknown>('mock_ticket_create', [companyId, reference, status, pending]));
      return text(r.externalRef, 80);
    },

    async mockTicketUpdate(companyId, externalRef, status, pending) {
      const r = record(await db.call<unknown>('mock_ticket_update', [companyId, externalRef, status, pending]));
      return r.updated === true;
    },

    async mockTicketLookup(companyId, reference) {
      const r = record(await db.call<unknown>('mock_ticket_lookup', [companyId, reference]));
      return { count: count(r.count), externalRef: optionalText(r.externalRef, 80) };
    },

    async runStart(name, outboundMode) {
      await db.call<unknown>('run_start', [name, outboundMode]);
    },

    async runFinish(name, errorCode) {
      await db.call<unknown>('run_finish', [name, errorCode]);
    },

    async capabilitiesReport(report) {
      const r = record(await db.call<unknown>('capabilities_report', [report]));
      return { scanner: text(r.scanner, 20), outboundMode: text(r.outboundMode, 20) };
    },
  };
}
