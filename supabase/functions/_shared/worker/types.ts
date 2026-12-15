// Contracts shared by every part of the worker core.
//
// The core is runtime-neutral: it runs unchanged under Node (tests, `npm run worker:local`)
// and under Deno (the Supabase Edge Function). It uses Web-standard APIs only and receives
// the database, the mail transport, the clock and the log sink by injection.

/** One autocommitted call to a `worker_api.*` function. The worker has no other database access. */
export interface Db {
  call<T>(fn: string, args: unknown[]): Promise<T>;
}

export interface Clock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export type WorkerTask = 'tick' | 'hourly' | 'daily';
export const WORKER_TASKS: readonly WorkerTask[] = ['tick', 'hourly', 'daily'];

export function isWorkerTask(value: unknown): value is WorkerTask {
  return value === 'tick' || value === 'hourly' || value === 'daily';
}

export type PortalEnv = 'local' | 'staging' | 'production';
export type OutboundMode = 'mock' | 'live';
export type ScannerMode = 'none' | 'mock' | 'clamav';
export type HelpdeskAdapterName = 'mock' | 'email' | 'connectwise';
export const HELPDESK_ADAPTER_NAMES: readonly HelpdeskAdapterName[] = ['mock', 'email', 'connectwise'];

/** Outcomes `worker_api.complete` accepts. Nothing else is ever sent. */
export type CompleteOutcome = 'delivered' | 'accepted_unconfirmed' | 'unknown' | 'retry' | 'failed';

// ---------------------------------------------------------------------------
// Mail
// ---------------------------------------------------------------------------
export interface MailMessage {
  from: string;
  /** Exactly one plain address. Each recipient gets their own message. */
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Stable per event and recipient, so a repeated send can be recognised downstream. */
  messageId: string;
  /** Message id of the message this one follows, so a mailbox can thread the two. */
  inReplyTo?: string;
}

export interface Mailer {
  /** Sends one message and returns the provider's message id. Throws `MailError`. */
  send(message: MailMessage): Promise<{ messageId: string }>;
}

/**
 * Why a message was not confirmed as accepted.
 *   not_sent   nothing was handed over (connection refused, name not found, sign-in refused)
 *   temporary  the server answered with a temporary refusal
 *   rejected   the server refused this message or recipient for good
 *   uncertain  the conversation broke or timed out after the message may have been handed over
 */
export type MailFailure = 'not_sent' | 'temporary' | 'rejected' | 'uncertain';

export class MailError extends Error {
  readonly failure: MailFailure;
  readonly code: string;
  constructor(failure: MailFailure, code: string) {
    // The message is a fixed code on purpose: provider text can contain addresses.
    super(code);
    this.name = 'MailError';
    this.failure = failure;
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Secrets by reference
// ---------------------------------------------------------------------------
/** Read access to the process environment, limited by the caller to what the worker may see. */
export interface SecretSource {
  get(name: string): string | undefined;
  names(): string[];
}

// ---------------------------------------------------------------------------
// Private object storage (attachments)
// ---------------------------------------------------------------------------
export interface ObjectStore {
  /** The object's bytes, or null when there is no such object. */
  download(key: string, signal?: AbortSignal): Promise<Uint8Array | null>;
  /** Never overwrites: an existing object is reported, not replaced. */
  upload(key: string, bytes: Uint8Array, mime: string, signal?: AbortSignal): Promise<'created' | 'exists'>;
  remove(key: string, signal?: AbortSignal): Promise<'removed' | 'missing'>;
}

// ---------------------------------------------------------------------------
// Microsoft Graph fixtures (mock mode only)
// ---------------------------------------------------------------------------
export interface GraphFixtureProvider {
  /**
   * The recorded response for one page, or null when there is no fixture for the tenant.
   * `page` is null for the first page, otherwise the continuation name from the previous
   * page's `@odata.nextLink`.
   */
  page(tenantId: string, page: string | null): Promise<{ status: number; body: string } | null>;
}
