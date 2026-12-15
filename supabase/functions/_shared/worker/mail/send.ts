// Sending mail and telling, honestly, what happened to it.
import { isPlainEmail } from '../config.ts';
import { safeErrorCode } from '../errors.ts';
import { MailError, type MailFailure, type MailMessage, type Mailer } from '../types.ts';

// ---------------------------------------------------------------------------
// A Mailer over an SMTP transport (nodemailer's `sendMail`, typed structurally so the core
// imports no package)
// ---------------------------------------------------------------------------
export interface SmtpTransport {
  sendMail(message: {
    from: string;
    to: string;
    subject: string;
    text: string;
    html: string;
    messageId: string;
    inReplyTo?: string;
    references?: string;
    headers?: Record<string, string>;
    disableFileAccess: boolean;
    disableUrlAccess: boolean;
  }): Promise<{ messageId?: unknown; accepted?: unknown; rejected?: unknown }>;
}

/** Steps of the SMTP conversation before any message content is handed over. */
const BEFORE_DATA = new Set(['CONN', 'EHLO', 'HELO', 'LHLO', 'STARTTLS', 'AUTH', 'AUTH PLAIN', 'AUTH LOGIN', 'MAIL FROM', 'RCPT TO']);
const NO_CONNECTION = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EDNS', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

/** Reduces a transport error to what it means for the message. Never keeps provider text. */
export function classifySmtpError(error: unknown): MailError {
  if (error instanceof MailError) return error;
  const e = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown;
    command?: unknown;
    responseCode?: unknown;
  };
  const code = typeof e.code === 'string' ? e.code : '';
  const command = typeof e.command === 'string' ? e.command.toUpperCase() : '';
  const status = typeof e.responseCode === 'number' && Number.isInteger(e.responseCode) ? e.responseCode : 0;

  // The server would not let us sign in: nothing was handed over, and the message is not at fault.
  if (code === 'EAUTH' || command.startsWith('AUTH')) return new MailError('not_sent', 'smtp_auth');
  if (status >= 400 && status < 500) return new MailError('temporary', `smtp_${status}`);
  if (status >= 500 && status < 600) return new MailError('rejected', `smtp_${status}`);
  if (code === 'EENVELOPE') return new MailError('rejected', 'smtp_envelope');
  if (NO_CONNECTION.has(code)) return new MailError('not_sent', 'smtp_unreachable');
  if (command !== '' && BEFORE_DATA.has(command)) return new MailError('not_sent', 'smtp_connection');
  // The conversation broke at or after the hand-over, or we cannot tell where.
  return new MailError('uncertain', code === 'ETIMEDOUT' ? 'smtp_timeout' : 'smtp_interrupted');
}

function hasEntries(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

/** Wraps an SMTP transport as the worker's `Mailer`. */
export function createTransportMailer(transport: SmtpTransport): Mailer {
  return {
    async send(message: MailMessage): Promise<{ messageId: string }> {
      let info: { messageId?: unknown; accepted?: unknown; rejected?: unknown };
      try {
        info = await transport.sendMail({
          from: message.from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          html: message.html,
          messageId: message.messageId,
          ...(message.inReplyTo === undefined ? {} : { inReplyTo: message.inReplyTo, references: message.inReplyTo }),
          headers: { 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'All' },
          // Message content is text the worker built. It never reads a file or fetches a URL.
          disableFileAccess: true,
          disableUrlAccess: true,
        });
      } catch (error) {
        throw classifySmtpError(error);
      }
      if (hasEntries(info.rejected) && !hasEntries(info.accepted)) throw new MailError('rejected', 'smtp_rejected');
      return { messageId: typeof info.messageId === 'string' ? info.messageId : message.messageId };
    },
  };
}

// ---------------------------------------------------------------------------
// One message, one result
// ---------------------------------------------------------------------------
export type MailSendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure: MailFailure; readonly errorCode: string };

const MESSAGE_ID = /^<[A-Za-z0-9.-]{1,180}@[A-Za-z0-9.-]{1,120}>$/;

export async function sendOne(mailer: Mailer, message: MailMessage): Promise<MailSendResult> {
  // Header values are single lines and the address is one plain mailbox. Checked here as
  // well as where they are built, so no caller can add a header or a recipient.
  const idsOk = MESSAGE_ID.test(message.messageId) && (message.inReplyTo === undefined || MESSAGE_ID.test(message.inReplyTo));
  if (!isPlainEmail(message.to) || !isPlainEmail(message.from) || /[\r\n]/.test(message.subject) || !idsOk) {
    return { ok: false, failure: 'rejected', errorCode: 'address_invalid' };
  }
  try {
    await mailer.send(message);
    return { ok: true };
  } catch (error) {
    if (error instanceof MailError) return { ok: false, failure: error.failure, errorCode: error.code };
    // An error of unknown kind proves nothing about whether the message left.
    return { ok: false, failure: 'uncertain', errorCode: safeErrorCode(error) };
  }
}

/** A message id that is the same every time the same event is sent to the same mailbox. */
export function stableMessageId(parts: readonly string[], from: string): string {
  const domain = from.slice(from.lastIndexOf('@') + 1).toLowerCase();
  const local = parts.map((p) => p.replace(/[^A-Za-z0-9-]/g, '')).filter((p) => p !== '').join('.');
  return `<portal.${local}@${domain}>`;
}

// ---------------------------------------------------------------------------
// Several recipients, one outcome
// ---------------------------------------------------------------------------
export interface FanOutResult {
  readonly sent: number;
  readonly rejected: number;
  /** What the job as a whole should report. */
  readonly outcome: 'delivered' | 'retry' | 'unknown' | 'failed';
  readonly errorCode: string | null;
}

/**
 * Sends each message in turn and folds the results into one outcome:
 *   every message accepted                         delivered
 *   some accepted, the rest refused for good       delivered (the refusals are counted)
 *   any temporary or connection failure            retry
 *   any broken conversation                        unknown (the database sends again)
 *   every message refused for good                 failed
 */
export async function sendAll(mailer: Mailer, messages: readonly MailMessage[], signal: AbortSignal): Promise<FanOutResult> {
  let sent = 0;
  let rejected = 0;
  let retryCode: string | null = null;
  let unknownCode: string | null = null;
  let rejectCode: string | null = null;
  for (const message of messages) {
    if (signal.aborted) {
      // Out of time part-way through. Once any message has left, the job as a whole can no
      // longer be called "nothing was sent".
      if (sent > 0) unknownCode ??= 'timeout';
      else retryCode ??= 'timeout';
      break;
    }
    const result = await sendOne(mailer, message);
    if (result.ok) {
      sent += 1;
    } else if (result.failure === 'rejected') {
      rejected += 1;
      rejectCode ??= result.errorCode;
    } else if (result.failure === 'uncertain') {
      unknownCode ??= result.errorCode;
    } else {
      retryCode ??= result.errorCode;
    }
  }
  if (unknownCode !== null) return { sent, rejected, outcome: 'unknown', errorCode: unknownCode };
  if (retryCode !== null) return { sent, rejected, outcome: 'retry', errorCode: retryCode };
  if (sent === 0) return { sent, rejected, outcome: 'failed', errorCode: rejectCode ?? 'no_recipients' };
  return { sent, rejected, outcome: 'delivered', errorCode: null };
}
