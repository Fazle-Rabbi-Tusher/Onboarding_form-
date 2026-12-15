// One claimed job from start to finish: begin, do the work with no database transaction
// open, report the outcome once.
//
// Outcome rule when the work throws or runs out of time:
//   before the handler said "I am about to send"   retry    (certainly nothing happened)
//   after that point                               unknown  (something may have happened)
// `unknown` is never turned into a second send here. For a ticket the database holds the
// request for look-up by reference; for a message it schedules a repeat, which is safe.
import { randomToken, sha256Hex } from '../crypto.ts';
import { WorkerError, safeErrorCode, sanitiseCode } from '../errors.ts';
import { type Runtime } from '../runtime.ts';
import { type BeginAnswer, type ClaimedJob, type CompleteAnswer } from '../worker-api.ts';
import { handleFileScan } from './file-scan.ts';
import { handleMessage } from './message.ts';
import { handleStockSync } from './stock-sync.ts';
import { handleTicket } from './ticket.ts';
import { failed, retry, unknown, type JobCall, type JobHandler, type JobResult } from './types.ts';

/** Every kind the outbox can hold. Anything else is refused, not guessed at. */
const HANDLERS: Readonly<Record<string, JobHandler>> = {
  'ticket.create': handleTicket,
  'ticket.update': handleTicket,
  'notify.email': handleMessage,
  'alert.urgent': handleMessage,
  'alert.escalate': handleMessage,
  'invitation.send': handleMessage,
  'notify.security': handleMessage,
  'reminder.reconcile': handleMessage,
  'file.scan': handleFileScan,
  'stock.sync': handleStockSync,
};

export const KNOWN_KINDS: readonly string[] = Object.keys(HANDLERS);

/** How a job ended, for the run summary. */
export type JobEnding = 'delivered' | 'unconfirmed' | 'retried' | 'failed' | 'unknown' | 'skipped' | 'lost' | 'error';

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Runs the handler under the job's time limit. Never throws. */
async function runHandler(runtime: Runtime, handler: JobHandler, instruction: Readonly<Record<string, unknown>>, job: ClaimedJob, token: string | null): Promise<JobResult> {
  const controller = new AbortController();
  let sendStarted = false;
  const call: JobCall = {
    eventId: job.id,
    companyId: job.companyId,
    kind: job.kind,
    attempt: job.attempt,
    signal: controller.signal,
    markSendStarted: () => {
      // Once the job has been given up as "not sent", nothing may start sending after all.
      if (controller.signal.aborted) throw new WorkerError('timeout');
      sendStarted = true;
    },
    invitationToken: token,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new WorkerError('timeout'));
    }, runtime.config.jobTimeoutMs);
  });
  try {
    return await Promise.race([handler(runtime, instruction, call), timeout]);
  } catch (error) {
    const code = safeErrorCode(error);
    return sendStarted ? unknown(code) : retry(code);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // Stops anything the handler left in flight.
    controller.abort();
  }
}

/** Reports the outcome. A lost answer is asked for again: a stale fence makes that harmless. */
async function report(runtime: Runtime, job: ClaimedJob, result: JobResult): Promise<CompleteAnswer | null> {
  const payload: Record<string, unknown> = { ...(result.result ?? {}) };
  if (result.outcome !== 'delivered' && result.outcome !== 'accepted_unconfirmed') {
    payload.errorCode = sanitiseCode(result.errorCode);
  }
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await runtime.api.complete(job.id, job.fence, result.outcome, payload);
    } catch (error) {
      runtime.logger.log('error', 'complete_failed', { eventId: job.id, companyId: job.companyId, kind: job.kind, attempt, errorCode: safeErrorCode(error) });
      if (attempt < 3) await pause(150 * attempt);
    }
  }
  // Not recorded. The lease runs out and the database decides: a ticket creation that had
  // started is held as unknown and looked up, anything else is tried again.
  return null;
}

function ending(result: JobResult, completion: CompleteAnswer | null): JobEnding {
  if (completion === null) return 'error';
  if (!completion.applied) return 'lost';
  switch (completion.state) {
    case 'delivered':
      return result.outcome === 'accepted_unconfirmed' ? 'unconfirmed' : 'delivered';
    case 'pending':
      return 'retried';
    case 'failed':
      return 'failed';
    case 'unknown':
      return 'unknown';
    default:
      return 'skipped';
  }
}

/** Processes one claimed job. Never throws; the ending says what happened. */
export async function processJob(runtime: Runtime, job: ClaimedJob): Promise<JobEnding> {
  const startedAt = runtime.clock.now();
  const base = { eventId: job.id, companyId: job.companyId, kind: job.kind, attempt: job.attempt, fence: job.fence };

  // An invitation link is made here, used once and never stored: the database gets only
  // its digest, the invited person gets the link, the log gets neither.
  let token: string | null = null;
  const extra: Record<string, unknown> = {};
  if (job.kind === 'invitation.send') {
    token = randomToken(32);
    extra.tokenDigest = await sha256Hex(token);
  }

  let begun: BeginAnswer;
  try {
    begun = await runtime.api.begin(job.id, job.fence, extra);
  } catch (error) {
    const code = safeErrorCode(error);
    runtime.logger.log('error', 'begin_failed', { ...base, errorCode: code });
    // Nothing was sent. Hand the job back if the database can be reached at all.
    const completion = await report(runtime, job, retry('begin_failed'));
    return completion === null ? 'error' : ending(retry('begin_failed'), completion);
  }

  if (begun.action === 'lost') {
    runtime.logger.log('info', 'job_lost', base);
    return 'lost';
  }
  if (begun.action === 'skip') {
    runtime.logger.log('info', 'job_skipped', { ...base, reason: begun.reason });
    return 'skipped';
  }

  const handler = Object.hasOwn(HANDLERS, job.kind) ? HANDLERS[job.kind] : undefined;
  const result = handler === undefined ? failed('unknown_kind') : await runHandler(runtime, handler, begun.instruction, job, token);
  const completion = await report(runtime, job, result);
  const how = ending(result, completion);

  if (completion !== null && result.afterComplete !== undefined) {
    try {
      await result.afterComplete(completion);
    } catch (error) {
      runtime.logger.log('warn', 'after_complete_failed', { ...base, errorCode: safeErrorCode(error) });
    }
  }

  runtime.logger.log(how === 'failed' || how === 'error' ? 'error' : how === 'unknown' ? 'warn' : 'info', 'job_finished', {
    ...base,
    ...(result.log ?? {}),
    outcome: result.outcome,
    errorCode: result.errorCode === undefined ? undefined : sanitiseCode(result.errorCode),
    applied: completion?.applied,
    state: completion?.state ?? undefined,
    reason: completion?.syncState ?? result.log?.reason,
    durationMs: runtime.clock.now() - startedAt,
  });
  return how;
}
