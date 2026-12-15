// The three scheduled tasks. Each invocation does a bounded amount of work and returns a
// summary made of counts and codes.
//
//   tick    report capabilities when due, reap expired leases, deliver a bounded batch,
//           look up uncertain tickets, and once a minute run the minute sweep and seal
//           new audit rows
//   hourly  hourly sweep, audit seal, removal of stored objects the database has released
//   daily   daily sweep (reminders, retention)
//
// Every step is isolated: a failing step is recorded by code and the next step still runs.
// Nothing here holds a database transaction; each call to the database commits on its own.
import { safeErrorCode } from './errors.ts';
import { selectHelpdeskAdapter } from './helpdesk/select.ts';
import { processJob, type JobEnding } from './jobs/process.ts';
import { createRuntime, type Runtime, type WorkerDeps } from './runtime.ts';
import { configuredSecretRefs } from './secrets.ts';
import { type WorkerTask } from './types.ts';
import { type ReconcileCandidate, type WorkerStateName } from './worker-api.ts';

/** Jobs in flight at once. Small and fixed: the worker's database role allows few connections. */
export const CONCURRENCY = 3;
const CAPABILITY_INTERVAL_MS = 9 * 60_000;
const MINUTE_INTERVAL_MS = 55_000;
const REAP_LIMIT = 50;
const RECONCILE_LIMIT = 10;
const TICK_SEAL_LIMIT = 200;
const HOURLY_SEAL_LIMIT = 500;
const HOURLY_SEAL_ROUNDS = 4;
const CLEANUP_LIMIT = 50;

export interface RunSummary {
  readonly task: WorkerTask;
  /** False when any step failed. The codes are in `errors`. */
  ok: boolean;
  durationMs: number;
  claimed: number;
  delivered: number;
  unconfirmed: number;
  retried: number;
  failed: number;
  unknown: number;
  skipped: number;
  lost: number;
  /** Leases that had expired and were handed back or held as unknown. */
  reaped: number;
  /** Uncertain tickets settled by look-up (found and linked, or reliably absent). */
  reconciled: number;
  sealed: number;
  /** Stored objects removed. */
  cleaned: number;
  /** `step:code` for every step that failed. Codes only. */
  errors: string[];
}

function emptySummary(task: WorkerTask): RunSummary {
  return {
    task,
    ok: true,
    durationMs: 0,
    claimed: 0,
    delivered: 0,
    unconfirmed: 0,
    retried: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    lost: 0,
    reaped: 0,
    reconciled: 0,
    sealed: 0,
    cleaned: 0,
    errors: [],
  };
}

interface Run {
  readonly runtime: Runtime;
  readonly summary: RunSummary;
  readonly deadline: number;
  /** Error code of every failed step so far, in order. */
  readonly failures: string[];
}

const MAX_REPORTED_ERRORS = 20;

function recordFailure(run: Run, name: string, code: string): void {
  run.failures.push(code);
  run.summary.ok = false;
  if (run.summary.errors.length < MAX_REPORTED_ERRORS) run.summary.errors.push(`${name}:${code}`);
}

/** Runs one step. A failure is recorded and logged by code; it never stops the run. */
async function step(run: Run, name: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    const code = safeErrorCode(error);
    recordFailure(run, name, code);
    run.runtime.logger.log('error', 'step_failed', { task: run.summary.task, step: name, errorCode: code });
  }
}

/** A stretch of work recorded in the liveness table under one of its three names. */
async function recorded(run: Run, name: WorkerStateName, stepName: string, work: () => Promise<void>): Promise<void> {
  const { api, config } = run.runtime;
  await step(run, `${stepName}_start`, () => api.runStart(name, config.outboundMode));
  const before = run.failures.length;
  await step(run, stepName, work);
  // The first thing that went wrong in this stretch, or null when nothing did.
  const code = run.failures[before] ?? null;
  await step(run, `${stepName}_finish`, () => api.runFinish(name, code));
}

/**
 * Tells the database what this worker can do: outbound mode, usable scanner, configured
 * adapters and the NAMES of the credential references it holds. Sent on the first run of
 * a process and again before ten minutes have passed.
 */
