// The company's software catalogue, and where licence totals are read from.
import { useState } from 'react';
import { api } from '../lib/api.ts';
import { formatDate, formatDateTime, sentence } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import {
  Badge, Banner, Button, Card, CheckField, ConfirmDialog, DataTable, Dialog, PageHeader, QueryState, SelectField, StateBadge, TextField,
} from '../ui/index.tsx';
import { ActionError, fieldErrors, useCommand } from './work/common.tsx';
import type { Product } from './work/stockTypes.ts';

interface ProductList {
  products: Product[];
  canManage: boolean;
  canReconcile: boolean;
}

const CATEGORIES = [
  { value: 'microsoft365', label: 'Microsoft 365' }, { value: 'codetwo', label: 'CodeTwo' }, { value: 'bluebeam', label: 'Bluebeam' },
  { value: 'adobe', label: 'Adobe' }, { value: 'autodesk', label: 'Autodesk' }, { value: 'custom', label: 'Other' },
];
const MODELS = [
  { value: 'seat', label: 'Per seat (counted)' }, { value: 'usage', label: 'Usage based' }, { value: 'unlimited', label: 'Unlimited (not counted)' },
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ProductDialog({ product, onClose }: { product: Product | null; onClose(): void }) {
  const [form, setForm] = useState({
    vendor: product?.vendor ?? '', sku: product?.sku ?? '', name: product?.name ?? '', category: product?.category ?? 'custom',
    model: product?.model ?? 'seat', currency: product?.currency ?? 'AUD', unitPrice: product?.unitPrice === null || product?.unitPrice === undefined ? '' : String(product.unitPrice),
    renewalDate: product?.renewalDate ?? '', freshnessDays: product?.freshnessDays ? String(product.freshnessDays) : '',
    requestable: product?.requestable ?? true, active: product?.active ?? true,
  });
  const [local, setLocal] = useState<Record<string, string>>({});
  const set = (patch: Partial<typeof form>): void => setForm((current) => ({ ...current, ...patch }));
  const save = useCommand(async () => {
    const issues: Record<string, string> = {};
    if (!form.vendor.trim()) issues.vendor = 'Enter the vendor.';
    if (!form.sku.trim()) issues.sku = 'Enter the SKU or product code.';
    if (!form.name.trim()) issues.name = 'Enter the name people will see.';
    if (form.unitPrice && !/^\d{1,7}(\.\d{1,2})?$/.test(form.unitPrice.trim())) issues.unitPrice = 'Enter a price such as 32.50.';
    if (!/^[A-Z]{3}$/.test(form.currency.trim().toUpperCase())) issues.currency = 'Use a three-letter code such as AUD.';
    if (form.freshnessDays && !/^\d{1,3}$/.test(form.freshnessDays.trim())) issues.freshnessDays = 'Enter a number of days (1 to 366).';
    setLocal(issues);
    if (Object.keys(issues).length > 0) return;
    await api.post('/products', {
      ...(product ? { id: product.id } : {}),
      vendor: form.vendor.trim(), sku: form.sku.trim(), name: form.name.trim(), category: form.category, model: form.model,
      currency: form.currency.trim().toUpperCase(), unitPrice: form.unitPrice.trim() ? Number(form.unitPrice.trim()) : null,
      renewalDate: form.renewalDate || null, ...(form.freshnessDays.trim() ? { freshnessDays: Number(form.freshnessDays.trim()) } : {}),
      requestable: form.requestable, active: form.active, expectedVersion: product?.version ?? 0,
    });
    onClose();
  });
  const server = fieldErrors(save.error);
  const err = (name: string): string | undefined => local[name] ?? server[name];
  return (
    <Dialog open wide title={product ? `Edit ${product.name}` : 'Add a product'} onClose={onClose} footer={<>
      <Button onClick={onClose} disabled={save.busy}>Cancel</Button>
      <Button variant="primary" busy={save.busy} onClick={() => void save.run()}>Save product</Button>
    </>}>
      <div className="grid-2">
        <TextField label="Vendor" required value={form.vendor} maxLength={80} onChange={(vendor) => set({ vendor })} error={err('vendor')} />
        <TextField label="SKU or product code" required value={form.sku} maxLength={80} onChange={(sku) => set({ sku })} error={err('sku')} />
      </div>
      <TextField label="Name people will see" required value={form.name} maxLength={120} onChange={(name) => set({ name })} error={err('name')} />
      <div className="grid-2">
        <SelectField label="Category" value={form.category} options={CATEGORIES} onChange={(category) => set({ category })} error={err('category')} />
        <SelectField label="Licensing model" value={form.model} options={MODELS} onChange={(model) => set({ model })} error={err('model')} />
      </div>
      <div className="grid-3">
        <TextField label="Currency" value={form.currency} maxLength={3} className="short" onChange={(currency) => set({ currency })} error={err('currency')} />
        <TextField label="Unit price (optional)" inputMode="decimal" value={form.unitPrice} onChange={(unitPrice) => set({ unitPrice })} error={err('unitPrice')} />
        <TextField label="Renewal date (optional)" type="date" value={form.renewalDate} onChange={(renewalDate) => set({ renewalDate })} error={err('renewalDate')} />
      </div>
      <TextField label="Count stays current for (days)" help="After this many days without a check, free seats are no longer shown. Leave blank for the company default." inputMode="numeric" className="short" value={form.freshnessDays} onChange={(freshnessDays) => set({ freshnessDays })} error={err('freshnessDays')} />
      <CheckField label="People can request this product" checked={form.requestable} onChange={(requestable) => set({ requestable })} />
      <CheckField label="Active" help="Inactive products are hidden from new requests but kept in history." checked={form.active} onChange={(active) => set({ active })} />
      <ActionError error={Object.keys(server).length > 0 ? null : save.error} />
    </Dialog>
  );
}

function SourceDialog({ product, onClose }: { product: Product; onClose(): void }) {
  const [source, setSource] = useState(product.source === 'graph' ? 'graph' : 'manual');
  const [sku, setSku] = useState(product.externalSkuId ?? '');
  const [problem, setProblem] = useState<string | null>(null);
  const save = useCommand(async () => {
    if (source === 'graph' && !UUID.test(sku.trim())) {
      setProblem('Enter the Microsoft SKU ID (a GUID such as 05e9a617-0261-4cee-bb44-138d3ef5d965).');
      return;
    }
    setProblem(null);
    await api.post(`/products/${product.id}/source`, { source, externalSkuId: source === 'graph' ? sku.trim().toLowerCase() : null, expectedVersion: product.version });
    onClose();
  });
  return (
    <ConfirmDialog open title={`Licence totals for ${product.name}`} confirmLabel="Save" busy={save.busy} onConfirm={() => void save.run()} onClose={onClose}>
      <p>Linking reads the purchased and assigned totals from Microsoft, read-only. The portal never assigns or removes Microsoft licences itself.</p>
      <SelectField label="Where totals come from" value={source} onChange={setSource} options={[
        { value: 'manual', label: 'Counted by hand' }, { value: 'graph', label: 'Microsoft 365 (read-only)' },
      ]} />
      {source === 'graph' ? <TextField label="Microsoft SKU ID" value={sku} onChange={setSku} maxLength={36} autoComplete="off" error={problem} help="Shown in the Microsoft 365 admin centre under Billing, Licences." /> : null}
      <p className="muted small">You may be asked for a fresh authenticator code.</p>
      <ActionError error={save.error} />
    </ConfirmDialog>
  );
}

interface SourceInfo {
  sources: Array<{ source: string; state: string; tenantRef: string | null; secretRef: string | null; consentRecordedAt: string | null; lastSuccessAt: string | null; lastErrorCode: string | null; nextRetryAt: string | null }>;
  snapshots: Array<{ source: string; sequence: number; fetchedAt: string; state: string; itemCount: number }>;
  canManage: boolean;
}

function StockSourceCard() {
  const session = useSession();
  const zone = session.me?.company?.timeZone;
  const query = useApi<SourceInfo>('/stock-source');
  const [editing, setEditing] = useState(false);
  const [tenantRef, setTenantRef] = useState('');
  const [secretRef, setSecretRef] = useState('');
  const [consent, setConsent] = useState(false);
  const [local, setLocal] = useState<Record<string, string>>({});
  const save = useCommand(async (state: 'enabled' | 'disabled') => {
    const issues: Record<string, string> = {};
    if (state === 'enabled') {
      if (!UUID.test(tenantRef.trim())) issues.tenantRef = 'Enter the Microsoft tenant ID (a GUID).';
      if (!/^[A-Za-z0-9_-]{3,64}$/.test(secretRef.trim())) issues.secretRef = 'Enter the name of the stored secret: letters, digits, - or _.';
      if (!consent) issues.consentRecorded = 'Confirm the client has given consent.';
    }
    setLocal(issues);
    if (Object.keys(issues).length > 0) return;
    await api.post('/stock-source', state === 'enabled'
      ? { state, tenantRef: tenantRef.trim().toLowerCase(), secretRef: secretRef.trim(), consentRecorded: true }
      : { state });
    setEditing(false);
  });
  const server = fieldErrors(save.error);
  if (query.isError || query.isPending || !query.data?.canManage) return null;
  const graph = query.data.sources.find((s) => s.source === 'graph');
  return (
    <Card title="Microsoft 365 licence source" actions={graph ? <StateBadge state={graph.state === 'enabled' ? 'active' : 'disabled'} label={sentence(graph.state)} /> : <Badge>Not set up</Badge>}>
      <p className="muted">When switched on, the portal reads licence totals from Microsoft once a day, read-only. It never changes licences or accounts.</p>
      {graph ? (
        <dl className="dl">
          <div className="dl-row"><dt>Tenant ID</dt><dd className="mono">{graph.tenantRef ?? '—'}</dd></div>
          <div className="dl-row"><dt>Secret name</dt><dd className="mono">{graph.secretRef ?? '—'}</dd></div>
          <div className="dl-row"><dt>Consent recorded</dt><dd>{formatDateTime(graph.consentRecordedAt, zone)}</dd></div>
          <div className="dl-row"><dt>Last successful read</dt><dd>{formatDateTime(graph.lastSuccessAt, zone)}</dd></div>
          {graph.lastErrorCode ? <div className="dl-row"><dt>Last problem</dt><dd>{sentence(graph.lastErrorCode)}{graph.nextRetryAt ? ` · next try ${formatDateTime(graph.nextRetryAt, zone)}` : ''}</dd></div> : null}
        </dl>
      ) : null}
      {editing ? (
        <div className="stack-s">
          <TextField label="Microsoft tenant ID" value={tenantRef} onChange={setTenantRef} maxLength={36} autoComplete="off" error={local.tenantRef ?? server.tenantRef} />
          <TextField label="Secret name" help="The NAME under which IC Technology stored the app credential on the server. Never paste the secret itself." value={secretRef} onChange={setSecretRef} maxLength={64} autoComplete="off" error={local.secretRef ?? server.secretRef} />
          <CheckField label="The client has given admin consent for read-only licence access" checked={consent} onChange={setConsent} error={local.consentRecorded ?? (server.consent_required ? 'Consent must be recorded.' : null)} />
          <ActionError error={Object.keys(server).length > 0 ? null : save.error} />
          <div className="row">
            <Button variant="primary" busy={save.busy} onClick={() => void save.run('enabled')}>Switch on</Button>
            <Button onClick={() => setEditing(false)} disabled={save.busy}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="row">
          <Button onClick={() => {
            setTenantRef(graph?.tenantRef ?? '');
            setSecretRef(graph?.secretRef ?? '');
            setConsent(false);
            setEditing(true);
          }}>{graph?.state === 'enabled' ? 'Change settings' : 'Set up'}</Button>
          {graph?.state === 'enabled' ? <Button variant="danger" busy={save.busy} onClick={() => void save.run('disabled')}>Switch off</Button> : null}
        </div>
      )}
      {!editing ? <ActionError error={save.error} /> : null}
      {query.data.snapshots.length > 0 ? (
        <p className="small muted">Last read: {formatDateTime(query.data.snapshots[0]?.fetchedAt, zone)} · {sentence(query.data.snapshots[0]?.state)} · {query.data.snapshots[0]?.itemCount} items.</p>
      ) : null}
    </Card>
  );
}

export function Catalogue() {
  const session = useSession();
  const query = useApi<ProductList>('/products', { includeInactive: true });
  const [editing, setEditing] = useState<Product | 'new' | null>(null);
  const [linking, setLinking] = useState<Product | null>(null);
  const canLink = session.can('stock.source.manage');
  return (
    <>
      <PageHeader title="Software catalogue" actions={query.data?.canManage ? <Button variant="primary" onClick={() => setEditing('new')}>Add product</Button> : undefined}>
        Products people can request, and how each one is licensed.
      </PageHeader>
      <QueryState query={query}>
        {(data) => (
          <div className="stack">
            <DataTable caption="Catalogue" rows={data.products} rowKey={(p) => p.id} empty="No products yet. Add the first one." columns={[
              { key: 'name', header: 'Product', render: (p) => <span>{p.name}<br /><span className="muted small">{p.vendor} · {p.sku}</span></span> },
              { key: 'model', header: 'Licensing', render: (p) => `${MODELS.find((m) => m.value === p.model)?.label ?? p.model} · ${CATEGORIES.find((c) => c.value === p.category)?.label ?? p.category}` },
              { key: 'price', header: 'Price', render: (p) => (p.unitPrice === null || p.unitPrice === undefined ? '—' : `${p.currency ?? ''} ${p.unitPrice.toFixed(2)}`) },
              { key: 'renew', header: 'Renewal', render: (p) => formatDate(p.renewalDate) },
              { key: 'source', header: 'Totals from', render: (p) => (p.source === 'graph' ? 'Microsoft 365' : 'Counted by hand') },
              { key: 'state', header: 'Status', render: (p) => (
                <span className="row">
                  {p.active ? <Badge tone="success">Active</Badge> : <Badge>Inactive</Badge>}
                  {p.requestable ? null : <Badge>Not requestable</Badge>}
                </span>
              ) },
              { key: 'act', header: 'Actions', render: (p) => (
                <span className="row">
                  {data.canManage ? <Button small onClick={() => setEditing(p)}>Edit<span className="sr-only"> {p.name}</span></Button> : null}
                  {canLink && p.model === 'seat' ? <Button small variant="quiet" onClick={() => setLinking(p)}>Totals source<span className="sr-only"> for {p.name}</span></Button> : null}
                </span>
              ) },
            ]} />
            {!data.canManage ? <Banner tone="info"><p>You can view the catalogue but not change it.</p></Banner> : null}
            {session.can('stock.source.manage') || session.can('stock.read.detail') ? <StockSourceCard /> : null}
          </div>
        )}
      </QueryState>
      {editing ? <ProductDialog product={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
      {linking ? <SourceDialog product={linking} onClose={() => setLinking(null)} /> : null}
    </>
  );
}
