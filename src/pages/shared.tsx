// Pieces used on more than one page.
import { Link } from 'react-router';
import { FORMS } from '@shared/catalog.ts';
import type { RequestKind } from '@shared/forms.ts';
import type { Licence } from '../forms/FormRenderer.tsx';
import { EMAIL_STATUS, formatDateTime } from '../lib/format.ts';
import { Badge, DataTable } from '../ui/index.tsx';

export interface RequestItem {
  id: string;
  reference: string;
  kind: RequestKind;
  subject: string;
  companyId: string;
  companyName: string;
  requestedBy: string;
  createdAt: string;
  emailStatus: 'pending' | 'sent' | 'failed';
  /** Open until an ICTechnology engineer marks it done. */
  status: 'open' | 'done';
  completedAt: string | null;
}

export function StatusBadge({ status }: { status: RequestItem['status'] }) {
  return status === 'done' ? <Badge tone="success">Done</Badge> : <Badge tone="warning">Open</Badge>;
}

export function EmailBadge({ status }: { status: string }) {
  const info = EMAIL_STATUS[status] ?? { label: status, tone: 'warning' as const };
  return <Badge tone={info.tone}>{info.label}</Badge>;
}

export function RequestTable({ rows, caption, empty, showCompany }: { rows: RequestItem[]; caption: string; empty?: string; showCompany?: boolean }) {
  return (
    <DataTable
      caption={caption} rows={rows} rowKey={(row) => row.id} empty={empty ?? 'No requests yet.'}
      attention={(row) => row.emailStatus === 'failed'}
      columns={[
        { key: 'ref', header: 'Reference', render: (row) => <Link to={`/requests/${row.id}`}>{row.reference}</Link> },
        { key: 'kind', header: 'Type', render: (row) => FORMS[row.kind]?.title ?? row.kind },
        { key: 'subject', header: 'For', render: (row) => row.subject },
        ...(showCompany ? [{ key: 'company', header: 'Company', render: (row: RequestItem) => row.companyName }] : []),
        { key: 'by', header: 'Raised by', render: (row) => row.requestedBy },
        { key: 'at', header: 'Submitted', render: (row) => formatDateTime(row.createdAt) },
        { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.status} /> },
        { key: 'email', header: 'Helpdesk', render: (row) => <EmailBadge status={row.emailStatus} /> },
      ]}
    />
  );
}

export function LicenceTable({ rows, caption }: { rows: Licence[]; caption: string }) {
  return (
    <DataTable
      caption={caption} rows={rows} rowKey={(row) => row.id} empty="ICTechnology has not set up any licences for this company yet."
      attention={(row) => row.free <= 0}
      columns={[
        { key: 'name', header: 'Licence', render: (row) => row.name },
        { key: 'used', header: 'In use', numeric: true, render: (row) => row.used },
        { key: 'total', header: 'Total', numeric: true, render: (row) => row.total },
        { key: 'free', header: 'Free', numeric: true, render: (row) => (row.free > 0 ? row.free : <Badge tone="danger">None free</Badge>) },
      ]}
    />
  );
}
