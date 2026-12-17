// Display helpers. Dates are always DD/MM/YYYY; times are shown in Sydney time, named.
import { ApiError } from './api.ts';

const ZONE = 'Australia/Sydney';

/** ICTechnology's own logo (the white version from ictechnology.com.au, made for dark backgrounds). */
export const ICT_LOGO = '/brand/ictechnology-logo-white.webp';

/** Where a company's logo is served; the version makes a new logo show at once. */
export function logoUrl(companyId: string, version: string): string {
  return `/api/companies/${companyId}/logo?v=${encodeURIComponent(version)}`;
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const parts = new Intl.DateTimeFormat('en-AU', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: ZONE, timeZoneName: 'short',
  }).formatToParts(date);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('day')}/${get('month')}/${get('year')} ${get('hour')}:${get('minute')} ${get('timeZoneName')}`;
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-AU', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: ZONE }).format(date);
}

export const EMAIL_STATUS: Record<string, { label: string; tone: 'success' | 'warning' | 'danger' }> = {
  sent: { label: 'Sent to helpdesk', tone: 'success' },
  pending: { label: 'Sending', tone: 'warning' },
  failed: { label: 'Not sent yet', tone: 'danger' },
};

/** A sentence a person can act on. Never shows internal detail beyond a short reference. */
export function describeError(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Something went wrong. Nothing was saved.';
  const reference = error.correlationId ? ` Reference ${error.correlationId.slice(0, 8)}.` : '';
  switch (error.code) {
    case 'network': return 'The portal could not be reached. Check your connection and try again.';
    case 'domain_not_allowed': return 'Your email domain is not set up for this portal. Use your work email address, or contact ICTechnology.';
    case 'invalid_code': return 'That code is not right. Check the latest email and try again.';
    case 'code_expired': return 'That code has expired or was already used. Ask for a new one.';
    case 'too_many_attempts': return 'Too many wrong codes. Ask for a new one.';
    case 'email_failed': return 'The sign-in email could not be sent just now. Try again in a minute.';
    case 'rate_limited': return 'Too many codes were asked for. Wait 15 minutes and try again.';
    case 'unauthenticated': return 'You are signed out. Sign in again to continue.';
    case 'forbidden': case 'csrf': return 'You do not have permission to do that. Reload the page and try again.';
    case 'not_found': return 'That was not found, or you do not have access to it.';
    case 'already_exists': return 'That already exists.';
    case 'has_requests': return 'This company has requests, so it cannot be deleted. Remove its domains instead to stop sign-ins.';
    case 'licences_changed': return 'The licences changed while you were filling in the form. Reload and try again.';
    case 'validation': return 'Some answers need attention. Check the highlighted fields.';
    case 'too_large': return 'That is too large to send.';
    case 'in_use': return 'A company still uses this backup product. Remove it from those companies first.';
    case 'lookup_off': return 'Looking people up is not switched on for this portal.';
    case 'nothing_to_look_up': return 'This request has no existing account to look up.';
    case 'no_tenant': return 'This company has no email domain or tenant to look in.';
    case 'unavailable': return `The portal is temporarily unavailable. Nothing was saved.${reference}`;
    default: return `Something went wrong. Nothing was saved.${reference}`;
  }
}

const FIELD_TEXT: Record<string, string> = {
  required: 'This is required.', too_long: 'This is too long.', email: 'Enter a valid email address.', phone: 'Enter a valid phone number.',
  date: 'Enter a valid date.', option: 'Choose one of the listed options.', duplicate: 'The same item is listed twice.',
  number: 'Enter a whole number.', range: 'This is outside the allowed range.', quantity: 'Check the quantity.',
  type: 'This answer is not in the expected form.', unknown_field: 'The form has changed. Reload and try again.',
  invalid: 'This is not valid.', label: 'Describe the resource.',
  too_many: 'That is too many entries. Put the rest in the notes.',
  image_type: 'Choose a PNG, JPEG or WebP image.',
  image_size: 'The logo must be 150 KB or smaller.',
  no_seats: 'There are no free seats for a licence you chose. Untick it and raise a licence purchase request.',
  staff_domain: 'That is an ICTechnology staff domain and cannot belong to a company.',
  domain_not_allowed: 'This email domain is not set up for the portal.',
  not_company_domain: 'Use an address on one of this company’s email domains.',
};

export function describeField(code: string): string {
  return FIELD_TEXT[code] ?? 'This needs attention.';
}
