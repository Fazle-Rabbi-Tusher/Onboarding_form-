// Small helpers shared by the work screens (requests, inventory, catalogue, directory, forms).
import { useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, newKey } from '../../lib/api.ts';
import { describeError, describeField } from '../../lib/format.ts';
import { Banner, Button, TextField, useAction } from '../../ui/index.tsx';
import { useApi } from '../../lib/query.ts';

/** Plain explanations for the short codes the server gives when it refuses something. */
const REFUSAL: Record<string, string> = {
  awaiting_stock: 'There is no free seat for this product yet. Use "Re-check stock" once a seat is free, or raise a licence purchase.',
  awaiting_identity: 'The person this request is about has not been identified yet. Finish the identification task first.',
  ownership_unresolved: 'The portal cannot tell which seat this person holds. Reconcile the product in Inventory first.',
  paused_for_cancellation: 'Work is paused while a cancellation is being reviewed.',
  tasks_open: 'Every task needs a verified outcome before the request can be completed.',
  exception_not_signed_off: 'A task closed as an exception needs an independent sign-off first.',
  licence_actions_open: 'Licence assignments or releases are still open.',
  corrective_work_open: 'Corrective work is still open. Finish it before approving the cancellation.',
  already_decided: 'You have already recorded a decision on this revision.',
  use_decision: 'This request has not been approved yet. Reject it instead of cancelling.',
  delivery_in_progress: 'The helpdesk delivery is still in progress. Wait for it to finish before linking a ticket by hand.',
  reference_in_use: 'That ticket reference is already linked to another request.',
  not_urgent: 'This request is not urgent, so it does not need acknowledging.',
  draft_exists: 'There is already a draft. Publish or discard it first.',
  preset_values: 'A position preset uses a value that is no longer valid (for example an inactive product). Fix the preset and save again.',
  import_replayed: 'This exact file has already been imported. The same file cannot be imported twice.',
  batch_not_confirmable: 'This preview cannot be confirmed. It has errors or was already confirmed.',
  stale_preview: 'Stock changed since this preview was made. Upload the file again for a fresh preview.',
  counts_not_verifiable: 'There are no counts to confirm yet. Record a baseline first.',
  dispute_open: 'A dispute is already open for this product.',
  no_open_dispute: 'There is no open dispute to resolve.',
  no_unidentified_seat: 'There is no unidentified seat left to link to a person.',
  already_assigned: 'This person already holds a seat for this product.',
  not_seat_product: 'Only per-seat products have counts to reconcile.',
  used_below_named: 'Used cannot be lower than the number of named holders.',
  sku_already_linked: 'That Microsoft SKU is already linked to another product.',
  product_exists: 'A product with this vendor and SKU already exists.',
  catalogue_full: 'The catalogue has reached its size limit.',
  employee_exists: 'An employee with this reference or email already exists.',
  directory_full: 'The directory has reached its size limit.',
  manual_product: 'This product is counted by hand, so there is nothing to refresh.',
  source_not_enabled: 'The Microsoft licence source is not switched on for this company.',
};

export function explain(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'too_many_imports') return 'Too many imports in a short time. Wait a few minutes and try again.';
    if (error.detail && REFUSAL[error.detail]) return REFUSAL[error.detail] as string;
  }
  return describeError(error);
}

/** Someone else changed the record: the screen must reload before trying again. */
export function isStale(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && (error.code === 'stale' || error.detail === 'state_changed' || error.detail === 'stale_preview');
}

/** Refusal or failure note for one command, with a clear message when the record changed. */
export function ActionError({ error }: { error: unknown }) {
  if (!error) return null;
  if (isStale(error)) {
    return (
      <Banner tone="warning" title="This changed while you were working" live>
        <p>Someone else updated it, so nothing was saved. The latest details are now shown. Check them, then try again if it is still needed.</p>
      </Banner>
    );
  }
  return <Banner tone="danger"><p>{explain(error)}</p></Banner>;
}

