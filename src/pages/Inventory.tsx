// Licence inventory. A number is shown only when the server has one; anything not verified
// says so instead of guessing.
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { parseStockCsv, CsvError } from '@shared/csv.ts';
import { ApiError, api } from '../lib/api.ts';
import { formatDate, formatDateTime, formatNumber, sentence } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import {
  Badge, Banner, Button, Card, ConfirmDialog, DataTable, PageHeader, QueryState, SelectField, StateBadge, TextAreaField, TextField, type Column,
} from '../ui/index.tsx';
import { ActionError, EmployeePicker, Meter, fieldErrors, useCommand, useIntentKey, type EmployeeHit } from './work/common.tsx';
import type { Product, StockFigures } from './work/stockTypes.ts';

interface StockList {
  products: Product[];
  disputes: Array<{ id: string; productId: string; reasonCode: string; openedAt: string }>;
  canReconcile: boolean;
  canSeeDetail: boolean;
}

function StatusBadges({ stock }: { stock: StockFigures }) {
  return (
    <span className="row">
      {stock.status === 'verified' ? <Badge tone="success">Verified</Badge> : null}
      {stock.status === 'stale' ? <Badge tone="warning">Count out of date</Badge> : null}
      {stock.status === 'usage_unknown' ? <Badge tone="warning">Usage unknown</Badge> : null}
      {stock.status === 'not_tracked' ? <Badge>No seat limit</Badge> : null}
      {stock.disputed ? <Badge tone="danger">Disputed</Badge> : null}
      {stock.deficit !== null && stock.deficit > 0 ? <Badge tone="danger">Short by {formatNumber(stock.deficit)}</Badge> : null}
    </span>
  );
}

function Level({ stock }: { stock: StockFigures }) {
  if (stock.model !== 'seat') return <span className="muted">Not counted</span>;
  if (stock.used === null || stock.assignable === null) return <span>Not verified</span>;
  const taken = stock.used + (stock.reserved ?? 0);
  return (
    <div className="stack-s">
      <span>
        {formatNumber(stock.used)} used{stock.reserved ? ` · ${formatNumber(stock.reserved)} held` : ''} of {formatNumber(stock.assignable)}
        {' · '}{stock.available === null ? 'free seats not verified' : `${formatNumber(stock.available)} free`}
      </span>
      <Meter value={taken} total={stock.assignable} label={`${formatNumber(taken)} of ${formatNumber(stock.assignable)} seats used or held`} />
    </div>
  );
}

export function Inventory() {
  const session = useSession();
  const zone = session.me?.company?.timeZone;
  const query = useApi<StockList>('/stock');
  return (
    <QueryState query={query}>
      {(data) => {
        const columns: Column<Product>[] = [
          { key: 'name', header: 'Product', render: (p) => (
            <span>{data.canSeeDetail ? <Link to={`/inventory/${p.id}`}>{p.name}</Link> : p.name}<br /><span className="muted small">{p.vendor} · {p.sku}</span></span>
          ) },
          { key: 'level', header: 'Seats', render: (p) => <Level stock={p.stock} /> },
          { key: 'status', header: 'Status', render: (p) => <StatusBadges stock={p.stock} /> },
          { key: 'demand', header: 'Waiting', numeric: true, render: (p) => (
            p.stock.shortDemand ? <span>{formatNumber(p.stock.shortDemand)} short</span> : p.stock.pendingDemand ? <span>{formatNumber(p.stock.pendingDemand)} pending</span> : '—'
          ) },
          { key: 'checked', header: 'Last verified', render: (p) => (p.stock.lastVerifiedAt ? formatDateTime(p.stock.lastVerifiedAt, zone) : p.stock.model === 'seat' ? 'Not verified' : '—') },
        ];
        return (
          <>
            <PageHeader title="Licences" actions={data.canReconcile ? <Link className="btn btn-secondary" to="/inventory/import">Import CSV</Link> : undefined}>
              Seats per product. Free seats are shown only when the count has been verified recently.
            </PageHeader>
            {data.disputes.length > 0 ? (
              <Banner tone="warning" title={`${data.disputes.length} open dispute${data.disputes.length === 1 ? '' : 's'}`}>
                <p>Counts for disputed products are not relied on until the dispute is resolved.</p>
              </Banner>
            ) : null}
            <DataTable
              caption="Licence inventory" columns={columns} rows={data.products} rowKey={(p) => p.id} empty="No products in the catalogue yet."
              attention={(p) => p.stock.disputed || (p.stock.deficit ?? 0) > 0 || p.stock.status === 'stale' || p.stock.status === 'usage_unknown'}
            />
          </>
        );
      }}
    </QueryState>
  );
}

