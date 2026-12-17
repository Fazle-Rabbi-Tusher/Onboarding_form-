// ICTechnology staff, on a request: the steps to complete it, what the person has in
// Microsoft 365 (looked up through CIPP), staff notes on them and how the company is set up.
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import type { CompanyBackup, PersonLookup } from '@shared/runbooks.ts';
import { ApiError, api } from '../../lib/api.ts';
import { describeError, formatDateTime } from '../../lib/format.ts';
import { useApi } from '../../lib/query.ts';
import { Badge, Banner, Button, Card, ConfirmDialog, DataTable, QueryState, useAction } from '../../ui/index.tsx';
import { StatusBadge, type RequestItem } from '../shared.tsx';
import { PersonDialog, backupsFor, coversText, type Person } from './Runbook.tsx';

interface Lookup {
  source: 'cipp' | 'sample';
  takenAt: string;
  takenBy: string;
  data: PersonLookup | null;
  error: string | null;
}

interface Plan {
  kindTitle: string;
  person: { name: string; email: string };
  canLookUp: boolean;
  lookupSource: 'cipp' | 'sample' | 'none';
  steps: Array<{ id: string; text: string; doneAt: string | null; doneBy: string | null }>;
  record: Person | null;
  backups: CompanyBackup[];
  setupNotes: string;
  lookup: Lookup | null;
}

const LOOKUP_ERRORS: Record<string, string> = {
  cipp_timeout: 'CIPP did not answer in time. Try again in a moment.',
  cipp_unreachable: 'CIPP could not be reached.',
  cipp_token_unreachable: 'Microsoft sign-in for the CIPP API could not be reached.',
  cipp_token_400: 'The CIPP API client was refused at sign-in. Check its ID, secret and scope.',
  cipp_token_401: 'The CIPP API client was refused at sign-in. Check its secret.',
  cipp_401: 'CIPP refused the API client. Check it is enabled in CIPP and has a role that can read users.',
  cipp_403: 'CIPP refused the API client. Check its role in CIPP, and that its IP address is allowed.',
  cipp_429: 'CIPP asked us to slow down. Try again in a minute.',
  cipp_bad_response: 'CIPP answered in a form the portal does not understand.',
};

