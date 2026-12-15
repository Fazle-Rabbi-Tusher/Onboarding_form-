// The IC Technology operator workspace: work that is not inside one client company.
// Times here are shown in Sydney time because there is no company time zone to use.
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api.ts';
import { formatDateTime, formatNumber, sentence } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import {
  Badge, Banner, Button, Card, CheckField, ConfirmDialog, DataTable, Dialog, ErrorNote, PageHeader, QueryState,
  SelectField, StateBadge, TextField, useAction, type Column,
} from '../ui/index.tsx';
import { AuditBrowser, TIME_ZONES, WS_ZONE, fieldError, formatAge, useDebounced } from './workspace/common.tsx';

const when = (value: string | null | undefined): string => formatDateTime(value, WS_ZONE);

// ---------------------------------------------------------------------------
// Companies
// ---------------------------------------------------------------------------
interface CompanyRow {
  id: string;
  name: string;
  state: string;
  timeZone: string;
  ticketMode: string;
  deliveryPaused: boolean;
  createdAt: string;
}

interface CompanyPage {
  companies: CompanyRow[];
  total: number;
  limit: number;
  offset: number;
}

const PAGE = 25;

function AddCompany({ open, onClose }: { open: boolean; onClose(): void }) {
  const queryClient = useQueryClient();
  const [displayName, setDisplayName] = useState('');
  const [timeZone, setTimeZone] = useState('Australia/Sydney');
  const [prefix, setPrefix] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const create = useAction(async () => {
    const result = await api.post<{ id: string; name: string; state: string }>('/admin/companies', {
      displayName: displayName.trim(), timeZone, referencePrefix: prefix,
    });
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    setDone(result.name);
    setDisplayName('');
    setPrefix('');
  });
  const prefixOk = /^[A-Z]{2,6}$/.test(prefix);
  const close = (): void => {
    setDone(null);
    create.reset();
    onClose();
  };
  return (
    <Dialog
      open={open} title="Add a client company" onClose={close}
      footer={done ? <Button variant="primary" onClick={close}>Close</Button> : <>
        <Button onClick={close} disabled={create.busy}>Cancel</Button>
        <Button variant="primary" busy={create.busy} disabled={displayName.trim().length < 2 || !prefixOk} onClick={() => void create.run()}>Add company</Button>
      </>}
    >
      {done ? (
        <Banner tone="success" live title="Company added">
          <p>{done} was added in setup. Open it from the list to work through its setup checklist.</p>
        </Banner>
      ) : (
        <>
          <p>The company starts in <strong>setup</strong>. This only records its configuration in the portal; nothing is created in any client system. It cannot be activated until its setup checklist is complete.</p>
          <TextField label="Display name" required value={displayName} onChange={setDisplayName} maxLength={120} autoComplete="off" error={fieldError(create.error, 'displayName')} />
          <SelectField label="Time zone" required value={timeZone} onChange={setTimeZone} options={TIME_ZONES} help="Used for every date and effective time shown to this company." error={fieldError(create.error, 'timeZone')} />
          <TextField
            label="Reference prefix" required value={prefix} onChange={(v) => setPrefix(v.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 6))}
            className="short" autoComplete="off" help={`2 to 6 capital letters, used in request numbers such as ${prefix || 'ICT'}-0042.`}
            error={fieldError(create.error, 'referencePrefix') ?? (prefix && !prefixOk ? 'Use 2 to 6 capital letters.' : null)}
          />
          <ErrorNote error={create.error} />
        </>
      )}
    </Dialog>
  );
}

