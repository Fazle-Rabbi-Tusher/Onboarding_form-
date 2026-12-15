// What the worker is given to work with. Everything that touches the outside world is
// injected here, so the same core runs under Node and Deno and can be driven by tests.
import { type WorkerConfig } from './config.ts';
import { type MockFaultPlan } from './helpdesk/mock.ts';
import { type Logger } from './logger.ts';
import { type FetchLike } from './net.ts';
import { createOutboundPolicy, type OutboundPolicy } from './policy.ts';
import { type Clock, type Db, type GraphFixtureProvider, type Mailer, type ObjectStore, type SecretSource } from './types.ts';
import { createWorkerApi, type WorkerApi } from './worker-api.ts';

/** Memory that lives as long as the process: when things were last done. */
export interface WorkerState {
  /** When the capability report was last accepted, or null before the first one. */
  capabilitiesReportedAt: number | null;
  /** When the once-a-minute sweep last ran in this process. */
  minuteSweepAt: number | null;
}

export function createWorkerState(): WorkerState {
  return { capabilitiesReportedAt: null, minuteSweepAt: null };
}

export interface WorkerDeps {
  readonly config: WorkerConfig;
  readonly db: Db;
  /** Null when no mail transport is configured. Mail jobs then wait, they are not dropped. */
  readonly mailer: Mailer | null;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Credential lookup by environment name. Only PORTAL_SECRET_* is ever asked for. */
  readonly secrets: SecretSource;
  readonly fetch: FetchLike;
  /** The private attachment bucket, or null when this worker does not handle attachments. */
  readonly objectStore: ObjectStore | null;
  /** Recorded Microsoft Graph answers for mock mode. Never used when outbound is live. */
  readonly graphFixtures: GraphFixtureProvider | null;
  /** Fault injection for the stand-in helpdesk. Tests only; no configuration sets this. */
  readonly mockFaults?: MockFaultPlan | undefined;
  readonly state: WorkerState;
  /** Identifies this process in leases: letters, digits and `_.:-`, 3 to 80 characters. */
  readonly workerId: string;
}

/** The dependencies plus what is derived from them once per run. */
export interface Runtime extends WorkerDeps {
  readonly api: WorkerApi;
  readonly policy: OutboundPolicy;
}

export function createRuntime(deps: WorkerDeps): Runtime {
  return {
    ...deps,
    api: createWorkerApi(deps.db),
    policy: createOutboundPolicy(deps.config, {
      mailerAvailable: deps.mailer !== null,
      storageAvailable: deps.objectStore !== null,
    }),
  };
}
