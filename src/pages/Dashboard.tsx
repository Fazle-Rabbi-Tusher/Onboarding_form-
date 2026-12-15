// The company home page: raise a request, recent requests, and licence counts.
import { Link } from 'react-router';
import { FORMS, KINDS } from '@shared/catalog.ts';
import type { Licence } from '../forms/FormRenderer.tsx';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import { PageHeader, QueryState } from '../ui/index.tsx';
import { LicenceTable, RequestTable, type RequestItem } from './shared.tsx';

export function Dashboard() {
  const session = useSession();
  const company = session.me?.company;
  const requests = useApi<{ requests: RequestItem[] }>('/requests');
  const licences = useApi<{ licences: Licence[] }>('/licences');
  return (
    <>
      <PageHeader title={company?.name ?? 'Dashboard'} eyebrow="Dashboard">
        Signed in as {session.me?.email}. Every request you submit goes straight to the IC Technology helpdesk.
      </PageHeader>
      <section aria-labelledby="raise-title" className="stack-s">
        <h2 id="raise-title">Raise a request</h2>
        <div className="tiles">
          {KINDS.map((kind) => (
            <Link key={kind} className="tile" to={`/requests/new/${kind}`}>
              <strong>{FORMS[kind].title}</strong>
              <span className="muted">{FORMS[kind].summary}</span>
            </Link>
          ))}
        </div>
      </section>
      <section aria-labelledby="recent-title" className="stack-s">
        <div className="row row-between">
          <h2 id="recent-title">Recent requests</h2>
          <Link to="/requests">All requests</Link>
        </div>
        <QueryState query={requests}>
          {(data) => <RequestTable rows={data.requests.slice(0, 8)} caption="Recent requests" empty="No requests yet. Raise one above." />}
        </QueryState>
      </section>
      <section aria-labelledby="licences-title" className="stack-s">
        <h2 id="licences-title">Licences</h2>
        <QueryState query={licences}>
          {(data) => <LicenceTable rows={data.licences} caption="Licence counts" />}
        </QueryState>
      </section>
    </>
  );
}
