// Structured logging that cannot carry sensitive values.
//
// A log line holds an event name and a fixed set of fields: identifiers, kinds, outcomes,
// counts, durations and error codes. There is no free-text field and no way to attach an
// error object. Every value is checked against the shape its field allows; anything else is
// replaced before it reaches the sink. So a caller that passes the wrong thing (a token, an
// address, a connection string, a message body) does not get it into the log.
//
// The check is by shape and that has a limit: an identifier field accepts any UUID and a
// code field accepts any few short lowercase words. The first line of defence is therefore
// that the worker never hands a credential or message content to the logger at all.
import { type Clock, systemClock } from './types.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * Machine codes: outbox kinds, outcomes, states, reasons, error codes. A code is a few short
 * lowercase words joined by `_` or `.` (a word of letters, a number, or a short mix such as
 * a SQLSTATE). A long unbroken run of letters and digits is not a code, so a key or a token
 * that reaches a code field by mistake does not pass.
 */
const CODE_PART = '(?:[a-z]{1,16}|[0-9]{1,6}|[a-z0-9]{1,5})';
const CODE = new RegExp(`^${CODE_PART}(?:[._]${CODE_PART}){0,7}$`);
/** `<role>:<short id>`, as the entry points build it. */
const WORKER_ID = /^[a-z][a-z-]{2,20}:[a-z0-9]{2,12}$/;

type FieldType = 'uuid' | 'code' | 'worker' | 'number' | 'boolean';

const FIELD_TYPES = {
  task: 'code',
  kind: 'code',
  action: 'code',
  outcome: 'code',
  state: 'code',
  reason: 'code',
  errorCode: 'code',
  adapter: 'code',
  scanner: 'code',
  mode: 'code',
  env: 'code',
  template: 'code',
  verdict: 'code',
  step: 'code',
  variable: 'code',
  eventId: 'uuid',
  companyId: 'uuid',
  requestId: 'uuid',
  fileId: 'uuid',
  workerId: 'worker',
  durationMs: 'number',
  attempt: 'number',
  fence: 'number',
  status: 'number',
  count: 'number',
  claimed: 'number',
  delivered: 'number',
  unconfirmed: 'number',
  retried: 'number',
  failed: 'number',
  unknown: 'number',
  skipped: 'number',
  lost: 'number',
  recipients: 'number',
  rejected: 'number',
  pages: 'number',
  applied: 'boolean',
  ok: 'boolean',
} as const satisfies Record<string, FieldType>;

export type LogFieldName = keyof typeof FIELD_TYPES;
export type LogFields = { readonly [K in LogFieldName]?: string | number | boolean | null | undefined };

export interface Logger {
  log(level: LogLevel, event: string, fields?: LogFields): void;
}

export const REDACTED = '[redacted]';

function clean(type: FieldType, value: unknown): string | number | boolean {
  switch (type) {
    case 'uuid':
      return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : REDACTED;
    case 'code':
      return typeof value === 'string' && value.length <= 60 && CODE.test(value) ? value : REDACTED;
    case 'worker':
      return typeof value === 'string' && WORKER_ID.test(value) ? value : REDACTED;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : REDACTED;
    case 'boolean':
      return typeof value === 'boolean' ? value : REDACTED;
  }
}

/** Builds the record that is written. Exported so the redaction rules can be tested directly. */
export function sanitiseLogRecord(
  level: LogLevel,
  event: string,
  fields: Readonly<Record<string, unknown>> | undefined,
  at: number,
): Record<string, string | number | boolean> {
  const record: Record<string, string | number | boolean> = {
    ts: new Date(at).toISOString(),
    level: level === 'debug' || level === 'info' || level === 'warn' || level === 'error' ? level : 'info',
    event: typeof event === 'string' && event.length <= 60 && CODE.test(event) ? event : 'invalid_event',
  };
  let dropped = 0;
  for (const [name, value] of Object.entries(fields ?? {})) {
    if (value === undefined || value === null) continue;
    const type = Object.hasOwn(FIELD_TYPES, name) ? (FIELD_TYPES as Record<string, FieldType>)[name] : undefined;
    if (type === undefined) {
      // An unknown field name is never written, and neither is its value.
      dropped += 1;
      continue;
    }
    record[name] = clean(type, value);
  }
  if (dropped > 0) record.droppedFields = dropped;
  return record;
}

/** A logger that writes one JSON object per line to the given sink. */
export function createLogger(sink: (line: string) => void, clock: Clock = systemClock): Logger {
  return {
    log(level, event, fields) {
      try {
        sink(JSON.stringify(sanitiseLogRecord(level, event, fields, clock.now())));
      } catch {
        // Logging must never break delivery.
      }
    },
  };
}

export const silentLogger: Logger = { log: () => undefined };
