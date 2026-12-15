// Audit trail and CSV exports for the company this tab is working in.
import { useState } from 'react';
import { api, newKey, saveFile } from '../lib/api.ts';
import { formatNumber } from '../lib/format.ts';
import { useSession } from '../lib/session.tsx';
import { Banner, Button, Card, ErrorNote, PageHeader, SelectField, TextField, useAction } from '../ui/index.tsx';
import { AuditBrowser, dayAfter, fieldError } from './workspace/common.tsx';

interface VerifyResult {
  ok: boolean;
  checked: number;
  headSeq?: number | null;
  headHash?: string;
  firstBadSeq?: number;
  reason?: string;
  unsealed: number;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function Verify() {
  const [result, setResult] = useState<VerifyResult | null>(null);
  const check = useAction(async () => {
    setResult(await api.get<VerifyResult>('/audit/verify'));
  });
  return (
    <Card title="Check the audit trail" actions={<Button busy={check.busy} onClick={() => void check.run()}>Verify audit chain</Button>}>
      <p>Audit events are sealed in order, each one linked to the one before it. Checking the chain confirms that no sealed event has been changed, removed or reordered since it was written. New events are sealed a few minutes after they happen.</p>
      <ErrorNote error={check.error} />
      {result ? (
        result.ok ? (
          <Banner tone="success" live title="The audit trail is intact">
            <p>{formatNumber(result.checked)} sealed event{result.checked === 1 ? ' was' : 's were'} checked and none has been altered.{result.unsealed > 0 ? ` ${formatNumber(result.unsealed)} newer event${result.unsealed === 1 ? ' is' : 's are'} not sealed yet and will be included in a later check.` : ''}</p>
          </Banner>
        ) : (
          <Banner tone="danger" title="The audit trail did not verify">
            <p>The check stopped at sealed event number {result.firstBadSeq ?? '—'} after {formatNumber(result.checked)} event{result.checked === 1 ? '' : 's'} ({result.reason === 'row_changed' ? 'an event was changed after sealing' : result.reason === 'broken_link' ? 'an event is missing or out of order' : 'the latest seal does not match'}). Contact IC Technology security straight away and do not delete anything.</p>
          </Banner>
        )
      ) : null}
    </Card>
  );
}

function Exports() {
  const session = useSession();
  const kinds = [
    { value: 'audit_csv', label: 'Audit events', show: session.can('audit.read') && session.can('audit.export') },
    { value: 'requests_csv', label: 'Requests', show: session.can('export.bulk') && (session.can('request.read.queue') || session.can('request.read.work')) },
    { value: 'stock_csv', label: 'Licence stock', show: session.can('export.bulk') && session.can('stock.read.aggregate') },
  ].filter((k) => k.show);
  const [kind, setKind] = useState(kinds[0]?.value ?? '');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [key, setKey] = useState(() => newKey());
  const [truncated, setTruncated] = useState<boolean | null>(null);
  const run = useAction(async () => {
    const body = { kind, ...(from ? { from } : {}), ...(to ? { to: dayAfter(to) } : {}) };
    const file = await api.file('POST', '/exports', body, { key });
    saveFile(file);
    setTruncated(file.truncated);
    setKey(newKey());
  });
  if (kinds.length === 0) return null;
  const datesOk = (!from || DATE.test(from)) && (!to || DATE.test(to)) && (!from || !to || from <= to);
  return (
    <Card title="Export to CSV">
      <p>Each export is recorded in the audit trail with your name. Cells that could be read as spreadsheet formulas are neutralised so the file is safe to open. Without dates, the last 90 days are included; a range can cover up to one year.</p>
      <div className="toolbar">
        <SelectField label="What to export" value={kind} onChange={(v) => { setKind(v); setKey(newKey()); }} options={kinds} error={fieldError(run.error, 'kind')} />
        <TextField label="From (optional)" type="date" value={from} onChange={(v) => { setFrom(v); setKey(newKey()); }} error={fieldError(run.error, 'from')} />
        <TextField label="To, inclusive (optional)" type="date" value={to} onChange={(v) => { setTo(v); setKey(newKey()); }} error={datesOk ? null : 'The end date must be on or after the start date.'} />
        <Button variant="primary" busy={run.busy} disabled={!kind || !datesOk} onClick={() => void run.run()}>Download CSV</Button>
      </div>
      <ErrorNote error={run.error} />
      {truncated === true ? <Banner tone="warning" live><p>The file was cut short because it reached the export size limit. Choose a shorter date range to get everything.</p></Banner> : null}
      {truncated === false ? <Banner tone="success" live><p>The export was downloaded.</p></Banner> : null}
    </Card>
  );
}

function AuditList({ timeZone }: { timeZone: string | undefined }) {
  const [draft, setDraft] = useState({ action: '', result: '', from: '', to: '', limit: '50' });
  const [applied, setApplied] = useState(draft);
  const actionOk = draft.action === '' || /^[a-z_.]{2,60}$/.test(draft.action);
  const datesOk = (!draft.from || !draft.to || draft.from <= draft.to);
  const query = {
    action: applied.action || undefined, result: applied.result || undefined,
    from: applied.from || undefined, to: applied.to ? dayAfter(applied.to) : undefined, limit: Number(applied.limit),
  };
  const set = (name: keyof typeof draft) => (value: string): void => setDraft((d) => ({ ...d, [name]: value }));
  return (
    <Card title="Audit events">
      <form className="toolbar" onSubmit={(event) => {
        event.preventDefault();
        if (actionOk && datesOk) setApplied({ ...draft, action: draft.action.trim() });
      }}>
        <TextField label="Action starts with" value={draft.action} onChange={(v) => set('action')(v.toLowerCase())} maxLength={60} autoComplete="off" help="For example request. or member.grant" error={actionOk ? null : 'Use lower-case letters, dots and underscores.'} />
        <SelectField label="Result" value={draft.result} onChange={set('result')} placeholder="Any" options={[{ value: 'success', label: 'Success' }, { value: 'denied', label: 'Denied' }, { value: 'failed', label: 'Failed' }]} />
        <TextField label="From" type="date" value={draft.from} onChange={set('from')} />
        <TextField label="To, inclusive" type="date" value={draft.to} onChange={set('to')} error={datesOk ? null : 'The end date must be on or after the start date.'} />
        <SelectField label="Per page" value={draft.limit} onChange={set('limit')} options={['25', '50', '100'].map((v) => ({ value: v, label: v }))} />
        <Button type="submit">Apply</Button>
      </form>
      <AuditBrowser key={JSON.stringify(query)} path="/audit" query={query} timeZone={timeZone ?? 'Australia/Sydney'} />
    </Card>
  );
}

export function AuditPage() {
  const session = useSession();
  const zone = session.me?.company?.timeZone;
  const canRead = session.can('audit.read');
  return (
    <>
      <PageHeader title="Audit and exports">
        Who did what in {session.me?.company?.name ?? 'this company'}, and when. Times are shown in the company’s time zone ({zone ?? 'Australia/Sydney'}).
      </PageHeader>
      {canRead ? <AuditList timeZone={zone} /> : null}
      {canRead ? <Verify /> : null}
      <Exports />
    </>
  );
}
