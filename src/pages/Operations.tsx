// Helpdesk and delivery for one company: where tickets go, items needing a person,
// operational alerts and the outbound job queue. Credentials are named, never shown.
import { useState, type ReactElement } from 'react';
import { Link, Navigate, Route, Routes, useSearchParams } from 'react-router';
import { api } from '../lib/api.ts';
import { formatDateTime, formatNumber, sentence } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import {
  Badge, Banner, Button, Card, ConfirmDialog, DataTable, Dialog, PageHeader, QueryState, SelectField, StateBadge, TextField, type Column,
} from '../ui/index.tsx';
import { EVIDENCE_PATTERN, Problem, REFERENCE_HELP, Tabs, fieldError, useCommand, useIdempotentPost, useZone } from './admin/shared.tsx';

const ADAPTER_LABEL: Record<string, string> = { mock: 'Test queue (sends nothing)', email: 'Email to the helpdesk', connectwise: 'ConnectWise' };

const CW_FIELDS = [
  { key: 'companyId', label: 'ConnectWise company ID', required: true },
  { key: 'boardId', label: 'Service board ID', required: true },
  { key: 'serviceTypeId', label: 'Service type ID', required: false },
  { key: 'contactId', label: 'Contact ID', required: false },
  { key: 'priorityId', label: 'Priority ID', required: false },
];

const CHECK_LABEL: Record<string, string> = {
  destination_shape: 'Destination details are complete and valid',
  independently_approved: 'Approved by a second person',
  adapter_available: 'This kind of helpdesk is available',
  credential_reference: 'The named credential exists on the server',
  worker_recent: 'The delivery service ran in the last 10 minutes',
  outbound_enabled: 'Outbound sending is switched on',
};

const RECON_KIND: Record<string, string> = {
  ticket_unknown: 'Unsure whether a ticket was created', ticket_manual_link: 'Ticket needs linking by hand',
  ticket_manual_update: 'Ticket needs updating by hand', delivery_failed: 'Delivery failed', stock_ambiguous: 'Licence count unclear',
  identity_triage: 'Person could not be matched', corrective_work: 'Corrective work needed',
};

const RESOLUTION: Record<string, string> = {
  confirmed: 'Confirmed as correct', corrected: 'Corrected', not_required: 'No action needed',
  updated_manually: 'Updated by hand', escalated: 'Escalated',
};

const ALERT_KIND: Record<string, string> = {
  urgent_unacknowledged: 'Urgent request not acknowledged', cutoff_overdue: 'Cutoff overdue', identity_unresolved: 'Person not identified',
  stock_stale: 'Licence count out of date', stock_disputed: 'Licence count disputed', sync_failed: 'Licence sync failed',
  delivery_ambiguous: 'Delivery outcome unclear', delivery_failed: 'Delivery failed',
};

const JOB_STATE: Record<string, string> = {
  pending: 'Waiting', claimed: 'Sending', delivered: 'Delivered', unknown: 'Outcome unknown', needs_review: 'Needs review',
  failed: 'Failed', superseded: 'Superseded', cancelled: 'Cancelled',
};

const JOB_KIND: Record<string, string> = {
  'ticket.create': 'Create ticket', 'ticket.update': 'Update ticket', 'notify.email': 'Email notification',
};

const options = (map: Record<string, string>) => Object.entries(map).map(([value, label]) => ({ value, label }));

// ---- helpdesk mapping ------------------------------------------------------

interface Mapping {
  id: string;
  version: number;
  adapter: string;
  state: string;
  destination: Record<string, string | number | boolean>;
  secretRef: string | null;
  proposedBy: string | null;
  proposedAt: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  canReview: boolean;
}

interface CheckResult {
  sends: boolean;
  checks: { name: string; ok: boolean; code?: string | null }[];
}

