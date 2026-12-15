// Requests the person may see: their own, the approval queue, or the work queue.
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api.ts';
import { KIND_LABEL, STATE_LABEL, formatDateTime } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import { Button, Card, ErrorNote, PageHeader, QueryState, SelectField, TextField, useAction } from '../ui/index.tsx';
import { RequestTable, type RequestRow } from './shared.tsx';

interface ListData {
  requests: RequestRow[];
  limit: number;
  offset: number;
  hasMore: boolean;
}

interface DraftRow {
  draftId: string;
  kind: string;
  stale: boolean;
  updatedAt: string;
  expiresAt: string;
}

const PAGE = 25;

function Drafts() {
  const session = useSession();
  const queryClient = useQueryClient();
  const drafts = useApi<{ drafts: DraftRow[] }>('/drafts');
  const remove = useAction(async (id: string) => {
    await api.post(`/drafts/${id}/delete`, {});
    await queryClient.invalidateQueries({ queryKey: ['api'] });
  });
  if (!drafts.data || drafts.data.drafts.length === 0) return null;
  return (
    <Card title="Saved drafts">
      <div id="drafts" />
      <ErrorNote error={remove.error} />
      <ul className="checklist">
        {drafts.data.drafts.map((draft) => (
          <li key={draft.draftId}>
            <span className="grow">
              <Link to={`/requests/new/${draft.kind}?draft=${draft.draftId}`}>{KIND_LABEL[draft.kind] ?? draft.kind}</Link>{' '}
              <span className="muted small">saved {formatDateTime(draft.updatedAt, session.me?.company?.timeZone)}{draft.stale ? ' · form updated since' : ''}</span>
            </span>
            <Button small variant="quiet" busy={remove.busy} onClick={() => void remove.run(draft.draftId)}>Delete<span className="sr-only"> draft</span></Button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function RequestList() {
  const session = useSession();
  const [params, setParams] = useSearchParams();
  const [reference, setReference] = useState(params.get('reference') ?? '');
  const staff = session.can('request.read.queue') || session.can('request.read.work');
  const offset = Number.parseInt(params.get('offset') ?? '0', 10) || 0;
  const filters = {
    scope: params.get('scope') ?? (staff ? 'open' : 'all'),
    state: params.get('state') ?? '', kind: params.get('kind') ?? '', urgent: params.get('urgent') ?? '', reference: params.get('reference') ?? '',
  };
  const query = useApi<ListData>('/requests', { ...filters, limit: PAGE, offset });
  const set = (name: string, value: string): void => {
    const next = new URLSearchParams(params);
    if (value) next.set(name, value);
    else next.delete(name);
    if (name !== 'offset') next.delete('offset');
    setParams(next, { replace: true });
  };
  return (
    <>
      <PageHeader
        title={staff ? 'Request queues' : 'My requests'}
        actions={session.can('request.create') ? <Link className="btn btn-primary" to="/">Raise a request</Link> : undefined}
      >
        {staff ? 'Requests you can approve or action for this company.' : 'Requests you have raised and where each one is up to.'}
      </PageHeader>
      {session.can('draft.manage') ? <Drafts /> : null}
      <form className="toolbar" onSubmit={(event) => {
        event.preventDefault();
        set('reference', reference.trim());
      }}>
        <SelectField label="Show" value={filters.scope} onChange={(value) => set('scope', value)} options={[
          { value: 'open', label: 'Open' }, { value: 'awaiting_me', label: 'Waiting for me' }, { value: 'mine', label: 'Raised by me' }, { value: 'all', label: 'All' },
        ]} />
        <SelectField label="Status" value={filters.state} placeholder="Any" onChange={(value) => set('state', value)} options={Object.entries(STATE_LABEL).filter(([key]) => key !== 'draft').map(([value, label]) => ({ value, label }))} />
        <SelectField label="Type" value={filters.kind} placeholder="Any" onChange={(value) => set('kind', value)} options={Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label }))} />
        <SelectField label="Urgency" value={filters.urgent} placeholder="Any" onChange={(value) => set('urgent', value)} options={[{ value: 'true', label: 'Urgent only' }, { value: 'false', label: 'Not urgent' }]} />
        <TextField label="Reference" value={reference} onChange={setReference} maxLength={20} className="short" autoComplete="off" />
        <Button type="submit">Search</Button>
      </form>
      <QueryState query={query}>
        {(data) => (
          <div className="stack-s">
            <RequestTable rows={data.requests} caption="Requests" empty="No requests match." />
            <div className="row row-between">
              <Button disabled={offset === 0} onClick={() => set('offset', String(Math.max(0, offset - PAGE)))}>Previous</Button>
              <span className="muted small" role="status">Showing {data.requests.length === 0 ? 0 : offset + 1}–{offset + data.requests.length}</span>
              <Button disabled={!data.hasMore} onClick={() => set('offset', String(offset + PAGE))}>Next</Button>
            </div>
          </div>
        )}
      </QueryState>
    </>
  );
}