/** Field-level problems from a 422: either a list of fields, or a single field named in the detail. */
export function fieldErrors(error: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!(error instanceof ApiError) || error.status !== 422) return out;
  for (const item of error.fields) out[item.field] ??= describeField(item.code);
  if (error.detail && error.detail !== 'validation' && Object.keys(out).length === 0) out[error.detail] = describeField('invalid');
  return out;
}

/**
 * One idempotency key per user intent: retrying the same content reuses the key, while
 * different content (a corrected form) gets a new one.
 */
export function useIntentKey(): { keyFor(payload: unknown): string; clear(): void } {
  const ref = useRef<{ key: string; text: string } | null>(null);
  return useMemo(() => ({
    keyFor(payload: unknown): string {
      const text = JSON.stringify(payload ?? null);
      if (!ref.current || ref.current.text !== text) ref.current = { key: newKey(), text };
      return ref.current.key;
    },
    clear(): void {
      ref.current = null;
    },
  }), []);
}

/** A write that refreshes every read afterwards, including after a "changed meanwhile" refusal. */
export function useCommand<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
  const queryClient = useQueryClient();
  return useAction(async (...args: A): Promise<R> => {
    try {
      const result = await fn(...args);
      await queryClient.invalidateQueries({ queryKey: ['api'] });
      return result;
    } catch (error) {
      if (isStale(error)) await queryClient.invalidateQueries({ queryKey: ['api'] });
      throw error;
    }
  });
}

export interface EmployeeHit {
  id: string;
  name: string;
  employeeRef: string;
  jobTitle: string | null;
  workEmail: string | null;
  department?: string | null;
  state?: string;
  givenName?: string;
  familyName?: string;
  version?: number;
}

/** Search the directory and choose one person. */
export function EmployeePicker({ label, chosen, onChoose, disabled }: {
  label: string; chosen: EmployeeHit | null; onChoose(hit: EmployeeHit | null): void; disabled?: boolean;
}) {
  const [query, setQuery] = useState('');
  const text = query.trim();
  const search = useApi<{ employees: EmployeeHit[] }>(text.length >= 2 ? '/employees' : null, { query: text });
  if (chosen) {
    return (
      <p>
        {label}: <strong>{chosen.name}</strong> <span className="muted">({chosen.employeeRef}{chosen.jobTitle ? `, ${chosen.jobTitle}` : ''})</span>{' '}
        <button type="button" className="link" disabled={disabled} onClick={() => onChoose(null)}>Change</button>
      </p>
    );
  }
  return (
    <div className="stack-s">
      <TextField label={label} help="Type at least two characters of the name, employee number or work email." value={query} onChange={setQuery} maxLength={80} autoComplete="off" disabled={disabled} />
      {search.isError ? <p className="muted">{describeError(search.error)}</p> : null}
      {search.data?.employees.length === 0 ? <p className="muted">No matching employee.</p> : null}
      {search.data?.employees.map((hit) => (
        <div key={hit.id} className="row">
          <span className="grow">{hit.name} <span className="muted">({hit.employeeRef}{hit.jobTitle ? `, ${hit.jobTitle}` : ''})</span></span>
          <Button small disabled={disabled} onClick={() => onChoose(hit)}>Select<span className="sr-only"> {hit.name}</span></Button>
        </div>
      ))}
    </div>
  );
}

/**
 * A 0–100 meter drawn with the fixed width classes (no inline styles are allowed).
 * `capacity` (the default) measures something being used up, so a full meter is a warning;
 * `progress` measures work being done, so a full meter is good news.
 */
export function Meter({ value, total, label, tone = 'capacity' }: {
  value: number; total: number; label: string; tone?: 'capacity' | 'progress';
}) {
  const ratio = total > 0 ? Math.min(1, Math.max(0, value / total)) : value > 0 ? 1 : 0;
  const step = Math.round(ratio * 10) * 10;
  const finished = ratio >= 1 ? (tone === 'progress' ? ' complete' : ' full') : '';
  return (
    <div className={`meter${finished}`} role="img" aria-label={label}>
      <span className={`w-${step}`} />
    </div>
  );
}
