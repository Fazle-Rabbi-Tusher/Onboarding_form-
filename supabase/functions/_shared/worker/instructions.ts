// Parsers for the instruction `worker_api.begin` returns.
//
// The database decides what may be sent, to whom and through which adapter. The worker
// reads exactly the fields it needs, checks each one, and refuses the job with the code
// `instruction_invalid` when something does not fit. It never fills a gap with a guess.
import { isPlainEmail } from './config.ts';
import { oneLine } from './text.ts';
import { isRecord } from './worker-api.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const REFERENCE = /^[A-Z]{2,6}-[0-9]{4,9}$/;
const CODE = /^[a-z_]{2,40}$/;
const LOCAL_TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?$/;
const UTC_OFFSET = /^[+-][0-9]{2}:[0-9]{2}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const SECRET_REF = /^[A-Z][A-Z0-9_]{2,60}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
export const QUARANTINE_KEY = /^_quarantine\/[0-9a-f-]{36}$/;
export const FINAL_KEY = /^[0-9a-f-]{36}\/requests\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;
export const EXTERNAL_REF = /^[A-Za-z0-9_.:#-]{1,80}$/;

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

const BAD = { ok: false } as const;

function good<T>(value: T): Parsed<T> {
  return { ok: true, value };
}

function str(value: unknown, pattern: RegExp): string | null {
  return typeof value === 'string' && pattern.test(value) ? value : null;
}

function uuid(value: unknown): string | null {
  const v = str(value, UUID);
  return v === null ? null : v.toLowerCase();
}

/** Free text from the database (a name): control characters removed, length bounded. */
function label(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = oneLine(value, max);
  return cleaned === '' ? null : cleaned;
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

// ---------------------------------------------------------------------------
// The facts about a request that a message or ticket may carry
// ---------------------------------------------------------------------------
export interface RequestFacts {
  readonly requestId: string;
  readonly reference: string;
  /** onboard, offboard, change or purchase. */
  readonly category: string;
  readonly urgent: boolean;
  readonly state: string;
  readonly revision: number;
  /** Wall-clock time in the company's zone, 'YYYY-MM-DDTHH:MM'. */
  readonly effectiveLocal: string;
  readonly timeZone: string;
  readonly utcOffset: string;
  readonly companyName: string;
}

function requestFacts(value: unknown): RequestFacts | null {
  if (!isRecord(value)) return null;
  const requestId = uuid(value.requestId);
  const reference = str(value.reference, REFERENCE);
  const category = str(value.category, CODE);
  const state = str(value.state, CODE);
  const revision = positiveInt(value.revision);
  const effectiveLocal = str(value.effectiveLocal, LOCAL_TIME);
  const timeZone = str(value.timeZone, TIME_ZONE);
  const utcOffset = str(value.utcOffset, UTC_OFFSET);
  const companyName = label(value.companyName, 120);
  if (
    requestId === null || reference === null || category === null || state === null || revision === null ||
    effectiveLocal === null || timeZone === null || utcOffset === null || companyName === null ||
    typeof value.urgent !== 'boolean'
  ) {
    return null;
  }
  return { requestId, reference, category, urgent: value.urgent, state, revision, effectiveLocal, timeZone, utcOffset, companyName };
}

// ---------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------
export interface TicketFacts extends RequestFacts {
  /** The request is still waiting for approval: the ticket must say "do not action". */
  readonly pending: boolean;
  readonly cancelRequested: boolean;
  /** Why this event was queued, e.g. approved or cancel_requested. */
  readonly action: string | null;
  /** The helpdesk's own reference once known. */
  readonly externalRef: string | null;
}

export interface TicketInstruction {
  readonly kind: 'ticket.create' | 'ticket.update';
  readonly adapter: string;
  readonly destination: unknown;
  readonly secretRef: string | null;
  readonly ticket: TicketFacts;
}

export function parseTicketInstruction(instruction: Readonly<Record<string, unknown>>): Parsed<TicketInstruction> {
  const kind = instruction.kind;
  if (kind !== 'ticket.create' && kind !== 'ticket.update') return BAD;
  const adapter = typeof instruction.adapter === 'string' ? instruction.adapter : null;
  const facts = requestFacts(instruction.ticket);
  const ticket = instruction.ticket;
  if (adapter === null || facts === null || !isRecord(ticket)) return BAD;
  if (typeof ticket.pending !== 'boolean' || typeof ticket.cancelRequested !== 'boolean') return BAD;
  let secretRef: string | null = null;
  if (instruction.secretRef !== null && instruction.secretRef !== undefined) {
    secretRef = str(instruction.secretRef, SECRET_REF);
    if (secretRef === null) return BAD;
  }
  let action: string | null = null;
  if (ticket.action !== null && ticket.action !== undefined) {
    action = str(ticket.action, CODE);
    if (action === null) return BAD;
  }
  let externalRef: string | null = null;
  if (ticket.externalRef !== null && ticket.externalRef !== undefined) {
    externalRef = str(ticket.externalRef, EXTERNAL_REF);
    if (externalRef === null) return BAD;
  }
  return good({
    kind,
    adapter,
    destination: instruction.destination,
    secretRef,
    ticket: { ...facts, pending: ticket.pending, cancelRequested: ticket.cancelRequested, action, externalRef },
  });
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
export interface Recipient {
  readonly email: string;
  /** Display name for the greeting only. It is never placed in a header. */
  readonly name: string | null;
}

function recipients(value: unknown): Recipient[] | null {
  if (!Array.isArray(value) || value.length > 60) return null;
  const out: Recipient[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isRecord(item) || typeof item.email !== 'string') return null;
    const email = item.email.trim().toLowerCase();
    // One plain address or nothing: a value that could add a header or a second
    // recipient is dropped here and counted by the sender as rejected.
    if (!isPlainEmail(email) || seen.has(email)) continue;
    seen.add(email);
    out.push({ email, name: label(item.name, 80) });
  }
  return out;
}

export type MessageTemplate =
  | 'approval_needed'
  | 'request_approved'
  | 'request_rejected'
  | 'request_cancelled'
  | 'request_completed'
  | 'work_ready'
  | 'cancel_review_needed'
  | 'identity_review_pending'
  | 'urgent_request'
  | 'urgent_escalation'
  | 'invitation'
  | 'recovery_opened'
  | 'recovery_completed'
  | 'access_revoked'
  | 'factor_approved'
  | 'reconcile_reminder';

const REQUEST_TEMPLATES: readonly MessageTemplate[] = [
  'approval_needed',
  'request_approved',
  'request_rejected',
  'request_cancelled',
  'request_completed',
  'work_ready',
  'cancel_review_needed',
  'urgent_request',
  'urgent_escalation',
];

const COMPANY_TEMPLATES: readonly MessageTemplate[] = [
  'identity_review_pending',
  'recovery_opened',
  'recovery_completed',
  'access_revoked',
  'factor_approved',
];

/** Templates each outbox kind may use. A template from another kind is refused. */
const TEMPLATES_BY_KIND: Readonly<Record<string, readonly MessageTemplate[]>> = {
  'notify.email': [
    'approval_needed',
    'request_approved',
    'request_rejected',
    'request_cancelled',
    'request_completed',
    'work_ready',
    'cancel_review_needed',
    'identity_review_pending',
  ],
  'alert.urgent': ['urgent_request'],
  'alert.escalate': ['urgent_escalation'],
  'invitation.send': ['invitation'],
  'notify.security': ['recovery_opened', 'recovery_completed', 'access_revoked', 'factor_approved'],
  'reminder.reconcile': ['reconcile_reminder'],
};

export type MessageContent =
  | { readonly template: MessageTemplate; readonly type: 'request'; readonly request: RequestFacts }
  | { readonly template: MessageTemplate; readonly type: 'company'; readonly companyName: string }
  | { readonly template: 'invitation'; readonly type: 'invitation'; readonly companyName: string; readonly expiresAt: string }
  | { readonly template: 'reconcile_reminder'; readonly type: 'reminder'; readonly companyName: string; readonly count: number };

export interface MessageInstruction {
  readonly kind: string;
  readonly recipients: readonly Recipient[];
  /** The IC Technology on-call address (worker configuration) is added to the recipients. */
  readonly includeOnCall: boolean;
  readonly content: MessageContent;
}

export type ParsedMessage =
  | { readonly ok: true; readonly value: MessageInstruction }
  | { readonly ok: false; readonly errorCode: 'instruction_invalid' | 'unknown_template' };

export function parseMessageInstruction(instruction: Readonly<Record<string, unknown>>): ParsedMessage {
  const invalid = { ok: false, errorCode: 'instruction_invalid' } as const;
  const kind = typeof instruction.kind === 'string' ? instruction.kind : null;
  if (kind === null) return invalid;
  const allowed = Object.hasOwn(TEMPLATES_BY_KIND, kind) ? TEMPLATES_BY_KIND[kind] : undefined;
  if (allowed === undefined) return invalid;
  const template = allowed.find((t) => t === instruction.template);
  if (template === undefined) return { ok: false, errorCode: 'unknown_template' };
  const to = recipients(instruction.recipients);
  const message = instruction.message;
  if (to === null || !isRecord(message)) return invalid;
  const includeOnCall = instruction.includeOnCall === true;

  let content: MessageContent;
  if (REQUEST_TEMPLATES.includes(template)) {
    const request = requestFacts(message);
    if (request === null) return invalid;
    content = { template, type: 'request', request };
  } else if (COMPANY_TEMPLATES.includes(template)) {
    const companyName = label(message.companyName, 120);
    if (companyName === null) return invalid;
    content = { template, type: 'company', companyName };
  } else if (template === 'invitation') {
    const companyName = label(message.companyName, 120);
    const expiresAt = typeof message.expiresAt === 'string' && !Number.isNaN(Date.parse(message.expiresAt)) ? message.expiresAt : null;
    if (companyName === null || expiresAt === null) return invalid;
    content = { template, type: 'invitation', companyName, expiresAt };
  } else if (template === 'reconcile_reminder') {
    const companyName = label(message.companyName, 120);
    const count = positiveInt(message.count);
    if (companyName === null || count === null) return invalid;
    content = { template, type: 'reminder', companyName, count };
  } else {
    return { ok: false, errorCode: 'unknown_template' };
  }
  return { ok: true, value: { kind, recipients: to, includeOnCall, content } };
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------
export type AttachmentMime = 'application/pdf' | 'image/png' | 'image/jpeg';

export interface FileScanInstruction {
  readonly fileId: string;
  readonly companyId: string;
  readonly quarantineKey: string;
  readonly finalKey: string;
  readonly mime: AttachmentMime;
  readonly sizeBytes: number;
  readonly uploadSha256: string;
}

export const MAX_ATTACHMENT_BYTES = 3_145_728;

export function parseFileScanInstruction(instruction: Readonly<Record<string, unknown>>): Parsed<FileScanInstruction> {
  const fileId = uuid(instruction.fileId);
  const companyId = uuid(instruction.companyId);
  const quarantineKey = str(instruction.quarantineKey, QUARANTINE_KEY);
  const finalKey = str(instruction.finalKey, FINAL_KEY);
  const mime = instruction.mime;
  const sizeBytes = positiveInt(instruction.sizeBytes);
  const uploadSha256 = str(instruction.uploadSha256, SHA256_HEX);
  if (fileId === null || companyId === null || quarantineKey === null || finalKey === null || sizeBytes === null || uploadSha256 === null) {
    return BAD;
  }
  if (mime !== 'application/pdf' && mime !== 'image/png' && mime !== 'image/jpeg') return BAD;
  if (sizeBytes > MAX_ATTACHMENT_BYTES) return BAD;
  // The released object may only ever live under its own company and under its own id.
  if (!finalKey.startsWith(`${companyId}/requests/`) || !finalKey.endsWith(`/${fileId}`)) return BAD;
  return good({ fileId, companyId, quarantineKey, finalKey, mime, sizeBytes, uploadSha256 });
}

// ---------------------------------------------------------------------------
// Licence counts
// ---------------------------------------------------------------------------
export interface StockSyncInstruction {
  readonly source: 'graph';
  /** The Microsoft Entra tenant id recorded for the company. */
  readonly tenantRef: string;
  readonly secretRef: string;
  readonly sequence: number;
  readonly skuIds: readonly string[];
}

export function parseStockSyncInstruction(instruction: Readonly<Record<string, unknown>>): Parsed<StockSyncInstruction> {
  if (instruction.source !== 'graph') return BAD;
  const tenantRef = uuid(instruction.tenantRef);
  const secretRef = str(instruction.secretRef, SECRET_REF);
  const sequence = positiveInt(instruction.sequence);
  if (tenantRef === null || secretRef === null || sequence === null) return BAD;
  if (!Array.isArray(instruction.skuIds) || instruction.skuIds.length > 500) return BAD;
  const skuIds: string[] = [];
  for (const item of instruction.skuIds) {
    const id = uuid(item);
    if (id === null) return BAD;
    skuIds.push(id);
  }
  return good({ source: 'graph', tenantRef, secretRef, sequence, skuIds });
}
