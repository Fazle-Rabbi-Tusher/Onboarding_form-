// Every request raised for the company (or, for ICTechnology staff, for every company).
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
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
  // Open requests by default; done ones move to their own list.
  const [params] = useSearchParams();
  const view = params.get('status') === 'done' ? 'done' : params.get('status') === 'all' ? 'all' : 'open';
  return (
    <>
      <PageHeader title="Requests">
        {staff ? 'Requests from every client company.' : `Every request raised for ${session.me?.company?.name ?? 'your company'}.`}
      </PageHeader>
      <QueryState query={query}>
        {(data) => {
          const count = (status: string) => data.requests.filter((row) => row.status === status).length;
          const tabs = [
            { key: 'open', label: `Open (${count('open')})` },
            { key: 'done', label: `Done (${count('done')})` },
            { key: 'all', label: `All (${data.requests.length})` },
          ];
          return (
            <nav className="tabs" aria-label="Request status">
              {tabs.map((tab) => (
                <Link key={tab.key} to={`/requests?status=${tab.key}`} aria-current={view === tab.key ? 'page' : undefined}>{tab.label}</Link>
              ))}
            </nav>
          );
        }}
      </QueryState>
      <div className="filters">
        <SelectField label="Type" value={kind} onChange={setKind} placeholder="All types" options={KINDS.map((item) => ({ value: item, label: FORMS[item].title }))} />
        <TextField label="Search" value={search} onChange={setSearch} placeholder="Name, reference or email" />
      </div>
      <QueryState query={query}>
        {(data) => {
          const needle = search.trim().toLowerCase();
          const rows = data.requests.filter((row) => (view === 'all' || row.status === view) && (!kind || row.kind === kind) && (!needle
            || [row.reference, row.subject, row.requestedBy, row.companyName].some((value) => value.toLowerCase().includes(needle))));
          return <RequestTable rows={rows} caption={view === 'open' ? 'Open requests' : view === 'done' ? 'Done requests' : 'All requests'} showCompany={staff} empty={data.requests.length === 0 ? 'No requests yet.' : view === 'open' ? 'Nothing open: every request is done.' : view === 'done' ? 'No requests have been marked done yet.' : 'No requests match.'} />;
        }}
      </QueryState>
    </>
  );
}