interface StockDetail {
  product: Product;
  assignments: Array<{ id: string; employeeId: string | null; holder: string | null; state: string; origin: string; assignedAt: string }>;
  movements: Array<{ id: number; kind: string; quantity: number | null; occurredAt: string; actorKind: string; reason: string | null; requestId: string | null }>;
}

const MOVEMENTS = [
  { value: 'baseline', label: 'Baseline: set contracted, assignable and used counts' },
  { value: 'verify', label: 'Verify: counts checked and unchanged' },
  { value: 'capacity_change', label: 'Capacity change: seats bought or removed' },
  { value: 'correction', label: 'Correction: fix the used count' },
  { value: 'link_existing', label: 'Name a holder: link an unidentified seat to a person' },
  { value: 'dispute_open', label: 'Open a dispute' },
  { value: 'dispute_resolve', label: 'Resolve the dispute' },
];
const DISPUTE_REASONS = [
  { value: 'count_mismatch', label: 'Counts do not match' }, { value: 'sync_ambiguous', label: 'Vendor sync is unclear' },
  { value: 'unknown_holder', label: 'Unknown holder' }, { value: 'vendor_discrepancy', label: 'Vendor portal disagrees' },
  { value: 'manual_review', label: 'Needs manual review' },
];
const RESOLUTIONS = [
  { value: 'counts_confirmed', label: 'Counts confirmed' }, { value: 'counts_corrected', label: 'Counts corrected' }, { value: 'withdrawn', label: 'Dispute withdrawn' },
];

function countOrNull(text: string): number | null {
  return /^\d{1,7}$/.test(text.trim()) ? Number(text.trim()) : null;
}