async function reportCapabilities(run: Run): Promise<void> {
  const { runtime } = run;
  const now = runtime.clock.now();
  const last = runtime.state.capabilitiesReportedAt;
  if (last !== null && now - last < CAPABILITY_INTERVAL_MS) return;
  await step(run, 'capabilities', async () => {
    const scanner = runtime.policy.reportedScanner();
    const adapters = runtime.policy.reportedAdapters();
    await runtime.api.capabilitiesReport({
      outboundMode: runtime.config.outboundMode,
      scanner,
      adapters,
      secretRefs: configuredSecretRefs(runtime.secrets),
    });
    runtime.state.capabilitiesReportedAt = now;
    runtime.logger.log('info', 'capabilities_reported', { mode: runtime.config.outboundMode, scanner, count: adapters.length });
  });
}

function tally(run: Run, ending: JobEnding): void {
  const { summary } = run;
  switch (ending) {
    case 'delivered':
      summary.delivered += 1;
      break;
    case 'unconfirmed':
      summary.unconfirmed += 1;
      break;
    case 'retried':
      summary.retried += 1;
      break;
    case 'failed':
      summary.failed += 1;
      break;
    case 'unknown':
      summary.unknown += 1;
      break;
    case 'skipped':
      summary.skipped += 1;
      break;
    case 'lost':
      summary.lost += 1;
      break;
    case 'error':
      // The outcome could not be written. The lease will expire and the database decides.
      recordFailure(run, 'job', 'not_recorded');
      break;
  }
}

/**
 * Claims and processes up to the batch size. Jobs are claimed a few at a time and started
 * at once, so a claimed job never waits behind another and its lease only has to cover its
 * own work.
 */
async function deliver(run: Run): Promise<void> {
  const { runtime, summary } = run;
  const { config, clock } = runtime;
  let remaining = config.batchSize;
  while (remaining > 0) {
    // Start a new wave only when a job would still have its full time.
    if (clock.now() + config.jobTimeoutMs > run.deadline) break;
    const jobs = await runtime.api.claim(runtime.workerId, Math.min(CONCURRENCY, remaining), config.leaseSeconds);
    if (jobs.length === 0) break;
    remaining -= jobs.length;
    summary.claimed += jobs.length;
    const endings = await Promise.all(jobs.map((job) => processJob(runtime, job)));
    for (const ending of endings) tally(run, ending);
  }
}

async function reconcileOne(run: Run, candidate: ReconcileCandidate): Promise<void> {
  const { runtime } = run;
  const base = { eventId: candidate.eventId, companyId: candidate.companyId, requestId: candidate.requestId };
  // Only the adapter the send used, and only if policy still allows it. Never another one.
  const selection = selectHelpdeskAdapter(runtime, {
    adapter: candidate.adapter,
    destination: candidate.destination,
    secretRef: candidate.secretRef,
    companyId: candidate.companyId,
  });
  if (!selection.ok) {
    runtime.logger.log('warn', 'reconcile_unavailable', { ...base, errorCode: selection.errorCode });
    return;
  }
  const adapter = selection.adapter;
  if (!adapter.capabilities().lookup) {
    // This helpdesk cannot be asked. The request stays with a person.
    runtime.logger.log('info', 'reconcile_unsupported', { ...base, adapter: adapter.name });
    return;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), runtime.config.jobTimeoutMs);
  let found;
  try {
    found = await adapter.lookupByReference(candidate.reference, controller.signal);
  } finally {
    clearTimeout(timer);
  }
  if (found.outcome === 'found') {
    const answer = await runtime.api.reconcileResult(candidate.eventId, candidate.fence, true, found.externalRef);
    if (answer.applied) run.summary.reconciled += 1;
    runtime.logger.log('info', 'reconcile_found', { ...base, adapter: adapter.name, applied: answer.applied, state: answer.state ?? undefined });
  } else if (found.outcome === 'not_found') {
    // The helpdesk reliably has no such ticket. The database decides whether enough time
    // has passed to allow one more send.
    const answer = await runtime.api.reconcileResult(candidate.eventId, candidate.fence, false, null);
    if (answer.applied) run.summary.reconciled += 1;
    runtime.logger.log('info', 'reconcile_not_found', { ...base, adapter: adapter.name, applied: answer.applied, state: answer.state ?? undefined });
  } else if (found.outcome === 'ambiguous') {
    // Several tickets carry the reference. Linking one would be a guess; a person decides.
    runtime.logger.log('warn', 'reconcile_ambiguous', { ...base, adapter: adapter.name, count: found.count });
  } else {
    runtime.logger.log('warn', 'reconcile_unavailable', { ...base, adapter: adapter.name, errorCode: found.errorCode });
  }
}