export function WorkspaceCompanies() {
  const session = useSession();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [adding, setAdding] = useState(false);
  const term = useDebounced(search.trim());
  const [lastTerm, setLastTerm] = useState(term);
  if (term !== lastTerm) {
    setLastTerm(term);
    setOffset(0);
  }
  const query = useApi<CompanyPage>('/admin/companies', { search: term || undefined, limit: PAGE, offset });
  const open = useAction(async (id: string) => {
    await session.selectCompany(id, 'control');
    void navigate('/company');
  });
  const columns: Column<CompanyRow>[] = [
    { key: 'name', header: 'Company', render: (c) => <strong>{c.name}</strong> },
    { key: 'state', header: 'State', render: (c) => <StateBadge state={c.state} /> },
    { key: 'tz', header: 'Time zone', render: (c) => c.timeZone },
    { key: 'ticket', header: 'Ticket mode', render: (c) => sentence(c.ticketMode) },
    { key: 'paused', header: 'Delivery', render: (c) => (c.deliveryPaused ? <Badge tone="warning">Paused</Badge> : 'Running') },
    { key: 'created', header: 'Created', render: (c) => <span className="nowrap">{when(c.createdAt)}</span> },
    { key: 'act', header: 'Action', render: (c) => <Button small busy={open.busy} onClick={() => void open.run(c.id)}>Open to configure<span className="sr-only"> {c.name}</span></Button> },
  ];
  return (
    <>
      <PageHeader
        title="Client companies"
        actions={session.canControl('control.company.register') ? <Button variant="primary" onClick={() => setAdding(true)}>Add a client company</Button> : undefined}
      >
        Find a client company and open it to review or change its configuration. Opening a company is recorded in the audit trail.
      </PageHeader>
      <div className="toolbar">
        <TextField label="Search by name" type="search" value={search} onChange={(v) => setSearch(v.slice(0, 80))} maxLength={80} autoComplete="off" />
      </div>
      <ErrorNote error={open.error} />
      <QueryState query={query}>
        {(data) => (
          <div className="stack-s">
            <DataTable caption="Client companies" columns={columns} rows={data.companies} rowKey={(c) => c.id} empty={term ? 'No companies match that search.' : 'No client companies yet.'} attention={(c) => c.deliveryPaused} />
            <div className="row row-between">
              <Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Previous</Button>
              <span className="muted small" role="status">
                {data.total === 0 ? 'No companies' : `Showing ${offset + 1}–${offset + data.companies.length} of ${formatNumber(data.total)}`}
              </span>
              <Button disabled={offset + data.companies.length >= data.total} onClick={() => setOffset(offset + PAGE)}>Next</Button>
            </div>
          </div>
        )}
      </QueryState>
      <AddCompany open={adding} onClose={() => setAdding(false)} />
    </>
  );
}

// ---------------------------------------------------------------------------
// Identity reviews
// ---------------------------------------------------------------------------
interface IdentityReview {
  bindingId: string;
  userId: string;
  displayName: string;
  email: string;
  requestedAt: string;
  recovery: boolean;
}

const CHANNELS = [
  { value: 'phone_on_file', label: 'Phone call to the number already on file' },
  { value: 'in_person', label: 'In person' },
  { value: 'video_verified', label: 'Video call with photo ID checked' },
];

function DecideIdentity({ review, onClose }: { review: IdentityReview; onClose(): void }) {
  const queryClient = useQueryClient();
  const [decision, setDecision] = useState<'approve' | 'reject'>('approve');
  const [channel, setChannel] = useState('');
  const [reference, setReference] = useState('');
  const decide = useAction(async () => {
    await api.post(`/admin/identity-reviews/${review.bindingId}/decide`, {
      decision, ...(decision === 'approve' ? { channel } : channel ? { channel } : {}), ...(reference.trim() ? { reference: reference.trim() } : {}),
    });
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    onClose();
  });
  return (
    <Dialog
      open title={`Review authenticator for ${review.displayName}`} onClose={onClose}
      footer={<>
        <Button onClick={onClose} disabled={decide.busy}>Cancel</Button>
        <Button variant={decision === 'approve' ? 'primary' : 'danger'} busy={decide.busy} disabled={decision === 'approve' && !channel} onClick={() => void decide.run()}>
          {decision === 'approve' ? 'Approve authenticator' : 'Reject authenticator'}
        </Button>
      </>}
    >
      <Banner tone="warning">
        <p>Approve only after you have checked, independently, that this person set up this authenticator themselves: call the number already on file, meet them, or verify them on video. Never approve because of an email or chat message asking you to.</p>
      </Banner>
      <p>{review.displayName} ({review.email}), requested {when(review.requestedAt)}{review.recovery ? ', as part of an account recovery' : ''}.</p>
      <SelectField label="Decision" value={decision} onChange={(v) => setDecision(v === 'reject' ? 'reject' : 'approve')} options={[{ value: 'approve', label: 'Approve' }, { value: 'reject', label: 'Reject' }]} />
      <SelectField label="How you verified the person" required={decision === 'approve'} value={channel} onChange={setChannel} options={CHANNELS} placeholder="Choose" error={fieldError(decide.error, 'channel')} />
      <TextField label="Reference (optional)" value={reference} onChange={setReference} maxLength={80} help="For example a call log or ticket number. Letters, numbers, spaces and . : # / - _ only." error={fieldError(decide.error, 'reference')} autoComplete="off" />
      <ErrorNote error={decide.error} />
    </Dialog>
  );
}

