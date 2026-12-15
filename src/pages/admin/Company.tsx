// IC Technology staff: one company's name, email domains and licence counts.
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import type { Licence } from '../../forms/FormRenderer.tsx';
import { ApiError, api } from '../../lib/api.ts';
import { describeError, describeField, formatDateTime } from '../../lib/format.ts';
import { useApi } from '../../lib/query.ts';
import { Badge, Banner, Button, Card, ConfirmDialog, DataTable, Dialog, PageHeader, QueryState, TextField, useAction } from '../../ui/index.tsx';
import { RequestTable, type RequestItem } from '../shared.tsx';

interface Detail {
  company: { id: string; name: string };
  domains: string[];
  licences: Licence[];
  events: Array<{ licenceName: string; actor: string; totalBefore: number | null; totalAfter: number | null; usedBefore: number | null; usedAfter: number | null; note: string | null; at: string }>;
}

function fieldError(error: unknown, field: string): string | null {
  if (!(error instanceof ApiError)) return null;
  const hit = error.fields.find((item) => item.field === field);
  return hit ? (hit.code === 'invalid' ? 'Check this value.' : describeField(hit.code)) : null;
}

function LicenceDialog({ companyId, licence, open, onClose }: { companyId: string; licence: Licence | null; open: boolean; onClose(): void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(licence?.name ?? '');
  const [total, setTotal] = useState(String(licence?.total ?? 0));
  const [used, setUsed] = useState(String(licence?.used ?? 0));
  const save = useAction(async () => {
    const body = { name: name.trim(), total: Number.parseInt(total, 10), used: Number.parseInt(used, 10) };
    await api.post(licence ? `/admin/licences/${licence.id}` : `/admin/companies/${companyId}/licences`, body);
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    onClose();
  });
  const numbersOk = /^\d{1,7}$/.test(total) && /^\d{1,7}$/.test(used);
  return (
    <Dialog open={open} title={licence ? `Edit ${licence.name}` : 'Add a licence'} onClose={onClose}>
      <form className="stack" noValidate onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void save.run();
      }}>
        <TextField label="Licence name" value={name} onChange={setName} required maxLength={120} error={fieldError(save.error, 'name')} placeholder="Microsoft 365 Business Premium" />
        <div className="fieldgrid">
          <div className="cell"><TextField label="Total seats" type="number" inputMode="numeric" min={0} value={total} onChange={setTotal} required error={fieldError(save.error, 'total')} /></div>
          <div className="cell"><TextField label="In use" type="number" inputMode="numeric" min={0} value={used} onChange={setUsed} required error={fieldError(save.error, 'used')} help="Requests change this automatically; correct it here if it drifts." /></div>
        </div>
        {numbersOk && Number(used) > Number(total) ? <Banner tone="warning"><p>More seats are in use than the total. New starters cannot take a seat until the total is raised.</p></Banner> : null}
        {save.error && !(save.error instanceof ApiError && save.error.fields.length > 0) ? <Banner tone="danger"><p>{describeError(save.error)}</p></Banner> : null}
        <div className="row row-end">
          <Button onClick={onClose} disabled={save.busy}>Cancel</Button>
          <Button type="submit" variant="primary" busy={save.busy} disabled={!name.trim() || !numbersOk}>{licence ? 'Save' : 'Add licence'}</Button>
        </div>
      </form>
    </Dialog>
  );
}

