// One interface for every helpdesk. Which adapter handles a ticket is decided by the
// company's approved mapping (the instruction from `worker_api.begin`) and by nothing else:
// when that adapter cannot be used the job reports why, and no other adapter is tried.
import { formatEffective, kindLabel, requestUrl, stateLabel } from '../format.ts';
import { type TicketFacts } from '../instructions.ts';
import { type HelpdeskAdapterName } from '../types.ts';

/** What an adapter can honestly do. The worker never assumes more than this. */
export interface HelpdeskCapabilities {
  /** Creation returns the helpdesk's own ticket reference. */
  readonly confirmsCreate: boolean;
  /** A ticket can be found again by the portal reference. */
  readonly lookup: boolean;
  /** An update is confirmed as applied. */
  readonly confirmsUpdate: boolean;
}

export interface AdapterCall {
  readonly signal: AbortSignal;
  /**
   * Must be called immediately before the first request that could create or change
   * something. A failure before this point is a definite "nothing was sent".
   */
  markSendStarted(): void;
  readonly eventId: string;
  readonly attempt: number;
}

export type CreateResult =
  /** The helpdesk created the ticket and gave its reference. */
  | { readonly outcome: 'created'; readonly externalRef: string }
  /** Handed over, but the helpdesk cannot say whether a ticket now exists. */
  | { readonly outcome: 'accepted_unconfirmed' }
  /** Certainly nothing was created. `permanent` means trying again cannot help. */
  | { readonly outcome: 'not_sent'; readonly errorCode: string; readonly permanent: boolean }
  /** A ticket may exist. It must be looked for before anything is sent again. */
  | { readonly outcome: 'unknown'; readonly errorCode: string };

export type LookupResult =
  | { readonly outcome: 'found'; readonly externalRef: string }
  /** The helpdesk reliably has no ticket with this reference. */
  | { readonly outcome: 'not_found' }
  /** More than one ticket carries the reference. A person decides. */
  | { readonly outcome: 'ambiguous'; readonly count: number }
  /** No reliable answer: unsupported, refused or failed. */
  | { readonly outcome: 'unavailable'; readonly errorCode: string };

export type UpdateResult =
  | { readonly outcome: 'updated' }
  | { readonly outcome: 'accepted_unconfirmed' }
  | { readonly outcome: 'not_sent'; readonly errorCode: string; readonly permanent: boolean }
  | { readonly outcome: 'unknown'; readonly errorCode: string };

export interface HelpdeskAdapter {
  readonly name: HelpdeskAdapterName;
  capabilities(): HelpdeskCapabilities;
  create(ticket: TicketFacts, call: AdapterCall): Promise<CreateResult>;
  lookupByReference(reference: string, signal: AbortSignal): Promise<LookupResult>;
  update(ticket: TicketFacts, call: AdapterCall): Promise<UpdateResult>;
}

// ---------------------------------------------------------------------------
// Ticket wording
// ---------------------------------------------------------------------------
/**
 * The stable start of every ticket title. Look-ups match on it, so it never changes:
 * "<REFERENCE> - ". No brackets or wildcard characters are used.
 */
export function summaryPrefix(reference: string): string {
  return `${reference} - `;
}

/** Title: reference, kind and the markers a technician must see first. At most 100 characters. */
export function ticketSummary(ticket: TicketFacts): string {
  let summary = `${summaryPrefix(ticket.reference)}${kindLabel(ticket.category)} request`;
  if (ticket.urgent) summary += ' - URGENT';
  if (ticket.pending) summary += ' - PENDING APPROVAL - DO NOT ACTION';
  if (ticket.cancelRequested) summary += ' - CANCELLATION REQUESTED';
  return summary.slice(0, 100);
}

/**
 * The whole ticket body. It identifies the request and links back to the portal. It holds
 * no form answers and no details of the person the request is about: those stay in the
 * portal, behind sign-in.
 */
export function ticketBody(ticket: TicketFacts, publicUrl: string): string {
  const lines = [
    `Portal reference: ${ticket.reference}`,
    `Request type: ${kindLabel(ticket.category)}`,
    `Urgency: ${ticket.urgent ? 'Urgent' : 'Standard'}`,
    `Status: ${stateLabel(ticket.state)}`,
    `Effective: ${formatEffective(ticket.effectiveLocal, ticket.timeZone, ticket.utcOffset)}`,
    `Company: ${ticket.companyName}`,
    `Open in the portal: ${requestUrl(publicUrl, ticket.requestId)}`,
    '',
  ];
  if (ticket.pending) lines.push('This request has not been approved yet. Do not action it until the portal shows it as approved.');
  if (ticket.cancelRequested) lines.push('A cancellation has been requested. Check the portal before doing any further work.');
  lines.push('The details of this request are held in the IC Technology client portal. Sign in to view them.');
  return lines.join('\n');
}

/** A short status line for an update on an existing ticket. */
export function updateNote(ticket: TicketFacts, publicUrl: string): string {
  const lines = [
    `Portal update for ${ticket.reference}: ${stateLabel(ticket.state)}${ticket.urgent ? ' (urgent)' : ''}.`,
    `Effective: ${formatEffective(ticket.effectiveLocal, ticket.timeZone, ticket.utcOffset)}`,
  ];
  if (ticket.pending) lines.push('Still waiting for approval. Do not action yet.');
  if (ticket.cancelRequested) lines.push('A cancellation has been requested. Check the portal before doing any further work.');
  lines.push(`Open in the portal: ${requestUrl(publicUrl, ticket.requestId)}`);
  return lines.join('\n');
}
