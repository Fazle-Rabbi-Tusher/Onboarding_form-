// What a job handler is given and what it must answer.
import { type LogFields } from '../logger.ts';
import { type Runtime } from '../runtime.ts';
import { type CompleteOutcome } from '../types.ts';
import { type CompleteAnswer } from '../worker-api.ts';

export interface JobCall {
  readonly eventId: string;
  readonly companyId: string;
  readonly kind: string;
  readonly attempt: number;
  /** Aborted when the job runs out of time. Every network call must honour it. */
  readonly signal: AbortSignal;
  /**
   * Called immediately before the first request that could create or change something
   * outside the portal. The runner uses it to tell "nothing was sent" from "cannot know".
   */
  markSendStarted(): void;
  /** Only for `invitation.send`: the single-use token made for this attempt. */
  readonly invitationToken: string | null;
}

/**
 * A handler's verdict. The runner reports it with exactly one `worker_api.complete` call:
 *   delivered             done and confirmed
 *   accepted_unconfirmed  handed over; the other side cannot confirm
 *   retry                 certainly nothing happened; try again later
 *   unknown               something may have happened; never send again blindly
 *   failed                cannot succeed; a person has to look
 */
export interface JobResult {
  readonly outcome: CompleteOutcome;
  /** Required for retry, unknown and failed. */
  readonly errorCode?: string | undefined;
  /** Fields the database reads for this kind: externalRef, verdict, sha256, snapshot. */
  readonly result?: Readonly<Record<string, unknown>> | undefined;
  /** Runs once the outcome has been recorded, with the database's answer. */
  readonly afterComplete?: ((completion: CompleteAnswer) => Promise<void>) | undefined;
  /** Extra log fields: counts and codes only. */
  readonly log?: LogFields | undefined;
}

export type JobHandler = (runtime: Runtime, instruction: Readonly<Record<string, unknown>>, call: JobCall) => Promise<JobResult>;

export function delivered(result?: Readonly<Record<string, unknown>>, log?: LogFields): JobResult {
  return { outcome: 'delivered', result, log };
}

export function retry(errorCode: string, log?: LogFields): JobResult {
  return { outcome: 'retry', errorCode, log };
}

export function unknown(errorCode: string, log?: LogFields): JobResult {
  return { outcome: 'unknown', errorCode, log };
}

export function failed(errorCode: string, log?: LogFields): JobResult {
  return { outcome: 'failed', errorCode, log };
}
