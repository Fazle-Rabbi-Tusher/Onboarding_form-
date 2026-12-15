// Display helpers. Dates are always DD/MM/YYYY; times are shown in the company's time zone
// with the zone named, never in the viewer's own zone without saying so.
import { ApiError } from './api.ts';

const FALLBACK_ZONE = 'Australia/Sydney';

function zoneOrFallback(timeZone?: string | null): string {
  if (!timeZone) return FALLBACK_ZONE;
  try {
    new Intl.DateTimeFormat('en-AU', { timeZone });
    return timeZone;
  } catch {
    return FALLBACK_ZONE;
  }
}

export function formatDate(value: string | null | undefined, timeZone?: string | null): string {
  if (!value) return '—';
  // A plain calendar date carries no zone and must not shift.
  const plain = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (plain) return `${plain[3]}/${plain[2]}/${plain[1]}`;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-AU', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: zoneOrFallback(timeZone) }).format(date);
}

export function formatDateTime(value: string | null | undefined, timeZone?: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const parts = new Intl.DateTimeFormat('en-AU', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    timeZone: zoneOrFallback(timeZone), timeZoneName: 'short',
  }).formatToParts(date);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('day')}/${get('month')}/${get('year')} ${get('hour')}:${get('minute')} ${get('timeZoneName')}`;
}

/** "2027-03-01T09:00" as written by the requester, with the zone it was written in. */
export function formatLocal(value: string | null | undefined, timeZone?: string | null, offset?: string | null): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value ?? '');
  if (!match) return '—';
  const zone = timeZone ? ` ${timeZone.replace(/^.*\//, '').replace(/_/g, ' ')} time` : '';
  return `${match[3]}/${match[2]}/${match[1]} ${match[4]}:${match[5]}${zone}${offset ? ` (UTC${offset})` : ''}`;
}

export function formatNumber(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : new Intl.NumberFormat('en-AU').format(value);
}

export function sentence(value: string | null | undefined): string {
  if (!value) return '—';
  const text = value.replace(/[_.]/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export const KIND_LABEL: Record<string, string> = {
  onboard: 'New starter', offboard: 'Leaver', change: 'Access change', purchase: 'Licence purchase',
};

/** One line on what each request type is for. */
export const KIND_HELP: Record<string, string> = {
  onboard: 'Account, software and equipment for someone joining.',
  offboard: 'Record a leaver and the access to remove.',
  change: 'Add or remove software and access for a current employee.',
  purchase: 'Ask for more licences when none are free.',
};

export const STATE_LABEL: Record<string, string> = {
  draft: 'Draft', submitted: 'Awaiting approval', approved: 'Approved', rejected: 'Rejected',
  in_progress: 'In progress', completed: 'Completed', cancelled: 'Cancelled', cancellation_review: 'Cancellation review',
};

export const TICKET_LABEL: Record<string, string> = {
  none: 'No ticket yet', queued: 'Ticket queued', sending: 'Sending to helpdesk', sent_unconfirmed: 'Sent, not yet confirmed',
  linked: 'Ticket linked', needs_review: 'Ticket needs review', failed: 'Ticket failed', superseded: 'Superseded',
};

export const ROLE_LABEL: Record<string, string> = {
  requester: 'Requester', approver: 'Approver', technician: 'IC technician', company_admin: 'Company administrator', auditor: 'Auditor',
};

const DETAIL_TEXT: Record<string, string> = {
  invitation_open: 'There is already an open invitation for this address.',
  state_changed: 'This has already been handled. Reload to see the current state.',
  independent_review_required: 'A different person must review this. You cannot review your own change.',
  self_approval: 'You cannot approve a request you raised.',
  before_effective_time: 'This step cannot be confirmed before the effective time.',
  attachments_disabled: 'Attachments are switched off for this company until file scanning is set up.',
  open_tasks: 'Every task needs a verified outcome before the request can be completed.',
  last_admin: 'This is the last company administrator. Add another before removing this one.',
  insufficient_stock: 'There are not enough free seats. Raise a licence purchase request.',
  duplicate_assignment: 'This person already holds a seat for that product.',
  file_limit: 'A request can carry five files at most.',
  duplicate_import: 'This exact file has already been imported.',
  enrolment_not_available: 'An authenticator is already set up for this account.',
  email_domain: 'The address must be on one of this company’s verified domains.',
  setup_incomplete: 'Finish the setup checklist before activating this company.',
};

/** A sentence a person can act on. Never shows internal detail beyond a short reference. */
export function describeError(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Something went wrong. Nothing was saved.';
  if (error.detail && DETAIL_TEXT[error.detail]) return DETAIL_TEXT[error.detail] as string;
  const reference = error.correlationId ? ` Reference ${error.correlationId.slice(0, 8)}.` : '';
  switch (error.code) {
    case 'network': return 'The portal could not be reached. Check your connection and try again. Nothing was saved.';
    case 'invalid_code': return 'That code is not right or has expired. Check it and try again.';
    case 'unauthenticated': return 'You are signed out. Sign in again to continue.';
    case 'step_up_required': return 'This needs a fresh authenticator code.';
    case 'forbidden': return 'You do not have permission to do that.';
    case 'not_found': return 'That was not found, or you do not have access to it.';
    case 'stale': return 'Someone else changed this while you were working. Reload to see the latest, then try again.';
    case 'stale_context': case 'no_context': return 'This tab is out of date. Reload it to continue.';
    case 'context_unavailable': return 'This company is not available right now.';
    case 'form_version_changed': return 'This form was updated after you opened it. Reload the page to use the current version. Answers to questions that still exist are kept in your draft.';
    case 'idempotency_key_required': return 'That could not be sent safely. Reload the page and try again.';
    case 'setup_dependency': return 'This is not available until setup is finished.';
    case 'conflict': return `That cannot be done in the current state.${error.detail ? ` (${sentence(error.detail)})` : ''}`;
    case 'validation': return 'Some answers need attention. Check the highlighted fields.';
    case 'throttled': return `Too many attempts. Wait ${error.retryAfter ? `${Math.ceil(error.retryAfter / 60)} minute(s)` : 'a few minutes'} and try again.`;
    case 'too_large': return 'That is too large to send.';
    case 'unavailable': return `The portal is temporarily unavailable. Nothing was saved.${reference}`;
    default: return `Something went wrong. Nothing was saved.${reference}`;
  }
}

const FIELD_TEXT: Record<string, string> = {
  required: 'This is required.', too_long: 'This is too long.', characters: 'This contains characters that are not allowed.',
  email: 'Enter a valid email address.', phone: 'Enter a valid phone number.', date: 'Enter a valid date.',
  option: 'Choose one of the listed options.', duplicate: 'The same item is listed twice.', number: 'Enter a whole number.',
  range: 'This is outside the allowed range.', product: 'This product is not available to request.',
  quantity: 'Check the quantity.', employee: 'Enter the person’s work email or employee reference.',
  type: 'This answer is not in the expected form.', unknown_field: 'The form has changed. Reload and try again.',
  invalid: 'This is not valid.', label: 'Describe the resource.', action: 'Choose add or remove.',
  incompatible_actions: 'The same resource is listed more than once.', past: 'This time has already passed.',
  ambiguous: 'This local time happens twice on that day. Choose which one you mean.',
  nonexistent: 'This local time does not exist on that day because the clocks change. Choose another time.',
  time_ambiguous: 'This local time happens twice on that day because the clocks go back. Choose which one you mean.',
  time_nonexistent: 'This local time does not exist on that day because the clocks go forward. Choose another time.',
  time_invalid: 'Enter a valid date and time.', time_range: 'The date must be within the last 31 days or the next two years.',
  time_offset_mismatch: 'Choose which of the two times you mean.', immediate_not_allowed: 'Only a leaver request can be marked immediate.',
  forwarding_external_blocked: 'Forwarding outside your company is blocked by policy.', forwarding_destination_required: 'Enter the forwarding address.',
  forwarding_end_required: 'Forwarding needs an end date.', forwarding_end_range: 'The forwarding end date must be within the next 12 months.',
  retention_conflict: 'A mailbox under a retention hold cannot be deleted.', no_changes: 'Add at least one change to request.',
  kind: 'This request type is not available.', too_large: 'This is too large to save.',
  forwarding_approval: 'Forwarding outside the company needs an approver with forwarding authority.',
};

export function describeField(code: string): string {
  return FIELD_TEXT[code] ?? `${sentence(code)}.`;
}
