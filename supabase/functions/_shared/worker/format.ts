// Wording and date formats shared by messages and tickets. Australian English, dates as
// DD/MM/YYYY, 24-hour times.

const KIND_LABELS: Readonly<Record<string, string>> = {
  onboard: 'Onboarding',
  offboard: 'Offboarding',
  change: 'Access change',
  purchase: 'Licence purchase',
};

const STATE_LABELS: Readonly<Record<string, string>> = {
  submitted: 'Awaiting approval',
  approved: 'Approved',
  rejected: 'Rejected',
  in_progress: 'In progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
  cancellation_review: 'Cancellation under review',
};

export function kindLabel(category: string): string {
  return Object.hasOwn(KIND_LABELS, category) ? (KIND_LABELS[category] ?? 'Service') : 'Service';
}

export function stateLabel(state: string): string {
  return Object.hasOwn(STATE_LABELS, state) ? (STATE_LABELS[state] ?? 'Updated') : 'Updated';
}

/** 'YYYY-MM-DDTHH:MM[:SS]' (already in the company's zone) -> 'DD/MM/YYYY HH:MM'. */
export function formatLocalDateTime(local: string): string {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})/.exec(local);
  if (match === null) return '';
  return `${match[3]}/${match[2]}/${match[1]} ${match[4]}:${match[5]}`;
}

/** When a request takes effect, with the zone it is expressed in. */
export function formatEffective(local: string, timeZone: string, utcOffset: string): string {
  return `${formatLocalDateTime(local)} (${timeZone}, UTC${utcOffset})`;
}

/** An instant shown in a named zone as 'DD/MM/YYYY HH:MM', or null when it cannot be shown. */
export function formatInstant(iso: string, timeZone: string): string | null {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-AU', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(at));
    const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
    return `${part('day')}/${part('month')}/${part('year')} ${part('hour')}:${part('minute')}`;
  } catch {
    return null;
  }
}

/** Where a signed-in person sees the request. The link carries an identifier, never content. */
export function requestUrl(publicUrl: string, requestId: string): string {
  return `${publicUrl}/requests/${requestId}`;
}

/**
 * The single-use invitation link. The token travels in the fragment, so opening the link
 * sends it to no server and writes it to no access log; the portal page hands it to the
 * gateway in a signed-in POST. The fragment is the bare token: the portal page
 * (`src/app/invite.ts`) accepts nothing else.
 */
export function invitationUrl(publicUrl: string, token: string): string {
  return `${publicUrl}/invite#${token}`;
}