function Reconcile({ product }: { product: Product }) {
  const [kind, setKind] = useState('verify');
  const [reason, setReason] = useState('');
  const [contracted, setContracted] = useState(product.stock.contracted === null ? '' : String(product.stock.contracted));
  const [assignable, setAssignable] = useState(product.stock.assignable === null ? '' : String(product.stock.assignable));
  const [used, setUsed] = useState(product.stock.used === null ? '' : String(product.stock.used));
  const [employee, setEmployee] = useState<EmployeeHit | null>(null);
  const [reasonCode, setReasonCode] = useState('count_mismatch');
  const [resolution, setResolution] = useState('counts_confirmed');
  const [local, setLocal] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);
  const intent = useIntentKey();
  const needs = {
    contracted: kind === 'baseline' || kind === 'capacity_change',
    assignable: kind === 'baseline' || kind === 'capacity_change',
    used: kind === 'baseline' || kind === 'correction',
  };
  const record = useCommand(async () => {
    const issues: Record<string, string> = {};
    if (reason.trim().length < 3) issues.reason = 'Say why, in at least three characters.';
    const counts = { contracted: countOrNull(contracted), assignable: countOrNull(assignable), used: countOrNull(used) };
    for (const name of ['contracted', 'assignable', 'used'] as const) {
      if (needs[name] && counts[name] === null) issues[name] = 'Enter a whole number.';
    }
    if (needs.assignable && counts.assignable !== null && counts.contracted !== null && counts.assignable > counts.contracted) issues.assignable = 'Assignable cannot be more than contracted.';
    if (kind === 'link_existing' && !employee) issues.employee = 'Choose the person who holds the seat.';
    setLocal(issues);
    setSaved(false);
    if (Object.keys(issues).length > 0) return;
    const payload = {
      kind, productId: product.id, expectedVersion: product.stock.version ?? 0, reason: reason.trim(),
      ...(needs.contracted ? { contracted: counts.contracted } : {}),
      ...(needs.assignable ? { assignable: counts.assignable } : {}),
      ...(needs.used ? { used: counts.used } : {}),
      ...(kind === 'link_existing' && employee ? { employeeId: employee.id } : {}),
      ...(kind === 'dispute_open' ? { reasonCode } : {}),
      ...(kind === 'dispute_resolve' ? { resolution } : {}),
    };
    await api.post('/stock/movements', payload, { key: intent.keyFor(payload) });
    intent.clear();
    setReason('');
    setEmployee(null);
    setSaved(true);
  });
  const server = fieldErrors(record.error);
  const errorFor = (name: string): string | undefined => local[name] ?? server[name];
  return (
    <Card title="Reconcile">
      <p className="muted">Record what you have checked in the vendor’s admin portal. This updates the portal’s records only; it does not change any licence at the vendor.</p>
      <form className="stack-s" onSubmit={(event) => {
        event.preventDefault();
        void record.run();
      }}>
        <SelectField label="What are you recording?" value={kind} options={MOVEMENTS} onChange={(value) => {
          setKind(value);
          setLocal({});
          record.reset();
        }} />
        {needs.contracted || needs.assignable || needs.used ? (
          <div className="grid-3">
            {needs.contracted ? <TextField label="Contracted seats" inputMode="numeric" value={contracted} onChange={setContracted} error={errorFor('contracted')} required /> : null}
            {needs.assignable ? <TextField label="Assignable seats" inputMode="numeric" value={assignable} onChange={setAssignable} error={errorFor('assignable')} required /> : null}
            {needs.used ? <TextField label="Seats in use" inputMode="numeric" value={used} onChange={setUsed} error={errorFor('used') ?? (server.used_below_named ? 'Used cannot be lower than the named holders.' : undefined)} required /> : null}
          </div>
        ) : null}
        {kind === 'link_existing' ? (
          <>
            <EmployeePicker label="Seat holder" chosen={employee} onChoose={setEmployee} />
            {local.employee ? <p className="err">{local.employee}</p> : null}
          </>
        ) : null}
        {kind === 'dispute_open' ? <SelectField label="Reason for the dispute" value={reasonCode} options={DISPUTE_REASONS} onChange={setReasonCode} /> : null}
        {kind === 'dispute_resolve' ? <SelectField label="Resolution" value={resolution} options={RESOLUTIONS} onChange={setResolution} /> : null}
        <TextAreaField label="Reason" required value={reason} onChange={setReason} maxLength={300} help="What you checked and where, for example “Checked Microsoft 365 admin centre, 14/12”." error={errorFor('reason')} />
        <ActionError error={Object.keys(server).length > 0 && !server.kind ? null : record.error} />
        {saved ? <Banner tone="success" live><p>Recorded. The figures above are updated.</p></Banner> : null}
        <Button type="submit" variant="primary" busy={record.busy}>Record</Button>
        <p className="muted small">You may be asked for a fresh authenticator code.</p>
      </form>
    </Card>
  );
}