export function WorkspaceIdentity() {
  const query = useApi<{ reviews: IdentityReview[] }>('/admin/identity-reviews');
  const [current, setCurrent] = useState<IdentityReview | null>(null);
  const columns: Column<IdentityReview>[] = [
    { key: 'name', header: 'Operator', render: (r) => <>{r.displayName}<br /><span className="muted small">{r.email}</span></> },
    { key: 'when', header: 'Requested', render: (r) => <span className="nowrap">{when(r.requestedAt)}</span> },
    { key: 'why', header: 'Reason', render: (r) => (r.recovery ? <Badge tone="warning">Recovery</Badge> : 'First sign-in') },
    { key: 'act', header: 'Action', render: (r) => <Button small onClick={() => setCurrent(r)}>Review<span className="sr-only"> {r.displayName}</span></Button> },
  ];
  return (
    <>
      <PageHeader title="Identity reviews">
        New authenticators for IC Technology operators wait here until a different operator confirms them. Approval must follow an independent check by phone, in person or on video, never a request by email.
      </PageHeader>
      <QueryState query={query}>
        {(data) => <DataTable caption="Authenticators awaiting review" columns={columns} rows={data.reviews} rowKey={(r) => r.bindingId} empty="No authenticators are waiting for review." />}
      </QueryState>
      {current ? <DecideIdentity review={current} onClose={() => setCurrent(null)} /> : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Support grants
// ---------------------------------------------------------------------------
interface Grant {
  grantId: string;
  companyId: string;
  companyName: string;
  operator: string;
  mine: boolean;
  permissions: string[];
  reasonCode: string;
  reference: string | null;
  state: string;
  requestedAt: string;
  expiresAt: string;
}

const REASONS = [
  { value: 'stuck_request', label: 'A request is stuck' },
  { value: 'reconcile_ticket', label: 'Reconcile a helpdesk ticket' },
  { value: 'reconcile_stock', label: 'Reconcile licence stock' },
  { value: 'setup_assistance', label: 'Help with setup' },
  { value: 'incident_response', label: 'Incident response' },
];

const GRANTABLE: { value: string; label: string }[] = [
  { value: 'request.read.work', label: 'Read requests in the work queue' },
  { value: 'request.fulfil', label: 'Work on and complete requests' },
  { value: 'ticket.reconcile', label: 'Reconcile helpdesk tickets' },
  { value: 'stock.read.aggregate', label: 'See licence totals' },
  { value: 'stock.read.detail', label: 'See licence assignments' },
  { value: 'stock.reconcile', label: 'Reconcile licence stock' },
  { value: 'file.read.work', label: 'Open files attached to work' },
  { value: 'employee.read.work', label: 'Look up employees for work' },
  { value: 'jobs.read', label: 'See delivery jobs' },
  { value: 'jobs.manage', label: 'Retry or reconcile delivery jobs' },
  { value: 'catalogue.read', label: 'Read the catalogue' },
];
// The server allows at most 12 hours even though the gateway accepts up to 72.
const MAX_HOURS = 12;

function RequestGrant({ open, onClose }: { open: boolean; onClose(): void }) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const term = useDebounced(search.trim());
  const found = useApi<CompanyPage>(open && term.length >= 2 ? '/admin/companies' : null, { search: term, limit: 10, offset: 0 });
  const [companyId, setCompanyId] = useState('');
  const [reasonCode, setReasonCode] = useState('');
  const [reference, setReference] = useState('');
  const [hours, setHours] = useState('2');
  const [permissions, setPermissions] = useState<string[]>([]);
  const hoursNumber = Number.parseInt(hours, 10);
  const hoursOk = /^\d{1,2}$/.test(hours) && hoursNumber >= 1 && hoursNumber <= MAX_HOURS;
  const submit = useAction(async () => {
    await api.post('/admin/grants', { companyId, reasonCode, reference: reference.trim(), hours: hoursNumber, permissions });
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    setCompanyId('');
    setSearch('');
    setReasonCode('');
    setReference('');
    setPermissions([]);
    onClose();
  });
  const active = (found.data?.companies ?? []).filter((c) => c.state === 'active');
  const ready = companyId && reasonCode && reference.trim() && hoursOk && permissions.length > 0;
  return (
    <Dialog
      open={open} title="Request support access" onClose={onClose} wide
      footer={<>
        <Button onClick={onClose} disabled={submit.busy}>Cancel</Button>
        <Button variant="primary" busy={submit.busy} disabled={!ready} onClick={() => void submit.run()}>Request access</Button>
      </>}
    >
      <p>Support access is limited to one active company and the permissions you choose. A different operator must approve it, it ends automatically when the time runs out, and every use is recorded in the audit trail.</p>
      <TextField label="Find the company" type="search" value={search} onChange={(v) => setSearch(v.slice(0, 80))} help="Type at least two letters of the name." autoComplete="off" />
      {term.length >= 2 ? (
        found.isPending ? <p className="muted small">Searching…</p> : (
          <SelectField label="Company" required value={companyId} onChange={setCompanyId} placeholder={active.length ? 'Choose a company' : 'No active company matches'} options={active.map((c) => ({ value: c.id, label: c.name }))} error={fieldError(submit.error, 'companyId')} />
        )
      ) : null}
      <SelectField label="Reason" required value={reasonCode} onChange={setReasonCode} placeholder="Choose" options={REASONS} error={fieldError(submit.error, 'reasonCode')} />
      <TextField label="Reference" required value={reference} onChange={setReference} maxLength={80} help="The ticket or incident this is for." autoComplete="off" error={fieldError(submit.error, 'reference')} />
      <TextField label="Hours of access" required type="number" min={1} max={MAX_HOURS} value={hours} onChange={setHours} className="short" help={`Between 1 and ${MAX_HOURS} hours.`} error={fieldError(submit.error, 'hours') ?? (hours && !hoursOk ? `Enter 1 to ${MAX_HOURS}.` : null)} />
      <fieldset className="stack-s">
        <legend>Permissions</legend>
        {fieldError(submit.error, 'permissions') ? <p className="err">{fieldError(submit.error, 'permissions')}</p> : null}
        {GRANTABLE.map((p) => (
          <CheckField key={p.value} label={p.label} help={p.value} checked={permissions.includes(p.value)}
            onChange={(on) => setPermissions((list) => (on ? [...list, p.value] : list.filter((x) => x !== p.value)))} />
        ))}
      </fieldset>
      <ErrorNote error={submit.error} />
    </Dialog>
  );
}

export function WorkspaceGrants() {
  const session = useSession();
  const queryClient = useQueryClient();
  const query = useApi<{ grants: Grant[] }>('/admin/grants');
  const [requesting, setRequesting] = useState(false);
  const [review, setReview] = useState<{ grant: Grant; decision: 'approve' | 'reject' } | null>(null);
  const decide = useAction(async () => {
    if (!review) return;
    await api.post(`/admin/grants/${review.grant.grantId}/review`, { decision: review.decision });
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    setReview(null);
  });
  const [revoking, setRevoking] = useState<Grant | null>(null);
  const revoke = useAction(async () => {
    if (!revoking) return;
    await api.post(`/admin/grants/${revoking.grantId}/revoke`, {});
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    setRevoking(null);
  });
  const canReview = session.canControl('control.grant.review');
  const columns: Column<Grant>[] = [
    { key: 'company', header: 'Company', render: (g) => g.companyName },
    { key: 'op', header: 'Operator', render: (g) => <>{g.operator}{g.mine ? <span className="muted small"> (you)</span> : null}</> },
    { key: 'reason', header: 'Reason', render: (g) => <>{REASONS.find((r) => r.value === g.reasonCode)?.label ?? sentence(g.reasonCode)}{g.reference ? <><br /><span className="muted small">{g.reference}</span></> : null}</> },
    { key: 'perms', header: 'Permissions', render: (g) => <span className="small">{g.permissions.join(', ')}</span> },
    { key: 'state', header: 'State', render: (g) => <StateBadge state={g.state === 'requested' ? 'pending' : g.state} label={sentence(g.state)} /> },
    { key: 'times', header: 'Requested / ends', render: (g) => <span className="small nowrap">{when(g.requestedAt)}<br />{when(g.expiresAt)}</span> },
    {
      key: 'act', header: 'Action', render: (g) => (g.state === 'requested' && canReview && !g.mine ? (
        <span className="row">
          <Button small variant="primary" onClick={() => setReview({ grant: g, decision: 'approve' })}>Approve</Button>
          <Button small variant="danger" onClick={() => setReview({ grant: g, decision: 'reject' })}>Reject</Button>
        </span>
      ) : g.state === 'requested' && g.mine ? <span className="muted small">Waiting for another operator</span>
        : g.state === 'approved' && canReview ? (
          <Button small variant="danger" onClick={() => setRevoking(g)}>Revoke<span className="sr-only"> access to {g.companyName} for {g.operator}</span></Button>
        ) : null),
    },
  ];
  return (
    <>
      <PageHeader
        title="Support grants"
        actions={session.canControl('control.grant.request') ? <Button variant="primary" onClick={() => setRequesting(true)}>Request support access</Button> : undefined}
      >
        Time-limited access to one client company for a stated reason. Grants are scoped to the chosen permissions, approved by a different operator, expire automatically and are audited. The last seven days are shown.
      </PageHeader>
      <QueryState query={query}>
        {(data) => <DataTable caption="Support grants" columns={columns} rows={data.grants} rowKey={(g) => g.grantId} empty="No support grants in the last seven days." attention={(g) => g.state === 'requested' && !g.mine && canReview} />}
      </QueryState>
      <RequestGrant open={requesting} onClose={() => setRequesting(false)} />
      <ConfirmDialog
        open={review !== null} title={review?.decision === 'approve' ? 'Approve support access' : 'Reject support access'}
        confirmLabel={review?.decision === 'approve' ? 'Approve' : 'Reject'} danger={review?.decision === 'reject'}
        busy={decide.busy} error={decide.error} onConfirm={() => void decide.run()} onClose={() => { decide.reset(); setReview(null); }}
      >
        {review ? (
          <p>{review.grant.operator} asked for access to {review.grant.companyName} until {when(review.grant.expiresAt)} with: {review.grant.permissions.join(', ')}. Confirm the reason and reference match real work before approving.</p>
        ) : null}
      </ConfirmDialog>
      <ConfirmDialog
        open={revoking !== null} title="Revoke support access" confirmLabel="Revoke access" danger
        busy={revoke.busy} error={revoke.error} onConfirm={() => void revoke.run()} onClose={() => { revoke.reset(); setRevoking(null); }}
      >
        {revoking ? (
          <p>{revoking.operator} will lose access to {revoking.companyName} now instead of at {when(revoking.expiresAt)}. Any session using this grant is signed out at once. This cannot be undone; a new grant would need a fresh request and approval.</p>
        ) : null}
        <p className="muted small">You may be asked for a fresh authenticator code.</p>
      </ConfirmDialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// Operators
// ---------------------------------------------------------------------------
interface Operator {
  userId: string;
  displayName: string;
  email: string;
  state: string;
  me: boolean;
  binding: string;
  permissions: string[];
}

interface Proposal {
  id: string;
  email: string;
  displayName: string;
  state: string;
  permissions: string[];
  proposedBy: string | null;
  proposedByMe: boolean;
  proposedAt: string;
  expiresAt: string;
}

interface OperatorData {
  operators: Operator[];
  proposals: Proposal[];
  catalogue: { permission: string; description: string }[] | null;
}

function ProposeOperator({ open, onClose, catalogue }: { open: boolean; onClose(): void; catalogue: OperatorData['catalogue'] }) {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [permissions, setPermissions] = useState<string[]>([]);
  const submit = useAction(async () => {
    await api.post('/admin/operators', { email: email.trim(), displayName: displayName.trim(), permissions });
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    setEmail('');
    setDisplayName('');
    setPermissions([]);
    onClose();
  });
  return (
    <Dialog
      open={open} title="Propose an operator" onClose={onClose} wide
      footer={<>
        <Button onClick={onClose} disabled={submit.busy}>Cancel</Button>
        <Button variant="primary" busy={submit.busy} disabled={!email.includes('@') || displayName.trim().length < 2 || permissions.length === 0} onClick={() => void submit.run()}>Send for review</Button>
      </>}
    >
      <p>A different operator must approve this proposal before it takes effect. Proposing a change to your own access is not allowed. Give only the permissions this person needs.</p>
      <TextField label="Work email" type="email" required value={email} onChange={setEmail} maxLength={254} autoComplete="off" error={fieldError(submit.error, 'email')} />
      <TextField label="Display name" required value={displayName} onChange={setDisplayName} maxLength={120} autoComplete="off" error={fieldError(submit.error, 'displayName')} />
      <fieldset className="stack-s">
        <legend>Permissions</legend>
        {fieldError(submit.error, 'permissions') ? <p className="err">{fieldError(submit.error, 'permissions')}</p> : null}
        {(catalogue ?? []).map((p) => (
          <CheckField key={p.permission} label={p.description} help={p.permission} checked={permissions.includes(p.permission)}
            onChange={(on) => setPermissions((list) => (on ? [...list, p.permission] : list.filter((x) => x !== p.permission)))} />
        ))}
      </fieldset>
      <ErrorNote error={submit.error} />
    </Dialog>
  );
}

export function WorkspaceOperators() {
  const queryClient = useQueryClient();
  const query = useApi<OperatorData>('/admin/operators');
  const [proposing, setProposing] = useState(false);
  const [review, setReview] = useState<{ proposal: Proposal; decision: 'approve' | 'reject' } | null>(null);
  const [disabling, setDisabling] = useState<Operator | null>(null);
  const decide = useAction(async () => {
    if (!review) return;
    await api.post(`/admin/operators/proposals/${review.proposal.id}/review`, { decision: review.decision });
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    setReview(null);
  });
  const disable = useAction(async () => {
    if (!disabling) return;
    await api.post(`/admin/operators/${disabling.userId}/disable`, {});
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    setDisabling(null);
  });
  const operatorColumns: Column<Operator>[] = [
    { key: 'name', header: 'Operator', render: (o) => <>{o.displayName}{o.me ? <span className="muted small"> (you)</span> : null}<br /><span className="muted small">{o.email}</span></> },
    { key: 'state', header: 'State', render: (o) => <StateBadge state={o.state} /> },
    { key: 'binding', header: 'Authenticator', render: (o) => <StateBadge state={o.binding === 'approved' ? 'verified' : o.binding} label={o.binding === 'approved' ? 'Approved' : o.binding === 'none' ? 'Not set up' : 'Awaiting review'} /> },
    { key: 'perms', header: 'Permissions', render: (o) => <span className="small">{o.permissions.map((p) => p.replace(/^control\./, '')).join(', ') || '—'}</span> },
    { key: 'act', header: 'Action', render: (o) => (o.state === 'active' && !o.me ? <Button small variant="danger" onClick={() => setDisabling(o)}>Disable<span className="sr-only"> {o.displayName}</span></Button> : null) },
  ];
  const proposalColumns: Column<Proposal>[] = [
    { key: 'name', header: 'Proposed operator', render: (p) => <>{p.displayName}<br /><span className="muted small">{p.email}</span></> },
    { key: 'perms', header: 'Permissions', render: (p) => <span className="small">{p.permissions.map((x) => x.replace(/^control\./, '')).join(', ')}</span> },
    { key: 'by', header: 'Proposed by', render: (p) => <>{p.proposedBy ?? '—'}{p.proposedByMe ? <span className="muted small"> (you)</span> : null}<br /><span className="muted small nowrap">{when(p.proposedAt)}</span></> },
    { key: 'state', header: 'State', render: (p) => <StateBadge state={p.state} label={p.state === 'pending_identity' ? 'Preparing sign-in' : 'Awaiting review'} /> },
    { key: 'expires', header: 'Expires', render: (p) => <span className="nowrap">{when(p.expiresAt)}</span> },
    {
      key: 'act', header: 'Action', render: (p) => (p.proposedByMe ? <span className="muted small">Another operator must review</span> : p.state === 'pending_review' ? (
        <span className="row">
          <Button small variant="primary" onClick={() => setReview({ proposal: p, decision: 'approve' })}>Approve</Button>
          <Button small variant="danger" onClick={() => setReview({ proposal: p, decision: 'reject' })}>Reject</Button>
        </span>
      ) : null),
    },
  ];
  return (
    <>
      <PageHeader title="Operators" actions={<Button variant="primary" onClick={() => setProposing(true)}>Propose an operator</Button>}>
        IC Technology staff who can work in this workspace. Every new operator and every permission change needs two people: one proposes, a different operator approves. Disabling takes effect at once.
      </PageHeader>
      <QueryState query={query}>
        {(data) => (
          <>
            <Card title="Open proposals">
              <DataTable caption="Open operator proposals" columns={proposalColumns} rows={data.proposals} rowKey={(p) => p.id} empty="No proposals are waiting." attention={(p) => !p.proposedByMe && p.state === 'pending_review'} />
            </Card>
            <Card title="Operators">
              <DataTable caption="Operators" columns={operatorColumns} rows={data.operators} rowKey={(o) => o.userId} />
            </Card>
            <ProposeOperator open={proposing} onClose={() => setProposing(false)} catalogue={data.catalogue} />
          </>
        )}
      </QueryState>
      <ConfirmDialog
        open={review !== null} title={review?.decision === 'approve' ? 'Approve operator proposal' : 'Reject operator proposal'}
        confirmLabel={review?.decision === 'approve' ? 'Approve' : 'Reject'} danger={review?.decision === 'reject'}
        busy={decide.busy} error={decide.error} onConfirm={() => void decide.run()} onClose={() => { decide.reset(); setReview(null); }}
      >
        {review ? <p>{review.proposal.displayName} ({review.proposal.email}) with: {review.proposal.permissions.join(', ')}. Approve only if you have confirmed this person and this access are expected.</p> : null}
      </ConfirmDialog>
      <ConfirmDialog
        open={disabling !== null} title="Disable operator" confirmLabel="Disable operator" danger
        busy={disable.busy} error={disable.error} onConfirm={() => void disable.run()} onClose={() => { disable.reset(); setDisabling(null); }}
      >
        {disabling ? <p>{disabling.displayName} will be signed out and lose workspace access at once. Their support grants are revoked and their open proposals withdrawn.</p> : null}
      </ConfirmDialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------
interface Worker {
  name: string;
  runs: number;
  stale: boolean;
  outboundMode: string;
  lastErrorCode: string | null;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
}

interface QueueRow {
  companyId: string;
  name: string;
  pending: number;
  claimed: number;
  problem: number;
  oldestPendingSeconds: number | null;
  deliveryPaused: boolean;
}

interface JobsData {
  workers: Worker[];
  companies: QueueRow[];
  urgentAlerts: number;
  serverTime: string;
}

export function WorkspaceJobs() {
  const query = useApi<JobsData>('/admin/jobs', undefined, { refetchInterval: 30_000 });
  const workerColumns: Column<Worker>[] = [
    { key: 'name', header: 'Worker', render: (w) => <>{sentence(w.name)} {w.stale ? <Badge tone="warning">Stale</Badge> : null}</> },
    { key: 'started', header: 'Last started', render: (w) => <span className="nowrap">{when(w.lastStartedAt)}</span> },
    { key: 'finished', header: 'Last finished', render: (w) => <span className="nowrap">{when(w.lastFinishedAt)}</span> },
    { key: 'runs', header: 'Runs', numeric: true, render: (w) => formatNumber(w.runs) },
    { key: 'mode', header: 'Outbound mode', render: (w) => sentence(w.outboundMode) },
    { key: 'err', header: 'Last error', render: (w) => (w.lastErrorCode ? <code>{w.lastErrorCode}</code> : 'None') },
  ];
  const queueColumns: Column<QueueRow>[] = [
    { key: 'name', header: 'Company', render: (q) => q.name },
    { key: 'pending', header: 'Pending', numeric: true, render: (q) => formatNumber(q.pending) },
    { key: 'claimed', header: 'Claimed', numeric: true, render: (q) => formatNumber(q.claimed) },
    { key: 'problem', header: 'Problem', numeric: true, render: (q) => (q.problem > 0 ? <Badge tone="danger">{formatNumber(q.problem)}</Badge> : '0') },
    { key: 'age', header: 'Oldest pending', render: (q) => formatAge(q.oldestPendingSeconds) },
    { key: 'paused', header: 'Delivery', render: (q) => (q.deliveryPaused ? <Badge tone="warning">Paused</Badge> : 'Running') },
  ];
  return (
    <>
      <PageHeader title="Jobs and delivery">Background workers and the helpdesk delivery queue for each company. Counts only; no request content is shown. Refreshes every 30 seconds.</PageHeader>
      <QueryState query={query}>
        {(data) => (
          <>
            {data.workers.some((w) => w.outboundMode === 'mock') ? (
              <Banner tone="info"><p>Outbound delivery is simulated. No email or helpdesk ticket leaves this environment.</p></Banner>
            ) : null}
            {data.urgentAlerts > 0 ? (
              <Banner tone="danger" title="Urgent alerts open"><p>{formatNumber(data.urgentAlerts)} urgent alert{data.urgentAlerts === 1 ? ' is' : 's are'} open.</p></Banner>
            ) : <p className="muted small">No urgent alerts are open.</p>}
            {data.workers.some((w) => w.stale) ? (
              <Banner tone="warning" live><p>At least one worker has not run recently. Check the scheduler before relying on delivery times.</p></Banner>
            ) : null}
            <Card title="Workers">
              <DataTable caption="Background workers" columns={workerColumns} rows={data.workers} rowKey={(w) => w.name} attention={(w) => w.stale || Boolean(w.lastErrorCode)} />
            </Card>
            <Card title="Delivery queue by company">
              <DataTable caption="Delivery queue by company" columns={queueColumns} rows={data.companies} rowKey={(q) => q.companyId} empty="Nothing is queued." attention={(q) => q.problem > 0 || q.deliveryPaused} />
            </Card>
            <p className="muted small" role="status">Last checked {when(data.serverTime)}.</p>
          </>
        )}
      </QueryState>
    </>
  );
}

// ---------------------------------------------------------------------------
// Workspace audit
// ---------------------------------------------------------------------------
export function WorkspaceAudit() {
  const [search, setSearch] = useState('');
  const term = useDebounced(search.trim());
  const companies = useApi<CompanyPage>('/admin/companies', { search: term || undefined, limit: 50, offset: 0 });
  const [companyId, setCompanyId] = useState('');
  const [actionDraft, setActionDraft] = useState('');
  const [action, setAction] = useState('');
  const [result, setResult] = useState('');
  const names = new Map((companies.data?.companies ?? []).map((c) => [c.id, c.name] as const));
  const query = { companyId: companyId || undefined, action: action || undefined, result: result || undefined, limit: 50 };
  const actionOk = actionDraft === '' || /^[a-z_.]{2,60}$/.test(actionDraft);
  return (
    <>
      <PageHeader title="Workspace audit">
        Audit events across client companies and the workspace itself, newest first. Details are redacted; no request answers are shown. Times are Sydney time.
      </PageHeader>
      <form className="toolbar" onSubmit={(event) => {
        event.preventDefault();
        if (actionOk) setAction(actionDraft.trim());
      }}>
        <TextField label="Find company" type="search" value={search} onChange={(v) => setSearch(v.slice(0, 80))} autoComplete="off" />
        <SelectField label="Company" value={companyId} onChange={setCompanyId} placeholder="All companies and workspace" options={[...names].map(([value, label]) => ({ value, label }))} />
        <TextField label="Action starts with" value={actionDraft} onChange={(v) => setActionDraft(v.toLowerCase())} maxLength={60} autoComplete="off" error={actionOk ? null : 'Use lower-case letters, dots and underscores.'} />
        <SelectField label="Result" value={result} onChange={setResult} placeholder="Any" options={[{ value: 'success', label: 'Success' }, { value: 'denied', label: 'Denied' }, { value: 'failed', label: 'Failed' }]} />
        <Button type="submit">Apply</Button>
      </form>
      <AuditBrowser key={JSON.stringify(query)} path="/admin/audit" query={query} timeZone={WS_ZONE} companyNames={names} />
    </>
  );
}
