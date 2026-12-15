// IC Technology staff: every client company, and adding a new one.
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, api } from '../../lib/api.ts';
import { describeError, describeField, logoUrl } from '../../lib/format.ts';
import { useApi } from '../../lib/query.ts';
import { Banner, Button, DataTable, Dialog, PageHeader, QueryState, TextField, useAction } from '../../ui/index.tsx';

interface CompanyRow {
  id: string;
  name: string;
  domains: string[];
  licenceCount: number;
  requestCount: number;
  logoVersion: string | null;
}

export function domainList(text: string): string[] {
  return [...new Set(text.split(/[\s,;]+/).map((item) => item.trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
}

function AddCompany({ open, onClose }: { open: boolean; onClose(): void }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [domains, setDomains] = useState('');
  const add = useAction(async () => {
    const result = await api.post<{ id: string }>('/admin/companies', { name: name.trim(), domains: domainList(domains) });
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    onClose();
    void navigate(`/admin/companies/${result.id}`);
  });
  const fieldError = (field: string): string | null => {
    if (!(add.error instanceof ApiError)) return null;
    const hit = add.error.fields.find((item) => item.field === field || item.field.startsWith(`${field}.`));
    if (hit) return field === 'domains' && hit.code === 'invalid' ? 'Enter domains like acacia.com.au, separated by commas.' : describeField(hit.code);
    return null;
  };
  return (
    <Dialog open={open} title="Add a company" onClose={onClose}>
      <form className="stack" noValidate onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void add.run();
      }}>
        <TextField label="Company name" value={name} onChange={setName} required maxLength={120} error={fieldError('name')} />
        <TextField
          label="Email domains" value={domains} onChange={setDomains} placeholder="acacia.com.au, acacia.net.au" error={fieldError('domains') ?? fieldError('domain')}
          help="Anyone with an email address on these domains can sign in and raise requests for this company."
        />
        {add.error && !(add.error instanceof ApiError && add.error.fields.length > 0) ? <Banner tone="danger"><p>{describeError(add.error)}</p></Banner> : null}
        <div className="row row-end">
          <Button onClick={onClose} disabled={add.busy}>Cancel</Button>
          <Button type="submit" variant="primary" busy={add.busy} disabled={!name.trim()}>Add company</Button>
        </div>
      </form>
    </Dialog>
  );
}

export function Companies() {
  const query = useApi<{ companies: CompanyRow[] }>('/admin/companies');
  const [adding, setAdding] = useState(false);
  return (
    <>
      <PageHeader title="Client companies" eyebrow="IC Technology" actions={<Button variant="primary" onClick={() => setAdding(true)}>Add a company</Button>}>
        People sign in with an email address on one of a company’s domains. Open a company to change its domains or licence counts.
      </PageHeader>
      <QueryState query={query}>
        {(data) => (
          <DataTable
            caption="Client companies" rows={data.companies} rowKey={(row) => row.id} empty="No companies yet. Add the first one."
            columns={[
              { key: 'name', header: 'Company', render: (row) => (
                <>
                  {row.logoVersion ? <img className="logothumb" src={logoUrl(row.id, row.logoVersion)} alt="" /> : null}
                  <Link to={`/admin/companies/${row.id}`}>{row.name}</Link>
                </>
              ) },
              { key: 'domains', header: 'Email domains', render: (row) => (row.domains.length > 0 ? row.domains.join(', ') : <span className="muted">None: nobody can sign in</span>) },
              { key: 'licences', header: 'Licences', numeric: true, render: (row) => row.licenceCount },
              { key: 'requests', header: 'Requests', numeric: true, render: (row) => row.requestCount },
            ]}
          />
        )}
      </QueryState>
      <AddCompany open={adding} onClose={() => setAdding(false)} />
    </>
  );
}