async function reconcile(run: Run): Promise<void> {
  if (run.runtime.clock.now() >= run.deadline) return;
  const candidates = await run.runtime.api.reconcileList(RECONCILE_LIMIT);
  for (const candidate of candidates) {
    if (run.runtime.clock.now() >= run.deadline) break;
    await step(run, 'reconcile_one', () => reconcileOne(run, candidate));
  }
}

async function seal(run: Run, limit: number, rounds: number): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    const sealed = await run.runtime.api.auditSeal(limit);
    run.summary.sealed += sealed.sealed;
    // Another round only while a chain may have been cut off at the limit.
    if (sealed.sealed < limit || run.runtime.clock.now() >= run.deadline) break;
  }
}

/** Removes objects the database no longer needs, then records that they are gone. */
async function cleanStorage(run: Run): Promise<void> {
  const { runtime } = run;
  const store = runtime.objectStore;
  if (store === null) return;
  const items = await runtime.api.storageCleanupList(CLEANUP_LIMIT);
  for (const item of items) {
    if (runtime.clock.now() >= run.deadline) break;
    await step(run, 'cleanup_one', async () => {
      let quarantineRemoved = false;
      let objectRemoved = false;
      if (item.quarantineKey !== null) {
        await store.remove(item.quarantineKey);
        quarantineRemoved = true;
        run.summary.cleaned += 1;
      }
      if (item.objectKey !== null) {
        await store.remove(item.objectKey);
        objectRemoved = true;
        run.summary.cleaned += 1;
      }
      if (quarantineRemoved || objectRemoved) {
        await runtime.api.storageCleanupDone(item.companyId, item.fileId, quarantineRemoved, objectRemoved);
      }
    });
  }
}

async function tick(run: Run): Promise<void> {
  const { runtime } = run;
  const { api } = runtime;
  await recorded(run, 'delivery', 'delivery', async () => {
    await step(run, 'reap', async () => {
      const reaped = await api.reap(REAP_LIMIT);
      run.summary.reaped = reaped.unknown + reaped.retried + reaped.failed;
    });
    await step(run, 'deliver', () => deliver(run));
    await step(run, 'reconcile', () => reconcile(run));
  });

  const now = runtime.clock.now();
  const last = runtime.state.minuteSweepAt;
  if (last !== null && now - last < MINUTE_INTERVAL_MS) return;
  runtime.state.minuteSweepAt = now;
  await recorded(run, 'sweep', 'sweep_minute', async () => {
    await api.sweep('minute');
  });
  await recorded(run, 'seal', 'seal', () => seal(run, TICK_SEAL_LIMIT, 1));
}

async function hourly(run: Run): Promise<void> {
  const { api } = run.runtime;
  await recorded(run, 'sweep', 'sweep_hourly', async () => {
    await api.sweep('hourly');
  });
  await recorded(run, 'seal', 'seal', () => seal(run, HOURLY_SEAL_LIMIT, HOURLY_SEAL_ROUNDS));
  await step(run, 'cleanup', () => cleanStorage(run));
}

async function daily(run: Run): Promise<void> {
  const { api } = run.runtime;
  await recorded(run, 'sweep', 'sweep_daily', async () => {
    await api.sweep('daily');
  });
}

/** Runs one scheduled task. Never throws: the summary says what happened. */
export async function runTask(deps: WorkerDeps, task: WorkerTask): Promise<RunSummary> {
  const runtime = createRuntime(deps);
  const startedAt = runtime.clock.now();
  const run: Run = { runtime, summary: emptySummary(task), deadline: startedAt + runtime.config.timeBudgetMs, failures: [] };
  runtime.logger.log('info', 'run_started', { task, mode: runtime.config.outboundMode, env: runtime.config.env, workerId: runtime.workerId });

  await reportCapabilities(run);
  if (task === 'tick') await tick(run);
  else if (task === 'hourly') await hourly(run);
  else await daily(run);

  const { summary } = run;
  summary.durationMs = runtime.clock.now() - startedAt;
  runtime.logger.log(summary.ok ? 'info' : 'error', 'run_finished', {
    task,
    ok: summary.ok,
    durationMs: summary.durationMs,
    claimed: summary.claimed,
    delivered: summary.delivered,
    unconfirmed: summary.unconfirmed,
    retried: summary.retried,
    failed: summary.failed,
    unknown: summary.unknown,
    skipped: summary.skipped,
    lost: summary.lost,
    count: summary.errors.length,
  });
  return summary;
}