export function InventoryDetail() {
  const { id = '' } = useParams();
  const session = useSession();
  const zone = session.me?.company?.timeZone;
  const query = useApi<StockDetail>(/^[0-9a-f-]{36}$/i.test(id) ? `/stock/${id}` : null);
  const refresh = useCommand(async () => {
    await api.post('/stock/refresh', { productId: id });
  });
  const [refreshed, setRefreshed] = useState(false);
  return (
    <QueryState query={query}>
      {({ product, assignments, movements }) => {
        const s = product.stock;
        const figure = (value: number | null | undefined): string => (value === null || value === undefined ? 'Not verified' : formatNumber(value));
        return (
          <>
            <PageHeader title={product.name} actions={product.source === 'graph' && (session.can('stock.reconcile') || session.can('stock.read.detail')) ? (
              <Button busy={refresh.busy} onClick={() => void refresh.run().then((r) => setRefreshed(r !== undefined))}>Refresh from Microsoft</Button>
            ) : undefined}>
              {product.vendor} · {product.sku} · {product.source === 'graph' ? 'Totals read from Microsoft' : 'Counted by hand'}
            </PageHeader>
            <div className="stack">
              {refreshed ? <Banner tone="success" live><p>A read-only refresh has been queued. Figures update once it finishes.</p></Banner> : null}
              <ActionError error={refresh.error} />
              <Card title="Figures" actions={<StatusBadges stock={s} />}>
                {s.model !== 'seat' ? <p>This product has no seat limit, so seats are not counted.</p> : (
                  <>
                    <Level stock={s} />
                    <dl className="dl">
                      <div className="dl-row"><dt>Contracted</dt><dd>{figure(s.contracted)}</dd></div>
                      <div className="dl-row"><dt>Assignable</dt><dd>{figure(s.assignable)}</dd></div>
                      <div className="dl-row"><dt>In use</dt><dd>{figure(s.used)}{s.namedUsers !== undefined && s.namedUsers !== null ? ` (${formatNumber(s.namedUsers)} named, ${s.unknownUsers === null || s.unknownUsers === undefined ? 'unknown' : formatNumber(s.unknownUsers)} not yet identified)` : ''}</dd></div>
                      <div className="dl-row"><dt>Held for requests</dt><dd>{formatNumber(s.reserved)}</dd></div>
                      <div className="dl-row"><dt>Awaiting return</dt><dd>{formatNumber(s.pendingReturn)}</dd></div>
                      <div className="dl-row"><dt>Free</dt><dd>{s.available === null ? 'Not verified' : formatNumber(s.available)}</dd></div>
                      <div className="dl-row"><dt>Requests waiting</dt><dd>{formatNumber(s.pendingDemand)} pending · {formatNumber(s.shortDemand)} short</dd></div>
                      <div className="dl-row"><dt>Last verified</dt><dd>{s.lastVerifiedAt ? formatDateTime(s.lastVerifiedAt, zone) : 'Not verified'} (counts older than {s.freshnessDays ?? 35} days are treated as out of date)</dd></div>
                      {product.source === 'graph' ? <div className="dl-row"><dt>Last Microsoft read</dt><dd>{formatDateTime(s.lastSyncAt, zone)}{s.lastSyncError ? ` · problem: ${sentence(s.lastSyncError)}` : ''}</dd></div> : null}
                      {product.renewalDate ? <div className="dl-row"><dt>Renewal</dt><dd>{formatDate(product.renewalDate)}</dd></div> : null}
                    </dl>
                  </>
                )}
              </Card>
              {session.can('stock.reconcile') && product.model === 'seat' ? <Reconcile key={`${product.id}:${s.version ?? 0}`} product={product} /> : null}
              <Card title="Named holders">
                <DataTable caption="Named seat holders" rows={assignments} rowKey={(a) => a.id} empty="No named holders recorded." columns={[
                  { key: 'who', header: 'Holder', render: (a) => a.holder ?? 'Not identified' },
                  { key: 'state', header: 'State', render: (a) => <StateBadge state={a.state} /> },
                  { key: 'origin', header: 'Recorded from', render: (a) => sentence(a.origin) },
                  { key: 'when', header: 'Since', render: (a) => formatDateTime(a.assignedAt, zone) },
                ]} />
              </Card>
              <Card title="Movement history">
                <DataTable caption="Stock movements" rows={movements} rowKey={(m) => String(m.id)} empty="No movements yet." columns={[
                  { key: 'when', header: 'When', render: (m) => formatDateTime(m.occurredAt, zone) },
                  { key: 'kind', header: 'Movement', render: (m) => sentence(m.kind) },
                  { key: 'qty', header: 'Quantity', numeric: true, render: (m) => formatNumber(m.quantity) },
                  { key: 'why', header: 'Reason', render: (m) => (
                    <span>{m.reason ?? '—'}{m.requestId ? <> · <Link to={`/requests/${m.requestId}`}>request</Link></> : null}</span>
                  ) },
                  { key: 'by', header: 'By', render: (m) => (m.actorKind === 'user' ? 'Staff' : m.actorKind === 'operator' ? 'IC Technology' : 'The portal') },
                ]} />
              </Card>
              <p><Link to="/inventory">Back to licences</Link></p>
            </div>
          </>
        );
      }}
    </QueryState>
  );
}