function ProposeMapping({ onDone }: { onDone(text: string): void }) {
  const post = useIdempotentPost();
  const [adapter, setAdapter] = useState('mock');
  const [queue, setQueue] = useState('');
  const [to, setTo] = useState('');
  const [cw, setCw] = useState<Record<string, string>>({});
  const [secretRef, setSecretRef] = useState('');
  const destination = (): Record<string, string | number> => {
    if (adapter === 'mock') return queue.trim() ? { queue: queue.trim() } : {};
    if (adapter === 'email') return { to: to.trim() };
    const out: Record<string, number> = {};
    for (const field of CW_FIELDS) if (cw[field.key]?.trim()) out[field.key] = Number(cw[field.key]);
    return out;
  };
  const propose = useCommand(async () => post('/admin/mappings', {
    adapter, destination: destination(), ...(adapter === 'connectwise' ? { secretRef: secretRef.trim() } : {}),
  }), () => {
    onDone('Destination proposed. A different person must review it before anything is sent there.');
    setQueue('');
    setTo('');
    setCw({});
    setSecretRef('');
  });
  const cwOk = CW_FIELDS.every((f) => (cw[f.key]?.trim() ? /^[1-9]\d{0,8}$/.test(cw[f.key]?.trim() ?? '') : !f.required));
  const ready = adapter === 'mock' ? /^[A-Za-z0-9 _-]{0,40}$/.test(queue.trim())
    : adapter === 'email' ? to.trim().includes('@')
      : cwOk && /^[A-Z][A-Z0-9_]{2,60}$/.test(secretRef.trim());
  const shapeError = fieldError(propose.error, 'destination', 'destination_queue', 'destination_to', 'destination_required', 'destination_id', 'destination_unknown_field');
  return (
    <Card title="Propose a destination">
      <form className="stack-s" onSubmit={(event) => { event.preventDefault(); if (ready) void propose.run(); }}>
        <SelectField label="Helpdesk type" value={adapter} onChange={setAdapter} options={options(ADAPTER_LABEL)} error={fieldError(propose.error, 'adapter')} />
        {adapter === 'mock' ? <TextField label="Test queue name (optional)" value={queue} onChange={setQueue} maxLength={40} help="Letters, numbers, spaces, _ and - only." error={shapeError} /> : null}
        {adapter === 'email' ? <TextField label="Helpdesk mailbox address" type="email" required value={to} onChange={setTo} maxLength={254} help="One plain address, such as support@example.com.au." error={shapeError} /> : null}
        {adapter === 'connectwise' ? (
          <>
            <div className="grid-2">
              {CW_FIELDS.map((f) => (
                <TextField key={f.key} label={f.label} required={f.required} inputMode="numeric" value={cw[f.key] ?? ''} maxLength={9}
                  onChange={(value) => setCw((all) => ({ ...all, [f.key]: value }))} />
              ))}
            </div>
            {shapeError ? <p className="err">{shapeError}</p> : null}
            <TextField label="Credential name" required value={secretRef} onChange={setSecretRef} maxLength={61}
              help="The NAME of the credential stored on the server, such as CW_CLIENT_A. Never enter the key itself." error={fieldError(propose.error, 'secretRef', 'secret_ref')} />
          </>
        ) : null}
        <Problem error={propose.error} />
        <div className="row"><Button type="submit" variant="primary" busy={propose.busy} disabled={!ready}>Propose destination</Button></div>
      </form>
    </Card>
  );
}

