// Email-to-ticket. The request is announced to the helpdesk's mailbox with the portal
// reference at the start of the subject; later updates carry the same reference so the
// helpdesk can file them against the same ticket.
//
// A mailbox cannot answer questions. This adapter therefore never claims that a ticket
// exists: a message the mail server accepted is reported as "accepted, unconfirmed", there
// is no look-up, and a person records the helpdesk's ticket number in the portal.
import { isPlainEmail } from '../config.ts';
import { kindLabel, stateLabel } from '../format.ts';
import { type TicketFacts } from '../instructions.ts';
import { sendOne, stableMessageId } from '../mail/send.ts';
import { escapeHtml } from '../text.ts';
import { type MailMessage, type Mailer } from '../types.ts';
import {
  summaryPrefix,
  ticketBody,
  ticketSummary,
  updateNote,
  type AdapterCall,
  type CreateResult,
  type HelpdeskAdapter,
  type HelpdeskCapabilities,
  type LookupResult,
  type UpdateResult,
} from './adapter.ts';

function textAsHtml(text: string): string {
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5">${text
    .split('\n')
    .map((line) => escapeHtml(line))
    .join('<br>')}</div>`;
}

export function createEmailAdapter(options: {
  readonly mailer: Mailer;
  readonly from: string;
  /** The helpdesk mailbox from the company's approved mapping. */
  readonly to: string;
  readonly publicUrl: string;
}): HelpdeskAdapter {
  const { mailer, from, to, publicUrl } = options;
  const capabilities: HelpdeskCapabilities = { confirmsCreate: false, lookup: false, confirmsUpdate: false };

  /** The first message about a request. Updates refer back to it. */
  function threadId(ticket: TicketFacts): string {
    return stableMessageId(['ticket', ticket.requestId], from);
  }

  async function deliver(message: MailMessage, call: AdapterCall): Promise<CreateResult> {
    if (!isPlainEmail(to)) return { outcome: 'not_sent', errorCode: 'destination_invalid', permanent: true };
    call.markSendStarted();
    const sent = await sendOne(mailer, message);
    if (sent.ok) return { outcome: 'accepted_unconfirmed' };
    if (sent.failure === 'uncertain') return { outcome: 'unknown', errorCode: sent.errorCode };
    return { outcome: 'not_sent', errorCode: sent.errorCode, permanent: sent.failure === 'rejected' };
  }

  function create(ticket: TicketFacts, call: AdapterCall): Promise<CreateResult> {
    const text = ticketBody(ticket, publicUrl);
    return deliver({ from, to, subject: ticketSummary(ticket), text, html: textAsHtml(text), messageId: threadId(ticket) }, call);
  }

  function lookupByReference(): Promise<LookupResult> {
    return Promise.resolve({ outcome: 'unavailable', errorCode: 'lookup_unsupported' });
  }

  async function update(ticket: TicketFacts, call: AdapterCall): Promise<UpdateResult> {
    const text = updateNote(ticket, publicUrl);
    const subject = `${summaryPrefix(ticket.reference)}${kindLabel(ticket.category)} request - update: ${stateLabel(ticket.state)}`.slice(0, 150);
    const result = await deliver(
      {
        from,
        to,
        subject,
        text,
        html: textAsHtml(text),
        messageId: stableMessageId(['ticket', ticket.requestId, 'update', call.eventId], from),
        inReplyTo: threadId(ticket),
      },
      call,
    );
    // `created` cannot happen: this adapter never confirms anything.
    return result.outcome === 'created' ? { outcome: 'accepted_unconfirmed' } : result;
  }

  return { name: 'email', capabilities: () => capabilities, create, lookupByReference, update };
}
