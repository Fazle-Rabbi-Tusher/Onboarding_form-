// Every request raised for the company (or, for IC Technology staff, for every company).
import { useState } from 'react';
import { FORMS, KINDS } from '@shared/catalog.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import { PageHeader, QueryState, SelectField, TextField } from '../ui/index.tsx';
import { RequestTable, type RequestItem } from './shared.tsx';

export function RequestList() {
  const session = useSession();
  const staff = session.me?.staff ?? false;
  const query = useApi<{ requests: RequestItem[] }>('/requests');
  const [kind, setKind] = useState('');
  const [search, setSearch] = useState('');
  return (
    <>
      <PageHeader title="Requests">
        {staff ? 'Requests from every client company.' : `Every request raised for ${session.me?.company?.name ?? 'your company'}.`}
      </PageHeader>
      <div className="filters">
        <SelectField label="Type" value={kind} onChange={setKind} placeholder="All types" options={KINDS.map((item) => ({ value: item, label: FORMS[item].title }))} />
        <TextField label="Search" value={search} onChange={setSearch} placeholder="Name, reference or email" />
      </div>
      <QueryState query={query}>
        {(data) => {
          const needle = search.trim().toLowerCase();
          const rows = data.requests.filter((row) => (!kind || row.kind === kind) && (!needle
            || [row.reference, row.subject, row.requestedBy, row.companyName].some((value) => value.toLowerCase().includes(needle))));
          return <RequestTable rows={rows} caption="Requests" showCompany={staff} empty={data.requests.length === 0 ? 'No requests yet.' : 'No requests match.'} />;
        }}
      </QueryState>
    </>
  );
}
