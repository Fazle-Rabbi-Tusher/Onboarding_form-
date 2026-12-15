// Task verification, helpdesk ticket reconciliation and attachments for one request.
import { useRef, useState } from 'react';
import { api, saveFile } from '../../lib/api.ts';
import { TICKET_LABEL, formatDateTime, sentence } from '../../lib/format.ts';
import { useSession } from '../../lib/session.tsx';
import {
  Badge, Banner, Button, Card, CheckField, ConfirmDialog, DataTable, Dialog, SelectField, StateBadge, TextAreaField, TextField, type Column,
} from '../../ui/index.tsx';
import { ActionError, EmployeePicker, Meter, fieldErrors, useCommand, useIntentKey, type EmployeeHit } from './common.tsx';
import type { Can, RequestDetailData, RequestFile, Task } from './requestTypes.ts';

const EVIDENCE_KINDS = ['licence_assign', 'licence_release', 'handover', 'procurement', 'corrective'];
const EVIDENCE_PATTERN = /^[A-Za-z0-9 _.:#/-]{1,80}$/;

const TASK_KIND: Record<string, string> = {
  checklist: 'Checklist', licence_assign: 'Assign licence', licence_release: 'Release licence', handover: 'Handover',
  triage: 'Identify the person', procurement: 'Procurement', corrective: 'Corrective work',
};

export function needsEvidence(task: Task): boolean {
  return task.code !== 'portal.access' && (EVIDENCE_KINDS.includes(task.kind) || task.timing === 'at_effective');
}

function VerifyDialog({ requestId, task, onClose }: { requestId: string; task: Task; onClose(): void }) {
  const triage = task.kind === 'triage';
  const [outcome, setOutcome] = useState('done');
  const [note, setNote] = useState('');
  const [evidenceRef, setEvidenceRef] = useState('');
  const [employee, setEmployee] = useState<EmployeeHit | null>(null);
  const [problem, setProblem] = useState<Record<string, string>>({});
  const intent = useIntentKey();
  const save = useCommand(async () => {
    const issues: Record<string, string> = {};
    const text = note.trim();
    const ref = evidenceRef.trim();
    if (outcome !== 'done' && !text) issues.note = 'Explain why in a note.';
    if (outcome === 'done' && needsEvidence(task) && !text && !ref) issues.note = 'This step needs evidence: add a note or an evidence reference.';
    if (ref && !EVIDENCE_PATTERN.test(ref)) issues.evidenceRef = 'Use letters, numbers, spaces and . _ : # / - only (80 at most).';
    if (triage && !employee) issues.employee = 'Choose the person this request is about.';
    setProblem(issues);
    if (Object.keys(issues).length > 0) return false;
    const payload = {
      taskId: task.id, outcome: triage ? 'done' : outcome, expectedVersion: task.version,
      ...(text ? { note: text } : {}), ...(ref ? { evidenceRef: ref } : {}), ...(triage && employee ? { employeeId: employee.id } : {}),
    };
    await api.post(`/requests/${requestId}/verify-task`, payload, { key: intent.keyFor(payload) });
    intent.clear();
    onClose();
    return true;
  });
  const server = fieldErrors(save.error);
  if (server.evidence_required) server.note = 'This step needs evidence: add a note or an evidence reference.';
  return (
    <Dialog open title={`Record outcome: ${task.label}`} onClose={onClose} footer={<>
      <Button onClick={onClose} disabled={save.busy}>Cancel</Button>
      <Button variant="primary" busy={save.busy} onClick={() => void save.run()}>Record outcome</Button>
    </>}>
      <p className="muted">Record only what has actually been done and checked. The portal does not change any account itself.</p>
      {triage ? (
        <>
          <p>Choose the directory entry for the person this request is about.</p>
          <EmployeePicker label="Employee" chosen={employee} onChoose={setEmployee} disabled={save.busy} />
          {problem.employee || server.employeeId ? <p className="err">{problem.employee ?? 'That person cannot be chosen for this request.'}</p> : null}
        </>
      ) : (
        <SelectField label="Outcome" value={outcome} onChange={setOutcome} options={[
          { value: 'done', label: 'Done and checked' },
          { value: 'not_applicable', label: 'Not applicable' },
          { value: 'exception', label: 'Exception: could not be done as asked' },
        ]} help={outcome === 'exception' ? 'An exception needs an independent sign-off before the request can be completed.' : undefined} />
      )}
      <TextAreaField
        label="Note" value={note} onChange={setNote} maxLength={500} required={outcome !== 'done' || needsEvidence(task)}
        help={needsEvidence(task) && outcome === 'done' ? 'Evidence is required for this step: a note, an evidence reference, or both.' : 'Up to 500 characters.'}
        error={problem.note ?? server.note}
      />
      <TextField label="Evidence reference" help="For example a ticket note number or change reference." value={evidenceRef} onChange={setEvidenceRef} maxLength={80} error={problem.evidenceRef ?? server.evidenceRef} autoComplete="off" />
      <ActionError error={save.error && !server.note && !server.evidenceRef ? save.error : null} />
    </Dialog>
  );
}

export function TaskCard({ data }: { data: RequestDetailData }) {
  const session = useSession();
  const zone = session.me?.company?.timeZone;
  const [verifying, setVerifying] = useState<Task | null>(null);
  const [signing, setSigning] = useState<Task | null>(null);
  const { can, request, taskSummary } = data;
  const signoff = useCommand(async (task: Task) => {
    await api.post(`/requests/${request.id}/task-signoff`, { taskId: task.id });
    setSigning(null);
  });
  const canSign = can.work || can.decide || can.cancelReview;
  const tasks = data.tasks ?? [];
  const columns: Column<Task>[] = [
    { key: 'task', header: 'Task', render: (task) => (
      <span>
        {task.label}
        <span className="muted small"> · {TASK_KIND[task.kind] ?? sentence(task.kind)}{task.timing === 'at_effective' ? ' · at the effective time' : ''}</span>
      </span>
    ) },
    { key: 'state', header: 'Status', render: (task) => (
      <span className="row">
        <StateBadge state={task.state} />
        {task.blockedReason ? <span className="small muted">{sentence(task.blockedReason)}</span> : null}
        {task.state === 'exception' ? (task.signedOffBy ? <Badge tone="success">Signed off by {task.signedOffBy}</Badge> : <Badge tone="warning">Needs sign-off</Badge>) : null}
      </span>
    ) },
    { key: 'evidence', header: 'Evidence', render: (task) => (
      task.resolvedAt ? (
        <span className="small">
          {task.evidenceNote ? <span className="pre">{task.evidenceNote}</span> : null}
          {task.evidenceRef ? <span className="mono"> Ref {task.evidenceRef}</span> : null}
          <span className="muted"> · {task.resolvedBySystem ? 'Recorded by the portal' : task.resolvedBy ?? '—'}, {formatDateTime(task.resolvedAt, zone)}</span>
        </span>
      ) : '—'
    ) },
    { key: 'act', header: 'Action', render: (task) => {
      if (can.work && (task.state === 'pending' || task.state === 'blocked')) {
        return <Button small onClick={() => setVerifying(task)}>Record<span className="sr-only"> outcome for {task.label}</span></Button>;
      }
      if (canSign && !task.signedOffBy && (task.state === 'exception' || (task.kind === 'corrective' && task.state === 'done'))) {
        return <Button small onClick={() => setSigning(task)}>Sign off<span className="sr-only"> {task.label}</span></Button>;
      }
      return null;
    } },
  ];
  return (
    <Card title="Work progress">
      <p>
        <strong>{taskSummary.done} of {taskSummary.total}</strong> task{taskSummary.total === 1 ? '' : 's'} have a verified outcome
        {taskSummary.open > 0 ? ` · ${taskSummary.open} open` : ''}.
      </p>
      <Meter value={taskSummary.done} total={taskSummary.total} label={`${taskSummary.done} of ${taskSummary.total} tasks done`} tone="progress" />
      {data.tasks ? <DataTable caption="Tasks" columns={columns} rows={tasks} rowKey={(task) => task.id} empty="No tasks yet. Tasks are created when the request is approved." attention={(task) => task.state === 'blocked' || (task.state === 'exception' && !task.signedOffBy)} /> : null}
      <ActionError error={signoff.error && !signing ? signoff.error : null} />
      {verifying ? <VerifyDialog requestId={request.id} task={verifying} onClose={() => setVerifying(null)} /> : null}
      <ConfirmDialog
        open={signing !== null} title="Sign off this exception" confirmLabel="Sign off" busy={signoff.busy}
        onConfirm={() => {
          if (signing) void signoff.run(signing);
        }}
        onClose={() => {
          setSigning(null);
          signoff.reset();
        }}
      >
        <p>You confirm you have reviewed <strong>{signing?.label}</strong> and accept the recorded outcome. Someone other than the person who recorded it must sign off.</p>
        {signing?.evidenceNote ? <p className="pre">{signing.evidenceNote}</p> : null}
        <ActionError error={signoff.error} />
      </ConfirmDialog>
    </Card>
  );
}

const RECONCILE_STATES = ['failed', 'needs_review', 'sent_unconfirmed'];

export function TicketCard({ data }: { data: RequestDetailData }) {
  const { ticket, can, request } = data;
  const [externalRef, setExternalRef] = useState('');
  const [linkEvidence, setLinkEvidence] = useState('');
  const [confirmNoTicket, setConfirmNoTicket] = useState(false);
  const [retryEvidence, setRetryEvidence] = useState('');
  const linkIntent = useIntentKey();
  const retryIntent = useIntentKey();
  const link = useCommand(async () => {
    const payload = { externalRef: externalRef.trim(), evidenceRef: linkEvidence.trim() };
    await api.post(`/requests/${request.id}/ticket/link`, payload, { key: linkIntent.keyFor(payload) });
    linkIntent.clear();
    setExternalRef('');
    setLinkEvidence('');
  });
  const retry = useCommand(async () => {
    const payload = { confirmNoTicket, ...(retryEvidence.trim() ? { evidenceRef: retryEvidence.trim() } : {}) };
    await api.post(`/requests/${request.id}/ticket/retry`, payload, { key: retryIntent.keyFor(payload) });
    retryIntent.clear();
    setConfirmNoTicket(false);
    setRetryEvidence('');
  });
  const linkErrors = fieldErrors(link.error);
  const retryErrors = fieldErrors(retry.error);
  const reconcile = can.reconcileTicket && RECONCILE_STATES.includes(ticket.state);
  return (
    <Card title="Helpdesk ticket">
      <dl className="dl">
        <div className="dl-row"><dt>Status</dt><dd><StateBadge state={ticket.state} label={TICKET_LABEL[ticket.state] ?? sentence(ticket.state)} /></dd></div>
        <div className="dl-row"><dt>Ticket reference</dt><dd>{ticket.externalRef ?? '—'}</dd></div>
        <div className="dl-row"><dt>Delivery</dt><dd>{sentence(ticket.mode)}{ticket.adapter ? ` (${sentence(ticket.adapter)})` : ''}</dd></div>
      </dl>
      {ticket.pendingMarker ? <Banner tone="warning" title="Pending approval · Do not action"><p>The helpdesk ticket is marked as pending approval. Nothing should be actioned from it until this request is approved.</p></Banner> : null}
      {reconcile ? (
        <div className="stack">
          <Banner tone="warning" title="Check the helpdesk before doing anything">
            <p>
              {ticket.state === 'sent_unconfirmed'
                ? 'The ticket was sent but the helpdesk never confirmed it, so it may or may not exist.'
                : 'Delivery to the helpdesk did not complete normally.'}{' '}
              Search the helpdesk for this request ({request.reference}) first. If a ticket exists, link it. Only send again once you have confirmed there is no ticket; otherwise a duplicate ticket will be created.
            </p>
          </Banner>
          <form className="stack-s" onSubmit={(event) => {
            event.preventDefault();
            void link.run();
          }}>
            <h3>Link the ticket you found</h3>
            <div className="grid-2">
              <TextField label="Helpdesk ticket reference" value={externalRef} onChange={setExternalRef} maxLength={64} required autoComplete="off" error={linkErrors.externalRef} />
              <TextField label="Evidence reference" help="Where you checked, for example a search note." value={linkEvidence} onChange={setLinkEvidence} maxLength={80} required autoComplete="off" error={linkErrors.evidenceRef} />
            </div>
            <ActionError error={Object.keys(linkErrors).length ? null : link.error} />
            <Button type="submit" busy={link.busy} disabled={!externalRef.trim() || !linkEvidence.trim()}>Link ticket</Button>
          </form>
          <hr className="divider" />
          <form className="stack-s" onSubmit={(event) => {
            event.preventDefault();
            void retry.run();
          }}>
            <h3>Send the ticket again</h3>
            <CheckField label="I searched the helpdesk and confirmed no ticket exists for this request" checked={confirmNoTicket} onChange={setConfirmNoTicket} error={retryErrors.confirmation_required ? 'Confirm you checked first.' : null} />
            <TextField label="Evidence reference (optional)" value={retryEvidence} onChange={setRetryEvidence} maxLength={80} autoComplete="off" error={retryErrors.evidenceRef} />
            <ActionError error={Object.keys(retryErrors).length ? null : retry.error} />
            <Button type="submit" busy={retry.busy} disabled={!confirmNoTicket}>Send again</Button>
          </form>
        </div>
      ) : null}
    </Card>
  );
}

const SCAN: Record<string, { label: string; tone: 'info' | 'success' | 'danger' | 'warning' }> = {
  quarantined: { label: 'Being scanned', tone: 'info' },
  clean: { label: 'Clean', tone: 'success' },
  infected: { label: 'Blocked: failed the virus scan', tone: 'danger' },
  error: { label: 'Scan could not finish', tone: 'warning' },
};
const FILE_TYPES = ['application/pdf', 'image/png', 'image/jpeg'];
const MAX_FILE = 3 * 1024 * 1024;

function size(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function FilesCard({ data, can }: { data: RequestDetailData; can: Can }) {
  const session = useSession();
  const zone = session.me?.company?.timeZone;
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const intent = useIntentKey();
  const upload = useCommand(async (file: File) => {
    await api.post(`/requests/${data.request.id}/files`, undefined, {
      key: intent.keyFor({ name: file.name, size: file.size, modified: file.lastModified }),
      raw: { type: file.type, body: file, fileName: file.name },
    });
    intent.clear();
    setNotice(`${file.name} was uploaded and is being scanned. It can be opened once the scan finds it clean.`);
    if (input.current) input.current.value = '';
  });
  const download = useCommand(async (file: RequestFile) => {
    saveFile(await api.file('GET', `/files/${file.id}/content`));
  });
  const choose = (file: File | undefined): void => {
    setProblem(null);
    setNotice(null);
    if (!file) return;
    if (!FILE_TYPES.includes(file.type)) setProblem('Only PDF, PNG or JPEG files can be attached.');
    else if (file.size > MAX_FILE) setProblem('That file is larger than 3 MB.');
    else if (data.files.length >= 5) setProblem('A request can carry five files at most.');
    else void upload.run(file);
  };
  const columns: Column<RequestFile>[] = [
    { key: 'name', header: 'File', render: (file) => file.name },
    { key: 'size', header: 'Size', numeric: true, render: (file) => size(file.sizeBytes) },
    { key: 'when', header: 'Uploaded', render: (file) => formatDateTime(file.uploadedAt, zone) },
    { key: 'scan', header: 'Scan', render: (file) => <Badge tone={SCAN[file.scanState]?.tone ?? 'neutral'}>{SCAN[file.scanState]?.label ?? sentence(file.scanState)}</Badge> },
    { key: 'get', header: 'Download', render: (file) => (file.canDownload
      ? <Button small variant="quiet" busy={download.busy} onClick={() => void download.run(file)}>Download<span className="sr-only"> {file.name}</span></Button>
      : <span className="muted small">Not available</span>) },
  ];
  return (
    <Card title="Attachments">
      {!data.attachmentsEnabled ? <p className="muted">Attachments are switched off for this company until file scanning is set up.</p> : null}
      {data.files.length > 0 || data.attachmentsEnabled ? <DataTable caption="Attachments" columns={columns} rows={data.files} rowKey={(file) => file.id} empty="No files attached." /> : null}
      <ActionError error={download.error} />
      {can.upload && data.attachmentsEnabled ? (
        <div className="field">
          <label htmlFor="request-file">Attach a file</label>
          <p className="help" id="request-file-help">PDF, PNG or JPEG, up to 3 MB each, five files at most. Files are scanned before anyone can open them. Never attach passwords or codes.</p>
          <input
            ref={input} id="request-file" type="file" accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
            aria-describedby="request-file-help" disabled={upload.busy || data.files.length >= 5}
            onChange={(event) => choose(event.target.files?.[0])}
          />
          {problem ? <p className="err"><span aria-hidden="true">⚠ </span>{problem}</p> : null}
        </div>
      ) : null}
      {upload.busy ? <p role="status">Uploading…</p> : null}
      {notice ? <Banner tone="success" live><p>{notice}</p></Banner> : null}
      <ActionError error={upload.error} />
    </Card>
  );
}