interface Preview {
  batchId: string;
  rowCount: number;
  errorCount: number;
  canConfirm: boolean;
  preview: Array<{
    row: number; error?: string; product?: string; vendor?: string; sku?: string;
    currentAssignable?: number | null; currentUsed?: number | null; newAssignable?: number | null; newUsed?: number | null;
  }>;
}

const IMPORT_ERRORS: Record<string, string> = {
  unauthorised_field: 'Unexpected column.', conflicting_row: 'The same product appears twice.', unknown_product: 'No product with this vendor and SKU.',
  not_seat_product: 'This product is not counted per seat.', capacity: 'Capacity must be a whole number.', used: 'Used must be a whole number or blank.',
  source: 'Source must be a short name.', checked_at: 'Checked date is not valid or too old.', used_below_named: 'Used is lower than the named holders.',
  header: 'The first line must be exactly: vendor,sku,capacity,used,source,checked_at', column_count: 'Wrong number of columns.',
  empty: 'The file has no rows.', encoding: 'The file must be saved as UTF-8.', too_many_rows: 'At most 500 rows per file.',
  unterminated_quote: 'A quote is not closed.', stray_quote: 'A quote is in the wrong place.', stray_text_after_quote: 'Text after a closing quote.',
  control_character: 'The file contains control characters.', value_too_long: 'A value is longer than 200 characters.',
};
const HEADER = 'vendor,sku,capacity,used,source,checked_at';