export function formatBytes(bytes: number): string {
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

type Step = Plan['steps'][number];

/** One step. The tick shows at once; it is undone if saving fails. */
function StepRow({ step }: { step: Step }) {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<boolean | null>(null);
  const save = useAction(async (done: boolean) => {
    setPending(done);
    try {
      await api.post(`/admin/steps/${step.id}`, { done });
      await queryClient.invalidateQueries({ queryKey: ['api'] });
    } finally {
      setPending(null);
    }
  });
  const checked = pending ?? step.doneAt !== null;
  return (
    <li className={checked ? 'is-done' : undefined}>
      <input id={`step-${step.id}`} type="checkbox" checked={checked} disabled={save.busy}
        onChange={(event) => void save.run(event.target.checked)} />
      <label htmlFor={`step-${step.id}`} className="grow">
        {step.text}
        {step.doneAt && pending === null ? <>{' '}<span className="muted small">— {step.doneBy}, {formatDateTime(step.doneAt)}</span></> : null}
        {save.error ? <span className="err small"> Not saved: {describeError(save.error)}</span> : null}
      </label>
    </li>
  );
}

function StepsCard({ plan }: { plan: Plan }) {
  const done = plan.steps.filter((step) => step.doneAt).length;
  return (
    <Card title="How to complete it" actions={<Badge tone={done === plan.steps.length ? 'success' : 'warning'}>{done} of {plan.steps.length} done</Badge>}>
      <p className="muted">This company’s {plan.kindTitle.toLowerCase()} steps, with the backups that apply. Staff only.</p>
      <ul className="checklist steplist">
        {plan.steps.map((step) => <StepRow key={step.id} step={step} />)}
      </ul>
    </Card>
  );
}

function LookupDetails({ data }: { data: PersonLookup }) {
  if (!data.found) {
    return <Banner tone="warning"><p>No account with this address was found in the company’s Microsoft 365. Check the address, or set the tenant on the company page.</p></Banner>;
  }
  return (
    <div className="stack">
      <dl className="dl">
        <div className="dl-row"><dt>Account</dt><dd>{data.accountEnabled === null ? '—' : data.accountEnabled ? <Badge tone="success">Can sign in</Badge> : <Badge tone="neutral">Sign-in blocked</Badge>}</dd></div>
        <div className="dl-row"><dt>Name</dt><dd>{data.displayName ?? '—'}{data.userPrincipalName ? <span className="muted"> ({data.userPrincipalName})</span> : null}</dd></div>
        <div className="dl-row"><dt>Job</dt><dd>{[data.jobTitle, data.department].filter(Boolean).join(', ') || '—'}</dd></div>
        <div className="dl-row"><dt>Manager</dt><dd>{data.manager ? `${data.manager.name}${data.manager.email ? ` (${data.manager.email})` : ''}` : '—'}</dd></div>
        <div className="dl-row"><dt>Last sign-in</dt><dd>{data.lastSignIn ? formatDateTime(data.lastSignIn) : '—'}</dd></div>
        <div className="dl-row"><dt>Account created</dt><dd>{data.createdAt ? formatDateTime(data.createdAt) : '—'}</dd></div>
        <div className="dl-row"><dt>Licences</dt><dd>{data.licences.length > 0 ? data.licences.join(', ') : 'None'}</dd></div>
        <div className="dl-row"><dt>OneDrive</dt><dd>{data.oneDriveUsedBytes === null ? 'No OneDrive' : `${formatBytes(data.oneDriveUsedBytes)} used`}</dd></div>
      </dl>
      <DataTable
        caption={`Devices (${data.devices.length})`} rows={data.devices} rowKey={(row) => `${row.name}-${row.serial ?? ''}`} empty="No Intune-managed devices."
        columns={[
          { key: 'name', header: 'Device', render: (row) => row.name },
          { key: 'os', header: 'System', render: (row) => row.os },
          { key: 'serial', header: 'Serial', render: (row) => row.serial ?? '—' },
          { key: 'compliance', header: 'Compliance', render: (row) => <Badge tone={row.compliance === 'compliant' ? 'success' : 'warning'}>{row.compliance}</Badge> },
          { key: 'sync', header: 'Last check-in', render: (row) => (row.lastSync ? formatDateTime(row.lastSync) : '—') },
        ]}
      />
      <DataTable
        caption={`Groups and roles (${data.groups.length})`} rows={data.groups} rowKey={(row) => `${row.kind}-${row.name}`} empty="Not in any groups."
        columns={[
          { key: 'name', header: 'Name', render: (row) => row.name },
          { key: 'kind', header: 'Kind', render: (row) => (row.kind === 'Admin role' ? <Badge tone="danger">Admin role</Badge> : row.kind) },
        ]}
      />
      {data.missing.length > 0 ? <p className="muted">Could not read: {data.missing.join(', ')}. CIPP may not have permission for these in this tenant.</p> : null}
    </div>
  );
}

function LookupCard({ requestId, plan }: { requestId: string; plan: Plan }) {
  const queryClient = useQueryClient();
  const lookUp = useAction(async () => {
    await api.post(`/admin/requests/${requestId}/lookup`, {});
    await queryClient.invalidateQueries({ queryKey: ['api'] });
  });
  // The first time staff open a leaver, look them up straight away, before the account changes.
  const started = useRef(false);
  const available = plan.lookupSource !== 'none';
  useEffect(() => {
    if (available && !plan.lookup && !started.current) {
      started.current = true;
      void lookUp.run();
    }
  }, [available, plan.lookup, lookUp]);
  const lookup = plan.lookup;
  const title = `${plan.person.name || plan.person.email} in Microsoft 365`;
  return (
    <Card title={title} actions={available ? <Button small busy={lookUp.busy} onClick={() => void lookUp.run()}>{lookup ? 'Look up again' : 'Look up'}</Button> : undefined}>
      {!available ? <Banner tone="info"><p>Looking people up is not switched on. Connect CIPP to see their licences, groups, devices and OneDrive here (docs/OPERATIONS.md).</p></Banner> : null}
      {lookup ? (
        <p className="muted">
          {lookup.source === 'sample' ? <><Badge tone="warning">Sample data</Badge> Made-up details: this is the local test portal. </> : 'From CIPP. '}
          Looked up {formatDateTime(lookup.takenAt)} by {lookup.takenBy}.
        </p>
      ) : lookUp.busy ? <p className="muted" role="status">Looking up {plan.person.email}…</p> : null}
      {lookup?.error ? (
        <Banner tone="danger"><p>{LOOKUP_ERRORS[lookup.error] ?? `The lookup failed (${lookup.error}).`}{lookup.data ? ' Showing the details from the last lookup that worked.' : ''}</p></Banner>
      ) : null}
      {lookUp.error ? <Banner tone="danger"><p>{lookUp.error instanceof ApiError && lookUp.error.code === 'no_tenant' ? 'This company has no email domain or tenant to look in.' : describeError(lookUp.error)}</p></Banner> : null}
      {lookup?.data ? <LookupDetails data={lookup.data} /> : null}
    </Card>
  );
}

function PersonCard({ companyId, plan }: { companyId: string; plan: Plan }) {
  const [editing, setEditing] = useState(false);
  const covered = backupsFor(plan.backups, plan.record);
  const who = plan.person.name || plan.person.email;
  return (
    <Card title={`What we know about ${who}`} actions={plan.person.email ? <Button small onClick={() => setEditing(true)}>{plan.record ? 'Edit notes' : 'Add notes'}</Button> : undefined}>
      <dl className="dl">
        <div className="dl-row"><dt>Backed up by</dt><dd>
          {covered.length > 0
            ? <ul className="plain">{covered.map((b) => <li key={b.productId}><strong>{b.productName}</strong> ({coversText(b.covers)}){b.notes ? <span className="muted"> — {b.notes}</span> : null}</li>)}</ul>
            : plan.backups.length > 0 ? <Badge tone="warning">Not marked as covered by any backup</Badge> : <span className="muted">No backups recorded for this company</span>}
        </dd></div>
        <div className="dl-row"><dt>Staff notes</dt><dd>{plan.record?.notes ? <span className="pre">{plan.record.notes}</span> : <span className="muted">None yet</span>}</dd></div>
        {plan.record ? <div className="dl-row"><dt>Notes updated</dt><dd className="muted">{formatDateTime(plan.record.updatedAt)} by {plan.record.updatedBy}</dd></div> : null}
      </dl>
      {editing ? <PersonDialog companyId={companyId} person={plan.record} email={plan.person.email} backups={plan.backups} onClose={() => setEditing(false)} /> : null}
    </Card>
  );
}

function SetupCard({ companyId, companyName, plan }: { companyId: string; companyName: string; plan: Plan }) {
  return (
    <Card title={`How ${companyName} is set up`} actions={<Link to={`/admin/companies/${companyId}`}>Edit</Link>}>
      {plan.setupNotes ? <p className="pre">{plan.setupNotes}</p> : <p className="muted">No setup notes yet. Add them on the company page.</p>}
      {plan.backups.length > 0 ? (
        <p><strong>Backups:</strong> {plan.backups.map((b) => `${b.productName} (${coversText(b.covers)}; ${b.allUsers ? 'everyone' : 'some people'})`).join(' · ')}</p>
      ) : null}
    </Card>
  );
}

type RequestSummary = Pick<RequestItem, 'id' | 'companyId' | 'companyName' | 'status' | 'completedAt'> & { completedBy: string | null };

/** The engineer finishes the request here; done requests move to the Done list. */
function CompleteCard({ request, plan }: { request: RequestSummary; plan: Plan }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const left = plan.steps.filter((step) => !step.doneAt).length;
  const change = useAction(async (status: 'open' | 'done') => {
    await api.post(`/admin/requests/${request.id}/status`, { status });
    setConfirming(false);
    await queryClient.invalidateQueries({ queryKey: ['api'] });
  });
  const done = request.status === 'done';
  return (
    <Card title="Status" actions={<StatusBadge status={request.status} />}>
      {done ? (
        <p>Marked done {request.completedAt ? formatDateTime(request.completedAt) : ''}{request.completedBy ? ` by ${request.completedBy}` : ''}. It is in the Done list; {request.companyName} sees it as done.</p>
      ) : (
        <p className="muted">
          {plan.steps.length === 0 ? 'When the work is finished, mark the request as done.'
            : left === 0 ? 'Every step is ticked. Mark the request as done to move it to the Done list.'
            : `${left} of ${plan.steps.length} steps still to tick. Mark it as done when the work is finished.`}
        </p>
      )}
      {change.error && !confirming ? <Banner tone="danger"><p>{describeError(change.error)}</p></Banner> : null}
      <div className="row">
        {done
          ? <Button busy={change.busy} onClick={() => void change.run('open')}>Reopen</Button>
          : <Button variant="primary" busy={change.busy} onClick={() => (left > 0 ? setConfirming(true) : void change.run('done'))}>Mark as done</Button>}
      </div>
      <ConfirmDialog
        open={confirming} title="Mark as done with steps unticked?" confirmLabel="Mark as done" busy={change.busy} error={change.error}
        onConfirm={() => void change.run('done')} onClose={() => setConfirming(false)}
      >
        <p>{left} {left === 1 ? 'step is' : 'steps are'} not ticked. Mark the request as done anyway?</p>
      </ConfirmDialog>
    </Card>
  );
}

/** Staff-only cards on a request page. */
export function RequestPlan({ request }: { request: RequestSummary }) {
  const query = useApi<Plan>(`/admin/requests/${request.id}/plan`);
  const { id: requestId, companyId, companyName } = request;
  return (
    <QueryState query={query}>
      {(plan) => (
        <>
          <CompleteCard request={request} plan={plan} />
          {plan.steps.length > 0 ? <StepsCard plan={plan} /> : null}
          {plan.canLookUp ? <LookupCard requestId={requestId} plan={plan} /> : null}
          {plan.person.email || plan.person.name ? <PersonCard companyId={companyId} plan={plan} /> : null}
          <SetupCard companyId={companyId} companyName={companyName} plan={plan} />
        </>
      )}
    </QueryState>
  );
}