function Body({ detail }: { detail: Detail }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const id = detail.company.id;
  const requests = useApi<{ requests: RequestItem[] }>('/requests', { companyId: id });
  const [name, setName] = useState(detail.company.name);
  const [domain, setDomain] = useState('');
  const [editing, setEditing] = useState<{ licence: Licence | null } | null>(null);
  const [removing, setRemoving] = useState<Licence | null>(null);
  const [removingDomain, setRemovingDomain] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['api'] });

  const rename = useAction(async () => {
    await api.post(`/admin/companies/${id}`, { name: name.trim() });
    await refresh();
  });
  const addDomain = useAction(async () => {
    await api.post(`/admin/companies/${id}/domains`, { domain: domain.trim().toLowerCase().replace(/^@/, '') });
    setDomain('');
    await refresh();
  });
  const removeDomain = useAction(async (value: string) => {
    await api.post(`/admin/companies/${id}/domains/remove`, { domain: value });
    setRemovingDomain(null);
    await refresh();
  });
  const removeLicence = useAction(async (licence: Licence) => {
    await api.post(`/admin/licences/${licence.id}/delete`, {});
    setRemoving(null);
    await refresh();
  });
  const deleteCompany = useAction(async () => {
    await api.post(`/admin/companies/${id}/delete`, {});
    await refresh();
    void navigate('/');
  });

  return (
    <>
      <PageHeader title={detail.company.name} eyebrow="Client company" actions={<Button variant="danger" onClick={() => setDeleting(true)}>Delete company</Button>} />

      <Card title="Licences" actions={<Button variant="primary" small onClick={() => setEditing({ licence: null })}>Add a licence</Button>}>
        <p className="muted">New starters and access changes take seats when they are submitted; leavers return them. Set the totals here whenever licences are bought or cancelled.</p>
        <DataTable
          caption={`${detail.company.name} licences`} rows={detail.licences} rowKey={(row) => row.id} empty="No licences yet."
          attention={(row) => row.free <= 0}
          columns={[
            { key: 'name', header: 'Licence', render: (row) => row.name },
            { key: 'used', header: 'In use', numeric: true, render: (row) => row.used },
            { key: 'total', header: 'Total', numeric: true, render: (row) => row.total },
            { key: 'free', header: 'Free', numeric: true, render: (row) => (row.free > 0 ? row.free : <Badge tone="danger">None free</Badge>) },
            {
              key: 'actions', header: 'Actions', render: (row) => (
                <div className="row">
                  <Button small onClick={() => setEditing({ licence: row })}>Edit<span className="sr-only"> {row.name}</span></Button>
                  <Button small variant="quiet" onClick={() => setRemoving(row)}>Remove<span className="sr-only"> {row.name}</span></Button>
                </div>
              ),
            },
          ]}
        />
      </Card>

      <Card title="Email domains">
        <p className="muted">Anyone with an email address on these domains can sign in and raise requests for {detail.company.name}. Removing a domain signs those people out straight away.</p>
        {detail.domains.length === 0 ? <Banner tone="warning"><p>No domains: nobody can sign in for this company.</p></Banner> : (
          <ul className="checklist">
            {detail.domains.map((item) => (
              <li key={item}>
                <span className="grow"><strong>@{item}</strong></span>
                <Button small variant="quiet" onClick={() => setRemovingDomain(item)}>Remove<span className="sr-only"> {item}</span></Button>
              </li>
            ))}
          </ul>
        )}
        <form className="row row-end-items" noValidate onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void addDomain.run();
        }}>
          <div className="grow">
            <TextField label="Add a domain" value={domain} onChange={setDomain} placeholder="acacia.com.au" maxLength={190}
              error={addDomain.error ? (fieldError(addDomain.error, 'domain') ?? describeError(addDomain.error)) : null} />
          </div>
          <Button type="submit" busy={addDomain.busy} disabled={!domain.trim()}>Add domain</Button>
        </form>
      </Card>

      <Card title="Company name">
        <form className="row row-end-items" noValidate onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void rename.run();
        }}>
          <div className="grow"><TextField label="Name" value={name} onChange={setName} maxLength={120} error={rename.error ? describeError(rename.error) : null} /></div>
          <Button type="submit" busy={rename.busy} disabled={!name.trim() || name.trim() === detail.company.name}>Save name</Button>
        </form>
      </Card>

      <Card title="Requests">
        <QueryState query={requests}>{(data) => <RequestTable rows={data.requests} caption={`${detail.company.name} requests`} />}</QueryState>
      </Card>

      <Card title="Licence history">
        <DataTable
          caption="Licence history" rows={detail.events} rowKey={(row) => `${row.at}-${row.licenceName}-${row.note ?? ''}`} empty="No changes yet."
          columns={[
            { key: 'at', header: 'When', render: (row) => formatDateTime(row.at) },
            { key: 'licence', header: 'Licence', render: (row) => row.licenceName },
            { key: 'change', header: 'Change', render: (row) => [
              row.usedBefore !== row.usedAfter ? `in use ${row.usedBefore ?? '—'} → ${row.usedAfter ?? '—'}` : null,
              row.totalBefore !== row.totalAfter ? `total ${row.totalBefore ?? '—'} → ${row.totalAfter ?? '—'}` : null,
            ].filter(Boolean).join(', ') || '—' },
            { key: 'why', header: 'Why', render: (row) => row.note ?? '—' },
            { key: 'who', header: 'By', render: (row) => row.actor },
          ]}
        />
      </Card>
      <p><Link to="/">Back to all companies</Link></p>

      {editing ? <LicenceDialog key={editing.licence?.id ?? 'new'} companyId={id} licence={editing.licence} open onClose={() => setEditing(null)} /> : null}
      <ConfirmDialog
        open={removing !== null} title={`Remove ${removing?.name ?? ''}?`} confirmLabel="Remove licence" danger busy={removeLicence.busy} error={removeLicence.error}
        onConfirm={() => removing && void removeLicence.run(removing)} onClose={() => setRemoving(null)}
      >
        <p>It disappears from the request forms. Past requests keep its name.</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={removingDomain !== null} title={`Remove @${removingDomain ?? ''}?`} confirmLabel="Remove domain" danger busy={removeDomain.busy} error={removeDomain.error}
        onConfirm={() => removingDomain && void removeDomain.run(removingDomain)} onClose={() => setRemovingDomain(null)}
      >
        <p>People with addresses on this domain are signed out and can no longer sign in.</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={deleting} title={`Delete ${detail.company.name}?`} confirmLabel="Delete company" danger busy={deleteCompany.busy} error={deleteCompany.error}
        onConfirm={() => void deleteCompany.run()} onClose={() => setDeleting(false)}
      >
        <p>This removes the company, its domains and its licences. A company that has requests cannot be deleted.</p>
      </ConfirmDialog>
    </>
  );
}

export function Company() {
  const { id = '' } = useParams();
  const valid = /^[0-9a-f-]{36}$/.test(id);
  const query = useApi<Detail>(valid ? `/admin/companies/${id}` : null);
  if (!valid) return <><PageHeader title="Company not found" /><Card><p><Link to="/">Back to all companies</Link></p></Card></>;
  return <QueryState query={query}>{(data) => <Body key={data.company.id} detail={data} />}</QueryState>;
}