export function InventoryImport() {
  const navigate = useNavigate();
  const [file, setFile] = useState<File | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [applied, setApplied] = useState<number | null>(null);
  const intent = useIntentKey();
  const upload = useCommand(async (chosen: File) => {
    const text = await chosen.text();
    try {
      parseStockCsv(text);
    } catch (error) {
      if (error instanceof CsvError) {
        setProblem(`Line ${error.line}: ${IMPORT_ERRORS[error.code] ?? sentence(error.code)}`);
        return;
      }
      throw error;
    }
    setPreview(await api.post<Preview>('/stock/imports', undefined, { raw: { type: 'text/csv', body: chosen } }));
  });
  const confirm = useCommand(async () => {
    if (!preview) return;
    const result = await api.post<{ applied: number }>(`/stock/imports/${preview.batchId}/confirm`, {}, { key: intent.keyFor({ batchId: preview.batchId }) });
    setApplied(result.applied);
    setConfirming(false);
  });
  const choose = (chosen: File | undefined): void => {
    setProblem(null);
    setPreview(null);
    setApplied(null);
    upload.reset();
    setFile(chosen ?? null);
    if (!chosen) return;
    if (!/\.csv$/i.test(chosen.name)) setProblem('Choose a .csv file.');
    else if (chosen.size > 256 * 1024) setProblem('The file is larger than 256 KB. Split it into smaller files.');
  };
  const serverFile = upload.error instanceof ApiError && upload.error.status === 422
    ? (upload.error.fields as Array<{ code: string; line?: number }>)[0] : undefined;

  return (
    <>
      <PageHeader title="Import licence counts">Upload a CSV of counts checked in the vendor portals. Nothing changes until you confirm the preview.</PageHeader>
      <div className="stack">
        <Card title="1. Choose the file">
          <p>The first line must be exactly <code>{HEADER}</code>. One row per product, at most 500 rows and 256 KB. <code>checked_at</code> is the date you checked (YYYY-MM-DD); leave <code>used</code> blank if unknown.</p>
          <p className="muted">The same file cannot be imported twice. Each import is recorded with who confirmed it.</p>
          <div className="field">
            <label htmlFor="stock-csv">CSV file</label>
            <input id="stock-csv" type="file" accept=".csv,text/csv" disabled={upload.busy || confirm.busy} onChange={(event) => choose(event.target.files?.[0])} />
            {problem ? <p className="err"><span aria-hidden="true">⚠ </span>{problem}</p> : null}
          </div>
          {serverFile ? <Banner tone="danger"><p>{serverFile.line ? `Line ${serverFile.line}: ` : ''}{IMPORT_ERRORS[serverFile.code] ?? sentence(serverFile.code)}</p></Banner> : <ActionError error={upload.error} />}
          <Button variant="primary" busy={upload.busy} disabled={!file || problem !== null || preview !== null} onClick={() => {
            if (file) void upload.run(file);
          }}>Check the file</Button>
        </Card>

        {preview ? (
          <Card title="2. Review the preview">
            <p role="status">{preview.rowCount} row{preview.rowCount === 1 ? '' : 's'} read · {preview.errorCount === 0 ? 'no problems found' : `${preview.errorCount} row${preview.errorCount === 1 ? '' : 's'} with problems`}.</p>
            {preview.errorCount > 0 ? <Banner tone="warning"><p>Fix the rows marked below and upload the corrected file. Nothing has been changed.</p></Banner> : null}
            <DataTable caption="Import preview" rows={preview.preview} rowKey={(row) => String(row.row)} attention={(row) => Boolean(row.error)} columns={[
              { key: 'row', header: 'Row', numeric: true, render: (row) => row.row },
              { key: 'product', header: 'Product', render: (row) => (row.product ? `${row.product} (${row.vendor} · ${row.sku})` : '—') },
              { key: 'seats', header: 'Assignable', render: (row) => (row.error ? '—' : `${formatNumber(row.currentAssignable)} → ${formatNumber(row.newAssignable)}`) },
              { key: 'used', header: 'Used', render: (row) => (row.error ? '—' : `${row.currentUsed === null ? 'Not verified' : formatNumber(row.currentUsed)} → ${row.newUsed === null ? 'unchanged / unknown' : formatNumber(row.newUsed)}`) },
              { key: 'problem', header: 'Problem', render: (row) => (row.error ? <Badge tone="danger">{IMPORT_ERRORS[row.error] ?? sentence(row.error)}</Badge> : <Badge tone="success">OK</Badge>) },
            ]} />
            {applied !== null ? (
              <Banner tone="success" live title="Import confirmed">
                <p>{applied} product{applied === 1 ? '' : 's'} updated. <button type="button" className="link" onClick={() => void navigate('/inventory')}>Back to licences</button></p>
              </Banner>
            ) : preview.canConfirm ? <Button variant="primary" onClick={() => setConfirming(true)}>Confirm import</Button> : null}
          </Card>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirming} title="Apply these counts?" confirmLabel="Apply counts" busy={confirm.busy}
        onConfirm={() => void confirm.run()} onClose={() => {
          setConfirming(false);
          confirm.reset();
        }}
      >
        <p>The counts in the preview replace the current figures for {preview?.rowCount ?? 0} product(s). Seats held for requests are kept. You may be asked for a fresh authenticator code.</p>
        <ActionError error={confirm.error} />
      </ConfirmDialog>
    </>
  );
}