function Mappings() {
  const zone = useZone();
  const query = useApi<{ mappings: Mapping[]; canPropose: boolean; heldEvents: number }>('/admin/mappings');
  const post = useIdempotentPost();
  const [done, setDone] = useState('');
  const [reviewing, setReviewing] = useState<{ mapping: Mapping; decision: 'approve' | 'reject' } | null>(null);
  const [revoking, setRevoking] = useState<Mapping | null>(null);
  const [check, setCheck] = useState<{ mapping: Mapping; result: CheckResult } | null>(null);
  const review = useCommand(async (m: Mapping, decision: 'approve' | 'reject') => post(`/admin/mappings/${m.id}/review`, { decision, version: m.version }), (_m, decision) => {
    setReviewing(null);
    setDone(decision === 'approve' ? 'Destination approved. New tickets will go there.' : 'Destination rejected.');
  });
  const revoke = useCommand(async (m: Mapping) => api.post(`/admin/mappings/${m.id}/revoke`, {}), () => {
    setRevoking(null);
    setDone('Destination revoked. Delivery to it has stopped; new items are held until another destination is approved.');
  });
  const runCheck = useCommand(async (m: Mapping) => {
    const result = await api.post<CheckResult>(`/admin/mappings/${m.id}/check`, {});
    setCheck({ mapping: m, result });
  });
  const columns: Column<Mapping>[] = [
    { key: 'v', header: 'Version', numeric: true, render: (m) => m.version },
    { key: 'type', header: 'Type', render: (m) => ADAPTER_LABEL[m.adapter] ?? sentence(m.adapter) },
    {
      key: 'dest', header: 'Destination', render: (m) => (
        <>
          {Object.entries(m.destination).map(([k, v]) => <span key={k} className="nowrap">{k}: {String(v)}<br /></span>)}
          {m.secretRef ? <span className="muted small">Credential name: {m.secretRef}</span> : null}
        </>
      ),
    },
    { key: 'state', header: 'Status', render: (m) => <StateBadge state={m.state === 'approved' ? 'active' : m.state === 'proposed' ? 'pending_review' : m.state} label={sentence(m.state)} /> },
    {
      key: 'who', header: 'Proposed / reviewed', render: (m) => (
        <span className="small">{m.proposedBy ?? '—'}, {formatDateTime(m.proposedAt, zone)}<br />{m.reviewedBy ? `${m.reviewedBy}, ${formatDateTime(m.reviewedAt, zone)}` : 'Not reviewed'}</span>
      ),
    },
    {
      key: 'act', header: 'Actions', render: (m) => (
        <span className="row">
          {m.canReview ? <>
            <Button small variant="primary" onClick={() => { review.reset(); setReviewing({ mapping: m, decision: 'approve' }); }}>Approve<span className="sr-only"> version {m.version}</span></Button>
            <Button small variant="danger" onClick={() => { review.reset(); setReviewing({ mapping: m, decision: 'reject' }); }}>Reject<span className="sr-only"> version {m.version}</span></Button>
          </> : null}
          {m.state === 'approved' || m.state === 'proposed' ? <Button small busy={runCheck.busy} onClick={() => void runCheck.run(m)}>Run non-sending check<span className="sr-only"> on version {m.version}</span></Button> : null}
          {(m.state === 'approved' || m.state === 'proposed') && query.data?.canPropose
            ? <Button small variant="quiet" onClick={() => { revoke.reset(); setRevoking(m); }}>Revoke<span className="sr-only"> version {m.version}</span></Button> : null}
        </span>
      ),
    },
  ];
  return (
    <QueryState query={query}>
      {(data) => (
        <div className="stack">
          {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
          {data.heldEvents > 0 ? (
            <Banner tone="warning" title="Items are being held">
              <p>{formatNumber(data.heldEvents)} outbound item{data.heldEvents === 1 ? ' is' : 's are'} waiting because there is no approved destination, or it changed. They will be sent once a destination is approved.</p>
            </Banner>
          ) : null}
          <p className="muted">A new destination needs a second person to approve it. Credentials are stored on the server and referred to by name only.</p>
          <Problem error={runCheck.error} />
          <DataTable caption="Helpdesk destinations" columns={columns} rows={data.mappings} rowKey={(m) => m.id} empty="No helpdesk destination yet." attention={(m) => m.canReview} />
          {data.canPropose ? <ProposeMapping onDone={setDone} /> : null}
          <ConfirmDialog
            open={reviewing !== null} title={reviewing?.decision === 'approve' ? 'Approve destination' : 'Reject destination'}
            confirmLabel={reviewing?.decision === 'approve' ? 'Approve' : 'Reject'} danger={reviewing?.decision === 'reject'}
            busy={review.busy} error={review.error} onClose={() => setReviewing(null)}
            onConfirm={() => { if (reviewing) void review.run(reviewing.mapping, reviewing.decision); }}
          >
            <p>Version {reviewing?.mapping.version}, {reviewing ? ADAPTER_LABEL[reviewing.mapping.adapter] ?? reviewing.mapping.adapter : ''}, proposed by {reviewing?.mapping.proposedBy ?? 'someone else'}.</p>
            {reviewing?.decision === 'approve' ? <p>Approving replaces the current destination. New tickets for this company will be sent here.</p> : null}
          </ConfirmDialog>
          <ConfirmDialog
            open={revoking !== null} title="Revoke destination" confirmLabel="Revoke" danger busy={revoke.busy} error={revoke.error}
            onClose={() => setRevoking(null)} onConfirm={() => { if (revoking) void revoke.run(revoking); }}
          >
            <p>Delivery to this destination stops at once. New tickets and updates are held until another destination is approved.</p>
          </ConfirmDialog>
          <Dialog open={check !== null} title="Connection check" onClose={() => setCheck(null)} footer={<Button onClick={() => setCheck(null)}>Close</Button>}>
            <p>Version {check?.mapping.version}. This check sends nothing to the helpdesk.</p>
            <ul className="checklist">
              {check?.result.checks.map((c) => (
                <li key={c.name}>
                  <span className={`tick ${c.ok ? 'yes' : 'no'}`}>{c.ok ? '✓ Pass' : '✗ Problem'}</span>
                  <span>{CHECK_LABEL[c.name] ?? sentence(c.name)}{!c.ok && c.code ? <span className="muted small"> ({sentence(c.code)})</span> : null}</span>
                </li>
              ))}
            </ul>
          </Dialog>
        </div>
      )}
    </QueryState>
  );
}

// ---- reconciliation --------------------------------------------------------

interface ReconItem {
  id: string;
  kind: string;
  state: string;
  requestId: string | null;
  reference: string | null;
  productName: string | null;
  owner: string | null;
  ownedByMe: boolean;
  openedAt: string;
  resolvedAt: string | null;
  resolution: string | null;
  evidenceRef: string | null;
}

function Reconciliation() {
  const zone = useZone();
  const [state, setState] = useState('open');
  const query = useApi<{ items: ReconItem[] }>('/reconciliation', { state, limit: 100 });
  const [done, setDone] = useState('');
  const [resolving, setResolving] = useState<ReconItem | null>(null);
  const [resolution, setResolution] = useState('');
  const [evidence, setEvidence] = useState('');
  const claim = useCommand(async (item: ReconItem) => api.post(`/reconciliation/${item.id}/claim`, {}), () => setDone('You now own this item.'));
  const resolve = useCommand(async (item: ReconItem) => api.post(`/reconciliation/${item.id}/resolve`, { resolution, evidenceRef: evidence.trim() }), () => {
    setResolving(null);
    setDone('Item resolved and the evidence recorded.');
  });
  const ticketKind = (item: ReconItem): boolean => item.kind === 'ticket_unknown' || item.kind === 'ticket_manual_link';
  const evidenceOk = EVIDENCE_PATTERN.test(evidence.trim());
  const columns: Column<ReconItem>[] = [
    { key: 'kind', header: 'Problem', render: (i) => RECON_KIND[i.kind] ?? sentence(i.kind) },
    { key: 'what', header: 'Request or product', render: (i) => (i.requestId ? <Link to={`/requests/${i.requestId}`}>{i.reference ?? 'Request'}</Link> : i.productName ?? '—') },
    { key: 'opened', header: 'Opened', render: (i) => formatDateTime(i.openedAt, zone) },
    { key: 'owner', header: 'Owner', render: (i) => (i.ownedByMe ? <Badge tone="info">You</Badge> : i.owner ?? 'Nobody yet') },
    ...(state === 'resolved' ? [{
      key: 'res', header: 'Outcome', render: (i: ReconItem) => <>{RESOLUTION[i.resolution ?? ''] ?? sentence(i.resolution)}<br /><span className="muted small">{i.evidenceRef ?? ''} · {formatDateTime(i.resolvedAt, zone)}</span></>,
    }] : [{
      key: 'act', header: 'Actions', render: (i: ReconItem) => (
        <span className="row">
          {!i.ownedByMe ? <Button small busy={claim.busy} onClick={() => void claim.run(i)}>Take<span className="sr-only"> item</span></Button> : null}
          {ticketKind(i)
            ? <span className="muted small">Close on the request by recording the ticket or sending again</span>
            : <Button small variant="primary" onClick={() => { resolve.reset(); setResolution(''); setEvidence(''); setResolving(i); }}>Resolve</Button>}
        </span>
      ),
    }]),
  ];
  return (
    <div className="stack">
      {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
      <p className="muted">Items here have an uncertain outcome and need a person to check and record what happened.</p>
      <div className="toolbar">
        <SelectField label="Show" value={state} onChange={setState} options={[{ value: 'open', label: 'Open' }, { value: 'resolved', label: 'Resolved' }]} />
      </div>
      <Problem error={claim.error} />
      <QueryState query={query}>
        {(data) => <DataTable caption="Reconciliation items" columns={columns} rows={data.items} rowKey={(i) => i.id} empty={state === 'open' ? 'Nothing needs reconciling.' : 'No resolved items.'} />}
      </QueryState>
      <Dialog
        open={resolving !== null} title="Resolve item" onClose={() => setResolving(null)}
        footer={<>
          <Button onClick={() => setResolving(null)} disabled={resolve.busy}>Cancel</Button>
          <Button variant="primary" busy={resolve.busy} disabled={!resolution || !evidenceOk} onClick={() => { if (resolving) void resolve.run(resolving); }}>Resolve</Button>
        </>}
      >
        {resolving ? <p>{RECON_KIND[resolving.kind] ?? sentence(resolving.kind)}{resolving.reference ? ` · ${resolving.reference}` : ''}</p> : null}
        <SelectField label="Outcome" required value={resolution} onChange={setResolution} placeholder="Choose an outcome" options={options(RESOLUTION)} error={fieldError(resolve.error, 'resolution')} />
        <TextField label="Evidence reference" required value={evidence} onChange={setEvidence} maxLength={80}
          help={`Where the evidence is, such as a ticket number or change record. ${REFERENCE_HELP}`}
          error={evidence === '' || evidenceOk ? fieldError(resolve.error, 'evidenceRef') : 'Use 2 to 80 allowed characters.'} />
        <Problem error={resolve.error} />
      </Dialog>
    </div>
  );
}

// ---- alerts ---------------------------------------------------------------

interface Alert {
  id: string;
  kind: string;
  severity: string;
  state: string;
  objectType: string | null;
  objectId: string | null;
  reference: string | null;
  dueAt: string | null;
  escalatedAt: string | null;
  createdAt: string;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
}

function Alerts() {
  const session = useSession();
  const zone = useZone();
  const [state, setState] = useState('active');
  const query = useApi<{ alerts: Alert[] }>('/alerts', { state }, { refetchInterval: 60_000 });
  const [done, setDone] = useState('');
  const canAct = session.can('jobs.manage') || session.can('request.fulfil') || session.can('stock.reconcile');
  const act = useCommand(async (alert: Alert, action: 'acknowledge' | 'resolve') => api.post(`/alerts/${alert.id}`, { action }), (_a, action) => setDone(action === 'acknowledge' ? 'Alert acknowledged.' : 'Alert resolved.'));
  const columns: Column<Alert>[] = [
    { key: 'sev', header: 'Severity', render: (a) => (a.severity === 'urgent' ? <Badge tone="danger">Urgent</Badge> : <Badge>{sentence(a.severity)}</Badge>) },
    { key: 'kind', header: 'Alert', render: (a) => ALERT_KIND[a.kind] ?? sentence(a.kind) },
    { key: 'what', header: 'About', render: (a) => (a.objectType === 'request' && a.objectId ? <Link to={`/requests/${a.objectId}`}>{a.reference ?? 'Request'}</Link> : a.reference ?? '—') },
    { key: 'when', header: 'Raised', render: (a) => <>{formatDateTime(a.createdAt, zone)}{a.escalatedAt ? <><br /><Badge tone="warning">Escalated</Badge></> : null}</> },
    { key: 'state', header: 'Status', render: (a) => <>{sentence(a.state)}{a.acknowledgedBy ? <><br /><span className="muted small">by {a.acknowledgedBy}</span></> : null}</> },
    {
      key: 'act', header: 'Actions', render: (a) => {
        if (!canAct || a.state === 'resolved') return null;
        if (a.kind === 'urgent_unacknowledged') return <span className="muted small">Acknowledge on the request</span>;
        return (
          <span className="row">
            {a.state === 'open' ? <Button small busy={act.busy} onClick={() => void act.run(a, 'acknowledge')}>Acknowledge</Button> : null}
            <Button small variant="primary" busy={act.busy} onClick={() => void act.run(a, 'resolve')}>Resolve</Button>
          </span>
        );
      },
    },
  ];
  return (
    <div className="stack">
      {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
      <div className="toolbar">
        <SelectField label="Show" value={state} onChange={setState} options={[{ value: 'active', label: 'Active' }, { value: 'resolved', label: 'Resolved' }]} />
      </div>
      <Problem error={act.error} />
      <QueryState query={query}>
        {(data) => <DataTable caption="Alerts" columns={columns} rows={data.alerts} rowKey={(a) => a.id} empty={state === 'active' ? 'No active alerts.' : 'No resolved alerts.'} attention={(a) => a.severity === 'urgent'} />}
      </QueryState>
    </div>
  );
}

// ---- delivery jobs ----------------------------------------------------------

interface Job {
  id: string;
  kind: string;
  action: string | null;
  state: string;
  attempts: number;
  maxAttempts: number;
  lastErrorCode: string | null;
  createdAt: string;
  availableAt: string;
  deliveredAt: string | null;
  requestId: string | null;
  reference: string | null;
  canRetry: boolean;
}

const JOB_PAGE = 25;

function Jobs() {
  const zone = useZone();
  const [params, setParams] = useSearchParams();
  const state = params.get('state') ?? '';
  const kind = params.get('kind') ?? '';
  const offset = Number.parseInt(params.get('offset') ?? '0', 10) || 0;
  const query = useApi<{ jobs: Job[]; counts: Record<string, number>; deliveryPaused: boolean; limit: number; offset: number }>(
    '/jobs', { state: state || undefined, kind: kind || undefined, limit: JOB_PAGE, offset },
  );
  const [retrying, setRetrying] = useState<Job | null>(null);
  const [done, setDone] = useState('');
  const retry = useCommand(async (job: Job) => api.post(`/jobs/${job.id}/retry`, {}), () => {
    setRetrying(null);
    setDone('The job will be tried again shortly.');
  });
  const set = (name: string, value: string): void => {
    const next = new URLSearchParams(params);
    if (value) next.set(name, value);
    else next.delete(name);
    if (name !== 'offset') next.delete('offset');
    setParams(next, { replace: true });
  };
  const columns: Column<Job>[] = [
    { key: 'kind', header: 'Job', render: (j) => <>{JOB_KIND[j.kind] ?? sentence(j.kind)}{j.action ? <><br /><span className="muted small">{sentence(j.action)}</span></> : null}</> },
    { key: 'req', header: 'Request', render: (j) => (j.requestId ? <Link to={`/requests/${j.requestId}`}>{j.reference ?? 'Request'}</Link> : '—') },
    { key: 'state', header: 'Status', render: (j) => <StateBadge state={j.state} label={JOB_STATE[j.state] ?? sentence(j.state)} /> },
    { key: 'tries', header: 'Attempts', numeric: true, render: (j) => `${j.attempts} of ${j.maxAttempts}` },
    { key: 'err', header: 'Last problem', render: (j) => (j.lastErrorCode ? sentence(j.lastErrorCode) : '—') },
    { key: 'when', header: 'Created', render: (j) => <>{formatDateTime(j.createdAt, zone)}{j.deliveredAt ? <><br /><span className="muted small">Delivered {formatDateTime(j.deliveredAt, zone)}</span></> : null}</> },
    { key: 'act', header: 'Actions', render: (j) => (j.canRetry ? <Button small onClick={() => { retry.reset(); setRetrying(j); }}>Retry</Button> : null) },
  ];
  return (
    <div className="stack">
      {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
      <QueryState query={query}>
        {(data) => (
          <div className="stack-s">
            {data.deliveryPaused ? <Banner tone="warning"><p>Delivery is paused for this company. Jobs are held until it is resumed in Company settings.</p></Banner> : null}
            <p className="muted small" role="status">
              Last 30 days: {Object.keys(data.counts).length === 0 ? 'no jobs' : Object.entries(data.counts).map(([s, n]) => `${JOB_STATE[s] ?? sentence(s)} ${formatNumber(n)}`).join(' · ')}
            </p>
            <div className="toolbar">
              <SelectField label="Status" value={state} placeholder="Any" onChange={(v) => set('state', v)} options={[{ value: 'problem', label: 'Any problem' }, ...options(JOB_STATE)]} />
              <SelectField label="Type" value={kind} placeholder="Any" onChange={(v) => set('kind', v)} options={options(JOB_KIND)} />
            </div>
            <DataTable caption="Outbound jobs" columns={columns} rows={data.jobs} rowKey={(j) => j.id} empty="No jobs match." attention={(j) => j.state === 'failed' || j.state === 'needs_review' || j.state === 'unknown'} />
            <div className="row row-between">
              <Button disabled={offset === 0} onClick={() => set('offset', String(Math.max(0, offset - JOB_PAGE)))}>Previous</Button>
              <span className="muted small">Showing {data.jobs.length === 0 ? 0 : offset + 1}–{offset + data.jobs.length}</span>
              <Button disabled={data.jobs.length < JOB_PAGE} onClick={() => set('offset', String(offset + JOB_PAGE))}>Next</Button>
            </div>
          </div>
        )}
      </QueryState>
      <ConfirmDialog
        open={retrying !== null} title="Retry job" confirmLabel="Retry" busy={retry.busy} error={retry.error}
        onClose={() => setRetrying(null)} onConfirm={() => { if (retrying) void retry.run(retrying); }}
      >
        <p>{retrying ? JOB_KIND[retrying.kind] ?? sentence(retrying.kind) : ''}{retrying?.reference ? ` for ${retrying.reference}` : ''} will be sent again. Only retry once you have checked it did not arrive the first time.</p>
      </ConfirmDialog>
    </div>
  );
}

// ---- page -----------------------------------------------------------------

export function Operations() {
  const { can } = useSession();
  const show = {
    mapping: can('mapping.read') || can('mapping.propose') || can('mapping.review'),
    recon: can('ticket.reconcile') || can('request.fulfil') || can('stock.read.detail'),
    alerts: can('jobs.read') || can('request.read.work') || can('request.read.queue') || can('stock.read.detail') || can('stock.reconcile'),
    jobs: can('jobs.read'),
  };
  const first = show.mapping ? '/operations' : show.recon ? '/operations/reconciliation' : show.alerts ? '/operations/alerts' : '/operations/jobs';
  const none = !show.mapping && !show.recon && !show.alerts && !show.jobs;
  const gate = (ok: boolean, element: ReactElement): ReactElement => (ok ? element : <Navigate to={first} replace />);
  if (none) return <><PageHeader title="Helpdesk and delivery" /><Banner tone="info"><p>You do not have access to any of these areas for this company.</p></Banner></>;
  return (
    <>
      <PageHeader title="Helpdesk and delivery">Where tickets for this company go, and anything that needs a person to check.</PageHeader>
      <Tabs label="Helpdesk and delivery" items={[
        { to: '/operations', label: 'Helpdesk destination', show: show.mapping, end: true },
        { to: '/operations/reconciliation', label: 'Reconciliation', show: show.recon },
        { to: '/operations/alerts', label: 'Alerts', show: show.alerts },
        { to: '/operations/jobs', label: 'Delivery jobs', show: show.jobs },
      ]} />
      <Routes>
        <Route index element={show.mapping ? <Mappings /> : <Navigate to={first} replace />} />
        <Route path="reconciliation" element={gate(show.recon, <Reconciliation />)} />
        <Route path="alerts" element={gate(show.alerts, <Alerts />)} />
        <Route path="jobs" element={gate(show.jobs, <Jobs />)} />
        <Route path="*" element={<Navigate to={first} replace />} />
      </Routes>
    </>
  );
}
