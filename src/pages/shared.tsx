// Pieces used by more than one request screen.
import { Link } from 'react-router';
import { KIND_LABEL, STATE_LABEL, TICKET_LABEL, formatLocal } from '../lib/format.ts';
import { Badge, DataTable, StateBadge, type Column } from '../ui/index.tsx';

export interface RequestRow {
  id: string;
  reference: string;
  kind: string;
  state: string;
  urgent: boolean;
  immediate: boolean;
  revision: number;
  version: number;
  subjectLabel: string | null;
  effectiveLocal: string | null;
  effectiveAt: string | null;
  timeZone: string | null;
  utcOffset: string | null;
  submittedAt: string | null;
  awaitingMe: boolean;
  createdByMe: boolean;
  assignedToMe: boolean;
  cancelRequested: boolean;
  deliveryProblem: boolean;
  awaitingProcurement: boolean;
  awaitingIdentity: boolean | null;
  acknowledgedAt: string | null;
  ticketState: string | null;
  ticketRef: string | null;
}

export function RequestFlags({ row }: { row: RequestRow }) {
  return (
    <span className="row">
      <StateBadge state={row.state} label={STATE_LABEL[row.state]} />
      {row.urgent ? <Badge tone="danger">Urgent</Badge> : null}
      {row.awaitingMe ? <Badge tone="warning">Needs you</Badge> : null}
      {row.cancelRequested ? <Badge tone="warning">Cancellation requested</Badge> : null}
      {row.awaitingProcurement ? <Badge tone="warning">Waiting for licences</Badge> : null}
      {row.awaitingIdentity ? <Badge tone="warning">Person not yet identified</Badge> : null}
      {row.deliveryProblem ? <Badge tone="danger">Helpdesk delivery problem</Badge> : null}
    </span>
  );
}

export function RequestTable({ rows, caption, empty }: { rows: RequestRow[]; caption: string; empty?: string }) {
  const columns: Column<RequestRow>[] = [
    { key: 'ref', header: 'Reference', render: (row) => <Link to={`/requests/${row.id}`} className="nowrap">{row.reference}</Link> },
    { key: 'kind', header: 'Type', render: (row) => KIND_LABEL[row.kind] ?? row.kind },
    { key: 'subject', header: 'Person or item', render: (row) => row.subjectLabel ?? '—' },
    { key: 'state', header: 'Status', render: (row) => <RequestFlags row={row} /> },
    { key: 'when', header: 'Effective', render: (row) => (row.immediate ? 'Immediately' : formatLocal(row.effectiveLocal)) },
    { key: 'ticket', header: 'Helpdesk', render: (row) => (row.ticketRef ? row.ticketRef : TICKET_LABEL[row.ticketState ?? 'none'] ?? '—') },
  ];
  return <DataTable caption={caption} columns={columns} rows={rows} rowKey={(row) => row.id} empty={empty} attention={(row) => row.awaitingMe || row.urgent} />;
}
