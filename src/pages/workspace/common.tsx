// Helpers shared by the IC Technology workspace screens and the company audit screen.
import { useEffect, useState } from 'react';
import { ApiError, api } from '../../lib/api.ts';
import { describeField, formatDateTime, sentence } from '../../lib/format.ts';
import { useApi } from '../../lib/query.ts';
import { Badge, Button, DataTable, ErrorNote, QueryState, useAction, type Column } from '../../ui/index.tsx';

/** The workspace has no company, so times are shown in Sydney time (and named as such). */
export const WS_ZONE = 'Australia/Sydney';

export const TIME_ZONES = [
  'Australia/Sydney', 'Australia/Melbourne', 'Australia/Brisbane', 'Australia/Adelaide',
  'Australia/Darwin', 'Australia/Perth', 'Australia/Hobart', 'Pacific/Auckland',
].map((value) => ({ value, label: value.replace(/^.*\//, '').replace(/_/g, ' ') + ` (${value})` }));

/** The message for one field from a 422 answer, if the server named that field. */
export function fieldError(error: unknown, field: string): string | null {
  if (!(error instanceof ApiError)) return null;
  const hit = error.fields.find((f) => f.field === field);
  if (hit) return describeField(hit.code);
  if (error.code === 'validation' && error.detail === field) return describeField('invalid');
  return null;
}

export function useDebounced<T>(value: T, ms = 350): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

export function formatAge(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '—';
  if (seconds < 60) return `${Math.round(seconds)} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
  return `${Math.floor(seconds / 86_400)} d ${Math.floor((seconds % 86_400) / 3600)} h`;
}

/** "To" dates are inclusive for people; the server treats the bound as exclusive. */
export function dayAfter(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const next = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + 1));
  return next.toISOString().slice(0, 10);
}

export function compactDetail(detail: unknown): string {
  if (!detail || typeof detail !== 'object') return '—';
  const entries = Object.entries(detail as Record<string, unknown>);
  if (entries.length === 0) return '—';
  return entries.map(([key, value]) => {
    const text = value === null ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value);
    return `${sentence(key)}: ${text.length > 60 ? `${text.slice(0, 57)}…` : text}`;
  }).join(' · ');
}

export interface AuditEvent {
  id: number;
  occurredAt: string;
  companyId: string | null;
  actor: string | null;
  actorKind: string;
  action: string;
  objectType: string | null;
  objectId: string | null;
  result: string;
  detail: Record<string, unknown> | null;
  correlationId: string | null;
  sealed: boolean;
}

export interface AuditPageData {
  events: AuditEvent[];
  limit: number;
  nextBeforeId: number | null;
  canExport?: boolean;
}

const RESULT_TONE: Record<string, 'success' | 'warning' | 'danger'> = { success: 'success', denied: 'warning', failed: 'danger' };

/**
 * The newest page comes from the shared query cache; "Load older" fetches further pages and
 * appends them. Mount with a `key` built from the filters so a filter change starts again.
 */
export function AuditBrowser({ path, query, timeZone, companyNames }: {
  path: string; query: Record<string, string | number | undefined>; timeZone: string; companyNames?: Map<string, string>;
}) {
  const first = useApi<AuditPageData>(path, query);
  const [older, setOlder] = useState<AuditEvent[]>([]);
  const [cursor, setCursor] = useState<number | null | undefined>(undefined);
  const more = useAction(async (before: number) => {
    const page = await api.get<AuditPageData>(path, { query: { ...query, beforeId: before } });
    setOlder((rows) => [...rows, ...page.events]);
    setCursor(page.nextBeforeId ?? null);
  });
  const columns: Column<AuditEvent>[] = [
    { key: 'when', header: 'When', render: (e) => <span className="nowrap">{formatDateTime(e.occurredAt, timeZone)}</span> },
    ...(companyNames ? [{ key: 'company', header: 'Company', render: (e: AuditEvent) => (e.companyId ? companyNames.get(e.companyId) ?? 'Client company' : 'Workspace') }] : []),
    { key: 'actor', header: 'Actor', render: (e) => (<>{e.actor ?? 'System'} <span className="muted small">({sentence(e.actorKind)})</span></>) },
    { key: 'action', header: 'Action', render: (e) => <code>{e.action}</code> },
    { key: 'object', header: 'Object type', render: (e) => sentence(e.objectType) },
    { key: 'result', header: 'Result', render: (e) => <Badge tone={RESULT_TONE[e.result] ?? 'neutral'}>{sentence(e.result)}</Badge> },
    { key: 'detail', header: 'Detail', render: (e) => <span className="small">{compactDetail(e.detail)}</span> },
    { key: 'sealed', header: 'Sealed', render: (e) => (e.sealed ? 'Yes' : 'Not yet') },
  ];
  return (
    <QueryState query={first}>
      {(data) => {
        const next = cursor === undefined ? data.nextBeforeId : cursor;
        const rows = [...data.events, ...older];
        return (
          <div className="stack-s">
            <DataTable caption="Audit events, newest first" columns={columns} rows={rows} rowKey={(e) => String(e.id)} empty="No audit events match these filters." attention={(e) => e.result !== 'success'} />
            <ErrorNote error={more.error} />
            <div className="row row-between">
              <span className="muted small" role="status">Showing {rows.length} event{rows.length === 1 ? '' : 's'}</span>
              {next ? <Button busy={more.busy} onClick={() => void more.run(next)}>Load older</Button> : <span className="muted small">No older events.</span>}
            </div>
          </div>
        );
      }}
    </QueryState>
  );
}
