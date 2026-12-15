// Shared pieces for the administration screens: sub-navigation, error wording for codes the
// server uses on these routes, and a sender that keeps one idempotency key per user intent.
import { useCallback, useRef } from 'react';
import { NavLink } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, api, newKey } from '../../lib/api.ts';
import { describeError, describeField } from '../../lib/format.ts';
import { useSession } from '../../lib/session.tsx';
import { Banner, useAction } from '../../ui/index.tsx';

export interface TabItem {
  to: string;
  label: string;
  show: boolean;
  end?: boolean;
}

export function Tabs({ label, items }: { label: string; items: TabItem[] }) {
  return (
    <nav className="tabs" aria-label={label}>
      {items.filter((item) => item.show).map((item) => <NavLink key={item.to} to={item.to} end={item.end}>{item.label}</NavLink>)}
    </nav>
  );
}

const EXTRA: Record<string, string> = {
  last_admin: 'This is the last company administrator. Add another before removing this one.',
  scanner_not_configured: 'Attachments cannot be switched on until file scanning is set up for the portal.',
  self_grant: 'You cannot propose a change to your own access.',
  domain_exists: 'That domain is already recorded for this company.',
  too_many_contacts: 'This company already has the maximum number of contacts. Remove one first.',
  company_not_active: 'Delivery can only be resumed while the company is active.',
  use_ticket_action: 'This item closes only by recording the ticket, or by confirming there is no ticket and sending again.',
  use_request_action: 'An urgent request is acknowledged on the request itself, by someone who can work it.',
  delivery_in_progress: 'A send is in progress for this request. Wait for it to finish, then try again.',
  reference_in_use: 'That ticket reference is already linked to another request.',
  identity_not_ready: 'The sign-in identity for this address is not ready yet. Try again in a moment.',
  identity_conflict: 'This address is already linked to a different identity. Contact IC Technology.',
  idempotency_mismatch: 'The details changed while this was being sent. Close this and start again.',
  confirmation_required: 'Confirm that you checked the helpdesk and found no ticket.',
};

/** A sentence a person can act on, including codes specific to the administration routes. */
export function explain(error: unknown): string {
  if (error instanceof ApiError) {
    const text = EXTRA[error.detail ?? ''] ?? EXTRA[error.code];
    if (text) return text;
    if (error.status === 403 && error.code === 'context_unavailable') return 'This company is not available to you right now.';
  }
  return describeError(error);
}

export function Problem({ error }: { error: unknown }) {
  if (!error) return null;
  return <Banner tone="danger"><p>{explain(error)}</p></Banner>;
}

/**
 * The message for one input. The gateway reports schema problems as a list of fields; the
 * database names a single field in `detail`.
 */
export function fieldError(error: unknown, ...names: string[]): string | null {
  if (!(error instanceof ApiError) || error.status !== 422) return null;
  for (const item of error.fields) {
    if (names.includes(item.field.split('.')[0] ?? '')) return describeField(item.code);
  }
  if (error.fields.length === 0 && error.detail && names.includes(error.detail)) {
    if (error.detail === 'email_domain') return describeError(error);
    if (error.detail === 'email' || error.detail === 'phone') return describeField(error.detail);
    return describeField('invalid');
  }
  return null;
}

/**
 * Posts to an idempotent route. The same path and body reuse the same key until the call
 * succeeds, so a retry of one intent can never be applied twice.
 */
export function useIdempotentPost(): <T = unknown>(path: string, body?: unknown) => Promise<T> {
  const last = useRef<{ signature: string; key: string } | null>(null);
  return useCallback(async <T,>(path: string, body?: unknown): Promise<T> => {
    const signature = `${path}\n${JSON.stringify(body ?? {})}`;
    if (last.current?.signature !== signature) last.current = { signature, key: newKey() };
    const result = await api.post<T>(path, body, { key: last.current.key });
    last.current = null;
    return result;
  }, []);
}

/** One command at a time; on success every cached read is refreshed and `done` runs. */
export function useCommand<A extends unknown[]>(fn: (...args: A) => Promise<unknown>, done?: (...args: A) => void) {
  const queryClient = useQueryClient();
  return useAction(async (...args: A) => {
    await fn(...args);
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    done?.(...args);
    return true;
  });
}

export function useZone(): string | undefined {
  return useSession().me?.company?.timeZone;
}

export const CHANNEL_OPTIONS = [
  { value: 'phone_on_file', label: 'Phone call to the number already on file' },
  { value: 'in_person', label: 'In person' },
  { value: 'video_verified', label: 'Video call with identity verified' },
];

export const REFERENCE_PATTERN = /^[A-Za-z0-9 _.:#/-]{0,80}$/;
export const EVIDENCE_PATTERN = /^[A-Za-z0-9 _.:#/-]{2,80}$/;
export const REFERENCE_HELP = 'Letters, numbers, spaces and _ . : # / - only, up to 80 characters. Do not enter personal details.';
